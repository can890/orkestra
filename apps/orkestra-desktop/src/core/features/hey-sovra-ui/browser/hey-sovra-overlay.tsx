import { ArrowRight, ArrowUp, Mic, Square, Volume2, VolumeX, X } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { HeySovraMiniGlyph } from './hey-sovra-orb';
import {
  HeySovraAudioPlayer,
  HeySovraVoiceRecorder,
  type CapturedVoiceClip,
} from './hey-sovra-voice';
import { getHeySovraClient } from './heySovra-client';
import {
  DEFAULT_HEY_SOVRA_STATE,
  type HeySovraDispatchedTask,
  type HeySovraListeningState,
  type HeySovraMessage,
  type HeySovraState,
} from './types';
import './hey-sovra-overlay.css';

export type HeySovraOverlayHostBridge = {
  hide: () => void;
  focus: () => void;
  openMainWindow: () => void;
  openTask: (task: { projectId: string; taskId: string; conversationId: string }) => void;
  onVisibilityChange?: (callback: (visible: boolean) => void) => () => void;
};

export type HeySovraOverlayAppProps = {
  defaultVisible?: boolean;
  hostBridge?: HeySovraOverlayHostBridge;
  audioPlayer?: HeySovraAudioPlayer;
  voiceRecorder?: HeySovraVoiceRecorder;
};

const DESKTOP_CHANNEL = 'desktop' as const;
const MAX_VISIBLE_MESSAGES = 12;

function resolveDefaultHostBridge(): HeySovraOverlayHostBridge {
  const api = typeof window !== 'undefined' ? window.electronAPI?.heySovraOverlay : undefined;
  return {
    hide: () => api?.hide(),
    focus: () => api?.focus(),
    openMainWindow: () => api?.openMainWindow(),
    openTask: (task) => api?.openTask(task),
    onVisibilityChange: api?.onVisibilityChange,
  };
}

function isSessionEndedReply(payload: {
  sessionEnded?: boolean;
  message?: HeySovraMessage;
  reply?: HeySovraMessage;
}): boolean {
  return (
    payload.sessionEnded === true ||
    payload.message?.intent === 'end_conversation' ||
    payload.reply?.intent === 'end_conversation'
  );
}

function mergeIncomingState(prev: HeySovraState, next: HeySovraState): HeySovraState {
  if (prev.messages.length === 0 || next.messages.length === 0) {
    return next;
  }
  const prevAudioById = new Map<string, { audioBase64: string; audioMimeType?: string }>();
  for (const message of prev.messages) {
    if (message.audioBase64) {
      prevAudioById.set(message.id, {
        audioBase64: message.audioBase64,
        audioMimeType: message.audioMimeType,
      });
    }
  }
  if (prevAudioById.size === 0) return next;

  let changed = false;
  const mergedMessages = next.messages.map((message) => {
    if (message.audioBase64) return message;
    const cached = prevAudioById.get(message.id);
    if (!cached) return message;
    changed = true;
    return {
      ...message,
      audioBase64: cached.audioBase64,
      audioMimeType: cached.audioMimeType ?? message.audioMimeType,
    };
  });

  return changed ? { ...next, messages: mergedMessages } : next;
}

function describeOverlayStatus(options: {
  listeningState: HeySovraListeningState;
  isRecording: boolean;
  isSpeaking: boolean;
  isThinking: boolean;
}): { label: string; phase: 'idle' | 'listening' | 'thinking' | 'speaking'; active: boolean } {
  if (
    options.isRecording ||
    options.listeningState === 'listening' ||
    options.listeningState === 'wake-detected'
  ) {
    return { label: 'Dinliyorum…', phase: 'listening', active: true };
  }
  if (options.isThinking || options.listeningState === 'thinking') {
    return { label: 'Düşünüyor…', phase: 'thinking', active: true };
  }
  if (options.isSpeaking || options.listeningState === 'speaking') {
    return { label: 'Konuşuyor…', phase: 'speaking', active: true };
  }
  if (options.listeningState === 'error') {
    return { label: 'Sorun oluştu', phase: 'idle', active: false };
  }
  return { label: 'Hazır', phase: 'idle', active: false };
}

