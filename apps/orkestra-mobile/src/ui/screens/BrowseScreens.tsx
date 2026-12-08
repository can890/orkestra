import { useMemo, useState, type ReactNode } from 'react';
import type { ConnectionManager } from '@/core/connection-manager';
import {
  compactTime,
  conversationStatus,
  inboxStatusLabel,
  isAttentionStatus,
  type InboxStatus,
} from '@/core/inbox';
import {
  mapConversations,
  mapProjectMemoryEntry,
  mapProjectMemoryState,
  mapTasks,
  mapTaskStats,
  type ConversationView,
  type ProjectMemoryEntryView,
  type ProjectMemoryStateView,
  type SessionSummaryView,
  type TaskStatView,
  type TaskView,
} from '@/core/mappers';
import { triggerHaptic } from '@/core/native-bridge';
import { getSnooze, type TaskSnoozes } from '@/core/task-snoozes';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  REMOTE_TOPICS,
  describeCallError,
  isFreeChatProjectId,
  isUnsupportedProcedureError,
  topicOf,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { ErrorNote, Loading, providerDisplayName } from '../components';
import type { CreateMode } from '../CreateModal';
import { useLive, useQuery } from '../hooks';
import {
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  GitBranchIcon,
  MessageSquareIcon,
  PinIcon,
  PlusIcon,
  ShieldAlertIcon,
  SparklesIcon,
  TerminalIcon,
} from '../icons';
import { Button, EmptyState, IconButton, Row, Section, Sheet, TopBar, useScrolled } from '../kit';
import { CORE_USAGE_PROVIDERS, ProviderAvatar } from '../ProviderBrand';
import type { Route } from '../router';
import { TaskSnoozeSheet } from '../TaskSnoozeSheet';
import { compactPath } from './ProjectsScreen';

