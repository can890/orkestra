import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Popover, toast } from '@orkestra/ui/react/primitives';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Laptop,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  Server,
  Settings2,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BoardDropTarget } from '@core/features/board/api/board-layout';
import {
  canDropNewTaskOnMainArea,
  dropTaskOnMainArea,
  openCreatedTask,
} from '@core/features/board/api/browser/board-actions';
import {
  isPointOverMainDropZone,
  resolveMainDropTarget,
} from '@core/features/board/api/browser/board-drag-store';
import { nextDefaultConversationTitle } from '@core/features/conversations/api/browser/conversation-title-utils';
import { resolveQuickConversationAgent } from '@core/features/conversations/api/browser/quick-conversation';
import { getMachinesStore } from '@core/features/machines/contributions/app-stores';
import { ConnectionStatusDot } from '@core/features/machines/contributions/browser/connection-status-dot';
import { getProjectManagerStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { settingsViewDef } from '@core/features/settings/contributions/views';
import { getTaskManagerStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { getSidebarStore } from '@core/features/workbench/contributions/browser/app-stores';
import { log } from '@core/primitives/logging/browser/logger';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { FREE_CHAT_PROJECT_ID } from '@core/primitives/projects/api';
import type { ConnectionState, SshConfig } from '@core/primitives/ssh/api';
import { toTaskDndId } from './sidebar-dnd-ids';
import { sidebarDragStore } from './sidebar-drag-store';
import { SidebarGroup, SidebarMenu, SidebarMenuButton } from './sidebar-primitives';
import { PROJECT_INITIAL_VISIBLE_TASKS } from './sidebar-store';
import { SidebarTaskItem } from './task-item';

type SshMachineOption = SshConfig & { id: string };

type FreeChatStartTarget =
  | { type: 'local'; label: string }
  | { type: 'ssh'; connectionId: string; label: string };

interface FreeChatDragChipState {
  x: number;
  y: number;
  label: string;
  isSsh: boolean;
}

const FREE_CHAT_DRAG_THRESHOLD_PX = 6;

function getLocalMachineLabel(): string {
  if (typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent)) {
    return 'Mac';
  }
  return 'Yerel Bilgisayar';
}

function readConfiguredSshMachines(): SshMachineOption[] {
  try {
    return getMachinesStore().connections.filter(
      (connection): connection is SshMachineOption =>
        typeof connection.id === 'string' && connection.id.length > 0
    );
  } catch {
    return [];
  }
}

function readSshMachineState(connectionId: string): ConnectionState {
  try {
    return getMachinesStore().stateFor(connectionId);
  } catch {
    return 'disconnected';
  }
}

function sshStatusLabel(state: ConnectionState): string {
  switch (state) {
    case 'connected':
      return 'Bağlı';
    case 'connecting':
    case 'reconnecting':
      return 'Bağlanıyor…';
    default:
      return 'Bağlan';
  }
}

/**
 * Herhangi bir proje veya git deposu seçmeden doğrudan yeni sohbet başlatmaya yarayan üst buton.
 * Kayıtlı SSH makineleri varsa (ör. Huawei veya diğer SSH sunucuları) önce çalışma makinesini sorar.
 */
export const SidebarNewChatButton = observer(function SidebarNewChatButton() {
  const { navigate } = useNavigate();
  const [creating, setCreating] = useState(false);
  const [creatingLabel, setCreatingLabel] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragChip, setDragChip] = useState<FreeChatDragChipState | null>(null);
  const suppressClickRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupDragRef.current?.(), []);

  const localLabel = getLocalMachineLabel();
  const sshMachines = readConfiguredSshMachines();
  const sortedSshMachines = [...sshMachines].sort((a, b) => {
    const aConnected = readSshMachineState(a.id) === 'connected' ? 0 : 1;
    const bConnected = readSshMachineState(b.id) === 'connected' ? 0 : 1;
    return aConnected - bConnected;
  });

  const handleStartFreeChat = async (target: FreeChatStartTarget, dropTarget?: BoardDropTarget) => {
    if (creating) return;
    if (dropTarget && !canDropNewTaskOnMainArea()) {
      toast('Pano dolu (en fazla 6 sohbet)');
      return;
    }
    setPickerOpen(false);
    setCreating(true);
    setCreatingLabel(target.type === 'ssh' ? target.label : null);
    try {
      const projectManager = getProjectManagerStore();
      let project;
      let agent;
      if (target.type === 'ssh') {
        // SSH makinesinde önce bağlantıyı ve uzak sohbet alanını hazırla, ardından o makinedeki ajanı seç.
        project = await projectManager.ensureFreeChatProject({
          type: 'ssh',
          connectionId: target.connectionId,
        });
        if (!project || !project.repositoryWorkspaceId) {
          toast.error(`${target.label} üzerinde sohbet ortamı hazırlanamadı.`);
          return;
        }
        agent = await resolveQuickConversationAgent(target.connectionId);
      } else {
        [project, agent] = await Promise.all([
          projectManager.ensureFreeChatProject({ type: 'local' }),
          resolveQuickConversationAgent(),
        ]);
        if (!project || !project.repositoryWorkspaceId) {
          toast.error('Sohbet ortamı hazırlanamadı.');
          return;
        }
      }

      const taskManager = getTaskManagerStore(project.id);
      if (!taskManager) {
        toast.error(
          target.type === 'ssh'
            ? `${target.label} sohbet yöneticisi hazır değil.`
            : 'Sohbet yöneticisi hazır değil.'
        );
        return;
      }

      const taskId = crypto.randomUUID();
      const createdPromise = taskManager.createTask({
        id: taskId,
        projectId: project.id,
        taskConfig: {
          version: '1',
          name: 'Yeni sohbet',
          initialConversation: {
            ...agent,
            id: crypto.randomUUID(),
            title: nextDefaultConversationTitle(agent.provider, []),
          },
        },
        workspaceConfig: {
          version: '2',
          git: { kind: 'none' },
          workspace: {
            kind: 'repository-instance',
            workspaceId: project.repositoryWorkspaceId,
          },
        },
      });
      if (dropTarget) {
        dropTaskOnMainArea({ projectId: project.id, taskId }, dropTarget);
      } else {
        openCreatedTask({ projectId: project.id, taskId }, navigate);
      }
      void createdPromise.catch((error: unknown) => {
        log.error('Serbest sohbet başlatılamadı', error);
        toast.error(
          target.type === 'ssh'
            ? `${target.label} üzerinde sohbet başlatılamadı`
            : 'Sohbet başlatılamadı',
          {
            description: error instanceof Error ? error.message : String(error),
          }
        );
      });
    } catch (error) {
      log.error('Serbest sohbet başlatılamadı', error);
      toast.error(
        target.type === 'ssh'
          ? `${target.label} üzerinde sohbet başlatılamadı`
          : 'Sohbet başlatılamadı',
        {
          description: error instanceof Error ? error.message : String(error),
        }
      );
    } finally {
      setCreating(false);
      setCreatingLabel(null);
    }
  };

  const startFreeChatDragToBoard = (
    e: React.PointerEvent<HTMLButtonElement>,
    target: FreeChatStartTarget
  ) => {
    e.stopPropagation();
    if (e.button !== 0 || creating) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const dragLabel = `${target.label} · Yeni sohbet`;
    let dragging = false;

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onCancel, true);
      cleanupDragRef.current = null;
      setDragChip(null);
      sidebarDragStore.reset();
    };

    const onMove = (moveEvent: PointerEvent) => {
      const point = { x: moveEvent.clientX, y: moveEvent.clientY };
      if (!dragging) {
        if (Math.hypot(point.x - startX, point.y - startY) < FREE_CHAT_DRAG_THRESHOLD_PX) return;
        dragging = true;
        suppressClickRef.current = true;
        setPickerOpen(false);
        sidebarDragStore.start(true, isPointOverMainDropZone(point), dragLabel, null);
      }
      sidebarDragStore.updatePoint(point);
      setDragChip({
        x: point.x,
        y: point.y,
        label: dragLabel,
        isSsh: target.type === 'ssh',
      });
    };

    const onEnd = (endEvent: PointerEvent) => {
      const point = { x: endEvent.clientX, y: endEvent.clientY };
      const hit = dragging ? resolveMainDropTarget(point, null) : null;
      cleanup();
      if (hit) {
        void handleStartFreeChat(target, {
          side: hit.side,
          ...(hit.targetTaskId ? { targetTaskId: hit.targetTaskId } : {}),
        });
      }
      if (dragging) {
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      }
    };

    const onCancel = () => {
      cleanup();
      suppressClickRef.current = false;
    };

    cleanupDragRef.current?.();
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onCancel, true);
    cleanupDragRef.current = cleanup;
  };

  const dragChipPortal =
    dragChip && typeof document !== 'undefined'
      ? createPortal(
          <div
            data-testid="free-chat-drag-chip"
            className="pointer-events-none fixed z-[9999] flex max-w-64 items-center gap-1.5 truncate rounded-md border border-border bg-background-tertiary-2 px-2.5 py-1 text-xs font-medium text-foreground shadow-lg"
            style={{ left: dragChip.x + 12, top: dragChip.y + 8 }}
          >
            {dragChip.isSsh ? (
              <Server className="size-3.5 shrink-0 text-foreground-muted" />
            ) : (
              <Laptop className="size-3.5 shrink-0 text-foreground-muted" />
            )}
            <span className="truncate">{dragChip.label}</span>
          </div>,
          document.body
        )
      : null;

  const buttonLabel = creating
    ? creatingLabel
      ? `${creatingLabel} hazırlanıyor…`
      : 'Hazırlanıyor…'
    : 'Yeni sohbet';

  if (sortedSshMachines.length === 0) {
    const localTarget: FreeChatStartTarget = { type: 'local', label: localLabel };
    return (
      <>
        <SidebarGroup className="mb-0 flex shrink-0 flex-col pt-1">
          <div className="px-3 pb-1">
            <SidebarMenuButton
              type="button"
              onPointerDown={(e) => startFreeChatDragToBoard(e, localTarget)}
              onClick={() => {
                if (suppressClickRef.current) return;
                void handleStartFreeChat(localTarget);
              }}
              disabled={creating}
              aria-label="Yeni sohbet"
              className="w-full select-none justify-start gap-2 font-medium text-foreground"
            >
              {creating ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
              ) : (
                <MessageSquarePlus className="h-4 w-4 shrink-0" />
              )}
              <span className="truncate">{buttonLabel}</span>
            </SidebarMenuButton>
          </div>
        </SidebarGroup>
        {dragChipPortal}
      </>
    );
  }

  return (
    <>
      <SidebarGroup className="mb-0 flex shrink-0 flex-col pt-1">
        <div className="px-3 pb-1">
          <Popover.Root open={pickerOpen} onOpenChange={setPickerOpen}>
            <Popover.Trigger
              render={
                <SidebarMenuButton
                  type="button"
                  disabled={creating}
                  aria-label="Yeni sohbet"
                  className="w-full justify-between gap-2 font-medium text-foreground"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {creating ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                    ) : (
                      <MessageSquarePlus className="h-4 w-4 shrink-0" />
                    )}
                    <span className="truncate">{buttonLabel}</span>
                  </span>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-foreground-passive opacity-70" />
                </SidebarMenuButton>
              }
            />
            <Popover.Content align="start" sideOffset={4} className="w-64 p-1.5">
              <div className="px-2.5 pt-1 pb-1.5 text-[11px] font-medium text-foreground-passive">
                Nerede çalışacaksın?
              </div>
              <div className="flex flex-col gap-0.5">
                <button
                  type="button"
                  autoFocus
                  onPointerDown={(e) =>
                    startFreeChatDragToBoard(e, { type: 'local', label: localLabel })
                  }
                  onClick={() => {
                    if (suppressClickRef.current) return;
                    void handleStartFreeChat({ type: 'local', label: localLabel });
                  }}
                  title="Tıkla veya Panoya sürükle"
                  className="flex w-full cursor-pointer select-none items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-white/[0.06] focus-visible:bg-white/[0.06] focus-visible:outline-none"
                >
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-white/[0.06] text-foreground">
                    <Laptop className="size-3.5" />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[13px] font-medium text-foreground">
                      {localLabel}
                    </span>
                    <span className="truncate text-[11px] text-foreground-muted">
                      Bu bilgisayar
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[10.5px] text-foreground-muted">
                    <span className="h-1.5 w-1.5 rounded-full bg-foreground-success" />
                    <span>Hazır</span>
                  </span>
                </button>

                <div className="my-1 border-t border-white/[0.07]" />

                {sortedSshMachines.map((machine) => {
                  const state = readSshMachineState(machine.id);
                  const displayName = machine.name.trim() || machine.host;
                  const subtitle = machine.username
                    ? `${machine.username}@${machine.host}`
                    : machine.host;
                  const sshTarget: FreeChatStartTarget = {
                    type: 'ssh',
                    connectionId: machine.id,
                    label: displayName,
                  };
                  return (
                    <button
                      key={machine.id}
                      type="button"
                      onPointerDown={(e) => startFreeChatDragToBoard(e, sshTarget)}
                      onClick={() => {
                        if (suppressClickRef.current) return;
                        void handleStartFreeChat(sshTarget);
                      }}
                      title="Tıkla veya Panoya sürükle"
                      className="flex w-full cursor-pointer select-none items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-white/[0.06] focus-visible:bg-white/[0.06] focus-visible:outline-none"
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-white/[0.06] text-foreground">
                        <Server className="size-3.5" />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-[13px] font-medium text-foreground">
                          {displayName}
                        </span>
                        <span className="truncate font-mono text-[10.5px] text-foreground-muted">
                          {subtitle}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-[10.5px] text-foreground-muted">
                        <ConnectionStatusDot state={state} />
                        <span>{sshStatusLabel(state)}</span>
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="mt-1 border-t border-white/[0.07] pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setPickerOpen(false);
                    navigate(settingsViewDef({ tab: 'connections' }));
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[11.5px] text-foreground-muted transition-colors hover:bg-white/[0.05] hover:text-foreground"
                >
                  <Settings2 className="size-3.5 shrink-0" />
                  <span className="truncate">SSH makinelerini yönet</span>
                </button>
              </div>
            </Popover.Content>
          </Popover.Root>
        </div>
      </SidebarGroup>
      {dragChipPortal}
    </>
  );
});

/**
 * Sabitlenmemiş serbest sohbetleri ("Sohbetler") sol kenar çubuğunun en altında açılır-kapanır
 * liste olarak gösterir. Sabitlenenler otomatik olarak üstteki sabitler listesine taşınır.
 *
 * Satırlar kenar çubuğunun ortak DndContext'i içinde sıralanabilir: sürükleyip bırakmak (veya
 * odaktayken Alt+Yukarı/Aşağı) sırayı kalıcı olarak değiştirir; ana alana bırakmak sohbeti yan
 * yana açar. Arama veya durum filtresi etkinken elle sıralama kapalıdır (yalnızca ana alana
 * sürükleme kalır), çünkü daraltılmış listede "bir üstü" kavramı tam listeyle örtüşmez.
 */
export const SidebarFreeChatsList = observer(function SidebarFreeChatsList() {
  const store = getSidebarStore();
  const entries = store.freeChatEntries;
  const canReorder = store.canReorderFreeChats;
  const isOpen = store.isSectionOpen('freeChats');

  if (entries.length === 0) {
    return null;
  }

  const toggleOpen = () => store.toggleSectionOpen('freeChats');
  const hasOverflow = !store.hasActiveFilter && entries.length > PROJECT_INITIAL_VISIBLE_TASKS;
  const showingAll = store.isShowingAllTasks(FREE_CHAT_PROJECT_ID);
  const visibleEntries =
    hasOverflow && !showingAll ? entries.slice(0, PROJECT_INITIAL_VISIBLE_TASKS) : entries;
  const hiddenCount = entries.length - visibleEntries.length;

  const dndIds = visibleEntries.map(({ projectId, taskId }) => toTaskDndId(projectId, taskId));

  return (
    <div className="mt-4 border-t border-white/[0.07] pt-3">
      <div className="mb-1 flex h-7 items-center justify-between px-2">
        <button
          type="button"
          onClick={toggleOpen}
          aria-expanded={isOpen}
          className="group/sec flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 rounded-md py-1 text-left transition-colors"
        >
          <span className="flex min-w-0 items-center gap-2">
            <MessageSquare className="size-3.5 shrink-0 text-foreground-passive transition-colors group-hover/sec:text-foreground-muted" />
            <span className="truncate text-[11.5px] font-medium tracking-[0.01em] text-foreground-muted transition-colors group-hover/sec:text-foreground">
              Sohbetler
            </span>
            <span className="shrink-0 rounded-full bg-white/[0.06] px-1.5 py-px font-mono text-[10px] leading-tight text-foreground-passive tabular-nums">
              {entries.length}
            </span>
          </span>
          {isOpen ? (
            <ChevronDown className="size-3.5 shrink-0 text-foreground-passive opacity-70 transition-opacity group-hover/sec:opacity-100" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-foreground-passive opacity-70 transition-opacity group-hover/sec:opacity-100" />
          )}
        </button>
      </div>
      {isOpen && (
        <SortableContext items={dndIds} strategy={verticalListSortingStrategy}>
          <SidebarMenu className="flex flex-col gap-0.5 pt-0.5">
            {visibleEntries.map(({ projectId, taskId }, index) => (
              <SortableFreeChatRow
                key={`${projectId}:${taskId}`}
                projectId={projectId}
                taskId={taskId}
                canReorder={canReorder}
                isFirst={index === 0}
                isLast={index === visibleEntries.length - 1}
              />
            ))}
            {hasOverflow && (
              <button
                type="button"
                onClick={() => store.toggleShowAllTasks(FREE_CHAT_PROJECT_ID)}
                className="flex h-[28px] w-full cursor-pointer items-center gap-1.5 rounded-lg pr-2 pl-2.5 text-left text-[12px] text-foreground-tertiary-passive transition-colors hover:bg-white/[0.045] hover:text-foreground-secondary"
              >
                {showingAll ? (
                  <>
                    <ChevronUp className="size-3.5 shrink-0 opacity-70" />
                    <span>Daha az göster</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="size-3.5 shrink-0 opacity-70" />
                    <span>Daha fazla göster</span>
                    <span className="text-[11px] tabular-nums opacity-65">({hiddenCount})</span>
                  </>
                )}
              </button>
            )}
          </SidebarMenu>
        </SortableContext>
      )}
    </div>
  );
});

function SortableFreeChatRow({
  projectId,
  taskId,
  canReorder,
  isFirst,
  isLast,
}: {
  projectId: string;
  taskId: string;
  canReorder: boolean;
  isFirst: boolean;
  isLast: boolean;
}) {
  const { setNodeRef, transform, transition, isDragging, listeners } = useSortable({
    id: toTaskDndId(projectId, taskId),
    disabled: !canReorder,
  });

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.4 : 1,
        position: 'relative',
        zIndex: isDragging ? 1 : 'auto',
      }}
      {...(canReorder ? listeners : {})}
    >
      <SidebarTaskItem
        projectId={projectId}
        taskId={taskId}
        rowVariant="pinned"
        // Sıralama açıkken ana alana sürükleme de ortak DndContext üzerinden yürür; filtre
        // etkinken sıralama kapalı olduğundan eski doğrudan sürükleme yolu kullanılır.
        enableDirectDragToMain={!canReorder}
        reorder={
          canReorder
            ? {
                canMoveUp: !isFirst,
                canMoveDown: !isLast,
                move: (delta) => getSidebarStore().moveFreeChatBy(taskId, delta),
              }
            : undefined
        }
      />
    </div>
  );
}
