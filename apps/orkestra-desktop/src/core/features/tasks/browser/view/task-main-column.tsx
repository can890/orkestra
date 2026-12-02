import {
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  Button,
  Tooltip,
  Resizable,
  useResizableDefaultLayout,
} from '@orkestra/ui/react/primitives';
import { Columns2, Maximize2, Minimize2, Rows2 } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useTaskSurface } from '@core/features/tasks/api/browser/hooks/task-surface-context';
import {
  splitPanePanelId,
  taskPanelLayoutsMemento,
} from '@core/features/tasks/contributions/mementos';
import {
  isTerminalDrawerDragData,
  type TerminalDrawerDragData,
} from '@core/features/terminals/api/browser/task-terminal/terminal-drag';
import { useTaskComposition } from '@core/features/workbench/api/browser/task-composition-context';
import { PaneProvider } from '@core/features/workbench/contributions/browser/tabs/pane-provider';
import { createLayoutStorage, type MementoLayoutStorage } from '@core/primitives/mementos/browser';
import type { PaneLayoutNode } from '@core/primitives/workbench-shell/api/pane-layout';
import { PaneContent } from '@core/primitives/workbench-shell/browser/tabs/pane-content';
import { isPaneSplitDropTargetId } from '@core/primitives/workbench-shell/browser/tabs/pane-drop-target';
import type { Pane as PaneGroup } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import { TabDragPreview } from '@core/primitives/workbench-shell/browser/tabs/tab-bar/tab-drag-preview';
import { NewTabButton } from '../new-tab-button';
import { PaneEmptyState } from '../pane-empty-state';

type ActiveDrag =
  | { kind: 'tab'; tabId: string }
  | { kind: 'terminal'; terminal: TerminalDrawerDragData };

const collisionDetection: CollisionDetection = (args) => {
  const collisions = pointerWithin(args);
  const splitZones = collisions.filter((collision) =>
    isPaneSplitDropTargetId(String(collision.id))
  );
  return splitZones.length > 0 ? splitZones : collisions;
};

export const TaskMainColumn = observer(function TaskMainColumn() {
  const taskView = useTaskComposition();
  const { paneLayout } = taskView;
  const surface = useTaskSurface();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const [activeDrag, setActiveDrag] = useState<ActiveDrag | null>(null);
  const effectiveMaximizedPaneId = paneLayout.effectiveMaximizedPaneId ?? null;
  const autoMaximizedSurface = paneLayout.autoMaximizedSurface ?? false;

  // Eğer yan paneli büyütürken Pano karosunu da otomatik büyüttüysek, panel küçültüldüğünde
  // veya yan sekme kapatıldığında Pano karosunu eski ızgarasına geri döndür.
  useEffect(() => {
    if (!effectiveMaximizedPaneId && autoMaximizedSurface) {
      paneLayout.setAutoMaximizedSurface?.(false);
      surface?.setMaximized?.(false);
    }
  }, [effectiveMaximizedPaneId, autoMaximizedSurface, paneLayout, surface]);

  const prevSurfaceMaximizedRef = useRef(surface?.isMaximized ?? false);
  useEffect(() => {
    const wasMaximized = prevSurfaceMaximizedRef.current;
    const isNowMaximized = surface?.isMaximized ?? false;
    prevSurfaceMaximizedRef.current = isNowMaximized;
    if (wasMaximized && !isNowMaximized && autoMaximizedSurface) {
      paneLayout.setAutoMaximizedSurface?.(false);
    }
  }, [surface?.isMaximized, autoMaximizedSurface, paneLayout]);

  // One storage facade per composition. TaskMainColumn renders below the task
  // view's space.isHydrated gate, so synchronous reads are safe by contract.
  const layoutStorage = useMemo(
    () => createLayoutStorage(taskView.space, taskPanelLayoutsMemento),
    [taskView.space]
  );

  const handleDragStart = (event: DragStartEvent) => {
    const terminalDragData = event.active.data.current;
    if (isTerminalDrawerDragData(terminalDragData)) {
      setActiveDrag({ kind: 'terminal', terminal: terminalDragData });
      return;
    }
    setActiveDrag({ kind: 'tab', tabId: event.active.id as string });
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveDrag(null);
    if (!event.over) return;

    const terminalDragData = event.active.data.current;
    if (isTerminalDrawerDragData(terminalDragData)) {
      const overId = String(event.over.id);
      const destination = paneLayout.materializeDropDestination(overId);
      if (!destination) return;
      paneLayout.setActiveGroup(destination.paneId);
      paneLayout.open(
        'terminal',
        { terminalId: terminalDragData.terminalId },
        { target: { paneId: destination.paneId } }
      );
      return;
    }

    paneLayout.handleDragEnd(event.active.id as string, event.over.id as string);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={() => setActiveDrag(null)}
    >
      <div className="h-full min-h-0 w-full overflow-hidden">
        <SplitPaneLayout storage={layoutStorage} />
      </div>
      <DragOverlay dropAnimation={null}>
        {activeDrag?.kind === 'tab' ? (
          <TabDragPreview tabId={activeDrag.tabId} />
        ) : activeDrag?.kind === 'terminal' ? (
          <TerminalDragPreview label={activeDrag.terminal.label} />
        ) : null}
      </DragOverlay>
    </DndContext>
  );
});

