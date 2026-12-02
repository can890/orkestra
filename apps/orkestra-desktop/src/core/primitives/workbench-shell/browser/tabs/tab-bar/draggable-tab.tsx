import { useDraggable, useDroppable } from '@dnd-kit/core';
import { cn } from '@core/primitives/styling/browser/cn';
import { paneDropTargetId } from '../pane-drop-target';

export function DraggableTab({
  id,
  className,
  children,
}: {
  id: string;
  className?: string;
  children: React.ReactNode;
}) {
  const { attributes, listeners, setNodeRef: setDragRef } = useDraggable({ id });
  const { setNodeRef: setDropRef, isOver } = useDroppable({ id });

  return (
    <div
      ref={(el) => {
        setDragRef(el);
        setDropRef(el);
      }}
      className={cn('relative flex h-full shrink-0 items-center', className)}
      {...attributes}
      {...listeners}
    >
      {isOver && <DropIndicator />}
      {children}
    </div>
  );
}

function DropIndicator() {
  return <div className="pointer-events-none absolute inset-y-1 left-0 z-10 w-0.5 bg-foreground" />;
}

export function PaneDropZone({
  paneId,
  onDoubleClick,
}: {
  paneId: string;
  onDoubleClick?: () => void;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: paneDropTargetId({ kind: 'tab-strip', paneId }),
  });
  return (
    <div
      ref={setNodeRef}
      className="relative h-full min-w-3 flex-1"
      onDoubleClick={onDoubleClick}
    >
      {isOver && <DropIndicator />}
    </div>
  );
}
