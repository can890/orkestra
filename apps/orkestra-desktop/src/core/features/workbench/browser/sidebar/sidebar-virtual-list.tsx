import {
  closestCenter,
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  PointerSensor,
  pointerWithin,
  useDndContext,
  useSensor,
  useSensors,
  type ClientRect,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { observable, runInAction, type IObservableValue } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BoardDropTarget } from '@core/features/board/api/board-layout';
import {
  dropProjectOnMainArea,
  dropTaskOnMainArea,
} from '@core/features/board/api/browser/board-actions';
import { isBoardEligibleTask } from '@core/features/board/api/browser/board-eligibility';
import { isUnregisteredProject } from '@core/features/projects/api/browser/stores/project';
import { getProjectStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { projectViewDef } from '@core/features/projects/contributions/views';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { getTaskStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { type SidebarRow } from '@core/features/workbench/browser/sidebar/sidebar-store';
import { getSidebarStore } from '@core/features/workbench/contributions/browser/app-stores';
import { SIDEBAR_PROJECT_VISIBLE_TASKS_DEFAULT } from '@core/primitives/app-settings/api';
import {
  useViewParams,
  useWorkspaceSlots,
} from '@core/primitives/navigation/browser/navigation-hooks';
import { isFreeChatProjectId } from '@core/primitives/projects/api';
import { createDragFrame } from '@core/primitives/workbench-shell/browser/drag-frame';
import { SidebarProjectItem } from './project-item';
import { SidebarAttentionSection } from './sidebar-attention-section';
import { parseDndId, toProjectDndId, toTaskDndId } from './sidebar-dnd-ids';
import {
  isPointOverMainDropZone,
  resolveMainDropTarget,
  sidebarDragStore,
} from './sidebar-drag-store';
import { SidebarFreeChatsList } from './sidebar-free-chats';
import { SidebarSettledList } from './sidebar-settled-list';
import { SidebarTaskItem } from './task-item';

const TASK_ROW_HEIGHT = 36;
const PROJECT_ROW_HEIGHT = 36;
const PROJECT_MORE_ROW_HEIGHT = 30;
const PROJECT_GROUP_GAP = 10;

export const SidebarVirtualList = observer(function SidebarVirtualList() {
  const sidebarStore = getSidebarStore();
  const rows = sidebarStore.sidebarRows;
  const { currentView } = useWorkspaceSlots();
  const taskParams = useViewParams(taskViewDef) ?? {
    projectId: undefined,
    taskId: undefined,
  };
  const projectParams = useViewParams(projectViewDef) ?? { projectId: undefined };

  const scrollRef = useRef<HTMLDivElement>(null);
  const initialPointerYRef = useRef<number | null>(null);
  const initialScrollTopRef = useRef(0);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const stopTrackingRef = useRef<(() => void) | null>(null);
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  // Only the insertion line needs to render when the pointer moves between rows.
  const [dragPointerY] = useState(() => observable.box<number | null>(null));

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  // Proje başına görünen sohbet sayısı arayüz ayarından gelir; mağaza satırları buna göre kısaltır.
  const { value: interfaceSettings } = useAppSettingsKey('interface');
  const projectVisibleTasks =
    interfaceSettings?.sidebarProjectVisibleTasks ?? SIDEBAR_PROJECT_VISIBLE_TASKS_DEFAULT;
  useEffect(() => {
    sidebarStore.setProjectVisibleTaskLimit(projectVisibleTasks);
  }, [projectVisibleTasks, sidebarStore]);

  const activeTaskProjectExpanded =
    currentView === 'task' && taskParams.projectId
      ? sidebarStore.effectiveExpandedProjectIds.has(taskParams.projectId)
      : null;

  // Açık sohbet, proje listesi kısaltılmış olsa da kenar çubuğunda görünür kalır.
  const activeTaskId = currentView === 'task' ? (taskParams.taskId ?? null) : null;
  useEffect(() => {
    sidebarStore.setActiveTask(activeTaskId);
  }, [activeTaskId, sidebarStore]);

  const allDndIds = useMemo(
    () => rows.filter((row) => row.kind !== 'project-more').map(rowToDndId),
    [rows]
  );

  // A new key function invalidates the virtualizer's measurements for every row.
  const getItemKey = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return index;
      if (row.kind === 'project') return `project:${row.projectId}`;
      if (row.kind === 'project-more') return `more:${row.projectId}`;
      return `task:${row.projectId}:${row.taskId}`;
    },
    [rows]
  );
  const estimateSize = useCallback(
    (index: number) => {
      const row = rows[index];
      if (row?.kind === 'project') {
        return index === 0 ? PROJECT_ROW_HEIGHT : PROJECT_ROW_HEIGHT + PROJECT_GROUP_GAP;
      }
      if (row?.kind === 'project-more') {
        return PROJECT_MORE_ROW_HEIGHT;
      }
      return TASK_ROW_HEIGHT;
    },
    [rows]
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize,
    useFlushSync: activeDragId !== null,
    overscan: 8,
  });

  // Scroll the active project/task into view only when the navigation target itself
  // changes, plus the active task's project expansion state. Re-running on every
  // `rows` change would yank the user back to the active row whenever the
  // sidebar mutates (e.g. deleting an unrelated task), but direct navigation to a
  // task in a collapsed project needs one rerun after `revealProject`.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const firstRowKey =
    rows[0]?.kind === 'project'
      ? `project:${rows[0].projectId}`
      : rows[0]?.kind === 'task'
        ? `task:${rows[0].projectId}:${rows[0].taskId}`
        : '';
  const pendingScrollProjectId = sidebarStore.pendingScrollProjectId;

  useEffect(() => {
    virtualizer.measure();
  }, [firstRowKey, virtualizer]);

  useEffect(() => {
    if (!pendingScrollProjectId) return;
    const projectIndex = rows.findIndex(
      (row) => row.kind === 'project' && row.projectId === pendingScrollProjectId
    );
    if (projectIndex < 0) return;
    virtualizer.measure();
    virtualizer.scrollToIndex(projectIndex, { align: 'start' });
    sidebarStore.consumeScrollProject(pendingScrollProjectId);
  }, [pendingScrollProjectId, rows, sidebarStore, virtualizer]);

  useEffect(() => {
    let targetProjectId: string | null = null;
    let targetTaskId: string | null = null;

    if (currentView === 'task') {
      targetProjectId = taskParams.projectId ?? null;
      targetTaskId = taskParams.taskId ?? null;
    } else if (currentView === 'project') {
      targetProjectId = projectParams.projectId ?? null;
    }

    if (!targetProjectId) return;

    if (targetTaskId) {
      const activeTask = getTaskStore(targetProjectId, targetTaskId);
      if (activeTask?.data.isPinned) {
        return;
      }
    }

    const activeIndex = rowsRef.current.findIndex((row) => {
      if (targetTaskId) {
        return (
          row.kind === 'task' && row.taskId === targetTaskId && row.projectId === targetProjectId
        );
      }
      return row.kind === 'project' && row.projectId === targetProjectId;
    });

    if (activeIndex >= 0) {
      const parentRow = activeIndex > 0 ? rowsRef.current[activeIndex - 1] : undefined;
      const scrollIndex =
        targetTaskId && parentRow?.kind === 'project' && parentRow.projectId === targetProjectId
          ? activeIndex - 1
          : activeIndex;
      virtualizer.scrollToIndex(scrollIndex, { align: 'auto' });
    } else if (targetTaskId && !isFreeChatProjectId(targetProjectId)) {
      sidebarStore.revealTask(targetProjectId, targetTaskId);
    }
  }, [
    currentView,
    taskParams.projectId,
    taskParams.taskId,
    projectParams.projectId,
    activeTaskProjectExpanded,
    sidebarStore,
    virtualizer,
  ]);

  function setCurrentDragPointerY(pointerY: number | null) {
    runInAction(() => dragPointerY.set(pointerY));
  }

  // Tracks the real pointer for the whole drag: dnd-kit's own delta is scroll-adjusted, and only
  // the viewport position can be hit-tested against the main area.
  function startPointerTracking(activator: Event) {
    stopPointerTracking();
    const seed = getEventClientPoint(activator);
    pointerRef.current = seed;
    const frame = createDragFrame();
    const pointerId = 'pointerId' in activator ? activator.pointerId : null;
    const onRelease = (event: PointerEvent) => {
      if (pointerId !== null && event.pointerId !== pointerId) return;
      pointerRef.current = { x: event.clientX, y: event.clientY };
    };
    const onMove = (event: PointerEvent) => {
      if (pointerId !== null && event.pointerId !== pointerId) return;
      if (event.cancelable) event.preventDefault();
      const point = { x: event.clientX, y: event.clientY };
      pointerRef.current = point;
      frame.schedule(() => sidebarDragStore.updatePoint(point));
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onRelease, true);
    stopTrackingRef.current = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onRelease, true);
      frame.cancel();
    };
  }

  function stopPointerTracking() {
    stopTrackingRef.current?.();
    stopTrackingRef.current = null;
    pointerRef.current = null;
    sidebarDragStore.reset();
  }

  useEffect(() => stopPointerTracking, []);

  function handleDragStart(event: DragStartEvent) {
    startPointerTracking(event.activatorEvent);
    const activeId = String(event.active.id);
    const parsed = parseDndId(activeId);
    sidebarDragStore.start(
      isDraggedItemDroppable(activeId),
      false,
      dragLabelForDndId(activeId),
      parsed?.kind === 'task' ? parsed.taskId : null
    );
    const pointerY = getEventClientY(event.activatorEvent);
    initialPointerYRef.current = pointerY;
    initialScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
    setActiveDragId(activeId);
    setCurrentDragPointerY(pointerY);
  }

  function handleDragMove(event: DragMoveEvent) {
    const initialPointerY = initialPointerYRef.current;
    if (initialPointerY === null) return;
    // dnd-kit's `delta` is scroll-adjusted: pointer travel plus however far the list has
    // scrolled since the drag started. `over.rect` reads in viewport space, so strip the
    // scroll component to keep the pointer in viewport space for the above/below decision.
    const scrollTop = scrollRef.current?.scrollTop ?? initialScrollTopRef.current;
    const scrollDelta = scrollTop - initialScrollTopRef.current;
    setCurrentDragPointerY(initialPointerY + event.delta.y - scrollDelta);
  }

  function clearDragPointerY() {
    stopPointerTracking();
    initialPointerYRef.current = null;
    setActiveDragId(null);
    setCurrentDragPointerY(null);
  }

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    const pointerY = dragPointerY.get();
    // Decided before the state is cleared: a drop that ends over the main area opens the item in
    // the hovered direction (left/right side-by-side or top/bottom stacked).
    const activeId = String(active.id);
    const parsed = parseDndId(activeId);
    const draggedTaskId = parsed?.kind === 'task' ? parsed.taskId : null;
    const hit = resolveMainDropTarget(pointerRef.current, draggedTaskId);
    const droppable = sidebarDragStore.droppable;
    clearDragPointerY();
    if (hit) {
      if (droppable) {
        dropDraggedItemOnMainArea(activeId, {
          side: hit.side,
          ...(hit.targetTaskId ? { targetTaskId: hit.targetTaskId } : {}),
        });
      }
      return;
    }
    if (!over || active.id === over.id) return;
    const aParsed = parseDndId(String(active.id));
    const oParsed = parseDndId(String(over.id));
    if (!aParsed || !oParsed) return;

    const isAbove = isCursorAbove(pointerY, active.rect.current.translated, over.rect);

    if (
      aParsed.kind === 'task' &&
      oParsed.kind === 'task' &&
      isFreeChatProjectId(aParsed.projectId) &&
      isFreeChatProjectId(oParsed.projectId)
    ) {
      // "Sohbetler" listesi proje ağacının `rows` dizisinde yer almaz; sırası mağazada tutulur.
      getSidebarStore().dropFreeChat(aParsed.taskId, oParsed.taskId, isAbove);
    } else if (aParsed.kind === 'project') {
      const overRowIdx = rows.findIndex((r) => rowToDndId(r) === String(over.id));
      if (overRowIdx === -1) return;
      const insertionRowIdx = isAbove ? overRowIdx : overRowIdx + 1;
      const ids = getSidebarStore()
        .orderedProjects.map((p) => (p.state === 'unregistered' ? p.id : (p.data?.id ?? '')))
        .filter(Boolean);
      const oldIdx = ids.indexOf(aParsed.projectId);
      if (oldIdx === -1) return;
      const projectsAbove = rows
        .slice(0, insertionRowIdx)
        .filter((r) => r.kind === 'project').length;
      let newIdx = projectsAbove;
      if (newIdx > oldIdx) newIdx -= 1;
      if (newIdx === oldIdx) return;
      getSidebarStore().setProjectOrder(arrayMove(ids, oldIdx, newIdx));
    } else if (oParsed.kind === 'task' && oParsed.projectId === aParsed.projectId) {
      const projectId = aParsed.projectId;
      const taskIds = rows
        .filter(
          (r): r is Extract<SidebarRow, { kind: 'task' }> =>
            r.kind === 'task' && r.projectId === projectId
        )
        .map((r) => r.taskId);
      const oldIdx = taskIds.indexOf(aParsed.taskId);
      const overTaskIdx = taskIds.indexOf(oParsed.taskId);
      if (oldIdx === -1 || overTaskIdx === -1) return;
      let newIdx = isAbove ? overTaskIdx : overTaskIdx + 1;
      if (newIdx > oldIdx) newIdx -= 1;
      if (newIdx === oldIdx) return;
      sidebarStore.setVisibleTaskOrder(
        projectId,
        sidebarStore.taskIdsForProject(projectId),
        arrayMove(taskIds, oldIdx, newIdx)
      );
    }
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={sidebarCollision}
      measuring={{ droppable: { strategy: MeasuringStrategy.WhileDragging } }}
      autoScroll={{ threshold: { x: 0, y: 0.18 }, acceleration: 8, interval: 5 }}
      onDragStart={handleDragStart}
      onDragMove={handleDragMove}
      onDragEnd={handleDragEnd}
      onDragCancel={clearDragPointerY}
    >
      <SortableContext items={allDndIds} strategy={verticalListSortingStrategy}>
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 pt-1 pb-3">
          <SidebarAttentionSection section="waiting" />
          <SidebarAttentionSection section="snoozed" />
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((vItem) => {
              const row = rows[vItem.index];
              if (!row) return null;
              const dndId = rowToDndId(row);
              const vStyle: React.CSSProperties = {
                position: 'absolute',
                top: vItem.start,
                left: 0,
                width: '100%',
                height: `${vItem.size}px`,
              };
              if (row.kind === 'project') {
                return (
                  <SortableRow
                    key={row.projectId}
                    dndId={dndId}
                    style={{
                      ...vStyle,
                      paddingTop: vItem.index > 0 ? `${PROJECT_GROUP_GAP}px` : undefined,
                    }}
                  >
                    <SidebarProjectItem projectId={row.projectId} />
                  </SortableRow>
                );
              }
              if (row.kind === 'project-more') {
                return (
                  <div key={`more:${row.projectId}`} style={vStyle} className="flex items-center">
                    <button
                      type="button"
                      onClick={() => sidebarStore.toggleShowAllTasks(row.projectId)}
                      className="flex h-[28px] w-full cursor-pointer items-center gap-1.5 rounded-lg pr-2 pl-5 text-left text-[12px] text-foreground-tertiary-passive transition-colors hover:bg-white/[0.045] hover:text-foreground-secondary"
                    >
                      {row.expanded ? (
                        <>
                          <ChevronUp className="size-3.5 shrink-0 opacity-70" />
                          <span>Daha az göster</span>
                        </>
                      ) : (
                        <>
                          <ChevronDown className="size-3.5 shrink-0 opacity-70" />
                          <span>Daha fazla göster</span>
                          <span className="text-[11px] tabular-nums opacity-65">
                            ({row.hiddenCount})
                          </span>
                        </>
                      )}
                    </button>
                  </div>
                );
              }
              return (
                <SortableRow key={`${row.projectId}:${row.taskId}`} dndId={dndId} style={vStyle}>
                  <SidebarTaskItem projectId={row.projectId} taskId={row.taskId} />
                </SortableRow>
              );
            })}
          </div>
          <SidebarFreeChatsList />
          <SidebarSettledList />
          {(sidebarStore.searchQuery.trim().length > 0 || sidebarStore.statusFilter !== 'all') &&
            rows.length === 0 &&
            sidebarStore.freeChatEntries.length === 0 &&
            sidebarStore.settledEntries.length === 0 &&
            sidebarStore.snoozedEntries.length === 0 &&
            sidebarStore.waitingEntries.length === 0 &&
            sidebarStore.pinnedSidebarEntries.length === 0 && (
              <p className="px-2 py-4 text-center text-xs text-foreground-tertiary-passive">
                Eşleşen sohbet veya görev bulunamadı.
              </p>
            )}
        </div>
      </SortableContext>
      <DragOverlay dropAnimation={null}>
        {activeDragId ? <DragOverlayContent dndId={activeDragId} /> : null}
      </DragOverlay>
      <InsertionIndicator pointerY={dragPointerY} />
    </DndContext>
  );
});

