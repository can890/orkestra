import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import sovraIcon from '@/assets/sovra-icon.png';
import {
  cancelHeySovraNativeInAppListen,
  clearHeySovraHistory,
  createReplyAudioPlayer,
  describeHeySovraNativeState,
  EMPTY_HEY_SOVRA_STATE,
  fetchHeySovraState,
  isHeySovraNativeAvailable,
  isHeySovraNativeInAppListenAvailable,
  readHeySovraNativeStatus,
  requestHeySovraBatteryExemption,
  requestHeySovraOverlayPermission,
  selectHeySovraConversation,
  sendHeySovraMessage,
  sendHeySovraVoiceClip,
  setHeySovraNativeEnabled,
  startHeySovraNativeInAppListen,
  startInAppVoiceRecording,
  startNewHeySovraConversation,
  stopHeySovraNativeInAppListen,
  subscribeHeySovraEvents,
  subscribeHeySovraNativeEvents,
  subscribeHeySovraNativeInAppEvents,
  subscribeHeySovraOpenIntents,
  syncHeySovraNativeHosts,
  updateHeySovraSettings,
  type HeySovraConnection,
  type HeySovraDispatchPermissionMode,
  type HeySovraNativeStatus,
  type HeySovraSettingsPatch,
  type HeySovraState,
  type InAppVoiceRecorder,
  type ReplyAudioPlayer,
} from '@/core/hey-sovra';
import { triggerHaptic } from '@/core/native-bridge';
import type { PairingRecord } from '@/core/pairing-store';
import { describeCallError } from '@/core/wire-client';
import {
  ArrowUpIcon,
  HistoryIcon,
  MicIcon,
  RotateCcwIcon,
  SquareStopIcon,
  VolumeIcon,
  XIcon,
} from './icons';
import { pushOverlayBack } from './overlay-back';

const DISPATCH_PERMISSION_LABELS: Record<HeySovraDispatchPermissionMode, string> = {
  default: 'Manuel onay',
  acceptEdits: 'Düzenlemeleri onayla',
  plan: 'Plan',
  auto: 'Otomatik',
  bypass: 'İzinleri atla',
};

const BUSY_SAFETY_TIMEOUT_MS = 32_000;
const NATIVE_MIC_START_TIMEOUT_MS = 4_500;

export const HEY_SOVRA_MOBILE_DOCK_STORAGE_KEY = 'hey-sovra-mobile-dock-v2';
export const HEY_SOVRA_MOBILE_ORB_SIZE = 48;
export const HEY_SOVRA_MOBILE_PEEK_RATIO = 0.42;
export const HEY_SOVRA_MOBILE_REVEAL_GAP = 10;
export const HEY_SOVRA_MOBILE_DRAG_THRESHOLD_PX = 8;

export const MOBILE_ORB_SNAP_TRANSITION = 'transform 360ms cubic-bezier(0.22, 1, 0.36, 1)';
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const MOBILE_ORB_TOP_SAFE_MARGIN = 72;
const MOBILE_ORB_BOTTOM_SAFE_MARGIN = 92;
const MOBILE_ORB_CHAT_BOTTOM_SAFE_MARGIN = 132;

export type MobileDockEdge = 'left' | 'right';

export type MobileDockPosition = {
  edge: MobileDockEdge;
  ratioY: number;
};

export type MobileViewport = {
  width: number;
  height: number;
};

export const DEFAULT_MOBILE_DOCK_POSITION: MobileDockPosition = {
  edge: 'right',
  ratioY: 0.72,
};

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export function loadMobileDockPosition(): MobileDockPosition {
  if (typeof window === 'undefined') return DEFAULT_MOBILE_DOCK_POSITION;
  try {
    const raw = window.localStorage.getItem(HEY_SOVRA_MOBILE_DOCK_STORAGE_KEY);
    if (!raw) return DEFAULT_MOBILE_DOCK_POSITION;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return DEFAULT_MOBILE_DOCK_POSITION;
    const record = parsed as Record<string, unknown>;
    const edge: MobileDockEdge = record['edge'] === 'left' ? 'left' : 'right';
    const ratioRaw = record['ratioY'];
    const ratioY =
      typeof ratioRaw === 'number' && Number.isFinite(ratioRaw)
        ? clamp(ratioRaw, 0.08, 0.92)
        : DEFAULT_MOBILE_DOCK_POSITION.ratioY;
    return { edge, ratioY };
  } catch {
    return DEFAULT_MOBILE_DOCK_POSITION;
  }
}

export function saveMobileDockPosition(position: MobileDockPosition): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(HEY_SOVRA_MOBILE_DOCK_STORAGE_KEY, JSON.stringify(position));
  } catch {
    // Depolama kısıtlıysa sessizce yoksay.
  }
}

export function resolveMobileOrbCoords(options: {
  position: MobileDockPosition;
  viewport: MobileViewport;
  inChat: boolean;
  revealed: boolean;
}): { x: number; y: number } {
  const { position, viewport, inChat, revealed } = options;
  const size = HEY_SOVRA_MOBILE_ORB_SIZE;
  const peekOffset = Math.round(size * HEY_SOVRA_MOBILE_PEEK_RATIO);
  const bottomSafe = inChat ? MOBILE_ORB_CHAT_BOTTOM_SAFE_MARGIN : MOBILE_ORB_BOTTOM_SAFE_MARGIN;
  const minY = MOBILE_ORB_TOP_SAFE_MARGIN;
  const maxY = Math.max(minY, viewport.height - bottomSafe - size);
  const y = Math.round(clamp(position.ratioY * viewport.height - size / 2, minY, maxY));

  const x =
    position.edge === 'left'
      ? revealed
        ? HEY_SOVRA_MOBILE_REVEAL_GAP
        : -peekOffset
      : revealed
        ? Math.max(HEY_SOVRA_MOBILE_REVEAL_GAP, viewport.width - size - HEY_SOVRA_MOBILE_REVEAL_GAP)
        : viewport.width - size + peekOffset;

  return { x: Math.round(x), y };
}

export function snapMobileOrbToNearestEdge(options: {
  centerX: number;
  centerY: number;
  viewport: MobileViewport;
  inChat: boolean;
}): MobileDockPosition {
  const { centerX, centerY, viewport, inChat } = options;
  const size = HEY_SOVRA_MOBILE_ORB_SIZE;
  const half = size / 2;
  const distLeft = Math.max(0, centerX);
  const distRight = Math.max(0, viewport.width - centerX);
  const edge: MobileDockEdge = distLeft <= distRight ? 'left' : 'right';

  const bottomSafe = inChat ? MOBILE_ORB_CHAT_BOTTOM_SAFE_MARGIN : MOBILE_ORB_BOTTOM_SAFE_MARGIN;
  const minCenterY = MOBILE_ORB_TOP_SAFE_MARGIN + half;
  const maxCenterY = Math.max(minCenterY, viewport.height - bottomSafe - half);
  const clampedCenterY = clamp(centerY, minCenterY, maxCenterY);
  const ratioY = clamp(clampedCenterY / Math.max(1, viewport.height), 0.08, 0.92);

  return { edge, ratioY };
}

