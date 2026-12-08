import { useCallback, useEffect, useRef, useState } from 'react';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { getVoiceClient } from '@core/features/voice/api/browser/client';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import {
  buildDefaultPromptForAttachments,
  upsertContextAttachment,
} from './hey-sovra-attachments';
import {
  clampNumber,
  DEFAULT_HEY_SOVRA_DOCK_POSITION,
  HeySovraOrb,
  type ViewportSize,
} from './hey-sovra-orb';
import { HeySovraPanel } from './hey-sovra-panel';
import {
  DEFAULT_MAX_CLIP_MS,
  HeySovraAudioPlayer,
  HeySovraVoiceRecorder,
  TARGET_SAMPLE_RATE,
  type CapturedVoiceClip,
  type StreamingDictationClient,
} from './hey-sovra-voice';
import { getHeySovraClient } from './heySovra-client';
import {
  DEFAULT_HEY_SOVRA_STATE,
  type HeySovraAttachment,
  type HeySovraContextCaptureOutput,
  type HeySovraDispatchedTask,
  type HeySovraDockPosition,
  type HeySovraMessage,
  type HeySovraPendingPermission,
  type HeySovraResolveAgentPermissionInput,
  type HeySovraResolveConfirmationInput,
  type HeySovraSetSettingsInput,
  type HeySovraState,
  type HeySovraTranscribePartialInput,
  type HeySovraTranscribePartialOutput,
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
  /** Testlerde canlı dikte akış istemcisini enjekte etmek için kullanılır. */
  streamingDictationClient?: StreamingDictationClient | null;
};

async function resolveOptionalStreamingDictationClient(): Promise<StreamingDictationClient | null> {
  try {
    const client = await getVoiceClient();
    if (
      client &&
      typeof client.startDictationStream === 'function' &&
      typeof client.pushDictationChunk === 'function' &&
      typeof client.finishDictationStream === 'function' &&
      typeof client.cancelDictationStream === 'function'
    ) {
      return client;
    }
    return null;
  } catch {
    return null;
  }
}

const DESKTOP_CHANNEL = 'desktop' as const;
const DOCK_POSITION_STORAGE_KEY = 'hey-sovra-dock-position-v2';
const MAX_TRACKED_AUDIO_KEYS = 64;
const AUTO_RELISTEN_ECHO_GUARD_MS = 250;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLInputElement ||
    target.isContentEditable
  );
}

type OptionalClientExtras = {
  clearError?: (input?: { channel?: 'desktop' | 'mobile' }) => Promise<HeySovraState>;
  suppressDaemon?: (input: { ms: number }) => Promise<{ suppressedUntilMs: number }>;
  resolveConfirmation?: (input: HeySovraResolveConfirmationInput) => Promise<HeySovraState>;
  resolveAgentPermission?: (input: HeySovraResolveAgentPermissionInput) => Promise<HeySovraState>;
  captureScreenContext?: () => Promise<HeySovraContextCaptureOutput>;
  readClipboardContext?: () => Promise<HeySovraContextCaptureOutput>;
  transcribePartial?: (
    input: HeySovraTranscribePartialInput
  ) => Promise<HeySovraTranscribePartialOutput>;
};

function buildAudioDedupeKeys(
  messageId: string,
  turnId?: string,
  chunkIndex?: number,
  chunkCount?: number
): string[] {
  const isChunked =
    typeof chunkIndex === 'number' &&
    (chunkIndex > 0 || (typeof chunkCount === 'number' && chunkCount > 1));
  const suffix = isChunked ? `#chunk:${chunkIndex}` : '';
  const keys = [`${messageId}${suffix}`];
  if (turnId) {
    keys.push(`turn:${turnId}:${messageId}${suffix}`);
  }
  return keys;
}

