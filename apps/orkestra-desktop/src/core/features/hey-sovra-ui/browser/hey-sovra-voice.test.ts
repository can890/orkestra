import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  base64ToAudioBlob,
  computeAdaptiveSpeechThreshold,
  computeRms,
  DEFAULT_MAX_CLIP_MS,
  DEFAULT_NO_SPEECH_TIMEOUT_MS,
  DEFAULT_SILENCE_STOP_MS,
  downsampleToInt16Pcm,
  HeySovraAudioPlayer,
  HeySovraVoiceRecorder,
  INITIAL_NOISE_FLOOR,
  int16ToBase64,
  MAX_NOISE_FLOOR,
  MIN_NOISE_FLOOR,
  normalizeQuietPcm16,
  updateNoiseFloor,
  type AudioElementLike,
} from './hey-sovra-voice';

describe('hey-sovra-voice yardımcıları', () => {
  it('48 kHz Float32 sesi 16 kHz Int16 PCM dizisine indirger ve base64 üretir', () => {
    const input = new Float32Array(480);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((i / input.length) * Math.PI * 2) * 0.5;
    }

    const pcm = downsampleToInt16Pcm(input, 48_000, 16_000);
    expect(pcm.length).toBe(160);

    const encoded = int16ToBase64(pcm);
    expect(encoded.length).toBeGreaterThan(0);
    expect(computeRms(input)).toBeGreaterThan(0.3);
  });

  it('base64 ses verisini beklenen mime türüyle Blob olarak döner', () => {
    const blob = base64ToAudioBlob(btoa('RIFFtest'), 'audio/wav');
    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(8);
  });

  it('yeni ses çalındığında önceki aktif sesi kesip blob adresini temizler', async () => {
    const created: Array<AudioElementLike & { pause: ReturnType<typeof vi.fn> }> = [];
    const revoked: string[] = [];
    let urlCounter = 0;

    const player = new HeySovraAudioPlayer({
      createAudio: () => {
        const audio = {
          src: '',
          onended: null,
          onerror: null,
          play: vi.fn(async () => {}),
          pause: vi.fn(() => {}),
        };
        created.push(audio);
        return audio;
      },
      createObjectURL: () => `blob:test-${++urlCounter}`,
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
    });

    await player.play('msg-1', btoa('clip-1'), 'audio/wav');
    expect(player.getSnapshot().playingMessageId).toBe('msg-1');

    await player.play('msg-2', btoa('clip-2'), 'audio/wav');
    expect(created[0]?.pause).toHaveBeenCalledTimes(1);
    expect(revoked).toContain('blob:test-1');
    expect(player.getSnapshot().playingMessageId).toBe('msg-2');

    player.stop();
    expect(created[1]?.pause).toHaveBeenCalledTimes(1);
    expect(revoked).toContain('blob:test-2');
    expect(player.getSnapshot().playingMessageId).toBeNull();
  });

  it('sıkılaştırılmış VAD zaman aşımı varsayılanlarını dışa aktarır', () => {
    expect(DEFAULT_SILENCE_STOP_MS).toBe(1_050);
    expect(DEFAULT_NO_SPEECH_TIMEOUT_MS).toBe(6_000);
    expect(DEFAULT_MAX_CLIP_MS).toBe(18_000);
    expect(INITIAL_NOISE_FLOOR).toBe(0.005);
  });

  it('gürültü tabanını EMA ile takip eder, sınırlar içinde tutar ve adaptif eşik üretir', () => {
    const stepped = updateNoiseFloor(0.005, 0.025);
    expect(stepped).toBeCloseTo(0.005 * 0.92 + 0.025 * 0.08, 6);

    // Alt ve üst sınırlama
    expect(updateNoiseFloor(0.002, 0)).toBe(MIN_NOISE_FLOOR);
    expect(updateNoiseFloor(0.045, 0.9)).toBe(MAX_NOISE_FLOOR);

    // Adaptif konuşma eşiği: Math.max(0.010, noiseFloor * 2.4 + 0.006)
    expect(computeAdaptiveSpeechThreshold(0.002)).toBeCloseTo(0.0108, 6);
    expect(computeAdaptiveSpeechThreshold(0.005)).toBeCloseTo(0.018, 6);
    expect(computeAdaptiveSpeechThreshold(0.02)).toBeCloseTo(0.054, 6);
    expect(computeAdaptiveSpeechThreshold(0.1)).toBeCloseTo(0.045 * 2.4 + 0.006, 6);
  });

  it('kısık PCM16 kliplerini yumuşak kazançla normalize eder, çok sessiz veya yeterince yüksek kliplere dokunmaz', () => {
    // Çok sessiz (peak < 200) -> dokunma
    const nearSilent = new Int16Array([0, 120, -150, 80]);
    expect(normalizeQuietPcm16(nearSilent)).toBe(nearSilent);

    // Kısık (peak = 1000) -> en fazla 5x kazanç (5000 tepe)
    const veryQuiet = new Int16Array([0, 1000, -500, 250]);
    const boostedMax5 = normalizeQuietPcm16(veryQuiet);
    expect(Array.from(boostedMax5)).toEqual([0, 5000, -2500, 1250]);

    // Orta kısık (peak = 3000) -> ~13000 hedefine yumuşak kazanç
    const mediumQuiet = new Int16Array([0, 3000, -1500]);
    const boostedTarget = normalizeQuietPcm16(mediumQuiet);
    expect(Math.max(...Array.from(boostedTarget).map((v) => Math.abs(v)))).toBe(13_000);
    expect(boostedTarget[2]).toBe(-6_500);

    // Zaten yüksek (peak > 5000) -> dokunma
    const loud = new Int16Array([0, 12_000, -9_000]);
    expect(normalizeQuietPcm16(loud)).toBe(loud);
  });
});

