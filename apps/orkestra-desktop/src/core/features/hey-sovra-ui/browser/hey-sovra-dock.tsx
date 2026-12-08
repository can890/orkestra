import { useCallback, useEffect, useRef, useState } from 'react';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { HeySovraOrb } from './hey-sovra-orb';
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
  type HeySovraMessage,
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
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });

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
        setState(result.state);

        const audioBase64 = result.audioBase64 ?? result.reply?.audioBase64;
        const audioMimeType = result.audioMimeType ?? result.reply?.audioMimeType;
        const replyId = result.reply?.id ?? `voice-${Date.now()}`;
        if (audioBase64) {
          playReplyAudio(replyId, audioBase64, audioMimeType);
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
    const started = await recorderRef.current?.start({
      onLevel: (level) => setAudioLevel(level),
      onComplete: (clip) => {
        void handleVoiceClipComplete(clip);
      },
      onCancel: () => {
        setIsRecording(false);
        setAudioLevel(0);
      },
      onError: (message) => {
        setIsRecording(false);
        setAudioLevel(0);
        setLocalError(message);
      },
    });
    if (started) {
      setIsRecording(true);
    }
  }, [handleVoiceClipComplete]);

  const handleToggleMic = useCallback(() => {
    if (isRecording || recorderRef.current?.isRecording) {
      recorderRef.current?.stop();
      return;
    }
    void startRecording();
  }, [isRecording, startRecording]);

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
          const initial = await client.getState();
          if (!disposed && initial) {
            setState(initial);
          }
        } catch {
          // Arka uç henüz hazır değilse varsayılan durumla devam et.
        }

        if (disposed) return;

        const nextUnsubscribe = await client.events.subscribe(undefined, {
          onEvent: (event) => {
            if (disposed) return;
            if (event.state) {
              setState(event.state);
            }
            if (event.type === 'wake') {
              setOpen(true);
              setLocalError(null);
              if (event.autoListen) {
                void startRecording();
              }
              return;
            }
            if (
              (event.type === 'reply' || event.type === 'task-dispatched') &&
              event.message?.audioBase64
            ) {
              playReplyAudio(
                event.message.id,
                event.message.audioBase64,
                event.message.audioMimeType
              );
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
        setOpen((prev) => !prev);
      } else if (event.key === 'Escape' && open) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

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
        setState(result.state);
        if (result.message?.audioBase64) {
          playReplyAudio(
            result.message.id,
            result.message.audioBase64,
            result.message.audioMimeType
          );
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
      const updated = await client.setSettings({ autoSpeakReplies: next });
      setState(updated);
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
      });
      setState(updated);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Arka plan ayarı güncellenemedi.');
    }
  }, []);

  const handleClearHistory = useCallback(async () => {
    setLocalError(null);
    playerRef.current?.stop();
    try {
      const client = await getHeySovraClient();
      const updated = await client.clearHistory();
      setState(updated);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Geçmiş temizlenemedi.');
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
          offset={offset}
          onClose={() => setOpen(false)}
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
          onClearHistory={() => {
            void handleClearHistory();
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
        offset={offset}
        onOffsetChange={setOffset}
        onToggle={() => setOpen((prev) => !prev)}
      />
    </>
  );
}
