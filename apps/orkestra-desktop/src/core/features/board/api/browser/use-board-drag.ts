import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createDragFrame } from '@core/primitives/workbench-shell/browser/drag-frame';
import { boardDragStore } from './board-drag-store';

type Point = { x: number; y: number };
type BoardDragOptions = {
  label: string;
  taskId?: string;
  onStart?: () => void;
  /** Alternatif hedef (ör. mesaj kutusu) etkinse pano önizlemesini gizle. */
  previewAlternate?: (point: Point | null) => boolean;
  onDrop: (point: Point) => void;
};

const DRAG_THRESHOLD_PX = 6;

function positionChip(chip: HTMLDivElement, point: Point) {
  chip.style.transform = `translate3d(${point.x}px, ${point.y}px, 0)`;
}

export function useBoardDrag() {
  const cleanupRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const chip = useRef<HTMLDivElement | null>(null);
  const position = useRef<Point | null>(null);
  const [dragLabel, setDragLabel] = useState<string | null>(null);

  useEffect(() => () => cleanupRef.current?.(), []);

  const chipRef = useCallback((element: HTMLDivElement | null) => {
    chip.current = element;
    if (element && position.current) positionChip(element, position.current);
  }, []);

  function startDrag(event: ReactPointerEvent, options: BoardDragOptions) {
    cleanupRef.current?.();
    const { pointerId, clientX, clientY } = event;
    const frame = createDragFrame();
    let dragging = false;

    function cleanup() {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('blur', cleanup);
      cleanupRef.current = null;
      frame.cancel();
      suppressClickRef.current = false;
      if (!dragging) return;
      position.current = null;
      setDragLabel(null);
      options.previewAlternate?.(null);
      boardDragStore.reset();
    }

    function onMove(move: PointerEvent) {
      if (move.pointerId !== pointerId) return;
      const point = { x: move.clientX, y: move.clientY };
      if (!dragging) {
        if (Math.hypot(point.x - clientX, point.y - clientY) < DRAG_THRESHOLD_PX) return;
        dragging = true;
        suppressClickRef.current = true;
        options.onStart?.();
        boardDragStore.start(true, false, options.label, options.taskId);
        position.current = point;
        setDragLabel(options.label);
      }

      // Sürükleme başladıktan sonra ayırıcıların da aynı hareketi ölçmesini önle.
      if (move.cancelable) move.preventDefault();
      frame.schedule(() => {
        boardDragStore.updatePoint(options.previewAlternate?.(point) ? null : point);
        position.current = point;
        if (chip.current) positionChip(chip.current, point);
      });
    }

    function onEnd(end: PointerEvent) {
      if (end.pointerId !== pointerId) return;
      cleanup();
      if (!dragging) return;
      suppressClickRef.current = true;
      window.setTimeout(() => {
        if (!cleanupRef.current) suppressClickRef.current = false;
      }, 0);
      // Son kare henüz çizilmemiş olsa bile bırakma konumu kesindir.
      options.onDrop({ x: end.clientX, y: end.clientY });
    }

    function onCancel(cancel: PointerEvent) {
      if (cancel.pointerId === pointerId) cleanup();
    }

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('blur', cleanup);
    cleanupRef.current = cleanup;
  }

  return { startDrag, dragLabel, chipRef, suppressClickRef };
}
