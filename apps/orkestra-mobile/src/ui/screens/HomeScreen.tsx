import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ConnectionStatus } from '@/core/connection-state';
import {
  buildInbox,
  compactTime,
  inboxStatusLabel,
  type InboxRow,
  type InboxStatus,
  type InboxStatusFilter,
} from '@/core/inbox';
import {
  mapMessageSearchHits,
  type ConversationView,
  type MessageSearchHitView,
  type ProjectView,
  type SessionSummaryView,
} from '@/core/mappers';
import {
  getProjectChatLimit,
  projectChatLimitToNumber,
  subscribeMobilePrefs,
} from '@/core/mobile-preferences';
import { triggerHaptic } from '@/core/native-bridge';
import { DeleteChatRow } from '../DeleteChatRow';
import { SNOOZE_DURATIONS, type TaskSnoozes } from '@/core/task-snoozes';
import { unwrapResult, type RemoteApi } from '@/core/wire-client';
import { ErrorNote, Loading, providerDisplayName } from '../components';
import {
  AgentTeamIcon,
  BellIcon,
  ChevronDownIcon,
  ClockIcon,
  FolderIcon,
  MessageSquareIcon,
  PinIcon,
  SearchIcon,
  SparklesIcon,
  XIcon,
} from '../icons';
import { Chip, EmptyState, IconButton, Row, Section, Sheet, TopBar, useScrolled } from '../kit';
import { ProviderAvatar } from '../ProviderBrand';

const PINNED_CHATS_KEY = 'sovra:home:pinned-chats';
const GROUP_PAGE = 40;

