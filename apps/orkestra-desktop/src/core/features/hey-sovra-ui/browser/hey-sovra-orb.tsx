import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import sovraLogo from '@/assets/images/orkestra/orkestra.png';
import { cn } from '@core/primitives/styling/browser/cn';
import type {
  HeySovraDockEdge,
  HeySovraDockPosition,
  HeySovraListeningState,
} from './types';
import './hey-sovra.css';

export const HEY_SOVRA_ORB_SIZE = 48;
export const HEY_SOVRA_TOP_SAFE_MARGIN = 56;
export const HEY_SOVRA_EDGE_SAFE_MARGIN = 32;
export const HEY_SOVRA_PEEK_OFFSET = 21;
export const HEY_SOVRA_REVEAL_GAP = 10;
export const DEFAULT_HEY_SOVRA_DOCK_POSITION: HeySovraDockPosition = {
  edge: 'right',
  ratio: 0.84,
};

const DRAG_THRESHOLD_PX = 6;
const DRAG_INNER_TRANSFORM = 'translate3d(0px, 0px, 0) scale(1.04)';
export const HEY_SOVRA_SNAP_TRANSITION = 'transform 380ms cubic-bezier(0.22, 1, 0.36, 1)';
const SNAP_TRANSITION = HEY_SOVRA_SNAP_TRANSITION;
const REVEAL_TRANSITION =
  'transform 300ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 240ms ease-out, border-color 220ms ease-out';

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

export function resolveDockAnchorCenter(
  position: HeySovraDockPosition,
  viewport: ViewportSize
): { x: number; y: number } {
  const half = HEY_SOVRA_ORB_SIZE / 2;
  const minY = HEY_SOVRA_TOP_SAFE_MARGIN + half;
  const maxY = Math.max(minY, viewport.height - HEY_SOVRA_EDGE_SAFE_MARGIN - half);
  const minX = HEY_SOVRA_EDGE_SAFE_MARGIN + half;
  const maxX = Math.max(minX, viewport.width - HEY_SOVRA_EDGE_SAFE_MARGIN - half);

  switch (position.edge) {
    case 'right':
      return {
        x: viewport.width - half,
        y: clampNumber(position.ratio * viewport.height, minY, maxY),
      };
    case 'left':
      return {
        x: half,
        y: clampNumber(position.ratio * viewport.height, minY, maxY),
      };
    case 'top':
      return {
        x: clampNumber(position.ratio * viewport.width, minX, maxX),
        y: half,
      };
    case 'bottom':
      return {
        x: clampNumber(position.ratio * viewport.width, minX, maxX),
        y: viewport.height - half,
      };
  }
}

