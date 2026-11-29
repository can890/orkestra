import { createSignal, type Accessor } from 'solid-js';

const MAX_EXTRA_HEIGHT = 440;

const extraHeights = new Map<string, ReturnType<typeof createSignal<number>>>();

function entry(id: string) {
  let signal = extraHeights.get(id);
  if (!signal) {
    signal = createSignal(0);
    extraHeights.set(id, signal);
  }
  return signal;
}

/**
 * Reactive extra height (px) added below a shell code block when its inline
 * mini-terminal output pane is open. Read inside `measureBlockCached` & `codeBlockDef.measure`
 * so the virtualized transcript smoothly reflows around the expanded block.
 */
export function codeBlockExtraHeight(id: string): Accessor<number> {
  return entry(id)[0];
}

export function setCodeBlockExtraHeight(id: string, height: number): void {
  const clamped = Number.isFinite(height)
    ? Math.max(0, Math.min(MAX_EXTRA_HEIGHT, Math.ceil(height)))
    : 0;
  const [get, set] = entry(id);
  if (Math.abs(get() - clamped) >= 1) {
    set(clamped);
  }
}
