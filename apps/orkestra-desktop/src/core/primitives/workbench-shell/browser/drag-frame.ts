/** Aynı kareye denk gelen hareketlerden yalnızca sonuncusunu uygula. */
export function createDragFrame() {
  let frame: number | null = null;
  let pending: (() => void) | null = null;

  function cancel() {
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
    pending = null;
  }

  function schedule(apply: () => void) {
    pending = apply;
    if (frame === null) {
      frame = window.requestAnimationFrame(() => {
        frame = null;
        const latest = pending;
        pending = null;
        latest?.();
      });
    }
  }

  return { schedule, cancel };
}