export function snapCenterToNearestEdge(
  centerX: number,
  centerY: number,
  viewport: ViewportSize
): HeySovraDockPosition {
  const distances: Array<{ edge: HeySovraDockEdge; distance: number }> = [
    { edge: 'left', distance: Math.max(0, centerX) },
    { edge: 'right', distance: Math.max(0, viewport.width - centerX) },
    { edge: 'top', distance: Math.max(0, centerY) },
    { edge: 'bottom', distance: Math.max(0, viewport.height - centerY) },
  ];

  distances.sort((a, b) => a.distance - b.distance);
  const nearestEdge = distances[0]?.edge ?? 'right';
  const half = HEY_SOVRA_ORB_SIZE / 2;

  if (nearestEdge === 'left' || nearestEdge === 'right') {
    const minY = HEY_SOVRA_TOP_SAFE_MARGIN + half;
    const maxY = Math.max(minY, viewport.height - HEY_SOVRA_EDGE_SAFE_MARGIN - half);
    const clampedY = clampNumber(centerY, minY, maxY);
    const ratio = clampNumber(clampedY / Math.max(1, viewport.height), 0, 1);
    return { edge: nearestEdge, ratio };
  }

  const minX = HEY_SOVRA_EDGE_SAFE_MARGIN + half;
  const maxX = Math.max(minX, viewport.width - HEY_SOVRA_EDGE_SAFE_MARGIN - half);
  const clampedX = clampNumber(centerX, minX, maxX);
  const ratio = clampNumber(clampedX / Math.max(1, viewport.width), 0, 1);
  return { edge: nearestEdge, ratio };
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
            inset: -3,
            borderRadius: radiusPx + 2,
            pointerEvents: 'none',
          }}
        />
      )}

      <span
        className={cn(
          'hey-sovra-logo-frame relative z-10 flex items-center justify-center overflow-hidden border transition-colors',
          active
            ? 'border-emerald-300/65 ring-1 ring-sky-300/40'
            : 'border-white/15 dark:border-white/12'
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
          className="pointer-events-none absolute -right-1 -bottom-1 z-20 flex h-3.5 items-center justify-center gap-[1.5px] rounded-full border border-emerald-300/60 bg-slate-950/92 px-1 shadow-xs"
        >
          {[0, 1, 2].map((index) => {
            const baseHeight = index === 1 ? 7 : 5;
            const dynamicScale = 0.72 + boost * (index === 1 ? 0.55 : 0.42);
            return (
              <span
                key={index}
                className="hey-sovra-wave-bar w-[1.8px] rounded-full bg-emerald-300"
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

function getInnerShiftTransform(
  edge: HeySovraDockEdge,
  revealed: boolean,
  dragging: boolean
): string {
  if (dragging) {
    return DRAG_INNER_TRANSFORM;
  }
  const offset = revealed ? -HEY_SOVRA_REVEAL_GAP : HEY_SOVRA_PEEK_OFFSET;
  switch (edge) {
    case 'right':
      return `translate3d(${offset}px, 0px, 0)`;
    case 'left':
      return `translate3d(${-offset}px, 0px, 0)`;
    case 'top':
      return `translate3d(0px, ${-offset}px, 0)`;
    case 'bottom':
      return `translate3d(0px, ${offset}px, 0)`;
  }
}

function getShellAnchorStyle(edge: HeySovraDockEdge, ratio: number): React.CSSProperties {
  switch (edge) {
    case 'right':
      return { position: 'absolute', right: 0, top: 0 };
    case 'left':
      return { position: 'absolute', left: 0, top: 0 };
    case 'top':
      if (ratio < 0.22) return { position: 'absolute', left: 0, top: 0 };
      if (ratio > 0.78) return { position: 'absolute', right: 0, top: 0 };
      return { position: 'absolute', left: '50%', top: 0, transform: 'translateX(-50%)' };
    case 'bottom':
      if (ratio < 0.22) return { position: 'absolute', left: 0, bottom: 0 };
      if (ratio > 0.78) return { position: 'absolute', right: 0, bottom: 0 };
      return { position: 'absolute', left: '50%', bottom: 0, transform: 'translateX(-50%)' };
  }
}

function getHoverBridgeStyle(edge: HeySovraDockEdge): React.CSSProperties {
  switch (edge) {
    case 'right':
      return { position: 'absolute', right: -16, top: 0, bottom: 0, width: 16 };
    case 'left':
      return { position: 'absolute', left: -16, top: 0, bottom: 0, width: 16 };
    case 'top':
      return { position: 'absolute', top: -16, left: 0, right: 0, height: 16 };
    case 'bottom':
      return { position: 'absolute', bottom: -16, left: 0, right: 0, height: 16 };
  }
}

function getWakeDotClass(edge: HeySovraDockEdge): string {
  switch (edge) {
    case 'right':
      return '-top-0.5 -left-0.5';
    case 'left':
      return '-top-0.5 -right-0.5';
    case 'top':
      return '-bottom-0.5 -right-0.5';
    case 'bottom':
      return '-top-0.5 -left-0.5';
  }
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
  const pendingSnapRef = useRef<{ transform: string; expiresAt: number } | null>(null);
  const cleanupWindowListenersRef = useRef<(() => void) | null>(null);
  const suppressNextClickRef = useRef(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originCenterX: number;
    originCenterY: number;
    lastCenterX: number;
    lastCenterY: number;
    moved: boolean;
    captureEl: HTMLButtonElement | null;
    lastMoveEvent: Event | null;
  } | null>(null);
  const lastPointerToggleRef = useRef(0);

  const liveHint = statusHint(listeningState, isRecording, isSpeaking, isBusy);
  const isAnimated = Boolean(liveHint);
  const revealed = hovered || focused || open || isAnimated;
  const showExpandedLabel = revealed && !dragging;
  const formattedHotkey = formatHotkeyLabel(hotkey);
  const tooltipLabel = `Hey Sovra · ${formattedHotkey}`;

  const latestRef = useRef({
    viewport,
    focused,
    open,
    isAnimated,
    onDockPositionChange,
    onToggle,
  });
  latestRef.current = {
    viewport,
    focused,
    open,
    isAnimated,
    onDockPositionChange,
    onToggle,
  };

  const snappedCenter = resolveDockAnchorCenter(dockPosition, viewport);
  const halfSize = HEY_SOVRA_ORB_SIZE / 2;
  const outerTransform = formatTranslate3d(snappedCenter.x - halfSize, snappedCenter.y - halfSize);
  const innerTransform = getInnerShiftTransform(dockPosition.edge, revealed, dragging);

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

    const pendingSnap = pendingSnapRef.current;
    if (pendingSnap) {
      if (outerTransform === pendingSnap.transform) {
        pendingSnapRef.current = null;
        if (innerEl && lastAppliedInnerTransformRef.current !== innerTransform) {
          innerEl.style.transition = REVEAL_TRANSITION;
          innerEl.style.transform = innerTransform;
          lastAppliedInnerTransformRef.current = innerTransform;
        }
        return;
      }
      if (performance.now() < pendingSnap.expiresAt) {
        return;
      }
      pendingSnapRef.current = null;
    }

    if (dockEl && lastAppliedOuterTransformRef.current !== outerTransform) {
      dockEl.style.transition = SNAP_TRANSITION;
      dockEl.style.transform = outerTransform;
      lastAppliedOuterTransformRef.current = outerTransform;
    }
    if (innerEl && lastAppliedInnerTransformRef.current !== innerTransform) {
      innerEl.style.transition = REVEAL_TRANSITION;
      innerEl.style.transform = innerTransform;
      lastAppliedInnerTransformRef.current = innerTransform;
    }
  }, [outerTransform, innerTransform]);

  const applyPointerMove = useCallback(
    (pointerId: number, clientX: number, clientY: number, nativeEvent: Event | null) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== pointerId) return;
      if (nativeEvent && drag.lastMoveEvent === nativeEvent) return;
      drag.lastMoveEvent = nativeEvent;

      const dx = clientX - drag.startX;
      const dy = clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;

      drag.moved = true;
      const half = HEY_SOVRA_ORB_SIZE / 2;
      const currentViewport = latestRef.current.viewport;
      const nextCenterX = clampNumber(clientX, half + 8, currentViewport.width - half - 8);
      const nextCenterY = clampNumber(clientY, half + 8, currentViewport.height - half - 8);
      drag.lastCenterX = nextCenterX;
      drag.lastCenterY = nextCenterY;

      const left = nextCenterX - half;
      const top = nextCenterY - half;
      const liveTransform = formatTranslate3d(left, top);

      const dockEl = dockElRef.current;
      if (dockEl) {
        dockEl.style.transition = 'none';
        dockEl.style.transform = liveTransform;
        lastAppliedOuterTransformRef.current = liveTransform;
      }

      const innerEl = innerElRef.current;
      if (innerEl) {
        innerEl.style.transition = 'none';
        innerEl.style.transform = DRAG_INNER_TRANSFORM;
        lastAppliedInnerTransformRef.current = DRAG_INNER_TRANSFORM;
      }

      pendingSnapRef.current = null;

      if (!isDraggingRef.current) {
        isDraggingRef.current = true;
        setDragging(true);
      }
    },
    []
  );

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
        const {
          viewport: currentViewport,
          focused: isFocused,
          open: isOpen,
          isAnimated: animated,
          onDockPositionChange: emitDockPositionChange,
        } = latestRef.current;
        const half = HEY_SOVRA_ORB_SIZE / 2;
        const snapped = snapCenterToNearestEdge(finalX, finalY, currentViewport);
        const targetCenter = resolveDockAnchorCenter(snapped, currentViewport);
        const dropTransform = formatTranslate3d(finalX - half, finalY - half);
        const targetTransform = formatTranslate3d(targetCenter.x - half, targetCenter.y - half);

        const dockEl = dockElRef.current;
        if (dockEl) {
          dockEl.style.transition = 'none';
          dockEl.style.transform = dropTransform;
          void dockEl.offsetWidth;
          dockEl.style.transition = SNAP_TRANSITION;
          dockEl.style.transform = targetTransform;
          lastAppliedOuterTransformRef.current = targetTransform;
        }

        const innerEl = innerElRef.current;
        if (innerEl) {
          const nextRevealed = isFocused || isOpen || animated;
          const nextInnerTransform = getInnerShiftTransform(snapped.edge, nextRevealed, false);
          innerEl.style.transition = REVEAL_TRANSITION;
          innerEl.style.transform = nextInnerTransform;
          lastAppliedInnerTransformRef.current = nextInnerTransform;
        }

        pendingSnapRef.current = {
          transform: targetTransform,
          expiresAt: performance.now() + 150,
        };
        suppressNextClickRef.current = true;
        isDraggingRef.current = false;
        setDragging(false);
        setHovered(false);
        emitDockPositionChange(snapped);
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
    if (event.button !== 0) return;
    suppressNextClickRef.current = false;
    detachWindowDragListeners();

    const targetButton = event.currentTarget;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originCenterX: snappedCenter.x,
      originCenterY: snappedCenter.y,
      lastCenterX: snappedCenter.x,
      lastCenterY: snappedCenter.y,
      moved: false,
      captureEl: targetButton,
      lastMoveEvent: null,
    };

    const handleWindowPointerMove = (moveEvent: PointerEvent) => {
      applyPointerMove(moveEvent.pointerId, moveEvent.clientX, moveEvent.clientY, moveEvent);
    };
    const handleWindowPointerUp = (upEvent: PointerEvent) => {
      finishDrag(upEvent.pointerId, false, targetButton);
    };
    const handleWindowPointerCancel = (cancelEvent: PointerEvent) => {
      finishDrag(cancelEvent.pointerId, true, targetButton);
    };

    window.addEventListener('pointermove', handleWindowPointerMove, { capture: true, passive: true });
    window.addEventListener('pointerup', handleWindowPointerUp, { capture: true });
    window.addEventListener('pointercancel', handleWindowPointerCancel, { capture: true });
    cleanupWindowListenersRef.current = () => {
      window.removeEventListener('pointermove', handleWindowPointerMove, { capture: true });
      window.removeEventListener('pointerup', handleWindowPointerUp, { capture: true });
      window.removeEventListener('pointercancel', handleWindowPointerCancel, { capture: true });
    };

    try {
      targetButton.setPointerCapture(event.pointerId);
    } catch {
      // Sentetik test olaylarında pointer capture desteklenmeyebilir.
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    applyPointerMove(event.pointerId, event.clientX, event.clientY, event.nativeEvent);
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    finishDrag(event.pointerId, false, event.currentTarget);
  };

  const handlePointerCancel = (event: React.PointerEvent<HTMLButtonElement>) => {
    finishDrag(event.pointerId, true, event.currentTarget);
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

  const peekState = revealed ? 'expanded' : 'peek';
  const shellAnchorStyle: React.CSSProperties = dragging
    ? { position: 'absolute', left: 0, top: 0 }
    : getShellAnchorStyle(dockPosition.edge, dockPosition.ratio);

  return (
    <div
      ref={dockElRef}
      data-testid="hey-sovra-orb-dock"
      data-dock-edge={dockPosition.edge}
      data-peek-state={peekState}
      data-dragging={dragging ? 'true' : 'false'}
      onMouseEnter={() => {
        if (!isDraggingRef.current) setHovered(true);
      }}
      onMouseLeave={() => {
        if (!isDraggingRef.current) setHovered(false);
      }}
      className="hey-sovra-orb-dock fixed top-0 left-0 z-40 select-none"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        zIndex: 40,
        width: `${HEY_SOVRA_ORB_SIZE}px`,
        height: `${HEY_SOVRA_ORB_SIZE}px`,
        willChange: 'transform',
        contain: 'layout style',
      }}
    >
      <div style={shellAnchorStyle}>
        <div
          ref={innerElRef}
          style={{
            position: 'relative',
            willChange: 'transform',
          }}
          className="hey-sovra-orb-inner relative"
        >
          {/* Hover sırasında kenar boşluğunda titremeyi önleyen görünmez köprü */}
          {!dragging && (
            <span
              aria-hidden="true"
              className="z-0 block"
              style={getHoverBridgeStyle(dockPosition.edge)}
            />
          )}

          <button
            type="button"
            data-testid="hey-sovra-orb"
            data-dock-edge={dockPosition.edge}
            data-peek-state={peekState}
            data-dragging={dragging ? 'true' : 'false'}
            aria-label={tooltipLabel}
            aria-expanded={open}
            title={tooltipLabel}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onClick={handleClick}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              height: HEY_SOVRA_ORB_SIZE,
              minWidth: HEY_SOVRA_ORB_SIZE,
              width: showExpandedLabel ? undefined : HEY_SOVRA_ORB_SIZE,
              touchAction: 'none',
            }}
            className={cn(
              'group relative z-10 flex items-center rounded-full border border-border/80 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300/60',
              showExpandedLabel ? 'gap-2.5 pr-3.5 pl-2' : 'justify-center p-1.5',
              open && !dragging && 'border-emerald-300/65 bg-card/95',
              dragging
                ? 'cursor-grabbing bg-card/96 shadow-[0_14px_30px_rgba(15,23,42,0.3)] backdrop-blur-none transition-none'
                : 'cursor-pointer bg-card/88 shadow-[0_8px_28px_rgba(15,23,42,0.22)] backdrop-blur-xl transition-colors duration-200 hover:border-emerald-300/55 hover:shadow-[0_10px_32px_rgba(16,185,129,0.18)]'
            )}
          >
            <HeySovraMiniGlyph active={isAnimated} audioLevel={audioLevel} />

            {showExpandedLabel && (
              <span className="pointer-events-none flex flex-col items-start pr-0.5 text-left leading-tight whitespace-nowrap">
                <span className="text-[12.5px] font-medium tracking-[-0.01em] text-foreground">
                  Hey Sovra
                </span>
                {liveHint ? (
                  <span className="text-[10.5px] text-emerald-600 dark:text-emerald-300">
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
                  getWakeDotClass(dockPosition.edge)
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
                className="pointer-events-none absolute -top-0.5 -left-0.5 z-20 flex size-3 items-center justify-center"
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
