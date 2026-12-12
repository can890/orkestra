import { cleanDictationText } from '@core/features/voice/api/speech-text';

export const TARGET_SAMPLE_RATE = 16_000 as const;
export const DEFAULT_SILENCE_STOP_MS = 2_200;
export const DEFAULT_NO_SPEECH_TIMEOUT_MS = 6_000;
export const DEFAULT_MAX_CLIP_MS = 30_000;
export const DEFAULT_PARTIAL_PCM_INTERVAL_MS = 1_200;
export const STREAM_DICTATION_CHUNK_SAMPLES = 3_200; // ~200 ms @ 16 kHz
export const MIN_CLIP_DURATION_MS = 280;
const PARTIAL_MAX_WINDOW_SAMPLES = TARGET_SAMPLE_RATE * 12;
const PARTIAL_MIN_SAMPLES = Math.floor(TARGET_SAMPLE_RATE * 0.25);
export const INITIAL_NOISE_FLOOR = 0.005;
export const MIN_NOISE_FLOOR = 0.002;
export const MAX_NOISE_FLOOR = 0.045;
const NOISE_FLOOR_EMA_ALPHA = 0.08;
const MIN_SPEECH_THRESHOLD = 0.01;
export const MIN_SPEECH_HOLD_MS = 90;
const NORMALIZE_MIN_PEAK = 200;
const NORMALIZE_MAX_PEAK = 5_000;
const NORMALIZE_TARGET_PEAK = 13_000;
const NORMALIZE_MAX_GAIN = 5;
const PRE_ROLL_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.35);
const SOFT_END_MS = 300;

export type AudioElementLike = {
  src: string;
  onended: ((event: Event) => void) | null;
  onerror: ((event: Event | string) => void) | null;
  play(): Promise<void>;
  pause(): void;
};

export type HeySovraAudioPlayerDeps = {
  createAudio?: () => AudioElementLike;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
};

export type AudioChunkRequest = {
  messageId: string;
  turnId?: string;
  audioBase64: string;
  mimeType?: string;
  chunkIndex?: number;
  chunkCount?: number;
  isFinalChunk?: boolean;
  autoRelisten?: boolean;
};

export type CompletedAudioTurn = {
  messageId: string;
  turnId?: string;
  isFinalChunk: boolean;
  autoRelisten: boolean;
  stoppedManually: boolean;
};

export type PlaybackSnapshot = {
  playingMessageId: string | null;
  completedTurn?: CompletedAudioTurn | null;
};

/** Float32 mikrofon bloğunu anti-aliasing ortalamasıyla 16 kHz Int16 PCM dizisine indirger. */
export function downsampleToInt16Pcm(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate: number = TARGET_SAMPLE_RATE
): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  if (inputSampleRate === targetSampleRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, input[i] ?? 0));
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return out;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j += 1) {
      sum += input[j] ?? 0;
    }
    const avg = Math.max(-1, Math.min(1, sum / (end - start)));
    out[i] = avg < 0 ? Math.round(avg * 32768) : Math.round(avg * 32767);
  }
  return out;
}

/** Int16 PCM örneklerini base64 dizgesine dönüştürür. */
export function int16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** Float32 ses bloğunun RMS enerji değerini (0..1) hesaplar. */
export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i] ?? 0;
    sumSq += value * value;
  }
  return Math.min(1, Math.sqrt(sumSq / samples.length));
}

/** Ortam gürültü tabanını üstel hareketli ortalama ile [0.002, 0.045] aralığında günceller. */
export function updateNoiseFloor(currentFloor: number, rms: number): number {
  const next = currentFloor * (1 - NOISE_FLOOR_EMA_ALPHA) + rms * NOISE_FLOOR_EMA_ALPHA;
  return Math.max(MIN_NOISE_FLOOR, Math.min(MAX_NOISE_FLOOR, next));
}

