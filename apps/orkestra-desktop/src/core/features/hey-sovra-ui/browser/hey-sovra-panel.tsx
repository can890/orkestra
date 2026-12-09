import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  Clipboard,
  FolderGit2,
  History,
  Megaphone,
  Mic,
  Monitor,
  Radio,
  RotateCw,
  SlidersHorizontal,
  Square,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import { formatAttachmentChip } from './hey-sovra-attachments';
import {
  clampNumber,
  HEY_SOVRA_ORB_SIZE,
  HEY_SOVRA_REVEAL_GAP,
  HeySovraMiniGlyph,
  resolveDockAnchorCenter,
  type ViewportSize,
} from './hey-sovra-orb';
import type {
  HeySovraAttachment,
  HeySovraDispatchPermissionMode,
  HeySovraDispatchedTask,
  HeySovraDockPosition,
  HeySovraMessage,
  HeySovraPendingPermission,
  HeySovraSetSettingsInput,
  HeySovraState,
} from './types';
import './hey-sovra.css';

const DISPATCH_PERMISSION_LABELS: Record<HeySovraDispatchPermissionMode, string> = {
  default: 'Manuel onay',
  acceptEdits: 'Düzenlemeleri onayla',
  plan: 'Plan',
  auto: 'Otomatik',
  bypass: 'İzinleri atla',
};

const QUICK_CHIPS = [
  'Aktif işler',
  'Limitlerim',
  'Ekranıma bak',
  'Atlas açık konular',
] as const;

export type HeySovraPanelProps = {
  state: HeySovraState;
  isRecording: boolean;
  audioLevel: number;
  interimTranscript?: string;
  streamingReplyText?: string;
  playingMessageId: string | null;
  localError: string | null;
  dockPosition: HeySovraDockPosition;
  viewport: ViewportSize;
  attachments?: HeySovraAttachment[];
  capturingKind?: 'screenshot' | 'clipboard' | null;
  resolvingConfirmationId?: string | null;
  resolvingPermissionIds?: Record<string, boolean>;
  onClose: () => void;
  onSendMessage: (text: string) => void;
  onDraftChange?: (draft: string) => void;
  onToggleMic: () => void;
  onToggleAutoSpeak: (next: boolean) => void;
  onToggleBackgroundWake: (next: boolean) => void;
  onToggleAnnounceCompletions: (next: boolean) => void;
  onUpdateSettings?: (patch: Omit<HeySovraSetSettingsInput, 'channel'>) => void;
  onNewConversation: () => void;
  onSelectConversation: (conversationId: string) => void;
  onClearHistory: () => void;
  onPlayMessageAudio: (message: HeySovraMessage) => void;
  onStopAudio: () => void;
  onNavigateToTask: (task: HeySovraDispatchedTask) => void;
  onDismissError: () => void;
  onCaptureScreen?: () => void;
  onReadClipboard?: () => void;
  onRemoveAttachment?: (index: number) => void;
  onResolveConfirmation?: (id: string, approved: boolean) => void;
  onResolvePermission?: (permission: HeySovraPendingPermission, approved: boolean) => void;
};

const PANEL_VIEWPORT_PAD = 16;
const PANEL_GAP = 12;
const PANEL_MAX_WIDTH = 364;
const PANEL_MAX_HEIGHT = 480;
const EXPANDED_ORB_CLEARANCE = 168;

