import { cleanDictationText } from '@core/features/voice/api/speech-text';

export const TARGET_SAMPLE_RATE = 16_000 as const;
export const DEFAULT_SILENCE_STOP_MS = 580;
export const DEFAULT_NO_SPEECH_TIMEOUT_MS = 6_000;
export const DEFAULT_MAX_CLIP_MS = 15_000;
export const DEFAULT_PARTIAL_PCM_INTERVAL_MS = 1_200;
export const STREAM_DICTATION_CHUNK_SAMPLES = 3_200; // ~200 ms @ 16 kHz
export const MIN_CLIP_DURATION_MS = 280;
const PARTIAL_MAX_WINDOW_SAMPLES = TARGET_SAMPLE_RATE * 12;
const PARTIAL_MIN_SAMPLES = Math.floor(TARGET_SAMPLE_RATE * 0.25);
export const INITIAL_NOISE_FLOOR = 0.005;
export const MIN_NOISE_FLOOR = 0.002;
export const MAX_NOISE_FLOOR = 0.045;
export const NOISE_CALIBRATION_MS = 120;
const NOISE_FLOOR_EMA_ALPHA = 0.08;
const MIN_SPEECH_THRESHOLD = 0.01;
export const MIN_SPEECH_HOLD_MS = 90;
const NORMALIZE_MIN_PEAK = 200;
const NORMALIZE_MAX_PEAK = 5_000;
const NORMALIZE_TARGET_PEAK = 13_000;
const NORMALIZE_MAX_GAIN = 5;
const SPEAKER_EARLY_CHECK_MIN_SAMPLES = 12_800; // ~0.8 sn @ 16 kHz
const SPEAKER_EARLY_CHECK_MAX_SAMPLES = 48_000; // 3 sn @ 16 kHz
const SPEAKER_TRAILING_WINDOW_SAMPLES = 16_000; // ~1.0 sn @ 16 kHz
const SPEAKER_TRAILING_STEP_SAMPLES = 9_600; // ~0.6 sn @ 16 kHz
const SPEAKER_FINAL_TAIL_MIN_NEW_SAMPLES = 8_000; // ~0.5 sn @ 16 kHz
const SPEAKER_UNKNOWN_RETRY_SAMPLES = 6_400; // ~0.4 sn @ 16 kHz
const SPEAKER_OWNER_CUTOFF_MARGIN_SAMPLES = 3_200; // ~200 ms @ 16 kHz
const SPEAKER_TRAILING_FOREIGN_CUTOFF_HITS = 2;
const SPEAKER_MAX_FOREIGN_RESETS = 8;
const SPEAKER_FOREIGN_TIMEOUT_FLOOR_MS = 9_000;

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

