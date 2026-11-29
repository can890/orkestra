import { createSignal, type Accessor } from 'solid-js';

export const MINI_TERMINAL_DEFAULT_HEIGHT = 86;
export const MINI_TERMINAL_MIN_HEIGHT = 70;
export const MINI_TERMINAL_MAX_HEIGHT = 540;

const heights = new Map<string, ReturnType<typeof createSignal<number>>>();

function clampHeight(height: number): number {
  if (!Number.isFinite(height)) return MINI_TERMINAL_DEFAULT_HEIGHT;
  return Math.max(MINI_TERMINAL_MIN_HEIGHT, Math.min(MINI_TERMINAL_MAX_HEIGHT, Math.ceil(height)));
}

function entry(id: string) {
  let signal = heights.get(id);
  if (!signal) {
    signal = createSignal(MINI_TERMINAL_DEFAULT_HEIGHT);
    heights.set(id, signal);
  }
  return signal;
}

/** Reactive measured card height used by the virtualizer's `measure()`. */
export function miniTerminalHeight(id: string): Accessor<number> {
  return entry(id)[0];
}

export function setMiniTerminalHeight(id: string, height: number): void {
  const next = clampHeight(height);
  const [get, set] = entry(id);
  if (Math.abs(get() - next) >= 1) {
    set(next);
  }
}
