import React, { useRef, useState } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import type { HeySovraListeningState } from './types';
import './hey-sovra.css';

export type HeySovraOrbProps = {
  open: boolean;
  listeningState: HeySovraListeningState;
  isRecording: boolean;
  isSpeaking: boolean;
  isBusy: boolean;
  wakeActive: boolean;
  hotkey: string;
  audioLevel: number;
  offset: { x: number; y: number };
  onOffsetChange: (next: { x: number; y: number }) => void;
  onToggle: () => void;
};

const DRAG_THRESHOLD_PX = 6;

function formatHotkeyLabel(hotkey: string): string {
  const trimmed = hotkey.trim();
  if (!trimmed) return '⌘⇧S';
  if (!trimmed.includes('+')) return trimmed;
  return trimmed
    .split('+')
    .map((part) => {
      const lower = part.trim().toLowerCase();
      if (lower === 'commandorcontrol' || lower === 'cmdorctrl' || lower === 'command' || lower === 'meta') {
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
  const boost = active ? Math.min(1, 0.35 + audioLevel * 0.9) : 0;

  return (
    <span
      className={cn(
        'relative flex shrink-0 items-center justify-center rounded-full border border-sky-200/50 shadow-inner',
        isSmall ? 'size-7' : 'size-8'
      )}
    >
      <span
        aria-hidden="true"
        className="hey-sovra-orb-core pointer-events-none absolute inset-0 rounded-full"
      />
      {active ? (
        <span
          aria-hidden="true"
          className="relative z-10 flex items-center justify-center gap-[2.5px]"
        >
          {[0, 1, 2].map((index) => {
            const baseHeight = index === 1 ? (isSmall ? 12 : 14) : isSmall ? 8 : 9;
            const dynamicScale = 0.72 + boost * (index === 1 ? 0.55 : 0.42);
            return (
              <span
                key={index}
                className="hey-sovra-wave-bar w-[2.5px] rounded-full bg-slate-900/80 dark:bg-sky-50"
                style={{
                  height: `${Math.round(baseHeight * dynamicScale)}px`,
                  animationDelay: `${index * 160}ms`,
                }}
              />
            );
          })}
        </span>
      ) : (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          className={cn(
            'relative z-10 text-slate-800/85 dark:text-sky-50/95',
            isSmall ? 'size-3.5' : 'size-4'
          )}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="6.2" r="1.9" fill="currentColor" stroke="none" />
          <circle cx="6.8" cy="15.8" r="1.7" fill="currentColor" stroke="none" />
          <circle cx="17.2" cy="15.8" r="1.7" fill="currentColor" stroke="none" />
          <path d="M12 8.2v3.1m0 0-3.7 3.2m3.7-3.2 3.7 3.2" />
        </svg>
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
  hotkey,
  audioLevel,
  offset,
  onOffsetChange,
  onToggle,
}: HeySovraOrbProps) {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  const liveHint = statusHint(listeningState, isRecording, isSpeaking, isBusy);
  const isAnimated = Boolean(liveHint);
  const expanded = hovered || isAnimated;
  const formattedHotkey = formatHotkeyLabel(hotkey);
  const tooltipLabel = `Hey Sovra · ${formattedHotkey}`;

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: offset.x,
      originY: offset.y,
      moved: false,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Sentetik test olaylarında pointer capture desteklenmeyebilir.
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    drag.moved = true;
    setDragging(true);

    const maxLeft = typeof window !== 'undefined' ? Math.max(0, window.innerWidth - 120) : 600;
    const maxUp = typeof window !== 'undefined' ? Math.max(0, window.innerHeight - 120) : 400;
    const nextX = Math.max(-maxLeft, Math.min(0, drag.originX + dx));
    const nextY = Math.max(-maxUp, Math.min(0, drag.originY + dy));
    onOffsetChange({ x: nextX, y: nextY });
  };

  const lastPointerToggleRef = useRef(0);

  const handlePointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const wasMoved = drag.moved;
    dragRef.current = null;
    if (dragging) setDragging(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Yoksay
    }
    if (!wasMoved) {
      lastPointerToggleRef.current = Date.now();
      onToggle();
    }
  };

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    // Klavye etkinleştirmesinde (Enter/Space) veya pointer olayları tetiklenmeyen test tıklamalarında çalışır.
    if (dragging) return;
    if (event.detail > 0 && lastPointerToggleRef.current > Date.now() - 80) return;
    onToggle();
  };

  return (
    <div
      className="fixed right-5 bottom-5 z-40 select-none"
      style={{
        transform: `translate3d(${offset.x}px, ${offset.y}px, 0)`,
      }}
    >
      <button
        type="button"
        data-testid="hey-sovra-orb"
        aria-label={tooltipLabel}
        aria-expanded={open}
        title={tooltipLabel}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setHovered(true)}
        onBlur={() => setHovered(false)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onClick={handleClick}
        className={cn(
          'group relative flex h-[46px] items-center rounded-full border border-border/80 bg-card/85 text-foreground shadow-[0_8px_28px_rgba(15,23,42,0.18)] backdrop-blur-xl transition-all duration-200 ease-out hover:border-sky-300/60 hover:shadow-[0_10px_32px_rgba(56,189,248,0.18)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60',
          expanded ? 'gap-2.5 pr-3.5 pl-1.5' : 'w-[46px] justify-center p-1.5',
          open && 'border-sky-300/65 bg-card/95',
          dragging ? 'cursor-grabbing' : 'cursor-pointer'
        )}
      >
        <HeySovraMiniGlyph active={isAnimated} audioLevel={audioLevel} />

        {expanded && (
          <span className="flex flex-col items-start pr-0.5 text-left leading-tight">
            <span className="text-[12.5px] font-medium tracking-[-0.01em] text-foreground">
              Hey Sovra
            </span>
            {liveHint ? (
              <span className="text-[10.5px] text-sky-600 dark:text-sky-300">{liveHint}</span>
            ) : (
              <span className="text-[10px] text-muted-foreground">{formattedHotkey}</span>
            )}
          </span>
        )}

        {wakeActive && (
          <span
            data-testid="hey-sovra-wake-dot"
            aria-label="Arka planda Hey Sovra etkin"
            className="pointer-events-none absolute -top-0.5 -right-0.5 flex size-3 items-center justify-center"
          >
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-sky-300/60" />
            <span className="relative inline-flex size-2 rounded-full border border-card bg-sky-300 shadow-[0_0_8px_rgba(125,211,252,0.9)]" />
          </span>
        )}
      </button>
    </div>
  );
}