const SplitPaneContent = observer(function SplitPaneContent({ group }: { group: PaneGroup }) {
  const { paneLayout } = useTaskComposition();
  const surface = useTaskSurface();
  const canSplit = group.pane.resolvedTabs.length >= 2 && paneLayout.canInsertPane;
  const isSplit = paneLayout.groups.length > 1;
  const isMaximized = paneLayout.effectiveMaximizedPaneId === group.paneId;
  const firstTabKind = group.pane.resolvedTabs[0]?.kind;
  const isConversationPane = group.pane.resolvedTabs.some(
    (tab) => tab.kind === 'acp-chat' || tab.kind === 'conversation'
  );
  const singleConversationPane =
    paneLayout.groups.length === 1 &&
    group.pane.resolvedTabs.length === 1 &&
    (firstTabKind === 'acp-chat' || firstTabKind === 'conversation');
  const showNewTabButton = !isConversationPane;
  const hasTrailingActions = canSplit || isSplit || showNewTabButton;

  const handleToggleMaximize = () => {
    const nextMaximized = paneLayout.toggleMaximizePane?.(group.paneId) ?? false;
    if (nextMaximized) {
      if (surface?.setMaximized && !surface.isMaximized) {
        paneLayout.setAutoMaximizedSurface?.(true);
        surface.setMaximized(true);
      }
    } else if (paneLayout.autoMaximizedSurface) {
      paneLayout.setAutoMaximizedSurface?.(false);
      surface?.setMaximized?.(false);
    }
  };

  return (
    <PaneProvider
      group={group}
      canSplit={canSplit}
      splitPane={() => {
        paneLayout.setActiveGroup(group.paneId);
        paneLayout.splitRight();
      }}
      splitPaneDown={() => {
        paneLayout.setActiveGroup(group.paneId);
        paneLayout.splitDown();
      }}
    >
      <PaneContent
        hideTabBar={singleConversationPane}
        emptyState={<PaneEmptyState />}
        onTabBarEmptyDoubleClick={isSplit ? handleToggleMaximize : undefined}
        trailingSlot={
          hasTrailingActions ? (
            <>
              {canSplit && (
                <>
                  <Tooltip.Root>
                    <Tooltip.Trigger
                      render={
                        <Button
                          size="sm"
                          icon
                          variant="ghost"
                          aria-label="Paneli sağa böl"
                          onClick={() => {
                            paneLayout.setActiveGroup(group.paneId);
                            paneLayout.splitRight();
                          }}
                        >
                          <Columns2 className="size-3.5" />
                        </Button>
                      }
                    />
                    <Tooltip.Content>Paneli sağa böl</Tooltip.Content>
                  </Tooltip.Root>
                  <Tooltip.Root>
                    <Tooltip.Trigger
                      render={
                        <Button
                          size="sm"
                          icon
                          variant="ghost"
                          aria-label="Paneli alta böl"
                          onClick={() => {
                            paneLayout.setActiveGroup(group.paneId);
                            paneLayout.splitDown();
                          }}
                        >
                          <Rows2 className="size-3.5" />
                        </Button>
                      }
                    />
                    <Tooltip.Content>Paneli alta böl</Tooltip.Content>
                  </Tooltip.Root>
                </>
              )}
              {isSplit && (
                <Tooltip.Root>
                  <Tooltip.Trigger
                    render={
                      isMaximized ? (
                        <Button
                          size="xs"
                          variant="secondary"
                          aria-label="Paneli küçült"
                          className="h-6 gap-1 px-2 text-xs"
                          onClick={handleToggleMaximize}
                        >
                          <Minimize2 className="size-3.5" />
                          <span>Küçült</span>
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          icon
                          variant="ghost"
                          aria-label="Paneli büyüt"
                          onClick={handleToggleMaximize}
                        >
                          <Maximize2 className="size-3.5" />
                        </Button>
                      )
                    }
                  />
                  <Tooltip.Content>
                    {isMaximized ? 'Bölünmüş görünüme dön' : 'Paneli büyüt (çift tık)'}
                  </Tooltip.Content>
                </Tooltip.Root>
              )}
              {showNewTabButton && <NewTabButton />}
            </>
          ) : undefined
        }
      />
    </PaneProvider>
  );
});