function rowToDndId(row: SidebarRow): string {
  if (row.kind === 'project') return toProjectDndId(row.projectId);
  if (row.kind === 'project-more') return `more::${row.projectId}`;
  return toTaskDndId(row.projectId, row.taskId);
}

// Project drags consider every visible row so dropping over a task maps to its
// owning project in onDragEnd without changing the virtualized list mid-drag.
// Task drags stay restricted to their own project's tasks.
const sidebarCollision: CollisionDetection = (args) => {
  // Over the main area nothing in the sidebar may match, or the nearest row would show an
  // insertion line and a drop would reorder.
  if (args.pointerCoordinates && isPointOverMainDropZone(args.pointerCoordinates)) return [];
  const activeId = String(args.active.id);
  const parsed = parseDndId(activeId);
  if (!parsed) return [];
  const containers = args.droppableContainers.filter((c) => {
    const id = String(c.id);
    if (id === activeId) return false;
    if (parsed.kind === 'task') {
      const cParsed = parseDndId(id);
      if (isFreeChatProjectId(parsed.projectId)) {
        return cParsed?.kind === 'task' && isFreeChatProjectId(cParsed.projectId);
      }
      return cParsed?.kind === 'task' && cParsed.projectId === parsed.projectId;
    }
    return true;
  });
  const filteredArgs = { ...args, droppableContainers: containers };
  const pointerCollisions = pointerWithin(filteredArgs);
  return pointerCollisions.length > 0 ? pointerCollisions : closestCenter(filteredArgs);
};

