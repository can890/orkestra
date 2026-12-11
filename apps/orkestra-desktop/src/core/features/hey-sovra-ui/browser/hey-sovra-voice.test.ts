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
  NOISE_CALIBRATION_MS,
  normalizeQuietPcm16,
  updateNoiseFloor,
  type AudioElementLike,
  type StreamingDictationClient,
} from './hey-sovra-voice';
import { checkSpeakerPcm, isForeignVoiceClip } from './speaker-lock-check';

const mockVerifySpeaker = vi.fn<
  (input: {
    pcm16Base64: string;
    sampleRate?: number;
  }) => Promise<{ verified: boolean; checked: boolean; score: number | null }>
>();

vi.mock('./heySovra-client', () => ({
  getHeySovraClient: vi.fn(async () => ({
    verifySpeaker: mockVerifySpeaker,
  })),
}));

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

  it('sıkılaştırılmış VAD zaman aşımı varsayılanlarını dışa aktarır', () => {
    expect(DEFAULT_SILENCE_STOP_MS).toBe(580);
    expect(NOISE_CALIBRATION_MS).toBe(120);
    expect(MIN_SPEECH_HOLD_MS).toBe(90);
    expect(DEFAULT_NO_SPEECH_TIMEOUT_MS).toBe(6_000);
    expect(DEFAULT_MAX_CLIP_MS).toBe(15_000);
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

    // 1.2 sn geçmeden sürekli konuşma sırasında ara PCM gelmemeli (580ms VAD sessizliğe düşmeden 300ms arayla konuşma)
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

    // 580ms sessizlik sonrası otomatik finalize olur; konuşmacı doğrulaması için gerçek PCM16 her zaman dolar
    vi.advanceTimersByTime(650);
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

  it('verifySpeakerChunk varken pending aşamasında canlı metni gizler, foreign gelince mikrofonu kapatmadan tamponu ve akışı sıfırlar, ardından owner sesini gösterir', async () => {
    vi.useFakeTimers();
    const { emitSamples, stopTrack } = setupMockAudioEnv();

    let streamSeq = 0;
    const startDictationStream = vi.fn(async () => {
      streamSeq += 1;
      return {
        success: true as const,
        data: { sessionId: `stream-${streamSeq}`, sampleRate: 16_000 },
      };
    });
    const pushDictationChunk = vi.fn(async (input: { sessionId: string }) => ({
      success: true as const,
      data: {
        text: input.sessionId === 'stream-1' ? 'televizyon haberi' : 'bugün hava nasıl',
        isEndpoint: false,
      },
    }));
    const finishDictationStream = vi.fn(async (input: { sessionId: string }) => ({
      success: true as const,
      data: {
        text: input.sessionId === 'stream-1' ? 'televizyon haberi' : 'bugün hava nasıl',
      },
    }));
    const cancelDictationStream = vi.fn(async () => {});

    const streamingClient: StreamingDictationClient = {
      startDictationStream,
      pushDictationChunk,
      finishDictationStream,
      cancelDictationStream,
    };

    const verdicts: Array<'foreign' | 'owner'> = ['foreign', 'owner'];
    const verifySpeakerChunk = vi.fn(async () => verdicts.shift() ?? 'owner');
    const speakerStates: Array<'pending' | 'owner' | 'foreign'> = [];
    const liveTexts: string[] = [];
    const onComplete = vi.fn();
    const recorder = new HeySovraVoiceRecorder();

    await recorder.start({
      streamingClient,
      verifySpeakerChunk,
      onSpeakerStateChange: (state) => speakerStates.push(state),
      onLiveTranscript: (text) => liveTexts.push(text),
      onComplete,
    });

    const speech = new Float32Array(4096);
    for (let i = 0; i < speech.length; i += 1) {
      speech[i] = i % 2 === 0 ? 0.14 : -0.14;
    }

    // 4 x 4096 = 16384 örnek (> 12800 erken kontrol eşiği) -> TV sesi foreign döner
    for (let i = 0; i < 4; i += 1) {
      emitSamples(speech);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.resolve();
    await Promise.resolve();

    // Pending sırasında TV metni hiç ekrana çıkmamalı, mikrofon kapatılmadan yeni akış açılmalı
    expect(verifySpeakerChunk).toHaveBeenCalledTimes(1);
    expect(speakerStates).toEqual(['foreign']);
    expect(liveTexts).toEqual([]);
    expect(recorder.isRecording).toBe(true);
    expect(stopTrack).not.toHaveBeenCalled();
    expect(cancelDictationStream).toHaveBeenCalledWith({ sessionId: 'stream-1' });
    expect(startDictationStream).toHaveBeenCalledTimes(2);

    // Şimdi kullanıcı konuşuyor (4 x 4096 = 16384 örnek -> owner doğrulanır)
    for (let i = 0; i < 4; i += 1) {
      emitSamples(speech);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(verifySpeakerChunk).toHaveBeenCalledTimes(2);
    expect(speakerStates).toEqual(['foreign', 'owner']);
    expect(liveTexts).toEqual(['bugün hava nasıl']);

    // Sessizlikte sadece kullanıcının sözü + gerçek PCM16 ile tamamlanır
    vi.advanceTimersByTime(650);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(onComplete).toHaveBeenCalledTimes(1);
    const clip = onComplete.mock.calls[0]?.[0];
    expect(clip).toMatchObject({
      liveTranscript: 'bugün hava nasıl',
      hadSpeech: true,
      reason: 'silence',
    });
    expect(clip?.pcm16Base64.length).toBeGreaterThan(16);
  });

  it('owner doğrulandıktan sonra arkadan TV devam ederse 2 ardışık foreign tespitinde kaydı anında keser, PCM verisini kırpar ve TV kelimelerini çıkarır', async () => {
    vi.useFakeTimers();
    const { emitSamples } = setupMockAudioEnv();

    let pushIndex = 0;
    const startDictationStream = vi.fn(async () => ({
      success: true as const,
      data: { sessionId: 'stream-owner', sampleRate: 16_000 },
    }));
    const pushDictationChunk = vi.fn(async () => {
      pushIndex += 1;
      const text =
        pushIndex <= 4
          ? 'hava durumu nasıl'
          : 'hava durumu nasıl akşam haberleri başladı';
      return {
        success: true as const,
        data: { text, isEndpoint: false },
      };
    });
    const finishDictationStream = vi.fn(async () => ({
      success: true as const,
      data: { text: 'hava durumu nasıl akşam haberleri başladı' },
    }));
    const cancelDictationStream = vi.fn(async () => {});

    const streamingClient: StreamingDictationClient = {
      startDictationStream,
      pushDictationChunk,
      finishDictationStream,
      cancelDictationStream,
    };

    // 1. erken kontrol -> owner; 2. ve 3. kuyruk kontrolleri -> foreign (TV devraldı)
    const verdicts: Array<'owner' | 'foreign'> = ['owner', 'foreign', 'foreign'];
    const verifySpeakerChunk = vi.fn(async () => verdicts.shift() ?? 'foreign');
    const liveTexts: string[] = [];
    const onComplete = vi.fn();
    const recorder = new HeySovraVoiceRecorder();

    await recorder.start({
      streamingClient,
      verifySpeakerChunk,
      onLiveTranscript: (text) => liveTexts.push(text),
      onComplete,
    });

    const speech = new Float32Array(4096);
    for (let i = 0; i < speech.length; i += 1) {
      speech[i] = i % 2 === 0 ? 0.14 : -0.14;
    }

    // 4 x 4096 = 16384 örnek -> owner doğrulanır (lastOwnerSamples = 16384, lastOwnerLiveText = 'hava durumu nasıl')
    for (let i = 0; i < 4; i += 1) {
      emitSamples(speech);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(verifySpeakerChunk).toHaveBeenCalledTimes(1);
    expect(liveTexts).toEqual(['hava durumu nasıl']);

    // Sürekli TV sesi geliyor (hiç sessizlik yok): 3 x 4096 = +12288 örnek -> 1. kuyruk kontrolü (foreign)
    for (let i = 0; i < 3; i += 1) {
      emitSamples(speech);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(verifySpeakerChunk).toHaveBeenCalledTimes(2);
    expect(onComplete).not.toHaveBeenCalled();

    // 3 x 4096 = +12288 örnek daha (toplam 40960 örnek) -> 2. ardışık foreign -> anında kesim
    for (let i = 0; i < 3; i += 1) {
      emitSamples(speech);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(verifySpeakerChunk).toHaveBeenCalledTimes(3);
    expect(recorder.isRecording).toBe(false);
    expect(cancelDictationStream).toHaveBeenCalledWith({ sessionId: 'stream-owner' });
    expect(finishDictationStream).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledTimes(1);

    const clip = onComplete.mock.calls[0]?.[0];
    expect(clip).toMatchObject({
      liveTranscript: 'hava durumu nasıl',
      hadSpeech: true,
      reason: 'silence',
    });

    // Kırpılan PCM toplam 40960 örnek yerine lastOwnerSamples + 3200 (~19584 örnek) ile sınırlı olmalı
    const decodedBytes = atob(clip.pcm16Base64).length;
    const decodedSamples = decodedBytes / 2;
    expect(decodedSamples).toBeLessThanOrEqual(16_384 + 3_200);
    expect(decodedSamples).toBeGreaterThanOrEqual(16_384);
  });

  it('verifySpeakerChunk verildiğinde getUserMedia autoGainControl: false ister, verilmediğinde true bırakır', async () => {
    setupMockAudioEnv();
    const getUserMedia = navigator.mediaDevices.getUserMedia as unknown as ReturnType<typeof vi.fn>;

    const recorderWithoutLock = new HeySovraVoiceRecorder();
    await recorderWithoutLock.start({ onComplete: vi.fn() });
    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    recorderWithoutLock.cancel();

    const recorderWithLock = new HeySovraVoiceRecorder();
    await recorderWithLock.start({
      verifySpeakerChunk: vi.fn(async () => 'owner' as const),
      onComplete: vi.fn(),
    });
    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      },
    });
    recorderWithLock.cancel();
  });

  it('pending aşamasında kısık TV streaming metni tek başına speechConfirmed yapmaz ve bitişte son kontrol foreign ise onCancel ile iptal eder', async () => {
    vi.useFakeTimers();
    const { emitSamples } = setupMockAudioEnv();

    const pushDictationChunk = vi.fn(async () => ({
      success: true as const,
      data: { text: 'televizyon reklamı', isEndpoint: false },
    }));
    const finishDictationStream = vi.fn(async () => ({
      success: true as const,
      data: { text: 'televizyon reklamı' },
    }));
    const cancelDictationStream = vi.fn(async () => {});
    const streamingClient: StreamingDictationClient = {
      startDictationStream: vi.fn(async () => ({
        success: true as const,
        data: { sessionId: 'stream-tv-pending', sampleRate: 16_000 },
      })),
      pushDictationChunk,
      finishDictationStream,
      cancelDictationStream,
    };

    const verifySpeakerChunk = vi.fn(async () => 'foreign' as const);
    const speakerStates: Array<'pending' | 'owner' | 'foreign'> = [];
    const onComplete = vi.fn();
    const onCancel = vi.fn();
    const recorder = new HeySovraVoiceRecorder();

    await recorder.start({
      streamingClient,
      verifySpeakerChunk,
      silenceStopMs: 500,
      noSpeechTimeoutMs: 3_000,
      onSpeakerStateChange: (state) => speakerStates.push(state),
      onComplete,
      onCancel,
    });

    // Eşik altında kısık TV sesi (< 0.018) ama Sherpa streaming metin üretiyor:
    // toplam 2 x 4096 = 8192 örnek (< 12800 erken kontrol eşiği).
    const quietTv = new Float32Array(4096).fill(0.008);
    emitSamples(quietTv);
    vi.advanceTimersByTime(150);
    await Promise.resolve();
    await Promise.resolve();
    emitSamples(quietTv);
    vi.advanceTimersByTime(200);
    await Promise.resolve();
    await Promise.resolve();

    expect(pushDictationChunk).toHaveBeenCalledTimes(2);
    // Streaming metni tek başına speechConfirmed=true yapmadığı için silenceStopMs (500ms) sonra kayıt kapanmaz.
    vi.advanceTimersByTime(700);
    await Promise.resolve();
    await Promise.resolve();
    expect(recorder.isRecording).toBe(true);
    expect(onComplete).not.toHaveBeenCalled();

    // Kullanıcı/timeout kaydı bitirdiğinde pending olduğu için son verifySpeakerChunk çalışır -> foreign -> onCancel!
    recorder.stop();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(verifySpeakerChunk).toHaveBeenCalledTimes(1);
    expect(speakerStates).toEqual(['foreign']);
    expect(onComplete).not.toHaveBeenCalled();
    expect(finishDictationStream).not.toHaveBeenCalled();
    expect(cancelDictationStream).toHaveBeenCalledWith({ sessionId: 'stream-tv-pending' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('owner doğrulandıktan sonra >= 0.5 sn (8000 örnek) yeni TV sesi birikip sessizlikle bitince son 1.0 sn kuyruk kontrolü TV metnini kırpar', async () => {
    vi.useFakeTimers();
    const { emitSamples } = setupMockAudioEnv();

    let pushCount = 0;
    const streamingClient: StreamingDictationClient = {
      startDictationStream: vi.fn(async () => ({
        success: true as const,
        data: { sessionId: 'stream-tail-guard', sampleRate: 16_000 },
      })),
      pushDictationChunk: vi.fn(async () => {
        pushCount += 1;
        return {
          success: true as const,
          data: {
            text:
              pushCount <= 4
                ? 'yarın hava nasıl'
                : 'yarın hava nasıl son dakika spor haberleri',
            isEndpoint: false,
          },
        };
      }),
      finishDictationStream: vi.fn(async () => ({
        success: true as const,
        data: { text: 'yarın hava nasıl son dakika spor haberleri' },
      })),
      cancelDictationStream: vi.fn(async () => {}),
    };

    // 1. erken kontrol -> owner, finalize öncesi son 1.0 sn kuyruk kontrolü -> foreign
    const verdicts: Array<'owner' | 'foreign'> = ['owner', 'foreign'];
    const verifySpeakerChunk = vi.fn(async () => verdicts.shift() ?? 'foreign');
    const onComplete = vi.fn();
    const recorder = new HeySovraVoiceRecorder();

    await recorder.start({
      streamingClient,
      verifySpeakerChunk,
      onComplete,
    });

    const speech = new Float32Array(4096);
    for (let i = 0; i < speech.length; i += 1) {
      speech[i] = i % 2 === 0 ? 0.14 : -0.14;
    }

    // 4 x 4096 = 16384 örnek -> owner doğrulanır (lastOwnerSamples = 16384)
    for (let i = 0; i < 4; i += 1) {
      emitSamples(speech);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(verifySpeakerChunk).toHaveBeenCalledTimes(1);

    // 2 x 4096 = +8192 örnek (>= 8000, < 9600 adım olduğu için periyodik kontrol tetiklenmez)
    for (let i = 0; i < 2; i += 1) {
      emitSamples(speech);
      vi.advanceTimersByTime(120);
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(verifySpeakerChunk).toHaveBeenCalledTimes(1);

    // Sessizlik bitişinde son 1.0 sn kuyruk kontrolü çalışır -> foreign -> yalnızca sahibin metni + kırpılmış PCM
    vi.advanceTimersByTime(650);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(verifySpeakerChunk).toHaveBeenCalledTimes(2);
    expect(streamingClient.finishDictationStream).not.toHaveBeenCalled();
    expect(streamingClient.cancelDictationStream).toHaveBeenCalledWith({
      sessionId: 'stream-tail-guard',
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    const clip = onComplete.mock.calls[0]?.[0];
    expect(clip).toMatchObject({
      liveTranscript: 'yarın hava nasıl',
      hadSpeech: true,
      reason: 'silence',
    });
    const decodedSamples = atob(clip.pcm16Base64).length / 2;
    expect(decodedSamples).toBeLessThanOrEqual(16_384 + 3_200);
    expect(decodedSamples).toBeGreaterThanOrEqual(16_384);
  });
});

describe('speaker-lock-check yardımcıları', () => {
  afterEach(() => {
    mockVerifySpeaker.mockReset();
  });

  it('boş veya 16 karakterden kısa base64 verisinde RPC çağırmadan unknown / false döner', async () => {
    const enabledState = { speakerLockEnabled: true, speakerEnrolled: true };

    expect(await checkSpeakerPcm('', 16_000, enabledState)).toBe('unknown');
    expect(await checkSpeakerPcm('short-b64', 16_000, enabledState)).toBe('unknown');
    expect(
      await isForeignVoiceClip({ pcm16Base64: '', sampleRate: 16_000 }, enabledState)
    ).toBe(false);
    expect(mockVerifySpeaker).not.toHaveBeenCalled();
  });

  it('kilit açık ve kayıtlıyken verifySpeaker yanıtını owner / foreign / unknown olarak eşler', async () => {
    const enabledState = { speakerLockEnabled: true, speakerEnrolled: true };
    const validPcm = 'A'.repeat(32);

    mockVerifySpeaker.mockResolvedValueOnce({ checked: true, verified: true, score: 0.91 });
    expect(await checkSpeakerPcm(validPcm, 16_000, enabledState)).toBe('owner');

    mockVerifySpeaker.mockResolvedValueOnce({ checked: true, verified: false, score: 0.21 });
    expect(await checkSpeakerPcm(validPcm, 16_000, enabledState)).toBe('foreign');

    mockVerifySpeaker.mockResolvedValueOnce({ checked: true, verified: false, score: 0.19 });
    expect(
      await isForeignVoiceClip({ pcm16Base64: validPcm, sampleRate: 16_000 }, enabledState)
    ).toBe(true);

    mockVerifySpeaker.mockResolvedValueOnce({ checked: false, verified: true, score: null });
    expect(await checkSpeakerPcm(validPcm, 16_000, enabledState)).toBe('unknown');

    expect(
      await checkSpeakerPcm(validPcm, 16_000, { speakerLockEnabled: false, speakerEnrolled: true })
    ).toBe('unknown');
  });
});
