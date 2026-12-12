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
  MIN_SPEECH_HOLD_MS,
  normalizeQuietPcm16,
  updateNoiseFloor,
  type AudioElementLike,
  type StreamingDictationClient,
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

  it('parçalı (streaming) ses kuyruğunu chunkIndex sırasıyla kesintisiz oynatır ve stop() tüm kuyruğu anında temizler', async () => {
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
      createObjectURL: () => `blob:stream-${++urlCounter}`,
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
    });

    const snapshots: Array<{ playingMessageId: string | null; autoRelisten?: boolean; isFinal?: boolean }> = [];
    player.subscribe((snap) => {
      snapshots.push({
        playingMessageId: snap.playingMessageId,
        autoRelisten: snap.completedTurn?.autoRelisten,
        isFinal: snap.completedTurn?.isFinalChunk,
      });
    });

    // Parça 0 hemen başlar; Parça 2 sırasız gelse bile Parça 1 beklenir.
    await player.enqueueChunk({
      messageId: 'msg-stream',
      turnId: 'turn-1',
      audioBase64: btoa('chunk-0'),
      chunkIndex: 0,
      chunkCount: 3,
      isFinalChunk: false,
    });
    await player.enqueueChunk({
      messageId: 'msg-stream',
      turnId: 'turn-1',
      audioBase64: btoa('chunk-2'),
      chunkIndex: 2,
      chunkCount: 3,
      isFinalChunk: true,
      autoRelisten: true,
    });
    await player.enqueueChunk({
      messageId: 'msg-stream',
      turnId: 'turn-1',
      audioBase64: btoa('chunk-1'),
      chunkIndex: 1,
      chunkCount: 3,
      isFinalChunk: false,
    });

    expect(created).toHaveLength(1);
    expect(created[0]?.src).toBe('blob:stream-1');

    // Parça 0 bittiğinde kesintisiz Parça 1 başlar (playingMessageId null olmadan).
    created[0]?.onended?.(new Event('ended'));
    await Promise.resolve();
    expect(created).toHaveLength(2);
    expect(created[1]?.src).toBe('blob:stream-2');
    expect(player.getSnapshot().playingMessageId).toBe('msg-stream');

    // Parça 1 bittiğinde Parça 2 başlar.
    created[1]?.onended?.(new Event('ended'));
    await Promise.resolve();
    expect(created).toHaveLength(3);
    expect(created[2]?.src).toBe('blob:stream-3');

    // Son parça bittiğinde autoRelisten ve isFinalChunk ile tamamlanır.
    created[2]?.onended?.(new Event('ended'));
    expect(player.getSnapshot().playingMessageId).toBeNull();
    expect(player.getSnapshot().completedTurn).toEqual({
      messageId: 'msg-stream',
      turnId: 'turn-1',
      isFinalChunk: true,
      autoRelisten: true,
      stoppedManually: false,
    });

    // Yeni kuyrukta stop() bekleyen parçaları anında temizler.
    await player.enqueueChunk({
      messageId: 'msg-abort',
      turnId: 'turn-2',
      audioBase64: btoa('a-0'),
      chunkIndex: 0,
      chunkCount: 2,
      isFinalChunk: false,
    });
    await player.enqueueChunk({
      messageId: 'msg-abort',
      turnId: 'turn-2',
      audioBase64: btoa('a-1'),
      chunkIndex: 1,
      chunkCount: 2,
      isFinalChunk: true,
      autoRelisten: true,
    });
    expect(created).toHaveLength(4);
    player.stop();
    expect(player.getSnapshot().playingMessageId).toBeNull();
    expect(player.getSnapshot().completedTurn).toBeNull();
    expect(created).toHaveLength(4);
  });

  it('doğal duraklamayı ve uzun komutu bekler', () => {
    expect(DEFAULT_SILENCE_STOP_MS).toBe(2_200);
    expect(MIN_SPEECH_HOLD_MS).toBe(90);
    expect(DEFAULT_NO_SPEECH_TIMEOUT_MS).toBe(6_000);
    expect(DEFAULT_MAX_CLIP_MS).toBe(30_000);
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

  it('getUserMedia beklenirken cancel() çağrılırsa mikrofon izlerini anında durdurur ve sızıntı bırakmaz', async () => {
    const stopTrack = vi.fn();
    let resolveStream!: (stream: { getTracks: () => Array<{ stop: () => void }> }) => void;

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(
          () =>
            new Promise<{ getTracks: () => Array<{ stop: () => void }> }>((resolve) => {
              resolveStream = resolve;
            })
        ),
      },
    });
    vi.stubGlobal('window', {
      AudioContext: class {
        sampleRate = 16_000;
        state = 'running';
      },
    });

    const onComplete = vi.fn();
    const onError = vi.fn();
    const recorder = new HeySovraVoiceRecorder();
    const startPromise = recorder.start({ onComplete, onError });

    // Mikrofon izni çözülmeden kullanıcı iptal ediyor
    recorder.cancel();
    resolveStream({ getTracks: () => [{ stop: stopTrack }] });

    const started = await startPromise;
    expect(started).toBe(false);
    expect(recorder.isRecording).toBe(false);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('AudioContext.resume() beklenirken cancel() çağrılırsa hem ses bağlamını hem mikrofon izlerini kapatır', async () => {
    const stopTrack = vi.fn();
    const closeCtx = vi.fn(async () => {});
    let resolveResume!: () => void;

    class SuspendedAudioContext {
      sampleRate = 16_000;
      state = 'suspended';
      resume = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveResume = resolve;
          })
      );
      close = closeCtx;
    }

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: stopTrack }],
        })),
      },
    });
    vi.stubGlobal('window', {
      AudioContext: SuspendedAudioContext,
    });

    const onComplete = vi.fn();
    const recorder = new HeySovraVoiceRecorder();
    const startPromise = recorder.start({ onComplete });

    // getUserMedia mikro görevinin tamamlanıp resume() aşamasına gelmesini bekle
    await Promise.resolve();
    await Promise.resolve();

    recorder.cancel();
    resolveResume();

    const started = await startPromise;
    expect(started).toBe(false);
    expect(recorder.isRecording).toBe(false);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(closeCtx).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('konuşma aktifken onLevel (0..1) ve ~1.2sn aralıklı onPartialPcm geri çağrılarını üretir', async () => {
    vi.useFakeTimers();
    const { emitSamples } = setupMockAudioEnv();

    const levels: number[] = [];
    const partials: string[] = [];
    const onComplete = vi.fn();
    const recorder = new HeySovraVoiceRecorder();

    await recorder.start({
      onLevel: (level) => levels.push(level),
      onPartialPcm: (pcmBase64) => partials.push(pcmBase64),
      onComplete,
    });

    // Konuşma seviyesinde örnek üret (~0.12 RMS -> normalize edilmiş > 0.5)
    const speech = new Float32Array(4096);
    for (let i = 0; i < speech.length; i += 1) {
      speech[i] = i % 2 === 0 ? 0.12 : -0.12;
    }

    emitSamples(speech);
    expect(levels.at(-1)).toBeGreaterThan(0);
    expect(levels.at(-1)).toBeLessThanOrEqual(1);
    expect(partials).toHaveLength(0);

    // İlk 1,2 saniyede ara yazım beklenmez.
    vi.advanceTimersByTime(300);
    emitSamples(speech);
    vi.advanceTimersByTime(300);
    emitSamples(speech);
    expect(partials).toHaveLength(0);

    // >= 1.2 sn sonra ilk kısmi PCM gönderilir
    vi.advanceTimersByTime(300);
    emitSamples(speech);
    vi.advanceTimersByTime(350);
    emitSamples(speech);
    expect(partials).toHaveLength(1);
    expect(partials[0]!.length).toBeGreaterThan(16);

    // Hemen 300ms sonra tekrar tetiklenmez (throttle)
    vi.advanceTimersByTime(300);
    emitSamples(speech);
    expect(partials).toHaveLength(1);

    // Bir 1.2 sn daha sürekli konuşunca ikinci kısmi PCM gönderilir
    vi.advanceTimersByTime(300);
    emitSamples(speech);
    vi.advanceTimersByTime(300);
    emitSamples(speech);
    vi.advanceTimersByTime(350);
    emitSamples(speech);
    expect(partials).toHaveLength(2);

    recorder.cancel();
    expect(levels.at(-1)).toBe(0);
  });

  it('canlı dikte istemcisiyle ~200ms PCM16 parçalarını anlık akıtır, onLiveTranscript üretir ve finishDictationStream sonrası liveTranscript döner', async () => {
    vi.useFakeTimers();
    const { emitSamples } = setupMockAudioEnv();

    const startDictationStream = vi.fn(async () => ({
      success: true as const,
      data: { sessionId: 'stream-1', sampleRate: 16_000 },
    }));
    let pushCount = 0;
    const pushDictationChunk = vi.fn(async () => {
      pushCount += 1;
      return {
        success: true as const,
        data: {
          text: pushCount === 1 ? 'eee saat kaç' : 'saat kaç oldu',
          isEndpoint: false,
        },
      };
    });
    const finishDictationStream = vi.fn(async () => ({
      success: true as const,
      data: { text: 'saat kaç oldu' },
    }));
    const cancelDictationStream = vi.fn(async () => {});

    const streamingClient: StreamingDictationClient = {
      startDictationStream,
      pushDictationChunk,
      finishDictationStream,
      cancelDictationStream,
    };

    const liveTexts: string[] = [];
    const onComplete = vi.fn();
    const onPartialPcm = vi.fn();
    const recorder = new HeySovraVoiceRecorder();

    const started = await recorder.start({
      streamingClient,
      onLiveTranscript: (t) => liveTexts.push(t),
      onPartialPcm,
      onComplete,
    });
    expect(started).toBe(true);
    expect(startDictationStream).toHaveBeenCalledTimes(1);

    // 4096 örnek (> 3200 eşik) gönderince hemen pushDictationChunk tetiklenmeli
    const speech = new Float32Array(4096);
    for (let i = 0; i < speech.length; i += 1) {
      speech[i] = i % 2 === 0 ? 0.14 : -0.14;
    }
    emitSamples(speech);
    await Promise.resolve();
    await Promise.resolve();

    expect(pushDictationChunk).toHaveBeenCalledTimes(1);
    expect(liveTexts).toEqual(['saat kaç']);
    expect(onPartialPcm).not.toHaveBeenCalled();

    vi.advanceTimersByTime(220);
    emitSamples(speech);
    await Promise.resolve();
    await Promise.resolve();

    expect(pushDictationChunk).toHaveBeenCalledTimes(2);
    expect(liveTexts).toEqual(['saat kaç', 'saat kaç oldu']);

    vi.advanceTimersByTime(1_200);
    expect(finishDictationStream).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_100);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(finishDictationStream).toHaveBeenCalledWith(
      { sessionId: 'stream-1' },
      expect.any(Object)
    );
    expect(onComplete).toHaveBeenCalledTimes(1);
    const clip = onComplete.mock.calls[0]?.[0];
    expect(clip).toMatchObject({
      liveTranscript: 'saat kaç oldu',
      hadSpeech: true,
      reason: 'silence',
    });
    expect(clip?.pcm16Base64.length).toBeGreaterThan(16);
  });

  it('startDictationStream başarısız olursa otomatik olarak toplu PCM16 yedeğine düşer', async () => {
    vi.useFakeTimers();
    const { emitSamples } = setupMockAudioEnv();

    const streamingClient: StreamingDictationClient = {
      startDictationStream: vi.fn(async () => ({
        success: false as const,
        error: { type: 'local_stt_unavailable', message: 'not installed' },
      })),
      pushDictationChunk: vi.fn(),
      finishDictationStream: vi.fn(),
      cancelDictationStream: vi.fn(async () => {}),
    };

    const onComplete = vi.fn();
    const recorder = new HeySovraVoiceRecorder();
    await recorder.start({ streamingClient, onComplete });

    const speech = new Float32Array(4096).fill(0.1);
    emitSamples(speech);
    vi.advanceTimersByTime(400);
    recorder.stop();

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0]?.[0]?.liveTranscript).toBeUndefined();
    expect(onComplete.mock.calls[0]?.[0]?.pcm16Base64.length).toBeGreaterThan(16);
  });

  it('arka planı akıtmaz, ilk heceyi ve duraksamadan sonraki kısık son kelimeyi korur', async () => {
    vi.useFakeTimers();
    const { emitSamples } = setupMockAudioEnv();
    const onComplete = vi.fn();
    const recorder = new HeySovraVoiceRecorder();
    await recorder.start({ onComplete });
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
    });
    const emit = (rms: number, blocks: number) => {
      for (let i = 0; i < blocks; i++) {
        emitSamples(new Float32Array(1600).fill(rms));
        vi.advanceTimersByTime(100);
      }
    };
    emit(0.003, 15);
    emit(0.012, 1);
    emit(0.18, 6);
    emit(0.016, 18);
    expect(onComplete).not.toHaveBeenCalled();
    emit(0.04, 4);
    emit(0.016, 23);
    expect(onComplete).toHaveBeenCalledTimes(1);
    const bytes = Buffer.from(onComplete.mock.calls[0]![0].pcm16Base64, 'base64');
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    expect(samples.length).toBeLessThan(1600 * 55);
    expect(samples.some((s) => s > 380 && s < 410)).toBe(true);
    expect(samples.some((s) => s > 1250 && s < 1350)).toBe(true);
    expect(samples.at(-1)).toBe(0);
  });

  it('yazım geç başlasa da ilk kelimeyi bir kez iletir ve ortam sesini tek başına göndermez', async () => {
    vi.useFakeTimers();
    const { emitSamples } = setupMockAudioEnv();
    const recorder = new HeySovraVoiceRecorder();
    let ready!: () => void;
    const waiting = new Promise<void>((resolve) => { ready = resolve; });
    const pushDictationChunk = vi.fn(async () => ({
      success: true as const, data: { text: 'ışığı', isEndpoint: false },
    }));
    const client: StreamingDictationClient = {
      startDictationStream: async () => {
        await waiting;
        return { success: true, data: { sessionId: 'slow', sampleRate: 16_000 } };
      },
      pushDictationChunk,
      finishDictationStream: vi.fn(),
      cancelDictationStream: vi.fn(async () => ({ success: true as const, data: undefined })),
    };
    await recorder.start({ onComplete: vi.fn(), streamingClient: client });
    emitSamples(new Float32Array(3200).fill(0.003));
    emitSamples(new Float32Array(3200).fill(0.1));
    expect(pushDictationChunk).not.toHaveBeenCalled();
    ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(pushDictationChunk).toHaveBeenCalledTimes(1);
    recorder.cancel();
    const onComplete = vi.fn();
    await recorder.start({ onComplete, streamingClient: client, noSpeechTimeoutMs: 800 });
    emitSamples(new Float32Array(3200).fill(0.003));
    await vi.advanceTimersByTimeAsync(900);
    expect(pushDictationChunk).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
  });
});
