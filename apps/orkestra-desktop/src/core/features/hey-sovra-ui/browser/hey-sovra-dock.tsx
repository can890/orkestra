import { useCallback, useEffect, useRef, useState } from 'react';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import {
  clampNumber,
  DEFAULT_HEY_SOVRA_DOCK_POSITION,
  HeySovraOrb,
  type ViewportSize,
} from './hey-sovra-orb';
import { HeySovraPanel } from './hey-sovra-panel';
import {
  HeySovraAudioPlayer,
  HeySovraVoiceRecorder,
  type CapturedVoiceClip,
} from './hey-sovra-voice';
import { getHeySovraClient } from './heySovra-client';
import {
  DEFAULT_HEY_SOVRA_STATE,
  type HeySovraDispatchedTask,
  type HeySovraDockPosition,
  type HeySovraMessage,
  type HeySovraSetSettingsInput,
  type HeySovraState,
} from './types';

export type HeySovraDockProps = {
  /** Test veya özel yerleşimlerde başlangıç açık durumunu belirler. */
  defaultOpen?: boolean;
  /** Testlerde özel gezinme işleyicisi enjekte etmek için kullanılır. */
  onNavigateToTask?: (task: HeySovraDispatchedTask) => void;
  /** Testlerde ses oynatıcıyı enjekte etmek için kullanılır. */
  audioPlayer?: HeySovraAudioPlayer;
  /** Testlerde mikrofon kaydediciyi enjekte etmek için kullanılır. */
  voiceRecorder?: HeySovraVoiceRecorder;
};

const DESKTOP_CHANNEL = 'desktop' as const;
const DOCK_POSITION_STORAGE_KEY = 'hey-sovra-dock-position-v2';

function readViewportSize(): ViewportSize {
  if (typeof window === 'undefined') {
    return { width: 1280, height: 800 };
  }
  return {
    width: Math.max(320, window.innerWidth),
    height: Math.max(320, window.innerHeight),
  };
}

function loadSavedDockPosition(): HeySovraDockPosition {
  if (typeof window === 'undefined') {
    return DEFAULT_HEY_SOVRA_DOCK_POSITION;
  }
  try {
    const raw = window.localStorage.getItem(DOCK_POSITION_STORAGE_KEY);
    if (!raw) return DEFAULT_HEY_SOVRA_DOCK_POSITION;
    const parsed = JSON.parse(raw) as Partial<HeySovraDockPosition> | null;
    const edge = parsed?.edge;
    const ratio = parsed?.ratio;
    if (
      (edge === 'right' || edge === 'left' || edge === 'top' || edge === 'bottom') &&
      typeof ratio === 'number' &&
      Number.isFinite(ratio)
    ) {
      return { edge, ratio: clampNumber(ratio, 0, 1) };
    }
  } catch {
    // localStorage erişilemiyorsa varsayılan kenar konumunu kullan.
  }
  return DEFAULT_HEY_SOVRA_DOCK_POSITION;
}

