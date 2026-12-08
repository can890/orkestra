import { useCallback, useEffect, useReducer, useRef } from 'react';
import { getVoiceClient, type VoiceClient } from '@core/features/voice/api/browser/client';
import { cleanDictationText } from '@core/features/voice/api/speech-text';
import {
  microphoneAccessMessage,
  voiceErrorMessage,
  voiceErrorNeedsSettings,
} from '@core/features/voice/api/voice-errors';
import {
  dictationReducer,
  initialDictationState,
  toggleEvent,
  type DictationState,
} from './dictation-machine';

// Dikte oturumunu yönetir:
// 1) Gömülü anlık Türkçe akış motoru etkinse (local-streaming): 16 kHz mono PCM parçalarını
//    ~250 ms aralıklarla ana süreçteki sherpa-onnx işçisine akıtır ve kelimeleri konuşma sürerken
//    anlık olarak sohbet kutusuna yazar.
// 2) Çok dilli Whisper veya bulut sağlayıcı etkinse: klasik MediaRecorder kaydı alıp yazıya döker.

/** Kayıt bu süreyi aşarsa kendiliğinden durdurulup yazıya dökülür. */
export const MAX_RECORDING_MS = 5 * 60 * 1000;
/** Bundan kısa kayıtlar gönderilmez (yanlışlıkla tıklama). */
const MIN_RECORDING_MS = 400;
const TRANSCRIBE_TIMEOUT_MS = 120_000;
const STREAM_CHUNK_TARGET_SAMPLES = 4000; // 250 ms @ 16 kHz
const STREAM_TARGET_SAMPLE_RATE = 16_000;
const PREFERRED_MIME_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];

type StreamingHandle = {
  client: VoiceClient;
  streamSessionId: string;
  sampleRate: number;
  removeFillerWords: boolean;
  autoSend: boolean;
  audioCtx: AudioContext;
  sourceNode: MediaStreamAudioSourceNode;
  processorNode: ScriptProcessorNode;
  silentGain: GainNode;
  pcmQueue: Int16Array[];
  queuedSamples: number;
  inFlight: Promise<void> | null;
  lastLiveText: string;
  stopping: boolean;
};

type Session = {
  id: number;
  stream: MediaStream | null;
  recorder: MediaRecorder | null;
  streaming: StreamingHandle | null;
  chunks: Blob[];
  startedAt: number;
  cancelled: boolean;
  abort: AbortController;
  maxTimer: ReturnType<typeof setTimeout> | null;
};

async function* singleAudioChunk(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

export type UseDictationOptions = {
  onLiveStart?: () => void;
  onLiveTranscript?: (text: string) => void;
  onLiveCancel?: () => void;
  onTranscript: (text: string, meta?: { autoSend?: boolean; wasLive?: boolean }) => void;
  onError?: (message: string, needsSettings: boolean, needsMicrophoneSettings?: boolean) => void;
};

export type DictationController = {
  state: DictationState;
  toggle: () => void;
  cancel: () => void;
  /** Gönderim anında dikteyi sessizce kapatır; editördeki metne dokunmaz. */
  abortSilently: () => void;
  dismiss: () => void;
};

function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  return PREFERRED_MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
}