describe('HeySovraVoiceRecorder — adaptif VAD zaman aşımı ve elle durdurma', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setupMockAudioEnv() {
    let processorCallback: ((event: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null =
      null;
    const stopTrack = vi.fn();

    class FakeAudioContext {
      sampleRate = 16_000;
      state = 'running';
      destination = {};
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createScriptProcessor = () => {
        const node = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onaudioprocess(
            fn:
              | ((event: { inputBuffer: { getChannelData: () => Float32Array } }) => void)
              | null
          ) {
            processorCallback = fn;
          },
          get onaudioprocess() {
            return processorCallback;
          },
        };
        return node;
      };
      createGain = () => ({
        gain: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
      close = vi.fn(async () => {
        this.state = 'closed';
      });
    }

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: stopTrack }],
        })),
      },
    });
    vi.stubGlobal('window', {
      AudioContext: FakeAudioContext,
    });

    return {
      emitSamples: (samples: Float32Array) => {
        processorCallback?.({
          inputBuffer: {
            getChannelData: () => samples,
          },
        });
      },
      stopTrack,
    };
  }

  it('konuşma olmadan zaman aşımına uğrarsa onComplete yerine onCancel çağırır', async () => {
    vi.useFakeTimers();
    const { emitSamples, stopTrack } = setupMockAudioEnv();

    const onComplete = vi.fn();
    const onCancel = vi.fn();
    const recorder = new HeySovraVoiceRecorder();

    const started = await recorder.start({
      noSpeechTimeoutMs: 600,
      onComplete,
      onCancel,
    });
    expect(started).toBe(true);

    // Düşük ortam gürültüsü gönder (eşik altında)
    const ambient = new Float32Array(1600).fill(0.004);
    emitSamples(ambient);
    vi.advanceTimersByTime(300);
    emitSamples(ambient);
    vi.advanceTimersByTime(500);

    expect(onComplete).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it('elle stop() çağrıldığında kısa süre eşiğini geçen kısık kaydı normalize edip gönderir', async () => {
    vi.useFakeTimers();
    const { emitSamples } = setupMockAudioEnv();

    const onComplete = vi.fn();
    const onCancel = vi.fn();
    const recorder = new HeySovraVoiceRecorder();

    await recorder.start({
      onComplete,
      onCancel,
    });

    // Peak ~0.03 (~983 Int16 -> 5x yumuşak kazanç ile ~4915 civarına yükselir)
    const quiet = new Float32Array(1600);
    for (let i = 0; i < quiet.length; i += 1) {
      quiet[i] = i % 2 === 0 ? 0.03 : -0.03;
    }
    emitSamples(quiet);
    vi.advanceTimersByTime(400);

    recorder.stop();

    expect(onCancel).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledTimes(1);
    const clip = onComplete.mock.calls[0]?.[0];
    expect(clip?.reason).toBe('manual');
    expect(clip?.sampleRate).toBe(16_000);
    expect(clip?.pcm16Base64.length).toBeGreaterThan(0);

    // Base64 çözüldüğünde kazanç uygulanmış olmalı (~983 * 5 ≈ 4915)
    const binary = atob(clip.pcm16Base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const decoded = new Int16Array(bytes.buffer);
    const peak = Math.max(...Array.from(decoded).map((v) => Math.abs(v)));
    expect(peak).toBeGreaterThan(4_000);
  });
});
