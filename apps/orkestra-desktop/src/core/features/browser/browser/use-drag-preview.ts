import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createDragFrame } from '@core/primitives/workbench-shell/browser/drag-frame';

/** Hareket sırasında yalnızca yerel önizlemeyi değiştir. Son konumu bırakırken kaydet. */
export function useDragPreview<T>() {
  const [frame] = useState(createDragFrame);
  const [preview, setPreview] = useState<T | null>(null);
  const latest = useRef<T | null>(null);

  useLayoutEffect(() => frame.cancel, [frame]);

  const finish = useCallback(() => {
    frame.cancel();
    const value = latest.current;
    latest.current = null;
    setPreview(null);
    return value;
  }, [frame]);

  function move(value: T) {
    latest.current = value;
    frame.schedule(() => setPreview(value));
  }

  return { preview, move, finish };
}