function recordAudioDedupeKeys(set: Set<string>, keys: readonly string[]): void {
  for (const key of keys) {
    set.add(key);
  }
  while (set.size > MAX_TRACKED_AUDIO_KEYS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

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
  conversationEnded?: boolean;
  message?: HeySovraMessage;
  reply?: HeySovraMessage;
}): boolean {
  return (
    payload.sessionEnded === true ||
    payload.conversationEnded === true ||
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
    hostName: next.hostName !== undefined ? next.hostName : prev.hostName,
    mediaDuckOnWake:
      next.mediaDuckOnWake !== undefined
        ? next.mediaDuckOnWake
        : (prev.mediaDuckOnWake ?? DEFAULT_HEY_SOVRA_STATE.mediaDuckOnWake),
    autoRelistenOnClarify:
      next.autoRelistenOnClarify !== undefined
        ? next.autoRelistenOnClarify
        : (prev.autoRelistenOnClarify ?? DEFAULT_HEY_SOVRA_STATE.autoRelistenOnClarify),
    streamingTtsEnabled:
      next.streamingTtsEnabled !== undefined
        ? next.streamingTtsEnabled
        : (prev.streamingTtsEnabled ?? DEFAULT_HEY_SOVRA_STATE.streamingTtsEnabled),
    pendingConfirmation: next.pendingConfirmation ?? null,
    pendingPermissions: Array.isArray(next.pendingPermissions) ? next.pendingPermissions : [],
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
  streamingDictationClient: injectedStreamingClient,
}: HeySovraDockProps) {
  const { navigate } = useNavigate();
  const [open, setOpen] = useState(defaultOpen);
  const [state, setState] = useState<HeySovraState>(DEFAULT_HEY_SOVRA_STATE);
  const [isRecording, setIsRecording] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [streamingReply, setStreamingReply] = useState<{ turnId: string; text: string } | null>(
    null
  );
  const [playingMessageId, setPlayingMessageId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<HeySovraAttachment[]>([]);
  const [capturingKind, setCapturingKind] = useState<'screenshot' | 'clipboard' | null>(null);
  const [resolvingConfirmationId, setResolvingConfirmationId] = useState<string | null>(null);
  const [resolvingPermissionIds, setResolvingPermissionIds] = useState<Record<string, boolean>>({});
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
  const openRef = useRef(open);
  openRef.current = open;
  const isRecordingRef = useRef(isRecording);
  isRecordingRef.current = isRecording;
  const playingMessageIdRef = useRef(playingMessageId);
  playingMessageIdRef.current = playingMessageId;
  const hadPlayingAudioRef = useRef(false);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const userTypingRef = useRef(false);
  const pendingAutoRelistenRef = useRef(false);
  const autoRelistenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recordingSessionRef = useRef(0);
  const partialInFlightRef = useRef(false);
  const messageAudioChunksRef = useRef<
    Map<string, Array<{ chunkIndex: number; audioBase64: string; audioMimeType?: string }>>
  >(new Map());

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (autoRelistenTimerRef.current) {
        clearTimeout(autoRelistenTimerRef.current);
        autoRelistenTimerRef.current = null;
      }
    };
  }, []);

  const clearAutoRelisten = useCallback(() => {
    pendingAutoRelistenRef.current = false;
    if (autoRelistenTimerRef.current) {
      clearTimeout(autoRelistenTimerRef.current);
      autoRelistenTimerRef.current = null;
    }
  }, []);

  const playedAudioKeysRef = useRef<Set<string>>(new Set());

  const playReplyAudio = useCallback(
    (
      messageId: string,
      audioBase64?: string,
      audioMimeType?: string,
      force = false,
      turnId?: string,
      chunkMeta?: {
        chunkIndex?: number;
        chunkCount?: number;
        isFinalChunk?: boolean;
        autoRelisten?: boolean;
      }
    ) => {
      if (!audioBase64) return;
      if (!force && !stateRef.current.autoSpeakReplies) return;
      const dedupeKeys = buildAudioDedupeKeys(
        messageId,
        turnId,
        chunkMeta?.chunkIndex,
        chunkMeta?.chunkCount
      );
      if (!force && dedupeKeys.some((key) => playedAudioKeysRef.current.has(key))) return;
      recordAudioDedupeKeys(playedAudioKeysRef.current, dedupeKeys);
      if (chunkMeta?.autoRelisten) {
        pendingAutoRelistenRef.current = true;
      }
      const player = playerRef.current;
      if (player && typeof player.enqueueChunk === 'function') {
        void player.enqueueChunk({
          messageId,
          turnId,
          audioBase64,
          mimeType: audioMimeType,
          chunkIndex: chunkMeta?.chunkIndex,
          chunkCount: chunkMeta?.chunkCount,
          isFinalChunk: chunkMeta?.isFinalChunk,
          autoRelisten: chunkMeta?.autoRelisten,
        });
      } else {
        void player?.play(messageId, audioBase64, audioMimeType);
      }
    },
    []
  );

  const cancelBackendListen = useCallback(() => {
    if (mountedRef.current) {
      setState((prev) =>
        prev.listeningState === 'listening' ||
        prev.listeningState === 'wake-detected' ||
        prev.listeningState === 'speaking'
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
      recordingSessionRef.current += 1;
      partialInFlightRef.current = false;
      setInterimTranscript('');
      setStreamingReply(null);
      setIsRecording(false);
      setAudioLevel(0);
      setLocalError(null);
      clearAutoRelisten();
      userTypingRef.current = false;

      const attachedItems = attachmentsRef.current;
      const liveText = clip.liveTranscript?.trim() ?? '';

      if (liveText) {
        const optimisticId = `local-voice-${Date.now()}`;
        const optimisticMessage: HeySovraMessage = {
          id: optimisticId,
          role: 'user',
          text: liveText,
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
            text: liveText,
            source: 'desktop',
            includeAudio: stateRef.current.autoSpeakReplies,
            ...(attachedItems.length > 0 ? { attachments: attachedItems } : {}),
          });
          setStreamingReply(null);
          setState((prev) => mergeIncomingState(prev, result.state));
          if (attachedItems.length > 0) {
            setAttachments([]);
          }
          const wantsAutoRelisten =
            result.autoRelisten === true &&
            result.state.autoRelistenOnClarify !== false &&
            !isSessionEndedReply(result);
          if (wantsAutoRelisten) {
            pendingAutoRelistenRef.current = true;
            userTypingRef.current = false;
          }
          if (result.message?.audioBase64) {
            playReplyAudio(
              result.message.id,
              result.message.audioBase64,
              result.message.audioMimeType,
              false,
              result.message.turnId,
              {
                chunkIndex: 0,
                chunkCount: 1,
                isFinalChunk: true,
                autoRelisten: wantsAutoRelisten,
              }
            );
          } else if (wantsAutoRelisten && !result.state.autoSpeakReplies) {
            scheduleAutoRelistenRef.current();
          }
          if (isSessionEndedReply(result)) {
            clearAutoRelisten();
            closePanelRef.current();
          }
        } catch (error) {
          setStreamingReply(null);
          setState((prev) => ({
            ...prev,
            busy: false,
            listeningState: 'idle',
            messages: prev.messages.filter((m) => m.id !== optimisticId),
          }));
          setLocalError(
            error instanceof Error ? error.message : 'Sesli komut işlenirken bir sorun oluştu.'
          );
        }
        return;
      }

      setState((prev) => ({ ...prev, busy: true, listeningState: 'thinking' }));

      try {
        const client = await getHeySovraClient();
        const result = await client.processVoiceClip({
          pcm16Base64: clip.pcm16Base64,
          sampleRate: clip.sampleRate,
          mode: 'command',
          source: 'desktop',
          includeAudio: stateRef.current.autoSpeakReplies,
          ...(attachedItems.length > 0 ? { attachments: attachedItems } : {}),
        });
        setStreamingReply(null);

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

        if (attachedItems.length > 0) {
          setAttachments([]);
        }

        const audioBase64 = result.audioBase64 ?? result.reply?.audioBase64;
        const audioMimeType = result.audioMimeType ?? result.reply?.audioMimeType;
        const replyId = result.reply?.id ?? `voice-${Date.now()}`;
        const wantsAutoRelisten =
          result.autoRelisten === true &&
          nextState.autoRelistenOnClarify !== false &&
          !isSessionEndedReply(result);
        if (wantsAutoRelisten) {
          pendingAutoRelistenRef.current = true;
          userTypingRef.current = false;
        }
        if (audioBase64) {
          playReplyAudio(replyId, audioBase64, audioMimeType, false, result.reply?.turnId, {
            chunkIndex: 0,
            chunkCount: 1,
            isFinalChunk: true,
            autoRelisten: wantsAutoRelisten,
          });
        } else if (wantsAutoRelisten && !nextState.autoSpeakReplies) {
          scheduleAutoRelistenRef.current();
        }
        if (isSessionEndedReply(result)) {
          clearAutoRelisten();
          closePanelRef.current();
        }
      } catch (error) {
        setStreamingReply(null);
        setState((prev) => ({ ...prev, busy: false, listeningState: 'idle' }));
        setLocalError(
          error instanceof Error ? error.message : 'Sesli komut işlenirken bir sorun oluştu.'
        );
      }
    },
    [clearAutoRelisten, playReplyAudio]
  );

  const startRecording = useCallback(async () => {
    setLocalError(null);
    clearAutoRelisten();
    playerRef.current?.stop();

    const sessionId = ++recordingSessionRef.current;
    partialInFlightRef.current = false;
    setInterimTranscript('');

    // Elle mikrofon açılırken arka plan uyandırma servisinin çift tetiklenmesini bastır.
    void getHeySovraClient()
      .then((client) => {
        const extras = client as unknown as OptionalClientExtras;
        if (typeof extras.suppressDaemon === 'function') {
          return extras.suppressDaemon({ ms: DEFAULT_MAX_CLIP_MS + 1_500 });
        }
        return undefined;
      })
      .catch(() => {});

    let cancelNotified = false;
    const notifyCancelOnce = () => {
      if (cancelNotified) return;
      cancelNotified = true;
      cancelBackendListen();
    };

    const streamingClient =
      injectedStreamingClient !== undefined
        ? injectedStreamingClient
        : await resolveOptionalStreamingDictationClient();

    if (recordingSessionRef.current !== sessionId || !mountedRef.current) {
      return;
    }

    const started = await recorderRef.current?.start({
      streamingClient,
      onLevel: (level) => setAudioLevel(level),
      onLiveTranscript: (liveText) => {
        if (mountedRef.current && recordingSessionRef.current === sessionId && liveText.trim()) {
          setInterimTranscript(liveText.trim());
        }
      },
      onPartialPcm: (pcmBase64) => {
        if (partialInFlightRef.current || recordingSessionRef.current !== sessionId) return;
        partialInFlightRef.current = true;
        void getHeySovraClient()
          .then((client) => {
            const extras = client as unknown as OptionalClientExtras;
            if (typeof extras.transcribePartial !== 'function') return undefined;
            return extras.transcribePartial({
              pcmBase64,
              sampleRate: TARGET_SAMPLE_RATE,
              channel: DESKTOP_CHANNEL,
            });
          })
          .then((partial) => {
            if (
              mountedRef.current &&
              recordingSessionRef.current === sessionId &&
              isRecordingRef.current &&
              partial?.text?.trim()
            ) {
              setInterimTranscript(partial.text.trim());
            }
          })
          .catch(() => {})
          .finally(() => {
            partialInFlightRef.current = false;
          });
      },
      onComplete: (clip) => {
        void handleVoiceClipComplete(clip);
      },
      onCancel: () => {
        recordingSessionRef.current += 1;
        partialInFlightRef.current = false;
        setInterimTranscript('');
        setIsRecording(false);
        setAudioLevel(0);
        notifyCancelOnce();
      },
      onError: (message) => {
        recordingSessionRef.current += 1;
        partialInFlightRef.current = false;
        setInterimTranscript('');
        setIsRecording(false);
        setAudioLevel(0);
        setLocalError(message);
        notifyCancelOnce();
      },
    });
    if (started) {
      setIsRecording(true);
    } else {
      recordingSessionRef.current += 1;
      partialInFlightRef.current = false;
      setInterimTranscript('');
      setIsRecording(false);
      setAudioLevel(0);
      notifyCancelOnce();
    }
  }, [cancelBackendListen, clearAutoRelisten, handleVoiceClipComplete, injectedStreamingClient]);

  const scheduleAutoRelisten = useCallback(() => {
    if (autoRelistenTimerRef.current) {
      clearTimeout(autoRelistenTimerRef.current);
      autoRelistenTimerRef.current = null;
    }
    if (
      !mountedRef.current ||
      !openRef.current ||
      userTypingRef.current ||
      stateRef.current.autoRelistenOnClarify === false ||
      stateRef.current.busy ||
      isRecordingRef.current
    ) {
      pendingAutoRelistenRef.current = false;
      return;
    }
    autoRelistenTimerRef.current = setTimeout(() => {
      autoRelistenTimerRef.current = null;
      if (
        !mountedRef.current ||
        !openRef.current ||
        userTypingRef.current ||
        stateRef.current.autoRelistenOnClarify === false ||
        stateRef.current.busy ||
        isRecordingRef.current ||
        playingMessageIdRef.current !== null
      ) {
        pendingAutoRelistenRef.current = false;
        return;
      }
      pendingAutoRelistenRef.current = false;
      void startRecording();
    }, AUTO_RELISTEN_ECHO_GUARD_MS);
  }, [startRecording]);

  const scheduleAutoRelistenRef = useRef(scheduleAutoRelisten);
  scheduleAutoRelistenRef.current = scheduleAutoRelisten;

  const triggerBargeIn = useCallback(() => {
    clearAutoRelisten();
    playerRef.current?.stop();
    cancelBackendListen();
    void startRecording();
  }, [cancelBackendListen, clearAutoRelisten, startRecording]);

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
    if (playingMessageIdRef.current !== null || stateRef.current.listeningState === 'speaking') {
      triggerBargeIn();
      return;
    }
    void startRecording();
  }, [cancelBackendListen, isRecording, startRecording, triggerBargeIn]);

  const handleClosePanel = useCallback(() => {
    clearAutoRelisten();
    recordingSessionRef.current += 1;
    partialInFlightRef.current = false;
    setInterimTranscript('');
    setStreamingReply(null);
    setOpen(false);
    const wasRecording = isRecording || Boolean(recorderRef.current?.isRecording);
    recorderRef.current?.cancel();
    if (wasRecording) {
      return;
    }
    if (
      stateRef.current.listeningState === 'listening' ||
      stateRef.current.listeningState === 'wake-detected'
    ) {
      cancelBackendListen();
    }
  }, [cancelBackendListen, clearAutoRelisten, isRecording]);

  const closePanelRef = useRef(handleClosePanel);
  closePanelRef.current = handleClosePanel;

  // Oynatıcı durumunu bileşene bağla; son parça bitince gerekiyorsa 250ms sonra otomatik yeniden dinle.
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    return player.subscribe((snapshot) => {
      setPlayingMessageId(snapshot.playingMessageId);
      if (snapshot.playingMessageId !== null) {
        hadPlayingAudioRef.current = true;
        return;
      }
      if (hadPlayingAudioRef.current) {
        hadPlayingAudioRef.current = false;
        const completed = snapshot.completedTurn;
        const finishedFinal = completed === undefined ? true : completed?.isFinalChunk === true;
        if (!finishedFinal) return;
        if (
          (completed?.autoRelisten === true && !completed.stoppedManually) ||
          pendingAutoRelistenRef.current
        ) {
          scheduleAutoRelisten();
        }
      }
    });
  }, [scheduleAutoRelisten]);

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

            if (event.type === 'reply-delta') {
              if (typeof event.text === 'string' && event.text.trim()) {
                setStreamingReply({
                  turnId: event.turnId ?? 'live',
                  text: event.text,
                });
              }
              return;
            }

            if (event.type === 'audio') {
              const isAnnouncement = event.announcement === true;
              const resolvedMessageId =
                event.messageId ??
                (event.turnId
                  ? `turn-${event.turnId}`
                  : isAnnouncement
                    ? `announcement-${Date.now()}`
                    : undefined);
              if (resolvedMessageId && event.audioBase64) {
                const { audioBase64, audioMimeType } = event;
                const chunkIndex = event.chunkIndex ?? 0;
                const existingChunks = messageAudioChunksRef.current.get(resolvedMessageId) ?? [];
                const nextChunks = existingChunks.filter((c) => c.chunkIndex !== chunkIndex);
                nextChunks.push({ chunkIndex, audioBase64, audioMimeType });
                messageAudioChunksRef.current.set(resolvedMessageId, nextChunks);
                if (messageAudioChunksRef.current.size > MAX_TRACKED_AUDIO_KEYS) {
                  const oldestKey = messageAudioChunksRef.current.keys().next().value;
                  if (oldestKey !== undefined) {
                    messageAudioChunksRef.current.delete(oldestKey);
                  }
                }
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
                            audioBase64:
                              chunkIndex === 0 || !message.audioBase64
                                ? audioBase64
                                : message.audioBase64,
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
                    autoRelistenOnClarify:
                      event.state.autoRelistenOnClarify ?? stateRef.current.autoRelistenOnClarify,
                    streamingTtsEnabled:
                      event.state.streamingTtsEnabled ?? stateRef.current.streamingTtsEnabled,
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
                  playReplyAudio(
                    resolvedMessageId,
                    audioBase64,
                    audioMimeType,
                    isAnnouncement,
                    event.turnId,
                    {
                      chunkIndex: event.chunkIndex,
                      chunkCount: event.chunkCount,
                      isFinalChunk: event.isFinalChunk,
                      autoRelisten: event.autoRelisten === true,
                    }
                  );
                }
              } else if (event.state) {
                const nextAudioState = event.state;
                setState((prev) => mergeIncomingState(prev, nextAudioState));
              }
              return;
            }

            if (event.state) {
              const incomingState = event.state;
              setState((prev) => mergeIncomingState(prev, incomingState));
            }
            if (event.type === 'reply' || event.type === 'task-dispatched') {
              setStreamingReply(null);
            }
            if (event.type === 'wake') {
              setStreamingReply(null);
              clearAutoRelisten();
              playerRef.current?.stop();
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
              event.type === 'reply' &&
              event.autoRelisten === true &&
              !event.overlayActive &&
              !isSessionEndedReply(event) &&
              stateRef.current.autoRelistenOnClarify !== false
            ) {
              pendingAutoRelistenRef.current = true;
              userTypingRef.current = false;
              if (!stateRef.current.autoSpeakReplies && !event.message?.audioBase64) {
                scheduleAutoRelisten();
              }
            }
            if (
              (event.type === 'reply' || event.type === 'task-dispatched') &&
              event.message?.audioBase64 &&
              !event.overlayActive
            ) {
              playReplyAudio(
                event.message.id,
                event.message.audioBase64,
                event.message.audioMimeType,
                false,
                event.turnId ?? event.message.turnId,
                {
                  chunkIndex: 0,
                  chunkCount: 1,
                  isFinalChunk: true,
                  autoRelisten: event.autoRelisten === true,
                }
              );
            }
            if (event.type === 'reply' && isSessionEndedReply(event) && !event.overlayActive) {
              clearAutoRelisten();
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
  }, [clearAutoRelisten, playReplyAudio, scheduleAutoRelisten, startRecording]);

  // Escape desteği ve konuşurken (yazı alanı dışında) Space ile anında söz kesme.
  useEffect(() => {
    const overlayHandlesHotkey =
      typeof window !== 'undefined' && Boolean(window.electronAPI?.heySovraOverlay);
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !overlayHandlesHotkey &&
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === 's'
      ) {
        event.preventDefault();
        if (open) {
          handleClosePanel();
        } else {
          setOpen(true);
        }
      } else if (event.key === 'Escape' && open) {
        handleClosePanel();
      } else if (
        open &&
        (event.code === 'Space' || event.key === ' ') &&
        !event.repeat &&
        !isEditableElement(event.target) &&
        !isRecordingRef.current &&
        (playingMessageIdRef.current !== null || stateRef.current.listeningState === 'speaking')
      ) {
        event.preventDefault();
        triggerBargeIn();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClosePanel, open, triggerBargeIn]);

  const handleSendMessage = useCallback(
    async (text: string) => {
      const clean = text.trim();
      const attachedItems = attachmentsRef.current;
      if ((!clean && attachedItems.length === 0) || stateRef.current.busy) return;
      const resolvedText = clean || buildDefaultPromptForAttachments(attachedItems);
      clearAutoRelisten();
      userTypingRef.current = false;
      setLocalError(null);
      setStreamingReply(null);
      if (attachedItems.length > 0) {
        setAttachments([]);
      }
      const optimisticId = `local-user-${Date.now()}`;
      const optimisticMessage: HeySovraMessage = {
        id: optimisticId,
        role: 'user',
        text: resolvedText,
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
          text: resolvedText,
          source: 'desktop',
          includeAudio: stateRef.current.autoSpeakReplies,
          ...(attachedItems.length > 0 ? { attachments: attachedItems } : {}),
        });
        setStreamingReply(null);
        setState((prev) => mergeIncomingState(prev, result.state));
        if (result.message?.audioBase64) {
          playReplyAudio(
            result.message.id,
            result.message.audioBase64,
            result.message.audioMimeType,
            false,
            result.message.turnId
          );
        }
        if (isSessionEndedReply(result)) {
          closePanelRef.current();
        }
      } catch (error) {
        setStreamingReply(null);
        setState((prev) => ({
          ...prev,
          busy: false,
          listeningState: 'idle',
          messages: prev.messages.filter((m) => m.id !== optimisticId),
        }));
        if (attachedItems.length > 0) {
          setAttachments((prev) => (prev.length === 0 ? attachedItems : prev));
        }
        setLocalError(error instanceof Error ? error.message : 'Mesaj gönderilemedi.');
      }
    },
    [clearAutoRelisten, playReplyAudio]
  );

  const handleCaptureScreen = useCallback(async () => {
    if (capturingKind !== null || stateRef.current.busy) return;
    setLocalError(null);
    setCapturingKind('screenshot');
    try {
      const client = await getHeySovraClient();
      const extras = client as unknown as OptionalClientExtras;
      const result = await extras.captureScreenContext?.();
      if (!mountedRef.current) return;
      if (result?.ok && result.attachment) {
        setAttachments((prev) => upsertContextAttachment(prev, result.attachment!));
      } else {
        setLocalError(result?.error || 'Ekran görüntüsü alınamadı.');
      }
    } catch (error) {
      if (mountedRef.current) {
        setLocalError(error instanceof Error ? error.message : 'Ekran görüntüsü alınamadı.');
      }
    } finally {
      if (mountedRef.current) {
        setCapturingKind(null);
      }
    }
  }, [capturingKind]);

  const handleReadClipboard = useCallback(async () => {
    if (capturingKind !== null || stateRef.current.busy) return;
    setLocalError(null);
    setCapturingKind('clipboard');
    try {
      const client = await getHeySovraClient();
      const extras = client as unknown as OptionalClientExtras;
      const result = await extras.readClipboardContext?.();
      if (!mountedRef.current) return;
      if (result?.ok && result.attachment) {
        setAttachments((prev) => upsertContextAttachment(prev, result.attachment!));
      } else {
        setLocalError(result?.error || 'Pano içeriği okunamadı.');
      }
    } catch (error) {
      if (mountedRef.current) {
        setLocalError(error instanceof Error ? error.message : 'Pano içeriği okunamadı.');
      }
    } finally {
      if (mountedRef.current) {
        setCapturingKind(null);
      }
    }
  }, [capturingKind]);

  const handleRemoveAttachment = useCallback((index: number) => {
    setAttachments((prev) => prev.filter((_, idx) => idx !== index));
  }, []);

  const handleResolveConfirmation = useCallback(async (id: string, approved: boolean) => {
    if (stateRef.current.busy) return;
    setLocalError(null);
    setResolvingConfirmationId(id);
    try {
      const client = await getHeySovraClient();
      const extras = client as unknown as OptionalClientExtras;
      const updated = await extras.resolveConfirmation?.({
        id,
        approved,
        channel: DESKTOP_CHANNEL,
      });
      if (mountedRef.current && updated) {
        setState((prev) => mergeIncomingState(prev, updated));
      }
    } catch (error) {
      if (mountedRef.current) {
        setLocalError(error instanceof Error ? error.message : 'Onay işlemi tamamlanamadı.');
      }
    } finally {
      if (mountedRef.current) {
        setResolvingConfirmationId(null);
      }
    }
  }, []);

  const handleResolvePermission = useCallback(
    async (permission: HeySovraPendingPermission, approved: boolean) => {
      setLocalError(null);
      setResolvingPermissionIds((prev) => ({ ...prev, [permission.requestId]: true }));
      try {
        const client = await getHeySovraClient();
        const extras = client as unknown as OptionalClientExtras;
        const updated = await extras.resolveAgentPermission?.({
          requestId: permission.requestId,
          conversationId: permission.conversationId,
          approved,
          channel: DESKTOP_CHANNEL,
        });
        if (mountedRef.current && updated) {
          setState((prev) => mergeIncomingState(prev, updated));
        }
      } catch (error) {
        if (mountedRef.current) {
          setLocalError(error instanceof Error ? error.message : 'İzin yanıtı gönderilemedi.');
        }
      } finally {
        if (mountedRef.current) {
          setResolvingPermissionIds((prev) => {
            const next = { ...prev };
            delete next[permission.requestId];
            return next;
          });
        }
      }
    },
    []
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
          ...(patch.mediaDuckOnWake !== undefined
            ? { mediaDuckOnWake: patch.mediaDuckOnWake }
            : {}),
          ...(patch.autoRelistenOnClarify !== undefined
            ? { autoRelistenOnClarify: patch.autoRelistenOnClarify }
            : {}),
          ...(patch.streamingTtsEnabled !== undefined
            ? { streamingTtsEnabled: patch.streamingTtsEnabled }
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
    setStreamingReply(null);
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
    setStreamingReply(null);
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
      const storedChunks = messageAudioChunksRef.current.get(message.id);
      if (storedChunks && storedChunks.length > 1) {
        playerRef.current?.stop();
        const sorted = [...storedChunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
        for (let i = 0; i < sorted.length; i += 1) {
          const item = sorted[i]!;
          playReplyAudio(message.id, item.audioBase64, item.audioMimeType, true, `replay:${message.id}`, {
            chunkIndex: i,
            chunkCount: sorted.length,
            isFinalChunk: i === sorted.length - 1,
          });
        }
        return;
      }
      if (!message.audioBase64) return;
      playReplyAudio(message.id, message.audioBase64, message.audioMimeType, true);
    },
    [playReplyAudio]
  );

  const handlePanelDraftChange = useCallback(
    (nextDraft: string) => {
      if (nextDraft.trim().length > 0) {
        userTypingRef.current = true;
        clearAutoRelisten();
      } else {
        userTypingRef.current = false;
      }
    },
    [clearAutoRelisten]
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
    void getHeySovraClient()
      .then((client) => {
        const extras = client as unknown as OptionalClientExtras;
        if (typeof extras.clearError === 'function') {
          return extras.clearError({ channel: DESKTOP_CHANNEL });
        }
        return undefined;
      })
      .catch(() => {});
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
          interimTranscript={interimTranscript}
          streamingReplyText={streamingReply?.text ?? ''}
          playingMessageId={playingMessageId}
          localError={localError}
          dockPosition={dockPosition}
          viewport={viewport}
          onClose={handleClosePanel}
          onSendMessage={(text) => {
            void handleSendMessage(text);
          }}
          onDraftChange={handlePanelDraftChange}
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
          attachments={attachments}
          capturingKind={capturingKind}
          resolvingConfirmationId={resolvingConfirmationId}
          resolvingPermissionIds={resolvingPermissionIds}
          onCaptureScreen={() => {
            void handleCaptureScreen();
          }}
          onReadClipboard={() => {
            void handleReadClipboard();
          }}
          onRemoveAttachment={handleRemoveAttachment}
          onResolveConfirmation={(id, approved) => {
            void handleResolveConfirmation(id, approved);
          }}
          onResolvePermission={(permission, approved) => {
            void handleResolvePermission(permission, approved);
          }}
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
