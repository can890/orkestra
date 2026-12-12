import {
  ArrowRight,
  ArrowUp,
  Clipboard,
  Keyboard,
  Mic,
  Monitor,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getVoiceClient } from '@core/features/voice/api/browser/client';
import { createDragFrame } from '@core/primitives/workbench-shell/browser/drag-frame';
import {
  buildDefaultPromptForAttachments,
  formatAttachmentChip,
  upsertContextAttachment,
} from './hey-sovra-attachments';
import { HeySovraMiniGlyph } from './hey-sovra-orb';
import {
  DEFAULT_MAX_CLIP_MS,
  HeySovraAudioPlayer,
  HeySovraVoiceRecorder,
  TARGET_SAMPLE_RATE,
  type CapturedVoiceClip,
  type StreamingDictationClient,
} from './hey-sovra-voice';
import { getHeySovraClient } from './heySovra-client';
import { checkSpeakerPcm, isForeignVoiceClip } from './speaker-lock-check';
import {
  DEFAULT_HEY_SOVRA_STATE,
  type HeySovraAttachment,
  type HeySovraContextCaptureOutput,
  type HeySovraDispatchedTask,
  type HeySovraListeningState,
  type HeySovraMessage,
  type HeySovraPendingPermission,
  type HeySovraResolveAgentPermissionInput,
  type HeySovraResolveConfirmationInput,
  type HeySovraState,
  type HeySovraTranscribePartialInput,
  type HeySovraTranscribePartialOutput,
} from './types';
import './hey-sovra-overlay.css';

export type HeySovraOverlayHostBridge = {
  hide: () => void;
  focus: () => void;
  setIgnoreMouseEvents?: (ignore: boolean) => void;
  moveBy?: (delta: { dx: number; dy: number }) => void;
  openMainWindow: () => void;
  openTask: (task: { projectId: string; taskId: string; conversationId: string }) => void;
  onVisibilityChange?: (callback: (visible: boolean) => void) => () => void;
};

export type HeySovraOverlayAppProps = {
  defaultVisible?: boolean;
  hostBridge?: HeySovraOverlayHostBridge;
  audioPlayer?: HeySovraAudioPlayer;
  voiceRecorder?: HeySovraVoiceRecorder;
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
const MAX_VISIBLE_MESSAGES = 12;
const MAX_TRACKED_AUDIO_KEYS = 64;
const FAREWELL_AUDIO_WAIT_MS = 4_500;
const FAREWELL_SILENT_CLOSE_MS = 1_100;
const FAREWELL_POST_AUDIO_CLOSE_MS = 450;
const AUTO_RELISTEN_ECHO_GUARD_MS = 250;
const VOICE_PULSE_BAR_SCALES = [0.58, 1, 0.82, 0.5] as const;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLInputElement ||
    target.isContentEditable
  );
}

const WINDOW_DRAG_THRESHOLD_PX = 4;

function isInteractiveDragBlocker(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('button, textarea, input, select, a, [role="button"]'));
}

function resolveDragPointerCoords(event: {
  screenX: number;
  screenY: number;
  clientX: number;
  clientY: number;
}): { x: number; y: number } {
  const hasScreenCoords =
    Number.isFinite(event.screenX) &&
    Number.isFinite(event.screenY) &&
    (event.screenX !== 0 || event.screenY !== 0 || (event.clientX === 0 && event.clientY === 0));
  return hasScreenCoords
    ? { x: event.screenX, y: event.screenY }
    : { x: event.clientX, y: event.clientY };
}