function sliceInt16Chunks(
  chunks: Int16Array[],
  totalSamples: number,
  startSample: number,
  endSample: number = totalSamples
): Int16Array {
  const clampedStart = Math.max(0, Math.min(totalSamples, startSample));
  const clampedEnd = Math.max(clampedStart, Math.min(totalSamples, endSample));
  const length = clampedEnd - clampedStart;
  if (length <= 0) return new Int16Array(0);
  const out = new Int16Array(length);
  let cursor = 0;
  let written = 0;
  for (const chunk of chunks) {
    const chunkEnd = cursor + chunk.length;
    if (chunkEnd > clampedStart && cursor < clampedEnd) {
      const from = Math.max(0, clampedStart - cursor);
      const to = Math.min(chunk.length, clampedEnd - cursor);
      out.set(chunk.subarray(from, to), written);
      written += to - from;
    }
    cursor = chunkEnd;
    if (cursor >= clampedEnd) break;
  }
  return out;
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
  verifySpeakerChunk?: (
    pcm16Base64: string,
    sampleRate: number
  ) => Promise<'owner' | 'foreign' | 'unknown'>;
  onSpeakerStateChange?: (state: 'pending' | 'owner' | 'foreign') => void;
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
  streamingRestartGen: number;
  speakerState: 'pending' | 'owner';
  speakerCheckInFlight: boolean;
  speechStartSample: number;
  lastSpeakerCheckSamples: number;
  lastOwnerSamples: number;
  lastOwnerLiveText: string;
  trailingForeignHits: number;
  foreignResets: number;
  lastRms: number;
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
        autoGainControl: !options.verifySpeakerChunk,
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

    const [micResult, streamStartResult] = await Promise.allSettled([
      micPromise,
      streamStartPromise,
    ]);

    const startedStream =
      streamStartResult.status === 'fulfilled' && streamStartResult.value?.success
        ? streamStartResult.value.data
        : null;

    const cancelStartedStream = () => {
      streamAbort.abort();
      if (streamingClient && startedStream) {
        void streamingClient.cancelDictationStream({ sessionId: startedStream.sessionId }).catch(() => {});
      }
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

    const streamingState: ActiveStreamingDictation | null =
      streamingClient && startedStream
        ? {
            client: streamingClient,
            sessionId: startedStream.sessionId,
            sampleRate: startedStream.sampleRate || TARGET_SAMPLE_RATE,
            abort: streamAbort,
            pcmQueue: [],
            queuedSamples: 0,
            inFlight: null,
            lastLiveText: '',
            failed: false,
          }
        : null;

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
      startedAt: now,
      noiseFloor: INITIAL_NOISE_FLOOR,
      speechStartedAt: null,
      speechConfirmed: false,
      lastSpeechAt: now,
      lastPartialEmitAt: now,
      lastPartialSamples: 0,
      stopped: false,
      streaming: streamingState,
      streamingRestartGen: 0,
      speakerState: 'pending',
      speakerCheckInFlight: false,
      speechStartSample: 0,
      lastSpeakerCheckSamples: 0,
      lastOwnerSamples: 0,
      lastOwnerLiveText: '',
      trailingForeignHits: 0,
      foreignResets: 0,
      lastRms: 0,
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
        const effectiveNoSpeechTimeoutMs =
          options.verifySpeakerChunk && recording.foreignResets > 0
            ? Math.max(noSpeechTimeoutMs, SPEAKER_FOREIGN_TIMEOUT_FLOOR_MS)
            : noSpeechTimeoutMs;
        if (!recording.speechConfirmed && elapsed >= effectiveNoSpeechTimeoutMs) {
          this.finalize(recording, 'timeout');
        }
      }, 100),
    };

    processorNode.onaudioprocess = (event) => {
      if (recording.stopped) return;
      const channel = event.inputBuffer.getChannelData(0);
      const rms = computeRms(channel);
      recording.lastRms = rms;
      const normalized = Math.min(1, rms * 5.2);
      recording.options.onLevel?.(normalized);

      const sampleNow = Date.now();
      const elapsed = sampleNow - recording.startedAt;
      const isCalibrating = elapsed < NOISE_CALIBRATION_MS;
      if (isCalibrating) {
        recording.noiseFloor = updateNoiseFloor(recording.noiseFloor, rms);
      }

      const speechThreshold = computeAdaptiveSpeechThreshold(recording.noiseFloor);
      if (rms >= speechThreshold) {
        if (recording.speechStartedAt === null) {
          recording.speechStartedAt = sampleNow;
          recording.speechStartSample = recording.totalSamples;
        } else if (sampleNow - recording.speechStartedAt >= MIN_SPEECH_HOLD_MS) {
          recording.speechConfirmed = true;
        }
        recording.lastSpeechAt = sampleNow;
      } else {
        if (!recording.speechConfirmed) {
          recording.speechStartedAt = null;
        }
        if (!isCalibrating) {
          recording.noiseFloor = updateNoiseFloor(recording.noiseFloor, rms);
        }
      }

      const targetSr = recording.streaming?.sampleRate ?? TARGET_SAMPLE_RATE;
      const pcm16 = downsampleToInt16Pcm(channel, audioCtx.sampleRate, targetSr);
      let liveStreamActive = false;
      if (pcm16.length > 0) {
        recording.chunks.push(pcm16);
        recording.totalSamples += pcm16.length;

        const liveStream = recording.streaming;
        if (liveStream && !liveStream.failed) {
          liveStreamActive = true;
          liveStream.pcmQueue.push(pcm16);
          liveStream.queuedSamples += pcm16.length;
          if (liveStream.queuedSamples >= STREAM_DICTATION_CHUNK_SAMPLES && !liveStream.inFlight) {
            void this.drainStreamingQueue(recording, liveStream, false);
          }
        }
      }

      if (recording.options.verifySpeakerChunk) {
        this.maybeCheckSpeaker(recording, targetSr);
      }

      if (liveStreamActive) {
        return;
      }

      const speakerAllowsPartial =
        !recording.options.verifySpeakerChunk ||
        (recording.speakerState === 'owner' && recording.trailingForeignHits === 0);
      if (
        speakerAllowsPartial &&
        recording.options.onPartialPcm &&
        (recording.speechConfirmed || recording.speechStartedAt !== null) &&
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
    if (current.streaming) {
      current.streaming.failed = true;
      current.streaming.abort.abort();
      void current.streaming.client
        .cancelDictationStream({ sessionId: current.streaming.sessionId })
        .catch(() => {});
    }
    this.cleanup(current);
    current.options.onLevel?.(0);
    current.options.onCancel?.();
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
            const speakerAllowsConfirm =
              !recording.options.verifySpeakerChunk || recording.speakerState === 'owner';
            if (!recording.speechConfirmed && speakerAllowsConfirm) {
              recording.speechConfirmed = true;
              recording.lastSpeechAt = Date.now();
            }
            const canEmitLive =
              !recording.options.verifySpeakerChunk ||
              (recording.speakerState === 'owner' && recording.trailingForeignHits === 0);
            if (!recording.stopped && canEmitLive) {
              recording.options.onLiveTranscript?.(cleaned);
            }
            if (!recording.stopped && recording.options.verifySpeakerChunk) {
              this.maybeCheckSpeaker(recording, streaming.sampleRate);
            }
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

  private maybeCheckSpeaker(recording: ActiveRecording, targetSr: number): void {
    const verifySpeakerChunk = recording.options.verifySpeakerChunk;
    if (!verifySpeakerChunk || recording.stopped || recording.speakerCheckInFlight) return;

    if (recording.speakerState === 'pending') {
      const hasSpeechSignal =
        recording.speechConfirmed || Boolean(recording.streaming?.lastLiveText);
      if (!hasSpeechSignal) return;
      const speechSamples = recording.totalSamples - recording.speechStartSample;
      if (speechSamples < SPEAKER_EARLY_CHECK_MIN_SAMPLES) return;
      if (
        recording.lastSpeakerCheckSamples > 0 &&
        recording.totalSamples - recording.lastSpeakerCheckSamples < SPEAKER_UNKNOWN_RETRY_SAMPLES
      ) {
        return;
      }

      const endSample = recording.totalSamples;
      const startSample = Math.max(
        recording.speechStartSample,
        endSample - SPEAKER_EARLY_CHECK_MAX_SAMPLES
      );
      const sampleSlice = sliceInt16Chunks(
        recording.chunks,
        recording.totalSamples,
        startSample,
        endSample
      );
      if (sampleSlice.length === 0) return;
      const pcm16Base64 = int16ToBase64(normalizeQuietPcm16(sampleSlice));

      recording.speakerCheckInFlight = true;
      void verifySpeakerChunk(pcm16Base64, targetSr)
        .catch(() => 'unknown' as const)
        .then((verdict) => {
          recording.speakerCheckInFlight = false;
          if (recording.stopped || this.active !== recording) return;

          if (verdict === 'owner') {
            recording.speakerState = 'owner';
            recording.lastOwnerSamples = recording.totalSamples;
            recording.lastOwnerLiveText = recording.streaming?.lastLiveText ?? '';
            recording.lastSpeakerCheckSamples = recording.totalSamples;
            recording.trailingForeignHits = 0;
            if (!recording.speechConfirmed && recording.lastOwnerLiveText) {
              recording.speechConfirmed = true;
              recording.lastSpeechAt = Date.now();
            }
            recording.options.onSpeakerStateChange?.('owner');
            if (recording.lastOwnerLiveText) {
              recording.options.onLiveTranscript?.(recording.lastOwnerLiveText);
            }
            return;
          }

          if (verdict === 'foreign') {
            recording.options.onSpeakerStateChange?.('foreign');
            recording.foreignResets += 1;
            const noSpeechTimeoutMs =
              recording.options.noSpeechTimeoutMs ?? DEFAULT_NO_SPEECH_TIMEOUT_MS;
            const elapsed = Date.now() - recording.startedAt;
            if (
              elapsed > Math.max(noSpeechTimeoutMs + 3_000, SPEAKER_FOREIGN_TIMEOUT_FLOOR_MS) ||
              recording.foreignResets >= SPEAKER_MAX_FOREIGN_RESETS
            ) {
              this.cancel();
              return;
            }
            this.resetAfterForeignVoice(recording);
            return;
          }

          recording.lastSpeakerCheckSamples = recording.totalSamples;
        });
      return;
    }

    // speakerState === 'owner': arka plandaki TV/başka konuşma devraldığında erken kesim kontrolü.
    if (recording.totalSamples < SPEAKER_TRAILING_WINDOW_SAMPLES) return;
    if (recording.totalSamples - recording.lastSpeakerCheckSamples < SPEAKER_TRAILING_STEP_SAMPLES) {
      return;
    }

    const trailingSlice = sliceInt16Chunks(
      recording.chunks,
      recording.totalSamples,
      recording.totalSamples - SPEAKER_TRAILING_WINDOW_SAMPLES,
      recording.totalSamples
    );
    if (trailingSlice.length === 0) return;
    const pcm16Base64 = int16ToBase64(normalizeQuietPcm16(trailingSlice));

    recording.speakerCheckInFlight = true;
    void verifySpeakerChunk(pcm16Base64, targetSr)
      .catch(() => 'unknown' as const)
      .then((verdict) => {
        recording.speakerCheckInFlight = false;
        if (recording.stopped || this.active !== recording) return;

        recording.lastSpeakerCheckSamples = recording.totalSamples;
        if (verdict === 'owner') {
          recording.lastOwnerSamples = recording.totalSamples;
          recording.lastOwnerLiveText =
            recording.streaming?.lastLiveText ?? recording.lastOwnerLiveText;
          recording.trailingForeignHits = 0;
          return;
        }

        if (verdict === 'foreign') {
          recording.trailingForeignHits += 1;
          if (recording.trailingForeignHits >= SPEAKER_TRAILING_FOREIGN_CUTOFF_HITS) {
            this.finalizeWithOwnerTrim(recording, 'silence');
          }
        }
      });
  }

  private resetAfterForeignVoice(recording: ActiveRecording): void {
    recording.chunks = [];
    recording.totalSamples = 0;
    recording.speechConfirmed = false;
    recording.speechStartedAt = null;
    recording.speechStartSample = 0;
    recording.lastPartialSamples = 0;
    recording.lastSpeakerCheckSamples = 0;
    recording.lastOwnerSamples = 0;
    recording.lastOwnerLiveText = '';
    recording.trailingForeignHits = 0;
    recording.noiseFloor = Math.min(
      MAX_NOISE_FLOOR,
      Math.max(recording.noiseFloor, recording.lastRms * 0.72)
    );

    const oldStream = recording.streaming;
    if (oldStream) {
      oldStream.failed = true;
      oldStream.abort.abort();
      void oldStream.client
        .cancelDictationStream({ sessionId: oldStream.sessionId })
        .catch(() => {});
      recording.streaming = null;
    }

    const streamingClient = recording.options.streamingClient ?? null;
    if (!streamingClient) return;

    const restartGen = ++recording.streamingRestartGen;
    const nextAbort = new AbortController();
    void streamingClient
      .startDictationStream(
        { language: recording.options.language ?? 'tr' },
        { signal: nextAbort.signal, timeoutMs: 8_000 }
      )
      .then((res) => {
        if (
          recording.stopped ||
          this.active !== recording ||
          recording.streamingRestartGen !== restartGen
        ) {
          if (res?.success) {
            void streamingClient
              .cancelDictationStream({ sessionId: res.data.sessionId })
              .catch(() => {});
          }
          return;
        }
        if (!res?.success) return;

        const freshStream: ActiveStreamingDictation = {
          client: streamingClient,
          sessionId: res.data.sessionId,
          sampleRate: res.data.sampleRate || TARGET_SAMPLE_RATE,
          abort: nextAbort,
          pcmQueue: [],
          queuedSamples: 0,
          inFlight: null,
          lastLiveText: '',
          failed: false,
        };
        if (recording.totalSamples > 0 && recording.chunks.length > 0) {
          for (const chunk of recording.chunks) {
            freshStream.pcmQueue.push(chunk);
            freshStream.queuedSamples += chunk.length;
          }
        }
        recording.streaming = freshStream;
        if (freshStream.queuedSamples >= STREAM_DICTATION_CHUNK_SAMPLES) {
          void this.drainStreamingQueue(recording, freshStream, false);
        }
      })
      .catch(() => {});
  }

  private cancelStreaming(streaming: ActiveStreamingDictation | null): void {
    if (!streaming) return;
    streaming.failed = true;
    streaming.abort.abort();
    void streaming.client
      .cancelDictationStream({ sessionId: streaming.sessionId })
      .catch(() => {});
  }

  private completeWithOwnerTrim(
    recording: ActiveRecording,
    streaming: ActiveStreamingDictation | null,
    merged: Int16Array,
    durationMs: number,
    reason: CapturedVoiceClip['reason']
  ): void {
    const trimEnd = Math.min(
      merged.length,
      recording.lastOwnerSamples + SPEAKER_OWNER_CUTOFF_MARGIN_SAMPLES
    );
    const ownerSlice = trimEnd > 0 ? merged.subarray(0, trimEnd) : merged;
    this.cancelStreaming(streaming);

    if (ownerSlice.length === 0) {
      recording.options.onCancel?.();
      return;
    }

    const normalized = normalizeQuietPcm16(ownerSlice);
    const ownerLiveText = recording.lastOwnerLiveText.trim();
    recording.options.onComplete({
      pcm16Base64: int16ToBase64(normalized),
      sampleRate: TARGET_SAMPLE_RATE,
      durationMs,
      hadSpeech: true,
      reason,
      ...(ownerLiveText ? { liveTranscript: ownerLiveText } : {}),
    });
  }

  private finalizeWithOwnerTrim(
    recording: ActiveRecording,
    reason: CapturedVoiceClip['reason']
  ): void {
    if (recording.stopped) return;
    recording.stopped = true;
    const durationMs = Date.now() - recording.startedAt;
    const merged = concatInt16Chunks(recording.chunks, recording.totalSamples);
    this.cleanup(recording);
    recording.options.onLevel?.(0);
    this.completeWithOwnerTrim(recording, recording.streaming, merged, durationMs, reason);
  }

  private async finalizeWithSpeakerGate(
    recording: ActiveRecording,
    streaming: ActiveStreamingDictation | null,
    merged: Int16Array,
    durationMs: number,
    hadSpeech: boolean,
    reason: CapturedVoiceClip['reason'],
    sessionGen: number
  ): Promise<void> {
    const verifySpeakerChunk = recording.options.verifySpeakerChunk;
    if (verifySpeakerChunk) {
      const targetSr = streaming?.sampleRate ?? TARGET_SAMPLE_RATE;

      if (recording.speakerState === 'pending') {
        const checkSlice =
          merged.length > SPEAKER_EARLY_CHECK_MAX_SAMPLES
            ? merged.subarray(merged.length - SPEAKER_EARLY_CHECK_MAX_SAMPLES)
            : merged;
        const verdict = await verifySpeakerChunk(
          int16ToBase64(normalizeQuietPcm16(checkSlice)),
          targetSr
        ).catch(() => 'unknown' as const);
        if (sessionGen !== this.sessionGeneration) {
          this.cancelStreaming(streaming);
          return;
        }
        if (verdict === 'foreign') {
          recording.options.onSpeakerStateChange?.('foreign');
          this.cancelStreaming(streaming);
          recording.options.onCancel?.();
          return;
        }
        if (verdict === 'owner') {
          recording.speakerState = 'owner';
          recording.options.onSpeakerStateChange?.('owner');
        }
      } else if (
        recording.speakerState === 'owner' &&
        recording.lastOwnerSamples > 0 &&
        merged.length - recording.lastOwnerSamples >= SPEAKER_FINAL_TAIL_MIN_NEW_SAMPLES
      ) {
        const tailSlice =
          merged.length > SPEAKER_TRAILING_WINDOW_SAMPLES
            ? merged.subarray(merged.length - SPEAKER_TRAILING_WINDOW_SAMPLES)
            : merged;
        const verdict = await verifySpeakerChunk(
          int16ToBase64(normalizeQuietPcm16(tailSlice)),
          targetSr
        ).catch(() => 'unknown' as const);
        if (sessionGen !== this.sessionGeneration) {
          this.cancelStreaming(streaming);
          return;
        }
        if (verdict === 'foreign') {
          this.completeWithOwnerTrim(recording, streaming, merged, durationMs, reason);
          return;
        }
      }
    }

    if (streaming && !streaming.failed) {
      await this.finalizeStreaming(recording, streaming, merged, durationMs, hadSpeech, reason);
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
        const rawFinal =
          (finished && finished.success ? finished.data.text.trim() : '') ||
          streaming.lastLiveText.trim();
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
    if (
      reason === 'timeout' &&
      recording.options.verifySpeakerChunk &&
      recording.speakerState === 'owner' &&
      recording.trailingForeignHits >= 1 &&
      recording.lastOwnerSamples > 0
    ) {
      this.finalizeWithOwnerTrim(recording, 'timeout');
      return;
    }
    recording.stopped = true;
    const durationMs = Date.now() - recording.startedAt;
    const merged = concatInt16Chunks(recording.chunks, recording.totalSamples);
    const hadSpeech = recording.speechConfirmed;
    const streaming = recording.streaming;
    this.cleanup(recording);
    recording.options.onLevel?.(0);

    if (merged.length === 0 || durationMs < MIN_CLIP_DURATION_MS) {
      this.cancelStreaming(streaming);
      recording.options.onCancel?.();
      return;
    }

    if (reason === 'timeout' && !hadSpeech && !streaming?.lastLiveText.trim()) {
      this.cancelStreaming(streaming);
      recording.options.onCancel?.();
      return;
    }

    if (recording.options.verifySpeakerChunk) {
      const needsFinalCheck =
        recording.speakerState === 'pending' ||
        (recording.speakerState === 'owner' &&
          recording.lastOwnerSamples > 0 &&
          merged.length - recording.lastOwnerSamples >= SPEAKER_FINAL_TAIL_MIN_NEW_SAMPLES);
      if (needsFinalCheck) {
        void this.finalizeWithSpeakerGate(
          recording,
          streaming,
          merged,
          durationMs,
          hadSpeech,
          reason,
          this.sessionGeneration
        );
        return;
      }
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
    recording.streamingRestartGen += 1;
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