function readPinned(): string[] {
  try {
    const raw = localStorage.getItem(PINNED_CHATS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function writePinned(keys: string[]): void {
  try {
    localStorage.setItem(PINNED_CHATS_KEY, JSON.stringify(keys));
  } catch {
    // Depo yazılamıyorsa sabitleme yalnızca bu oturumda kalır.
  }
}

export type HomeOpenTarget = {
  conversation: ConversationView;
  projectId: string;
  projectName: string | null;
  taskId: string;
  taskName: string;
  workspaceId: string | null;
};

export function HomeScreen(props: {
  api: RemoteApi;
  projects: ProjectView[];
  projectsLoading: boolean;
  projectsError: string | null;
  conversations: ConversationView[];
  conversationsLoading: boolean;
  sessions: Record<string, SessionSummaryView>;
  snoozes: TaskSnoozes;
  snoozeError: string | null;
  onUpdateSnooze: (
    projectId: string,
    taskId: string,
    durationMs: number | null
  ) => Promise<boolean>;
  agentNames: Record<string, string>;
  hostName: string;
  status: ConnectionStatus;
  unreadNotificationCount: number;
  selectedAgentId: string;
  onOpenHostSwitcher: () => void;
  onOpenNotifications: () => void;
  onOpenNewChat: () => void;
  onOpenNewTeam: () => void;
  onOpenConversation: (target: HomeOpenTarget) => void;
  onOpenProject: (projectId: string, projectName: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [messageHits, setMessageHits] = useState<MessageSearchHitView[]>([]);
  const [searchingMessages, setSearchingMessages] = useState(false);
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<InboxStatusFilter>('all');
  const [pinned, setPinned] = useState<string[]>(readPinned);
  const [actionsFor, setActionsFor] = useState<InboxRow | null>(null);
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  const [olderLimit, setOlderLimit] = useState(GROUP_PAGE);
  const [projectLimitExpanded, setProjectLimitExpanded] = useState(false);
  const { scrolled, onScroll } = useScrolled();
  const projectChatLimitPref = useSyncExternalStore(
    subscribeMobilePrefs,
    getProjectChatLimit,
    getProjectChatLimit
  );

  // Mesaj içeriklerinde tam metin arama (300 ms debounce; eski Mac'te sessizce atlar).
  useEffect(() => {
    const clean = query.trim();
    if (clean.length < 2 || props.status.kind !== 'connected') {
      setMessageHits([]);
      setSearchingMessages(false);
      return;
    }
    let active = true;
    setSearchingMessages(true);
    const timer = setTimeout(() => {
      void props.api
        .call('search.searchMessages', { query: clean, limit: 15 })
        .then((raw) => {
          if (active) setMessageHits(mapMessageSearchHits(unwrapResult(raw)));
        })
        .catch(() => {
          if (active) setMessageHits([]);
        })
        .finally(() => {
          if (active) setSearchingMessages(false);
        });
    }, 300);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, props.api, props.status.kind]);

  const providerLabel = (id: string) => providerDisplayName(id, props.agentNames);
  const inbox = useMemo(
    () =>
      buildInbox({
        conversations: props.conversations,
        sessions: props.sessions,
        projects: props.projects,
        snoozes: props.snoozes,
        pinnedKeys: pinned,
        query,
        projectFilter,
        statusFilter,
        providerLabel: (id) => providerDisplayName(id, props.agentNames),
      }),
    [
      props.conversations,
      props.sessions,
      props.projects,
      props.snoozes,
      props.agentNames,
      pinned,
      query,
      projectFilter,
      statusFilter,
    ]
  );

  // Seçili proje süzgeci artık listede yoksa (ör. görevler bitti) süzgeci bırak.
  const activeFilter =
    projectFilter && inbox.projectChips.some((chip) => chip.id === projectFilter)
      ? projectFilter
      : null;

  useEffect(() => {
    setProjectLimitExpanded(false);
  }, [activeFilter, projectChatLimitPref]);

  const projectChatLimitNum = projectChatLimitToNumber(projectChatLimitPref);
  const { limitedGroups, hiddenByProjectLimit } = useMemo(() => {
    if (projectChatLimitNum === null || projectLimitExpanded || query.trim().length > 0) {
      return { limitedGroups: inbox.groups, hiddenByProjectLimit: 0 };
    }
    let hidden = 0;
    if (activeFilter !== null) {
      let remaining = projectChatLimitNum;
      const groups = inbox.groups
        .map((group) => {
          if (remaining <= 0) {
            hidden += group.rows.length;
            return { ...group, rows: [] };
          }
          const kept = group.rows.slice(0, remaining);
          hidden += group.rows.length - kept.length;
          remaining -= kept.length;
          return { ...group, rows: kept };
        })
        .filter((group) => group.rows.length > 0);
      return { limitedGroups: groups, hiddenByProjectLimit: hidden };
    }
    const perProject = new Map<string, number>();
    const groups = inbox.groups
      .map((group) => {
        const kept: InboxRow[] = [];
        for (const row of group.rows) {
          const bucket = row.isFreeChat ? '__free__' : row.projectId;
          const seen = perProject.get(bucket) ?? 0;
          if (seen < projectChatLimitNum) {
            perProject.set(bucket, seen + 1);
            kept.push(row);
          } else {
            hidden += 1;
          }
        }
        return { ...group, rows: kept };
      })
      .filter((group) => group.rows.length > 0);
    return { limitedGroups: groups, hiddenByProjectLimit: hidden };
  }, [inbox.groups, activeFilter, projectChatLimitNum, projectLimitExpanded, query]);

  function open(row: InboxRow): void {
    props.onOpenConversation({
      conversation: row.primary,
      projectId: row.projectId,
      projectName: row.projectName,
      taskId: row.taskId,
      taskName: row.title,
      workspaceId: row.workspaceId,
    });
  }

  function openSearchHit(hit: MessageSearchHitView): void {
    const conv = props.conversations.find((c) => c.id === hit.conversationId);
    const project = props.projects.find((p) => p.id === (conv?.projectId ?? hit.projectId));
    props.onOpenConversation({
      conversation: conv ?? {
        id: hit.conversationId,
        taskId: hit.taskId,
        projectId: hit.projectId,
        title: hit.conversationTitle,
        providerId: 'antigravity',
        chatCapable: true,
        hasSession: true,
        lastInteractedAt: null,
        agentStatus: null,
      },
      projectId: conv?.projectId ?? hit.projectId,
      projectName: project?.name ?? null,
      taskId: conv?.taskId ?? hit.taskId,
      taskName: conv?.title ?? hit.conversationTitle,
      workspaceId: project?.repositoryWorkspaceId ?? null,
    });
  }

  const liveRailRows = inbox.working;

  function togglePin(row: InboxRow): void {
    triggerHaptic('medium');
    setPinned((prev) => {
      const next = prev.includes(row.key)
        ? prev.filter((key) => key !== row.key)
        : [row.key, ...prev].slice(0, 30);
      writePinned(next);
      return next;
    });
  }

  const connected = props.status.kind === 'connected';
  const hostLabel = connected
    ? props.hostName
    : props.status.kind === 'failed'
      ? `${props.hostName} · bağlantı yok`
      : `${props.hostName} · bağlanıyor`;

  const loading = (props.conversationsLoading || props.projectsLoading) && inbox.visibleCount === 0;
  const nothingAtAll =
    !loading &&
    inbox.visibleCount === 0 &&
    inbox.counts.all === 0 &&
    inbox.snoozed.length === 0 &&
    !query &&
    !activeFilter &&
    statusFilter === 'all';

  let renderedOlder = 0;

  return (
    <main className="sv-screen home-screen">
      <TopBar
        large
        scrolled={scrolled}
        title="Sohbetler"
        subtitle={
          <>
            <span
              className={`home-host-dot is-${
                connected ? 'ok' : props.status.kind === 'failed' ? 'err' : 'warn'
              }`}
              aria-hidden="true"
            />
            <span className="home-host-name">{hostLabel}</span>
            <ChevronDownIcon size={13} />
          </>
        }
        onTitleClick={props.onOpenHostSwitcher}
        titleLabel={`Bilgisayar: ${hostLabel}. Değiştirmek için dokun`}
        trailing={
          <>
            <IconButton
              label="Ara"
              active={searchOpen}
              onClick={() => {
                setSearchOpen((v) => {
                  if (v) setQuery('');
                  return !v;
                });
              }}
            >
              <SearchIcon size={21} />
            </IconButton>
            <IconButton
              label="Bildirimler"
              badge={props.unreadNotificationCount}
              onClick={props.onOpenNotifications}
            >
              <BellIcon size={21} />
            </IconButton>
          </>
        }
      />

      <div className="sv-scroll home-scroll" onScroll={onScroll}>
        {searchOpen ? (
          <div className="sv-search home-search">
            <SearchIcon size={17} />
            <input
              type="search"
              value={query}
              autoFocus
              placeholder="Sohbet, proje ya da ajan ara"
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Sohbetlerde ara"
            />
            {query ? (
              <IconButton label="Aramayı temizle" onClick={() => setQuery('')}>
                <XIcon size={17} />
              </IconButton>
            ) : null}
          </div>
        ) : null}

        {liveRailRows.length > 0 && !query ? (
          <div className="home-live-rail" role="region" aria-label="Canlı çalışan ajanlar">
            {liveRailRows.map((row) => {
              const isWarn = row.status === 'permission' || row.status === 'question' || row.status === 'error';
              const statusText = inboxStatusLabel(row.status);
              return (
                <button
                  key={`rail:${row.key}`}
                  type="button"
                  className={`home-live-card${isWarn ? ' is-warn' : ''}`}
                  onClick={() => open(row)}
                >
                  <ProviderAvatar
                    providerId={row.primary.providerId}
                    size="sm"
                    names={props.agentNames}
                  />
                  <span className="home-live-meta">
                    <strong>{row.title}</strong>
                    <span>{statusText || (row.isFreeChat ? 'Serbest' : row.projectName || 'Proje')}</span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        {inbox.counts.all > 0 ? (
          <div className="home-summary-bar">
            <div className="sv-chip-bar home-status-chips" role="toolbar" aria-label="Duruma göre süz">
              <Chip
                selected={statusFilter === 'all'}
                onClick={() => setStatusFilter('all')}
                trailing={<span className="home-stat-pill">{inbox.counts.all}</span>}
              >
                Tümü
              </Chip>
              <Chip
                selected={statusFilter === 'working'}
                tone={inbox.counts.working > 0 ? 'accent' : 'default'}
                onClick={() =>
                  setStatusFilter((prev) => (prev === 'working' ? 'all' : 'working'))
                }
                leading={
                  inbox.counts.working > 0 ? (
                    <span className="sv-status-dot is-working" aria-hidden="true" />
                  ) : null
                }
                trailing={<span className="home-stat-pill">{inbox.counts.working}</span>}
              >
                Çalışan
              </Chip>
              <Chip
                selected={statusFilter === 'pinned'}
                onClick={() =>
                  setStatusFilter((prev) => (prev === 'pinned' ? 'all' : 'pinned'))
                }
                trailing={<span className="home-stat-pill">{inbox.counts.pinned}</span>}
              >
                Sabitli
              </Chip>
            </div>
          </div>
        ) : null}

        {inbox.projectChips.length > 1 ? (
          <div className="sv-chip-bar home-chips" role="toolbar" aria-label="Projeye göre süz">
            <Chip selected={activeFilter === null} onClick={() => setProjectFilter(null)}>
              Tümü
            </Chip>
            {inbox.projectChips.map((chip) => (
              <Chip
                key={chip.id}
                selected={activeFilter === chip.id}
                onClick={() => setProjectFilter(activeFilter === chip.id ? null : chip.id)}
                leading={chip.live ? <span className="home-chip-live" aria-hidden="true" /> : null}
              >
                {chip.label}
              </Chip>
            ))}
          </div>
        ) : null}

        <ErrorNote message={props.projectsError} />
        {props.snoozeError ? <ErrorNote message={props.snoozeError} /> : null}

        {loading ? <Loading label="Sohbetler yükleniyor…" /> : null}

        {nothingAtAll ? (
          <EmptyState
            icon={<MessageSquareIcon size={34} />}
            title="Henüz sohbet yok"
            action={
              <button type="button" className="sv-btn is-primary" onClick={props.onOpenNewChat}>
                <SparklesIcon size={17} />
                <span>İlk sohbeti başlat</span>
              </button>
            }
          >
            Aşağıdaki kutuya ne yaptırmak istediğini yaz; ajan bilgisayarında çalışmaya başlar.
          </EmptyState>
        ) : null}

        {!loading && !nothingAtAll && inbox.visibleCount === 0 && messageHits.length === 0 ? (
          <EmptyState icon={<SearchIcon size={30} />} title="Eşleşen sohbet yok">
            {query
              ? `“${query}” için sonuç bulunamadı.`
              : statusFilter !== 'all'
                ? 'Bu durumda sohbet bulunmuyor.'
                : 'Bu projede açık sohbet yok.'}
          </EmptyState>
        ) : null}

        {query.trim().length >= 2 && (messageHits.length > 0 || searchingMessages) ? (
          <Section
            title="Mesajlarda eşleşenler"
            count={messageHits.length > 0 ? messageHits.length : undefined}
          >
            {searchingMessages && messageHits.length === 0 ? (
              <Loading label="Mesajlar taranıyor…" />
            ) : (
              <div className="home-msg-hits">
                {messageHits.map((hit) => (
                  <button
                    key={`${hit.conversationId}:${hit.itemId}`}
                    type="button"
                    className="home-msg-hit"
                    onClick={() => openSearchHit(hit)}
                  >
                    <strong className="home-msg-hit-title">{hit.conversationTitle}</strong>
                    <span className="home-msg-hit-snippet">{hit.snippet}</span>
                  </button>
                ))}
              </div>
            )}
          </Section>
        ) : null}

        {inbox.working.length > 0 ? (
          <Section
            title={
              <>
                <span className="sv-status-dot is-working" /> Çalışıyor
              </>
            }
            count={inbox.working.length}
            tone="accent"
          >
            {inbox.working.map((row) => (
              <InboxRowView
                key={row.key}
                row={row}
                pinned={pinned.includes(row.key)}
                providerLabel={providerLabel}
                agentNames={props.agentNames}
                onOpen={() => open(row)}
                onActions={() => setActionsFor(row)}
              />
            ))}
          </Section>
        ) : null}

        {inbox.pinned.length > 0 ? (
          <Section
            title={
              <>
                <PinIcon size={14} /> Sabitlenenler
              </>
            }
          >
            {inbox.pinned.map((row) => (
              <InboxRowView
                key={row.key}
                row={row}
                pinned
                providerLabel={providerLabel}
                agentNames={props.agentNames}
                onOpen={() => open(row)}
                onActions={() => setActionsFor(row)}
              />
            ))}
          </Section>
        ) : null}

        {limitedGroups.map((group) => {
          const budget = Math.max(0, olderLimit - renderedOlder);
          const rows = group.rows.slice(0, budget);
          renderedOlder += rows.length;
          if (rows.length === 0) return null;
          return (
            <Section key={group.id} title={group.label}>
              {rows.map((row) => (
                <InboxRowView
                  key={row.key}
                  row={row}
                  pinned={false}
                  providerLabel={providerLabel}
                  agentNames={props.agentNames}
                  onOpen={() => open(row)}
                  onActions={() => setActionsFor(row)}
                />
              ))}
            </Section>
          );
        })}

        {hiddenByProjectLimit > 0 ? (
          <button
            type="button"
            className="sv-btn is-secondary is-block home-more"
            onClick={() => {
              triggerHaptic('light');
              setProjectLimitExpanded(true);
            }}
          >
            Tümünü göster (+{hiddenByProjectLimit})
          </button>
        ) : limitedGroups.reduce((sum, g) => sum + g.rows.length, 0) > olderLimit ? (
          <button
            type="button"
            className="sv-btn is-secondary is-block home-more"
            onClick={() => setOlderLimit((n) => n + GROUP_PAGE)}
          >
            Daha fazla göster
          </button>
        ) : null}

        {inbox.snoozed.length > 0 ? (
          <Section
            title={
              <button
                type="button"
                className="home-snoozed-toggle"
                aria-expanded={snoozedOpen}
                onClick={() => setSnoozedOpen((v) => !v)}
              >
                <ClockIcon size={14} /> Ertelenenler
                <span className="sv-section-count">{inbox.snoozed.length}</span>
                <ChevronDownIcon size={14} className={snoozedOpen ? 'is-flipped' : ''} />
              </button>
            }
          >
            {snoozedOpen
              ? inbox.snoozed.map(({ row, until }) => (
                  <Row
                    key={row.key}
                    className="home-row is-snoozed"
                    leading={
                      <ProviderAvatar
                        providerId={row.primary.providerId}
                        names={props.agentNames}
                      />
                    }
                    title={row.title}
                    subtitle={`${new Date(until).toLocaleString('tr-TR', {
                      weekday: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                    })} tarihine kadar`}
                    trailing={
                      <button
                        type="button"
                        className="sv-btn is-sm is-secondary"
                        onClick={(event) => {
                          event.stopPropagation();
                          void props.onUpdateSnooze(row.projectId, row.taskId, null);
                        }}
                      >
                        Uyandır
                      </button>
                    }
                    onClick={() => open(row)}
                  />
                ))
              : null}
          </Section>
        ) : null}
      </div>

      <div className="home-compose-dock">
        <div className="home-compose-row">
          <button
            type="button"
            className="home-compose"
            onClick={() => {
              triggerHaptic('medium');
              props.onOpenNewChat();
            }}
          >
            <SparklesIcon size={18} />
            <span className="home-compose-text">Yeni sohbet…</span>
            <span className="home-compose-agent">
              <ProviderAvatar providerId={props.selectedAgentId} size="sm" names={props.agentNames} />
            </span>
          </button>
          <button
            type="button"
            className="home-team-btn"
            aria-label="Ajan Takımı başlat"
            onClick={() => {
              triggerHaptic('medium');
              props.onOpenNewTeam();
            }}
          >
            <AgentTeamIcon size={18} />
            <span>Takım</span>
          </button>
        </div>
      </div>

      <RowActionsSheet
        row={actionsFor}
        pinned={actionsFor ? pinned.includes(actionsFor.key) : false}
        agentNames={props.agentNames}
        onClose={() => setActionsFor(null)}
        onOpen={() => {
          if (actionsFor) open(actionsFor);
          setActionsFor(null);
        }}
        onTogglePin={() => {
          if (actionsFor) togglePin(actionsFor);
          setActionsFor(null);
        }}
        onSnooze={(durationMs) => {
          const row = actionsFor;
          setActionsFor(null);
          if (row?.taskId) void props.onUpdateSnooze(row.projectId, row.taskId, durationMs);
        }}
        onOpenProject={() => {
          const row = actionsFor;
          setActionsFor(null);
          if (row && !row.isFreeChat && row.projectName) {
            props.onOpenProject(row.projectId, row.projectName);
          }
        }}
        onDelete={async () => {
          const row = actionsFor;
          if (!row?.taskId) return;
          await props.api.call('tasks.deleteTask', {
            projectId: row.projectId,
            taskId: row.taskId,
          });
          setPinned((prev) => prev.filter((key) => key !== row.key));
          setActionsFor(null);
        }}
      />
    </main>
  );
}

const STATUS_TONE: Record<InboxStatus, string> = {
  permission: 'warn',
  question: 'warn',
  error: 'danger',
  working: 'working',
  unread: 'unread',
  idle: '',
};

function InboxRowView(props: {
  row: InboxRow;
  attention?: boolean;
  pinned: boolean;
  agentNames: Record<string, string>;
  providerLabel: (id: string) => string;
  onOpen: () => void;
  onActions: () => void;
}) {
  const { row } = props;
  const statusLabel = inboxStatusLabel(row.status);
  const tone = STATUS_TONE[row.status];
  const place = row.isFreeChat ? 'Serbest sohbet' : (row.projectName ?? 'Proje');
  const extra = row.providers.slice(1);
  return (
    <Row
      className={`home-row${props.attention ? ' is-attention' : ''}${tone ? ` is-${tone}` : ''}`}
      ariaLabel={`${row.title}, ${place}${statusLabel ? `, ${statusLabel}` : ''}`}
      onClick={props.onOpen}
      onLongPress={props.onActions}
      leading={
        <span className="home-avatar">
          <ProviderAvatar providerId={row.primary.providerId} names={props.agentNames} />
          {extra.length > 0 ? (
            <span className="home-avatar-extra">
              <ProviderAvatar providerId={extra[0]!} size="sm" names={props.agentNames} />
            </span>
          ) : null}
        </span>
      }
      title={
        <>
          {props.pinned && !props.attention ? <PinIcon size={12} className="home-pin" /> : null}
          {row.title}
        </>
      }
      subtitle={
        <>
          {statusLabel ? (
            <span className={`home-status is-${tone}`}>
              {row.status === 'working' ? <span className="sv-status-dot is-working" /> : null}
              {statusLabel}
            </span>
          ) : null}
          {statusLabel ? <span className="home-sep">·</span> : null}
          {row.isFreeChat ? null : <FolderIcon size={12} className="home-place-icon" />}
          <span className="home-place">{place}</span>
          {row.conversationCount > 1 ? (
            <span className="home-count">{row.conversationCount} sohbet</span>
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

function RowActionsSheet(props: {
  row: InboxRow | null;
  pinned: boolean;
  agentNames: Record<string, string>;
  onClose: () => void;
  onOpen: () => void;
  onTogglePin: () => void;
  onSnooze: (durationMs: number) => void;
  onOpenProject: () => void;
  onDelete: () => Promise<void>;
}) {
  const row = props.row;
  return (
    <Sheet
      open={row !== null}
      onClose={props.onClose}
      title={row?.title}
      subtitle={
        row
          ? `${row.isFreeChat ? 'Serbest sohbet' : row.projectName} · ${row.providers
              .map((id) => providerDisplayName(id, props.agentNames))
              .join(', ')}`
          : undefined
      }
    >
      {row ? (
        <div className="home-actions">
          <div className="sv-list">
            <Row
              leading={<MessageSquareIcon size={20} />}
              title="Sohbeti aç"
              onClick={props.onOpen}
            />
            <Row
              leading={<PinIcon size={20} />}
              title={props.pinned ? 'Sabitlemeyi kaldır' : 'Başa sabitle'}
              onClick={props.onTogglePin}
            />
            {!row.isFreeChat && row.projectName ? (
              <Row
                leading={<FolderIcon size={20} />}
                title={`${row.projectName} projesine git`}
                onClick={props.onOpenProject}
              />
            ) : null}
          </div>
          {row.taskId ? (
            <>
              <p className="sv-label home-actions-label">
                Ertele — bu süre boyunca listeden kalkar
              </p>
              <div className="home-snooze-grid">
                {SNOOZE_DURATIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className="sv-btn is-secondary"
                    onClick={() => props.onSnooze(option.value)}
                  >
                    <ClockIcon size={16} />
                    <span>{option.label}</span>
                  </button>
                ))}
              </div>
              <div className="sv-list home-actions-danger">
                <DeleteChatRow
                  key={row.key}
                  conversationCount={row.conversationCount}
                  onDelete={props.onDelete}
                />
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </Sheet>
  );
}
