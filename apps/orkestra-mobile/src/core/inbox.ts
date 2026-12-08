import {
  isConversationAwaitingPermission,
  isConversationWorking,
  type ConversationView,
  type ProjectView,
  type SessionSummaryView,
} from './mappers';
import { getSnooze, type TaskSnoozes } from './task-snoozes';
import { isFreeChatProjectId } from './wire-client';

/**
 * Ana ekran gelen kutusu: sohbetleri görev bazında tek satıra indirir, her satıra tek bir durum
 * verir ve satırları "seni bekleyen → çalışan → sabitlenen → tarih grupları" sırasıyla dağıtır.
 * Her satır yalnızca bir bölümde görünür. React'ten bağımsızdır; `inbox.test.ts` ile sınanır.
 */

export type InboxStatus = 'permission' | 'question' | 'error' | 'working' | 'unread' | 'idle';
export type InboxStatusFilter = 'all' | 'working' | 'attention' | 'pinned';

export type InboxRow = {
  /** `${projectId|'__free__'}::${taskId|conversationId}` — sabitleme anahtarıyla aynı biçim. */
  key: string;
  taskId: string;
  projectId: string;
  projectName: string | null;
  isFreeChat: boolean;
  workspaceId: string | null;
  title: string;
  /** Satıra dokununca açılacak sohbet: en acil olan, yoksa en son kullanılan. */
  primary: ConversationView;
  conversationCount: number;
  providers: string[];
  status: InboxStatus;
  /** Epoch ms; bilinmiyorsa 0. */
  lastAt: number;
};

export type InboxGroupId = 'today' | 'yesterday' | 'week' | 'older';

export type InboxGroup = { id: InboxGroupId; label: string; rows: InboxRow[] };

export type InboxProjectChip = {
  /** Proje kimliği; serbest sohbetler için `FREE_CHAT_FILTER`. */
  id: string;
  label: string;
  count: number;
  live: boolean;
};

export const FREE_CHAT_FILTER = '__free__';

export type InboxCounts = {
  all: number;
  working: number;
  attention: number;
  pinned: number;
};

export type InboxModel = {
  attention: InboxRow[];
  working: InboxRow[];
  pinned: InboxRow[];
  groups: InboxGroup[];
  snoozed: { row: InboxRow; until: number }[];
  projectChips: InboxProjectChip[];
  counts: InboxCounts;
  /** Arama/proje/durum süzgecinden sonra görünür satır sayısı (ertelenenler hariç). */
  visibleCount: number;
};

export type BuildInboxInput = {
  conversations: readonly ConversationView[];
  sessions: Readonly<Record<string, SessionSummaryView>>;
  projects: readonly ProjectView[];
  snoozes?: TaskSnoozes;
  pinnedKeys?: readonly string[];
  /** Küçük harfe çevrilmemiş ham arama metni. */
  query?: string;
  /** Proje kimliği, `FREE_CHAT_FILTER` ya da süzgeçsiz için `null`. */
  projectFilter?: string | null;
  /** Hızlı durum süzgeci: tümü, çalışan, bekleyen ya da sabitlenenler. */
  statusFilter?: InboxStatusFilter;
  providerLabel?: (providerId: string) => string;
  now?: number;
};

const STATUS_RANK: Record<InboxStatus, number> = {
  permission: 5,
  question: 4,
  error: 3,
  working: 2,
  unread: 1,
  idle: 0,
};

export function conversationStatus(
  conv: ConversationView,
  summary: SessionSummaryView | undefined
): InboxStatus {
  if (summary && summary.pendingPermissionCount > 0) return 'permission';
  if (isConversationAwaitingPermission(conv, summary)) return 'question';
  if (isConversationWorking(conv, summary)) return 'working';
  if (conv.agentStatus === 'error' && conv.agentStatusSeen === false) return 'error';
  if (conv.agentStatus === 'completed' && conv.agentStatusSeen === false) return 'unread';
  return 'idle';
}

export function isAttentionStatus(status: InboxStatus): boolean {
  return status === 'permission' || status === 'question' || status === 'error';
}