function computePanelStyle(
  dockPosition: HeySovraDockPosition,
  viewport: ViewportSize
): React.CSSProperties {
  const width = Math.min(PANEL_MAX_WIDTH, Math.max(260, viewport.width - PANEL_VIEWPORT_PAD * 2));
  const anchor = resolveDockAnchorCenter(dockPosition, viewport);
  const maxLeft = Math.max(PANEL_VIEWPORT_PAD, viewport.width - width - PANEL_VIEWPORT_PAD);

  if (dockPosition.edge === 'top') {
    const top = HEY_SOVRA_REVEAL_GAP + HEY_SOVRA_ORB_SIZE + PANEL_GAP;
    const maxHeight = Math.min(
      PANEL_MAX_HEIGHT,
      Math.max(220, viewport.height - top - PANEL_VIEWPORT_PAD)
    );
    const left = clampNumber(anchor.x - width / 2, PANEL_VIEWPORT_PAD, maxLeft);
    return { left, top, width, maxHeight };
  }

  if (dockPosition.edge === 'bottom') {
    const bottom = HEY_SOVRA_REVEAL_GAP + HEY_SOVRA_ORB_SIZE + PANEL_GAP;
    const maxHeight = Math.min(
      PANEL_MAX_HEIGHT,
      Math.max(220, viewport.height - bottom - PANEL_VIEWPORT_PAD)
    );
    const left = clampNumber(anchor.x - width / 2, PANEL_VIEWPORT_PAD, maxLeft);
    return { left, bottom, width, maxHeight };
  }

  if (dockPosition.edge === 'left') {
    if (viewport.width >= EXPANDED_ORB_CLEARANCE + width + PANEL_VIEWPORT_PAD) {
      const maxHeight = Math.min(
        PANEL_MAX_HEIGHT,
        Math.max(220, viewport.height - PANEL_VIEWPORT_PAD * 2)
      );
      const top = clampNumber(
        anchor.y - maxHeight / 2,
        PANEL_VIEWPORT_PAD,
        Math.max(PANEL_VIEWPORT_PAD, viewport.height - maxHeight - PANEL_VIEWPORT_PAD)
      );
      return {
        left: clampNumber(EXPANDED_ORB_CLEARANCE, PANEL_VIEWPORT_PAD, maxLeft),
        top,
        width,
        maxHeight,
      };
    }

    if (anchor.y >= viewport.height * 0.5) {
      const orbTop = anchor.y - HEY_SOVRA_ORB_SIZE / 2;
      const bottom = clampNumber(
        viewport.height - (orbTop - PANEL_GAP),
        PANEL_VIEWPORT_PAD,
        Math.max(PANEL_VIEWPORT_PAD, viewport.height - 240)
      );
      const maxHeight = Math.min(
        PANEL_MAX_HEIGHT,
        Math.max(220, viewport.height - bottom - PANEL_VIEWPORT_PAD)
      );
      return { left: PANEL_VIEWPORT_PAD, bottom, width, maxHeight };
    }

    const orbBottom = anchor.y + HEY_SOVRA_ORB_SIZE / 2;
    const top = clampNumber(
      orbBottom + PANEL_GAP,
      PANEL_VIEWPORT_PAD,
      Math.max(PANEL_VIEWPORT_PAD, viewport.height - 240)
    );
    const maxHeight = Math.min(
      PANEL_MAX_HEIGHT,
      Math.max(220, viewport.height - top - PANEL_VIEWPORT_PAD)
    );
    return { left: PANEL_VIEWPORT_PAD, top, width, maxHeight };
  }

  // Sağ kenar: alt bölgede orb'un hemen üstünde, orta/üst bölgede solunda açılır.
  if (anchor.y >= viewport.height * 0.62) {
    const orbTop = anchor.y - HEY_SOVRA_ORB_SIZE / 2;
    const bottom = clampNumber(
      viewport.height - (orbTop - PANEL_GAP),
      PANEL_VIEWPORT_PAD,
      Math.max(PANEL_VIEWPORT_PAD, viewport.height - 240)
    );
    const maxHeight = Math.min(
      PANEL_MAX_HEIGHT,
      Math.max(220, viewport.height - bottom - PANEL_VIEWPORT_PAD)
    );
    return { left: maxLeft, bottom, width, maxHeight };
  }

  if (viewport.width >= EXPANDED_ORB_CLEARANCE + width + PANEL_VIEWPORT_PAD) {
    const maxHeight = Math.min(
      PANEL_MAX_HEIGHT,
      Math.max(220, viewport.height - PANEL_VIEWPORT_PAD * 2)
    );
    const left = clampNumber(
      viewport.width - EXPANDED_ORB_CLEARANCE - width,
      PANEL_VIEWPORT_PAD,
      maxLeft
    );
    const top = clampNumber(
      anchor.y - maxHeight / 2,
      PANEL_VIEWPORT_PAD,
      Math.max(PANEL_VIEWPORT_PAD, viewport.height - maxHeight - PANEL_VIEWPORT_PAD)
    );
    return { left, top, width, maxHeight };
  }

  const orbBottom = anchor.y + HEY_SOVRA_ORB_SIZE / 2;
  const top = clampNumber(
    orbBottom + PANEL_GAP,
    PANEL_VIEWPORT_PAD,
    Math.max(PANEL_VIEWPORT_PAD, viewport.height - 240)
  );
  const maxHeight = Math.min(
    PANEL_MAX_HEIGHT,
    Math.max(220, viewport.height - top - PANEL_VIEWPORT_PAD)
  );
  return { left: maxLeft, top, width, maxHeight };
}

