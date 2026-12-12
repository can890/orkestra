import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import sovraLogo from '@/assets/images/orkestra/orkestra.png';
import { cn } from '@core/primitives/styling/browser/cn';
import { createDragFrame } from '@core/primitives/workbench-shell/browser/drag-frame';
import type {
  HeySovraDockEdge,
  HeySovraDockPosition,
  HeySovraListeningState,
} from './types';
import './hey-sovra.css';

export const HEY_SOVRA_ORB_SIZE = 48;
/** Üst Electron başlık çubuğunun (-webkit-app-region: drag) kesinlikle altı. */
export const HEY_SOVRA_TOP_SAFE_MARGIN = 52;
export const HEY_SOVRA_EDGE_SAFE_MARGIN = 12;
/** Geriye dönük export uyumluluğu: küre artık kenara gizlenmez, her zaman %100 görünür. */
export const HEY_SOVRA_PEEK_OFFSET = 0;
export const HEY_SOVRA_REVEAL_GAP = 12;
export const DEFAULT_HEY_SOVRA_DOCK_POSITION: HeySovraDockPosition = {
  edge: 'right',
  ratio: 0.84,
  xRatio: 0.96,
  yRatio: 0.84,
};

const DRAG_THRESHOLD_PX = 6;
const DRAG_INNER_TRANSFORM = 'translate3d(0px, 0px, 0) scale(1.05)';
const REST_INNER_TRANSFORM = 'translate3d(0px, 0px, 0) scale(1)';
export const HEY_SOVRA_SNAP_TRANSITION = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
const SNAP_TRANSITION = HEY_SOVRA_SNAP_TRANSITION;
const INNER_TRANSITION =
  'transform 180ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 220ms ease-out, border-color 220ms ease-out';

type NoDragStyle = React.CSSProperties & {
  WebkitAppRegion?: 'drag' | 'no-drag';
};

function formatTranslate3d(x: number, y: number): string {
  return `translate3d(${x}px, ${y}px, 0)`;
}

export type ViewportSize = {
  width: number;
  height: number;
};

export function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export function clampOrbCenter(
  centerX: number,
  centerY: number,
  viewport: ViewportSize
): { x: number; y: number } {
  const half = HEY_SOVRA_ORB_SIZE / 2;
  const minX = HEY_SOVRA_EDGE_SAFE_MARGIN + half;
  const maxX = Math.max(minX, viewport.width - HEY_SOVRA_EDGE_SAFE_MARGIN - half);
  const minY = HEY_SOVRA_TOP_SAFE_MARGIN + half;
  const maxY = Math.max(minY, viewport.height - HEY_SOVRA_EDGE_SAFE_MARGIN - half);

  return {
    x: clampNumber(centerX, minX, maxX),
    y: clampNumber(centerY, minY, maxY),
  };
}

export function resolveNearestEdge(
  centerX: number,
  centerY: number,
  viewport: ViewportSize
): HeySovraDockEdge {
  const distances: Array<{ edge: HeySovraDockEdge; distance: number }> = [
    { edge: 'left', distance: Math.max(0, centerX) },
    { edge: 'right', distance: Math.max(0, viewport.width - centerX) },
    { edge: 'top', distance: Math.max(0, centerY - HEY_SOVRA_TOP_SAFE_MARGIN) },
    { edge: 'bottom', distance: Math.max(0, viewport.height - centerY) },
  ];

  distances.sort((a, b) => a.distance - b.distance);
  return distances[0]?.edge ?? 'right';
}