function readViewport(): MobileViewport {
  if (typeof window === 'undefined') {
    return { width: 390, height: 844 };
  }
  return {
    width: window.innerWidth || 390,
    height: window.innerHeight || 844,
  };
}

function formatRelativeTimeTr(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 45) return 'az önce';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} dk önce`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} sa önce`;
  return '1 gün önce';
}

type HeySovraAssistantProps = {
  connection: HeySovraConnection;
  hosts: readonly PairingRecord[];
  connected: boolean;
  inChat: boolean;
  onOpenConversation: (conversationId: string, projectId?: string) => void;
};

export function HeySovraOrb(props: {
  inChat: boolean;
  listening: boolean;
  thinking: boolean;
  speaking: boolean;
  wakeArmed: boolean;
  offline: boolean;
  onOpen: () => void;
}) {
  const [dockPosition, setDockPosition] = useState<MobileDockPosition>(() =>
    loadMobileDockPosition()
  );
  const [viewport, setViewport] = useState<MobileViewport>(() => readViewport());
  const [dragging, setDragging] = useState(false);

  const orbElRef = useRef<HTMLButtonElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  } | null>(null);
  const windowListenersRef = useRef<{
    move: (event: globalThis.PointerEvent) => void;
    up: (event: globalThis.PointerEvent) => void;
    cancel: (event: globalThis.PointerEvent) => void;
  } | null>(null);
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const inChatRef = useRef(props.inChat);
  inChatRef.current = props.inChat;
  const onOpenRef = useRef(props.onOpen);
  onOpenRef.current = props.onOpen;
  const lastPointerOpenRef = useRef(0);
  const lastDragEndRef = useRef(0);

  const isActive = props.listening || props.thinking || props.speaking;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const revealed = isActive || dragging;

  const snapped = resolveMobileOrbCoords({
    position: dockPosition,
    viewport,
    inChat: props.inChat,
    revealed,
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewport(readViewport());
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
    };
  }, []);

  const detachWindowListeners = useCallback(() => {
    if (typeof window === 'undefined') return;
    const listeners = windowListenersRef.current;
    if (!listeners) return;
    window.removeEventListener('pointermove', listeners.move);
    window.removeEventListener('pointerup', listeners.up);
    window.removeEventListener('pointercancel', listeners.cancel);
    windowListenersRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      detachWindowListeners();
      dragRef.current = null;
    };
  }, [detachWindowListeners]);

  // Normal yerleşim, ekran boyutu ve aktif durum değişimlerinde konumu DOM üzerinde yönet.
  // Sürükleme aktifken doğrudan DOM mutasyonunu asla ezme.
  useIsomorphicLayoutEffect(() => {
    const orbEl = orbElRef.current;
    if (!orbEl) return;
    if (dragging || dragRef.current?.moved) return;
    const nextTransform = `translate3d(${snapped.x}px, ${snapped.y}px, 0)`;
    if (orbEl.style.transition !== MOBILE_ORB_SNAP_TRANSITION) {
      orbEl.style.transition = MOBILE_ORB_SNAP_TRANSITION;
    }
    if (orbEl.style.transform !== nextTransform) {
      orbEl.style.transform = nextTransform;
    }
  }, [dragging, snapped.x, snapped.y]);

  const applyPointerMove = useCallback((pointerId: number, clientX: number, clientY: number) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== pointerId) return;
    const dx = clientX - drag.startX;
    const dy = clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < HEY_SOVRA_MOBILE_DRAG_THRESHOLD_PX) return;

    const currentViewport = viewportRef.current;
    const size = HEY_SOVRA_MOBILE_ORB_SIZE;
    const nextX = clamp(clientX - size / 2, 6, currentViewport.width - size - 6);
    const nextY = clamp(
      clientY - size / 2,
      MOBILE_ORB_TOP_SAFE_MARGIN - 20,
      currentViewport.height - size - 16
    );

    if (drag.moved && drag.lastX === nextX && drag.lastY === nextY) return;

    const firstMove = !drag.moved;
    drag.moved = true;
    drag.lastX = nextX;
    drag.lastY = nextY;

    const orbEl = orbElRef.current;
    if (orbEl) {
      orbEl.style.transition = 'none';
      orbEl.style.transform = `translate3d(${nextX}px, ${nextY}px, 0) scale(1.05)`;
    }

    if (firstMove && !draggingRef.current) {
      draggingRef.current = true;
      setDragging(true);
    }
  }, []);

  const finishPointer = useCallback(
    (pointerId: number, cancelled = false, captureTarget?: HTMLButtonElement | null) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== pointerId) return;
      const wasMoved = drag.moved;
      const finalX = drag.lastX;
      const finalY = drag.lastY;
      dragRef.current = null;
      detachWindowListeners();

      const targetEl = captureTarget ?? orbElRef.current;
      try {
        targetEl?.releasePointerCapture(pointerId);
      } catch {
        // yoksay
      }

      if (wasMoved) {
        lastDragEndRef.current = Date.now();
        const currentViewport = viewportRef.current;
        const half = HEY_SOVRA_MOBILE_ORB_SIZE / 2;
        const nextPosition = snapMobileOrbToNearestEdge({
          centerX: finalX + half,
          centerY: finalY + half,
          viewport: currentViewport,
          inChat: inChatRef.current,
        });
        const targetCoords = resolveMobileOrbCoords({
          position: nextPosition,
          viewport: currentViewport,
          inChat: inChatRef.current,
          revealed: isActiveRef.current,
        });

        const orbEl = orbElRef.current;
        if (orbEl) {
          orbEl.style.transition = 'none';
          orbEl.style.transform = `translate3d(${finalX}px, ${finalY}px, 0) scale(1.05)`;
          void orbEl.offsetWidth;
          orbEl.style.transition = MOBILE_ORB_SNAP_TRANSITION;
          orbEl.style.transform = `translate3d(${targetCoords.x}px, ${targetCoords.y}px, 0)`;
        }

        draggingRef.current = false;
        setDragging(false);
        setDockPosition(nextPosition);
        saveMobileDockPosition(nextPosition);
        triggerHaptic('light');
        return;
      }

      if (draggingRef.current) {
        draggingRef.current = false;
        setDragging(false);
      }

      if (!cancelled) {
        lastPointerOpenRef.current = Date.now();
        triggerHaptic('light');
        onOpenRef.current();
      }
    },
    [detachWindowListeners]
  );

  const attachWindowListeners = useCallback(() => {
    if (typeof window === 'undefined') return;
    detachWindowListeners();
    const move = (event: globalThis.PointerEvent) => {
      applyPointerMove(event.pointerId, event.clientX, event.clientY);
    };
    const up = (event: globalThis.PointerEvent) => {
      finishPointer(event.pointerId, false);
    };
    const cancel = (event: globalThis.PointerEvent) => {
      finishPointer(event.pointerId, true);
    };
    windowListenersRef.current = { move, up, cancel };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  }, [applyPointerMove, detachWindowListeners, finishPointer]);

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: snapped.x,
      originY: snapped.y,
      lastX: snapped.x,
      lastY: snapped.y,
      moved: false,
    };
    attachWindowListeners();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Sentetik test olaylarında pointer capture desteklenmeyebilir.
    }
  };

  const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    applyPointerMove(event.pointerId, event.clientX, event.clientY);
  };

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (draggingRef.current || dragRef.current?.moved) return;
    if (lastDragEndRef.current > Date.now() - 250) return;
    if (event.detail > 0 && lastPointerOpenRef.current > Date.now() - 120) return;
    triggerHaptic('light');
    props.onOpen();
  };

  const classes = [
    'hey-sovra-orb',
    props.inChat ? 'is-in-chat' : '',
    isActive ? 'is-active' : '',
    props.listening ? 'is-listening' : '',
    props.thinking ? 'is-thinking' : '',
    props.speaking ? 'is-speaking' : '',
    dragging ? 'is-dragging' : '',
    props.offline ? 'is-offline' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      ref={orbElRef}
      type="button"
      className={classes}
      data-dock-edge={dockPosition.edge}
      data-peek-state={revealed ? 'expanded' : 'peek'}
      aria-label="Hey Sovra sesli asistanı aç"
      style={{
        width: `${HEY_SOVRA_MOBILE_ORB_SIZE}px`,
        height: `${HEY_SOVRA_MOBILE_ORB_SIZE}px`,
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishPointer(event.pointerId, false, event.currentTarget)}
      onPointerCancel={(event) => finishPointer(event.pointerId, true, event.currentTarget)}
      onClick={handleClick}
    >
      {isActive ? <span className="hey-sovra-orb-ring" aria-hidden="true" /> : null}
      <span className="hey-sovra-orb-logo-frame">
        <img
          src={sovraIcon}
          alt=""
          draggable={false}
          className="hey-sovra-orb-logo"
        />
      </span>
      {props.wakeArmed ? <span className="hey-sovra-orb-dot" aria-hidden="true" /> : null}
    </button>
  );
}