export function HeySovraOverlayApp({
  defaultVisible = false,
  hostBridge,
  audioPlayer: injectedPlayer,
  voiceRecorder: injectedRecorder,
}: HeySovraOverlayAppProps) {
  const bridge = hostBridge ?? resolveDefaultHostBridge();
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  const [visible, setVisible] = useState(defaultVisible);
  const [state, setState] = useState<HeySovraState>(DEFAULT_HEY_SOVRA_STATE);
  const [draft, setDraft] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [playingMessageId, setPlayingMessageId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const stateRef = useRef(state);
  stateRef.current = state;
  const playingMessageIdRef = useRef(playingMessageId);
  playingMessageIdRef.current = playingMessageId;
  const mountedRef = useRef(true);
  const lastPlayedIdRef = useRef<string | null>(null);
  const pendingAutoCloseRef = useRef(false);
  const autoCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const playerRef = useRef<HeySovraAudioPlayer | null>(null);
  if (!playerRef.current) {
    playerRef.current = injectedPlayer ?? new HeySovraAudioPlayer();
  }

  const recorderRef = useRef<HeySovraVoiceRecorder | null>(null);
  if (!recorderRef.current) {
    recorderRef.current = injectedRecorder ?? new HeySovraVoiceRecorder();
  }

  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const clearAutoCloseTimer = useCallback(() => {
    if (autoCloseTimerRef.current) {
      clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }
  }, []);

  const hideOverlayNow = useCallback(() => {
    clearAutoCloseTimer();
    pendingAutoCloseRef.current = false;
    setVisible(false);
    playerRef.current?.stop();
    if (recorderRef.current?.isRecording) {
      recorderRef.current.cancel();
    } else if (
      stateRef.current.listeningState === 'listening' ||
      stateRef.current.listeningState === 'wake-detected'
    ) {
      void getHeySovraClient()
        .then((client) => client.cancelListen({ channel: DESKTOP_CHANNEL }))
        .catch(() => {});
    }
    bridgeRef.current.hide();
  }, [clearAutoCloseTimer]);

  const scheduleAutoCloseAfterSessionEnd = useCallback(
    (delayMs: number) => {
      clearAutoCloseTimer();
      pendingAutoCloseRef.current = true;
      autoCloseTimerRef.current = setTimeout(() => {
        autoCloseTimerRef.current = null;
        if (pendingAutoCloseRef.current && !playingMessageIdRef.current) {
          hideOverlayNow();
        }
      }, delayMs);
    },
    [clearAutoCloseTimer, hideOverlayNow]
  );

  const playReplyAudio = useCallback(
    (messageId: string, audioBase64?: string, audioMimeType?: string, force = false) => {
      if (!audioBase64) return;
      if (!visibleRef.current && !force) return;
      if (!force && !stateRef.current.autoSpeakReplies) return;
      if (!force && lastPlayedIdRef.current === messageId) return;
      lastPlayedIdRef.current = messageId;
      void playerRef.current?.play(messageId, audioBase64, audioMimeType);
    },
    []
  );

  const cancelBackendListen = useCallback(() => {
    if (mountedRef.current) {
      setState((prev) =>
        prev.listeningState === 'listening' || prev.listeningState === 'wake-detected'
          ? { ...prev, listeningState: 'idle' }
          : prev
      );
    }
    void getHeySovraClient()
      .then((client) => client.cancelListen({ channel: DESKTOP_CHANNEL }))
      .then((updated) => {
        if (mountedRef.current && updated) {
          setState((prev) => mergeIncomingState(prev, updated));
        }
      })
      .catch(() => {});
  }, []);

  const handleVoiceClipComplete = useCallback(
    async (clip: CapturedVoiceClip) => {
      setIsRecording(false);
      setAudioLevel(0);
      setLocalError(null);
      clearAutoCloseTimer();
      pendingAutoCloseRef.current = false;
      setState((prev) => ({ ...prev, busy: true, listeningState: 'thinking' }));

      try {
        const client = await getHeySovraClient();
        const result = await client.processVoiceClip({
          pcm16Base64: clip.pcm16Base64,
          sampleRate: clip.sampleRate,
          mode: 'command',
          source: 'desktop',
          includeAudio: stateRef.current.autoSpeakReplies,
        });

        const emptyTranscript = !result.transcript?.trim();
        const nextState: HeySovraState =
          emptyTranscript &&
          (result.state.listeningState === 'listening' ||
            result.state.listeningState === 'wake-detected' ||
            result.state.listeningState === 'thinking')
            ? { ...result.state, busy: false, listeningState: 'idle' }
            : result.state;
        setState((prev) => mergeIncomingState(prev, nextState));

        if (emptyTranscript) {
          setLocalError('Ses duyulmadı, yazabilir veya tekrar basabilirsin.');
          return;
        }

        const audioBase64 = result.audioBase64 ?? result.reply?.audioBase64;
        const audioMimeType = result.audioMimeType ?? result.reply?.audioMimeType;
        const replyId = result.reply?.id ?? `voice-${Date.now()}`;
        if (audioBase64) {
          playReplyAudio(replyId, audioBase64, audioMimeType);
        }
        if (isSessionEndedReply(result)) {
          scheduleAutoCloseAfterSessionEnd(audioBase64 ? 3_500 : 1_100);
        }
      } catch (error) {
        setState((prev) => ({ ...prev, busy: false, listeningState: 'idle' }));
        setLocalError(
          error instanceof Error ? error.message : 'Sesli komut işlenirken bir sorun oluştu.'
        );
      }
    },
    [clearAutoCloseTimer, playReplyAudio, scheduleAutoCloseAfterSessionEnd]
  );

  const startRecording = useCallback(async () => {
    setLocalError(null);
    clearAutoCloseTimer();
    pendingAutoCloseRef.current = false;
    playerRef.current?.stop();
    let cancelNotified = false;
    const notifyCancelOnce = () => {
      if (cancelNotified) return;
      cancelNotified = true;
      cancelBackendListen();
    };

    const started = await recorderRef.current?.start({
      onLevel: (level) => setAudioLevel(level),
      onComplete: (clip) => {
        void handleVoiceClipComplete(clip);
      },
      onCancel: () => {
        setIsRecording(false);
        setAudioLevel(0);
        notifyCancelOnce();
      },
      onError: (message) => {
        setIsRecording(false);
        setAudioLevel(0);
        setLocalError(message);
        notifyCancelOnce();
      },
    });
    if (started) {
      setIsRecording(true);
    } else {
      setIsRecording(false);
      setAudioLevel(0);
      notifyCancelOnce();
    }
  }, [cancelBackendListen, clearAutoCloseTimer, handleVoiceClipComplete]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearAutoCloseTimer();
    };
  }, [clearAutoCloseTimer]);

  // Ses çalma bitince bekleyen oturum kapanışını yumuşakça tamamla.
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    return player.subscribe((snapshot) => {
      setPlayingMessageId(snapshot.playingMessageId);
      if (snapshot.playingMessageId === null && pendingAutoCloseRef.current) {
        scheduleAutoCloseAfterSessionEnd(450);
      }
    });
  }, [scheduleAutoCloseAfterSessionEnd]);

  // Ana pencere yöneticisinden gelen görünürlük olaylarını dinle.
  useEffect(() => {
    const onVisibilityChange = bridgeRef.current.onVisibilityChange;
    if (!onVisibilityChange) return;
    return onVisibilityChange((nextVisible) => {
      setVisible(nextVisible);
      if (nextVisible) {
        clearAutoCloseTimer();
        pendingAutoCloseRef.current = false;
        setLocalError(null);
        void getHeySovraClient()
          .then((client) => client.getState({ channel: DESKTOP_CHANNEL }))
          .then((fresh) => {
            if (mountedRef.current && fresh) {
              setState((prev) => mergeIncomingState(prev, fresh));
            }
          })
          .catch(() => {});
      } else {
        clearAutoCloseTimer();
        pendingAutoCloseRef.current = false;
        playerRef.current?.stop();
        if (recorderRef.current?.isRecording) {
          recorderRef.current.cancel();
        }
      }
    });
  }, [clearAutoCloseTimer]);

  // Canlı `heySovra.events` akışına bağlan.
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;

    void getHeySovraClient()
      .then(async (client) => {
        try {
          const initial = await client.getState({ channel: DESKTOP_CHANNEL });
          if (!disposed && initial) {
            setState((prev) => mergeIncomingState(prev, initial));
          }
        } catch {
          // Arka uç henüz hazır değilse varsayılan durumla devam et.
        }

        if (disposed) return;

        const nextUnsubscribe = await client.events.subscribe(undefined, {
          onEvent: (event) => {
            if (event.channel && event.channel !== DESKTOP_CHANNEL) return;
            if (disposed) return;

            if (event.type === 'audio') {
              const isAnnouncement = event.announcement === true;
              const resolvedMessageId =
                event.messageId ?? (isAnnouncement ? `announcement-${Date.now()}` : undefined);
              if (resolvedMessageId && event.audioBase64) {
                const { audioBase64, audioMimeType } = event;
                setState((prev) => {
                  const sourceMessages = event.state?.messages.some(
                    (m) => m.id === resolvedMessageId
                  )
                    ? event.state.messages
                    : prev.messages;
                  const base = event.state
                    ? mergeIncomingState(prev, { ...event.state, messages: sourceMessages })
                    : prev;
                  return {
                    ...base,
                    messages: base.messages.map((message) =>
                      message.id === resolvedMessageId
                        ? {
                            ...message,
                            audioBase64,
                            audioMimeType: audioMimeType ?? message.audioMimeType ?? 'audio/wav',
                          }
                        : message
                    ),
                  };
                });
                if (visibleRef.current) {
                  playReplyAudio(resolvedMessageId, audioBase64, audioMimeType, isAnnouncement);
                }
              } else if (event.state) {
                setState((prev) => mergeIncomingState(prev, event.state));
              }
              return;
            }

            if (event.state) {
              setState((prev) => mergeIncomingState(prev, event.state));
            }

            if (event.type === 'wake') {
              clearAutoCloseTimer();
              pendingAutoCloseRef.current = false;
              setVisible(true);
              setLocalError(null);
              if (event.autoListen === true && !event.daemonCapturing) {
                void startRecording();
              }
              return;
            }

            if (
              (event.type === 'reply' || event.type === 'task-dispatched') &&
              event.message?.audioBase64 &&
              visibleRef.current
            ) {
              playReplyAudio(
                event.message.id,
                event.message.audioBase64,
                event.message.audioMimeType
              );
            }

            if (event.type === 'reply' && isSessionEndedReply(event) && visibleRef.current) {
              const hasAudio = Boolean(event.message?.audioBase64);
              scheduleAutoCloseAfterSessionEnd(hasAudio ? 3_500 : 1_100);
            }
          },
        });

        if (disposed) {
          nextUnsubscribe();
        } else {
          unsubscribe = nextUnsubscribe;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unsubscribe?.();
      playerRef.current?.stop();
      recorderRef.current?.cancel();
    };
  }, [clearAutoCloseTimer, playReplyAudio, scheduleAutoCloseAfterSessionEnd, startRecording]);

  // Escape ile kapat.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && visibleRef.current) {
        event.preventDefault();
        hideOverlayNow();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hideOverlayNow]);

  const handleToggleMic = useCallback(() => {
    if (isRecording || recorderRef.current?.isRecording) {
      recorderRef.current?.stop();
      return;
    }
    if (
      stateRef.current.listeningState === 'listening' ||
      stateRef.current.listeningState === 'wake-detected'
    ) {
      cancelBackendListen();
      return;
    }
    void startRecording();
  }, [cancelBackendListen, isRecording, startRecording]);

  const handleSendMessage = useCallback(
    async (text: string) => {
      const clean = text.trim();
      if (!clean || stateRef.current.busy) return;
      clearAutoCloseTimer();
      pendingAutoCloseRef.current = false;
      setLocalError(null);
      setDraft('');

      const optimisticId = `overlay-user-${Date.now()}`;
      const optimisticMessage: HeySovraMessage = {
        id: optimisticId,
        role: 'user',
        text: clean,
        createdAt: Date.now(),
        source: 'desktop',
      };

      setState((prev) => ({
        ...prev,
        busy: true,
        listeningState: 'thinking',
        messages: [...prev.messages, optimisticMessage],
      }));

      try {
        const client = await getHeySovraClient();
        const result = await client.sendMessage({
          text: clean,
          source: 'desktop',
          includeAudio: stateRef.current.autoSpeakReplies,
        });
        setState((prev) => mergeIncomingState(prev, result.state));
        if (result.message?.audioBase64) {
          playReplyAudio(
            result.message.id,
            result.message.audioBase64,
            result.message.audioMimeType
          );
        }
        if (isSessionEndedReply(result)) {
          scheduleAutoCloseAfterSessionEnd(result.message?.audioBase64 ? 3_500 : 1_100);
        }
      } catch (error) {
        setState((prev) => ({
          ...prev,
          busy: false,
          listeningState: 'idle',
          messages: prev.messages.filter((m) => m.id !== optimisticId),
        }));
        setLocalError(error instanceof Error ? error.message : 'Mesaj gönderilemedi.');
      }
    },
    [clearAutoCloseTimer, playReplyAudio, scheduleAutoCloseAfterSessionEnd]
  );

  // Mesaj veya durum değiştiğinde liste tabanına kaydır.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [state.messages.length, state.busy, state.listeningState, isRecording]);

  // Textarea yüksekliğini içeriğe göre ayarla.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 82)}px`;
  }, [draft]);

  const handleOpenTask = useCallback((task: HeySovraDispatchedTask) => {
    clearAutoCloseTimer();
    pendingAutoCloseRef.current = false;
    setVisible(false);
    bridgeRef.current.openTask({
      projectId: task.projectId,
      taskId: task.taskId,
      conversationId: task.conversationId,
    });
  }, [clearAutoCloseTimer]);

  const isListening =
    isRecording ||
    state.listeningState === 'listening' ||
    state.listeningState === 'wake-detected';
  const isSpeaking = playingMessageId !== null || state.listeningState === 'speaking';
  const isThinking = state.busy || state.listeningState === 'thinking';
  const status = describeOverlayStatus({
    listeningState: state.listeningState,
    isRecording,
    isSpeaking,
    isThinking,
  });
  const visibleMessages = state.messages.slice(-MAX_VISIBLE_MESSAGES);
  const visibleError = localError || state.lastError;
  const canSend = draft.trim().length > 0 && !state.busy;

  return (
    <div className="hey-sovra-overlay-root">
      <section
        aria-label="Hey Sovra mini asistan"
        data-testid="hey-sovra-overlay-card"
        data-visible={visible ? 'true' : 'false'}
        className="hey-sovra-overlay-card"
      >
        <div className="hey-sovra-overlay-glow-bar" data-phase={status.phase} />

        <header className="hey-sovra-overlay-header">
          <div className="hey-sovra-overlay-identity">
            <HeySovraMiniGlyph size="sm" active={status.active} audioLevel={audioLevel} />
            <div className="flex flex-col min-w-0">
              <span className="hey-sovra-overlay-title">Hey Sovra</span>
              <span
                className="hey-sovra-overlay-status"
                data-active={status.active ? 'true' : 'false'}
              >
                <span className="hey-sovra-overlay-status-dot" />
                <span>{status.label}</span>
              </span>
            </div>
          </div>

          <div className="hey-sovra-overlay-actions">
            <button
              type="button"
              className="hey-sovra-overlay-chip-btn"
              onClick={() => {
                clearAutoCloseTimer();
                setVisible(false);
                bridgeRef.current.openMainWindow();
              }}
            >
              Sovra&apos;yı Aç
            </button>
            <button
              type="button"
              aria-label="Kapat"
              className="hey-sovra-overlay-icon-btn"
              onClick={hideOverlayNow}
            >
              <X className="size-4" />
            </button>
          </div>
        </header>

        <div ref={listRef} className="hey-sovra-overlay-messages">
          {visibleMessages.length === 0 ? (
            <div className="hey-sovra-overlay-empty">
              {isListening ? (
                <>
                  <div className="hey-sovra-overlay-bars" aria-hidden="true">
                    {[0.65, 1, 0.8, 0.55].map((scale, index) => {
                      const height = Math.max(
                        6,
                        Math.round((8 + Math.min(1, audioLevel) * 10) * scale)
                      );
                      return <span key={index} style={{ height }} />;
                    })}
                  </div>
                  <span>Dinliyorum… konuşabilir ya da aşağıdan yazabilirsin.</span>
                </>
              ) : isThinking ? (
                <span>Düşünüyor…</span>
              ) : (
                <span>Ne yapmamı istersin?</span>
              )}
            </div>
          ) : (
            visibleMessages.map((message) => (
              <div
                key={message.id}
                data-role={message.role}
                className="hey-sovra-overlay-row"
              >
                <div className="hey-sovra-overlay-bubble">{message.text}</div>

                {message.role === 'assistant' && message.dispatchedTask ? (
                  <div
                    data-testid="hey-sovra-overlay-task-card"
                    className="hey-sovra-overlay-task-card"
                  >
                    <div className="hey-sovra-overlay-task-meta">
                      <span className="hey-sovra-overlay-task-project">
                        {message.dispatchedTask.projectName}
                      </span>
                      <span className="hey-sovra-overlay-task-title">
                        {message.dispatchedTask.taskTitle}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="hey-sovra-overlay-task-open"
                      onClick={() => handleOpenTask(message.dispatchedTask!)}
                    >
                      <span>Sohbete Git</span>
                      <ArrowRight className="size-3" />
                    </button>
                  </div>
                ) : null}

                {message.role === 'assistant' && message.audioBase64 ? (
                  <button
                    type="button"
                    className="hey-sovra-overlay-audio-btn"
                    onClick={() => {
                      if (playingMessageId === message.id) {
                        playerRef.current?.stop();
                      } else {
                        playReplyAudio(
                          message.id,
                          message.audioBase64,
                          message.audioMimeType,
                          true
                        );
                      }
                    }}
                  >
                    {playingMessageId === message.id ? (
                      <>
                        <VolumeX className="size-3.5" />
                        <span>Sustur</span>
                      </>
                    ) : (
                      <>
                        <Volume2 className="size-3.5" />
                        <span>Dinle</span>
                      </>
                    )}
                  </button>
                ) : null}
              </div>
            ))
          )}
        </div>

        {visibleError ? (
          <div className="hey-sovra-overlay-error" role="alert">
            <span>{visibleError}</span>
            <button
              type="button"
              aria-label="Hatayı kapat"
              className="hey-sovra-overlay-icon-btn"
              onClick={() => setLocalError(null)}
            >
              <X className="size-3.5" />
            </button>
          </div>
        ) : null}

        <div className="hey-sovra-overlay-composer">
          <textarea
            ref={inputRef}
            rows={1}
            value={draft}
            placeholder="Sovra'ya yaz veya konuş…"
            aria-label="Sovra'ya mesaj yaz"
            className="hey-sovra-overlay-input"
            onPointerDown={() => bridgeRef.current.focus()}
            onFocus={() => bridgeRef.current.focus()}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void handleSendMessage(draft);
              }
            }}
          />

          <button
            type="button"
            aria-label={isListening ? 'Dinlemeyi durdur' : 'Mikrofonu başlat'}
            data-testid="hey-sovra-overlay-mic"
            data-active={isListening ? 'true' : 'false'}
            className="hey-sovra-overlay-mic-btn"
            onClick={handleToggleMic}
          >
            {isListening ? <Square className="size-3.5" /> : <Mic className="size-4" />}
          </button>

          <button
            type="button"
            aria-label="Gönder"
            data-testid="hey-sovra-overlay-send"
            disabled={!canSend}
            className="hey-sovra-overlay-send-btn"
            onClick={() => void handleSendMessage(draft)}
          >
            <ArrowUp className="size-4" />
          </button>
        </div>
      </section>
    </div>
  );
}