/** Güncel gürültü tabanına göre adaptif konuşma eşiğini hesaplar. */
export function computeAdaptiveSpeechThreshold(noiseFloor: number): number {
  const clamped = Math.max(MIN_NOISE_FLOOR, Math.min(MAX_NOISE_FLOOR, noiseFloor));
  return Math.max(MIN_SPEECH_THRESHOLD, clamped * 2.4 + 0.006);
}

/**
 * Kısık mikrofon kayıtlarında tepe genliği 200–5000 aralığındaysa
 * en fazla 5x yumuşak kazançla ~13000 hedefine yaklaştırır.
 */
export function normalizeQuietPcm16(samples: Int16Array): Int16Array {
  if (samples.length === 0) return samples;
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const abs = Math.abs(samples[i] ?? 0);
    if (abs > peak) peak = abs;
  }
  if (peak < NORMALIZE_MIN_PEAK || peak > NORMALIZE_MAX_PEAK) {
    return samples;
  }
  const gain = Math.min(NORMALIZE_MAX_GAIN, NORMALIZE_TARGET_PEAK / peak);
  if (gain <= 1) return samples;

  const normalized = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const scaled = Math.round((samples[i] ?? 0) * gain);
    normalized[i] = Math.max(-32768, Math.min(32767, scaled));
  }
  return normalized;
}

/** Base64 ses verisini tarayıcıda oynatılabilir Blob nesnesine çevirir. */
export function base64ToAudioBlob(audioBase64: string, mimeType = 'audio/wav'): Blob {
  const cleaned = audioBase64.includes(',') ? (audioBase64.split(',').pop() ?? '') : audioBase64;
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || 'audio/wav' });
}