function isDraggedItemDroppable(dndId: string): boolean {
  const parsed = parseDndId(dndId);
  if (!parsed) return false;
  if (parsed.kind === 'project') {
    const project = getProjectStore(parsed.projectId);
    return !!project && !isUnregisteredProject(project);
  }
  const task = getTaskStore(parsed.projectId, parsed.taskId);
  return !!task && isBoardEligibleTask(task);
}

function dragLabelForDndId(dndId: string): string | null {
  const parsed = parseDndId(dndId);
  if (!parsed) return null;
  if (parsed.kind === 'project') {
    return getProjectStore(parsed.projectId)?.name ?? null;
  }
  return getTaskStore(parsed.projectId, parsed.taskId)?.data.name ?? null;
}

function dropDraggedItemOnMainArea(dndId: string, dropTarget?: BoardDropTarget): void {
  const parsed = parseDndId(dndId);
  if (!parsed) return;
  if (parsed.kind === 'project') dropProjectOnMainArea(parsed.projectId, dropTarget);
  else dropTaskOnMainArea({ projectId: parsed.projectId, taskId: parsed.taskId }, dropTarget);
}

function getEventClientPoint(event: Event): { x: number; y: number } | null {
  if ('clientX' in event && typeof event.clientX === 'number' && 'clientY' in event) {
    return { x: event.clientX, y: (event as MouseEvent).clientY };
  }
  return null;
}

