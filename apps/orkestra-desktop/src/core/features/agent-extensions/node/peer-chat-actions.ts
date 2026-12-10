import { randomUUID } from 'node:crypto';
import { stripLeakedSystemMessages } from '@orkestra/core/runtimes/acp/api/client';
import { err, ok, type Result } from '@orkestra/shared';
import type { Controller } from '@orkestra/wire/rpc';
import type { AgentStatus } from '@core/primitives/agents/api';

export const PEER_GUARD_WINDOW_MS = 5 * 60_000;
export const MAX_PEER_RELAY_HOPS = 6;
export const MAX_OUTBOUND_PER_WINDOW = 20;

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const DEFAULT_READ_LIMIT = 12;
const MAX_READ_LIMIT = 30;
const MAX_READ_MESSAGE_CHARS = 1500;
const MIN_PREFIX_MATCH_LENGTH = 6;
const MAX_AMBIGUOUS_CANDIDATES = 6;

const DEEP_LINK_TASK_RE = /^(?:orkestra|sovra):\/\/task\/([^/?#]+)/i;

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  gemini: 'Gemini',
  grok: 'Grok',
  kimi: 'Kimi',
  glm: 'GLM',
  'qwen-colab': 'Qwen 4 (Colab)',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  copilot: 'Copilot',
};

export type PeerMessageDelivery = 'auto' | 'queue' | 'steer';

export type PeerDeliveryMode = 'steered' | 'queued' | 'started' | 'tui_input';

export type PeerChatConversationRecord = {
  id: string;
  projectId: string;
  taskId: string;
  title: string;
  taskName?: string;
  providerId: string;
  type?: 'acp' | 'pty';
  sessionId?: string | null;
  isInitialConversation?: boolean | null;
  agentStatus?: AgentStatus | null;
  lastInteractedAt?: string | null;
  lastSessionActivityAt?: string | null;
  updatedAt?: string | null;
};

export type PeerChatProjectRecord = {
  id: string;
  name: string;
};

export type PeerChatHistoryTurn = {
  items?: ReadonlyArray<{
    kind?: unknown;
    role?: unknown;
    text?: unknown;
    createdAt?: unknown;
  }>;
};

export type PeerChatSummary = {
  conversationId: string;
  taskId: string;
  projectId: string;
  projectName: string | null;
  title: string;
  taskName: string | null;
  provider: string;
  providerLabel: string | null;
  type: 'acp' | 'pty';
  sessionId: string | null;
  agentStatus: AgentStatus | null;
  lastInteractedAt: string | null;
  isCurrent: boolean;
  isInitialConversation: boolean;
};

export type ListPeerChatsInput = {
  callerConversationId: string;
  query?: string;
  projectId?: string;
  includeCurrent?: boolean;
  limit?: number;
};

export type ListPeerChatsSuccess = {
  callerConversationId: string;
  total: number;
  chats: PeerChatSummary[];
};

export type PeerChatMessageEntry = {
  role: 'user' | 'assistant';
  text: string;
  createdAt: number | null;
  truncated: boolean;
};

export type ReadPeerChatMessagesInput = {
  callerConversationId: string;
  target: string;
  limit?: number;
  wakeIfNeeded?: boolean;
};

export type ReadPeerChatMessagesSuccess = {
  chat: PeerChatSummary;
  source: 'cache' | 'live' | 'empty';
  messages: PeerChatMessageEntry[];
};

export type SendPeerChatMessageInput = {
  callerConversationId: string;
  target: string;
  message: string;
  delivery?: PeerMessageDelivery;
  expectReply?: boolean;
};

export type PeerEndpointInfo = {
  conversationId: string;
  taskId: string | null;
  projectId: string | null;
  projectName: string | null;
  title: string;
  provider: string | null;
  providerLabel: string | null;
  type: 'acp' | 'pty' | null;
};

export type SendPeerChatMessageSuccess = {
  delivered: true;
  mode: PeerDeliveryMode;
  sender: PeerEndpointInfo;
  target: PeerEndpointInfo;
  relayHop: number;
  maxRelayHops: number;
  visibleText: string;
};

export type PeerChatActions = {
  listChats(input: ListPeerChatsInput): Promise<Result<ListPeerChatsSuccess, string>>;
  readChatMessages(
    input: ReadPeerChatMessagesInput
  ): Promise<Result<ReadPeerChatMessagesSuccess, string>>;
  sendChatMessage(
    input: SendPeerChatMessageInput
  ): Promise<Result<SendPeerChatMessageSuccess, string>>;
  /** Sohbetin sağlayıcısı (ör. 'claude', 'qwen-colab'); sohbet bulunamazsa null. */
  getConversationProvider?(conversationId: string): Promise<string | null>;
};

export type PeerChatActionsDeps = {
  getConversations: () => Promise<readonly PeerChatConversationRecord[]>;
  getProjects: () => Promise<readonly PeerChatProjectRecord[]>;
  getCachedHistory: (input: {
    conversationId: string;
  }) => Promise<{ turns?: readonly PeerChatHistoryTurn[] } | null>;
  attachAcp: (input: { conversationId: string }) => Promise<Result<unknown, unknown>>;
  loadAcpHistory: (input: {
    conversationId: string;
    limit: number;
  }) => Promise<Result<{ turns?: readonly PeerChatHistoryTurn[]; unavailable?: true }, unknown>>;
  sendAcpPrompt: (input: {
    conversationId: string;
    promptId: string;
    prompt: { text: string; hiddenContext?: string };
    placement?: PeerMessageDelivery;
  }) => Promise<Result<{ queued?: boolean; steered?: boolean }, unknown>>;
  hydrateConversation?: (input: {
    projectId: string;
    taskId: string;
    conversationId: string;
  }) => Promise<Result<unknown, unknown>>;
  sendTuiInput: (input: {
    conversationId: string;
    data: string;
  }) => Promise<Result<unknown, unknown>>;
  now?: () => number;
  randomId?: () => string;
};

function sanitizeSenderTitle(raw: string): string {
  const cleaned = raw
    .replace(/\r?\n+/g, ' ')
    .replace(/[«»]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || 'Diğer sohbet';
}

export function formatPeerProviderLabel(provider?: string | null): string | null {
  const trimmed = provider?.trim();
  if (!trimmed) return null;
  const known = PROVIDER_LABELS[trimmed.toLowerCase()];
  if (known) return known;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * UI ayrıştırıcısıyla birebir uyumlu sohbetler arası mesaj biçimini üretir.
 */
export function formatPeerMessageText(input: {
  senderTitle: string;
  senderProvider?: string | null;
  message: string;
}): string {
  const title = sanitizeSenderTitle(input.senderTitle);
  const providerLabel = formatPeerProviderLabel(input.senderProvider);
  const body = input.message.trim();
  if (providerLabel) {
    return `«${title}» sohbetinden mesaj (${providerLabel}):\n${body}`;
  }
  return `«${title}» sohbetinden mesaj:\n${body}`;
}

function normalizeTargetIdentifier(raw: string): string {
  const trimmed = raw.trim();
  const match = DEEP_LINK_TASK_RE.exec(trimmed);
  if (!match?.[1]) return trimmed;
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return match[1].trim();
  }
}

function conversationTypeOf(conv: PeerChatConversationRecord): 'acp' | 'pty' {
  return conv.type === 'acp' ? 'acp' : 'pty';
}

function conversationDisplayTitle(conv: PeerChatConversationRecord): string {
  const taskName = conv.taskName?.trim();
  if (taskName) return taskName;
  const title = conv.title?.trim();
  if (title) return title;
  return conv.providerId?.trim() || 'Diğer sohbet';
}

function parseActivityTimestamp(conv: PeerChatConversationRecord): number {
  const candidate =
    conv.lastSessionActivityAt ?? conv.lastInteractedAt ?? conv.updatedAt ?? null;
  if (!candidate) return 0;
  const parsed = Date.parse(candidate);
  return Number.isFinite(parsed) ? parsed : 0;
}

function comparePreferredConversation(
  a: PeerChatConversationRecord,
  b: PeerChatConversationRecord
): number {
  const aIsAcp = conversationTypeOf(a) === 'acp' ? 1 : 0;
  const bIsAcp = conversationTypeOf(b) === 'acp' ? 1 : 0;
  if (aIsAcp !== bIsAcp) return bIsAcp - aIsAcp;

  const aInitial = a.isInitialConversation ? 1 : 0;
  const bInitial = b.isInitialConversation ? 1 : 0;
  if (aInitial !== bInitial) return bInitial - aInitial;

  const activityDiff = parseActivityTimestamp(b) - parseActivityTimestamp(a);
  if (activityDiff !== 0) return activityDiff;

  return a.id.localeCompare(b.id);
}

function pickPreferredConversation(
  conversations: readonly PeerChatConversationRecord[]
): PeerChatConversationRecord {
  return [...conversations].sort(comparePreferredConversation)[0]!;
}

function toPeerChatSummary(
  conv: PeerChatConversationRecord,
  projectNameById: ReadonlyMap<string, string>,
  callerConversationId?: string
): PeerChatSummary {
  const provider = conv.providerId?.trim() || 'unknown';
  return {
    conversationId: conv.id,
    taskId: conv.taskId,
    projectId: conv.projectId,
    projectName: projectNameById.get(conv.projectId) ?? null,
    title: conversationDisplayTitle(conv),
    taskName: conv.taskName?.trim() || null,
    provider,
    providerLabel: formatPeerProviderLabel(provider),
    type: conversationTypeOf(conv),
    sessionId: conv.sessionId?.trim() || null,
    agentStatus: conv.agentStatus ?? null,
    lastInteractedAt: conv.lastSessionActivityAt ?? conv.lastInteractedAt ?? conv.updatedAt ?? null,
    isCurrent: callerConversationId !== undefined && conv.id === callerConversationId,
    isInitialConversation: conv.isInitialConversation === true,
  };
}

function formatAmbiguousCandidatesError(
  rawTarget: string,
  candidates: readonly PeerChatConversationRecord[],
  projectNameById: ReadonlyMap<string, string>
): string {
  const sorted = [...candidates].sort(comparePreferredConversation);
  const lines = sorted.slice(0, MAX_AMBIGUOUS_CANDIDATES).map((conv) => {
    const summary = toPeerChatSummary(conv, projectNameById);
    const projectLabel = summary.projectName ?? 'none';
    return `- conversationId=${summary.conversationId}, title="${summary.title}", provider=${summary.provider}, projectName="${projectLabel}"`;
  });
  const suffix =
    sorted.length > MAX_AMBIGUOUS_CANDIDATES
      ? `\n...and ${sorted.length - MAX_AMBIGUOUS_CANDIDATES} more.`
      : '';
  return `Target "${rawTarget}" matched multiple chats. Specify an exact conversationId:\n${lines.join('\n')}${suffix}`;
}

function resolveUniqueOrSingleTask(
  rawTarget: string,
  matches: readonly PeerChatConversationRecord[],
  projectNameById: ReadonlyMap<string, string>
): Result<PeerChatConversationRecord, string> {
  if (matches.length === 1) {
    return ok(matches[0]!);
  }
  const distinctTaskIds = new Set(matches.map((conv) => conv.taskId));
  if (distinctTaskIds.size === 1) {
    return ok(pickPreferredConversation(matches));
  }
  return err(formatAmbiguousCandidatesError(rawTarget, matches, projectNameById));
}

/**
 * Hedef sohbeti kesin öncelik sırasıyla çözer:
 * 1. Tam `conversation.id`
 * 2. Tam `conversation.sessionId` (providerSessionId)
 * 3. Tam `conversation.taskId` (birden fazla sohbet varsa ACP > ilk sohbet > en güncel)
 * 4. En az 6 karakterlik benzersiz küçük/büyük harf duyarsız önek (`id`, `taskId`, `sessionId`)
 * 5. `taskName` veya `conversation.title` üzerinde tam küçük/büyük harf duyarsız eşleşme
 * 6. `taskName` veya `conversation.title` üzerinde benzersiz alt dize eşleşmesi
 */
export function resolveTargetChat(
  rawTarget: string,
  conversations: readonly PeerChatConversationRecord[],
  projectNameById: ReadonlyMap<string, string>
): Result<PeerChatConversationRecord, string> {
  const normalized = normalizeTargetIdentifier(rawTarget);
  if (!normalized) {
    return err('Target chat identifier cannot be empty.');
  }

  // 1. Exact conversation.id
  const byId = conversations.find((conv) => conv.id === normalized);
  if (byId) return ok(byId);

  // 2. Exact conversation.sessionId
  const bySession = conversations.filter((conv) => conv.sessionId === normalized);
  if (bySession.length > 0) {
    return ok(pickPreferredConversation(bySession));
  }

  // 3. Exact conversation.taskId
  const byTask = conversations.filter((conv) => conv.taskId === normalized);
  if (byTask.length > 0) {
    return ok(pickPreferredConversation(byTask));
  }

  const lower = normalized.toLowerCase();

  // 4. Unique case-insensitive prefix match (length >= 6) across id, taskId, sessionId
  if (normalized.length >= MIN_PREFIX_MATCH_LENGTH) {
    const prefixMatches = conversations.filter(
      (conv) =>
        conv.id.toLowerCase().startsWith(lower) ||
        conv.taskId.toLowerCase().startsWith(lower) ||
        (typeof conv.sessionId === 'string' && conv.sessionId.toLowerCase().startsWith(lower))
    );
    if (prefixMatches.length === 1) {
      return ok(prefixMatches[0]!);
    }
    if (prefixMatches.length > 1) {
      const distinctTaskIds = new Set(prefixMatches.map((conv) => conv.taskId));
      const matchedTaskPrefix = prefixMatches[0]!.taskId.toLowerCase().startsWith(lower);
      if (distinctTaskIds.size === 1 && matchedTaskPrefix) {
        return ok(pickPreferredConversation(prefixMatches));
      }
      return err(formatAmbiguousCandidatesError(rawTarget, prefixMatches, projectNameById));
    }
  }

  // 5. Exact case-insensitive match on taskName or conversation.title
  const exactTitleMatches = conversations.filter((conv) => {
    const taskName = conv.taskName?.trim().toLowerCase();
    const title = conv.title.trim().toLowerCase();
    return taskName === lower || title === lower;
  });
  if (exactTitleMatches.length > 0) {
    return resolveUniqueOrSingleTask(rawTarget, exactTitleMatches, projectNameById);
  }

  // 6. Unique case-insensitive substring match on taskName or conversation.title
  const substringMatches = conversations.filter((conv) => {
    const taskName = conv.taskName?.trim().toLowerCase() ?? '';
    const title = conv.title.trim().toLowerCase();
    return taskName.includes(lower) || title.includes(lower);
  });
  if (substringMatches.length > 0) {
    return resolveUniqueOrSingleTask(rawTarget, substringMatches, projectNameById);
  }

  return err(`Target chat "${rawTarget}" not found. Call list_chats to inspect available chats.`);
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function extractMessagesFromTurns(
  turns: readonly PeerChatHistoryTurn[],
  limit: number
): PeerChatMessageEntry[] {
  const messages: PeerChatMessageEntry[] = [];
  for (const turn of turns) {
    for (const item of turn.items ?? []) {
      if (item.kind !== 'message') continue;
      if (item.role !== 'user' && item.role !== 'assistant') continue;
      if (typeof item.text !== 'string') continue;
      const raw = item.role === 'assistant' ? stripLeakedSystemMessages(item.text) : item.text;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const truncated = trimmed.length > MAX_READ_MESSAGE_CHARS;
      const text = truncated ? `${trimmed.slice(0, MAX_READ_MESSAGE_CHARS - 1)}…` : trimmed;
      messages.push({
        role: item.role,
        text,
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : null,
        truncated,
      });
    }
  }
  return messages.slice(-limit);
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, ' ');
}

function buildPeerHiddenContext(params: {
  senderConversationId: string;
  senderTaskId: string | null;
  senderProjectId: string | null;
  senderTitle: string;
  senderProvider: string | null;
  targetConversationId: string;
  relayHop: number;
  maxRelayHops: number;
  expectReply: boolean;
}): string {
  const attrs = [
    `sender_conversation_id="${escapeXmlAttr(params.senderConversationId)}"`,
    ...(params.senderTaskId ? [`sender_task_id="${escapeXmlAttr(params.senderTaskId)}"`] : []),
    ...(params.senderProjectId
      ? [`sender_project_id="${escapeXmlAttr(params.senderProjectId)}"`]
      : []),
    `sender_title="${escapeXmlAttr(params.senderTitle)}"`,
    ...(params.senderProvider
      ? [`sender_provider="${escapeXmlAttr(params.senderProvider)}"`]
      : []),
    `target_conversation_id="${escapeXmlAttr(params.targetConversationId)}"`,
    `relay_hop="${params.relayHop}"`,
    `max_relay_hops="${params.maxRelayHops}"`,
    `expect_reply="${params.expectReply ? 'true' : 'false'}"`,
  ].join(' ');

  const lines = [
    `<sovra_peer_message ${attrs}>`,
    `This message was sent from another Sovra chat ("${params.senderTitle}", conversationId=${params.senderConversationId}), not directly typed by the user.`,
    params.expectReply
      ? `The sender requested a reply. When you have the answer, reply back once via send_chat_message with target="${params.senderConversationId}" and expect_reply=false.`
      : 'No reply back to the sender is needed unless clarification or a critical follow-up is genuinely required.',
  ];

  if (params.relayHop >= params.maxRelayHops - 1) {
    lines.push(
      `WARNING: Relay hop ${params.relayHop}/${params.maxRelayHops} reached between these two chats. Stop back-and-forth relaying after this turn and summarize any remaining work for the user.`
    );
  }

  lines.push('</sovra_peer_message>');
  return lines.join('\n');
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

function pruneWindow(timestamps: readonly number[], cutoff: number): number[] {
  return timestamps.filter((ts) => ts > cutoff);
}

function describeError(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { type?: unknown; message?: unknown };
    if (typeof record.message === 'string' && record.message) return record.message.slice(0, 300);
    if (typeof record.type === 'string') return record.type;
  }
  if (error instanceof Error) return error.message.slice(0, 300);
  if (typeof error === 'string' && error) return error.slice(0, 300);
  return 'unknown error';
}

function toResult<T>(value: unknown): Result<T, unknown> {
  if (value && typeof value === 'object' && 'success' in value) {
    const fallible = value as { success: unknown; data?: T; error?: unknown };
    if (fallible.success === true) {
      return ok(fallible.data as T);
    }
    if (fallible.success === false) {
      return err(fallible.error);
    }
  }
  return ok(value as T);
}

/**
 * `orkestra-extras` MCP araçları (`list_chats`, `read_chat_messages`, `send_chat_message`) için
 * sohbetler arası listeleme, geçmiş okuma ve güvenli mesaj iletimi akışlarını yürütür.
 */
export function createPeerChatActions(deps: PeerChatActionsDeps): PeerChatActions {
  const now = deps.now ?? Date.now;
  const randomId = deps.randomId ?? randomUUID;
  const pairRelayTimestamps = new Map<string, number[]>();
  const outboundTimestamps = new Map<string, number[]>();

  async function loadSnapshot(): Promise<{
    conversations: readonly PeerChatConversationRecord[];
    projectNameById: Map<string, string>;
  }> {
    const [conversations, projects] = await Promise.all([
      deps.getConversations(),
      deps.getProjects().catch(() => [] as readonly PeerChatProjectRecord[]),
    ]);
    const projectNameById = new Map<string, string>();
    for (const project of projects) {
      projectNameById.set(project.id, project.name);
    }
    return { conversations, projectNameById };
  }

  function pruneAllGuards(currentMs: number): void {
    const cutoff = currentMs - PEER_GUARD_WINDOW_MS;
    for (const [key, list] of pairRelayTimestamps) {
      const next = pruneWindow(list, cutoff);
      if (next.length === 0) pairRelayTimestamps.delete(key);
      else pairRelayTimestamps.set(key, next);
    }
    for (const [key, list] of outboundTimestamps) {
      const next = pruneWindow(list, cutoff);
      if (next.length === 0) outboundTimestamps.delete(key);
      else outboundTimestamps.set(key, next);
    }
  }

  return {
    async getConversationProvider(conversationId) {
      const conversations = await deps.getConversations();
      const record = conversations.find((conv) => conv.id === conversationId);
      return record?.providerId?.trim() || null;
    },
    async listChats(input) {
      const { conversations, projectNameById } = await loadSnapshot();
      const query = input.query?.trim().toLowerCase();
      const projectId = input.projectId?.trim();
      const includeCurrent = input.includeCurrent === true;
      const limit = clampInt(input.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);

      const filtered = conversations
        .filter((conv) => {
          if (!includeCurrent && conv.id === input.callerConversationId) return false;
          if (projectId && conv.projectId !== projectId) return false;
          if (!query) return true;
          const summary = toPeerChatSummary(conv, projectNameById, input.callerConversationId);
          const haystack = [
            summary.title,
            summary.taskName ?? '',
            summary.projectName ?? '',
            summary.provider,
            summary.providerLabel ?? '',
            summary.conversationId,
            summary.taskId,
            summary.sessionId ?? '',
          ]
            .join('\n')
            .toLowerCase();
          return haystack.includes(query);
        })
        .sort((a, b) => {
          const activityDiff = parseActivityTimestamp(b) - parseActivityTimestamp(a);
          if (activityDiff !== 0) return activityDiff;
          return conversationDisplayTitle(a).localeCompare(conversationDisplayTitle(b));
        });

      return ok({
        callerConversationId: input.callerConversationId,
        total: filtered.length,
        chats: filtered
          .slice(0, limit)
          .map((conv) => toPeerChatSummary(conv, projectNameById, input.callerConversationId)),
      });
    },

    async readChatMessages(input) {
      const { conversations, projectNameById } = await loadSnapshot();
      const resolved = resolveTargetChat(input.target, conversations, projectNameById);
      if (!resolved.success) return resolved;

      const target = resolved.data;
      const targetType = conversationTypeOf(target);
      const limit = clampInt(input.limit, DEFAULT_READ_LIMIT, 1, MAX_READ_LIMIT);

      let turns: readonly PeerChatHistoryTurn[] = [];
      let source: 'cache' | 'live' | 'empty' = 'empty';

      try {
        const cached = await deps.getCachedHistory({ conversationId: target.id });
        if (cached?.turns && cached.turns.length > 0) {
          turns = cached.turns;
          source = 'cache';
        }
      } catch {
        // Önbellek hatası sessizce geçilir; gerekirse canlı geçmiş denenir.
      }

      const shouldWake =
        turns.length === 0 &&
        targetType === 'acp' &&
        (input.wakeIfNeeded === true || target.agentStatus === 'working');

      if (shouldWake) {
        try {
          const attached = await deps.attachAcp({ conversationId: target.id });
          if (attached.success) {
            const loaded = await deps.loadAcpHistory({ conversationId: target.id, limit });
            if (loaded.success && !loaded.data.unavailable && loaded.data.turns?.length) {
              turns = loaded.data.turns;
              source = 'live';
            }
          }
        } catch {
          // Canlı oturum bağlanamazsa güvenli biçimde boş sonuç döndürülür.
        }
      }

      return ok({
        chat: toPeerChatSummary(target, projectNameById, input.callerConversationId),
        source,
        messages: extractMessagesFromTurns(turns, limit),
      });
    },

    async sendChatMessage(input) {
      const trimmedMessage = input.message.trim();
      if (!trimmedMessage) {
        return err('Message cannot be empty.');
      }

      const { conversations, projectNameById } = await loadSnapshot();
      const resolved = resolveTargetChat(input.target, conversations, projectNameById);
      if (!resolved.success) return resolved;

      const target = resolved.data;
      if (target.id === input.callerConversationId) {
        return err('Cannot send a message to the current chat itself.');
      }

      const currentMs = now();
      pruneAllGuards(currentMs);

      const pKey = pairKey(input.callerConversationId, target.id);
      const pairEvents = pairRelayTimestamps.get(pKey) ?? [];
      if (pairEvents.length >= MAX_PEER_RELAY_HOPS) {
        return err(
          `peer_loop_limit_reached: Relay limit (${MAX_PEER_RELAY_HOPS} messages per 5 minutes between these two chats) exceeded. Stop relaying and report back to the user.`
        );
      }

      const senderEvents = outboundTimestamps.get(input.callerConversationId) ?? [];
      if (senderEvents.length >= MAX_OUTBOUND_PER_WINDOW) {
        return err(
          `peer_loop_limit_reached: Outbound peer message limit (${MAX_OUTBOUND_PER_WINDOW} messages per 5 minutes from this chat) exceeded.`
        );
      }

      const senderRecord = conversations.find((conv) => conv.id === input.callerConversationId);
      const senderTitle = senderRecord ? conversationDisplayTitle(senderRecord) : 'Diğer sohbet';
      const senderProvider = senderRecord?.providerId?.trim() || null;
      const senderProjectId = senderRecord?.projectId ?? null;
      const senderInfo: PeerEndpointInfo = {
        conversationId: input.callerConversationId,
        taskId: senderRecord?.taskId ?? null,
        projectId: senderProjectId,
        projectName: senderProjectId ? (projectNameById.get(senderProjectId) ?? null) : null,
        title: senderTitle,
        provider: senderProvider,
        providerLabel: formatPeerProviderLabel(senderProvider),
        type: senderRecord ? conversationTypeOf(senderRecord) : null,
      };

      const targetType = conversationTypeOf(target);
      const targetProvider = target.providerId?.trim() || null;
      const targetInfo: PeerEndpointInfo = {
        conversationId: target.id,
        taskId: target.taskId,
        projectId: target.projectId,
        projectName: projectNameById.get(target.projectId) ?? null,
        title: conversationDisplayTitle(target),
        provider: targetProvider,
        providerLabel: formatPeerProviderLabel(targetProvider),
        type: targetType,
      };

      const relayHop = pairEvents.length + 1;
      const visibleText = formatPeerMessageText({
        senderTitle,
        senderProvider,
        message: trimmedMessage,
      });

      const hiddenContext = buildPeerHiddenContext({
        senderConversationId: input.callerConversationId,
        senderTaskId: senderInfo.taskId,
        senderProjectId: senderInfo.projectId,
        senderTitle,
        senderProvider,
        targetConversationId: target.id,
        relayHop,
        maxRelayHops: MAX_PEER_RELAY_HOPS,
        expectReply: input.expectReply === true,
      });

      let mode: PeerDeliveryMode;

      if (targetType === 'acp') {
        const attached = await deps.attachAcp({ conversationId: target.id });
        if (!attached.success) {
          return err(`Could not attach target chat session (${describeError(attached.error)}).`);
        }
        const sent = await deps.sendAcpPrompt({
          conversationId: target.id,
          promptId: randomId(),
          prompt: { text: visibleText, hiddenContext },
          placement: input.delivery ?? 'auto',
        });
        if (!sent.success) {
          return err(`Could not deliver message to target chat (${describeError(sent.error)}).`);
        }
        if (sent.data?.steered === true) {
          mode = 'steered';
        } else if (sent.data?.queued === true) {
          mode = 'queued';
        } else {
          mode = 'started';
        }
      } else {
        if (deps.hydrateConversation) {
          const hydrated = await deps.hydrateConversation({
            projectId: target.projectId,
            taskId: target.taskId,
            conversationId: target.id,
          });
          if (!hydrated.success) {
            return err(
              `Could not start target terminal chat (${describeError(hydrated.error)}).`
            );
          }
        }
        const sent = await deps.sendTuiInput({
          conversationId: target.id,
          data: `${visibleText}\r`,
        });
        if (!sent.success) {
          return err(
            `Could not send input to target terminal chat (${describeError(sent.error)}).`
          );
        }
        mode = 'tui_input';
      }

      pairRelayTimestamps.set(pKey, [...pairEvents, currentMs]);
      outboundTimestamps.set(input.callerConversationId, [...senderEvents, currentMs]);

      return ok({
        delivered: true,
        mode,
        sender: senderInfo,
        target: targetInfo,
        relayHop,
        maxRelayHops: MAX_PEER_RELAY_HOPS,
        visibleText,
      });
    },
  };
}

/**
 * Masaüstü Wire `conversations` denetleyicisini `PeerChatActions` arayüzüne bağlar.
 */
export function createPeerChatActionsFromController(deps: {
  conversationsController: Controller;
  getProjects: () => Promise<readonly PeerChatProjectRecord[]>;
}): PeerChatActions {
  const callProcedure = async <T>(path: string, input: unknown): Promise<Result<T, unknown>> => {
    try {
      const raw = await deps.conversationsController.call(path, input);
      return toResult<T>(raw);
    } catch (error) {
      return err(error);
    }
  };

  return createPeerChatActions({
    getConversations: async () => {
      const raw = await deps.conversationsController.call('getConversations', undefined);
      return Array.isArray(raw) ? (raw as PeerChatConversationRecord[]) : [];
    },
    getProjects: deps.getProjects,
    getCachedHistory: async (input) => {
      const raw = await deps.conversationsController.call('acp.getCachedHistory', input);
      return (raw ?? null) as { turns?: readonly PeerChatHistoryTurn[] } | null;
    },
    attachAcp: (input) => callProcedure('acp.attach', input),
    loadAcpHistory: (input) =>
      callProcedure<{ turns?: readonly PeerChatHistoryTurn[]; unavailable?: true }>(
        'acp.loadHistory',
        input
      ),
    sendAcpPrompt: (input) =>
      callProcedure<{ queued?: boolean; steered?: boolean }>('acp.sendPrompt', input),
    hydrateConversation: (input) => callProcedure('hydrateConversation', input),
    sendTuiInput: (input) => callProcedure('tui.sendInput', input),
  });
}