export function resolveDockAnchorCenter(
  position: HeySovraDockPosition,
  viewport: ViewportSize
): { x: number; y: number } {
  if (
    typeof position.xRatio === 'number' &&
    Number.isFinite(position.xRatio) &&
    typeof position.yRatio === 'number' &&
    Number.isFinite(position.yRatio)
  ) {
    return clampOrbCenter(
      position.xRatio * viewport.width,
      position.yRatio * viewport.height,
      viewport
    );
  }

  // Eski { edge, ratio } kayıtlarını güvenli ekran içi koordinatlara dönüştür.
  const half = HEY_SOVRA_ORB_SIZE / 2;
  switch (position.edge) {
    case 'right':
      return clampOrbCenter(
        viewport.width - HEY_SOVRA_EDGE_SAFE_MARGIN - half,
        position.ratio * viewport.height,
        viewport
      );
    case 'left':
      return clampOrbCenter(
        HEY_SOVRA_EDGE_SAFE_MARGIN + half,
        position.ratio * viewport.height,
        viewport
      );
    case 'top':
      return clampOrbCenter(
        position.ratio * viewport.width,
        HEY_SOVRA_TOP_SAFE_MARGIN + half,
        viewport
      );
    case 'bottom':
      return clampOrbCenter(
        position.ratio * viewport.width,
        viewport.height - HEY_SOVRA_EDGE_SAFE_MARGIN - half,
        viewport
      );
  }
}

export function createFreeDockPosition(
  centerX: number,
  centerY: number,
  viewport: ViewportSize
): HeySovraDockPosition {
  const clamped = clampOrbCenter(centerX, centerY, viewport);
  const edge = resolveNearestEdge(clamped.x, clamped.y, viewport);
  const xRatio = clampNumber(clamped.x / Math.max(1, viewport.width), 0, 1);
  const yRatio = clampNumber(clamped.y / Math.max(1, viewport.height), 0, 1);
  const ratio = edge === 'left' || edge === 'right' ? yRatio : xRatio;
  return { edge, ratio, xRatio, yRatio };
}

/** Geriye dönük uyumluluk: artık bırakılan serbest noktayı güvenli sınırlar içinde korur. */
export function snapCenterToNearestEdge(
  centerX: number,
  centerY: number,
  viewport: ViewportSize
): HeySovraDockPosition {
  return createFreeDockPosition(centerX, centerY, viewport);
}

export type HeySovraOrbProps = {
  open: boolean;
  listeningState: HeySovraListeningState;
  isRecording: boolean;
  isSpeaking: boolean;
  isBusy: boolean;
  wakeActive: boolean;
  hasUnreadAnnouncement?: boolean;
  hotkey: string;
  audioLevel: number;
  dockPosition: HeySovraDockPosition;
  viewport: ViewportSize;
  onDockPositionChange: (next: HeySovraDockPosition) => void;
  onToggle: () => void;
};

function formatHotkeyLabel(hotkey: string): string {
  const trimmed = hotkey.trim();
  if (!trimmed) return '⌘⇧S';
  if (!trimmed.includes('+')) return trimmed;
  return trimmed
    .split('+')
    .map((part) => {
      const lower = part.trim().toLowerCase();
      if (
        lower === 'commandorcontrol' ||
        lower === 'cmdorctrl' ||
        lower === 'command' ||
        lower === 'meta'
      ) {
        return '⌘';
      }
      if (lower === 'control' || lower === 'ctrl') return '⌃';
      if (lower === 'shift') return '⇧';
      if (lower === 'alt' || lower === 'option') return '⌥';
      return part.trim().toUpperCase();
    })
    .join('');
}

function statusHint(
  listeningState: HeySovraListeningState,
  isRecording: boolean,
  isSpeaking: boolean,
  isBusy: boolean
): string | null {
  if (isRecording || listeningState === 'listening' || listeningState === 'wake-detected') {
    return 'Dinliyor…';
  }
  if (isSpeaking || listeningState === 'speaking') {
    return 'Konuşuyor…';
  }
  if (isBusy || listeningState === 'thinking') {
    return 'Düşünüyor…';
  }
  return null;
}