function getEventClientY(event: Event): number | null {
  if ('clientY' in event && typeof event.clientY === 'number') return event.clientY;
  if (typeof TouchEvent !== 'undefined' && event instanceof TouchEvent) {
    const touch = event.touches[0] ?? event.changedTouches[0];
    return touch?.clientY ?? null;
  }
  return null;
}

function isCursorAbove(
  pointerY: number | null,
  translated: ClientRect | null,
  overRect: ClientRect
): boolean {
  if (pointerY !== null) return pointerY < overRect.top + overRect.height / 2;
  if (!translated) return true;
  const cursorY = translated.top + translated.height / 2;
  const overCenterY = overRect.top + overRect.height / 2;
  return cursorY < overCenterY;
}

function DragOverlayContent({ dndId }: { dndId: string }) {
  const parsed = parseDndId(dndId);
  if (!parsed) return null;
  return (
    <div className="px-3">
      <div className="rounded-lg bg-background-tertiary-2 shadow-md">
        {parsed.kind === 'project' ? (
          <SidebarProjectItem projectId={parsed.projectId} />
        ) : (
          <SidebarTaskItem
            projectId={parsed.projectId}
            taskId={parsed.taskId}
            rowVariant={isFreeChatProjectId(parsed.projectId) ? 'pinned' : 'underProject'}
          />
        )}
      </div>
    </div>
  );
}