function concatInt16Chunks(chunks: Int16Array[], totalSamples: number): Int16Array {
  const merged = new Int16Array(totalSamples);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

type QueuedAudioChunk = {
  messageId: string;
  turnId?: string;
  audioBase64: string;
  mimeType: string;
  chunkIndex: number;
  chunkCount?: number;
  isFinalChunk: boolean;
  autoRelisten: boolean;
};

/**
 * Asistanın sesli yanıtlarını tek kanalda yönetir; parçalı (streaming) ses olaylarını
 * sırayla kesintisiz kuyruklayıp oynatır, yeni yanıt veya durdurmada kuyruğu anında temizler.
 */
export class HeySovraAudioPlayer {
  private audio: AudioElementLike | null = null;
  private objectUrl: string | null = null;
  private playingMessageId: string | null = null;
  private activeGroupKey: string | null = null;
  private nextChunkIndex = 0;
  private readonly pendingChunks = new Map<number, QueuedAudioChunk>();
  private lastCompletedTurn: CompletedAudioTurn | null = null;
  private readonly listeners = new Set<(snapshot: PlaybackSnapshot) => void>();

  constructor(private readonly deps: HeySovraAudioPlayerDeps = {}) {}

  getSnapshot(): PlaybackSnapshot {
    return {
      playingMessageId: this.playingMessageId,
      completedTurn: this.lastCompletedTurn,
    };
  }

  subscribe(listener: (snapshot: PlaybackSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private releaseActiveAudioElement(): void {
    if (this.audio) {
      this.audio.onended = null;
      this.audio.onerror = null;
      try {
        this.audio.pause();
      } catch {
        // Test veya kapatılmış ortamda pause yoksayılabilir.
      }
      this.audio = null;
    }
    if (this.objectUrl) {
      const revoke =
        this.deps.revokeObjectURL ??
        (typeof URL !== 'undefined' ? URL.revokeObjectURL.bind(URL) : () => undefined);
      revoke(this.objectUrl);
      this.objectUrl = null;
    }
  }

  stop(): void {
    this.releaseActiveAudioElement();
    this.pendingChunks.clear();
    this.activeGroupKey = null;
    this.nextChunkIndex = 0;
    this.lastCompletedTurn = null;
    if (this.playingMessageId !== null) {
      this.playingMessageId = null;
      this.emit();
    }
  }

  async play(messageId: string, audioBase64: string, mimeType = 'audio/wav'): Promise<boolean> {
    this.stop();
    if (!audioBase64.trim()) return false;
    return this.enqueueChunk({
      messageId,
      audioBase64,
      mimeType,
      chunkIndex: 0,
      chunkCount: 1,
      isFinalChunk: true,
      autoRelisten: false,
    });
  }

  async enqueueChunk(chunk: AudioChunkRequest): Promise<boolean> {
    if (!chunk.audioBase64.trim()) return false;
    const groupKey = chunk.turnId || chunk.messageId;
    const resolvedIndex =
      typeof chunk.chunkIndex === 'number' && Number.isFinite(chunk.chunkIndex) && chunk.chunkIndex >= 0
        ? Math.floor(chunk.chunkIndex)
        : 0;
    const isFinalChunk =
      chunk.isFinalChunk === true ||
      (typeof chunk.chunkCount === 'number' && resolvedIndex >= chunk.chunkCount - 1) ||
      (chunk.chunkIndex === undefined && chunk.chunkCount === undefined);

    if (this.activeGroupKey !== null && this.activeGroupKey !== groupKey) {
      this.stop();
    }

    if (this.activeGroupKey === null) {
      this.activeGroupKey = groupKey;
      this.nextChunkIndex = 0;
      this.lastCompletedTurn = null;
    }

    if (resolvedIndex < this.nextChunkIndex) {
      // Zaten oynatılmış parça tekrar geldiyse yoksay.
      return true;
    }

    this.pendingChunks.set(resolvedIndex, {
      messageId: chunk.messageId,
      turnId: chunk.turnId,
      audioBase64: chunk.audioBase64,
      mimeType: chunk.mimeType || 'audio/wav',
      chunkIndex: resolvedIndex,
      chunkCount: chunk.chunkCount,
      isFinalChunk,
      autoRelisten: chunk.autoRelisten === true,
    });

    if (this.audio !== null) {
      // Şu an bir parça çalıyor; sırası gelince kesintisiz devam edecek.
      return true;
    }

    return this.playNextReadyChunk();
  }

  private async playNextReadyChunk(): Promise<boolean> {
    const next = this.pendingChunks.get(this.nextChunkIndex);
    if (!next) return false;
    this.pendingChunks.delete(this.nextChunkIndex);
    this.nextChunkIndex += 1;

    const blob = base64ToAudioBlob(next.audioBase64, next.mimeType);
    const createUrl =
      this.deps.createObjectURL ??
      (typeof URL !== 'undefined' ? URL.createObjectURL.bind(URL) : null);
    const createAudio =
      this.deps.createAudio ??
      (typeof Audio !== 'undefined' ? () => new Audio() as unknown as AudioElementLike : null);

    if (!createUrl || !createAudio) {
      this.stop();
      return false;
    }

    const url = createUrl(blob);
    const audio = createAudio();
    this.releaseActiveAudioElement();
    this.objectUrl = url;
    this.audio = audio;
    this.lastCompletedTurn = null;
    this.playingMessageId = next.messageId;
    this.emit();

    const finishChunk = () => {
      if (this.audio !== audio) return;
      this.releaseActiveAudioElement();

      if (this.pendingChunks.has(this.nextChunkIndex)) {
        void this.playNextReadyChunk();
        return;
      }

      if (next.isFinalChunk) {
        this.activeGroupKey = null;
        this.nextChunkIndex = 0;
        this.pendingChunks.clear();
        this.lastCompletedTurn = {
          messageId: next.messageId,
          turnId: next.turnId,
          isFinalChunk: true,
          autoRelisten: next.autoRelisten,
          stoppedManually: false,
        };
      }
      this.playingMessageId = null;
      this.emit();
    };

    audio.onended = finishChunk;
    audio.onerror = finishChunk;
    audio.src = url;

    try {
      await audio.play();
      return true;
    } catch {
      finishChunk();
      return false;
    }
  }
}

export type StreamingDictationClient = {
  startDictationStream: (
    input: { language?: string },
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ) => Promise<
    | { success: true; data: { sessionId: string; sampleRate: number } }
    | { success: false; error: unknown }
  >;
  pushDictationChunk: (
    input: { sessionId: string; pcm16Base64: string; sampleRate?: number },
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ) => Promise<
    | { success: true; data: { text: string; isEndpoint: boolean } }
    | { success: false; error: unknown }
  >;
  finishDictationStream: (
    input: { sessionId: string },
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ) => Promise<
    | { success: true; data: { text: string; languageCode?: string } }
    | { success: false; error: unknown }
  >;
  cancelDictationStream: (input: { sessionId: string }) => Promise<unknown>;
};

export type CapturedVoiceClip = {
  pcm16Base64: string;
  sampleRate: typeof TARGET_SAMPLE_RATE;
  durationMs: number;
  hadSpeech: boolean;
  reason: 'manual' | 'silence' | 'timeout';
  /** Canlı akış motoru (sherpa-onnx) konuşma sırasında çözümlediyse hazır temiz metin. */
  liveTranscript?: string;
};

export type VoiceRecorderOptions = {
  silenceStopMs?: number;
  noSpeechTimeoutMs?: number;
  maxClipMs?: number;
  partialIntervalMs?: number;
  streamingClient?: StreamingDictationClient | null;
  language?: string;
  onLevel?: (normalizedLevel: number) => void;
  onLiveTranscript?: (text: string) => void;
  onPartialPcm?: (pcmBase64: string) => void;
  onComplete: (clip: CapturedVoiceClip) => void;
  onCancel?: () => void;
  onError?: (message: string) => void;
};

type ActiveStreamingDictation = {
  client: StreamingDictationClient;
  sessionId: string;
  sampleRate: number;
  abort: AbortController;
  pcmQueue: Int16Array[];
  queuedSamples: number;
  nextChunk: number;
  inFlight: Promise<void> | null;
  lastLiveText: string;
  failed: boolean;
};

type ActiveRecording = {
  stream: MediaStream;
  audioCtx: AudioContext;
  sourceNode: MediaStreamAudioSourceNode;
  processorNode: ScriptProcessorNode;
  silentGain: GainNode;
  chunks: Int16Array[];
  quietTail: Int16Array[];
  totalSamples: number;
  startedAt: number;
  noiseFloor: number;
  speechStartedAt: number | null;
  speechConfirmed: boolean;
  lastSpeechAt: number;
  lastPartialEmitAt: number;
  lastPartialSamples: number;
  checkTimer: ReturnType<typeof setInterval>;
  stopped: boolean;
  streaming: ActiveStreamingDictation | null;
  speechPeak: number;
  streamAbort: AbortController;
  options: VoiceRecorderOptions;
};

/**
 * WebAudio API ile 16 kHz mono PCM16 kayıt alır, adaptif gürültü tabanıyla
 * konuşma algılar ve sessizlikte otomatik durur.
 */
export class HeySovraVoiceRecorder {
  private active: ActiveRecording | null = null;
  private sessionGeneration = 0;

  get isRecording(): boolean {
    return this.active !== null && !this.active.stopped;
  }

  async start(options: VoiceRecorderOptions): Promise<boolean> {
    this.cancel();
    const sessionGen = this.sessionGeneration;

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      options.onError?.('Bu ortamda mikrofon kaydı desteklenmiyor.');
      return false;
    }

    const AudioCtx =
      typeof window !== 'undefined'
        ? window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined;

    if (!AudioCtx) {
      options.onError?.('Ses motoru bu pencerede kullanılamıyor.');
      return false;
    }

    const streamAbort = new AbortController();
    const streamingClient = options.streamingClient ?? null;
    const micPromise = navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      },
    });
    const streamStartPromise = streamingClient
      ? streamingClient
          .startDictationStream(
            { language: options.language ?? 'tr' },
            { signal: streamAbort.signal, timeoutMs: 8_000 }
          )
          .catch(() => null)
      : Promise.resolve(null);

    // Canlı yazım hazırlanırken mikrofonu bekletme. İlk heceler de tam kayıtta kalır.
    const [micResult] = await Promise.allSettled([micPromise]);
    const cancelStartedStream = () => {
      streamAbort.abort();
      void streamStartPromise.then((result) => {
        if (streamingClient && result?.success) {
          void streamingClient.cancelDictationStream({ sessionId: result.data.sessionId }).catch(() => {});
        }
      });
    };

    if (micResult.status === 'rejected') {
      cancelStartedStream();
      if (sessionGen !== this.sessionGeneration) {
        return false;
      }
      const error = micResult.reason;
      const name = error instanceof DOMException ? error.name : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        options.onError?.('Mikrofon izni verilmedi. Sistem ayarlarından Sovra için izin ver.');
      } else if (name === 'NotFoundError') {
        options.onError?.('Kullanılabilir bir mikrofon bulunamadı.');
      } else {
        options.onError?.('Mikrofon başlatılamadı.');
      }
      return false;
    }

    const stream = micResult.value;

    // Başlatma sırasında cancel() veya yeni start() çağrıldıysa akışı anında serbest bırak.
    if (sessionGen !== this.sessionGeneration) {
      cancelStartedStream();
      stream.getTracks().forEach((track) => track.stop());
      return false;
    }

    const audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      await Promise.race([
        audioCtx.resume().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
      ]);
    }

    // AudioContext.resume() beklenirken iptal edildiyse hem akışı hem ses bağlamını hemen kapat.
    if (sessionGen !== this.sessionGeneration) {
      cancelStartedStream();
      if (audioCtx.state !== 'closed') {
        void audioCtx.close().catch(() => undefined);
      }
      stream.getTracks().forEach((track) => track.stop());
      return false;
    }

    let sourceNode: MediaStreamAudioSourceNode;
    let processorNode: ScriptProcessorNode;
    let silentGain: GainNode;
    try {
      sourceNode = audioCtx.createMediaStreamSource(stream);
      processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
      silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
    } catch {
      cancelStartedStream();
      if (audioCtx.state !== 'closed') {
        void audioCtx.close().catch(() => undefined);
      }
      stream.getTracks().forEach((track) => track.stop());
      options.onError?.('Ses motoru bu pencerede başlatılamadı.');
      return false;
    }

    const now = Date.now();
    const silenceStopMs = options.silenceStopMs ?? DEFAULT_SILENCE_STOP_MS;
    const noSpeechTimeoutMs = options.noSpeechTimeoutMs ?? DEFAULT_NO_SPEECH_TIMEOUT_MS;
    const maxClipMs = options.maxClipMs ?? DEFAULT_MAX_CLIP_MS;
    const partialIntervalMs = Math.max(
      250,
      options.partialIntervalMs ?? DEFAULT_PARTIAL_PCM_INTERVAL_MS
    );

    const recording: ActiveRecording = {
      stream,
      audioCtx,
      sourceNode,
      processorNode,
      silentGain,
      chunks: [],
      totalSamples: 0,
      quietTail: [],
      startedAt: now,
      noiseFloor: INITIAL_NOISE_FLOOR,
      speechStartedAt: null,
      speechConfirmed: false,
      lastSpeechAt: now,
      lastPartialEmitAt: now,
      lastPartialSamples: 0,
      stopped: false,
      streaming: null,
      speechPeak: 0,
      streamAbort,
      options,
      checkTimer: setInterval(() => {
        if (recording.stopped) return;
        const current = Date.now();
        const elapsed = current - recording.startedAt;
        if (elapsed >= maxClipMs) {
          this.finalize(recording, 'timeout');
          return;
        }
        if (recording.speechConfirmed && current - recording.lastSpeechAt >= silenceStopMs) {
          this.finalize(recording, 'silence');
          return;
        }
        if (!recording.speechConfirmed && elapsed >= noSpeechTimeoutMs) {
          this.finalize(recording, 'timeout');
        }
      }, 100),
    };

    processorNode.onaudioprocess = (event) => {
      if (recording.stopped) return;
      const channel = event.inputBuffer.getChannelData(0);
      const rms = computeRms(channel);
      const normalized = Math.min(1, rms * 5.2);
      recording.options.onLevel?.(normalized);

      const sampleNow = Date.now();
      const startLevel = computeAdaptiveSpeechThreshold(recording.noiseFloor);
      // Konuşma başladıktan sonra daha yumuşak heceleri de tut. Tek bir yüksek ses
      // tüm cümle boyunca eşiği yukarıda tutmasın.
      const keepLevel = Math.max(
        startLevel * 0.65,
        Math.min(0.045, recording.speechPeak * 0.18)
      );
      if (rms >= (recording.speechConfirmed ? keepLevel : startLevel)) {
        recording.speechStartedAt ??= sampleNow;
        recording.speechPeak = Math.max(rms, recording.speechPeak * 0.96);
        const speechMs = sampleNow - recording.speechStartedAt + (channel.length * 1000) / audioCtx.sampleRate;
        if (speechMs >= MIN_SPEECH_HOLD_MS) recording.speechConfirmed = true;
        recording.lastSpeechAt = sampleNow;
      } else if (!recording.speechConfirmed) {
        recording.speechStartedAt = null;
        recording.speechPeak = 0;
        recording.noiseFloor = updateNoiseFloor(recording.noiseFloor, rms);
      }

      const pcm16 = downsampleToInt16Pcm(channel, audioCtx.sampleRate, TARGET_SAMPLE_RATE);
      if (pcm16.length === 0) return;
      if (recording.speechConfirmed && sampleNow - recording.lastSpeechAt > SOFT_END_MS) {
        // Duraklamanın son iki bloğunu beklet. Yeniden konuşulursa ilk sessiz
        // ünsüzler kaybolmaz, daha eski ortam sesleri aynı uzunlukta sessizliğe dönüşür.
        recording.quietTail.push(pcm16);
        if (recording.quietTail.length <= 2) return;
        const quiet = recording.quietTail.shift()!;
        quiet.fill(0);
        recording.chunks.push(quiet);
        recording.totalSamples += quiet.length;
        if (recording.streaming && !recording.streaming.failed) {
          this.queueSpeech(recording, recording.streaming);
        }
        return;
      }
      for (const prior of recording.quietTail) {
        recording.chunks.push(prior);
        recording.totalSamples += prior.length;
      }
      recording.quietTail.length = 0;
      recording.chunks.push(pcm16);
      recording.totalSamples += pcm16.length;
      if (!recording.speechConfirmed) {
        // Beklerken sadece ilk hece için kısa bir tampon tut, ortamı yazıya gönderme.
        while (recording.totalSamples - recording.chunks[0]!.length >= PRE_ROLL_SAMPLES) {
          recording.totalSamples -= recording.chunks.shift()!.length;
        }
        return;
      }
      const liveStream = recording.streaming;
      if (liveStream && !liveStream.failed) {
        this.queueSpeech(recording, liveStream);
        return;
      }
      if (
        recording.options.onPartialPcm &&
        recording.totalSamples > recording.lastPartialSamples &&
        recording.totalSamples >= PARTIAL_MIN_SAMPLES &&
        sampleNow - recording.lastPartialEmitAt >= partialIntervalMs
      ) {
        recording.lastPartialEmitAt = sampleNow;
        recording.lastPartialSamples = recording.totalSamples;
        try {
          const merged = concatInt16Chunks(recording.chunks, recording.totalSamples);
          const windowed =
            merged.length > PARTIAL_MAX_WINDOW_SAMPLES
              ? merged.subarray(merged.length - PARTIAL_MAX_WINDOW_SAMPLES)
              : merged;
          const normalizedPcm = normalizeQuietPcm16(windowed);
          recording.options.onPartialPcm(int16ToBase64(normalizedPcm));
        } catch {
          // Ara transkript hatası aktif kaydı bozmaz.
        }
      }
    };

    sourceNode.connect(processorNode);
    processorNode.connect(silentGain);
    silentGain.connect(audioCtx.destination);

    this.active = recording;
    void streamStartPromise.then((result) => {
      if (!streamingClient || !result?.success) return;
      const { sessionId, sampleRate } = result.data;
      if (recording.stopped || this.active !== recording || (sampleRate && sampleRate !== TARGET_SAMPLE_RATE)) {
        void streamingClient.cancelDictationStream({ sessionId }).catch(() => {});
        return;
      }
      recording.streaming = {
        client: streamingClient,
        sessionId,
        sampleRate: TARGET_SAMPLE_RATE,
        abort: streamAbort,
        pcmQueue: [],
        queuedSamples: 0,
        nextChunk: 0,
        inFlight: null,
        lastLiveText: '',
        failed: false,
      };
      if (recording.speechConfirmed) this.queueSpeech(recording, recording.streaming);
    });
    return true;
  }

  stop(): void {
    if (!this.active || this.active.stopped) return;
    this.finalize(this.active, 'manual');
  }

  cancel(): void {
    this.sessionGeneration += 1;
    const current = this.active;
    if (!current) return;
    current.stopped = true;
    current.streamAbort.abort();
    this.cancelStreaming(current.streaming);
    this.cleanup(current);
    current.options.onLevel?.(0);
    current.options.onCancel?.();
  }

  private queueSpeech(recording: ActiveRecording, stream: ActiveStreamingDictation): void {
    while (stream.nextChunk < recording.chunks.length) {
      const chunk = recording.chunks[stream.nextChunk++]!;
      stream.pcmQueue.push(chunk);
      stream.queuedSamples += chunk.length;
    }
    if (stream.queuedSamples >= STREAM_DICTATION_CHUNK_SAMPLES && !stream.inFlight) {
      void this.drainStreamingQueue(recording, stream, false);
    }
  }

  private drainStreamingQueue(
    recording: ActiveRecording,
    streaming: ActiveStreamingDictation,
    forceFlush: boolean
  ): Promise<void> {
    if (streaming.failed || streaming.queuedSamples === 0) return Promise.resolve();
    if (streaming.inFlight) return streaming.inFlight;
    if (!forceFlush && streaming.queuedSamples < STREAM_DICTATION_CHUNK_SAMPLES) {
      return Promise.resolve();
    }

    const work = (async () => {
      try {
        while (!streaming.failed && streaming.queuedSamples > 0) {
          if (
            !forceFlush &&
            !recording.stopped &&
            streaming.queuedSamples < STREAM_DICTATION_CHUNK_SAMPLES
          ) {
            break;
          }
          const batch = concatInt16Chunks(streaming.pcmQueue, streaming.queuedSamples);
          streaming.pcmQueue = [];
          streaming.queuedSamples = 0;

          const res = await streaming.client.pushDictationChunk(
            {
              sessionId: streaming.sessionId,
              pcm16Base64: int16ToBase64(batch),
              sampleRate: streaming.sampleRate,
            },
            { signal: streaming.abort.signal, timeoutMs: 8_000 }
          );
          if (streaming.failed || streaming.abort.signal.aborted) return;
          if (!res.success) {
            streaming.failed = true;
            void streaming.client
              .cancelDictationStream({ sessionId: streaming.sessionId })
              .catch(() => {});
            return;
          }

          const cleaned = cleanDictationText(res.data.text, { removeFillerWords: true });
          if (cleaned && cleaned !== streaming.lastLiveText) {
            streaming.lastLiveText = cleaned;
            if (!recording.stopped) recording.options.onLiveTranscript?.(cleaned);
          }
        }
      } catch {
        streaming.failed = true;
        void streaming.client
          .cancelDictationStream({ sessionId: streaming.sessionId })
          .catch(() => {});
      }
    })().finally(() => {
      if (streaming.inFlight === work) {
        streaming.inFlight = null;
      }
    });

    streaming.inFlight = work;
    return work;
  }

  private cancelStreaming(streaming: ActiveStreamingDictation | null): void {
    if (!streaming) return;
    streaming.failed = true;
    streaming.abort.abort();
    void streaming.client
      .cancelDictationStream({ sessionId: streaming.sessionId })
      .catch(() => {});
  }

  private async finalizeStreaming(
    recording: ActiveRecording,
    streaming: ActiveStreamingDictation,
    merged: Int16Array,
    durationMs: number,
    hadSpeech: boolean,
    reason: CapturedVoiceClip['reason']
  ): Promise<void> {
    try {
      if (streaming.inFlight) {
        await streaming.inFlight.catch(() => undefined);
      }
      if (!streaming.failed && streaming.queuedSamples > 0) {
        await this.drainStreamingQueue(recording, streaming, true).catch(() => undefined);
      }
      if (!streaming.failed) {
        const finished = await streaming.client
          .finishDictationStream(
            { sessionId: streaming.sessionId },
            { signal: streaming.abort.signal, timeoutMs: 5_000 }
          )
          .catch(() => null);
        // Sonuç gelmediyse eksik ara metni göndermek yerine tam sesi çöz.
        const rawFinal = finished?.success ? finished.data.text.trim() : '';
        const cleaned =
          cleanDictationText(rawFinal, { removeFillerWords: true }) || rawFinal;
        if (cleaned) {
          const normalized = normalizeQuietPcm16(merged);
          recording.options.onComplete({
            pcm16Base64: int16ToBase64(normalized),
            sampleRate: TARGET_SAMPLE_RATE,
            durationMs,
            hadSpeech: true,
            reason,
            liveTranscript: cleaned,
          });
          return;
        }
      }
    } catch {
      // Canlı akış bitirilemezse aşağıdaki toplu PCM yedeğine temizce düş.
    }

    void streaming.client
      .cancelDictationStream({ sessionId: streaming.sessionId })
      .catch(() => {});

    if (reason === 'timeout' && !hadSpeech) {
      recording.options.onCancel?.();
      return;
    }

    const normalized = normalizeQuietPcm16(merged);
    recording.options.onComplete({
      pcm16Base64: int16ToBase64(normalized),
      sampleRate: TARGET_SAMPLE_RATE,
      durationMs,
      hadSpeech,
      reason,
    });
  }

  private finalize(recording: ActiveRecording, reason: CapturedVoiceClip['reason']): void {
    if (recording.stopped) return;
    recording.stopped = true;
    const durationMs = Date.now() - recording.startedAt;
    const merged = concatInt16Chunks(recording.chunks, recording.totalSamples);
    const hadSpeech = recording.speechConfirmed;
    const streaming = recording.streaming;
    this.cleanup(recording);
    recording.options.onLevel?.(0);

    if (!streaming) recording.streamAbort.abort();
    if (merged.length === 0 || durationMs < MIN_CLIP_DURATION_MS) {
      this.cancelStreaming(streaming);
      recording.options.onCancel?.();
      return;
    }

    if (!hadSpeech && (reason !== 'manual' || recording.speechStartedAt === null)) {
      this.cancelStreaming(streaming);
      recording.options.onCancel?.();
      return;
    }

    if (streaming && !streaming.failed) {
      void this.finalizeStreaming(recording, streaming, merged, durationMs, hadSpeech, reason);
      return;
    }

    const normalized = normalizeQuietPcm16(merged);

    recording.options.onComplete({
      pcm16Base64: int16ToBase64(normalized),
      sampleRate: TARGET_SAMPLE_RATE,
      durationMs,
      hadSpeech,
      reason,
    });
  }

  private cleanup(recording: ActiveRecording): void {
    clearInterval(recording.checkTimer);
    try {
      recording.processorNode.onaudioprocess = null;
      recording.sourceNode.disconnect();
      recording.processorNode.disconnect();
      recording.silentGain.disconnect();
    } catch {
      // Düğümler zaten ayrılmış olabilir.
    }
    if (recording.audioCtx.state !== 'closed') {
      void recording.audioCtx.close().catch(() => undefined);
    }
    recording.stream.getTracks().forEach((track) => track.stop());
    if (this.active === recording) {
      this.active = null;
    }
  }
}