export function HeySovraMiniGlyph({
  active,
  audioLevel = 0,
  size = 'md',
}: {
  active: boolean;
  audioLevel?: number;
  size?: 'sm' | 'md';
}) {
  const isSmall = size === 'sm';
  const glyphPx = isSmall ? 28 : 32;
  const radiusPx = isSmall ? 9 : 11;
  const boost = active ? Math.min(1, 0.35 + audioLevel * 0.9) : 0;
  const ringScale = active ? 1 + Math.min(0.22, audioLevel * 0.25) : 1;

  return (
    <span
      className="pointer-events-none relative flex shrink-0 items-center justify-center"
      style={{
        display: 'inline-flex',
        position: 'relative',
        alignItems: 'center',
        justifyContent: 'center',
        width: glyphPx,
        height: glyphPx,
        flexShrink: 0,
      }}
    >
      {active && (
        <span
          aria-hidden="true"
          className="hey-sovra-active-ring pointer-events-none absolute"
          style={{
            position: 'absolute',
            inset: -4,
            borderRadius: radiusPx + 4,
            pointerEvents: 'none',
            transform: `scale(${ringScale})`,
          }}
        />
      )}

      <span
        className={cn(
          'hey-sovra-logo-frame relative z-10 flex items-center justify-center overflow-hidden border transition-colors',
          active
            ? 'border-sky-300/75 ring-1 ring-fuchsia-300/40'
            : 'border-white/20 dark:border-white/15'
        )}
        style={{
          display: 'inline-flex',
          position: 'relative',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          width: glyphPx,
          height: glyphPx,
          borderRadius: radiusPx,
        }}
      >
        <img
          src={sovraLogo}
          alt=""
          width={glyphPx}
          height={glyphPx}
          draggable={false}
          data-testid="hey-sovra-logo"
          className="pointer-events-none select-none"
          style={{
            width: glyphPx,
            height: glyphPx,
            objectFit: 'contain',
            transform: 'scale(1.12)',
            display: 'block',
          }}
        />
      </span>

      {active && (
        <span
          aria-hidden="true"
          data-testid="hey-sovra-live-wave-badge"
          className="pointer-events-none absolute -right-1 -bottom-1 z-20 flex h-3.5 items-center justify-center gap-[1.5px] rounded-full border border-sky-300/65 bg-slate-950/92 px-1 shadow-xs"
        >
          {[0, 1, 2].map((index) => {
            const baseHeight = index === 1 ? 7 : 5;
            const dynamicScale = 0.72 + boost * (index === 1 ? 0.55 : 0.42);
            return (
              <span
                key={index}
                className="hey-sovra-wave-bar w-[1.8px] rounded-full bg-gradient-to-t from-sky-300 via-fuchsia-300 to-emerald-300"
                style={{
                  height: `${Math.round(baseHeight * dynamicScale)}px`,
                  animationDelay: `${index * 150}ms`,
                }}
              />
            );
          })}
        </span>
      )}
    </span>
  );
}