function newUuid(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const STATUS_RANK: Record<InboxStatus, number> = {
  permission: 5,
  question: 4,
  error: 3,
  working: 2,
  unread: 1,
  idle: 0,
};

/** Durum → satır tonu (home.css'teki `home-status` renkleri). */
const STATUS_TONE: Record<InboxStatus, string> = {
  permission: 'warn',
  question: 'warn',
  error: 'danger',
  working: 'working',
  unread: 'unread',
  idle: '',
};

const CLOSED_TASK_STATUSES = new Set(['done', 'cancelled', 'duplicate']);

function parseTime(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

type TaskRowModel = {
  task: TaskView;
  convs: ConversationView[];
  chatConvs: ConversationView[];
  status: InboxStatus;
  providers: string[];
  lastAt: number;
  snoozedUntil: number | null;
  stat: TaskStatView | undefined;
  closed: boolean;
};

export function TasksScreen(props: {
  api: RemoteApi;
  projectId: string;
  projectName: string;
  /** Alt başlıkta gösterilecek klasör yolu (App verirse). */
  projectPath?: string;
  conversations: ConversationView[];
  snoozes: TaskSnoozes;
  snoozeError: string | null;
  onUpdateSnooze: (
    projectId: string,
    taskId: string,
    durationMs: number | null
  ) => Promise<boolean>;
  sessions: Record<string, SessionSummaryView>;
  onOpenMenu?: () => void;
  onOpenCreate: (mode: CreateMode, projectId?: string) => void;
  onQuickStartChat: (projectId: string) => void;
  push: (route: Route) => void;
  back: () => void;
}) {
  const [actionsFor, setActionsFor] = useState<TaskRowModel | null>(null);
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  const [closedOpen, setClosedOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryState, setMemoryState] = useState<ProjectMemoryStateView | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [selectedMemory, setSelectedMemory] = useState<ProjectMemoryEntryView | null>(null);
  const [readingMemoryName, setReadingMemoryName] = useState<string | null>(null);
  const { scrolled, onScroll } = useScrolled();
  const isFree = isFreeChatProjectId(props.projectId);

  async function openProjectMemory(): Promise<void> {
    setMemoryOpen(true);
    setSelectedMemory(null);
    setMemoryError(null);
    setMemoryLoading(true);
    try {
      const raw = unwrapResult(
        await props.api.call('projectMemory.getState', { projectId: props.projectId })
      );
      setMemoryState(mapProjectMemoryState(raw));
    } catch (cause) {
      setMemoryError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setMemoryLoading(false);
    }
  }

  async function readMemoryEntry(name: string): Promise<void> {
    if (readingMemoryName) return;
    triggerHaptic('light');
    setReadingMemoryName(name);
    setMemoryError(null);
    try {
      const raw = unwrapResult(
        await props.api.call('projectMemory.read', { projectId: props.projectId, name })
      );
      setSelectedMemory(mapProjectMemoryEntry(raw));
    } catch (cause) {
      setMemoryError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setReadingMemoryName(null);
    }
  }

  const tasks = useLive(
    props.api,
    topicOf(REMOTE_TOPICS.tasks, { projectId: props.projectId }),
    (data) => mapTasks(data, props.projectId)
  );
  const taskStats = useLive<Record<string, TaskStatView>>(
    props.api,
    topicOf(REMOTE_TOPICS.taskStats, { projectId: props.projectId }),
    mapTaskStats
  );

  const groups = useMemo(() => {
    const byTask = new Map<string, ConversationView[]>();
    for (const c of props.conversations) {
      if (c.projectId !== props.projectId) continue;
      const list = byTask.get(c.taskId) ?? [];
      list.push(c);
      byTask.set(c.taskId, list);
    }
    const rows: TaskRowModel[] = (tasks.data ?? []).map((task) => {
      const convs = byTask.get(task.id) ?? [];
      const chatConvs = convs.filter((c) => c.chatCapable);
      let status: InboxStatus = 'idle';
      let lastAt = parseTime(task.activityAt);
      const providers: string[] = [];
      for (const c of chatConvs.length > 0 ? chatConvs : convs) {
        const s = conversationStatus(c, props.sessions[c.id]);
        if (STATUS_RANK[s] > STATUS_RANK[status]) status = s;
        lastAt = Math.max(lastAt, parseTime(c.lastInteractedAt));
        if (!providers.includes(c.providerId)) providers.push(c.providerId);
      }
      const snooze = getSnooze(props.snoozes, task.projectId, task.id);
      return {
        task,
        convs,
        chatConvs,
        status,
        providers,
        lastAt,
        snoozedUntil: snooze?.until ?? null,
        stat: task.workspaceId ? taskStats.data?.[task.workspaceId] : undefined,
        closed: CLOSED_TASK_STATUSES.has(task.status),
      };
    });
    const byRecent = (a: TaskRowModel, b: TaskRowModel) =>
      Number(b.task.pinned) - Number(a.task.pinned) || b.lastAt - a.lastAt;
    const attention: TaskRowModel[] = [];
    const working: TaskRowModel[] = [];
    const open: TaskRowModel[] = [];
    const snoozed: TaskRowModel[] = [];
    const closed: TaskRowModel[] = [];
    for (const row of rows) {
      if (row.snoozedUntil) snoozed.push(row);
      else if (isAttentionStatus(row.status)) attention.push(row);
      else if (row.status === 'working') working.push(row);
      else if (row.closed) closed.push(row);
      else open.push(row);
    }
    return {
      attention: attention.sort(byRecent),
      working: working.sort(byRecent),
      open: open.sort(byRecent),
      snoozed: snoozed.sort(byRecent),
      closed: closed.sort(byRecent),
      total: rows.length,
    };
  }, [
    tasks.data,
    taskStats.data,
    props.conversations,
    props.sessions,
    props.snoozes,
    props.projectId,
  ]);

  function openTask(row: TaskRowModel): void {
    const { task } = row;
    if (row.chatConvs.length === 1) {
      const only = row.chatConvs[0]!;
      props.push({
        name: 'chat',
        conversationId: only.id,
        title: only.title,
        providerId: only.providerId,
        projectId: task.projectId,
        projectName: props.projectName,
        taskId: task.id,
        taskName: task.name,
        workspaceId: task.workspaceId ?? undefined,
      });
      return;
    }
    props.push({
      name: 'conversations',
      projectId: task.projectId,
      projectName: props.projectName,
      taskId: task.id,
      taskName: task.name,
    });
  }

  const renderRow = (row: TaskRowModel, attention = false) => (
    <TaskRow
      key={row.task.id}
      row={row}
      attention={attention}
      onOpen={() => openTask(row)}
      onActions={() => setActionsFor(row)}
    />
  );

  const subtitle = isFree
    ? 'Projeye bağlı olmayan sohbetler'
    : props.projectPath
      ? compactPath(props.projectPath)
      : groups.total > 0
        ? `${groups.total} sohbet`
        : undefined;

  return (
    <main className="sv-screen tk-screen">
      <TopBar
        onBack={props.back}
        scrolled={scrolled}
        title={props.projectName}
        subtitle={subtitle}
        trailing={
          !isFree ? (
            <IconButton label="Proje Hafızası" onClick={() => void openProjectMemory()}>
              <BookOpenIcon size={20} />
            </IconButton>
          ) : null
        }
      />
      <div className="sv-scroll tk-scroll" onScroll={onScroll}>
        <ErrorNote message={tasks.error ?? props.snoozeError} />
        {tasks.loading && !tasks.data ? <Loading label="Sohbetler yükleniyor…" /> : null}
        {tasks.data?.length === 0 ? (
          <EmptyState icon={<GitBranchIcon size={32} />} title="Henüz sohbet yok">
            {isFree
              ? 'Serbest sohbetler projeye bağlı olmadan çalışır.'
              : 'Aşağıdaki düğmeyle bu projede ilk sohbeti başlat; ajan proje klasöründe çalışır.'}
          </EmptyState>
        ) : null}

        {groups.attention.length > 0 ? (
          <Section
            title={
              <>
                <ShieldAlertIcon size={15} /> Seni bekliyor
              </>
            }
            count={groups.attention.length}
            tone="warn"
          >
            <div className="home-attention">{groups.attention.map((r) => renderRow(r, true))}</div>
          </Section>
        ) : null}

        {groups.working.length > 0 ? (
          <Section
            title={
              <>
                <span className="sv-status-dot is-working" /> Çalışıyor
              </>
            }
            count={groups.working.length}
            tone="accent"
          >
            {groups.working.map((r) => renderRow(r))}
          </Section>
        ) : null}

        {groups.open.length > 0 ? (
          <Section
            title={
              groups.attention.length > 0 || groups.working.length > 0
                ? 'Diğer sohbetler'
                : 'Sohbetler'
            }
          >
            {groups.open.map((r) => renderRow(r))}
          </Section>
        ) : null}

        {groups.snoozed.length > 0 ? (
          <CollapsibleSection
            icon={<ClockIcon size={14} />}
            label="Ertelenenler"
            count={groups.snoozed.length}
            open={snoozedOpen}
            onToggle={() => setSnoozedOpen((v) => !v)}
          >
            {groups.snoozed.map((r) => renderRow(r))}
          </CollapsibleSection>
        ) : null}

        {groups.closed.length > 0 ? (
          <CollapsibleSection
            icon={<CheckIcon size={14} />}
            label="Tamamlananlar"
            count={groups.closed.length}
            open={closedOpen}
            onToggle={() => setClosedOpen((v) => !v)}
          >
            {groups.closed.map((r) => renderRow(r))}
          </CollapsibleSection>
        ) : null}
      </div>

      <div className="tk-dock">
        <Button
          variant="primary"
          size="lg"
          block
          leading={<SparklesIcon size={18} />}
          onClick={() => {
            triggerHaptic('medium');
            props.onQuickStartChat(props.projectId);
          }}
        >
          {isFree ? 'Yeni serbest sohbet' : 'Bu projede yeni sohbet'}
        </Button>
      </div>

      {actionsFor ? (
        <TaskSnoozeSheet
          title={actionsFor.task.name}
          subtitle={
            actionsFor.providers.length > 0
              ? actionsFor.providers.map((id) => providerDisplayName(id)).join(', ')
              : undefined
          }
          error={props.snoozeError}
          snoozedUntil={actionsFor.snoozedUntil}
          onWake={() => props.onUpdateSnooze(actionsFor.task.projectId, actionsFor.task.id, null)}
          onSelect={(durationMs) =>
            props.onUpdateSnooze(actionsFor.task.projectId, actionsFor.task.id, durationMs)
          }
          onClose={() => setActionsFor(null)}
        >
          <div className="sv-list tk-sheet-actions">
            <Row
              leading={<MessageSquareIcon size={20} />}
              title={actionsFor.chatConvs.length > 1 ? 'Sohbetleri göster' : 'Sohbeti aç'}
              subtitle={
                actionsFor.convs.length > 1 ? `${actionsFor.convs.length} sohbet` : undefined
              }
              onClick={() => {
                const row = actionsFor;
                setActionsFor(null);
                openTask(row);
              }}
            />
          </div>
        </TaskSnoozeSheet>
      ) : null}

      <Sheet
        open={memoryOpen}
        onClose={() => {
          setMemoryOpen(false);
          setSelectedMemory(null);
        }}
        title={selectedMemory ? selectedMemory.name : 'Proje Hafızası'}
        subtitle={selectedMemory ? selectedMemory.description || props.projectName : props.projectName}
        headerAction={
          selectedMemory ? (
            <Button variant="ghost" size="sm" onClick={() => setSelectedMemory(null)}>
              Listeye Dön
            </Button>
          ) : undefined
        }
      >
        <ErrorNote message={memoryError} />
        {memoryLoading ? <Loading label="Proje hafızası okunuyor…" /> : null}
        {selectedMemory ? (
          <article className="mem-card">
            <pre className="mem-content">{selectedMemory.content || 'İçerik boş.'}</pre>
          </article>
        ) : memoryState ? (
          memoryState.entries.length === 0 ? (
            <EmptyState icon={<BookOpenIcon size={30} />} title="Kayıtlı hafıza notu yok">
              {memoryState.enabled
                ? 'Ajanlar proje hakkında kalıcı notlar kaydettikçe burada görünür.'
                : 'Bu proje için ortak proje hafızası masaüstünde kapalı.'}
            </EmptyState>
          ) : (
            <div className="mem-list">
              {memoryState.entries.map((entry) => (
                <button
                  key={entry.name}
                  type="button"
                  className="mem-card is-pressable"
                  disabled={readingMemoryName === entry.name}
                  onClick={() => void readMemoryEntry(entry.name)}
                >
                  <div className="mem-card-head">
                    <strong>{entry.name}</strong>
                    {readingMemoryName === entry.name ? (
                      <span className="spinner xs" aria-hidden="true" />
                    ) : (
                      <span>{Math.max(1, Math.round(entry.size / 1024))} KB</span>
                    )}
                  </div>
                  {entry.description ? <p className="mem-card-desc">{entry.description}</p> : null}
                </button>
              ))}
            </div>
          )
        ) : null}
      </Sheet>
    </main>
  );
}

function CollapsibleSection(props: {
  icon: ReactNode;
  label: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <Section
      title={
        <button
          type="button"
          className="home-snoozed-toggle"
          aria-expanded={props.open}
          onClick={props.onToggle}
        >
          {props.icon} {props.label}
          <span className="sv-section-count">{props.count}</span>
          <ChevronDownIcon size={14} className={props.open ? 'is-flipped' : ''} />
        </button>
      }
    >
      {props.open ? props.children : null}
    </Section>
  );
}

function TaskRow(props: {
  row: TaskRowModel;
  attention: boolean;
  onOpen: () => void;
  onActions: () => void;
}) {
  const { row } = props;
  const statusLabel = row.snoozedUntil
    ? 'Ertelendi'
    : (inboxStatusLabel(row.status) ?? (row.closed ? 'Tamamlandı' : null));
  const tone = row.snoozedUntil ? '' : STATUS_TONE[row.status];
  const primary = row.providers[0];
  const extra = row.providers[1];
  const additions = row.stat?.additions ?? 0;
  const deletions = row.stat?.deletions ?? 0;
  return (
    <Row
      className={`home-row tk-row${props.attention ? ' is-attention' : ''}${tone ? ` is-${tone}` : ''}${
        row.closed ? ' is-closed' : ''
      }`}
      ariaLabel={`${row.task.name}${statusLabel ? `, ${statusLabel}` : ''}`}
      onClick={props.onOpen}
      onLongPress={props.onActions}
      leading={
        <span className="home-avatar">
          {primary ? (
            <ProviderAvatar providerId={primary} />
          ) : (
            <span className="tk-tile">
              <GitBranchIcon size={18} />
            </span>
          )}
          {extra ? (
            <span className="home-avatar-extra">
              <ProviderAvatar providerId={extra} size="sm" />
            </span>
          ) : null}
        </span>
      }
      title={
        <>
          {row.task.pinned ? <PinIcon size={12} className="home-pin" /> : null}
          {row.task.name}
        </>
      }
      subtitle={
        <>
          {statusLabel ? (
            <span className={`home-status is-${tone}`}>
              {row.status === 'working' && !row.snoozedUntil ? (
                <span className="sv-status-dot is-working" />
              ) : null}
              {statusLabel}
            </span>
          ) : null}
          {statusLabel && (row.convs.length > 1 || additions || deletions) ? (
            <span className="home-sep">·</span>
          ) : null}
          {row.convs.length > 1 ? (
            <span className="home-count">{row.convs.length} sohbet</span>
          ) : null}
          {additions || deletions ? (
            <span className="tk-diff">
              {additions ? <span className="is-add">+{additions}</span> : null}
              {deletions ? <span className="is-del">−{deletions}</span> : null}
            </span>
          ) : null}
          {!statusLabel && row.convs.length <= 1 && !additions && !deletions ? (
            <span className="home-place">
              {row.convs[0] ? providerDisplayName(row.convs[0].providerId) : 'Sohbet yok'}
            </span>
          ) : null}
        </>
      }
      trailing={
        <>
          <span className="home-time">{compactTime(row.lastAt)}</span>
          {row.status === 'unread' ? <span className="sv-status-dot is-unread" /> : null}
          {props.attention ? <span className="home-open-cta">Aç</span> : null}
        </>
      }
    />
  );
}

export function ConversationsScreen(props: {
  api: RemoteApi;
  manager: ConnectionManager;
  projectId: string;
  projectName?: string;
  taskId: string;
  taskName: string;
  sessions: Record<string, SessionSummaryView>;
  agentNames: Record<string, string>;
  onOpenMenu?: () => void;
  push: (route: Route) => void;
  back: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [creatingProvider, setCreatingProvider] = useState<string | null>(null);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const { scrolled, onScroll } = useScrolled();

  const list = useQuery<ConversationView[]>(
    props.manager,
    async () =>
      mapConversations(
        unwrapResult(
          await props.api.call('conversations.getConversationsForTask', {
            projectId: props.projectId,
            taskId: props.taskId,
          })
        )
      ),
    `${props.projectId}/${props.taskId}`,
    15_000
  );

  async function addConversation(providerId: string): Promise<void> {
    if (creatingProvider) return;
    setCreatingProvider(providerId);
    setCreateErr(null);
    const id = newUuid();
    const label = providerDisplayName(providerId, props.agentNames);
    const title = `${label} sohbeti`;
    try {
      unwrapResult(
        await props.api.call('conversations.createConversation', {
          id,
          projectId: props.projectId,
          taskId: props.taskId,
          provider: providerId,
          title,
          type: 'acp',
        })
      );
      triggerHaptic('success');
      setAdding(false);
      list.reload();
      props.push({
        name: 'chat',
        conversationId: id,
        title,
        providerId,
        projectId: props.projectId,
        projectName: props.projectName,
        taskId: props.taskId,
        taskName: props.taskName,
      });
    } catch (cause) {
      setCreateErr(describeCallError(cause));
    } finally {
      setCreatingProvider(null);
    }
  }

  const sorted = useMemo(
    () =>
      (list.data ?? [])
        .map((conversation) => ({
          conversation,
          status: conversationStatus(conversation, props.sessions[conversation.id]),
          lastAt: parseTime(conversation.lastInteractedAt),
        }))
        .sort(
          (a, b) =>
            Number(b.conversation.chatCapable) - Number(a.conversation.chatCapable) ||
            STATUS_RANK[b.status] - STATUS_RANK[a.status] ||
            b.lastAt - a.lastAt
        ),
    [list.data, props.sessions]
  );

  const isFree = isFreeChatProjectId(props.projectId);

  return (
    <main className="sv-screen tk-screen">
      <TopBar
        onBack={props.back}
        scrolled={scrolled}
        title={props.taskName}
        subtitle={isFree ? 'Serbest sohbet' : props.projectName}
      />
      <div className="sv-scroll tk-scroll" onScroll={onScroll}>
        <ErrorNote message={list.error} />
        {list.loading && !list.data ? <Loading label="Sohbetler yükleniyor…" /> : null}
        {list.data?.length === 0 ? (
          <EmptyState icon={<MessageSquareIcon size={32} />} title="Sohbet yok">
            Bu görevde henüz sohbet yok. Aşağıdan bir ajanla yeni sohbet aç.
          </EmptyState>
        ) : null}
        {sorted.length > 0 ? (
          <Section title="Bu görevdeki sohbetler" count={sorted.length}>
            {sorted.map(({ conversation, status, lastAt }) => {
              const tone = STATUS_TONE[status];
              const statusLabel = inboxStatusLabel(status);
              const provider = providerDisplayName(conversation.providerId, props.agentNames);
              if (!conversation.chatCapable) {
                return (
                  <Row
                    key={conversation.id}
                    className="home-row tk-row is-closed"
                    leading={
                      <span className="tk-tile">
                        <TerminalIcon size={18} />
                      </span>
                    }
                    title={conversation.title}
                    subtitle="Terminal oturumu · yalnızca masaüstünde"
                  />
                );
              }
              return (
                <Row
                  key={conversation.id}
                  className={`home-row tk-row${tone ? ` is-${tone}` : ''}`}
                  ariaLabel={`${conversation.title}, ${provider}${statusLabel ? `, ${statusLabel}` : ''}`}
                  onClick={() =>
                    props.push({
                      name: 'chat',
                      conversationId: conversation.id,
                      title: conversation.title,
                      providerId: conversation.providerId,
                      projectId: props.projectId,
                      projectName: props.projectName,
                      taskId: props.taskId,
                      taskName: props.taskName,
                    })
                  }
                  leading={
                    <span className="home-avatar">
                      <ProviderAvatar
                        providerId={conversation.providerId}
                        names={props.agentNames}
                      />
                    </span>
                  }
                  title={conversation.title}
                  subtitle={
                    <>
                      {statusLabel ? (
                        <>
                          <span className={`home-status is-${tone}`}>
                            {status === 'working' ? (
                              <span className="sv-status-dot is-working" />
                            ) : null}
                            {statusLabel}
                          </span>
                          <span className="home-sep">·</span>
                        </>
                      ) : null}
                      <span className="home-place">{provider}</span>
                    </>
                  }
                  trailing={
                    <>
                      <span className="home-time">{compactTime(lastAt)}</span>
                      {status === 'unread' ? <span className="sv-status-dot is-unread" /> : null}
                    </>
                  }
                />
              );
            })}
          </Section>
        ) : null}
      </div>

      <div className="tk-dock">
        <Button
          variant="primary"
          size="lg"
          block
          leading={<PlusIcon size={18} />}
          onClick={() => {
            setCreateErr(null);
            setAdding(true);
          }}
        >
          Bu göreve sohbet ekle
        </Button>
      </div>

      <Sheet
        open={adding}
        onClose={() => {
          if (!creatingProvider) setAdding(false);
        }}
        title="Hangi ajanla?"
        subtitle={props.taskName}
      >
        <ErrorNote message={createErr} />
        <div className="sv-list tk-agent-list">
          {CORE_USAGE_PROVIDERS.map((id) => (
            <Row
              key={id}
              leading={<ProviderAvatar providerId={id} names={props.agentNames} />}
              title={providerDisplayName(id, props.agentNames)}
              trailing={
                creatingProvider === id ? <span className="spinner xs" aria-hidden="true" /> : null
              }
              onClick={creatingProvider ? undefined : () => void addConversation(id)}
            />
          ))}
        </div>
      </Sheet>
    </main>
  );
}