function parseTime(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function inboxGroupFor(lastAt: number, now: number): InboxGroupId {
  const today = startOfDay(now);
  if (lastAt >= today) return 'today';
  if (lastAt >= today - 86_400_000) return 'yesterday';
  if (lastAt >= today - 6 * 86_400_000) return 'week';
  return 'older';
}

const GROUP_LABELS: Record<InboxGroupId, string> = {
  today: 'Bugün',
  yesterday: 'Dün',
  week: 'Bu hafta',
  older: 'Daha eski',
};

function rowMatches(row: InboxRow, q: string, providerLabel: (id: string) => string): boolean {
  if (!q) return true;
  if (row.title.toLowerCase().includes(q)) return true;
  if (row.projectName?.toLowerCase().includes(q)) return true;
  return row.providers.some(
    (id) => id.toLowerCase().includes(q) || providerLabel(id).toLowerCase().includes(q)
  );
}

export function buildInbox(input: BuildInboxInput): InboxModel {
  const now = input.now ?? Date.now();
  const q = (input.query ?? '').trim().toLocaleLowerCase('tr');
  const providerLabel = input.providerLabel ?? ((id: string) => id);
  const pinnedOrder = new Map((input.pinnedKeys ?? []).map((key, index) => [key, index]));
  const projectById = new Map(input.projects.map((p) => [p.id, p]));

  const buckets = new Map<string, ConversationView[]>();
  for (const conv of input.conversations) {
    if (!conv.chatCapable) continue;
    const key = `${conv.projectId || FREE_CHAT_FILTER}::${conv.taskId || conv.id}`;
    const list = buckets.get(key);
    if (list) list.push(conv);
    else buckets.set(key, [conv]);
  }

  const allRows: InboxRow[] = [];
  for (const [key, convs] of buckets) {
    const scored = convs.map((conv) => ({
      conv,
      status: conversationStatus(conv, input.sessions[conv.id]),
      at: Math.max(parseTime(conv.lastInteractedAt), input.sessions[conv.id]?.updatedAt ?? 0),
    }));
    scored.sort((a, b) => STATUS_RANK[b.status] - STATUS_RANK[a.status] || b.at - a.at);
    const top = scored[0]!;
    const project = projectById.get(top.conv.projectId);
    const isFreeChat = isFreeChatProjectId(top.conv.projectId) || !project;
    const workspaceId = project?.repositoryWorkspaceId ?? null;
    allRows.push({
      key,
      taskId: top.conv.taskId,
      projectId: top.conv.projectId,
      projectName: isFreeChat ? null : project.name,
      isFreeChat,
      workspaceId,
      title: top.conv.title,
      primary: top.conv,
      conversationCount: convs.length,
      providers: [...new Set(scored.map((s) => s.conv.providerId).filter(Boolean))].slice(0, 4),
      status: top.status,
      lastAt: Math.max(...scored.map((s) => s.at)),
    });
  }

  // Proje çipleri süzgeçten önce, tüm (ertelenmemiş) satırlardan hesaplanır.
  const chipMap = new Map<string, InboxProjectChip & { lastAt: number }>();
  const snoozed: { row: InboxRow; until: number }[] = [];
  const active: InboxRow[] = [];
  for (const row of allRows) {
    const snooze =
      input.snoozes && row.taskId ? getSnooze(input.snoozes, row.projectId, row.taskId) : null;
    if (snooze) {
      if (rowMatches(row, q, providerLabel)) snoozed.push({ row, until: snooze.until });
      continue;
    }
    active.push(row);
    const chipId = row.isFreeChat ? FREE_CHAT_FILTER : row.projectId;
    const live = row.status !== 'idle' && row.status !== 'unread';
    const chip = chipMap.get(chipId);
    if (chip) {
      chip.count += 1;
      chip.live ||= live;
      chip.lastAt = Math.max(chip.lastAt, row.lastAt);
    } else {
      chipMap.set(chipId, {
        id: chipId,
        label: row.isFreeChat ? 'Serbest' : (row.projectName ?? 'Proje'),
        count: 1,
        live,
        lastAt: row.lastAt,
      });
    }
  }

  const filter = input.projectFilter ?? null;
  const scoped = active.filter((row) => {
    if (filter) {
      const chipId = row.isFreeChat ? FREE_CHAT_FILTER : row.projectId;
      if (chipId !== filter) return false;
    }
    return rowMatches(row, q, providerLabel);
  });

  const counts: InboxCounts = {
    all: scoped.length,
    working: 0,
    attention: 0,
    pinned: 0,
  };
  for (const row of scoped) {
    if (isAttentionStatus(row.status)) counts.attention += 1;
    if (row.status === 'working') counts.working += 1;
    if (pinnedOrder.has(row.key)) counts.pinned += 1;
  }

  const statusFilter: InboxStatusFilter = input.statusFilter ?? 'all';
  const visible = scoped.filter((row) => {
    if (statusFilter === 'working') return row.status === 'working';
    if (statusFilter === 'attention') return isAttentionStatus(row.status);
    if (statusFilter === 'pinned') return pinnedOrder.has(row.key);
    return true;
  });

  const attention: InboxRow[] = [];
  const working: InboxRow[] = [];
  const pinned: InboxRow[] = [];
  const grouped = new Map<InboxGroupId, InboxRow[]>();
  for (const row of visible) {
    if (isAttentionStatus(row.status)) attention.push(row);
    else if (row.status === 'working') working.push(row);
    else if (pinnedOrder.has(row.key)) pinned.push(row);
    else {
      const id = inboxGroupFor(row.lastAt, now);
      const list = grouped.get(id);
      if (list) list.push(row);
      else grouped.set(id, [row]);
    }
  }

  const byRecent = (a: InboxRow, b: InboxRow) => b.lastAt - a.lastAt;
  attention.sort((a, b) => STATUS_RANK[b.status] - STATUS_RANK[a.status] || byRecent(a, b));
  working.sort(byRecent);
  pinned.sort((a, b) => (pinnedOrder.get(a.key) ?? 0) - (pinnedOrder.get(b.key) ?? 0));
  const groups: InboxGroup[] = (['today', 'yesterday', 'week', 'older'] as const)
    .filter((id) => grouped.has(id))
    .map((id) => ({ id, label: GROUP_LABELS[id], rows: grouped.get(id)!.sort(byRecent) }));

  const projectChips = [...chipMap.values()]
    .sort((a, b) => Number(b.live) - Number(a.live) || b.lastAt - a.lastAt)
    .map(({ lastAt: _lastAt, ...chip }) => chip);

  return {
    attention,
    working,
    pinned,
    groups,
    snoozed: snoozed.sort((a, b) => a.until - b.until),
    projectChips,
    counts,
    visibleCount: visible.length,
  };
}

/** Durumun kısa Türkçe etiketi (satır alt yazısı ve rozetler için). */
export function inboxStatusLabel(status: InboxStatus): string | null {
  switch (status) {
    case 'permission':
      return 'Onay bekliyor';
    case 'question':
      return 'Yanıt bekliyor';
    case 'error':
      return 'Hata verdi';
    case 'working':
      return 'Çalışıyor';
    case 'unread':
      return 'Yeni yanıt';
    case 'idle':
      return null;
  }
}

/** Liste satırı için kısa göreli zaman: "şimdi", "5 dk", "3 sa", "dün", "4 gün", "12 Kas". */
export function compactTime(ms: number, now: number = Date.now()): string {
  if (!ms) return '';
  const diffMin = Math.max(0, Math.floor((now - ms) / 60_000));
  if (diffMin < 1) return 'şimdi';
  if (diffMin < 60) return `${diffMin} dk`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24 && ms >= startOfDay(now)) return `${diffHour} sa`;
  const group = inboxGroupFor(ms, now);
  if (group === 'today') return `${diffHour} sa`;
  if (group === 'yesterday') return 'dün';
  if (group === 'week')
    return `${Math.max(2, Math.round((startOfDay(now) - startOfDay(ms)) / 86_400_000))} gün`;
  return new Date(ms).toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' });
}