/** Float32 mikrofon bloğunu anti-aliasing ortalamasıyla hedef 16 kHz Int16 PCM'e indirger. */
export function downsampleToInt16Pcm(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = STREAM_TARGET_SAMPLE_RATE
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

function concatInt16Arrays(chunks: Int16Array[], totalLength: number): Int16Array {
  const merged = new Int16Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function teardownAudioGraph(streaming: StreamingHandle): void {
  try {
    streaming.processorNode.onaudioprocess = null;
    streaming.sourceNode.disconnect();
    streaming.processorNode.disconnect();
    streaming.silentGain.disconnect();
  } catch {
    // Düğümler zaten ayrılmış olabilir
  }
  if (streaming.audioCtx.state !== 'closed') {
    void streaming.audioCtx.close().catch(() => undefined);
  }
}

export function useDictation({
  onLiveStart,
  onLiveTranscript,
  onLiveCancel,
  onTranscript,
  onError,
}: UseDictationOptions): DictationController {
  const [state, dispatch] = useReducer(dictationReducer, initialDictationState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const sessionRef = useRef<Session | null>(null);
  const sessionCounter = useRef(0);
  const callbacksRef = useRef({
    onLiveStart,
    onLiveTranscript,
    onLiveCancel,
    onTranscript,
    onError,
  });
  callbacksRef.current = { onLiveStart, onLiveTranscript, onLiveCancel, onTranscript, onError };

  const fail = useCallback(
    (message: string, needsSettings = false, needsMicrophoneSettings = false) => {
      dispatch({ type: 'failed', message, needsSettings });
      callbacksRef.current.onError?.(message, needsSettings, needsMicrophoneSettings);
    },
    []
  );

  const releaseSession = useCallback((session: Session) => {
    if (session.maxTimer) {
      clearTimeout(session.maxTimer);
      session.maxTimer = null;
    }
    if (session.streaming) {
      teardownAudioGraph(session.streaming);
    }
    session.stream?.getTracks().forEach((track) => track.stop());
    session.stream = null;
    if (sessionRef.current?.id === session.id) sessionRef.current = null;
  }, []);

  const drainStreamingChunks = useCallback(
    (session: Session, forceFlush = false): Promise<void> => {
      const handle = session.streaming;
      if (!handle || session.cancelled) return Promise.resolve();
      if (handle.inFlight) return handle.inFlight;
      if (handle.queuedSamples === 0) return Promise.resolve();
      if (!forceFlush && handle.queuedSamples < STREAM_CHUNK_TARGET_SAMPLES) {
        return Promise.resolve();
      }

      const work = (async () => {
        while (!session.cancelled && handle.queuedSamples > 0) {
          if (
            !forceFlush &&
            !handle.stopping &&
            handle.queuedSamples < STREAM_CHUNK_TARGET_SAMPLES
          ) {
            break;
          }
          const batch = concatInt16Arrays(handle.pcmQueue, handle.queuedSamples);
          handle.pcmQueue = [];
          handle.queuedSamples = 0;

          const res = await handle.client.pushDictationChunk(
            {
              sessionId: handle.streamSessionId,
              pcm16Base64: int16ToBase64(batch),
              sampleRate: handle.sampleRate,
            },
            { signal: session.abort.signal, timeoutMs: 15_000 }
          );
          if (session.cancelled) return;
          if (!res.success) {
            throw new Error(voiceErrorMessage(res.error));
          }
          const cleaned = cleanDictationText(res.data.text, {
            removeFillerWords: handle.removeFillerWords,
          });
          if (cleaned !== handle.lastLiveText) {
            handle.lastLiveText = cleaned;
            callbacksRef.current.onLiveTranscript?.(cleaned);
          }
        }
      })().finally(() => {
        if (handle.inFlight === work) {
          handle.inFlight = null;
        }
      });

      handle.inFlight = work;
      return work;
    },
    []
  );

  const finishStreaming = useCallback(
    async (session: Session) => {
      const handle = session.streaming;
      if (!handle) return;
      handle.stopping = true;
      const duration = Date.now() - session.startedAt;
      releaseSession(session);
      if (session.cancelled) return;

      try {
        // Yoldaki ve kuyruktaki son ses parçasını temizce akıt.
        if (handle.inFlight) {
          await handle.inFlight.catch(() => undefined);
        }
        if (handle.queuedSamples > 0 && !session.cancelled) {
          await drainStreamingChunks(session, true).catch(() => undefined);
        }
        if (session.cancelled) return;

        const result = await handle.client.finishDictationStream(
          { sessionId: handle.streamSessionId },
          { signal: session.abort.signal, timeoutMs: 15_000 }
        );
        if (session.cancelled) return;
        if (!result.success) {
          callbacksRef.current.onLiveCancel?.();
          fail(voiceErrorMessage(result.error), voiceErrorNeedsSettings(result.error));
          return;
        }

        const rawFinal = result.data.text.trim() || handle.lastLiveText.trim();
        if (!rawFinal) {
          callbacksRef.current.onLiveCancel?.();
          if (duration < MIN_RECORDING_MS) {
            fail('Kayıt çok kısa. Konuşurken kaydı biraz daha açık tutun.');
          } else {
            fail('Konuşma algılanamadı. Tekrar deneyin.');
          }
          return;
        }

        const cleaned =
          cleanDictationText(rawFinal, { removeFillerWords: handle.removeFillerWords }) || rawFinal;
        callbacksRef.current.onTranscript(cleaned, {
          autoSend: handle.autoSend,
          wasLive: true,
        });
        dispatch({ type: 'transcribed' });
      } catch (error) {
        if (!session.cancelled) {
          callbacksRef.current.onLiveCancel?.();
          fail(`Yazıya dökme başarısız: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },
    [drainStreamingChunks, fail, releaseSession]
  );

  const transcribe = useCallback(
    async (session: Session, blob: Blob) => {
      try {
        const client = await getVoiceClient();
        const extension = blob.type.includes('ogg') ? 'ogg' : 'webm';
        const audioBytes = new Uint8Array(await blob.arrayBuffer());
        const result = await client.transcribe(
          {},
          {
            name: `dikte.${extension}`,
            mimeType: blob.type.split(';')[0] || 'audio/webm',
            size: audioBytes.byteLength,
            source: singleAudioChunk(audioBytes),
          },
          { signal: session.abort.signal, timeoutMs: TRANSCRIBE_TIMEOUT_MS }
        );
        if (session.cancelled) return;
        if (!result.success) {
          fail(voiceErrorMessage(result.error), voiceErrorNeedsSettings(result.error));
          return;
        }
        if (!result.data.text.trim()) {
          fail('Konuşma algılanamadı. Tekrar deneyin.');
          return;
        }
        const status = await client.getStatus().catch(() => null);
        const removeFillerWords = status?.preferences.removeFillerWords ?? true;
        const autoSend = status?.preferences.autoSendAfterDictation ?? false;
        const cleaned = cleanDictationText(result.data.text, { removeFillerWords });
        callbacksRef.current.onTranscript(cleaned || result.data.text, { autoSend });
        dispatch({ type: 'transcribed' });
      } catch (error) {
        if (!session.cancelled) {
          fail(`Yazıya dökme başarısız: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },
    [fail]
  );

  const stopRecording = useCallback(() => {
    const session = sessionRef.current;
    if (!session) return;
    if (session.streaming) {
      if (session.streaming.stopping) return;
      dispatch({ type: 'stop' });
      void finishStreaming(session);
      return;
    }
    if (!session.recorder || session.recorder.state === 'inactive') return;
    dispatch({ type: 'stop' });
    session.recorder.stop();
  }, [finishStreaming]);

  const start = useCallback(async () => {
    const previous = sessionRef.current;
    if (previous) {
      previous.cancelled = true;
      previous.abort.abort();
      if (previous.streaming) {
        previous.streaming.stopping = true;
        void previous.streaming.client
          .cancelDictationStream({ sessionId: previous.streaming.streamSessionId })
          .catch(() => {});
      }
      if (previous.recorder && previous.recorder.state !== 'inactive') {
        previous.recorder.onstop = null;
        previous.recorder.onerror = null;
        previous.recorder.stop();
      }
      releaseSession(previous);
    }

    const session: Session = {
      id: ++sessionCounter.current,
      stream: null,
      recorder: null,
      streaming: null,
      chunks: [],
      startedAt: 0,
      cancelled: false,
      abort: new AbortController(),
      maxTimer: null,
    };
    sessionRef.current = session;
    dispatch({ type: 'start' });

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      fail('Bu ortamda mikrofon kaydı desteklenmiyor.');
      releaseSession(session);
      return;
    }

    try {
      const client = await getVoiceClient();
      const status = await client.getStatus(undefined, {
        signal: session.abort.signal,
        timeoutMs: 12_000,
      });
      if (session.cancelled) return;
      if (status.effectiveSttProvider === 'none') {
        const errorReason =
          status.preferences.sttProvider === 'local-streaming'
            ? (status.streamingStt?.reason ?? 'Anlık Türkçe dikte motoru henüz kurulu değil.')
            : status.preferences.sttProvider === 'local'
              ? (status.localStt.reason ?? 'Yerel Whisper motoru bulunamadı.')
              : null;
        fail(
          voiceErrorMessage(
            errorReason
              ? { type: 'local_stt_unavailable', message: errorReason }
              : { type: 'missing_api_key' }
          ),
          true
        );
        releaseSession(session);
        return;
      }
      const access = await client.requestMicrophoneAccess(undefined, {
        signal: session.abort.signal,
        timeoutMs: 12_000,
      });
      if (session.cancelled) return;
      const accessMessage = microphoneAccessMessage(access);
      if (accessMessage) {
        fail(accessMessage, false, access === 'denied' || access === 'restricted');
        releaseSession(session);
        return;
      }

      let chosenMicId: string | undefined;
      const preferredMics = status.preferences.preferredMicrophoneIds ?? [];
      if (preferredMics.length > 0 && navigator.mediaDevices.enumerateDevices) {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const inputIds = new Set(
            devices.filter((d) => d.kind === 'audioinput').map((d) => d.deviceId)
          );
          chosenMicId = preferredMics.find((id) => inputIds.has(id));
        } catch {
          chosenMicId = undefined;
        }
      }

      const useStreaming =
        status.effectiveSttProvider === 'local-streaming' &&
        typeof window !== 'undefined' &&
        (typeof window.AudioContext === 'function' ||
          typeof (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext ===
            'function');

      const hasBatchFallback =
        typeof MediaRecorder !== 'undefined' &&
        (status.localStt.available || status.hasOpenAiSttApiKey || status.hasApiKey);

      const openMic = async (): Promise<MediaStream> => {
        try {
          return await navigator.mediaDevices.getUserMedia(
            chosenMicId
              ? {
                  audio: {
                    deviceId: { ideal: chosenMicId },
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                  },
                }
              : {
                  audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                  },
                }
          );
        } catch (firstErr) {
          const name = firstErr instanceof DOMException ? firstErr.name : '';
          if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotFoundError') {
            throw firstErr;
          }
          // Bazı Bluetooth/sanal mikrofonlar gelişmiş ses kısıtlarını reddeder; düz ses akışıyla tekrar dene.
          return await navigator.mediaDevices.getUserMedia({ audio: true });
        }
      };

      let preopenedStream: MediaStream | null = null;

      if (useStreaming) {
        // Mikrofonu açarken aynı anda akış oturumunu başlat (sıfır bekleme).
        const [micResult, streamStartResult] = await Promise.allSettled([
          openMic(),
          client.startDictationStream(
            { language: status.preferences.sttLanguage },
            { signal: session.abort.signal, timeoutMs: 45_000 }
          ),
        ]);

        if (micResult.status === 'rejected') {
          if (streamStartResult.status === 'fulfilled' && streamStartResult.value.success) {
            void client
              .cancelDictationStream({ sessionId: streamStartResult.value.data.sessionId })
              .catch(() => {});
          }
          throw micResult.reason;
        }

        const stream = micResult.value;
        session.stream = stream;

        if (session.cancelled) {
          if (streamStartResult.status === 'fulfilled' && streamStartResult.value.success) {
            void client
              .cancelDictationStream({ sessionId: streamStartResult.value.data.sessionId })
              .catch(() => {});
          }
          releaseSession(session);
          return;
        }

        const streamStart =
          streamStartResult.status === 'fulfilled' ? streamStartResult.value : null;

        if (!streamStart || !streamStart.success) {
          if (hasBatchFallback) {
            // Anlık akış işçisi geçici olarak yanıt vermezse klasik kayıt akışına düş.
            preopenedStream = stream;
          } else {
            releaseSession(session);
            if (streamStart && !streamStart.success) {
              fail(
                voiceErrorMessage(streamStart.error),
                voiceErrorNeedsSettings(streamStart.error)
              );
            } else {
              const reason =
                streamStartResult.status === 'rejected'
                  ? streamStartResult.reason instanceof Error
                    ? streamStartResult.reason.message
                    : String(streamStartResult.reason)
                  : 'Anlık dikte başlatılamadı.';
              fail(reason);
            }
            return;
          }
        } else {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
          const audioCtx = new AudioCtx();
          if (audioCtx.state === 'suspended') {
            await Promise.race([
              audioCtx.resume().catch(() => undefined),
              new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
            ]);
          }

          if (audioCtx.state === 'suspended' && hasBatchFallback) {
            void audioCtx.close().catch(() => undefined);
            void client
              .cancelDictationStream({ sessionId: streamStart.data.sessionId })
              .catch(() => {});
            preopenedStream = stream;
          } else {
            const sourceNode = audioCtx.createMediaStreamSource(stream);
            const processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
            const silentGain = audioCtx.createGain();
            silentGain.gain.value = 0;

            const targetSr = streamStart.data.sampleRate || STREAM_TARGET_SAMPLE_RATE;
            const streamingHandle: StreamingHandle = {
              client,
              streamSessionId: streamStart.data.sessionId,
              sampleRate: targetSr,
              removeFillerWords: status.preferences.removeFillerWords ?? true,
              autoSend: status.preferences.autoSendAfterDictation ?? false,
              audioCtx,
              sourceNode,
              processorNode,
              silentGain,
              pcmQueue: [],
              queuedSamples: 0,
              inFlight: null,
              lastLiveText: '',
              stopping: false,
            };
            session.streaming = streamingHandle;

            processorNode.onaudioprocess = (event) => {
              if (session.cancelled || streamingHandle.stopping) return;
              const channel = event.inputBuffer.getChannelData(0);
              const pcm16 = downsampleToInt16Pcm(channel, audioCtx.sampleRate, targetSr);
              if (pcm16.length === 0) return;
              streamingHandle.pcmQueue.push(pcm16);
              streamingHandle.queuedSamples += pcm16.length;
              if (streamingHandle.queuedSamples >= STREAM_CHUNK_TARGET_SAMPLES) {
                void drainStreamingChunks(session).catch((err) => {
                  if (session.cancelled || streamingHandle.stopping) return;
                  streamingHandle.stopping = true;
                  releaseSession(session);
                  callbacksRef.current.onLiveCancel?.();
                  fail(err instanceof Error ? err.message : String(err));
                });
              }
            };

            sourceNode.connect(processorNode);
            processorNode.connect(silentGain);
            silentGain.connect(audioCtx.destination);

            session.startedAt = Date.now();
            session.maxTimer = setTimeout(() => {
              if (sessionRef.current?.id === session.id) stopRecording();
            }, MAX_RECORDING_MS);
            callbacksRef.current.onLiveStart?.();
            dispatch({ type: 'recording-started', at: session.startedAt });
            return;
          }
        }
      }

      const stream = preopenedStream ?? (await openMic());
      session.stream = stream;
      if (session.cancelled) {
        releaseSession(session);
        return;
      }

      const mimeType = pickMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      session.recorder = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) session.chunks.push(event.data);
      };
      recorder.onstop = () => {
        const duration = Date.now() - session.startedAt;
        const blob = new Blob(session.chunks, { type: recorder.mimeType || mimeType });
        releaseSession(session);
        if (session.cancelled) return;
        if (duration < MIN_RECORDING_MS || blob.size === 0) {
          fail('Kayıt çok kısa. Konuşurken kaydı biraz daha açık tutun.');
          return;
        }
        void transcribe(session, blob);
      };
      recorder.onerror = () => {
        releaseSession(session);
        if (!session.cancelled) fail('Mikrofon kaydı beklenmedik biçimde durdu.');
      };
      session.startedAt = Date.now();
      recorder.start(1000);
      session.maxTimer = setTimeout(() => {
        if (sessionRef.current?.id === session.id) stopRecording();
      }, MAX_RECORDING_MS);
      dispatch({ type: 'recording-started', at: session.startedAt });
    } catch (error) {
      releaseSession(session);
      if (session.cancelled) return;
      const name = error instanceof DOMException ? error.name : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        fail(microphoneAccessMessage('denied') ?? 'Mikrofon izni verilmedi.', false, true);
      } else if (name === 'NotFoundError') {
        fail('Kullanılabilir bir mikrofon bulunamadı.');
      } else {
        fail(`Mikrofon başlatılamadı: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }, [drainStreamingChunks, fail, releaseSession, stopRecording, transcribe]);

  const cancel = useCallback(() => {
    const session = sessionRef.current;
    if (session) {
      session.cancelled = true;
      session.abort.abort();
      if (session.streaming) {
        session.streaming.stopping = true;
        const sid = session.streaming.streamSessionId;
        void session.streaming.client.cancelDictationStream({ sessionId: sid }).catch(() => {});
        callbacksRef.current.onLiveCancel?.();
      }
      if (session.recorder && session.recorder.state !== 'inactive') {
        session.recorder.onstop = null;
        session.recorder.onerror = null;
        session.recorder.stop();
      }
      releaseSession(session);
    }
    dispatch({ type: 'cancel' });
  }, [releaseSession]);

  const abortSilently = useCallback(() => {
    const session = sessionRef.current;
    if (session) {
      session.cancelled = true;
      session.abort.abort();
      if (session.streaming) {
        session.streaming.stopping = true;
        const sid = session.streaming.streamSessionId;
        void session.streaming.client.cancelDictationStream({ sessionId: sid }).catch(() => {});
      }
      if (session.recorder && session.recorder.state !== 'inactive') {
        session.recorder.onstop = null;
        session.recorder.onerror = null;
        session.recorder.stop();
      }
      releaseSession(session);
    }
    dispatch({ type: 'reset' });
  }, [releaseSession]);

  const toggle = useCallback(() => {
    const event = toggleEvent(stateRef.current);
    if (!event) return;
    if (event.type === 'start') void start();
    else if (event.type === 'stop') stopRecording();
    else if (event.type === 'cancel') cancel();
  }, [cancel, start, stopRecording]);

  const dismiss = useCallback(() => dispatch({ type: 'dismiss' }), []);

  // Bileşen kaldırılırken açık mikrofon akışını kapat ve bekleyen isteği iptal et.
  useEffect(
    () => () => {
      const session = sessionRef.current;
      if (!session) return;
      session.cancelled = true;
      session.abort.abort();
      if (session.streaming) {
        void session.streaming.client
          .cancelDictationStream({ sessionId: session.streaming.streamSessionId })
          .catch(() => {});
      }
      if (session.recorder && session.recorder.state !== 'inactive') session.recorder.stop();
      releaseSession(session);
    },
    [releaseSession]
  );

  return { state, toggle, cancel, abortSilently, dismiss };
}