const InsertionIndicator = observer(function InsertionIndicator({
  pointerY,
}: {
  pointerY: IObservableValue<number | null>;
}) {
  const { active, over } = useDndContext();
  if (!active || !over || active.id === over.id) return null;
  const activeParsed = parseDndId(String(active.id));
  const overParsed = parseDndId(String(over.id));
  if (!activeParsed || !overParsed) return null;
  if (
    activeParsed.kind === 'project' &&
    overParsed.kind === 'task' &&
    overParsed.projectId === activeParsed.projectId
  ) {
    return null;
  }
  const overRect = over.rect;
  if (!overRect) return null;
  const isAbove = isCursorAbove(pointerY.get(), active.rect.current.translated, overRect);
  const top = isAbove ? overRect.top : overRect.top + overRect.height;
  return createPortal(
    <div
      className="bg-primary"
      style={{
        position: 'fixed',
        left: overRect.left + 8,
        top: top - 1.5,
        width: Math.max(0, overRect.width - 16),
        height: 3,
        borderRadius: 2,
        pointerEvents: 'none',
        zIndex: 9999,
      }}
    />,
    document.body
  );
});

interface SortableRowProps {
  dndId: string;
  style: React.CSSProperties;
  children: React.ReactNode;
}

function SortableRow({ dndId, style, children }: SortableRowProps) {
  const { setNodeRef, transform, transition, isDragging, listeners } = useSortable({
    id: dndId,
  });

  const combinedStyle: React.CSSProperties = {
    ...style,
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
    zIndex: isDragging ? 1 : 'auto',
  };

  return (
    <div ref={setNodeRef} style={combinedStyle} {...listeners}>
      {children}
    </div>
  );
}
