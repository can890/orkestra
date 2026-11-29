import { ContextMenu, MicroLabel } from '@orkestra/ui/react/primitives';
import { CalendarClock, ChevronDown, ChevronRight, RotateCcw, Trash2 } from 'lucide-react';
import { when } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef } from 'react';
import {
  isTaskOnBoard,
  removeTaskFromBoard,
} from '@core/features/board/api/browser/board-actions';
import { getConversationsForTask } from '@core/features/conversations/api/browser/conversation-selectors';
import { getProjectStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { projectViewDef } from '@core/features/projects/contributions/views';
import {
  getTaskManagerStore,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { getTaskComposition } from '@core/features/workbench/api/browser/task-composition-selectors';
import { getSidebarStore } from '@core/features/workbench/contributions/browser/app-stores';
import { homeViewDef } from '@core/features/workbench/contributions/views';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import { isFreeChatProjectId } from '@core/primitives/projects/api';
import { SidebarItemMiniButton, SidebarMenu, SidebarMenuButton } from './sidebar-primitives';

const dateFormat = new Intl.DateTimeFormat('tr-TR', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

const timeOnlyFormat = new Intl.DateTimeFormat('tr-TR', {
  hour: '2-digit',
  minute: '2-digit',
});

function formatSnoozeUntil(until: number): string {
  const target = new Date(until);
  const now = new Date();
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  return sameDay ? timeOnlyFormat.format(target) : dateFormat.format(target);
}

type SectionEntry = {
  projectId: string;
  taskId: string;
} & ({ until: number } | { conversationId: string; reason: 'awaiting-input' | 'error' });

const AttentionRow = observer(function AttentionRow({ entry }: { entry: SectionEntry }) {
  const { projectId, taskId } = entry;
  const { navigate } = useNavigate();
  const openDeleteTask = useOpenModal('deleteTaskModal');
  const stopOpening = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stopOpening.current?.(), []);
  const task = getTaskStore(projectId, taskId);
  if (!task) return null;

  function open() {
    navigate(taskViewDef({ projectId, taskId }));
    if (!('conversationId' in entry)) return;
    const { conversationId } = entry;
    stopOpening.current?.();
    stopOpening.current = when(
      () =>
        Boolean(
          getTaskComposition(projectId, taskId) &&
          getConversationsForTask(taskId)?.conversations.has(conversationId)
        ),
      () => {
        const conversation = getConversationsForTask(taskId)?.conversations.get(conversationId);
        const composition = getTaskComposition(projectId, taskId);
        if (!conversation || !composition) return;
        composition.paneLayout.open(
          conversation.data.type === 'acp' ? 'acp-chat' : 'conversation',
          { conversationId },
          { preview: false }
        );
      },
      { timeout: 10_000, onError: () => {} }
    );
  }

  const name = task.data.name || 'Sohbet';
  const isFreeChat = isFreeChatProjectId(projectId);
  const projectName = isFreeChat ? 'Sohbet' : (getProjectStore(projectId)?.name ?? 'Proje');
  const isSnoozedRow = 'until' in entry;
  const details = isSnoozedRow
    ? formatSnoozeUntil(entry.until)
    : entry.reason === 'error'
      ? 'Hata'
      : 'Yanıt bekliyor';

  const handleDelete = () => {
    void openDeleteTask({
      projectId,
      tasks: [{ taskId, taskName: name }],
    }).then((outcome) => {
      if (!outcome.success) return;
      const { deleteWorktree, deleteBranch, deleteConversations } = outcome.data;
      try {
        if (isTaskOnBoard(taskId)) removeTaskFromBoard(taskId);
      } catch {
        // Pano temizliği görev silmeyi engellememeli.
      }
      getSidebarStore().restoreSnoozedTask(taskId);
      const ref = getNavigation().currentRef;
      const navParams = ref.params as { projectId?: string; taskId?: string };
      if (ref.viewId === 'task' && navParams.taskId === taskId && navParams.projectId === projectId) {
        navigate(isFreeChat ? homeViewDef() : projectViewDef({ projectId }));
      }
      void getTaskManagerStore(projectId)?.deleteTasks([taskId], {
        deleteWorktree,
        deleteBranch,
        deleteConversations,
      });
    });
  };

  const row = (
    <div className="flex min-w-0 items-center gap-1">
      <SidebarMenuButton
        type="button"
        onClick={open}
        title={`${projectName} · ${name} · ${details}`}
        className="min-w-0 flex-1 justify-between gap-2 px-2"
      >
        <span className="truncate">{name}</span>
        <span className="shrink-0 text-[10px] tabular-nums text-foreground-tertiary-muted">
          {details}
        </span>
      </SidebarMenuButton>
      {isSnoozedRow && (
        <SidebarItemMiniButton
          type="button"
          aria-label={`${name} için ertelemeyi kaldır`}
          title="Ertelemeyi kaldır"
          onClick={() => getSidebarStore().restoreSnoozedTask(taskId)}
        >
          <RotateCcw className="size-3.5" />
        </SidebarItemMiniButton>
      )}
    </div>
  );

  if (!isSnoozedRow) return row;

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger>{row}</ContextMenu.Trigger>
      <ContextMenu.Content finalFocus={false}>
        <ContextMenu.Item onClick={() => getSidebarStore().restoreSnoozedTask(taskId)}>
          <RotateCcw className="size-4" />
          Ertelemeyi kaldır
        </ContextMenu.Item>
        <ContextMenu.Separator />
        <ContextMenu.Item variant="destructive" onClick={handleDelete}>
          <Trash2 className="size-4" />
          Sil
        </ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu.Root>
  );
});

export const SidebarAttentionSection = observer(function SidebarAttentionSection({
  section,
}: {
  section: 'snoozed' | 'waiting';
}) {
  const store = getSidebarStore();
  const entries = section === 'snoozed' ? store.snoozedEntries : store.waitingEntries;
  const open = store.isSectionOpen(section) || store.searchQuery.trim().length > 0;
  if (entries.length === 0) return null;

  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="mb-2.5 border-b border-border/50 pb-2">
      <button
        type="button"
        onClick={() => store.toggleSectionOpen(section)}
        aria-expanded={open}
        className="flex h-7 w-full cursor-pointer items-center gap-1.5 px-2 text-left text-foreground-tertiary-passive hover:text-foreground"
      >
        {section === 'snoozed' && <CalendarClock className="size-3.5 shrink-0 text-sky-400/80" />}
        <MicroLabel className="truncate font-medium">
          {section === 'snoozed' ? 'Ertelenenler' : 'Seni bekleyenler'}
        </MicroLabel>
        <span className="text-[11px] tabular-nums">({entries.length})</span>
        <Chevron className="ml-auto size-3.5 shrink-0 opacity-70" />
      </button>
      {open && (
        <SidebarMenu className="mt-0.5 flex flex-col gap-0.5">
          {entries.map((entry) => (
            <AttentionRow
              key={'conversationId' in entry ? entry.conversationId : entry.taskId}
              entry={entry}
            />
          ))}
        </SidebarMenu>
      )}
    </div>
  );
});