export function HeySovraOrb({
  open,
  listeningState,
  isRecording,
  isSpeaking,
  isBusy,
  wakeActive,
  hasUnreadAnnouncement = false,
  hotkey,
  audioLevel,
  dockPosition,
  viewport,
  onDockPositionChange,
  onToggle,
}: HeySovraOrbProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dragging, setDragging] = useState(false);

  const dockElRef = useRef<HTMLDivElement | null>(null);
  const innerElRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);
  const initializedRef = useRef(false);
  const lastAppliedOuterTransformRef = useRef<string | null>(null);
  const lastAppliedInnerTransformRef = useRef<string | null>(null);
  const pendingDropRef = useRef<{ transform: string; expiresAt: number } | null>(null);
  const cleanupWindowListenersRef = useRef<(() => void) | null>(null);
  const suppressNextClickRef = useRef(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    grabOffsetX: number;
    grabOffsetY: number;
    lastCenterX: number;
    lastCenterY: number;
    moved: boolean;
    captureEl: HTMLButtonElement | null;
    frame: ReturnType<typeof createDragFrame>;
    waitingForFrame: boolean;
  } | null>(null);
  const lastPointerToggleRef = useRef(0);

  const liveHint = statusHint(listeningState, isRecording, isSpeaking, isBusy);
  const isAnimated = Boolean(liveHint);
  const showExpandedLabel = (hovered || focused || open || isAnimated) && !dragging;
  const formattedHotkey = formatHotkeyLabel(hotkey);
  const tooltipLabel = `Hey Sovra · ${formattedHotkey}`;

  const latestRef = useRef({
    viewport,
    onDockPositionChange,
    onToggle,
  });
  latestRef.current = {
    viewport,
    onDockPositionChange,
    onToggle,
  };

  const anchorCenter = resolveDockAnchorCenter(dockPosition, viewport);
  const halfSize = HEY_SOVRA_ORB_SIZE / 2;
  const outerTransform = formatTranslate3d(anchorCenter.x - halfSize, anchorCenter.y - halfSize);
  const innerTransform = dragging ? DRAG_INNER_TRANSFORM : REST_INNER_TRANSFORM;
  // Ekranın sağ yarısındayken etiket sola, sol yarısındayken sağa açılır; küre 1 px bile kaymaz!
  const expandToLeft = anchorCenter.x > viewport.width / 2;
  const nearestEdge = resolveNearestEdge(anchorCenter.x, anchorCenter.y, viewport);

  const detachWindowDragListeners = useCallback(() => {
    cleanupWindowListenersRef.current?.();
    cleanupWindowListenersRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      detachWindowDragListeners();
    };
  }, [detachWindowDragListeners]);

  useLayoutEffect(() => {
    if (isDraggingRef.current) return;

    const dockEl = dockElRef.current;
    const innerEl = innerElRef.current;

    if (!initializedRef.current) {
      if (dockEl) {
        dockEl.style.transition = 'none';
        dockEl.style.transform = outerTransform;
        lastAppliedOuterTransformRef.current = outerTransform;
      }
      if (innerEl) {
        innerEl.style.transition = 'none';
        innerEl.style.transform = innerTransform;
        lastAppliedInnerTransformRef.current = innerTransform;
      }
      initializedRef.current = true;
      return;
    }

    const pendingDrop = pendingDropRef.current;
    if (pendingDrop) {
      if (outerTransform === pendingDrop.transform) {
        pendingDropRef.current = null;
        if (innerEl && lastAppliedInnerTransformRef.current !== innerTransform) {
          innerEl.style.transition = INNER_TRANSITION;
          innerEl.style.transform = innerTransform;
          lastAppliedInnerTransformRef.current = innerTransform;
        }
        return;
      }
      if (performance.now() < pendingDrop.expiresAt) {
        return;
      }
      pendingDropRef.current = null;
    }

    if (dockEl && lastAppliedOuterTransformRef.current !== outerTransform) {
      dockEl.style.transition = SNAP_TRANSITION;
      dockEl.style.transform = outerTransform;
      lastAppliedOuterTransformRef.current = outerTransform;
    }
    if (innerEl && lastAppliedInnerTransformRef.current !== innerTransform) {
      innerEl.style.transition = INNER_TRANSITION;
      innerEl.style.transform = innerTransform;
      lastAppliedInnerTransformRef.current = innerTransform;
    }
  }, [outerTransform, innerTransform]);

  const applyPointerMove = useCallback((event: PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const { clientX, clientY } = event;
    if (!drag.moved) {
      if (Math.hypot(clientX - drag.startX, clientY - drag.startY) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      isDraggingRef.current = true;
      pendingDropRef.current = null;
      if (dockElRef.current) dockElRef.current.style.transition = 'none';
      if (innerElRef.current) {
        innerElRef.current.style.transition = 'none';
        innerElRef.current.style.transform = DRAG_INNER_TRANSFORM;
        lastAppliedInnerTransformRef.current = DRAG_INNER_TRANSFORM;
      }
      setDragging(true);
    }

    const center = clampOrbCenter(
      clientX - drag.grabOffsetX,
      clientY - drag.grabOffsetY,
      latestRef.current.viewport
    );
    drag.lastCenterX = center.x;
    drag.lastCenterY = center.y;
    if (drag.waitingForFrame) return;

    // İlk hareketi bekletme. Aynı karedeki diğer hareketlerden yalnızca sonuncusunu çiz.
    const paint = () => {
      const dock = dockElRef.current;
      if (!dock || dragRef.current !== drag) return;
      const half = HEY_SOVRA_ORB_SIZE / 2;
      const transform = formatTranslate3d(drag.lastCenterX - half, drag.lastCenterY - half);
      if (transform === lastAppliedOuterTransformRef.current) return;
      dock.style.transform = transform;
      lastAppliedOuterTransformRef.current = transform;
    };
    paint();
    drag.waitingForFrame = true;
    drag.frame.schedule(() => {
      drag.waitingForFrame = false;
      paint();
    });
  }, []);

  const finishDrag = useCallback(
    (pointerId: number, cancelled = false, fallbackTarget?: Element | null) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== pointerId) return;
      const wasMoved = drag.moved;
      const finalX = drag.lastCenterX;
      const finalY = drag.lastCenterY;
      const releaseTarget = drag.captureEl ?? fallbackTarget ?? null;
      dragRef.current = null;
      detachWindowDragListeners();

      if (releaseTarget) {
        try {
          releaseTarget.releasePointerCapture(pointerId);
        } catch {
          // Yoksay
        }
      }

      if (wasMoved) {
        const { viewport: currentViewport, onDockPositionChange: emitDockPositionChange } =
          latestRef.current;
        const half = HEY_SOVRA_ORB_SIZE / 2;
        // Bırakıldığı yerde kalır; yalnızca güvenli pencere sınırlarına kelepçelenir.
        const freePosition = createFreeDockPosition(finalX, finalY, currentViewport);
        const targetCenter = resolveDockAnchorCenter(freePosition, currentViewport);
        const targetTransform = formatTranslate3d(targetCenter.x - half, targetCenter.y - half);

        const dockEl = dockElRef.current;
        if (dockEl) {
          dockEl.style.transition = SNAP_TRANSITION;
          dockEl.style.transform = targetTransform;
          lastAppliedOuterTransformRef.current = targetTransform;
        }

        const innerEl = innerElRef.current;
        if (innerEl) {
          innerEl.style.transition = INNER_TRANSITION;
          innerEl.style.transform = REST_INNER_TRANSFORM;
          lastAppliedInnerTransformRef.current = REST_INNER_TRANSFORM;
        }

        pendingDropRef.current = {
          transform: targetTransform,
          expiresAt: performance.now() + 150,
        };
        suppressNextClickRef.current = true;
        isDraggingRef.current = false;
        setDragging(false);
        setHovered(false);
        emitDockPositionChange(freePosition);
        return;
      }

      if (isDraggingRef.current) {
        isDraggingRef.current = false;
        setDragging(false);
      }

      if (!cancelled) {
        lastPointerToggleRef.current = Date.now();
        latestRef.current.onToggle();
      }
    },
    [detachWindowDragListeners]
  );

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || dragRef.current) return;
    suppressNextClickRef.current = false;
    detachWindowDragListeners();

    const targetButton = event.currentTarget;
    const rawOffsetX = event.clientX - anchorCenter.x;
    const rawOffsetY = event.clientY - anchorCenter.y;
    // Fare dairesel küre üstündeyse tuttuğu noktayı koru; sentetik uzak tıklamalarda merkeze oturt.
    const withinOrb = Math.abs(rawOffsetX) <= halfSize && Math.abs(rawOffsetY) <= halfSize;
    const frame = createDragFrame();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      grabOffsetX: withinOrb ? rawOffsetX : 0,
      grabOffsetY: withinOrb ? rawOffsetY : 0,
      lastCenterX: anchorCenter.x,
      lastCenterY: anchorCenter.y,
      moved: false,
      captureEl: targetButton,
      frame,
      waitingForFrame: false,
    };

    const handleWindowPointerUp = (upEvent: PointerEvent) => {
      const drag = dragRef.current;
      if (drag?.moved && drag.pointerId === upEvent.pointerId) {
        const center = clampOrbCenter(
          upEvent.clientX - drag.grabOffsetX,
          upEvent.clientY - drag.grabOffsetY,
          latestRef.current.viewport
        );
        drag.lastCenterX = center.x;
        drag.lastCenterY = center.y;
      }
      finishDrag(upEvent.pointerId, false, targetButton);
    };
    const handleWindowPointerCancel = (cancelEvent: PointerEvent) => {
      finishDrag(cancelEvent.pointerId, true, targetButton);
    };

    const handleBlur = () => finishDrag(event.pointerId, true, targetButton);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('pointermove', applyPointerMove, { capture: true, passive: true });
    window.addEventListener('pointerup', handleWindowPointerUp, { capture: true });
    window.addEventListener('pointercancel', handleWindowPointerCancel, { capture: true });
    cleanupWindowListenersRef.current = () => {
      frame.cancel();
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('pointermove', applyPointerMove, true);
      window.removeEventListener('pointerup', handleWindowPointerUp, { capture: true });
      window.removeEventListener('pointercancel', handleWindowPointerCancel, { capture: true });
    };

    try {
      targetButton.setPointerCapture(event.pointerId);
    } catch {
      // Sentetik test olaylarında pointer capture desteklenmeyebilir.
    }
  };

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    // Klavye etkinleştirmesinde (Enter/Space) veya pointer olayları tetiklenmeyen test tıklamalarında çalışır.
    if (dragging || isDraggingRef.current) return;
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (event.detail > 0 && lastPointerToggleRef.current > Date.now() - 80) return;
    onToggle();
  };

  const peekState = showExpandedLabel ? 'expanded' : 'visible';
  const shellAnchorStyle: NoDragStyle =
    !dragging && expandToLeft
      ? { position: 'absolute', right: 0, top: 0, WebkitAppRegion: 'no-drag' }
      : { position: 'absolute', left: 0, top: 0, WebkitAppRegion: 'no-drag' };

  const dockStyle: NoDragStyle = {
    position: 'fixed',
    top: 0,
    left: 0,
    zIndex: 50,
    width: `${HEY_SOVRA_ORB_SIZE}px`,
    height: `${HEY_SOVRA_ORB_SIZE}px`,
    willChange: 'transform',
    contain: 'layout style',
    WebkitAppRegion: 'no-drag',
  };

  const buttonStyle: NoDragStyle = {
    display: 'inline-flex',
    alignItems: 'center',
    height: HEY_SOVRA_ORB_SIZE,
    minWidth: HEY_SOVRA_ORB_SIZE,
    width: showExpandedLabel ? undefined : HEY_SOVRA_ORB_SIZE,
    touchAction: 'none',
    WebkitAppRegion: 'no-drag',
  };

  return (
    <div
      ref={dockElRef}
      data-testid="hey-sovra-orb-dock"
      data-dock-edge={nearestEdge}
      data-peek-state={peekState}
      data-dragging={dragging ? 'true' : 'false'}
      onMouseEnter={() => {
        if (!isDraggingRef.current) setHovered(true);
      }}
      onMouseLeave={() => {
        if (!isDraggingRef.current) setHovered(false);
      }}
      className="hey-sovra-orb-dock hey-sovra-no-drag fixed top-0 left-0 z-50 select-none"
      style={dockStyle}
    >
      <div style={shellAnchorStyle}>
        <div
          ref={innerElRef}
          style={{
            position: 'relative',
            willChange: 'transform',
            WebkitAppRegion: 'no-drag',
          } as NoDragStyle}
          className="hey-sovra-orb-inner hey-sovra-no-drag relative"
        >
          {isAnimated && (
            <span
              aria-hidden="true"
              className="hey-sovra-orb-aura"
              style={{
                transform: `scale(${1 + Math.min(0.18, audioLevel * 0.22)})`,
              }}
            />
          )}

          <button
            type="button"
            data-testid="hey-sovra-orb"
            data-dock-edge={nearestEdge}
            data-peek-state={peekState}
            data-dragging={dragging ? 'true' : 'false'}
            data-live={isAnimated ? 'true' : 'false'}
            aria-label={tooltipLabel}
            aria-expanded={open}
            title={tooltipLabel}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onPointerDown={handlePointerDown}
            onClick={handleClick}
            style={buttonStyle}
            className={cn(
              'hey-sovra-orb-button hey-sovra-no-drag group relative z-10 flex items-center rounded-full border border-white/18 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/65 dark:border-white/14',
              showExpandedLabel
                ? expandToLeft
                  ? 'flex-row-reverse gap-2.5 pr-2 pl-3.5'
                  : 'gap-2.5 pr-3.5 pl-2'
                : 'justify-center p-1.5',
              open && !dragging && 'border-sky-300/65 bg-card/95',
              dragging
                ? 'cursor-grabbing bg-card/96 shadow-[0_16px_34px_rgba(15,23,42,0.34)] backdrop-blur-none transition-none'
                : 'cursor-pointer bg-card/86 backdrop-blur-xl transition-colors duration-200 hover:border-sky-300/55 hover:bg-card/94'
            )}
          >
            <HeySovraMiniGlyph active={isAnimated} audioLevel={audioLevel} />

            {showExpandedLabel && (
              <span
                className={cn(
                  'pointer-events-none flex flex-col leading-tight whitespace-nowrap',
                  expandToLeft ? 'items-end pl-0.5 text-right' : 'items-start pr-0.5 text-left'
                )}
              >
                <span className="text-[12.5px] font-medium tracking-[-0.01em] text-foreground">
                  Hey Sovra
                </span>
                {liveHint ? (
                  <span className="text-[10.5px] font-medium text-sky-500 dark:text-sky-300">
                    {liveHint}
                  </span>
                ) : (
                  <span className="text-[10px] text-muted-foreground">{formattedHotkey}</span>
                )}
              </span>
            )}

            {wakeActive && (
              <span
                data-testid="hey-sovra-wake-dot"
                aria-label="Arka planda Hey Sovra etkin"
                className={cn(
                  'pointer-events-none absolute z-20 flex size-3 items-center justify-center',
                  expandToLeft ? '-top-0.5 -right-0.5' : '-top-0.5 -left-0.5'
                )}
              >
                <span
                  className={cn(
                    'absolute inline-flex size-full rounded-full bg-emerald-400/60',
                    !dragging && 'animate-ping'
                  )}
                />
                <span className="relative inline-flex size-2 rounded-full border border-card bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]" />
              </span>
            )}

            {hasUnreadAnnouncement && !open && (
              <span
                data-testid="hey-sovra-unread-dot"
                aria-label="Tamamlanan görev bildirimi var"
                className={cn(
                  'pointer-events-none absolute z-20 flex size-3 items-center justify-center',
                  expandToLeft ? '-top-0.5 -left-0.5' : '-top-0.5 -right-0.5'
                )}
              >
                <span
                  className={cn(
                    'absolute inline-flex size-full rounded-full bg-sky-400/65',
                    !dragging && 'animate-ping'
                  )}
                />
                <span className="relative inline-flex size-2 rounded-full border border-card bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.95)]" />
              </span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