export function HeySovraAssistant(props: HeySovraAssistantProps) {
  const { connection, hosts, connected, inChat, onOpenConversation } = props;
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'chat' | 'history'>('chat');
  const [dispatchConfigOpen, setDispatchConfigOpen] = useState(false);
  const [state, setState] = useState<HeySovraState>(EMPTY_HEY_SOVRA_STATE);
  const [nativeStatus, setNativeStatus] = useState<HeySovraNativeStatus>(() =>
    readHeySovraNativeStatus()
  );
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<InAppVoiceRecorder | null>(null);
  const playerRef = useRef<ReplyAudioPlayer | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const lastPlayedIdRef = useRef<string | null>(null);
  const nativeMicStartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingAudioFallbackRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    messageId: string;
    fallbackText: string;
  } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const viewRef = useRef(view);
  viewRef.current = view;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const recordingRef = useRef(recording);
  recordingRef.current = recording;
  const autoSpeakRef = useRef(state.settings.autoSpeakReplies);
  autoSpeakRef.current = state.settings.autoSpeakReplies;
  const announceTaskCompletionsRef = useRef(state.settings.announceTaskCompletions);
  announceTaskCompletionsRef.current = state.settings.announceTaskCompletions;
  const nativeRunningRef = useRef(nativeStatus.running);
  nativeRunningRef.current = nativeStatus.running;
  const nativeStateRef = useRef(nativeStatus.state);
  nativeStateRef.current = nativeStatus.state;
  const lastNativeWakeAudioAtRef = useRef(0);
  const closingAudioMessageIdRef = useRef<string | null>(null);
  const onOpenConversationRef = useRef(onOpenConversation);
  onOpenConversationRef.current = onOpenConversation;

  const clearNativeMicStartTimer = useCallback(() => {
    if (nativeMicStartTimerRef.current) {
      clearTimeout(nativeMicStartTimerRef.current);
      nativeMicStartTimerRef.current = null;
    }
  }, []);

  const clearPendingAudioFallback = useCallback(() => {
    const pending = pendingAudioFallbackRef.current;
    if (pending) {
      clearTimeout(pending.timer);
      pendingAudioFallbackRef.current = null;
    }
  }, []);

  const playReplyAudioOnce = useCallback(
    (
      messageId: string | undefined,
      options: {
        audioBase64?: string;
        audioMimeType?: string;
        fallbackText?: string;
        allowWhenClosed?: boolean;
      }
    ) => {
      if (!autoSpeakRef.current) return;
      if (messageId && lastPlayedIdRef.current === messageId) return;
      if (options.audioBase64) {
        clearPendingAudioFallback();
        if (messageId) lastPlayedIdRef.current = messageId;
        playerRef.current?.play({
          audioBase64: options.audioBase64,
          audioMimeType: options.audioMimeType,
          fallbackText: options.fallbackText,
        });
        return;
      }
      const fallbackText = options.fallbackText?.trim();
      if (!fallbackText) return;
      // Metin hemen geldiğinde masaüstü ~0.4 sn içinde `type: 'audio'` olayıyla ses yollayacak;
      // hemen yerel TTS'e düşmek yerine kısa bir bekleme penceresiyle gerçek sesi bekle.
      clearPendingAudioFallback();
      const targetId = messageId || `fallback_${Date.now()}`;
      const allowWhenClosed = options.allowWhenClosed === true;
      const timer = setTimeout(() => {
        pendingAudioFallbackRef.current = null;
        if (!autoSpeakRef.current || (!openRef.current && !allowWhenClosed)) return;
        if (lastPlayedIdRef.current === targetId) return;
        lastPlayedIdRef.current = targetId;
        playerRef.current?.play({ fallbackText });
      }, 2_500);
      pendingAudioFallbackRef.current = { timer, messageId: targetId, fallbackText };
    },
    [clearPendingAudioFallback]
  );

  const closeEndedSession = useCallback((messageId?: string) => {
    if (messageId) {
      closingAudioMessageIdRef.current = messageId;
    }
    setView('chat');
    setOpen(false);
  }, []);

  useEffect(() => {
    const player = createReplyAudioPlayer(setSpeaking);
    playerRef.current = player;
    return () => {
      clearPendingAudioFallback();
      player.stop();
      playerRef.current = null;
    };
  }, [clearPendingAudioFallback]);

  // Android geri tuşuyla önce geçmişten sohbete dön, sonra çekmeceyi kapat.
  useEffect(() => {
    if (!open) return;
    return pushOverlayBack(() => {
      if (viewRef.current === 'history') {
        setView('chat');
        return;
      }
      setOpen(false);
    });
  }, [open]);

  // Eşleşmiş bilgisayar listesini Android arka plan Hey Sovra deposuna eşitle.
  useEffect(() => {
    if (!isHeySovraNativeAvailable() || hosts.length === 0) return;
    syncHeySovraNativeHosts(hosts);
  }, [hosts]);

  const loadState = useCallback(async () => {
    if (!connectedRef.current) return;
    try {
      const next = await fetchHeySovraState(connectionRef.current);
      setState(next);
      if (!next.busy) {
        setNativeStatus(readHeySovraNativeStatus());
      }
    } catch {
      // Masaüstü henüz güncel değilse sessizce geç; kullanıcı işlem yaparken bildirilir.
    }
  }, []);

  const loadStateRef = useRef(loadState);
  loadStateRef.current = loadState;

  // Native durum olaylarını, bildirimden açılış niyetlerini ve arka plandan dönüşü dinle.
  useEffect(() => {
    const refreshNative = () => setNativeStatus(readHeySovraNativeStatus());
    const handleResume = () => {
      refreshNative();
      void loadStateRef.current();
    };
    refreshNative();
    const unsubNative = subscribeHeySovraNativeEvents((nextStatus, raw) => {
      const prevState = nativeStateRef.current;
      nativeStateRef.current = nextStatus.state;
      setNativeStatus(nextStatus);
      const rawType = typeof raw['type'] === 'string' ? raw['type'] : '';
      if (nextStatus.state === 'speaking' || rawType === 'reply') {
        lastNativeWakeAudioAtRef.current = Date.now();
      }
      if (raw['sessionEnded'] === true) {
        setView('chat');
        setOpen(false);
      } else {
        const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
        if (isVisible && nextStatus.state === 'wake' && prevState !== 'wake') {
          setView('chat');
          setOpen(true);
        }
      }
      if (rawType === 'reply') {
        void loadStateRef.current();
      }
    });
    const unsubOpen = subscribeHeySovraOpenIntents((detail) => {
      if (detail.conversationId) {
        onOpenConversationRef.current(detail.conversationId);
        return;
      }
      setView('chat');
      setOpen(true);
    });
    window.addEventListener('sovra:resume', handleResume);
    return () => {
      unsubNative();
      unsubOpen();
      window.removeEventListener('sovra:resume', handleResume);
    };
  }, []);

  // Bağlantı koptuğunda yerel `busy` takılı kalmasın.
  useEffect(() => {
    if (connected) return;
    if (busyRef.current) {
      setBusy(false);
      setError('Bağlantı kesildi, yeniden bağlanınca tekrar dene.');
    }
    setState((prev) => (prev.busy ? { ...prev, busy: false } : prev));
  }, [connected]);

  // Yerel `busy` için son çare 32 sn donma koruması.
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => {
      setBusy(false);
      setError('Yanıt zaman aşımına uğradı, tekrar dene.');
      setNativeStatus(readHeySovraNativeStatus());
      void loadStateRef.current();
    }, BUSY_SAFETY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [busy]);

  // Yerel `thinking` durumu arka plandan dönüşte bayat kalırsa tazele.
  useEffect(() => {
    if (!nativeStatus.running || nativeStatus.state !== 'thinking' || busy || state.busy) return;
    const timer = setTimeout(() => {
      setNativeStatus(readHeySovraNativeStatus());
    }, 2_500);
    return () => clearTimeout(timer);
  }, [nativeStatus.running, nativeStatus.state, busy, state.busy]);

  const sendCapturedVoiceClip = useCallback(
    async (pcm16Base64: string, sampleRate: number) => {
      if (!connectedRef.current) {
        setError('Masaüstü bağlı değil.');
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const res = await sendHeySovraVoiceClip(connectionRef.current, {
          pcm16Base64,
          sampleRate,
          mode: 'command',
          source: 'mobile',
          includeAudio: autoSpeakRef.current,
        });
        setState(res.state);
        if (!res.state.busy) {
          setNativeStatus(readHeySovraNativeStatus());
        }
        if (!res.transcript.trim() && !res.reply) {
          setError('Sesin tam anlaşılamadı, tekrar dener misin?');
          return;
        }
        if (autoSpeakRef.current && (res.audioBase64 || res.reply)) {
          const lastAssistant = [...res.state.messages]
            .reverse()
            .find((item) => item.role === 'assistant');
          const messageId = res.replyMessageId || lastAssistant?.id;
          playReplyAudioOnce(messageId, {
            audioBase64: res.audioBase64,
            audioMimeType: res.audioMimeType,
            fallbackText: res.reply,
            ...(res.sessionEnded ? { allowWhenClosed: true } : {}),
          });
          if (res.sessionEnded) {
            closeEndedSession(messageId);
          }
        } else if (res.sessionEnded) {
          closeEndedSession(res.replyMessageId);
        }
      } catch (err) {
        setError(describeCallError(err));
      } finally {
        setBusy(false);
      }
    },
    [playReplyAudioOnce, closeEndedSession]
  );

  const sendCapturedVoiceClipRef = useRef(sendCapturedVoiceClip);
  sendCapturedVoiceClipRef.current = sendCapturedVoiceClip;

  // Android yerel uygulama içi mikrofon olaylarını dinle.
  useEffect(() => {
    if (!isHeySovraNativeAvailable()) return;
    return subscribeHeySovraNativeInAppEvents((event) => {
      clearNativeMicStartTimer();
      switch (event.type) {
        case 'inapp-started':
          setRecording(true);
          setError(null);
          setMicLevel(0);
          break;
        case 'inapp-level':
          setMicLevel(event.level);
          break;
        case 'inapp-captured':
          setRecording(false);
          setMicLevel(0);
          void sendCapturedVoiceClipRef.current(event.pcm16Base64, event.sampleRate);
          break;
        case 'inapp-empty':
          setRecording(false);
          setMicLevel(0);
          setError(event.message || 'Konuşma algılanamadı, tekrar dene.');
          break;
        case 'inapp-cancelled':
          setRecording(false);
          setMicLevel(0);
          break;
        case 'inapp-error':
          setRecording(false);
          setMicLevel(0);
          setError(event.error || 'Mikrofon erişimi açılamadı.');
          break;
      }
    });
  }, [clearNativeMicStartTimer]);

  // Çekmece kapanırken veya bileşen ayrılırken aktif ses kaydını temizce iptal et.
  useEffect(() => {
    if (open) return;
    setView('chat');
    clearNativeMicStartTimer();
    if (recorderRef.current) {
      recorderRef.current.cancel();
      recorderRef.current = null;
    }
    if (recordingRef.current && isHeySovraNativeInAppListenAvailable()) {
      cancelHeySovraNativeInAppListen();
    }
    if (recordingRef.current) {
      setRecording(false);
      setMicLevel(0);
    }
  }, [open, clearNativeMicStartTimer]);

  useEffect(() => {
    return () => {
      clearNativeMicStartTimer();
      if (recorderRef.current) {
        recorderRef.current.cancel();
        recorderRef.current = null;
      }
      if (recordingRef.current && isHeySovraNativeInAppListenAvailable()) {
        cancelHeySovraNativeInAppListen();
      }
    };
  }, [clearNativeMicStartTimer]);

  // Bağlıyken ilk durumu yükle ve canlı heySovra.events akışına abone ol (yalnızca mobil kanal!).
  useEffect(() => {
    if (!connected) return;
    void loadState();
    return subscribeHeySovraEvents(
      connection,
      (event) => {
        if (event.channel && event.channel !== 'mobile') return;
        if (event.type === 'audio') {
          const targetId = event.messageId;
          const audioBase64 = event.audioBase64;
          const audioMimeType = event.audioMimeType;
          const isAnnouncement = event.announcement === true;
          const announcementText = event.announcementText?.trim();
          if (event.state) {
            setState(event.state);
          } else if (targetId && audioBase64) {
            setState((prev) => ({
              ...prev,
              messages: prev.messages.map((msg) =>
                msg.id === targetId
                  ? {
                      ...msg,
                      audioBase64,
                      ...(audioMimeType ? { audioMimeType } : {}),
                    }
                  : msg
              ),
            }));
          }
          if (isAnnouncement) {
            const hiddenWithNative =
              typeof document !== 'undefined' &&
              document.visibilityState === 'hidden' &&
              nativeRunningRef.current;
            if (!announceTaskCompletionsRef.current || hiddenWithNative) return;
            if (targetId && lastPlayedIdRef.current === targetId) return;
            if (audioBase64 || announcementText) {
              clearPendingAudioFallback();
              if (targetId) lastPlayedIdRef.current = targetId;
              playerRef.current?.play({
                ...(audioBase64 ? { audioBase64 } : {}),
                ...(audioMimeType ? { audioMimeType } : {}),
                ...(announcementText ? { fallbackText: announcementText } : {}),
              });
            }
            return;
          }
          const nativeHandlingAudio =
            nativeStateRef.current === 'speaking' ||
            Date.now() - lastNativeWakeAudioAtRef.current < 4_000;
          const allowClosedPlayback =
            event.sessionEnded === true ||
            (Boolean(targetId) && closingAudioMessageIdRef.current === targetId);
          if (
            audioBase64 &&
            autoSpeakRef.current &&
            (openRef.current || allowClosedPlayback) &&
            !nativeHandlingAudio
          ) {
            if (targetId && lastPlayedIdRef.current === targetId) return;
            clearPendingAudioFallback();
            if (targetId) {
              lastPlayedIdRef.current = targetId;
              if (closingAudioMessageIdRef.current === targetId) {
                closingAudioMessageIdRef.current = null;
              }
            }
            playerRef.current?.play({
              audioBase64,
              audioMimeType,
            });
          } else if (!audioBase64 && targetId) {
            const pending = pendingAudioFallbackRef.current;
            if (
              pending &&
              pending.messageId === targetId &&
              autoSpeakRef.current &&
              (openRef.current || allowClosedPlayback) &&
              !nativeHandlingAudio
            ) {
              clearPendingAudioFallback();
              if (lastPlayedIdRef.current !== targetId) {
                lastPlayedIdRef.current = targetId;
                if (closingAudioMessageIdRef.current === targetId) {
                  closingAudioMessageIdRef.current = null;
                }
                playerRef.current?.play({ fallbackText: pending.fallbackText });
              }
            }
          }
          return;
        }
        if (event.state) {
          setState(event.state);
          if (!event.state.busy) {
            setNativeStatus(readHeySovraNativeStatus());
          }
        }
        if (event.type === 'wake' && event.autoListen) {
          setView('chat');
          setOpen(true);
        }
        const ended =
          event.sessionEnded === true || event.message?.intent === 'end_conversation';
        const isNativeWakeReply =
          event.message?.source === 'wake-mobile' ||
          nativeStateRef.current === 'speaking' ||
          Date.now() - lastNativeWakeAudioAtRef.current < 4_000;
        if (
          (event.type === 'reply' || event.type === 'task-dispatched') &&
          event.message &&
          autoSpeakRef.current &&
          (openRef.current || ended) &&
          !isNativeWakeReply
        ) {
          if (event.message.audioBase64) {
            playReplyAudioOnce(event.message.id, {
              audioBase64: event.message.audioBase64,
              audioMimeType: event.message.audioMimeType,
              fallbackText: event.message.text,
              ...(ended ? { allowWhenClosed: true } : {}),
            });
          }
        }
        if (event.type === 'reply' && ended) {
          closeEndedSession(event.message?.id);
        }
      },
      () => void loadState()
    );
  }, [connection, connected, loadState, clearPendingAudioFallback, playReplyAudioOnce, closeEndedSession]);

  useEffect(() => {
    if (!open) return;
    setNativeStatus(readHeySovraNativeStatus());
    if (connected) {
      void loadState();
    }
  }, [open, connected, loadState]);

  useEffect(() => {
    if (!open || view !== 'chat') return;
    listEndRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' });
  }, [open, view, state.messages.length, busy]);

  const handleSendText = useCallback(async () => {
    const text = draft.trim();
    if (!text || busy) return;
    if (!connected) {
      setError('Masaüstü bağlı değil; bağlantı kurulunca tekrar dene.');
      return;
    }
    const optimisticId = `optimistic_${Date.now()}`;
    setView('chat');
    setError(null);
    setDraft('');
    setBusy(true);
    setState((prev) => ({
      ...prev,
      messages: [
        ...prev.messages,
        {
          id: optimisticId,
          role: 'user',
          text,
          createdAt: Date.now(),
          source: 'mobile',
        },
      ],
    }));
    clearPendingAudioFallback();
    playerRef.current?.stop();
    try {
      const res = await sendHeySovraMessage(connection, {
        text,
        includeAudio: state.settings.autoSpeakReplies,
      });
      setState(res.state);
      if (!res.state.busy) {
        setNativeStatus(readHeySovraNativeStatus());
      }
      const ended = res.sessionEnded === true || res.message?.intent === 'end_conversation';
      if (state.settings.autoSpeakReplies && res.message) {
        playReplyAudioOnce(res.message.id, {
          audioBase64: res.message.audioBase64,
          audioMimeType: res.message.audioMimeType,
          fallbackText: res.message.text,
          ...(ended ? { allowWhenClosed: true } : {}),
        });
      }
      if (ended) {
        closeEndedSession(res.message?.id);
      }
    } catch (err) {
      setState((prev) => ({
        ...prev,
        messages: prev.messages.filter((item) => item.id !== optimisticId),
      }));
      setDraft(text);
      setError(describeCallError(err));
    } finally {
      setBusy(false);
    }
  }, [
    draft,
    busy,
    connected,
    connection,
    state.settings.autoSpeakReplies,
    clearPendingAudioFallback,
    playReplyAudioOnce,
    closeEndedSession,
  ]);

  const handleToggleMic = useCallback(async () => {
    const useNativeMic =
      isHeySovraNativeAvailable() && isHeySovraNativeInAppListenAvailable();

    if (useNativeMic) {
      if (recording) {
        stopHeySovraNativeInAppListen();
        return;
      }
      if (busy) return;
      if (!connected) {
        setError('Masaüstü bağlı değil.');
        return;
      }
      setError(null);
      clearPendingAudioFallback();
      playerRef.current?.stop();
      triggerHaptic('medium');

      const started = startHeySovraNativeInAppListen();
      if (started.ok) {
        setRecording(true);
        clearNativeMicStartTimer();
        nativeMicStartTimerRef.current = setTimeout(() => {
          nativeMicStartTimerRef.current = null;
          cancelHeySovraNativeInAppListen();
          setRecording(false);
          setMicLevel(0);
          setError('Mikrofon başlatılamadı, tekrar dene.');
        }, NATIVE_MIC_START_TIMEOUT_MS);
      } else if (!started.pendingPermission) {
        setError(started.error || 'Mikrofon erişimi açılamadı.');
      }
      return;
    }

    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      return;
    }
    if (busy) return;
    if (!connected) {
      setError('Masaüstü bağlı değil.');
      return;
    }
    setError(null);
    clearPendingAudioFallback();
    playerRef.current?.stop();
    triggerHaptic('medium');

    try {
      const rec = startInAppVoiceRecording({
        maxDurationMs: 12_000,
        silenceStopMs: 1_100,
        onLevel: setMicLevel,
      });
      recorderRef.current = rec;
      setRecording(true);
      const clip = await rec.done;
      recorderRef.current = null;
      setRecording(false);
      setMicLevel(0);
      if (!clip) {
        if (openRef.current) {
          setError('Konuşma algılanamadı, tekrar dene.');
        }
        return;
      }
      await sendCapturedVoiceClip(clip.pcm16Base64, clip.sampleRate);
    } catch (err) {
      recorderRef.current = null;
      setRecording(false);
      setMicLevel(0);
      setError(
        err instanceof Error && err.message === 'MIC_UNAVAILABLE'
          ? 'Mikrofon erişimi açılamadı.'
          : describeCallError(err)
      );
    }
  }, [recording, busy, connected, clearPendingAudioFallback, clearNativeMicStartTimer, sendCapturedVoiceClip]);

  const handleToggleAutoSpeak = useCallback(async () => {
    const next = !state.settings.autoSpeakReplies;
    if (!next) {
      clearPendingAudioFallback();
      playerRef.current?.stop();
    }
    setState((prev) => ({
      ...prev,
      settings: { ...prev.settings, autoSpeakReplies: next },
    }));
    if (!connected) return;
    try {
      const updated = await updateHeySovraSettings(connection, { autoSpeakReplies: next });
      setState(updated);
    } catch {
      // Yerel seçim korunur.
    }
  }, [connection, connected, state.settings.autoSpeakReplies, clearPendingAudioFallback]);

  const handleToggleAnnounceTaskCompletions = useCallback(async () => {
    triggerHaptic('light');
    const next = !state.settings.announceTaskCompletions;
    setState((prev) => ({
      ...prev,
      settings: { ...prev.settings, announceTaskCompletions: next },
    }));
    if (!connected) return;
    try {
      const updated = await updateHeySovraSettings(connection, {
        announceTaskCompletions: next,
      });
      setState(updated);
    } catch {
      // Yerel seçim korunur.
    }
  }, [connection, connected, state.settings.announceTaskCompletions]);

  const handleUpdateDispatchOrAtlasSettings = useCallback(
    async (patch: HeySovraSettingsPatch) => {
      triggerHaptic('light');
      setState((prev) => {
        const nextProvider =
          patch.dispatchProvider !== undefined
            ? patch.dispatchProvider
            : prev.settings.dispatchProvider;
        const providerChanged =
          patch.dispatchProvider !== undefined &&
          patch.dispatchProvider !== prev.settings.dispatchProvider;
        const nextModel =
          patch.dispatchModel !== undefined
            ? patch.dispatchModel
            : providerChanged
              ? null
              : prev.settings.dispatchModel;
        return {
          ...prev,
          settings: {
            ...prev.settings,
            ...(patch.atlasAccessEnabled !== undefined
              ? { atlasAccessEnabled: patch.atlasAccessEnabled }
              : {}),
            dispatchProvider: nextProvider,
            dispatchModel: nextModel,
            ...(patch.dispatchEffort !== undefined
              ? { dispatchEffort: patch.dispatchEffort }
              : {}),
            ...(patch.dispatchPermissionMode !== undefined
              ? { dispatchPermissionMode: patch.dispatchPermissionMode }
              : {}),
          },
        };
      });
      if (!connected) return;
      try {
        const updated = await updateHeySovraSettings(connection, patch);
        setState(updated);
      } catch {
        // Yerel seçim korunur.
      }
    },
    [connection, connected]
  );

  const handleNewConversation = useCallback(async () => {
    if (!connected || busy) return;
    triggerHaptic('light');
    clearPendingAudioFallback();
    playerRef.current?.stop();
    setError(null);
    try {
      const next = await startNewHeySovraConversation(connection);
      setState(next);
      setView('chat');
    } catch (err) {
      setError(describeCallError(err));
    }
  }, [connection, connected, busy, clearPendingAudioFallback]);

  const handleSelectConversation = useCallback(
    async (conversationId: string) => {
      if (!connected || busy) return;
      triggerHaptic('light');
      clearPendingAudioFallback();
      playerRef.current?.stop();
      setError(null);
      try {
        const next = await selectHeySovraConversation(connection, conversationId);
        setState(next);
        setView('chat');
      } catch (err) {
        setError(describeCallError(err));
      }
    },
    [connection, connected, busy, clearPendingAudioFallback]
  );

  const handleClearAllHistory = useCallback(async () => {
    if (!connected || busy) return;
    triggerHaptic('light');
    clearPendingAudioFallback();
    playerRef.current?.stop();
    setError(null);
    try {
      const next = await clearHeySovraHistory(connection);
      setState(next);
    } catch (err) {
      setError(describeCallError(err));
    }
  }, [connection, connected, busy, clearPendingAudioFallback]);

  const handleToggleScreenOffWake = useCallback(() => {
    triggerHaptic('light');
    const next = setHeySovraNativeEnabled(!nativeStatus.enabled, hosts);
    setNativeStatus(next);
  }, [nativeStatus.enabled, hosts]);

  const handleRequestBatteryExemption = useCallback(() => {
    triggerHaptic('light');
    requestHeySovraBatteryExemption();
  }, []);

  const handleRequestOverlayPermission = useCallback(() => {
    triggerHaptic('light');
    requestHeySovraOverlayPermission();
  }, []);

  const isListeningNow = recording || (nativeStatus.running && nativeStatus.state === 'wake');
  const isThinkingNow = busy || state.busy || (nativeStatus.running && nativeStatus.state === 'thinking');
  const isSpeakingNow = speaking || (nativeStatus.running && nativeStatus.state === 'speaking');
  const wakeArmed = nativeStatus.supported && nativeStatus.enabled && nativeStatus.running;
  const nativeOffline =
    wakeArmed && (nativeStatus.state === 'offline' || nativeStatus.state === 'unsupported');
  const needsBatteryExemption =
    nativeStatus.supported && nativeStatus.enabled && !nativeStatus.ignoringBatteryOptimizations;
  const needsOverlayPermission =
    nativeStatus.supported && nativeStatus.enabled && nativeStatus.hasOverlayPermission === false;
  const dispatchAgents = state.dispatchAgents ?? [];
  const selectedDispatchAgent =
    dispatchAgents.find((agent) => agent.id === state.settings.dispatchProvider) ?? null;
  const availableDispatchModels = selectedDispatchAgent?.models ?? [];
  const availableDispatchEfforts = selectedDispatchAgent?.efforts ?? [];
  const selectedDispatchModelName =
    availableDispatchModels.find((m) => m.id === state.settings.dispatchModel)?.name ??
    state.settings.dispatchModel;
  const dispatchSummary = [
    selectedDispatchAgent ? selectedDispatchAgent.name : 'Otomatik ajan',
    selectedDispatchModelName || null,
    state.settings.atlasAccessEnabled ? 'Atlas açık' : 'Atlas kapalı',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <>
      {!open ? (
        <HeySovraOrb
          inChat={inChat}
          listening={isListeningNow}
          thinking={isThinkingNow}
          speaking={isSpeakingNow}
          wakeArmed={wakeArmed}
          offline={nativeOffline || !connected}
          onOpen={() => setOpen(true)}
        />
      ) : null}

      {open ? (
        <div
          className="hey-sovra-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Hey Sovra sesli asistan"
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          <section className="hey-sovra-sheet">
            <div className="hey-sovra-handle" aria-hidden="true" />

            <header className="hey-sovra-header">
              <div className="hey-sovra-title-group">
                <span className="hey-sovra-header-logo-frame" aria-hidden="true">
                  <img
                    src={sovraIcon}
                    alt=""
                    draggable={false}
                    className="hey-sovra-header-logo"
                  />
                </span>
                <h2 className="hey-sovra-title">Hey Sovra</h2>
                <span className="hey-sovra-badge">{state.modelLabel || 'Hydrogen'}</span>
              </div>

              <div className="hey-sovra-header-actions">
                <button
                  type="button"
                  className={`hey-sovra-icon-btn${state.settings.autoSpeakReplies ? ' is-active' : ''}`}
                  aria-label={
                    state.settings.autoSpeakReplies ? 'Sesli yanıtı kapat' : 'Sesli yanıtı aç'
                  }
                  onClick={() => void handleToggleAutoSpeak()}
                >
                  <VolumeIcon size={17} muted={!state.settings.autoSpeakReplies} />
                </button>
                <button
                  type="button"
                  className={`hey-sovra-icon-btn${view === 'history' ? ' is-active' : ''}`}
                  aria-label="Geçmiş konuşmalar"
                  title="Son 24 saatlik konuşmalar"
                  onClick={() => {
                    triggerHaptic('light');
                    setView((prev) => (prev === 'history' ? 'chat' : 'history'));
                  }}
                >
                  <HistoryIcon size={16} />
                  {state.conversations.length > 0 ? (
                    <span className="hey-sovra-icon-count">
                      {state.conversations.length > 9 ? '9+' : state.conversations.length}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="hey-sovra-icon-btn"
                  aria-label="Konuşmayı yenile"
                  title="Yeni konuşma başlat"
                  disabled={!connected || busy}
                  onClick={() => void handleNewConversation()}
                >
                  <RotateCcwIcon size={16} />
                </button>
                <button
                  type="button"
                  className="hey-sovra-icon-btn"
                  aria-label="Kapat"
                  onClick={() => setOpen(false)}
                >
                  <XIcon size={18} />
                </button>
              </div>
            </header>

            {nativeStatus.supported ? (
              <div className="hey-sovra-wake-bar">
                <div className="hey-sovra-wake-meta">
                  <span className="hey-sovra-wake-label">Ekran kapalıyken dinle</span>
                  <span className="hey-sovra-wake-sub">
                    {describeHeySovraNativeState(nativeStatus)}
                  </span>
                </div>
                <div className="hey-sovra-wake-actions">
                  {needsOverlayPermission ? (
                    <button
                      type="button"
                      className="hey-sovra-battery-btn"
                      onClick={handleRequestOverlayPermission}
                    >
                      Üstte göster izni
                    </button>
                  ) : null}
                  {needsBatteryExemption ? (
                    <button
                      type="button"
                      className="hey-sovra-battery-btn"
                      onClick={handleRequestBatteryExemption}
                    >
                      Pil kısıtını kaldır
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`hey-sovra-toggle-pill${nativeStatus.enabled ? ' is-on' : ''}`}
                    onClick={handleToggleScreenOffWake}
                  >
                    {nativeStatus.enabled ? 'Açık' : 'Kapalı'}
                  </button>
                </div>
              </div>
            ) : null}

            <div className="hey-sovra-announce-bar">
              <div className="hey-sovra-wake-meta">
                <span className="hey-sovra-wake-label">Biten cevapları otomatik söyle</span>
                <span className="hey-sovra-wake-sub">
                  {state.settings.announceTaskCompletions
                    ? 'Ajan işi bitince kısa özet sesli okunur'
                    : 'Kapalı · yalnız bildirim gelir'}
                </span>
              </div>
              <div className="hey-sovra-wake-actions">
                <button
                  type="button"
                  role="switch"
                  aria-checked={state.settings.announceTaskCompletions}
                  aria-label="Biten cevapları otomatik söyle"
                  className={`hey-sovra-toggle-pill${state.settings.announceTaskCompletions ? ' is-on' : ''}`}
                  onClick={() => void handleToggleAnnounceTaskCompletions()}
                >
                  {state.settings.announceTaskCompletions ? 'Açık' : 'Kapalı'}
                </button>
              </div>
            </div>

            <div className="hey-sovra-config-card">
              <button
                type="button"
                className="hey-sovra-config-summary"
                aria-expanded={dispatchConfigOpen}
                onClick={() => {
                  triggerHaptic('light');
                  setDispatchConfigOpen((prev) => !prev);
                }}
              >
                <div className="hey-sovra-wake-meta">
                  <span className="hey-sovra-wake-label">Görev Ajanı &amp; Atlas</span>
                  <span className="hey-sovra-wake-sub">{dispatchSummary}</span>
                </div>
                <span className="hey-sovra-config-chevron">
                  {dispatchConfigOpen ? 'Gizle' : 'Seç'}
                </span>
              </button>

              {dispatchConfigOpen ? (
                <div className="hey-sovra-config-body">
                  <div className="hey-sovra-config-row">
                    <span className="hey-sovra-config-field-label">Atlas hafıza erişimi</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={state.settings.atlasAccessEnabled}
                      aria-label="Atlas hafıza erişimi"
                      className={`hey-sovra-toggle-pill${state.settings.atlasAccessEnabled ? ' is-on' : ''}`}
                      onClick={() =>
                        void handleUpdateDispatchOrAtlasSettings({
                          atlasAccessEnabled: !state.settings.atlasAccessEnabled,
                        })
                      }
                    >
                      {state.settings.atlasAccessEnabled ? 'Açık' : 'Kapalı'}
                    </button>
                  </div>

                  <label className="hey-sovra-config-row">
                    <span className="hey-sovra-config-field-label">Ajan</span>
                    <select
                      aria-label="Sesli görev ajanı"
                      className="hey-sovra-config-select"
                      value={state.settings.dispatchProvider ?? ''}
                      onChange={(event) => {
                        const nextProvider = event.target.value.trim() || null;
                        void handleUpdateDispatchOrAtlasSettings({
                          dispatchProvider: nextProvider,
                          dispatchModel: null,
                          dispatchEffort: null,
                        });
                      }}
                    >
                      <option value="">Otomatik (son kullanılan)</option>
                      {dispatchAgents.map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {agent.name}
                        </option>
                      ))}
                    </select>
                  </label>

                  {availableDispatchModels.length > 0 ? (
                    <label className="hey-sovra-config-row">
                      <span className="hey-sovra-config-field-label">Model</span>
                      <select
                        aria-label="Sesli görev modeli"
                        className="hey-sovra-config-select"
                        value={state.settings.dispatchModel ?? ''}
                        onChange={(event) => {
                          void handleUpdateDispatchOrAtlasSettings({
                            dispatchModel: event.target.value.trim() || null,
                          });
                        }}
                      >
                        <option value="">Ajan varsayılanı</option>
                        {availableDispatchModels.map((model) => (
                          <option key={model.id} value={model.id}>
                            {model.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}

                  {availableDispatchEfforts.length > 0 ? (
                    <label className="hey-sovra-config-row">
                      <span className="hey-sovra-config-field-label">Efor</span>
                      <select
                        aria-label="Sesli görev eforu"
                        className="hey-sovra-config-select"
                        value={state.settings.dispatchEffort ?? ''}
                        onChange={(event) => {
                          void handleUpdateDispatchOrAtlasSettings({
                            dispatchEffort: event.target.value.trim() || null,
                          });
                        }}
                      >
                        <option value="">Varsayılan</option>
                        {availableDispatchEfforts.map((effort) => (
                          <option key={effort.id} value={effort.id}>
                            {effort.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}

                  <label className="hey-sovra-config-row">
                    <span className="hey-sovra-config-field-label">İzin modu</span>
                    <select
                      aria-label="Sesli görev izin modu"
                      className="hey-sovra-config-select"
                      value={state.settings.dispatchPermissionMode ?? ''}
                      onChange={(event) => {
                        const val = event.target.value.trim();
                        void handleUpdateDispatchOrAtlasSettings({
                          dispatchPermissionMode: val
                            ? (val as HeySovraDispatchPermissionMode)
                            : null,
                        });
                      }}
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
              ) : null}
            </div>

            {view === 'history' ? (
              <div className="hey-sovra-history">
                <div className="hey-sovra-history-bar">
                  <span className="hey-sovra-history-note">
                    Son 24 saat · 24 saat sonra otomatik sıfırlanır
                  </span>
                  <button
                    type="button"
                    className="hey-sovra-history-clear"
                    disabled={
                      !connected ||
                      busy ||
                      (state.conversations.length === 0 && state.messages.length === 0)
                    }
                    onClick={() => void handleClearAllHistory()}
                  >
                    Tümünü temizle
                  </button>
                </div>

                {state.conversations.length === 0 ? (
                  <div className="hey-sovra-empty">
                    <p className="hey-sovra-empty-title">Son 24 saatte konuşma yok</p>
                    <p className="hey-sovra-empty-hint">
                      Yeni bir soru sorduğunda veya konuşmayı yenilediğinde geçmişin burada görünür.
                    </p>
                  </div>
                ) : (
                  <div className="hey-sovra-history-list">
                    {state.conversations.map((item) => {
                      const isActive =
                        Boolean(state.activeConversationId) &&
                        item.id === state.activeConversationId;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={`hey-sovra-history-item${isActive ? ' is-active' : ''}`}
                          disabled={!connected || busy}
                          onClick={() => void handleSelectConversation(item.id)}
                        >
                          <div className="hey-sovra-history-item-top">
                            <span className="hey-sovra-history-item-title">{item.title}</span>
                            <span className="hey-sovra-history-item-time">
                              {formatRelativeTimeTr(item.updatedAt)}
                            </span>
                          </div>
                          {item.lastMessagePreview ? (
                            <span className="hey-sovra-history-item-preview">
                              {item.lastMessagePreview}
                            </span>
                          ) : null}
                          <div className="hey-sovra-history-item-meta">
                            <span>{item.messageCount} mesaj</span>
                            {isActive ? (
                              <span className="hey-sovra-history-active-pill">Aktif</span>
                            ) : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div className="hey-sovra-messages">
                {state.messages.length === 0 ? (
                  <div className="hey-sovra-empty">
                    <p className="hey-sovra-empty-title">Dinliyorum, ne yapalım?</p>
                    <p className="hey-sovra-empty-hint">
                      Kısa sorular sorabilir veya herhangi bir projen için doğrudan yeni iş
                      başlatabilirsin.
                    </p>
                  </div>
                ) : (
                  state.messages.map((msg) => (
                    <div
                      key={msg.id}
                      className={`hey-sovra-bubble ${msg.role === 'user' ? 'is-user' : 'is-assistant'}`}
                    >
                      {msg.text ? <div>{msg.text}</div> : null}
                      {msg.dispatchedTask ? (
                        <div className="hey-sovra-task-card">
                          {msg.dispatchedTask.projectName ? (
                            <span className="hey-sovra-task-project">
                              {msg.dispatchedTask.projectName}
                            </span>
                          ) : null}
                          {msg.dispatchedTask.taskTitle ? (
                            <span className="hey-sovra-task-title">
                              {msg.dispatchedTask.taskTitle}
                            </span>
                          ) : null}
                          {msg.dispatchedTask.promptText ? (
                            <span className="hey-sovra-task-prompt">
                              {msg.dispatchedTask.promptText}
                            </span>
                          ) : null}
                          {msg.dispatchedTask.conversationId ? (
                            <button
                              type="button"
                              className="hey-sovra-task-cta"
                              onClick={() => {
                                const cid = msg.dispatchedTask?.conversationId;
                                if (!cid) return;
                                setOpen(false);
                                onOpenConversation(cid, msg.dispatchedTask?.projectId || undefined);
                              }}
                            >
                              Sohbete Git
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ))
                )}

                {recording ? (
                  <div className="hey-sovra-status-chip">
                    Dinliyor… konuş, bitince otomatik gönderilir
                  </div>
                ) : isThinkingNow ? (
                  <div className="hey-sovra-status-chip">Sovra düşünüyor…</div>
                ) : isSpeakingNow ? (
                  <div className="hey-sovra-status-chip">Yanıt seslendiriliyor…</div>
                ) : null}

                <div ref={listEndRef} />
              </div>
            )}

            {error ? <div className="hey-sovra-error">{error}</div> : null}

            {view === 'chat' ? (
              <form
                className="hey-sovra-composer"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSendText();
                }}
              >
                <input
                  type="text"
                  className="hey-sovra-input"
                  value={draft}
                  placeholder="Hey Sovra'ya yaz veya konuş…"
                  disabled={busy}
                  onChange={(event) => setDraft(event.target.value)}
                />
                <button
                  type="button"
                  className={`hey-sovra-mic-btn${recording ? ' is-recording' : ''}`}
                  aria-label={recording ? 'Kaydı bitir ve gönder' : 'Sesle konuş'}
                  style={
                    recording
                      ? { transform: `scale(${(1 + micLevel * 0.14).toFixed(2)})` }
                      : undefined
                  }
                  onClick={() => void handleToggleMic()}
                >
                  {recording ? <SquareStopIcon size={18} /> : <MicIcon size={20} />}
                </button>
                <button
                  type="submit"
                  className="hey-sovra-send-btn"
                  aria-label="Gönder"
                  disabled={!draft.trim() || busy}
                >
                  <ArrowUpIcon size={18} />
                </button>
              </form>
            ) : null}
          </section>
        </div>
      ) : null}
    </>
  );
}