function persistDockPosition(position: HeySovraDockPosition): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DOCK_POSITION_STORAGE_KEY, JSON.stringify(position));
  } catch {
    // Depolama dolu veya kısıtlıysa sessizce yoksay.
  }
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
  const normalizedNext: HeySovraState = {
    ...next,
    announceTaskCompletions:
      next.announceTaskCompletions ??
      prev.announceTaskCompletions ??
      DEFAULT_HEY_SOVRA_STATE.announceTaskCompletions,
    taskAnnouncementScope:
      next.taskAnnouncementScope ??
      prev.taskAnnouncementScope ??
      DEFAULT_HEY_SOVRA_STATE.taskAnnouncementScope,
    atlasAccessEnabled:
      next.atlasAccessEnabled ??
      prev.atlasAccessEnabled ??
      DEFAULT_HEY_SOVRA_STATE.atlasAccessEnabled,
    dispatchProvider:
      next.dispatchProvider !== undefined ? next.dispatchProvider : prev.dispatchProvider,
    dispatchModel: next.dispatchModel !== undefined ? next.dispatchModel : prev.dispatchModel,
    dispatchEffort: next.dispatchEffort !== undefined ? next.dispatchEffort : prev.dispatchEffort,
    dispatchPermissionMode:
      next.dispatchPermissionMode !== undefined
        ? next.dispatchPermissionMode
        : prev.dispatchPermissionMode,
    dispatchAgents:
      Array.isArray(next.dispatchAgents) && next.dispatchAgents.length > 0
        ? next.dispatchAgents
        : prev.dispatchAgents,
  };
  if (prev.messages.length === 0 || normalizedNext.messages.length === 0) {
    return normalizedNext;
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
  if (prevAudioById.size === 0) return normalizedNext;

  let changed = false;
  const mergedMessages = normalizedNext.messages.map((message) => {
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

  return changed ? { ...normalizedNext, messages: mergedMessages } : normalizedNext;
}

export function HeySovraDock({
  defaultOpen = false,
  onNavigateToTask,
  audioPlayer: injectedPlayer,
  voiceRecorder: injectedRecorder,
}: HeySovraDockProps) {
  const { navigate } = useNavigate();
  const [open, setOpen] = useState(defaultOpen);
  const [state, setState] = useState<HeySovraState>(DEFAULT_HEY_SOVRA_STATE);
  const [isRecording, setIsRecording] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [playingMessageId, setPlayingMessageId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [dockPosition, setDockPosition] = useState<HeySovraDockPosition>(() =>
    loadSavedDockPosition()
  );
  const [viewport, setViewport] = useState<ViewportSize>(() => readViewportSize());

  useEffect(() => {
    const handleResize = () => {
      setViewport(readViewportSize());
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const handleDockPositionChange = useCallback((next: HeySovraDockPosition) => {
    const normalized: HeySovraDockPosition = {
      edge: next.edge,
      ratio: clampNumber(next.ratio, 0, 1),
    };
    setDockPosition(normalized);
    persistDockPosition(normalized);
  }, []);

  const playerRef = useRef<HeySovraAudioPlayer | null>(null);
  if (!playerRef.current) {
    playerRef.current = injectedPlayer ?? new HeySovraAudioPlayer();
  }

  const recorderRef = useRef<HeySovraVoiceRecorder | null>(null);
  if (!recorderRef.current) {
    recorderRef.current = injectedRecorder ?? new HeySovraVoiceRecorder();
  }

  const stateRef = useRef(state);
  stateRef.current = state;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const lastPlayedIdRef = useRef<string | null>(null);

  const playReplyAudio = useCallback(
    (messageId: string, audioBase64?: string, audioMimeType?: string, force = false) => {
      if (!audioBase64) return;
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
      .catch(() => {
        // Arka uç erişilemiyorsa yerel durumu idle bırak.
      });
  }, []);

  const handleVoiceClipComplete = useCallback(
    async (clip: CapturedVoiceClip) => {
      setIsRecording(false);
      setAudioLevel(0);
      setLocalError(null);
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
          setLocalError('Ses duyulmadı, tekrar deneyebilirsin.');
          return;
        }

        const audioBase64 = result.audioBase64 ?? result.reply?.audioBase64;
        const audioMimeType = result.audioMimeType ?? result.reply?.audioMimeType;
        const replyId = result.reply?.id ?? `voice-${Date.now()}`;
        if (audioBase64) {
          playReplyAudio(replyId, audioBase64, audioMimeType);
        }
        if (isSessionEndedReply(result)) {
          closePanelRef.current();
        }
      } catch (error) {
        setState((prev) => ({ ...prev, busy: false, listeningState: 'idle' }));
        setLocalError(
          error instanceof Error ? error.message : 'Sesli komut işlenirken bir sorun oluştu.'
        );
      }
    },
    [playReplyAudio]
  );

  const startRecording = useCallback(async () => {
    setLocalError(null);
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
  }, [cancelBackendListen, handleVoiceClipComplete]);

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

  const handleClosePanel = useCallback(() => {
    setOpen(false);
    if (isRecording || recorderRef.current?.isRecording) {
      recorderRef.current?.cancel();
      return;
    }
    if (
      stateRef.current.listeningState === 'listening' ||
      stateRef.current.listeningState === 'wake-detected'
    ) {
      cancelBackendListen();
    }
  }, [cancelBackendListen, isRecording]);

  const closePanelRef = useRef(handleClosePanel);
  closePanelRef.current = handleClosePanel;

  // Oynatıcı durumunu bileşene bağla.
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    return player.subscribe((snapshot) => {
      setPlayingMessageId(snapshot.playingMessageId);
    });
  }, []);

  // Başlangıç durumunu yükle ve canlı `heySovra.events` akışına abone ol.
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
                if (event.state) {
                  stateRef.current = {
                    ...stateRef.current,
                    autoSpeakReplies: event.state.autoSpeakReplies,
                    announceTaskCompletions:
                      event.state.announceTaskCompletions ??
                      stateRef.current.announceTaskCompletions,
                    taskAnnouncementScope:
                      event.state.taskAnnouncementScope ?? stateRef.current.taskAnnouncementScope,
                    atlasAccessEnabled:
                      event.state.atlasAccessEnabled ?? stateRef.current.atlasAccessEnabled,
                    dispatchProvider:
                      event.state.dispatchProvider !== undefined
                        ? event.state.dispatchProvider
                        : stateRef.current.dispatchProvider,
                    dispatchModel:
                      event.state.dispatchModel !== undefined
                        ? event.state.dispatchModel
                        : stateRef.current.dispatchModel,
                    dispatchEffort:
                      event.state.dispatchEffort !== undefined
                        ? event.state.dispatchEffort
                        : stateRef.current.dispatchEffort,
                    dispatchPermissionMode:
                      event.state.dispatchPermissionMode !== undefined
                        ? event.state.dispatchPermissionMode
                        : stateRef.current.dispatchPermissionMode,
                  };
                }
                if (!event.overlayActive) {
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
              if (event.targetSurface === 'overlay' || event.overlayActive === true) {
                setLocalError(null);
                return;
              }
              setOpen(true);
              setLocalError(null);
              if (event.autoListen === true && !event.daemonCapturing) {
                void startRecording();
              }
              return;
            }
            if (
              (event.type === 'reply' || event.type === 'task-dispatched') &&
              event.message?.audioBase64 &&
              !event.overlayActive
            ) {
              playReplyAudio(
                event.message.id,
                event.message.audioBase64,
                event.message.audioMimeType
              );
            }
            if (event.type === 'reply' && isSessionEndedReply(event) && !event.overlayActive) {
              closePanelRef.current();
            }
          },
        });

        if (disposed) {
          nextUnsubscribe();
        } else {
          unsubscribe = nextUnsubscribe;
        }
      })
      .catch(() => {
        // Wire bağlantısı yoksa sessizce bekle.
      });

    return () => {
      disposed = true;
      unsubscribe?.();
      playerRef.current?.stop();
      recorderRef.current?.cancel();
    };
  }, [playReplyAudio, startRecording]);

  // Kısayol (⌘⇧S / Ctrl+Shift+S) ve Escape desteği.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (open) {
          handleClosePanel();
        } else {
          setOpen(true);
        }
      } else if (event.key === 'Escape' && open) {
        handleClosePanel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClosePanel, open]);

  const handleSendMessage = useCallback(
    async (text: string) => {
      setLocalError(null);
      const optimisticId = `local-user-${Date.now()}`;
      const optimisticMessage: HeySovraMessage = {
        id: optimisticId,
        role: 'user',
        text,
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
          text,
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
          closePanelRef.current();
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
    [playReplyAudio]
  );

  const handleToggleAutoSpeak = useCallback(async (next: boolean) => {
    setLocalError(null);
    if (!next) {
      playerRef.current?.stop();
    }
    setState((prev) => ({ ...prev, autoSpeakReplies: next }));
    try {
      const client = await getHeySovraClient();
      const updated = await client.setSettings({
        autoSpeakReplies: next,
        channel: DESKTOP_CHANNEL,
      });
      setState((prev) => mergeIncomingState(prev, updated));
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Ses ayarı güncellenemedi.');
    }
  }, []);

  const handleToggleBackgroundWake = useCallback(async (next: boolean) => {
    setLocalError(null);
    setState((prev) => ({
      ...prev,
      wakeWordEnabled: next,
      backgroundDaemonRunning: next ? prev.backgroundDaemonRunning : false,
    }));
    try {
      const client = await getHeySovraClient();
      const updated = await client.setSettings({
        wakeWordEnabled: next,
        installBackgroundDaemon: next,
        channel: DESKTOP_CHANNEL,
      });
      setState((prev) => mergeIncomingState(prev, updated));
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Arka plan ayarı güncellenemedi.');
    }
  }, []);

  const handleToggleAnnounceCompletions = useCallback(async (next: boolean) => {
    setLocalError(null);
    setState((prev) => ({ ...prev, announceTaskCompletions: next }));
    try {
      const client = await getHeySovraClient();
      const updated = await client.setSettings({
        announceTaskCompletions: next,
        channel: DESKTOP_CHANNEL,
      });
      setState((prev) => mergeIncomingState(prev, updated));
    } catch (error) {
      setLocalError(
        error instanceof Error ? error.message : 'Otomatik duyuru ayarı güncellenemedi.'
      );
    }
  }, []);

  const handleUpdateSettings = useCallback(
    async (patch: Omit<HeySovraSetSettingsInput, 'channel'>) => {
      setLocalError(null);
      setState((prev) => {
        const nextProvider =
          patch.dispatchProvider !== undefined ? patch.dispatchProvider : prev.dispatchProvider;
        const providerChanged =
          patch.dispatchProvider !== undefined && patch.dispatchProvider !== prev.dispatchProvider;
        const nextModel =
          patch.dispatchModel !== undefined
            ? patch.dispatchModel
            : providerChanged
              ? null
              : prev.dispatchModel;
        return {
          ...prev,
          ...(patch.atlasAccessEnabled !== undefined
            ? { atlasAccessEnabled: patch.atlasAccessEnabled }
            : {}),
          dispatchProvider: nextProvider,
          dispatchModel: nextModel,
          ...(patch.dispatchEffort !== undefined ? { dispatchEffort: patch.dispatchEffort } : {}),
          ...(patch.dispatchPermissionMode !== undefined
            ? { dispatchPermissionMode: patch.dispatchPermissionMode }
            : {}),
        };
      });
      try {
        const client = await getHeySovraClient();
        const updated = await client.setSettings({
          ...patch,
          channel: DESKTOP_CHANNEL,
        });
        setState((prev) => mergeIncomingState(prev, updated));
      } catch (error) {
        setLocalError(error instanceof Error ? error.message : 'Görev veya Atlas ayarı güncellenemedi.');
      }
    },
    []
  );

  const handleClearHistory = useCallback(async () => {
    setLocalError(null);
    playerRef.current?.stop();
    try {
      const client = await getHeySovraClient();
      const updated = await client.clearHistory({ channel: DESKTOP_CHANNEL });
      setState(updated);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Geçmiş temizlenemedi.');
    }
  }, []);

  const handleNewConversation = useCallback(async () => {
    setLocalError(null);
    playerRef.current?.stop();
    try {
      const client = await getHeySovraClient();
      const updated = await client.newConversation({ channel: DESKTOP_CHANNEL });
      setState(updated);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Yeni konuşma başlatılamadı.');
    }
  }, []);

  const handleSelectConversation = useCallback(async (conversationId: string) => {
    setLocalError(null);
    playerRef.current?.stop();
    try {
      const client = await getHeySovraClient();
      const updated = await client.selectConversation({
        conversationId,
        channel: DESKTOP_CHANNEL,
      });
      setState((prev) => mergeIncomingState(prev, updated));
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Konuşma açılamadı.');
    }
  }, []);

  const handlePlayMessageAudio = useCallback(
    (message: HeySovraMessage) => {
      if (!message.audioBase64) return;
      playReplyAudio(message.id, message.audioBase64, message.audioMimeType, true);
    },
    [playReplyAudio]
  );

  const handleStopAudio = useCallback(() => {
    playerRef.current?.stop();
  }, []);

  const handleNavigateToTask = useCallback(
    (task: HeySovraDispatchedTask) => {
      if (onNavigateToTask) {
        onNavigateToTask(task);
      } else {
        navigate(taskViewDef({ projectId: task.projectId, taskId: task.taskId }));
      }
      setOpen(false);
    },
    [navigate, onNavigateToTask]
  );

  const handleDismissError = useCallback(() => {
    setLocalError(null);
    setState((prev) => ({ ...prev, lastError: null }));
  }, []);

  const wakeActive = state.wakeWordEnabled || state.backgroundDaemonRunning;
  const isSpeaking = playingMessageId !== null || state.listeningState === 'speaking';

  return (
    <>
      {open && (
        <HeySovraPanel
          state={state}
          isRecording={isRecording}
          audioLevel={audioLevel}
          playingMessageId={playingMessageId}
          localError={localError}
          dockPosition={dockPosition}
          viewport={viewport}
          onClose={handleClosePanel}
          onSendMessage={(text) => {
            void handleSendMessage(text);
          }}
          onToggleMic={handleToggleMic}
          onToggleAutoSpeak={(next) => {
            void handleToggleAutoSpeak(next);
          }}
          onToggleBackgroundWake={(next) => {
            void handleToggleBackgroundWake(next);
          }}
          onToggleAnnounceCompletions={(next) => {
            void handleToggleAnnounceCompletions(next);
          }}
          onUpdateSettings={(patch) => {
            void handleUpdateSettings(patch);
          }}
          onClearHistory={() => {
            void handleClearHistory();
          }}
          onNewConversation={() => {
            void handleNewConversation();
          }}
          onSelectConversation={(conversationId) => {
            void handleSelectConversation(conversationId);
          }}
          onPlayMessageAudio={handlePlayMessageAudio}
          onStopAudio={handleStopAudio}
          onNavigateToTask={handleNavigateToTask}
          onDismissError={handleDismissError}
        />
      )}

      <HeySovraOrb
        open={open}
        listeningState={state.listeningState}
        isRecording={isRecording}
        isSpeaking={isSpeaking}
        isBusy={state.busy}
        wakeActive={wakeActive}
        hotkey={state.hotkey}
        audioLevel={audioLevel}
        dockPosition={dockPosition}
        viewport={viewport}
        onDockPositionChange={handleDockPositionChange}
        onToggle={() => {
          if (open) {
            handleClosePanel();
          } else {
            setOpen(true);
          }
        }}
      />
    </>
  );
}