function formatRelativeTimeTr(timestamp: number): string {
  const diffMs = Math.max(0, Date.now() - timestamp);
  const diffMinutes = Math.floor(diffMs / 60_000);
  if (diffMinutes < 1) return 'Az önce';
  if (diffMinutes < 60) return `${diffMinutes} dk önce`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours} sa önce`;
  return '24 sa önce';
}

function DispatchedTaskCard({
  task,
  onNavigate,
}: {
  task: HeySovraDispatchedTask;
  onNavigate: (task: HeySovraDispatchedTask) => void;
}) {
  return (
    <div
      data-testid="hey-sovra-task-card"
      className="mt-2 rounded-2xl border border-border/80 bg-background/80 p-3 shadow-xs backdrop-blur-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-sky-300/35 bg-sky-400/10 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-200">
          <FolderGit2 className="size-3 shrink-0" />
          <span className="truncate">{task.projectName}</span>
        </span>
        {task.provider && (
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
            {task.provider}
          </span>
        )}
      </div>

      <p className="mt-2 text-[12.5px] font-medium text-foreground">{task.taskTitle}</p>
      {task.agentPrompt && (
        <p className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed text-muted-foreground">
          {task.agentPrompt}
        </p>
      )}

      <div className="mt-2.5 flex justify-end">
        <button
          type="button"
          onClick={() => onNavigate(task)}
          className="inline-flex items-center gap-1.5 rounded-xl border border-border/80 bg-card px-2.5 py-1.5 text-[11.5px] font-medium text-foreground transition-colors hover:border-sky-300/60 hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60"
        >
          <span>Sohbete Git</span>
          <ArrowRight className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

export function HeySovraPanel({
  state,
  isRecording,
  audioLevel,
  interimTranscript = '',
  streamingReplyText = '',
  playingMessageId,
  localError,
  dockPosition,
  viewport,
  attachments = [],
  capturingKind = null,
  resolvingConfirmationId = null,
  resolvingPermissionIds,
  onClose,
  onSendMessage,
  onDraftChange,
  onToggleMic,
  onToggleAutoSpeak,
  onToggleBackgroundWake,
  onToggleAnnounceCompletions,
  onUpdateSettings,
  onNewConversation,
  onSelectConversation,
  onClearHistory,
  onPlayMessageAudio,
  onStopAudio,
  onNavigateToTask,
  onDismissError,
  onCaptureScreen,
  onReadClipboard,
  onRemoveAttachment,
  onResolveConfirmation,
  onResolvePermission,
}: HeySovraPanelProps) {
  const [draft, setDraft] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [dispatchConfigOpen, setDispatchConfigOpen] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const conversations = state.conversations ?? [];
  const historyCount = conversations.length;
  const isBackgroundActive = state.wakeWordEnabled || state.backgroundDaemonRunning;
  const isAnnounceActive = state.announceTaskCompletions ?? true;
  const announcementMode = state.taskAnnouncementMode ?? 'voice-and-notification';
  const isAtlasEnabled = state.atlasAccessEnabled ?? true;
  const isMediaDuckEnabled = state.mediaDuckOnWake ?? true;
  const isAutoRelistenEnabled = state.autoRelistenOnClarify ?? true;
  const isStreamingTtsEnabled = state.streamingTtsEnabled ?? true;
  const hostLabel = state.hostName?.trim() || 'Mac';
  const pendingConfirmation = state.pendingConfirmation ?? null;
  const pendingPermissions = state.pendingPermissions ?? [];
  const confirmationDisabled =
    state.busy ||
    (pendingConfirmation !== null && resolvingConfirmationId === pendingConfirmation.id);
  const hasScreenAttachment = attachments.some((item) => item.kind === 'screenshot');
  const hasClipboardAttachment = attachments.some((item) => item.kind === 'clipboard');
  const dispatchAgents = state.dispatchAgents ?? [];
  const selectedAgent =
    dispatchAgents.find((a) => a.id === state.dispatchProvider) ?? null;
  const availableModels = selectedAgent?.models ?? [];
  const availableEfforts = selectedAgent?.efforts ?? [];
  const selectedModelName =
    availableModels.find((m) => m.id === state.dispatchModel)?.name ?? state.dispatchModel;
  const dispatchSummaryText = [
    selectedAgent ? selectedAgent.name : 'Otomatik ajan',
    selectedModelName || null,
    isAtlasEnabled ? 'Atlas açık' : 'Atlas kapalı',
  ]
    .filter(Boolean)
    .join(' · ');
  const isListening =
    isRecording ||
    state.listeningState === 'listening' ||
    state.listeningState === 'wake-detected';
  const isSpeaking = playingMessageId !== null || state.listeningState === 'speaking';
  const isThinking = state.busy || state.listeningState === 'thinking';
  const isLiveOrb = isListening || isSpeaking || isThinking;
  const visibleError = localError || state.lastError;
  const canSend = (draft.trim().length > 0 || attachments.length > 0) && !state.busy;

  useEffect(() => {
    if (isListening) {
      setHistoryOpen(false);
    }
  }, [isListening]);

  useEffect(() => {
    if (historyOpen) return;
    const container = listRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, [state.messages.length, isThinking, isListening, historyOpen, streamingReplyText]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
  }, [draft]);

  const submitDraft = () => {
    const trimmed = draft.trim();
    if ((!trimmed && attachments.length === 0) || state.busy) return;
    setDraft('');
    setHistoryOpen(false);
    onSendMessage(trimmed);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submitDraft();
    }
  };

  const panelStyle: React.CSSProperties = {
    position: 'fixed',
    zIndex: 40,
    ...computePanelStyle(dockPosition, viewport),
  };

  return (
    <section
      data-testid="hey-sovra-panel"
      data-dock-edge={dockPosition.edge}
      aria-label="Hey Sovra mini sohbet paneli"
      className="hey-sovra-panel-enter fixed z-40 flex flex-col overflow-hidden rounded-[22px] border border-border/80 bg-card/92 text-foreground shadow-[0_20px_54px_rgba(15,23,42,0.28)] backdrop-blur-xl"
      style={panelStyle}
    >
      {/* Üst başlık çubuğu */}
      <header className="border-b border-border/70 px-3.5 pt-3 pb-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <HeySovraMiniGlyph active={isLiveOrb} audioLevel={audioLevel} size="sm" />
            <div className="flex min-w-0 items-center gap-1.5">
              <h2 className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-foreground">
                Hey Sovra
              </h2>
              <span
                data-testid="hey-sovra-panel-host-badge"
                className="shrink-0 rounded-full border border-border/70 bg-muted/65 px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
              >
                {hostLabel}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="hey-sovra-new-chat-button"
              aria-label="Konuşmayı yenile"
              title="Yeni konuşma başlat"
              disabled={state.busy}
              onClick={() => {
                setHistoryOpen(false);
                onNewConversation();
              }}
              className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground disabled:opacity-40"
            >
              <RotateCw className="size-3.5" />
            </button>

            <button
              type="button"
              data-testid="hey-sovra-history-button"
              aria-label="Geçmiş konuşmalar"
              aria-pressed={historyOpen}
              title="Son 24 saatteki konuşmalar"
              onClick={() => setHistoryOpen((prev) => !prev)}
              className={cn(
                'relative flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground',
                historyOpen && 'bg-sky-400/12 text-sky-700 dark:text-sky-200'
              )}
            >
              <History className="size-3.5" />
              {historyCount > 0 && (
                <span
                  data-testid="hey-sovra-history-badge"
                  aria-hidden="true"
                  className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-[14px] min-w-[14px] items-center justify-center rounded-full bg-sky-500/90 px-1 text-[9px] font-semibold leading-none text-white shadow-xs"
                >
                  {historyCount > 9 ? '9+' : historyCount}
                </span>
              )}
            </button>

            <button
              type="button"
              aria-label={state.autoSpeakReplies ? 'Sesli yanıtı kapat' : 'Sesli yanıtı aç'}
              aria-pressed={state.autoSpeakReplies}
              title={state.autoSpeakReplies ? 'Sesli yanıt açık' : 'Sesli yanıt kapalı'}
              onClick={() => onToggleAutoSpeak(!state.autoSpeakReplies)}
              className={cn(
                'flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground',
                state.autoSpeakReplies && 'bg-sky-400/12 text-sky-700 dark:text-sky-200'
              )}
            >
              {state.autoSpeakReplies ? (
                <Volume2 className="size-3.5" />
              ) : (
                <VolumeX className="size-3.5" />
              )}
            </button>

            <button
              type="button"
              aria-label="Paneli kapat"
              title="Kapat"
              onClick={onClose}
              className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>

        {/* Kompakt çift satırlı kontrol alanı: Arka plan uyandırma + biten cevap duyurusu */}
        <div className="mt-2.5 divide-y divide-border/50 rounded-2xl border border-border/60 bg-background/60">
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
            <div className="flex min-w-0 items-center gap-2">
              <Radio
                className={cn(
                  'size-3.5 shrink-0',
                  isBackgroundActive ? 'text-sky-500 dark:text-sky-300' : 'text-muted-foreground'
                )}
              />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[11.5px] font-medium text-foreground">
                    Arka planda Hey Sovra
                  </span>
                  {isBackgroundActive && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-sky-400/15 px-1.5 py-0.2 text-[9.5px] font-medium text-sky-700 dark:text-sky-200">
                      <span className="size-1.5 rounded-full bg-sky-400" />
                      Aktif
                    </span>
                  )}
                </div>
                <p className="truncate text-[10px] text-muted-foreground">
                  {isBackgroundActive
                    ? 'Uygulama kapalıyken bile dinlemede'
                    : 'Uygulama kapalıyken uyandırma kapalı'}
                </p>
              </div>
            </div>

            <button
              type="button"
              role="switch"
              aria-label="Arka planda Hey Sovra"
              aria-checked={isBackgroundActive}
              onClick={() => onToggleBackgroundWake(!isBackgroundActive)}
              className={cn(
                'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60',
                isBackgroundActive
                  ? 'border-sky-300/70 bg-sky-400/80 dark:bg-sky-400/65'
                  : 'border-border bg-muted'
              )}
            >
              <span
                className={cn(
                  'pointer-events-none block size-3.5 rounded-full bg-white shadow-xs transition-transform',
                  isBackgroundActive ? 'translate-x-[18px]' : 'translate-x-[2px]'
                )}
              />
            </button>
          </div>

          <div className="px-2.5 py-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Megaphone
                  className={cn(
                    'size-3.5 shrink-0',
                    isAnnounceActive ? 'text-sky-500 dark:text-sky-300' : 'text-muted-foreground'
                  )}
                />
                <div className="min-w-0">
                  <span className="block truncate text-[11.5px] font-medium text-foreground">
                    Biten görevleri haber ver
                  </span>
                  <p className="truncate text-[10px] text-muted-foreground">
                    {isAnnounceActive
                      ? announcementMode === 'notification'
                        ? 'Görev bitince sessiz bildirimle haber verir'
                        : announcementMode === 'voice'
                          ? state.taskAnnouncementScope === 'all'
                            ? 'Tüm ana sohbetlerde sesli özetler'
                            : 'Görev bitince özeti sesli söyler'
                          : state.taskAnnouncementScope === 'all'
                            ? 'Tüm ana sohbetlerde sesli ve bildirimle'
                            : 'Görev bitince sesli ve bildirimle haber verir'
                      : 'Biten görev bildirimi kapalı'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                role="switch"
                data-testid="hey-sovra-announce-toggle"
                aria-label="Biten cevapları otomatik söyle"
                aria-checked={isAnnounceActive}
                onClick={() => onToggleAnnounceCompletions(!isAnnounceActive)}
                className={cn(
                  'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60',
                  isAnnounceActive
                    ? 'border-sky-300/70 bg-sky-400/80 dark:bg-sky-400/65'
                    : 'border-border bg-muted'
                )}
              >
                <span
                  className={cn(
                    'pointer-events-none block size-3.5 rounded-full bg-white shadow-xs transition-transform',
                    isAnnounceActive ? 'translate-x-[18px]' : 'translate-x-[2px]'
                  )}
                />
              </button>
            </div>

            {isAnnounceActive && (
              <div
                role="radiogroup"
                aria-label="Haber verme yöntemi"
                className="mt-1.5 grid grid-cols-3 gap-1"
              >
                {(
                  [
                    { id: 'voice-and-notification', label: 'Ses + Bildirim' },
                    { id: 'voice', label: 'Sesli' },
                    { id: 'notification', label: 'Bildirim' },
                  ] as const
                ).map((option) => {
                  const active = announcementMode === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-testid={`hey-sovra-announce-mode-${option.id}`}
                      onClick={() => onUpdateSettings?.({ taskAnnouncementMode: option.id })}
                      className={cn(
                        'cursor-pointer rounded-md border px-1.5 py-1 text-[10px] font-medium transition-colors',
                        active
                          ? 'border-sky-400/70 bg-sky-400/15 text-sky-700 dark:text-sky-200'
                          : 'border-border/70 bg-background/60 text-muted-foreground hover:text-foreground'
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="px-2.5 py-1.5">
            <button
              type="button"
              data-testid="hey-sovra-dispatch-config-toggle"
              aria-expanded={dispatchConfigOpen}
              onClick={() => setDispatchConfigOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <div className="flex min-w-0 items-center gap-2">
                <SlidersHorizontal
                  className={cn(
                    'size-3.5 shrink-0',
                    state.dispatchProvider || isAtlasEnabled
                      ? 'text-sky-500 dark:text-sky-300'
                      : 'text-muted-foreground'
                  )}
                />
                <div className="min-w-0">
                  <span className="block truncate text-[11.5px] font-medium text-foreground">
                    Görev Ajanı &amp; Atlas
                  </span>
                  <p className="truncate text-[10px] text-muted-foreground">
                    {dispatchSummaryText}
                  </p>
                </div>
              </div>
              <ChevronDown
                className={cn(
                  'size-3.5 shrink-0 text-muted-foreground transition-transform',
                  dispatchConfigOpen && 'rotate-180'
                )}
              />
            </button>

            {dispatchConfigOpen && (
              <div
                data-testid="hey-sovra-dispatch-config-drawer"
                className="mt-2 max-h-36 space-y-1.5 overflow-y-auto border-t border-border/50 pt-2 pr-0.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-foreground">
                    Atlas hafıza erişimi
                  </span>
                  <button
                    type="button"
                    role="switch"
                    data-testid="hey-sovra-atlas-toggle"
                    aria-label="Atlas hafıza erişimi"
                    aria-checked={isAtlasEnabled}
                    onClick={() => onUpdateSettings?.({ atlasAccessEnabled: !isAtlasEnabled })}
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60',
                      isAtlasEnabled
                        ? 'border-sky-300/70 bg-sky-400/80 dark:bg-sky-400/65'
                        : 'border-border bg-muted'
                    )}
                  >
                    <span
                      className={cn(
                        'pointer-events-none block size-3.5 rounded-full bg-white shadow-xs transition-transform',
                        isAtlasEnabled ? 'translate-x-[18px]' : 'translate-x-[2px]'
                      )}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-foreground">
                    Uyanınca sesi/medyayı kıs
                  </span>
                  <button
                    type="button"
                    role="switch"
                    data-testid="hey-sovra-media-duck-toggle"
                    aria-label="Uyanınca sesi/medyayı kıs"
                    aria-checked={isMediaDuckEnabled}
                    onClick={() => onUpdateSettings?.({ mediaDuckOnWake: !isMediaDuckEnabled })}
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60',
                      isMediaDuckEnabled
                        ? 'border-sky-300/70 bg-sky-400/80 dark:bg-sky-400/65'
                        : 'border-border bg-muted'
                    )}
                  >
                    <span
                      className={cn(
                        'pointer-events-none block size-3.5 rounded-full bg-white shadow-xs transition-transform',
                        isMediaDuckEnabled ? 'translate-x-[18px]' : 'translate-x-[2px]'
                      )}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-foreground">
                    Soru ve onay sonrası otomatik dinle
                  </span>
                  <button
                    type="button"
                    role="switch"
                    data-testid="hey-sovra-auto-relisten-toggle"
                    aria-label="Soru ve onay sonrası otomatik dinle"
                    aria-checked={isAutoRelistenEnabled}
                    onClick={() =>
                      onUpdateSettings?.({ autoRelistenOnClarify: !isAutoRelistenEnabled })
                    }
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/30',
                      isAutoRelistenEnabled
                        ? 'border-foreground/45 bg-foreground/85'
                        : 'border-border bg-muted'
                    )}
                  >
                    <span
                      className={cn(
                        'pointer-events-none block size-3.5 rounded-full shadow-xs transition-transform',
                        isAutoRelistenEnabled
                          ? 'translate-x-[18px] bg-background'
                          : 'translate-x-[2px] bg-foreground/70'
                      )}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-foreground">
                    Cümle cümle hızlı seslendirme
                  </span>
                  <button
                    type="button"
                    role="switch"
                    data-testid="hey-sovra-streaming-tts-toggle"
                    aria-label="Cümle cümle hızlı seslendirme"
                    aria-checked={isStreamingTtsEnabled}
                    onClick={() =>
                      onUpdateSettings?.({ streamingTtsEnabled: !isStreamingTtsEnabled })
                    }
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/30',
                      isStreamingTtsEnabled
                        ? 'border-foreground/45 bg-foreground/85'
                        : 'border-border bg-muted'
                    )}
                  >
                    <span
                      className={cn(
                        'pointer-events-none block size-3.5 rounded-full shadow-xs transition-transform',
                        isStreamingTtsEnabled
                          ? 'translate-x-[18px] bg-background'
                          : 'translate-x-[2px] bg-foreground/70'
                      )}
                    />
                  </button>
                </div>

                <label className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-[11px] text-muted-foreground">Ajan</span>
                  <select
                    data-testid="hey-sovra-dispatch-provider-select"
                    aria-label="Sesli görev ajanı"
                    value={state.dispatchProvider ?? ''}
                    onChange={(event) => {
                      const nextProvider = event.target.value.trim() || null;
                      onUpdateSettings?.({
                        dispatchProvider: nextProvider,
                        dispatchModel: null,
                        dispatchEffort: null,
                      });
                    }}
                    className="h-7 max-w-[200px] flex-1 rounded-lg border border-border/70 bg-background px-2 text-[11px] text-foreground outline-none focus:border-sky-400/60"
                  >
                    <option value="">Otomatik (son kullanılan)</option>
                    {dispatchAgents.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.name}
                      </option>
                    ))}
                  </select>
                </label>

                {availableModels.length > 0 && (
                  <label className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-[11px] text-muted-foreground">Model</span>
                    <select
                      data-testid="hey-sovra-dispatch-model-select"
                      aria-label="Sesli görev modeli"
                      value={state.dispatchModel ?? ''}
                      onChange={(event) => {
                        onUpdateSettings?.({
                          dispatchModel: event.target.value.trim() || null,
                        });
                      }}
                      className="h-7 max-w-[200px] flex-1 rounded-lg border border-border/70 bg-background px-2 text-[11px] text-foreground outline-none focus:border-sky-400/60"
                    >
                      <option value="">Ajan varsayılanı</option>
                      {availableModels.map((model) => (
                        <option key={model.id} value={model.id}>
                          {model.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {availableEfforts.length > 0 && (
                  <label className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-[11px] text-muted-foreground">Efor</span>
                    <select
                      data-testid="hey-sovra-dispatch-effort-select"
                      aria-label="Sesli görev eforu"
                      value={state.dispatchEffort ?? ''}
                      onChange={(event) => {
                        onUpdateSettings?.({
                          dispatchEffort: event.target.value.trim() || null,
                        });
                      }}
                      className="h-7 max-w-[200px] flex-1 rounded-lg border border-border/70 bg-background px-2 text-[11px] text-foreground outline-none focus:border-sky-400/60"
                    >
                      <option value="">Varsayılan</option>
                      {availableEfforts.map((effort) => (
                        <option key={effort.id} value={effort.id}>
                          {effort.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <label className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-[11px] text-muted-foreground">İzin modu</span>
                  <select
                    data-testid="hey-sovra-dispatch-permission-select"
                    aria-label="Sesli görev izin modu"
                    value={state.dispatchPermissionMode ?? ''}
                    onChange={(event) => {
                      const val = event.target.value.trim();
                      onUpdateSettings?.({
                        dispatchPermissionMode: val
                          ? (val as HeySovraDispatchPermissionMode)
                          : null,
                      });
                    }}
                    className="h-7 max-w-[200px] flex-1 rounded-lg border border-border/70 bg-background px-2 text-[11px] text-foreground outline-none focus:border-sky-400/60"
                  >
                    <option value="">Uygulama varsayılanı</option>
                    {Object.entries(DISPATCH_PERMISSION_LABELS).map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Geçmiş konuşmalar (son 24 saat) veya sohbet akışı */}
      {historyOpen ? (
        <div
          data-testid="hey-sovra-history-view"
          className="flex min-h-[210px] flex-1 flex-col overflow-hidden"
        >
          <div className="flex flex-col gap-1 border-b border-border/60 bg-background/45 px-3.5 py-2">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setHistoryOpen(false)}
                className="-ml-1.5 inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-[11.5px] font-medium text-foreground transition-colors hover:bg-muted/70"
              >
                <ArrowLeft className="size-3.5" />
                <span>Geri</span>
              </button>
              <span className="text-[10.5px] font-medium text-muted-foreground">
                Geçmiş konuşmalar
              </span>
            </div>
            <p className="text-[10.5px] leading-snug text-muted-foreground">
              Son 24 saat · 24 saat sonra otomatik sıfırlanır
            </p>
          </div>

          <div className="flex flex-1 flex-col gap-1.5 overflow-y-auto px-3.5 py-2.5">
            {conversations.length === 0 ? (
              <div className="my-auto flex flex-col items-center px-3 py-6 text-center">
                <span className="flex size-9 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-muted-foreground">
                  <History className="size-4" />
                </span>
                <p className="mt-2.5 text-[12px] font-medium text-foreground">
                  Son 24 saatte kayıtlı konuşma yok
                </p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  Yeni konuşma başlattığında önceki sohbetlerin burada 24 saat saklanır.
                </p>
              </div>
            ) : (
              conversations.map((conversation) => {
                const isActive = conversation.id === state.activeConversationId;
                return (
                  <button
                    key={conversation.id}
                    type="button"
                    data-testid={`hey-sovra-history-item-${conversation.id}`}
                    aria-current={isActive ? 'true' : undefined}
                    onClick={() => {
                      setHistoryOpen(false);
                      onSelectConversation(conversation.id);
                    }}
                    className={cn(
                      'flex w-full flex-col gap-1 rounded-2xl border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60',
                      isActive
                        ? 'border-sky-300/60 bg-sky-400/10 text-foreground'
                        : 'border-border/65 bg-background/60 text-foreground hover:border-sky-300/50 hover:bg-muted/70'
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {isActive && (
                          <span
                            aria-hidden="true"
                            className="size-1.5 shrink-0 rounded-full bg-sky-400"
                          />
                        )}
                        <span className="truncate text-[12px] font-medium text-foreground">
                          {conversation.title}
                        </span>
                      </div>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {formatRelativeTimeTr(conversation.updatedAt)}
                      </span>
                    </div>
                    {conversation.lastMessagePreview && (
                      <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                        {conversation.lastMessagePreview}
                      </p>
                    )}
                  </button>
                );
              })
            )}
          </div>

          <div className="flex items-center justify-between border-t border-border/60 bg-background/45 px-3.5 py-2">
            <span className="text-[10.5px] text-muted-foreground">
              {conversations.length > 0 ? `${conversations.length} konuşma` : 'Geçmiş boş'}
            </span>
            <button
              type="button"
              data-testid="hey-sovra-clear-all-history-button"
              disabled={state.busy || (conversations.length === 0 && state.messages.length === 0)}
              onClick={() => {
                setHistoryOpen(false);
                onClearHistory();
              }}
              className="inline-flex items-center gap-1 rounded-xl px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground disabled:opacity-40"
            >
              <Trash2 className="size-3" />
              <span>Tümünü temizle</span>
            </button>
          </div>
        </div>
      ) : (
        <div
          ref={listRef}
          className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3.5 py-3"
        >
        {state.messages.length === 0 && !streamingReplyText ? (
          <div className="my-auto flex flex-col items-center px-2 py-4 text-center">
            <HeySovraMiniGlyph active={isListening} audioLevel={audioLevel} size="md" />
            <p className="mt-3 text-[13px] font-medium text-foreground">
              Selam! Bir şeye hemen bakalım mı?
            </p>
            <p className="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
              Yazabilir ya da mikrofona basıp konuşabilirsin; istersen doğrudan bir projede görev
              başlatırım.
            </p>

            <div className="mt-4 grid w-full grid-cols-2 gap-1.5">
              {QUICK_CHIPS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={state.busy}
                  onClick={() => {
                    if (state.busy) return;
                    onSendMessage(chip);
                  }}
                  className="w-full rounded-xl border border-border/75 bg-background/65 px-2.5 py-2 text-left text-[11.5px] text-foreground transition-colors hover:border-foreground/25 hover:bg-muted/70 disabled:pointer-events-none disabled:opacity-45"
                >
                  {chip}
                </button>
              ))}
            </div>
          </div>
        ) : (
          state.messages.map((message) => {
            const isUser = message.role === 'user';
            const isThisPlaying = playingMessageId === message.id;

            return (
              <div
                key={message.id}
                className={cn('flex flex-col', isUser ? 'items-end' : 'items-start')}
              >
                <div
                  className={cn(
                    'max-w-[88%] rounded-[18px] px-3 py-2 text-[12.5px] leading-relaxed whitespace-pre-wrap',
                    isUser
                      ? 'rounded-br-[6px] bg-foreground text-background'
                      : 'rounded-bl-[6px] border border-border/65 bg-muted/65 text-foreground'
                  )}
                >
                  <p>{message.text}</p>

                  {!isUser && message.audioBase64 && (
                    <div className="mt-2 flex items-center gap-2 border-t border-border/50 pt-1.5">
                      {isThisPlaying && (
                        <span
                          aria-hidden="true"
                          className="flex items-center gap-[2px] text-sky-500 dark:text-sky-300"
                        >
                          {[0, 1, 2].map((bar) => (
                            <span
                              key={bar}
                              className="hey-sovra-wave-bar h-2.5 w-[2px] rounded-full bg-current"
                              style={{ animationDelay: `${bar * 140}ms` }}
                            />
                          ))}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          isThisPlaying ? onStopAudio() : onPlayMessageAudio(message)
                        }
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
                      >
                        {isThisPlaying ? (
                          <>
                            <Square className="size-2.5 fill-current" />
                            <span>Durdur</span>
                          </>
                        ) : (
                          <>
                            <Volume2 className="size-3" />
                            <span>Tekrar Dinle</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>

                {!isUser && message.dispatchedTask && (
                  <div className="w-full max-w-[94%]">
                    <DispatchedTaskCard
                      task={message.dispatchedTask}
                      onNavigate={onNavigateToTask}
                    />
                  </div>
                )}
              </div>
            );
          })
        )}

        {streamingReplyText && (
          <div className="flex flex-col items-start">
            <div
              data-testid="hey-sovra-panel-streaming-reply"
              className="max-w-[88%] rounded-[18px] rounded-bl-[6px] border border-border/65 bg-muted/65 px-3 py-2 text-[12.5px] leading-relaxed whitespace-pre-wrap text-foreground"
            >
              <p>
                {streamingReplyText}
                <span
                  aria-hidden="true"
                  className="ml-1 inline-block h-3 w-1.5 animate-pulse rounded-xs bg-sky-400/80 align-middle"
                />
              </p>
            </div>
          </div>
        )}

        {isListening && (
          <div
            data-testid="hey-sovra-listening-banner"
            className="flex max-w-full items-center gap-2 self-start rounded-2xl border border-border/80 bg-muted/70 px-3 py-1.5 text-[11.5px] text-foreground"
          >
            <span
              data-testid="hey-sovra-panel-voice-pulse"
              aria-hidden="true"
              className="flex shrink-0 items-center gap-[2.5px] text-foreground/80"
            >
              {[0.58, 1, 0.82, 0.5].map((scale, bar) => (
                <span
                  key={bar}
                  className="w-[2.5px] rounded-full bg-current transition-[height] duration-75"
                  style={{
                    height: `${Math.max(5, Math.round((6 + Math.min(1, audioLevel) * 12) * scale))}px`,
                  }}
                />
              ))}
            </span>
            <span
              data-testid="hey-sovra-panel-interim-transcript"
              className="line-clamp-3 break-words"
            >
              {interimTranscript
                ? interimTranscript
                : isRecording
                  ? 'Dinliyorum… sessizleşince gönderirim'
                  : 'Dinliyorum… konuşabilirsin'}
            </span>
          </div>
        )}

        {isThinking && !isListening && !streamingReplyText && (
          <div className="flex items-center gap-2 self-start rounded-2xl border border-border/65 bg-muted/60 px-3 py-1.5 text-[11.5px] text-muted-foreground">
            <span aria-hidden="true" className="flex items-center gap-1">
              {[0, 1, 2].map((dot) => (
                <span
                  key={dot}
                  className="hey-sovra-thinking-dot size-1.5 rounded-full bg-current"
                  style={{ animationDelay: `${dot * 160}ms` }}
                />
              ))}
            </span>
            <span>Sovra düşünüyor…</span>
          </div>
        )}

        {visibleError && (
          <div
            role="alert"
            className="flex items-start justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-800 dark:text-amber-200"
          >
            <span className="leading-snug">{visibleError}</span>
            <button
              type="button"
              aria-label="Uyarıyı kapat"
              onClick={onDismissError}
              className="shrink-0 opacity-70 hover:opacity-100"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}
        </div>
      )}

      {/* Satır içi güvenlik onayı ve bekleyen ajan izinleri */}
      {(pendingConfirmation || pendingPermissions.length > 0) && (
        <div className="hey-sovra-panel-action-tray flex max-h-40 flex-col gap-1.5 overflow-y-auto border-t border-border/60 bg-background/65 px-3 py-2 backdrop-blur-md">
          {pendingConfirmation && (
            <div
              data-testid="hey-sovra-panel-confirmation-card"
              className="hey-sovra-glass-card flex flex-col gap-2 rounded-xl border border-border/80 bg-card/85 px-2.5 py-2"
            >
              <div className="min-w-0">
                <span className="block text-[9.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Onay gerekiyor
                </span>
                <p className="mt-0.5 text-[11.5px] leading-snug text-foreground">
                  {pendingConfirmation.summary}
                </p>
              </div>
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  data-testid="hey-sovra-panel-confirm-cancel"
                  disabled={confirmationDisabled}
                  onClick={() => onResolveConfirmation?.(pendingConfirmation.id, false)}
                  className="rounded-lg border border-border/80 bg-background/70 px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground disabled:opacity-45"
                >
                  İptal
                </button>
                <button
                  type="button"
                  data-testid="hey-sovra-panel-confirm-approve"
                  disabled={confirmationDisabled}
                  onClick={() => onResolveConfirmation?.(pendingConfirmation.id, true)}
                  className="rounded-lg bg-foreground px-2.5 py-1 text-[11px] font-semibold text-background transition-opacity hover:opacity-90 disabled:opacity-45"
                >
                  Onayla
                </button>
              </div>
            </div>
          )}

          {pendingPermissions.length > 0 && (
            <div
              data-testid="hey-sovra-panel-permissions"
              className="flex flex-col gap-1.5"
            >
              {pendingPermissions.map((permission) => {
                const isBusyPerm = Boolean(resolvingPermissionIds?.[permission.requestId]);
                return (
                  <div
                    key={permission.requestId}
                    data-testid="hey-sovra-panel-permission-item"
                    className="hey-sovra-glass-card flex items-center justify-between gap-2 rounded-xl border border-border/75 bg-card/80 px-2.5 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[11px] text-foreground">
                        <span className="font-semibold">{permission.projectName}</span>
                        <span className="text-muted-foreground"> · </span>
                        <span>{permission.title}</span>
                      </p>
                      {permission.detail && (
                        <p className="truncate text-[10px] text-muted-foreground">
                          {permission.detail}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        data-testid={`hey-sovra-panel-permission-deny-${permission.requestId}`}
                        disabled={isBusyPerm}
                        onClick={() => onResolvePermission?.(permission, false)}
                        className="rounded-lg border border-border/80 bg-background/70 px-2 py-1 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground disabled:opacity-45"
                      >
                        Reddet
                      </button>
                      <button
                        type="button"
                        data-testid={`hey-sovra-panel-permission-allow-${permission.requestId}`}
                        disabled={isBusyPerm}
                        onClick={() => onResolvePermission?.(permission, true)}
                        className="rounded-lg bg-foreground px-2 py-1 text-[10.5px] font-semibold text-background transition-opacity hover:opacity-90 disabled:opacity-45"
                      >
                        İzin Ver
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Alt giriş ve büyük mikrofon çubuğu */}
      <footer className="border-t border-border/70 bg-background/55 px-3 py-2.5">
        {attachments.length > 0 && (
          <div
            data-testid="hey-sovra-panel-attachments"
            className="mb-2 flex flex-wrap gap-1.5"
          >
            {attachments.map((attachment, index) => {
              const chip = formatAttachmentChip(attachment);
              return (
                <span
                  key={`${attachment.kind}-${index}`}
                  data-testid={`hey-sovra-panel-attachment-${attachment.kind}`}
                  className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-border/80 bg-card/85 py-0.5 pr-1 pl-2 text-[10.5px] text-foreground"
                >
                  {attachment.kind === 'clipboard' ? (
                    <Clipboard className="size-3 shrink-0 text-muted-foreground" />
                  ) : (
                    <Monitor className="size-3 shrink-0 text-muted-foreground" />
                  )}
                  <span className="shrink-0 font-medium">{chip.title}</span>
                  {chip.preview && (
                    <span className="truncate text-muted-foreground">{chip.preview}</span>
                  )}
                  <button
                    type="button"
                    aria-label={`${chip.title} ekini kaldır`}
                    onClick={() => onRemoveAttachment?.(index)}
                    className="flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground"
                  >
                    <X className="size-2.5" />
                  </button>
                </span>
              );
            })}
          </div>
        )}

        <div className="flex items-end gap-1.5">
          <div className="flex min-h-[40px] flex-1 items-center gap-1 rounded-2xl border border-border/80 bg-card/85 py-1 pr-3 pl-1.5 focus-within:border-sky-300/65">
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                data-testid="hey-sovra-panel-capture-screen"
                aria-label="Ekranı Göster"
                title="Ekranı Göster"
                disabled={capturingKind !== null || state.busy}
                onClick={() => onCaptureScreen?.()}
                className={cn(
                  'flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground disabled:opacity-40',
                  hasScreenAttachment && 'bg-muted text-foreground'
                )}
              >
                <Monitor className="size-3.5" />
              </button>
              <button
                type="button"
                data-testid="hey-sovra-panel-read-clipboard"
                aria-label="Panoyu Ekle"
                title="Panoyu Ekle"
                disabled={capturingKind !== null || state.busy}
                onClick={() => onReadClipboard?.()}
                className={cn(
                  'flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground disabled:opacity-40',
                  hasClipboardAttachment && 'bg-muted text-foreground'
                )}
              >
                <Clipboard className="size-3.5" />
              </button>
            </div>
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              onChange={(event) => {
                const nextVal = event.target.value;
                setDraft(nextVal);
                onDraftChange?.(nextVal);
              }}
              onKeyDown={handleKeyDown}
              placeholder="Bir şey sor ya da bir projeden iş iste…"
              aria-label="Hey Sovra mesaj kutusu"
              className="max-h-24 w-full resize-none bg-transparent text-[12.5px] leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
          </div>

          {/* Büyük dokunması keyifli mikrofon tuşu (konuşurken anında söz kesmeyi destekler) */}
          <button
            type="button"
            data-testid="hey-sovra-mic-button"
            data-barge-in={isSpeaking && !isListening ? 'true' : 'false'}
            aria-label={
              isRecording
                ? 'Kaydı durdur ve gönder'
                : isListening
                  ? 'Dinlemeyi iptal et'
                  : isSpeaking
                    ? 'Sözünü kes / Konuş'
                    : 'Sesli konuş'
            }
            aria-pressed={isListening}
            title={
              isRecording
                ? 'Bitir ve gönder'
                : isListening
                  ? 'Dinlemeyi durdur'
                  : isSpeaking
                    ? 'Sözünü kes / Konuş'
                    : 'Mikrofonla konuş'
            }
            onClick={onToggleMic}
            className={cn(
              'relative flex size-10 shrink-0 items-center justify-center rounded-full border transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60',
              isListening
                ? 'border-sky-300 bg-sky-400/20 text-sky-700 dark:text-sky-100'
                : isSpeaking
                  ? 'border-foreground/35 bg-muted text-foreground ring-2 ring-foreground/10 hover:bg-muted/90'
                  : 'border-border/80 bg-card text-foreground hover:border-sky-300/60 hover:bg-muted/70'
            )}
          >
            {isListening && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-full border border-sky-300/75 bg-sky-300/15 transition-transform duration-75"
                style={{ transform: `scale(${1 + Math.min(0.45, audioLevel * 0.55)})` }}
              />
            )}
            {isListening ? (
              <Square className="relative z-10 size-3.5 fill-current" />
            ) : (
              <Mic className="relative z-10 size-4" />
            )}
          </button>

          {/* Gönder tuşu */}
          <button
            type="button"
            data-testid="hey-sovra-send-button"
            aria-label="Gönder"
            title="Gönder"
            disabled={!canSend}
            onClick={submitDraft}
            className={cn(
              'flex size-10 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60',
              canSend
                ? 'bg-foreground text-background hover:opacity-90'
                : 'border border-border/70 bg-muted/60 text-muted-foreground opacity-55'
            )}
          >
            <ArrowUp className="size-4" />
          </button>
        </div>
      </footer>
    </section>
  );
}