export const SplitPaneLayout = observer(function SplitPaneLayout({
  storage,
}: {
  storage: MementoLayoutStorage;
}) {
  const { paneLayout } = useTaskComposition();
  return <PaneTree node={paneLayout.layout} storage={storage} />;
});

function nodePanelId(node: PaneLayoutNode): string {
  return node.kind === 'pane' ? splitPanePanelId(node.paneId) : `split:${node.id}`;
}

function containsPane(node: PaneLayoutNode, paneId: string): boolean {
  if (node.kind === 'pane') return node.paneId === paneId;
  return node.children.some((child) => containsPane(child, paneId));
}

const PaneTree = observer(function PaneTree({
  node,
  storage,
}: {
  node: PaneLayoutNode;
  storage: MementoLayoutStorage;
}) {
  const { paneLayout } = useTaskComposition();
  if (node.kind === 'pane') {
    const group = paneLayout.groups.find((group) => group.paneId === node.paneId);
    return group ? <SplitPaneContent group={group} /> : null;
  }
  return <PaneBranch node={node} storage={storage} />;
});

const PaneBranch = observer(function PaneBranch({
  node,
  storage,
}: {
  node: Extract<PaneLayoutNode, { kind: 'split' }>;
  storage: MementoLayoutStorage;
}) {
  const { paneLayout, taskId } = useTaskComposition();
  const panelIds = node.children.map(nodePanelId);
  const maximizedPaneId = paneLayout.effectiveMaximizedPaneId ?? null;
  const branchHasMaximized = maximizedPaneId !== null && containsPane(node, maximizedPaneId);
  // `id` is the persisted layout key (unchanged); the DOM group id is unique per task because
  // the library resolves group state by id across the whole document.
  const id = node.id === 'legacy' ? 'task-main-split' : `task-main-split-${node.id}`;
  const { defaultLayout, onLayoutChanged } = useResizableDefaultLayout({ id, panelIds, storage });
  return (
    <Resizable.Group
      orientation={node.axis}
      id={`${id}--${taskId}`}
      data-has-maximized={branchHasMaximized ? 'true' : undefined}
      defaultLayout={defaultLayout}
      onLayoutChanged={(layout) => {
        if (paneLayout.effectiveMaximizedPaneId) return;
        onLayoutChanged(layout);
      }}
    >
      {node.children.map((child, index) => {
        const isMaximizedBranch =
          branchHasMaximized && maximizedPaneId !== null && containsPane(child, maximizedPaneId);
        const isHiddenByMaximize = branchHasMaximized && !isMaximizedBranch;
        return (
          <Fragment key={nodePanelId(child)}>
            {index > 0 && <Resizable.Handle />}
            <Resizable.Panel
              id={nodePanelId(child)}
              defaultSize={`${defaultLayout?.[nodePanelId(child)] ?? 100 / node.children.length}%`}
              minSize={node.axis === 'horizontal' ? '120px' : '100px'}
              data-pane-maximize={
                isHiddenByMaximize ? 'hidden' : isMaximizedBranch ? 'expanded' : undefined
              }
              onPointerDown={() => {
                if (child.kind === 'pane') paneLayout.setActiveGroup(child.paneId);
              }}
            >
              <PaneTree node={child} storage={storage} />
            </Resizable.Panel>
          </Fragment>
        );
      })}
    </Resizable.Group>
  );
});

function TerminalDragPreview({ label }: { label: string }) {
  return (
    <div className="surface-paper flex cursor-grabbing items-center gap-1.5 rounded-md border border-border bg-(--em-surface) px-2 py-1 text-sm opacity-80 shadow-lg">
      <span className="max-w-[200px] truncate">{label}</span>
    </div>
  );
}