function resolveDefaultHostBridge(): HeySovraOverlayHostBridge {
  const api = (
    typeof window !== 'undefined' ? window.electronAPI?.heySovraOverlay : undefined
  ) as
    | (NonNullable<Window['electronAPI']['heySovraOverlay']> & {
        moveBy?: (delta: { dx: number; dy: number }) => void;
      })
    | undefined;
  return {
    hide: () => api?.hide(),
    focus: () => api?.focus(),
    setIgnoreMouseEvents: (ignore) => api?.setIgnoreMouseEvents?.(ignore),
    moveBy: (delta) => api?.moveBy?.(delta),
    openMainWindow: () => api?.openMainWindow(),
    openTask: (task) => api?.openTask(task),
    onVisibilityChange: api?.onVisibilityChange,
  };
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

function mergeIncomingState(prev: HeySovraState, next: HeySovraState): HeySovraState {
  const normalizedNext: HeySovraState = {
    ...next,
    hostName: next.hostName !== undefined ? next.hostName : prev.hostName,
    mediaDuckOnWake:
      next.mediaDuckOnWake !== undefined ? next.mediaDuckOnWake : prev.mediaDuckOnWake,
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

export function HeySovraOverlayApp({
  defaultVisible = false,
  hostBridge,
  audioPlayer: injectedPlayer,
  voiceRecorder: injectedRecorder,
  streamingDictationClient: injectedStreamingClient,
}: HeySovraOverlayAppProps) {
  const bridge = hostBridge ?? resolveDefaultHostBridge();
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  const [visible, setVisible] = useState(defaultVisible);
  const [state, setState] = useState<HeySovraState>(DEFAULT_HEY_SOVRA_STATE);
  const [draft, setDraft] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [streamingReply, setStreamingReply] = useState<{ turnId: string; text: string } | null>(
    null
  );
  const [playingMessageId, setPlayingMessageId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [dismissedBackendError, setDismissedBackendError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<HeySovraAttachment[]>([]);
  const [capturingKind, setCapturingKind] = useState<'screenshot' | 'clipboard' | null>(null);
  const [resolvingConfirmationId, setResolvingConfirmationId] = useState<string | null>(null);
  const [resolvingPermissionIds, setResolvingPermissionIds] = useState<Record<string, boolean>>({});
  const [composerOpen, setComposerOpen] = useState(false);
  const [isWindowDragging, setIsWindowDragging] = useState(false);

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const isWindowDraggingRef = useRef(false);
  const cleanupWindowDragRef = useRef<(() => void) | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const isRecordingRef = useRef(isRecording);
  isRecordingRef.current = isRecording;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const userTypingRef = useRef(false);
  const playingMessageIdRef = useRef(playingMessageId);
  playingMessageIdRef.current = playingMessageId;
  const hadPlayingAudioRef = useRef(false);
  const mountedRef = useRef(true);
  const playedAudioKeysRef = useRef<Set<string>>(new Set());
  const messageAudioChunksRef = useRef<
    Map<string, Array<{ chunkIndex: number; audioBase64: string; audioMimeType?: string }>>
  >(new Map());
  const pendingAutoCloseRef = useRef(false);
  const autoCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingAutoRelistenRef = useRef(false);
  const autoRelistenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const foreignVoiceSkipsRef = useRef(0);
  const recordingSessionRef = useRef(0);
  const partialInFlightRef = useRef(false);
  const lastIgnoreMouseRef = useRef<boolean | null>(null);

  const playerRef = useRef<HeySovraAudioPlayer | null>(null);
  if (!playerRef.current) {
    playerRef.current = injectedPlayer ?? new HeySovraAudioPlayer();
  }

  const recorderRef = useRef<HeySovraVoiceRecorder | null>(null);
  if (!recorderRef.current) {
    recorderRef.current = injectedRecorder ?? new HeySovraVoiceRecorder();
  }

  const cardRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const syncIgnoreMouse = useCallback((ignore: boolean) => {
    if (lastIgnoreMouseRef.current === ignore) return;
    lastIgnoreMouseRef.current = ignore;
    bridgeRef.current.setIgnoreMouseEvents?.(ignore);
  }, []);

  const clearAutoCloseTimer = useCallback(() => {
    if (autoCloseTimerRef.current) {
      clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }
  }, []);

  const clearAutoRelisten = useCallback(() => {
    pendingAutoRelistenRef.current = false;
    if (autoRelistenTimerRef.current) {
      clearTimeout(autoRelistenTimerRef.current);
      autoRelistenTimerRef.current = null;
    }
  }, []);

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
      .catch(() => {});
  }, []);

  const hideOverlayNow = useCallback(() => {
    clearAutoCloseTimer();
    clearAutoRelisten();
    pendingAutoCloseRef.current = false;
    recordingSessionRef.current += 1;
    partialInFlightRef.current = false;
    setInterimTranscript('');
    setStreamingReply(null);
    setComposerOpen(false);
    setVisible(false);
    syncIgnoreMouse(true);
    playerRef.current?.stop();

    const wasListening =
      stateRef.current.listeningState === 'listening' ||
      stateRef.current.listeningState === 'wake-detected' ||
      isRecordingRef.current;
    const wasRecording = Boolean(recorderRef.current?.isRecording);

    setIsRecording(false);
    setAudioLevel(0);
    // Başlatma aşamasındaki getUserMedia dahil her aktif mikrofon oturumunu kapat.
    recorderRef.current?.cancel();
    if (!wasRecording && wasListening) {
      cancelBackendListen();
    }
    bridgeRef.current.hide();
  }, [cancelBackendListen, clearAutoCloseTimer, clearAutoRelisten, syncIgnoreMouse]);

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

  const scheduleFarewellClose = useCallback(
    (hasInlineAudio: boolean) => {
      const waitMs =
        hasInlineAudio || stateRef.current.autoSpeakReplies
          ? FAREWELL_AUDIO_WAIT_MS
          : FAREWELL_SILENT_CLOSE_MS;
      scheduleAutoCloseAfterSessionEnd(waitMs);
    },
    [scheduleAutoCloseAfterSessionEnd]
  );

  const playReplyAudio = useCallback(
    (
      messageId: string,
      audioBase64?: string,
      audioMimeType?: string,
      options?: {
        force?: boolean;
        turnId?: string;
        allowHidden?: boolean;
        chunkIndex?: number;
        chunkCount?: number;
        isFinalChunk?: boolean;
        autoRelisten?: boolean;
      }
    ) => {
      const force = options?.force === true;
      const allowHidden = options?.allowHidden === true;
      if (!audioBase64) return;
      if (!visibleRef.current && !force && !allowHidden) return;
      if (!force && !stateRef.current.autoSpeakReplies) return;

      const dedupeKeys = buildAudioDedupeKeys(
        messageId,
        options?.turnId,
        options?.chunkIndex,
        options?.chunkCount
      );
      if (!force && dedupeKeys.some((key) => playedAudioKeysRef.current.has(key))) {
        return;
      }
      recordAudioDedupeKeys(playedAudioKeysRef.current, dedupeKeys);

      if (options?.autoRelisten) {
        pendingAutoRelistenRef.current = true;
      }

      const player = playerRef.current;
      const playPromise =
        player && typeof player.enqueueChunk === 'function'
          ? player.enqueueChunk({
              messageId,
              turnId: options?.turnId,
              audioBase64,
              mimeType: audioMimeType,
              chunkIndex: options?.chunkIndex,
              chunkCount: options?.chunkCount,
              isFinalChunk: options?.isFinalChunk,
              autoRelisten: options?.autoRelisten,
            })
          : player?.play(messageId, audioBase64, audioMimeType);
      if (playPromise && typeof playPromise.then === 'function') {
        void playPromise
          .then((played) => {
            if (played === false && pendingAutoCloseRef.current && !playingMessageIdRef.current) {
              scheduleAutoCloseAfterSessionEnd(FAREWELL_POST_AUDIO_CLOSE_MS);
            }
          })
          .catch(() => {
            if (pendingAutoCloseRef.current && !playingMessageIdRef.current) {
              scheduleAutoCloseAfterSessionEnd(FAREWELL_POST_AUDIO_CLOSE_MS);
            }
          });
      }
    },
    [scheduleAutoCloseAfterSessionEnd]
  );

  const replayMessageAudio = useCallback(
    (message: HeySovraMessage) => {
      const storedChunks = messageAudioChunksRef.current.get(message.id);
      if (storedChunks && storedChunks.length > 1) {
        playerRef.current?.stop();
        const sorted = [...storedChunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
        for (let i = 0; i < sorted.length; i += 1) {
          const item = sorted[i]!;
          playReplyAudio(message.id, item.audioBase64, item.audioMimeType, {
            force: true,
            turnId: `replay:${message.id}`,
            chunkIndex: i,
            chunkCount: sorted.length,
            isFinalChunk: i === sorted.length - 1,
          });
        }
        return;
      }
      playReplyAudio(message.id, message.audioBase64, message.audioMimeType, {
        force: true,
        turnId: message.turnId,
      });
    },
    [playReplyAudio]
  );

  const handleDismissError = useCallback(() => {
    setLocalError(null);
    const currentBackendError = stateRef.current.lastError;
    if (currentBackendError) {
      setDismissedBackendError(currentBackendError);
      setState((prev) => (prev.lastError ? { ...prev, lastError: null } : prev));
    }
    void getHeySovraClient()
      .then((client) => {
        const extras = client as unknown as OptionalClientExtras;
        if (typeof extras.clearError === 'function') {
          return extras.clearError({ channel: DESKTOP_CHANNEL });
        }
        return undefined;
      })
      .then((updated) => {
        if (mountedRef.current && updated) {
          setState((prev) => mergeIncomingState(prev, updated));
        }
      })
      .catch(() => {});
  }, []);

  const handleVoiceClipComplete = useCallback(
    async (
      clip: CapturedVoiceClip,
      meta?: { fromAutoRelisten?: boolean; fromVoiceWake?: boolean }
    ) => {
      recordingSessionRef.current += 1;
      partialInFlightRef.current = false;
      setInterimTranscript('');
      setStreamingReply(null);
      setIsRecording(false);
      setAudioLevel(0);
      setLocalError(null);
      setDismissedBackendError(null);
      clearAutoCloseTimer();
      clearAutoRelisten();
      pendingAutoCloseRef.current = false;
      userTypingRef.current = false;

      // Konuşmacı kilidi açık ve ses parmak izi kayıtlıysa, manuel başlatma dahil
      // TV/başka birinin sesini ekrana yazmadan sessizce yok say; otomatik yeniden dinlemede
      // kullanıcıyı dinlemeye devam et (en fazla 3 kez).
      const enforceSpeakerLock =
        stateRef.current.speakerLockEnabled === true && stateRef.current.speakerEnrolled === true;
      if (enforceSpeakerLock && (await isForeignVoiceClip(clip, stateRef.current))) {
        if (meta?.fromAutoRelisten) {
          foreignVoiceSkipsRef.current += 1;
          if (mountedRef.current && foreignVoiceSkipsRef.current <= 3 && !userTypingRef.current) {
            scheduleAutoRelistenRef.current();
            return;
          }
        }
        foreignVoiceSkipsRef.current = 0;
        if (mountedRef.current) {
          setState((prev) => ({ ...prev, busy: false, listeningState: 'idle' }));
        }
        cancelBackendListen();
        return;
      }
      foreignVoiceSkipsRef.current = 0;

      const attachedItems = attachmentsRef.current;
      const liveText = clip.liveTranscript?.trim() ?? '';

      if (liveText) {
        const optimisticId = `overlay-voice-${Date.now()}`;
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
              {
                turnId: result.message.turnId,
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
            scheduleFarewellClose(Boolean(result.message?.audioBase64));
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
          setLocalError('Ses duyulmadı, yazabilir veya tekrar basabilirsin.');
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
          playReplyAudio(replyId, audioBase64, audioMimeType, {
            turnId: result.reply?.turnId,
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
          scheduleFarewellClose(Boolean(audioBase64));
        }
      } catch (error) {
        setStreamingReply(null);
        setState((prev) => ({ ...prev, busy: false, listeningState: 'idle' }));
        setLocalError(
          error instanceof Error ? error.message : 'Sesli komut işlenirken bir sorun oluştu.'
        );
      }
    },
    [
      cancelBackendListen,
      clearAutoCloseTimer,
      clearAutoRelisten,
      playReplyAudio,
      scheduleFarewellClose,
    ]
  );

  const startRecording = useCallback(
    async (options?: { fromAutoRelisten?: boolean; fromVoiceWake?: boolean }) => {
      // Düğmeye doğrudan bağlandığında ilk argüman tıklama olayıdır; yalnız açık bayrağa güven.
      const fromAutoRelisten =
        typeof options === 'object' && options !== null && options.fromAutoRelisten === true;
      const fromVoiceWake =
        typeof options === 'object' && options !== null && options.fromVoiceWake === true;
      const enforceSpeakerLock =
        stateRef.current.speakerLockEnabled === true &&
        stateRef.current.speakerEnrolled === true;
      if (!fromAutoRelisten) {
        foreignVoiceSkipsRef.current = 0;
      }
      setLocalError(null);
      setDismissedBackendError(null);
      clearAutoCloseTimer();
      clearAutoRelisten();
      pendingAutoCloseRef.current = false;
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
        ...(enforceSpeakerLock
          ? {
              verifySpeakerChunk: (pcm16Base64: string, sampleRate: number) =>
                checkSpeakerPcm(pcm16Base64, sampleRate, stateRef.current),
              onSpeakerStateChange: (speakerState: 'pending' | 'owner' | 'foreign') => {
                if (
                  speakerState === 'foreign' &&
                  mountedRef.current &&
                  recordingSessionRef.current === sessionId
                ) {
                  setInterimTranscript('');
                }
              },
            }
          : {}),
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
          void handleVoiceClipComplete(clip, { fromAutoRelisten, fromVoiceWake });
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
    },
    [
      cancelBackendListen,
      clearAutoCloseTimer,
      clearAutoRelisten,
      handleVoiceClipComplete,
      injectedStreamingClient,
    ]
  );

  const scheduleAutoRelisten = useCallback(() => {
    if (autoRelistenTimerRef.current) {
      clearTimeout(autoRelistenTimerRef.current);
      autoRelistenTimerRef.current = null;
    }
    if (
      !mountedRef.current ||
      !visibleRef.current ||
      pendingAutoCloseRef.current ||
      userTypingRef.current ||
      draftRef.current.trim().length > 0 ||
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
        !visibleRef.current ||
        pendingAutoCloseRef.current ||
        userTypingRef.current ||
        draftRef.current.trim().length > 0 ||
        stateRef.current.autoRelistenOnClarify === false ||
        stateRef.current.busy ||
        isRecordingRef.current ||
        playingMessageIdRef.current !== null
      ) {
        pendingAutoRelistenRef.current = false;
        return;
      }
      pendingAutoRelistenRef.current = false;
      void startRecording({ fromAutoRelisten: true });
    }, AUTO_RELISTEN_ECHO_GUARD_MS);
  }, [startRecording]);

  const scheduleAutoRelistenRef = useRef(scheduleAutoRelisten);
  scheduleAutoRelistenRef.current = scheduleAutoRelisten;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupWindowDragRef.current?.();
      cleanupWindowDragRef.current = null;
      clearAutoCloseTimer();
      clearAutoRelisten();
    };
  }, [clearAutoCloseTimer, clearAutoRelisten]);

  // Görünürlük kapandığında şeffaf alan tıklama geçirgenliğini hemen aç; açıkken kart dışını geçirgen tut.
  useEffect(() => {
    if (!visible) {
      cleanupWindowDragRef.current?.();
      cleanupWindowDragRef.current = null;
      isWindowDraggingRef.current = false;
      setIsWindowDragging(false);
      syncIgnoreMouse(true);
      return;
    }
    syncIgnoreMouse(true);

    const handlePointerActivity = (event: MouseEvent | PointerEvent) => {
      if (isWindowDraggingRef.current) {
        syncIgnoreMouse(false);
        return;
      }
      const card = cardRef.current;
      if (!card) return;
      const rect = card.getBoundingClientRect();
      const pad = 4;
      const insideCard =
        event.clientX >= rect.left - pad &&
        event.clientX <= rect.right + pad &&
        event.clientY >= rect.top - pad &&
        event.clientY <= rect.bottom + pad;
      syncIgnoreMouse(!insideCard);
    };

    window.addEventListener('mousemove', handlePointerActivity, { passive: true });
    window.addEventListener('pointermove', handlePointerActivity, { passive: true });
    return () => {
      window.removeEventListener('mousemove', handlePointerActivity);
      window.removeEventListener('pointermove', handlePointerActivity);
    };
  }, [syncIgnoreMouse, visible]);

  // Ses çalma başlayınca veda bekleme zamanlayıcısını durdur, son parça bitince veda kapanışı veya otomatik yeniden dinlemeyi tetikle.
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    return player.subscribe((snapshot) => {
      setPlayingMessageId(snapshot.playingMessageId);
      if (snapshot.playingMessageId !== null) {
        hadPlayingAudioRef.current = true;
        if (pendingAutoCloseRef.current) {
          clearAutoCloseTimer();
        }
        return;
      }
      if (hadPlayingAudioRef.current) {
        hadPlayingAudioRef.current = false;
        const completed = snapshot.completedTurn;
        const finishedFinal = completed === undefined ? true : completed?.isFinalChunk === true;
        if (!finishedFinal) return;
        if (pendingAutoCloseRef.current) {
          scheduleAutoCloseAfterSessionEnd(FAREWELL_POST_AUDIO_CLOSE_MS);
          return;
        }
        if (
          (completed?.autoRelisten === true && !completed.stoppedManually) ||
          pendingAutoRelistenRef.current
        ) {
          scheduleAutoRelisten();
        }
      }
    });
  }, [clearAutoCloseTimer, scheduleAutoCloseAfterSessionEnd, scheduleAutoRelisten]);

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
        clearAutoRelisten();
        pendingAutoCloseRef.current = false;
        recordingSessionRef.current += 1;
        partialInFlightRef.current = false;
        setInterimTranscript('');
        setComposerOpen(false);
        syncIgnoreMouse(true);
        playerRef.current?.stop();
        const wasListening =
          stateRef.current.listeningState === 'listening' ||
          stateRef.current.listeningState === 'wake-detected' ||
          isRecordingRef.current;
        const wasRecording = Boolean(recorderRef.current?.isRecording);
        setIsRecording(false);
        setAudioLevel(0);
        recorderRef.current?.cancel();
        if (!wasRecording && wasListening) {
          cancelBackendListen();
        }
      }
    });
  }, [cancelBackendListen, clearAutoCloseTimer, clearAutoRelisten, syncIgnoreMouse]);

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
                if (visibleRef.current || event.overlayActive === true) {
                  playReplyAudio(resolvedMessageId, audioBase64, audioMimeType, {
                    force: isAnnouncement,
                    turnId: event.turnId,
                    allowHidden: event.overlayActive === true,
                    chunkIndex: event.chunkIndex,
                    chunkCount: event.chunkCount,
                    isFinalChunk: event.isFinalChunk,
                    autoRelisten: event.autoRelisten === true,
                  });
                }
              } else if (event.state) {
                const nextAudioState = event.state;
                setState((prev) => mergeIncomingState(prev, nextAudioState));
              }
              return;
            }

            if (event.state) {
              const incomingState = event.state;
              stateRef.current = mergeIncomingState(stateRef.current, incomingState);
              setState((prev) => mergeIncomingState(prev, incomingState));
            }

            if (event.type === 'reply' || event.type === 'task-dispatched') {
              setStreamingReply(null);
            }

            if (event.type === 'wake') {
              setStreamingReply(null);
              clearAutoCloseTimer();
              clearAutoRelisten();
              pendingAutoCloseRef.current = false;
              playerRef.current?.stop();
              setComposerOpen(false);
              setVisible(true);
              setLocalError(null);
              setDismissedBackendError(null);
              if (event.autoListen === true && !event.daemonCapturing) {
                void startRecording({
                  fromVoiceWake: event.wakeSource === 'daemon' || event.wakeSource === 'wake-mac',
                });
              }
              return;
            }

            if (event.type === 'reply' && event.autoRelisten === true) {
              if (
                (visibleRef.current || event.overlayActive === true) &&
                !isSessionEndedReply(event) &&
                stateRef.current.autoRelistenOnClarify !== false
              ) {
                pendingAutoRelistenRef.current = true;
                userTypingRef.current = false;
                if (!stateRef.current.autoSpeakReplies && !event.message?.audioBase64) {
                  scheduleAutoRelisten();
                }
              }
            }

            if (
              (event.type === 'reply' || event.type === 'task-dispatched') &&
              event.message?.audioBase64 &&
              (visibleRef.current || event.overlayActive === true)
            ) {
              playReplyAudio(
                event.message.id,
                event.message.audioBase64,
                event.message.audioMimeType,
                {
                  turnId: event.turnId ?? event.message.turnId,
                  allowHidden: event.overlayActive === true,
                  chunkIndex: 0,
                  chunkCount: 1,
                  isFinalChunk: true,
                  autoRelisten: event.autoRelisten === true,
                }
              );
            }

            if (
              event.type === 'reply' &&
              isSessionEndedReply(event) &&
              (visibleRef.current || event.overlayActive === true)
            ) {
              clearAutoRelisten();
              scheduleFarewellClose(Boolean(event.message?.audioBase64));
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
  }, [
    clearAutoCloseTimer,
    clearAutoRelisten,
    playReplyAudio,
    scheduleAutoRelisten,
    scheduleFarewellClose,
    startRecording,
  ]);

  const triggerBargeIn = useCallback(() => {
    clearAutoCloseTimer();
    clearAutoRelisten();
    pendingAutoCloseRef.current = false;
    playerRef.current?.stop();
    cancelBackendListen();
    void startRecording();
  }, [cancelBackendListen, clearAutoCloseTimer, clearAutoRelisten, startRecording]);

  // Escape ile kapat; konuşma sürerken (yazı alanı dışında) Space ile anında söz kesip kayda geç.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!visibleRef.current) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        hideOverlayNow();
        return;
      }
      if (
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
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [hideOverlayNow, triggerBargeIn]);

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

  const handleSendMessage = useCallback(
    async (text: string) => {
      const clean = text.trim();
      const attachedItems = attachmentsRef.current;
      if ((!clean && attachedItems.length === 0) || stateRef.current.busy) return;
      const resolvedText = clean || buildDefaultPromptForAttachments(attachedItems);
      clearAutoCloseTimer();
      clearAutoRelisten();
      pendingAutoCloseRef.current = false;
      userTypingRef.current = false;
      setLocalError(null);
      setDismissedBackendError(null);
      setStreamingReply(null);
      setDraft('');
      if (attachedItems.length > 0) {
        setAttachments([]);
      }

      const optimisticId = `overlay-user-${Date.now()}`;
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
            { turnId: result.message.turnId }
          );
        }
        if (isSessionEndedReply(result)) {
          scheduleFarewellClose(Boolean(result.message?.audioBase64));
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
    [clearAutoCloseTimer, clearAutoRelisten, playReplyAudio, scheduleFarewellClose]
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

  // Mesaj veya durum değiştiğinde liste tabanına kaydır.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [state.messages.length, state.busy, state.listeningState, isRecording, streamingReply?.text]);

  // Textarea yüksekliğini içeriğe göre ayarla.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 82)}px`;
  }, [draft]);

  const handleOpenTask = useCallback(
    (task: HeySovraDispatchedTask) => {
      clearAutoCloseTimer();
      pendingAutoCloseRef.current = false;
      setVisible(false);
      syncIgnoreMouse(true);
      bridgeRef.current.openTask({
        projectId: task.projectId,
        taskId: task.taskId,
        conversationId: task.conversationId,
      });
    },
    [clearAutoCloseTimer, syncIgnoreMouse]
  );

  const handleExpandComposer = useCallback(() => {
    setComposerOpen(true);
    syncIgnoreMouse(false);
    bridgeRef.current.focus();
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, [syncIgnoreMouse]);

  const handleSurfacePointerDown = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (!visibleRef.current) return;
      syncIgnoreMouse(false);
      bridgeRef.current.focus();

      if (event.button !== 0 || isInteractiveDragBlocker(event.target)) {
        return;
      }

      cleanupWindowDragRef.current?.();
      cleanupWindowDragRef.current = null;

      const pointerId = event.pointerId;
      const startPt = resolveDragPointerCoords(event);
      let lastX = startPt.x;
      let lastY = startPt.y;
      let latest = startPt;
      let moved = false;
      const frame = createDragFrame();

      // Pencere göreli hareket eder. Birleştirilen olayların toplam mesafesini koru.
      const moveWindow = () => {
        const dx = Math.round(latest.x - lastX);
        const dy = Math.round(latest.y - lastY);
        if (dx === 0 && dy === 0) return;
        lastX += dx;
        lastY += dy;
        bridgeRef.current.moveBy?.({ dx, dy });
      };

      const onWindowPointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        const pt = resolveDragPointerCoords(moveEvent);
        if (!moved) {
          if (Math.hypot(pt.x - startPt.x, pt.y - startPt.y) < WINDOW_DRAG_THRESHOLD_PX) {
            return;
          }
          moved = true;
          isWindowDraggingRef.current = true;
          setIsWindowDragging(true);
          syncIgnoreMouse(false);
        }
        latest = pt;
        frame.schedule(moveWindow);
      };

      const finishWindowDrag = (endEvent: PointerEvent) => {
        if (endEvent.pointerId !== pointerId) return;
        if (moved) {
          if (endEvent.type === 'pointerup') latest = resolveDragPointerCoords(endEvent);
          moveWindow();
        }
        cleanupWindowDragRef.current?.();
        cleanupWindowDragRef.current = null;
        if (isWindowDraggingRef.current) {
          isWindowDraggingRef.current = false;
          setIsWindowDragging(false);
        }
      };

      window.addEventListener('pointermove', onWindowPointerMove, { capture: true, passive: true });
      window.addEventListener('pointerup', finishWindowDrag, { capture: true });
      window.addEventListener('pointercancel', finishWindowDrag, { capture: true });
      cleanupWindowDragRef.current = () => {
        frame.cancel();
        window.removeEventListener('pointermove', onWindowPointerMove, { capture: true });
        window.removeEventListener('pointerup', finishWindowDrag, { capture: true });
        window.removeEventListener('pointercancel', finishWindowDrag, { capture: true });
      };
    },
    [syncIgnoreMouse]
  );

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
  const activeBackendError =
    state.lastError && state.lastError !== dismissedBackendError ? state.lastError : null;
  const visibleError = localError || activeBackendError;
  const canSend = (draft.trim().length > 0 || attachments.length > 0) && !state.busy;
  const hostLabel = state.hostName?.trim() || 'Mac';
  const pendingConfirmation = state.pendingConfirmation ?? null;
  const pendingPermissions = state.pendingPermissions ?? [];
  const hasScreenAttachment = attachments.some((item) => item.kind === 'screenshot');
  const hasClipboardAttachment = attachments.some((item) => item.kind === 'clipboard');
  const confirmationDisabled =
    state.busy ||
    (pendingConfirmation !== null && resolvingConfirmationId === pendingConfirmation.id);
  const isExpandedCard =
    composerOpen ||
    visibleMessages.length > 0 ||
    Boolean(streamingReply?.text) ||
    Boolean(pendingConfirmation) ||
    pendingPermissions.length > 0 ||
    Boolean(visibleError) ||
    attachments.length > 0 ||
    draft.trim().length > 0;
  const clampedAudioLevel = Math.min(1, Math.max(0, audioLevel));
  const cardDynamicStyle = {
    '--siri-level': clampedAudioLevel.toFixed(3),
  } as React.CSSProperties;

  return (
    <div className="hey-sovra-overlay-root">
      <section
        ref={cardRef}
        tabIndex={-1}
        aria-label="Hey Sovra mini asistan"
        data-testid="hey-sovra-overlay-card"
        data-visible={visible ? 'true' : 'false'}
        data-surface-mode={isExpandedCard ? 'expanded' : 'compact'}
        data-phase={status.phase}
        data-dragging={isWindowDragging ? 'true' : 'false'}
        className="hey-sovra-overlay-card"
        style={cardDynamicStyle}
        onPointerEnter={() => {
          if (visibleRef.current) syncIgnoreMouse(false);
        }}
        onPointerMove={() => {
          if (visibleRef.current) syncIgnoreMouse(false);
        }}
        onPointerLeave={() => {
          if (!isWindowDraggingRef.current) syncIgnoreMouse(true);
        }}
        onMouseEnter={() => {
          if (visibleRef.current) syncIgnoreMouse(false);
        }}
        onMouseMove={() => {
          if (visibleRef.current) syncIgnoreMouse(false);
        }}
        onMouseLeave={() => {
          if (!isWindowDraggingRef.current) syncIgnoreMouse(true);
        }}
        onPointerDown={handleSurfacePointerDown}
      >
        {!isExpandedCard ? (
          <div
            data-testid="hey-sovra-overlay-compact"
            className="hey-sovra-siri-compact"
          >
            <button
              type="button"
              aria-label={
                isListening
                  ? 'Dinlemeyi durdur'
                  : isSpeaking
                    ? 'Sözünü kes / Konuş'
                    : 'Mikrofonu başlat'
              }
              title={
                isListening
                  ? 'Dinlemeyi durdur'
                  : isSpeaking
                    ? 'Sözünü kes / Konuş'
                    : 'Mikrofonu başlat'
              }
              data-testid="hey-sovra-overlay-mic"
              data-active={isListening ? 'true' : 'false'}
              data-barge-in={isSpeaking && !isListening ? 'true' : 'false'}
              className="hey-sovra-siri-orb-btn"
              onClick={handleToggleMic}
            >
              <span
                aria-hidden="true"
                className="hey-sovra-siri-orb-aura"
                style={{
                  transform: `scale(${1 + clampedAudioLevel * 0.24})`,
                }}
              />
              <span className="hey-sovra-siri-orb-ring">
                <HeySovraMiniGlyph size="md" active={status.active} audioLevel={audioLevel} />
              </span>
            </button>

            <div className="hey-sovra-siri-compact-body">
              {isListening ? (
                <div className="hey-sovra-siri-compact-line">
                  <div
                    data-testid="hey-sovra-overlay-voice-pulse"
                    className="hey-sovra-overlay-bars"
                    aria-hidden="true"
                  >
                    {VOICE_PULSE_BAR_SCALES.map((scale, index) => {
                      const height = Math.max(
                        5,
                        Math.round((6 + clampedAudioLevel * 12) * scale)
                      );
                      return <span key={index} style={{ height }} />;
                    })}
                  </div>
                  <span
                    data-testid="hey-sovra-overlay-interim-transcript"
                    data-placeholder={interimTranscript ? 'false' : 'true'}
                    className="hey-sovra-siri-compact-text"
                  >
                    {interimTranscript || 'Dinliyorum…'}
                  </span>
                </div>
              ) : isThinking ? (
                <div className="hey-sovra-siri-compact-line">
                  <span className="hey-sovra-siri-thinking-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span className="hey-sovra-siri-compact-text">Düşünüyor…</span>
                </div>
              ) : isSpeaking ? (
                <div className="hey-sovra-siri-compact-line">
                  <span className="hey-sovra-siri-compact-text">Konuşuyor…</span>
                  <span
                    data-testid="hey-sovra-overlay-barge-in-hint"
                    className="hey-sovra-overlay-barge-in-hint"
                  >
                    Sözünü kes
                  </span>
                </div>
              ) : (
                <>
                  <span className="hey-sovra-siri-compact-text">Hey Sovra</span>
                  <span className="hey-sovra-siri-compact-sub">Konuş ya da yaz</span>
                </>
              )}
            </div>

            <div className="hey-sovra-siri-compact-actions">
              <button
                type="button"
                data-testid="hey-sovra-overlay-expand-composer"
                aria-label="Klavyeyle yaz"
                title="Klavyeyle yaz"
                className="hey-sovra-siri-glass-btn"
                onClick={handleExpandComposer}
              >
                <Keyboard className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label="Kapat"
                title="Kapat"
                className="hey-sovra-siri-glass-btn"
                onClick={hideOverlayNow}
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>
        ) : (
          <>
            <header className="hey-sovra-overlay-header">
              <div className="hey-sovra-overlay-identity">
                <HeySovraMiniGlyph size="sm" active={status.active} audioLevel={audioLevel} />
                <div className="flex flex-col min-w-0">
                  <div className="hey-sovra-overlay-title-row">
                    <span className="hey-sovra-overlay-title">Hey Sovra</span>
                    <span
                      data-testid="hey-sovra-overlay-host-badge"
                      className="hey-sovra-overlay-host-badge"
                    >
                      {hostLabel}
                    </span>
                  </div>
                  <span
                    className="hey-sovra-overlay-status"
                    data-active={status.active ? 'true' : 'false'}
                  >
                    <span className="hey-sovra-overlay-status-dot" />
                    <span>{status.label}</span>
                    {isSpeaking && !isListening ? (
                      <span
                        data-testid="hey-sovra-overlay-barge-in-hint"
                        className="hey-sovra-overlay-barge-in-hint"
                      >
                        Sözünü kes / Konuş
                      </span>
                    ) : null}
                  </span>
                </div>
              </div>

              <div className="hey-sovra-overlay-actions">
                <button
                  type="button"
                  className="hey-sovra-overlay-chip-btn"
                  onClick={() => {
                    clearAutoCloseTimer();
                    pendingAutoCloseRef.current = false;
                    setComposerOpen(false);
                    setVisible(false);
                    syncIgnoreMouse(true);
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
              {visibleMessages.length === 0 && !streamingReply?.text ? (
                <div className="hey-sovra-overlay-empty">
                  {isListening ? (
                    <>
                      <div className="hey-sovra-overlay-bars" aria-hidden="true">
                        {[0.65, 1, 0.8, 0.55].map((scale, index) => {
                          const height = Math.max(
                            6,
                            Math.round((8 + clampedAudioLevel * 10) * scale)
                          );
                          return <span key={index} style={{ height }} />;
                        })}
                      </div>
                      <span>Dinliyorum… konuşabilir ya da yazabilirsin.</span>
                    </>
                  ) : isThinking ? (
                    <span>Düşünüyor…</span>
                  ) : (
                    <span>Ne yapmamı istersin?</span>
                  )}
                </div>
              ) : (
                <>
                  {visibleMessages.map((message) => (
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
                              replayMessageAudio(message);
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
                  ))}
                  {streamingReply?.text ? (
                    <div
                      data-role="assistant"
                      data-testid="hey-sovra-overlay-streaming-reply"
                      className="hey-sovra-overlay-row"
                    >
                      <div className="hey-sovra-overlay-bubble hey-sovra-overlay-bubble-streaming">
                        {streamingReply.text}
                        <span className="hey-sovra-overlay-stream-caret" aria-hidden="true" />
                      </div>
                    </div>
                  ) : null}
                </>
              )}
            </div>

            {pendingConfirmation || pendingPermissions.length > 0 ? (
              <div className="hey-sovra-overlay-action-tray">
                {pendingConfirmation ? (
                  <div
                    data-testid="hey-sovra-overlay-confirmation-card"
                    className="hey-sovra-overlay-confirm-card"
                  >
                    <div className="hey-sovra-overlay-confirm-body">
                      <span className="hey-sovra-overlay-confirm-kicker">Onay gerekiyor</span>
                      <p className="hey-sovra-overlay-confirm-summary">
                        {pendingConfirmation.summary}
                      </p>
                    </div>
                    <div className="hey-sovra-overlay-confirm-actions">
                      <button
                        type="button"
                        data-testid="hey-sovra-overlay-confirm-cancel"
                        disabled={confirmationDisabled}
                        className="hey-sovra-overlay-btn-ghost"
                        onClick={() =>
                          void handleResolveConfirmation(pendingConfirmation.id, false)
                        }
                      >
                        İptal
                      </button>
                      <button
                        type="button"
                        data-testid="hey-sovra-overlay-confirm-approve"
                        disabled={confirmationDisabled}
                        className="hey-sovra-overlay-btn-primary"
                        onClick={() => void handleResolveConfirmation(pendingConfirmation.id, true)}
                      >
                        Onayla
                      </button>
                    </div>
                  </div>
                ) : null}

                {pendingPermissions.length > 0 ? (
                  <div
                    data-testid="hey-sovra-overlay-permissions"
                    className="hey-sovra-overlay-permissions"
                  >
                    {pendingPermissions.map((permission) => {
                      const isBusyPerm = Boolean(resolvingPermissionIds[permission.requestId]);
                      return (
                        <div
                          key={permission.requestId}
                          data-testid="hey-sovra-overlay-permission-item"
                          className="hey-sovra-overlay-permission-item"
                        >
                          <div className="hey-sovra-overlay-permission-meta">
                            <span className="hey-sovra-overlay-permission-heading">
                              <span className="hey-sovra-overlay-permission-project">
                                {permission.projectName}
                              </span>
                              <span className="hey-sovra-overlay-permission-sep"> · </span>
                              <span>{permission.title}</span>
                            </span>
                            {permission.detail ? (
                              <span className="hey-sovra-overlay-permission-detail">
                                {permission.detail}
                              </span>
                            ) : null}
                          </div>
                          <div className="hey-sovra-overlay-permission-actions">
                            <button
                              type="button"
                              data-testid={`hey-sovra-overlay-permission-deny-${permission.requestId}`}
                              disabled={isBusyPerm}
                              className="hey-sovra-overlay-btn-ghost"
                              onClick={() => void handleResolvePermission(permission, false)}
                            >
                              Reddet
                            </button>
                            <button
                              type="button"
                              data-testid={`hey-sovra-overlay-permission-allow-${permission.requestId}`}
                              disabled={isBusyPerm}
                              className="hey-sovra-overlay-btn-primary"
                              onClick={() => void handleResolvePermission(permission, true)}
                            >
                              İzin Ver
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}

            {visibleError ? (
              <div className="hey-sovra-overlay-error" role="alert">
                <span>{visibleError}</span>
                <button
                  type="button"
                  aria-label="Hatayı kapat"
                  className="hey-sovra-overlay-icon-btn"
                  onClick={handleDismissError}
                >
                  <X className="size-3.5" />
                </button>
              </div>
            ) : null}

            {attachments.length > 0 ? (
              <div
                data-testid="hey-sovra-overlay-attachments"
                className="hey-sovra-overlay-attachments"
              >
                {attachments.map((attachment, index) => {
                  const chip = formatAttachmentChip(attachment);
                  return (
                    <span
                      key={`${attachment.kind}-${index}`}
                      data-testid={`hey-sovra-overlay-attachment-${attachment.kind}`}
                      className="hey-sovra-overlay-attachment-chip"
                    >
                      {attachment.kind === 'clipboard' ? (
                        <Clipboard className="size-3 shrink-0" />
                      ) : (
                        <Monitor className="size-3 shrink-0" />
                      )}
                      <span className="hey-sovra-overlay-attachment-label">{chip.title}</span>
                      {chip.preview ? (
                        <span className="hey-sovra-overlay-attachment-preview">{chip.preview}</span>
                      ) : null}
                      <button
                        type="button"
                        aria-label={`${chip.title} ekini kaldır`}
                        className="hey-sovra-overlay-attachment-remove"
                        onClick={() => handleRemoveAttachment(index)}
                      >
                        <X className="size-3" />
                      </button>
                    </span>
                  );
                })}
              </div>
            ) : null}

            {isListening ? (
              <div
                data-testid="hey-sovra-overlay-live-voice"
                className="hey-sovra-overlay-live-voice"
              >
                <div
                  data-testid="hey-sovra-overlay-voice-pulse"
                  className="hey-sovra-overlay-bars"
                  aria-hidden="true"
                >
                  {VOICE_PULSE_BAR_SCALES.map((scale, index) => {
                    const height = Math.max(
                      5,
                      Math.round((6 + clampedAudioLevel * 12) * scale)
                    );
                    return <span key={index} style={{ height }} />;
                  })}
                </div>
                <span
                  data-testid="hey-sovra-overlay-interim-transcript"
                  className={
                    interimTranscript
                      ? 'hey-sovra-overlay-interim-text'
                      : 'hey-sovra-overlay-interim-text hey-sovra-overlay-interim-placeholder'
                  }
                >
                  {interimTranscript || 'Dinliyorum… konuşabilirsin'}
                </span>
              </div>
            ) : null}

            <div className="hey-sovra-overlay-composer">
              <div className="hey-sovra-overlay-context-btns">
                <button
                  type="button"
                  aria-label="Ekranı Göster"
                  title="Ekranı Göster"
                  data-testid="hey-sovra-overlay-capture-screen"
                  data-active={hasScreenAttachment ? 'true' : 'false'}
                  disabled={capturingKind !== null || state.busy}
                  className="hey-sovra-overlay-context-btn"
                  onClick={() => void handleCaptureScreen()}
                >
                  <Monitor className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Panoyu Ekle"
                  title="Panoyu Ekle"
                  data-testid="hey-sovra-overlay-read-clipboard"
                  data-active={hasClipboardAttachment ? 'true' : 'false'}
                  disabled={capturingKind !== null || state.busy}
                  className="hey-sovra-overlay-context-btn"
                  onClick={() => void handleReadClipboard()}
                >
                  <Clipboard className="size-3.5" />
                </button>
              </div>

              <textarea
                ref={inputRef}
                rows={1}
                value={draft}
                placeholder="Sovra'ya yaz veya konuş…"
                aria-label="Sovra'ya mesaj yaz"
                className="hey-sovra-overlay-input"
                onPointerDown={() => bridgeRef.current.focus()}
                onFocus={() => bridgeRef.current.focus()}
                onChange={(event) => {
                  const nextVal = event.target.value;
                  setDraft(nextVal);
                  if (nextVal.trim().length > 0) {
                    userTypingRef.current = true;
                    clearAutoRelisten();
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void handleSendMessage(draft);
                  }
                }}
              />

              <button
                type="button"
                aria-label={
                  isListening
                    ? 'Dinlemeyi durdur'
                    : isSpeaking
                      ? 'Sözünü kes / Konuş'
                      : 'Mikrofonu başlat'
                }
                title={
                  isListening
                    ? 'Dinlemeyi durdur'
                    : isSpeaking
                      ? 'Sözünü kes / Konuş'
                      : 'Mikrofonu başlat'
                }
                data-testid="hey-sovra-overlay-mic"
                data-active={isListening ? 'true' : 'false'}
                data-barge-in={isSpeaking && !isListening ? 'true' : 'false'}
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
          </>
        )}
      </section>
    </div>
  );
}
