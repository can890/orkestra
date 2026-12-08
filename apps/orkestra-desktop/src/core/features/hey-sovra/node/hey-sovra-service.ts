import { randomUUID } from 'node:crypto';
import { createEventStreamHost } from '@orkestra/wire/live';
import type { Logger } from '@orkestra/shared/logger';
import { resolveDefaultPermissionForProvider } from '@core/features/conversations/api/default-permission-mode';
import {
  DEFAULT_HEY_SOVRA_HOTKEY,
  DEFAULT_HEY_SOVRA_MODEL_ID,
  HEY_SOVRA_CONVERSATION_TTL_MS,
  HEY_SOVRA_INACTIVITY_RESET_MS,
  heySovraContract,
  type HeySovraChannel,
  type HeySovraChannelInput,
  type HeySovraConversationSummary,
  type HeySovraDispatchAgentOption,
  type HeySovraDispatchedTask,
  type HeySovraDispatchPermissionMode,
  type HeySovraListeningState,
  type HeySovraMessage,
  type HeySovraProcessVoiceClipInput,
  type HeySovraProcessVoiceClipOutput,
  type HeySovraSelectConversationInput,
  type HeySovraSendMessageInput,
  type HeySovraSendMessageOutput,
  type HeySovraSetSettingsInput,
  type HeySovraSource,
  type HeySovraState,
  type HeySovraTaskAnnouncementScope,
  type HeySovraTriggerWakeInput,
  type HeySovraWakeSource,
} from '@core/features/hey-sovra/api/contract';
import type { AgentEvent } from '@core/primitives/agents/api';
import type { CreateTaskParams, CreateTaskSuccess, CreateTaskError } from '@core/primitives/tasks/api';
import type { Result } from '@orkestra/shared';
import type { AppDb } from '@core/services/app-db/node/db';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import type { Transcription, VoiceError } from '@core/features/voice/api/contract';
import { resolveEffectiveDispatchModel } from './dispatch-agents';
import {
  buildFallbackTaskCompletionSummary,
  normalizeHydrogenModelId,
  type HydrogenAtlasPort,
  type HydrogenProjectRef,
  type HydrogenRouter,
  type HydrogenTrackedTaskContext,
} from './hydrogen-router';
import type { MacWakeDaemonStatus } from './mac-wake-daemon';
import { detectHeySovraCloseCommand, detectHeySovraWake } from './wake-word';

const MAX_STORED_MESSAGES = 60;
const MAX_STORED_CONVERSATIONS = 30;
const MAX_TRACKED_TASKS = 20;
const RECENT_TASK_CONTEXT_WINDOW_MS = 2 * 60 * 60 * 1000;
const MAX_RECENT_TASKS_FOR_ROUTER = 3;
const LATEST_REPLY_READ_TIMEOUT_MS = 1_500;
const ATLAS_CONTEXT_TIMEOUT_MS = 1_500;
const DUPLICATE_ANNOUNCEMENT_WINDOW_MS = 5_000;
const DEFAULT_REPLY_RETRY_DELAYS_MS: readonly [number, number] = [300, 600];
const MAX_CONVERSATION_TITLE_CHARS = 48;
const MAX_PREVIEW_CHARS = 120;
const DEFAULT_CONVERSATION_TITLE = 'Yeni konuşma';
const MAX_REPLY_AUDIO_BYTES = Math.floor(2.5 * 1024 * 1024);
const STREAM_CHUNK_RAW_BYTES = 160_000;
const DEFAULT_PROVIDER_ID = 'antigravity';
const DEFAULT_LISTEN_WATCHDOG_MS = 16_000;
export const BUSY_WATCHDOG_MS = 35_000;
const PRUNE_SWEEP_INTERVAL_MS = 15 * 60_000;

export function resolveChannelForSource(source?: HeySovraSource): HeySovraChannel {
  return source === 'mobile' || source === 'wake-mobile' ? 'mobile' : 'desktop';
}

export type HeySovraPersistedSettings = {
  wakeWordEnabled: boolean;
  autoSpeakDesktop: boolean;
  autoSpeakMobile: boolean;
  /** Eski kayıtlarla uyumluluk için tutulur (`autoSpeakDesktop` ile aynıdır). */
  autoSpeakReplies?: boolean;
  announceTaskCompletions: boolean;
  taskAnnouncementScope: HeySovraTaskAnnouncementScope;
  atlasAccessEnabled: boolean;
  dispatchProvider: string | null;
  dispatchModel: string | null;
  dispatchEffort: string | null;
  dispatchPermissionMode: HeySovraDispatchPermissionMode | null;
  modelId: string;
  lastWakeAt: number | null;
  lastWakeDesktopAt: number | null;
  lastWakeMobileAt: number | null;
};

const VALID_DISPATCH_PERMISSION_MODES = new Set<HeySovraDispatchPermissionMode>([
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypass',
]);

function normalizeOptionalStringSetting(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeDispatchPermissionMode(value: unknown): HeySovraDispatchPermissionMode | null {
  if (typeof value !== 'string') return null;
  return VALID_DISPATCH_PERMISSION_MODES.has(value as HeySovraDispatchPermissionMode)
    ? (value as HeySovraDispatchPermissionMode)
    : null;
}

const DEFAULT_SETTINGS: HeySovraPersistedSettings = {
  wakeWordEnabled: false,
  autoSpeakDesktop: true,
  autoSpeakMobile: true,
  autoSpeakReplies: true,
  announceTaskCompletions: true,
  taskAnnouncementScope: 'hey-sovra',
  atlasAccessEnabled: true,
  dispatchProvider: null,
  dispatchModel: null,
  dispatchEffort: null,
  dispatchPermissionMode: null,
  modelId: DEFAULT_HEY_SOVRA_MODEL_ID,
  lastWakeAt: null,
  lastWakeDesktopAt: null,
  lastWakeMobileAt: null,
};

function normalizePersistedSettings(
  stored: Partial<HeySovraPersistedSettings> | null | undefined
): HeySovraPersistedSettings {
  const legacyAutoSpeak =
    typeof stored?.autoSpeakReplies === 'boolean' ? stored.autoSpeakReplies : undefined;
  const autoSpeakDesktop =
    typeof stored?.autoSpeakDesktop === 'boolean'
      ? stored.autoSpeakDesktop
      : (legacyAutoSpeak ?? DEFAULT_SETTINGS.autoSpeakDesktop);
  const autoSpeakMobile =
    typeof stored?.autoSpeakMobile === 'boolean'
      ? stored.autoSpeakMobile
      : (legacyAutoSpeak ?? DEFAULT_SETTINGS.autoSpeakMobile);
  const legacyLastWake =
    typeof stored?.lastWakeAt === 'number' && Number.isFinite(stored.lastWakeAt)
      ? stored.lastWakeAt
      : null;
  const lastWakeDesktopAt =
    typeof stored?.lastWakeDesktopAt === 'number' && Number.isFinite(stored.lastWakeDesktopAt)
      ? stored.lastWakeDesktopAt
      : stored?.lastWakeDesktopAt === null
        ? null
        : legacyLastWake;
  const lastWakeMobileAt =
    typeof stored?.lastWakeMobileAt === 'number' && Number.isFinite(stored.lastWakeMobileAt)
      ? stored.lastWakeMobileAt
      : null;
  return {
    wakeWordEnabled:
      typeof stored?.wakeWordEnabled === 'boolean'
        ? stored.wakeWordEnabled
        : DEFAULT_SETTINGS.wakeWordEnabled,
    autoSpeakDesktop,
    autoSpeakMobile,
    autoSpeakReplies: autoSpeakDesktop,
    announceTaskCompletions:
      typeof stored?.announceTaskCompletions === 'boolean'
        ? stored.announceTaskCompletions
        : DEFAULT_SETTINGS.announceTaskCompletions,
    taskAnnouncementScope:
      stored?.taskAnnouncementScope === 'all' ? 'all' : DEFAULT_SETTINGS.taskAnnouncementScope,
    atlasAccessEnabled:
      typeof stored?.atlasAccessEnabled === 'boolean'
        ? stored.atlasAccessEnabled
        : DEFAULT_SETTINGS.atlasAccessEnabled,
    dispatchProvider: normalizeOptionalStringSetting(stored?.dispatchProvider),
    dispatchModel: normalizeOptionalStringSetting(stored?.dispatchModel),
    dispatchEffort: normalizeOptionalStringSetting(stored?.dispatchEffort),
    dispatchPermissionMode: normalizeDispatchPermissionMode(stored?.dispatchPermissionMode),
    modelId: normalizeHydrogenModelId(stored?.modelId),
    lastWakeAt: legacyLastWake ?? lastWakeDesktopAt ?? lastWakeMobileAt,
    lastWakeDesktopAt,
    lastWakeMobileAt,
  };
}

export type HeySovraTrackedTask = {
  conversationId: string;
  taskId: string;
  projectId: string;
  projectName: string;
  taskTitle: string;
  agentPrompt: string;
  provider: string;
  channel: HeySovraChannel;
  heySovraConversationId: string;
  status: 'running' | 'completed' | 'error';
  dispatchedAt: number;
  completedAt: number | null;
  lastAssistantText: string | null;
  announcedTurnKey?: string | null;
};

export type HeySovraConversationMeta = {
  readonly projectId: string;
  readonly projectName: string;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly provider: string;
  readonly isBackgroundWorker?: boolean;
};

export type HeySovraPersistedConversation = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: HeySovraMessage[];
};

export type HeySovraStore = {
  getHistory(channel: HeySovraChannel): Promise<HeySovraMessage[]>;
  setHistory(channel: HeySovraChannel, messages: readonly HeySovraMessage[]): Promise<void>;
  getConversations?(channel: HeySovraChannel): Promise<HeySovraPersistedConversation[] | null>;
  setConversations?(
    channel: HeySovraChannel,
    conversations: readonly HeySovraPersistedConversation[]
  ): Promise<void>;
  getTrackedTasks?(): Promise<HeySovraTrackedTask[]>;
  setTrackedTasks?(tasks: readonly HeySovraTrackedTask[]): Promise<void>;
  getSettings(): Promise<HeySovraPersistedSettings>;
  setSettings(settings: HeySovraPersistedSettings): Promise<void>;
};

type HeySovraKvSchema = {
  history: HeySovraMessage[];
  historyDesktop: HeySovraMessage[];
  historyMobile: HeySovraMessage[];
  conversationsDesktop: HeySovraPersistedConversation[];
  conversationsMobile: HeySovraPersistedConversation[];
  trackedTasks: HeySovraTrackedTask[];
  settings: Partial<HeySovraPersistedSettings>;
};

function sanitizeTrackedTask(
  raw: HeySovraTrackedTask,
  cutoff: number
): HeySovraTrackedTask | null {
  if (
    !raw ||
    typeof raw !== 'object' ||
    typeof raw.conversationId !== 'string' ||
    !raw.conversationId.trim()
  ) {
    return null;
  }
  const dispatchedAt =
    typeof raw.dispatchedAt === 'number' && Number.isFinite(raw.dispatchedAt)
      ? raw.dispatchedAt
      : 0;
  const completedAt =
    typeof raw.completedAt === 'number' && Number.isFinite(raw.completedAt)
      ? raw.completedAt
      : null;
  const effectiveTs = Math.max(dispatchedAt, completedAt ?? 0);
  if (effectiveTs < cutoff) return null;

  const status: HeySovraTrackedTask['status'] =
    raw.status === 'completed' || raw.status === 'error' ? raw.status : 'running';
  return {
    conversationId: raw.conversationId.trim(),
    taskId: typeof raw.taskId === 'string' ? raw.taskId : '',
    projectId: typeof raw.projectId === 'string' ? raw.projectId : '',
    projectName: typeof raw.projectName === 'string' && raw.projectName.trim() ? raw.projectName.trim() : 'Proje',
    taskTitle: typeof raw.taskTitle === 'string' && raw.taskTitle.trim() ? raw.taskTitle.trim() : 'Görev',
    agentPrompt: typeof raw.agentPrompt === 'string' ? raw.agentPrompt : '',
    provider: typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : DEFAULT_PROVIDER_ID,
    channel: raw.channel === 'mobile' ? 'mobile' : 'desktop',
    heySovraConversationId:
      typeof raw.heySovraConversationId === 'string' ? raw.heySovraConversationId : '',
    status,
    dispatchedAt,
    completedAt,
    lastAssistantText:
      typeof raw.lastAssistantText === 'string' && raw.lastAssistantText.trim()
        ? raw.lastAssistantText.trim().slice(0, 6_000)
        : null,
    announcedTurnKey:
      typeof raw.announcedTurnKey === 'string' && raw.announcedTurnKey.trim()
        ? raw.announcedTurnKey
        : null,
  };
}

export function createDbHeySovraStore(
  db: AppDb,
  logger?: Logger,
  now: () => number = Date.now
): HeySovraStore {
  const kv = new AppDbKeyValueStore<HeySovraKvSchema>(db, 'hey-sovra', logger);
  const getHistory = async (channel: HeySovraChannel): Promise<HeySovraMessage[]> => {
    const key = channel === 'mobile' ? 'historyMobile' : 'historyDesktop';
    const stored = await kv.get(key).catch(() => null);
    if (Array.isArray(stored)) {
      return stored.slice(-MAX_STORED_MESSAGES).map(stripAudioFields);
    }
    // Eski tekil `history` anahtarı yalnızca masaüstü kanalına taşınır; mobile asla sızdırılmaz.
    if (channel === 'desktop') {
      const legacy = await kv.get('history').catch(() => null);
      if (Array.isArray(legacy)) {
        const migrated = legacy.slice(-MAX_STORED_MESSAGES).map(stripAudioFields);
        await kv.set('historyDesktop', migrated).catch(() => {});
        return migrated;
      }
    }
    return [];
  };

  return {
    getHistory,
    async setHistory(channel, messages) {
      const key = channel === 'mobile' ? 'historyMobile' : 'historyDesktop';
      const sanitized = messages.slice(-MAX_STORED_MESSAGES).map(stripAudioFields);
      await kv.set(key, sanitized);
    },
    async getConversations(channel) {
      const key = channel === 'mobile' ? 'conversationsMobile' : 'conversationsDesktop';
      const stored = await kv.get(key).catch(() => null);
      if (Array.isArray(stored)) {
        return stored
          .map((item) => sanitizePersistedConversation(item, now()))
          .filter((item): item is HeySovraPersistedConversation => item !== null)
          .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
          .slice(0, MAX_STORED_CONVERSATIONS);
      }

      const legacy = await getHistory(channel);
      const currentNow = now();
      const cutoff = currentNow - HEY_SOVRA_CONVERSATION_TTL_MS;
      const validLegacy = legacy.filter((m) => m.createdAt >= cutoff);
      const migrated = conversationFromLegacyMessages(validLegacy, currentNow);
      const result = migrated ? [migrated] : [];
      if (migrated || legacy.length > 0) {
        await kv.set(key, result).catch(() => {});
      }
      return result;
    },
    async setConversations(channel, conversations) {
      const key = channel === 'mobile' ? 'conversationsMobile' : 'conversationsDesktop';
      const currentNow = now();
      const sanitized = conversations
        .map((item) => sanitizePersistedConversation(item, currentNow))
        .filter(
          (item): item is HeySovraPersistedConversation =>
            item !== null && item.messages.length > 0
        )
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
        .slice(0, MAX_STORED_CONVERSATIONS);
      await kv.set(key, sanitized);
    },
    async getTrackedTasks() {
      const stored = await kv.get('trackedTasks').catch(() => null);
      if (!Array.isArray(stored)) return [];
      const cutoff = now() - HEY_SOVRA_CONVERSATION_TTL_MS;
      return stored
        .map((item) => sanitizeTrackedTask(item, cutoff))
        .filter((item): item is HeySovraTrackedTask => item !== null)
        .sort((a, b) => b.dispatchedAt - a.dispatchedAt)
        .slice(0, MAX_TRACKED_TASKS);
    },
    async setTrackedTasks(tasks) {
      const cutoff = now() - HEY_SOVRA_CONVERSATION_TTL_MS;
      const sanitized = tasks
        .map((item) => sanitizeTrackedTask(item, cutoff))
        .filter((item): item is HeySovraTrackedTask => item !== null)
        .sort((a, b) => b.dispatchedAt - a.dispatchedAt)
        .slice(0, MAX_TRACKED_TASKS);
      await kv.set('trackedTasks', sanitized);
    },
    async getSettings() {
      const stored = await kv.get('settings').catch(() => null);
      return normalizePersistedSettings(stored);
    },
    async setSettings(settings) {
      await kv.set('settings', settings);
    },
  };
}

export type HeySovraProjectRecord = HydrogenProjectRef & {
  readonly baseRef?: string | null;
  readonly repositoryWorkspaceId?: string | null;
};

export type HeySovraStreamingSttPort = {
  startSession(options?: {
    hotwords?: readonly string[];
    signal?: AbortSignal;
  }): Promise<Result<{ sessionId: string; sampleRate: number }, VoiceError>>;
  pushChunk(input: {
    sessionId: string;
    pcm16Base64: string;
    sampleRate?: number;
    signal?: AbortSignal;
  }): Promise<Result<{ text: string; isEndpoint: boolean }, VoiceError>>;
  finishSession(
    sessionId: string,
    signal?: AbortSignal
  ): Promise<Result<Transcription, VoiceError>>;
  cancelSession(sessionId: string): Promise<void>;
};

export type HeySovraSynthesizedSpeech = {
  bytes: Uint8Array;
  mimeType: string;
  durationMs?: number;
};

export type HeySovraVoicePort = {
  streamingStt?: HeySovraStreamingSttPort;
  startDictationStream?: (
    input?: { language?: string }
  ) => Promise<Result<{ sessionId: string; sampleRate: number }, VoiceError>>;
  pushDictationChunk?: (input: {
    sessionId: string;
    pcm16Base64: string;
    sampleRate?: number;
  }) => Promise<Result<{ text: string; isEndpoint: boolean }, VoiceError>>;
  finishDictationStream?: (
    sessionId: string
  ) => Promise<Result<{ text: string; languageCode?: string }, VoiceError>>;
  cancelDictationStream?: (sessionId: string) => Promise<void>;
  synthesize: (input: { text: string }) => Promise<Result<HeySovraSynthesizedSpeech, VoiceError>>;
};

export type HeySovraTaskDispatcher = {
  createTask(params: CreateTaskParams): Promise<Result<CreateTaskSuccess, CreateTaskError>>;
};

export type HeySovraDaemonPort = {
  getStatus(): Promise<MacWakeDaemonStatus>;
  installLaunchAgent(): Promise<MacWakeDaemonStatus>;
  uninstallLaunchAgent(): Promise<MacWakeDaemonStatus>;
  setSuppressUntil?(untilMs: number): Promise<void>;
  updateBridgeMeta?(meta: {
    suppressUntilMs?: number;
    hotwords?: readonly string[];
  }): Promise<void>;
};

export type HeySovraServiceDeps = {
  readonly store: HeySovraStore;
  readonly router: Pick<HydrogenRouter, 'route' | 'dispose'> &
    Partial<Pick<HydrogenRouter, 'summarizeTaskCompletion'>>;
  readonly voice: HeySovraVoicePort;
  readonly taskService: HeySovraTaskDispatcher;
  readonly listProjects: () => Promise<readonly HeySovraProjectRecord[]>;
  readonly atlas?: HydrogenAtlasPort;
  readonly listDispatchAgents?: () => readonly HeySovraDispatchAgentOption[];
  readonly startDispatchedConversation?: (conversationId: string) => Promise<void>;
  readonly resolveDefaultProvider?: () => Promise<string>;
  readonly readConversationLatestReply?: (conversationId: string) => Promise<string | null>;
  readonly resolveConversationMeta?: (
    conversationId: string
  ) => Promise<HeySovraConversationMeta | null>;
  readonly hasDesktopWindowOpen?: () => boolean;
  readonly playHostAudioFallback?: (audioBytes: Uint8Array, mimeType: string) => Promise<void>;
  readonly replyReadRetryDelaysMs?: readonly [number, number];
  readonly daemon?: HeySovraDaemonPort;
  readonly showMainWindow?: () => void;
  readonly showOverlayWindow?: (options?: { focus?: boolean }) => void;
  readonly hideOverlayWindow?: () => void;
  readonly isOverlayWindowVisible?: () => boolean;
  readonly hotkey?: string;
  readonly listenWatchdogMs?: number;
  readonly busyWatchdogMs?: number;
  readonly now?: () => number;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
};

type ChannelRuntime = {
  conversations: HeySovraPersistedConversation[];
  activeConversationId: string;
  busy: boolean;
  turnSeq: number;
  listeningState: HeySovraListeningState;
  lastError: string | null;
  chain: Promise<unknown>;
  listenWatchdog: ReturnType<typeof setTimeout> | null;
  busyWatchdog: ReturnType<typeof setTimeout> | null;
};

function deriveConversationTitle(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return DEFAULT_CONVERSATION_TITLE;
  if (normalized.length <= MAX_CONVERSATION_TITLE_CHARS) return normalized;
  return `${normalized.slice(0, MAX_CONVERSATION_TITLE_CHARS - 1).trimEnd()}…`;
}

function deriveMessagePreview(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= MAX_PREVIEW_CHARS) return normalized;
  return `${normalized.slice(0, MAX_PREVIEW_CHARS - 1).trimEnd()}…`;
}

function createEmptyConversation(now: number): HeySovraPersistedConversation {
  return {
    id: randomUUID(),
    title: DEFAULT_CONVERSATION_TITLE,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

function conversationFromLegacyMessages(
  messages: readonly HeySovraMessage[],
  now: number
): HeySovraPersistedConversation | null {
  const clean = messages.slice(-MAX_STORED_MESSAGES).map(stripAudioFields);
  if (clean.length === 0) return null;
  const firstUser = clean.find((m) => m.role === 'user');
  const createdAt = clean[0]?.createdAt ?? now;
  const updatedAt = clean[clean.length - 1]?.createdAt ?? now;
  return {
    id: randomUUID(),
    title: deriveConversationTitle(firstUser?.text ?? clean[0]?.text ?? ''),
    createdAt,
    updatedAt,
    messages: clean,
  };
}

function sanitizePersistedConversation(
  raw: HeySovraPersistedConversation,
  fallbackNow: number
): HeySovraPersistedConversation | null {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id.trim()) {
    return null;
  }
  const messages = Array.isArray(raw.messages)
    ? raw.messages.slice(-MAX_STORED_MESSAGES).map(stripAudioFields)
    : [];
  const firstUser = messages.find((m) => m.role === 'user');
  const title =
    typeof raw.title === 'string' && raw.title.trim()
      ? deriveConversationTitle(raw.title)
      : deriveConversationTitle(firstUser?.text ?? '');
  const fallbackTs = messages[messages.length - 1]?.createdAt ?? fallbackNow;
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
      ? raw.createdAt
      : (messages[0]?.createdAt ?? fallbackTs);
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : fallbackTs;
  return {
    id: raw.id.trim(),
    title,
    createdAt,
    updatedAt,
    messages,
  };
}

function createChannelRuntime(
  initialListeningState: HeySovraListeningState,
  now: number
): ChannelRuntime {
  const initial = createEmptyConversation(now);
  return {
    conversations: [initial],
    activeConversationId: initial.id,
    busy: false,
    turnSeq: 0,
    listeningState: initialListeningState,
    lastError: null,
    chain: Promise.resolve(),
    listenWatchdog: null,
    busyWatchdog: null,
  };
}

function waitMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  if (timeoutMs <= 0) {
    return promise.catch(() => fallback);
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildAnnouncementTurnKey(
  conversationId: string,
  eventType: AgentEvent['type'],
  replyText: string
): string {
  const normalizedReply = replyText.replace(/\s+/g, ' ').trim().slice(0, 240);
  return `${conversationId}::${eventType}::${normalizedReply}`;
}

function stripAudioFields(message: HeySovraMessage): HeySovraMessage {
  const { audioBase64: _a, audioMimeType: _m, ...clean } = message;
  return clean;
}

function buildWorktreeBranchName(title: string): string {
  const slug = title
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/ç/g, 'c')
    .replace(/ğ/g, 'g')
    .replace(/ö/g, 'o')
    .replace(/ş/g, 's')
    .replace(/ü/g, 'u')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const suffix = randomUUID().slice(0, 6);
  return `hey-sovra/${slug || 'gorev'}-${suffix}`;
}

function splitPcm16Base64Chunks(pcm16Base64: string): string[] {
  const raw = Buffer.from(pcm16Base64, 'base64');
  if (raw.byteLength === 0) return [];
  if (raw.byteLength <= STREAM_CHUNK_RAW_BYTES) {
    return [raw.toString('base64')];
  }
  const chunks: string[] = [];
  // PCM16 her örnek 2 bayt olduğu için parça sınırını çift bayta hizala.
  const step = STREAM_CHUNK_RAW_BYTES - (STREAM_CHUNK_RAW_BYTES % 2);
  for (let offset = 0; offset < raw.byteLength; offset += step) {
    chunks.push(raw.subarray(offset, Math.min(raw.byteLength, offset + step)).toString('base64'));
  }
  return chunks;
}

function estimateSpeechDurationMs(replyText: string, durationMs?: number): number {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.min(25_000, Math.round(durationMs) + 1_500);
  }
  return Math.min(20_000, Math.max(3_000, replyText.length * 75 + 1_500));
}

export class HeySovraService {
  private eventSubscribersActive = false;
  readonly eventHost = createEventStreamHost(heySovraContract.events, {
    onActive: () => {
      this.eventSubscribersActive = true;
    },
    onIdle: () => {
      this.eventSubscribersActive = false;
    },
  });

  private readonly channels: Record<HeySovraChannel, ChannelRuntime>;
  private settings: HeySovraPersistedSettings = { ...DEFAULT_SETTINGS };
  private trackedTasks: HeySovraTrackedTask[] = [];
  private readonly recentAnnouncements = new Map<string, number>();
  private readonly agentEventQueues = new Map<string, Promise<void>>();
  private hydrated = false;
  private hydratePromise: Promise<void> | null = null;
  private disposed = false;
  private daemonStatus: MacWakeDaemonStatus = {
    supported: process.platform === 'darwin',
    installed: false,
    running: false,
    plistPath: '',
    bridgePort: null,
  };
  private lastSyncedHotwordsKey = '';
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private dispatchedConversationStarter: ((conversationId: string) => Promise<void>) | null = null;

  constructor(private readonly deps: HeySovraServiceDeps) {
    const initialNow = this.now();
    this.channels = {
      desktop: createChannelRuntime('off', initialNow),
      mobile: createChannelRuntime('idle', initialNow),
    };
    this.pruneTimer = setInterval(() => {
      void this.sweepExpiredConversations();
    }, PRUNE_SWEEP_INTERVAL_MS);
    this.pruneTimer.unref();
  }

  /**
   * Görev oluşturulduktan sonra sohbeti açmaya gerek kalmadan arka planda
   * ACP oturumunu başlatacak bağlayıcıyı kaydeder.
   */
  setDispatchedConversationStarter(starter: (conversationId: string) => Promise<void>): void {
    this.dispatchedConversationStarter = starter;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get hotkey(): string {
    return this.deps.hotkey ?? DEFAULT_HEY_SOVRA_HOTKEY;
  }

  private get listenWatchdogMs(): number {
    return this.deps.listenWatchdogMs ?? DEFAULT_LISTEN_WATCHDOG_MS;
  }

  private get busyWatchdogMs(): number {
    return this.deps.busyWatchdogMs ?? BUSY_WATCHDOG_MS;
  }

  private idleStateFor(channel: HeySovraChannel): HeySovraListeningState {
    if (channel === 'mobile') return 'idle';
    return this.settings.wakeWordEnabled || this.daemonStatus.running ? 'idle' : 'off';
  }

  private autoSpeakFor(channel: HeySovraChannel): boolean {
    return channel === 'mobile' ? this.settings.autoSpeakMobile : this.settings.autoSpeakDesktop;
  }

  private exclusiveForChannel<T>(channel: HeySovraChannel, work: () => Promise<T>): Promise<T> {
    const ch = this.channels[channel];
    const next = ch.chain.then(work, work);
    ch.chain = next.catch(() => {});
    return next;
  }

  private clearListenWatchdog(channel: HeySovraChannel): void {
    const ch = this.channels[channel];
    if (ch.listenWatchdog) {
      clearTimeout(ch.listenWatchdog);
      ch.listenWatchdog = null;
    }
  }

  private clearBusyWatchdog(channel: HeySovraChannel): void {
    const ch = this.channels[channel];
    if (ch.busyWatchdog) {
      clearTimeout(ch.busyWatchdog);
      ch.busyWatchdog = null;
    }
  }

  private armBusyWatchdog(channel: HeySovraChannel, onTimeout: () => void): void {
    this.clearBusyWatchdog(channel);
    if (this.disposed || this.busyWatchdogMs <= 0) return;
    const ch = this.channels[channel];
    ch.busyWatchdog = setTimeout(() => {
      ch.busyWatchdog = null;
      onTimeout();
    }, this.busyWatchdogMs);
    ch.busyWatchdog.unref();
  }

  private armListenWatchdog(channel: HeySovraChannel): void {
    this.clearListenWatchdog(channel);
    if (this.disposed || this.listenWatchdogMs <= 0) return;
    const ch = this.channels[channel];
    ch.listenWatchdog = setTimeout(() => {
      ch.listenWatchdog = null;
      if (this.disposed) return;
      if (ch.listeningState === 'listening' || ch.listeningState === 'wake-detected') {
        ch.listeningState = this.idleStateFor(channel);
        this.emitState(channel);
      }
    }, this.listenWatchdogMs);
    ch.listenWatchdog.unref();
  }

  private setListeningState(channel: HeySovraChannel, nextState: HeySovraListeningState): void {
    const ch = this.channels[channel];
    ch.listeningState = nextState;
    if (nextState === 'listening' || nextState === 'wake-detected') {
      this.armListenWatchdog(channel);
    } else {
      this.clearListenWatchdog(channel);
    }
  }

  private getActiveConversation(channel: HeySovraChannel): HeySovraPersistedConversation {
    const ch = this.channels[channel];
    const found = ch.conversations.find((c) => c.id === ch.activeConversationId);
    if (found) return found;
    const fresh = createEmptyConversation(this.now());
    ch.conversations.unshift(fresh);
    ch.activeConversationId = fresh.id;
    return fresh;
  }

  private pruneExpiredConversations(channel: HeySovraChannel): boolean {
    const ch = this.channels[channel];
    const now = this.now();
    const cutoff = now - HEY_SOVRA_CONVERSATION_TTL_MS;
    let removedOrTrimmed = false;

    const keptNonEmpty: HeySovraPersistedConversation[] = [];
    let activeEmpty: HeySovraPersistedConversation | null = null;

    for (const conv of ch.conversations) {
      if (conv.messages.length === 0) {
        if (conv.id === ch.activeConversationId && conv.updatedAt >= cutoff) {
          activeEmpty = conv;
        }
        continue;
      }

      const validMessages = conv.messages.filter((m) => m.createdAt >= cutoff);
      if (validMessages.length === 0) {
        removedOrTrimmed = true;
        continue;
      }

      const latestMsgAt = validMessages[validMessages.length - 1]!.createdAt;
      const effectiveUpdatedAt =
        validMessages.length < conv.messages.length
          ? latestMsgAt
          : Math.max(conv.updatedAt, latestMsgAt);

      if (effectiveUpdatedAt < cutoff) {
        removedOrTrimmed = true;
        continue;
      }

      if (validMessages.length < conv.messages.length) {
        removedOrTrimmed = true;
        const firstUser = validMessages.find((m) => m.role === 'user');
        keptNonEmpty.push({
          ...conv,
          title:
            conv.title && conv.title !== DEFAULT_CONVERSATION_TITLE
              ? conv.title
              : deriveConversationTitle(firstUser?.text ?? validMessages[0]?.text ?? ''),
          createdAt: validMessages[0]!.createdAt,
          updatedAt: effectiveUpdatedAt,
          messages: validMessages.slice(-MAX_STORED_MESSAGES),
        });
      } else {
        keptNonEmpty.push(conv);
      }
    }

    keptNonEmpty.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
    if (keptNonEmpty.length > MAX_STORED_CONVERSATIONS) {
      keptNonEmpty.length = MAX_STORED_CONVERSATIONS;
      removedOrTrimmed = true;
    }

    const nextList: HeySovraPersistedConversation[] = activeEmpty
      ? [activeEmpty, ...keptNonEmpty]
      : [...keptNonEmpty];

    const activeStillExists = nextList.some((c) => c.id === ch.activeConversationId);
    if (!activeStillExists) {
      const fresh = createEmptyConversation(now);
      nextList.unshift(fresh);
      ch.activeConversationId = fresh.id;
    }

    ch.conversations = nextList;
    return removedOrTrimmed;
  }

  private lastWakeFor(channel: HeySovraChannel): number | null {
    if (channel === 'mobile') return this.settings.lastWakeMobileAt;
    return this.settings.lastWakeDesktopAt ?? this.settings.lastWakeAt;
  }

  private touchChannelWake(channel: HeySovraChannel, timestamp = this.now()): void {
    const nextGlobal = Math.max(this.settings.lastWakeAt ?? 0, timestamp);
    if (channel === 'mobile') {
      this.settings = {
        ...this.settings,
        lastWakeMobileAt: timestamp,
        lastWakeAt: nextGlobal,
      };
      return;
    }
    this.settings = {
      ...this.settings,
      lastWakeDesktopAt: timestamp,
      lastWakeAt: nextGlobal,
    };
  }

  private startFreshConversationUnlocked(channel: HeySovraChannel): boolean {
    const ch = this.channels[channel];
    const pruned = this.pruneExpiredConversations(channel);
    const active = this.getActiveConversation(channel);
    const now = this.now();
    ch.lastError = null;
    if (active.messages.length === 0) {
      active.updatedAt = now;
      return pruned;
    }
    const fresh = createEmptyConversation(now);
    ch.conversations = [
      fresh,
      ...ch.conversations
        .filter((c) => c.messages.length > 0)
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
        .slice(0, MAX_STORED_CONVERSATIONS),
    ];
    ch.activeConversationId = fresh.id;
    return true;
  }

  private ensureConversationForWakeUnlocked(channel: HeySovraChannel): boolean {
    const ch = this.channels[channel];
    const pruned = this.pruneExpiredConversations(channel);
    const conv = this.getActiveConversation(channel);
    const now = this.now();
    ch.lastError = null;
    if (conv.messages.length === 0) {
      conv.updatedAt = now;
      return pruned;
    }
    const lastActivityAt = Math.max(conv.updatedAt, this.lastWakeFor(channel) ?? 0);
    if (now - lastActivityAt >= HEY_SOVRA_INACTIVITY_RESET_MS) {
      const fresh = createEmptyConversation(now);
      ch.conversations = [
        fresh,
        ...ch.conversations
          .filter((c) => c.messages.length > 0)
          .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
          .slice(0, MAX_STORED_CONVERSATIONS),
      ];
      ch.activeConversationId = fresh.id;
      return true;
    }
    return pruned;
  }

  private pruneTrackedTasks(): boolean {
    const cutoff = this.now() - HEY_SOVRA_CONVERSATION_TTL_MS;
    const beforeLen = this.trackedTasks.length;
    const kept = this.trackedTasks
      .map((item) => sanitizeTrackedTask(item, cutoff))
      .filter((item): item is HeySovraTrackedTask => item !== null)
      .sort((a, b) => b.dispatchedAt - a.dispatchedAt)
      .slice(0, MAX_TRACKED_TASKS);
    this.trackedTasks = kept;
    return kept.length !== beforeLen;
  }

  private upsertTrackedTask(task: HeySovraTrackedTask): void {
    const filtered = this.trackedTasks.filter((t) => t.conversationId !== task.conversationId);
    this.trackedTasks = [task, ...filtered]
      .sort((a, b) => b.dispatchedAt - a.dispatchedAt)
      .slice(0, MAX_TRACKED_TASKS);
    this.pruneTrackedTasks();
  }

  private async persistTrackedTasks(): Promise<void> {
    if (!this.deps.store.setTrackedTasks) return;
    this.pruneTrackedTasks();
    await this.deps.store.setTrackedTasks(this.trackedTasks);
  }

  private async collectRecentTasksForRouter(
    channel: HeySovraChannel,
    heySovraConversationId: string
  ): Promise<HydrogenTrackedTaskContext[]> {
    this.pruneTrackedTasks();
    const now = this.now();
    const candidates = this.trackedTasks
      .filter(
        (task) =>
          task.channel === channel &&
          (task.heySovraConversationId === heySovraConversationId ||
            now - Math.max(task.completedAt ?? 0, task.dispatchedAt) <=
              RECENT_TASK_CONTEXT_WINDOW_MS)
      )
      .sort((a, b) => {
        const aInConv = a.heySovraConversationId === heySovraConversationId ? 1 : 0;
        const bInConv = b.heySovraConversationId === heySovraConversationId ? 1 : 0;
        if (aInConv !== bInConv) return bInConv - aInConv;
        return Math.max(b.completedAt ?? 0, b.dispatchedAt) - Math.max(a.completedAt ?? 0, a.dispatchedAt);
      })
      .slice(0, MAX_RECENT_TASKS_FOR_ROUTER);

    if (candidates.length === 0) return [];

    let updated = false;
    const reader = this.deps.readConversationLatestReply;
    const contexts = await Promise.all(
      candidates.map(async (task): Promise<HydrogenTrackedTaskContext> => {
        let latestReply = task.lastAssistantText;
        if (reader) {
          const fresh = await withTimeout(
            reader(task.conversationId),
            LATEST_REPLY_READ_TIMEOUT_MS,
            null
          );
          if (typeof fresh === 'string' && fresh.trim()) {
            const trimmed = fresh.trim().slice(0, 6_000);
            if (trimmed !== task.lastAssistantText) {
              task.lastAssistantText = trimmed;
              updated = true;
            }
            latestReply = trimmed;
          }
        }
        return {
          projectName: task.projectName,
          taskTitle: task.taskTitle,
          status: task.status,
          latestReply,
        };
      })
    );

    if (updated) {
      await this.persistTrackedTasks().catch(() => {});
    }
    return contexts;
  }

  private async persistChannelConversations(channel: HeySovraChannel): Promise<void> {
    const ch = this.channels[channel];
    const nonEmpty = ch.conversations
      .filter((c) => c.messages.length > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      .slice(0, MAX_STORED_CONVERSATIONS)
      .map((c) => ({
        ...c,
        messages: c.messages.slice(-MAX_STORED_MESSAGES).map(stripAudioFields),
      }));

    if (this.deps.store.setConversations) {
      await this.deps.store.setConversations(channel, nonEmpty);
    } else {
      const active = this.getActiveConversation(channel);
      await this.deps.store.setHistory(
        channel,
        active.messages.slice(-MAX_STORED_MESSAGES).map(stripAudioFields)
      );
    }
  }

  private async sweepExpiredConversations(): Promise<void> {
    if (this.disposed || !this.hydrated) return;
    for (const channel of ['desktop', 'mobile'] as const) {
      await this.exclusiveForChannel(channel, async () => {
        if (this.disposed) return;
        if (this.pruneExpiredConversations(channel)) {
          await this.persistChannelConversations(channel).catch(() => {});
          this.emitState(channel);
        }
      });
    }
  }

  private async loadChannelFromStore(channel: HeySovraChannel): Promise<boolean> {
    const now = this.now();
    let loaded: HeySovraPersistedConversation[] | null = null;
    if (this.deps.store.getConversations) {
      const fromStore = await this.deps.store.getConversations(channel);
      if (Array.isArray(fromStore)) {
        loaded = fromStore
          .map((item) => sanitizePersistedConversation(item, now))
          .filter((item): item is HeySovraPersistedConversation => item !== null)
          .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
          .slice(0, MAX_STORED_CONVERSATIONS);
      }
    }
    if (loaded === null) {
      const legacyHistory = await this.deps.store.getHistory(channel);
      const migrated = conversationFromLegacyMessages(legacyHistory, now);
      loaded = migrated ? [migrated] : [];
    }

    const ch = this.channels[channel];
    if (loaded.length > 0) {
      ch.conversations = loaded;
      ch.activeConversationId = loaded[0]!.id;
    } else {
      const fresh = createEmptyConversation(now);
      ch.conversations = [fresh];
      ch.activeConversationId = fresh.id;
    }
    return this.pruneExpiredConversations(channel);
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    if (!this.hydratePromise) {
      this.hydratePromise = (async () => {
        const [desktopPruned, mobilePruned, settings, trackedTasks, daemonStatus] =
          await Promise.all([
            this.loadChannelFromStore('desktop'),
            this.loadChannelFromStore('mobile'),
            this.deps.store.getSettings(),
            this.deps.store.getTrackedTasks?.().catch(() => []) ?? Promise.resolve([]),
            this.deps.daemon?.getStatus().catch(() => null) ?? Promise.resolve(null),
          ]);
        this.settings = normalizePersistedSettings(settings);
        this.trackedTasks = Array.isArray(trackedTasks) ? trackedTasks : [];
        const tasksPruned = this.pruneTrackedTasks();
        if (daemonStatus) this.daemonStatus = daemonStatus;
        this.channels.desktop.listeningState = this.idleStateFor('desktop');
        this.channels.mobile.listeningState = this.idleStateFor('mobile');
        if (desktopPruned) {
          await this.persistChannelConversations('desktop').catch(() => {});
        }
        if (mobilePruned) {
          await this.persistChannelConversations('mobile').catch(() => {});
        }
        if (tasksPruned) {
          await this.persistTrackedTasks().catch(() => {});
        }
        this.hydrated = true;
      })();
    }
    await this.hydratePromise;
  }

  private async refreshDaemonStatus(): Promise<void> {
    if (!this.deps.daemon) return;
    try {
      this.daemonStatus = await this.deps.daemon.getStatus();
    } catch {
      // Eski durumla devam et
    }
  }

  private syncDaemonHotwords(projects: readonly HeySovraProjectRecord[]): void {
    const updateMeta = this.deps.daemon?.updateBridgeMeta;
    if (!updateMeta) return;
    const hotwords = [
      'Hey Sovra',
      'Sovra',
      'Atlas',
      ...projects.map((p) => p.name.trim()).filter((name) => name.length >= 2),
    ];
    const key = hotwords.join('\u0000');
    if (key === this.lastSyncedHotwordsKey) return;
    this.lastSyncedHotwordsKey = key;
    void updateMeta.call(this.deps.daemon, { hotwords }).catch(() => {});
  }

  private suppressDaemonFor(durationMs: number): void {
    const untilMs = this.now() + Math.max(500, durationMs);
    if (this.deps.daemon?.setSuppressUntil) {
      void this.deps.daemon.setSuppressUntil(untilMs).catch(() => {});
      return;
    }
    if (this.deps.daemon?.updateBridgeMeta) {
      void this.deps.daemon.updateBridgeMeta({ suppressUntilMs: untilMs }).catch(() => {});
    }
  }

  private buildState(channel: HeySovraChannel): HeySovraState {
    const ch = this.channels[channel];
    const active = this.getActiveConversation(channel);
    const conversations: HeySovraConversationSummary[] = ch.conversations
      .filter((c) => c.messages.length > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      .map((c) => ({
        id: c.id,
        title: c.title || DEFAULT_CONVERSATION_TITLE,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        messageCount: c.messages.length,
        lastMessagePreview: deriveMessagePreview(c.messages[c.messages.length - 1]?.text ?? ''),
      }));

    return {
      channel,
      activeConversationId: ch.activeConversationId,
      conversations,
      messages: active.messages.map((m) => ({ ...m })),
      busy: ch.busy,
      wakeWordEnabled: this.settings.wakeWordEnabled,
      backgroundDaemonInstalled: this.daemonStatus.installed,
      backgroundDaemonRunning: this.daemonStatus.running,
      listeningState: ch.listeningState,
      lastWakeAt: this.lastWakeFor(channel),
      lastError: ch.lastError,
      modelId: this.settings.modelId,
      autoSpeakReplies: this.autoSpeakFor(channel),
      announceTaskCompletions: this.settings.announceTaskCompletions,
      taskAnnouncementScope: this.settings.taskAnnouncementScope,
      atlasAccessEnabled: this.settings.atlasAccessEnabled,
      dispatchProvider: this.settings.dispatchProvider,
      dispatchModel: this.settings.dispatchModel,
      dispatchEffort: this.settings.dispatchEffort,
      dispatchPermissionMode: this.settings.dispatchPermissionMode,
      dispatchAgents: [...(this.deps.listDispatchAgents?.() ?? [])],
      hotkey: this.hotkey,
    };
  }

  private emitState(channel: HeySovraChannel): void {
    this.eventHost.emit(undefined, {
      type: 'state',
      channel,
      state: this.buildState(channel),
    });
  }

  async getState(input?: HeySovraChannelInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input?.channel ?? 'desktop';
    await this.ensureHydrated();
    if (!this.channels[channel].busy && this.pruneExpiredConversations(channel)) {
      await this.persistChannelConversations(channel);
    }
    await this.refreshDaemonStatus();
    return this.buildState(channel);
  }

  async clearHistory(input?: HeySovraChannelInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input?.channel ?? 'desktop';
    return this.exclusiveForChannel(channel, async () => {
      await this.ensureHydrated();
      const ch = this.channels[channel];
      const fresh = createEmptyConversation(this.now());
      ch.conversations = [fresh];
      ch.activeConversationId = fresh.id;
      ch.lastError = null;
      await this.persistChannelConversations(channel);
      if (this.deps.store.setConversations) {
        await this.deps.store.setHistory(channel, []).catch(() => {});
      }
      const state = this.buildState(channel);
      this.eventHost.emit(undefined, { type: 'state', channel, state });
      return state;
    });
  }

  async newConversation(input?: HeySovraChannelInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input?.channel ?? 'desktop';
    return this.exclusiveForChannel(channel, async () => {
      await this.ensureHydrated();
      const changed = this.startFreshConversationUnlocked(channel);
      if (changed) {
        await this.persistChannelConversations(channel);
      }
      const state = this.buildState(channel);
      this.eventHost.emit(undefined, { type: 'state', channel, state });
      return state;
    });
  }

  async selectConversation(input: HeySovraSelectConversationInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input.channel ?? 'desktop';
    return this.exclusiveForChannel(channel, async () => {
      await this.ensureHydrated();
      const pruned = this.pruneExpiredConversations(channel);
      const ch = this.channels[channel];
      const target = ch.conversations.find((c) => c.id === input.conversationId);
      if (target) {
        ch.activeConversationId = target.id;
        ch.lastError = null;
        ch.conversations = ch.conversations.filter(
          (c) => c.messages.length > 0 || c.id === ch.activeConversationId
        );
      }
      if (pruned) {
        await this.persistChannelConversations(channel);
      }
      const state = this.buildState(channel);
      if (target || pruned) {
        this.eventHost.emit(undefined, { type: 'state', channel, state });
      }
      return state;
    });
  }

  async cancelListen(input?: HeySovraChannelInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input?.channel ?? 'desktop';
    await this.ensureHydrated();
    const ch = this.channels[channel];
    this.clearListenWatchdog(channel);
    if (ch.listeningState === 'listening' || ch.listeningState === 'wake-detected') {
      ch.listeningState = this.idleStateFor(channel);
    }
    const state = this.buildState(channel);
    this.eventHost.emit(undefined, { type: 'state', channel, state });
    return state;
  }

  async setSettings(input: HeySovraSetSettingsInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input.channel ?? 'desktop';
    return this.exclusiveForChannel(channel, async () => {
      await this.ensureHydrated();
      const next: HeySovraPersistedSettings = { ...this.settings };
      if (typeof input.wakeWordEnabled === 'boolean') {
        next.wakeWordEnabled = input.wakeWordEnabled;
      }
      if (typeof input.autoSpeakReplies === 'boolean') {
        if (channel === 'mobile') {
          next.autoSpeakMobile = input.autoSpeakReplies;
        } else {
          next.autoSpeakDesktop = input.autoSpeakReplies;
          next.autoSpeakReplies = input.autoSpeakReplies;
        }
      }
      if (typeof input.announceTaskCompletions === 'boolean') {
        next.announceTaskCompletions = input.announceTaskCompletions;
      }
      if (input.taskAnnouncementScope === 'hey-sovra' || input.taskAnnouncementScope === 'all') {
        next.taskAnnouncementScope = input.taskAnnouncementScope;
      }
      if (typeof input.atlasAccessEnabled === 'boolean') {
        next.atlasAccessEnabled = input.atlasAccessEnabled;
        this.deps.atlas?.invalidateCache?.();
      }
      if (input.dispatchProvider !== undefined) {
        const nextProvider = normalizeOptionalStringSetting(input.dispatchProvider);
        if (nextProvider !== next.dispatchProvider && input.dispatchModel === undefined) {
          next.dispatchModel = null;
        }
        next.dispatchProvider = nextProvider;
      }
      if (input.dispatchModel !== undefined) {
        next.dispatchModel = normalizeOptionalStringSetting(input.dispatchModel);
      }
      if (input.dispatchEffort !== undefined) {
        next.dispatchEffort = normalizeOptionalStringSetting(input.dispatchEffort);
      }
      if (input.dispatchPermissionMode !== undefined) {
        next.dispatchPermissionMode =
          input.dispatchPermissionMode === null
            ? null
            : normalizeDispatchPermissionMode(input.dispatchPermissionMode);
      }
      if (typeof input.modelId === 'string' && input.modelId.trim()) {
        next.modelId = normalizeHydrogenModelId(input.modelId);
      }

      if (typeof input.installBackgroundDaemon === 'boolean' && this.deps.daemon) {
        this.daemonStatus = input.installBackgroundDaemon
          ? await this.deps.daemon.installLaunchAgent()
          : await this.deps.daemon.uninstallLaunchAgent();
        if (input.installBackgroundDaemon && this.daemonStatus.reason) {
          this.channels.desktop.lastError = this.daemonStatus.reason;
        } else {
          this.channels.desktop.lastError = null;
        }
      }

      this.settings = next;
      const ch = this.channels[channel];
      if (channel === 'desktop' && !ch.busy && ch.listeningState !== 'listening' && ch.listeningState !== 'wake-detected') {
        this.setListeningState('desktop', this.idleStateFor('desktop'));
      }
      await this.deps.store.setSettings(this.settings);
      const state = this.buildState(channel);
      this.eventHost.emit(undefined, { type: 'state', channel, state });
      return state;
    });
  }

  async triggerWake(input?: HeySovraTriggerWakeInput): Promise<HeySovraState> {
    await this.ensureHydrated();
    const channel: HeySovraChannel = 'desktop';
    const wakeSource: HeySovraWakeSource = input?.source ?? 'desktop';
    const commandText = input?.commandText?.trim() ?? '';
    const phase = input?.phase;
    const daemonCapturing = Boolean(input?.daemonCapturing);

    // İptal fazında pencereyi öne getirme ve hata gösterme; yalnızca dinlemeyi temizle.
    if (phase === 'cancelled') {
      this.clearListenWatchdog(channel);
      this.deps.hideOverlayWindow?.();
      const ch = this.channels.desktop;
      if (this.pruneExpiredConversations(channel)) {
        await this.persistChannelConversations(channel);
      }
      if (!ch.busy) {
        ch.listeningState = this.idleStateFor(channel);
      }
      const state = this.buildState(channel);
      this.eventHost.emit(undefined, { type: 'state', channel, state });
      return state;
    }

    if ((phase === 'command' || commandText) && commandText && detectHeySovraCloseCommand(commandText).matched) {
      const source: HeySovraSource = wakeSource === 'daemon' ? 'wake-mac' : 'desktop';
      const result = await this.sendMessage({
        text: commandText,
        source,
        includeAudio: this.autoSpeakFor(channel),
      });
      return result.state;
    }

    if (this.deps.showOverlayWindow) {
      this.deps.showOverlayWindow({
        focus: wakeSource === 'shortcut' || wakeSource === 'tray',
      });
    } else {
      this.deps.showMainWindow?.();
    }

    const wakeTargetMeta = {
      targetSurface: this.deps.showOverlayWindow ? ('overlay' as const) : ('dock' as const),
      ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
    };

    if (phase === 'listening') {
      await this.exclusiveForChannel(channel, async () => {
        const changed = this.ensureConversationForWakeUnlocked(channel);
        this.touchChannelWake(channel);
        this.channels.desktop.lastError = null;
        this.setListeningState(channel, 'listening');
        if (changed) {
          await this.persistChannelConversations(channel);
        }
        await this.deps.store.setSettings(this.settings);
        this.eventHost.emit(undefined, {
          type: 'wake',
          channel,
          state: this.buildState(channel),
          wakeSource,
          autoListen: !daemonCapturing,
          daemonCapturing,
          ...wakeTargetMeta,
        });
      });
      return this.buildState(channel);
    }

    if (phase === 'command' || commandText) {
      await this.exclusiveForChannel(channel, async () => {
        const ch = this.channels.desktop;
        const changed = this.ensureConversationForWakeUnlocked(channel);
        this.touchChannelWake(channel);
        ch.lastError = null;
        this.setListeningState(channel, commandText ? 'thinking' : this.idleStateFor(channel));
        if (changed) {
          await this.persistChannelConversations(channel);
        }
        await this.deps.store.setSettings(this.settings);
        this.eventHost.emit(undefined, {
          type: 'wake',
          channel,
          state: this.buildState(channel),
          wakeSource,
          autoListen: false,
          ...wakeTargetMeta,
        });
      });

      if (commandText) {
        const source: HeySovraSource = wakeSource === 'daemon' ? 'wake-mac' : 'desktop';
        const result = await this.sendMessage({
          text: commandText,
          source,
          includeAudio: this.autoSpeakFor(channel),
        });
        return result.state;
      }

      return this.buildState(channel);
    }

    await this.exclusiveForChannel(channel, async () => {
      const changed = this.ensureConversationForWakeUnlocked(channel);
      this.touchChannelWake(channel);
      this.channels.desktop.lastError = null;
      this.setListeningState(channel, 'wake-detected');
      if (changed) {
        await this.persistChannelConversations(channel);
      }
      await this.deps.store.setSettings(this.settings);
      this.eventHost.emit(undefined, {
        type: 'wake',
        channel,
        state: this.buildState(channel),
        wakeSource,
        autoListen: true,
        ...(daemonCapturing ? { daemonCapturing: true } : {}),
        ...wakeTargetMeta,
      });
    });

    return this.buildState(channel);
  }

  async sendMessage(input: HeySovraSendMessageInput): Promise<HeySovraSendMessageOutput> {
    const channel = resolveChannelForSource(input.source);
    return this.exclusiveForChannel(channel, async () => this.sendMessageUnlocked(input));
  }

  async processVoiceClip(
    input: HeySovraProcessVoiceClipInput
  ): Promise<HeySovraProcessVoiceClipOutput> {
    const channel = resolveChannelForSource(input.source);
    return this.exclusiveForChannel(channel, async () => {
      await this.ensureHydrated();
      if (this.pruneExpiredConversations(channel)) {
        await this.persistChannelConversations(channel);
      }

      const projects = await this.deps.listProjects().catch(() => []);
      this.syncDaemonHotwords(projects);
      const hotwords = [
        'Hey Sovra',
        'Sovra',
        'Atlas',
        ...projects.map((p) => p.name).filter((name) => name.trim().length >= 2),
      ];

      this.setListeningState(channel, 'listening');
      this.emitState(channel);

      const transcript = await this.transcribePcm16Clip(
        channel,
        input.pcm16Base64,
        input.sampleRate ?? 16000,
        hotwords
      );

      if (input.mode === 'wake-check') {
        const wake = detectHeySovraWake(transcript);
        if (!wake.matched) {
          this.setListeningState(channel, this.idleStateFor(channel));
          return {
            transcript,
            wakeDetected: false,
            commandText: '',
            state: this.buildState(channel),
          };
        }

        const changed = this.ensureConversationForWakeUnlocked(channel);
        this.touchChannelWake(channel);
        this.channels[channel].lastError = null;
        if (changed) {
          await this.persistChannelConversations(channel);
        }
        await this.deps.store.setSettings(this.settings);

        if (!wake.commandText) {
          this.setListeningState(channel, 'wake-detected');
          const state = this.buildState(channel);
          this.eventHost.emit(undefined, {
            type: 'wake',
            channel,
            state,
            wakeSource: input.source,
            autoListen: true,
            ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
          });
          return {
            transcript,
            wakeDetected: true,
            commandText: '',
            state,
          };
        }

        if (!detectHeySovraCloseCommand(wake.commandText).matched) {
          this.eventHost.emit(undefined, {
            type: 'wake',
            channel,
            state: this.buildState(channel),
            wakeSource: input.source,
            autoListen: false,
            ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
          });
        }

        const sent = await this.sendMessageUnlocked({
          text: wake.commandText,
          source: input.source,
          includeAudio: input.includeAudio,
        });
        return {
          transcript,
          wakeDetected: true,
          commandText: wake.commandText,
          reply: sent.message,
          ...(sent.message.audioBase64 ? { audioBase64: sent.message.audioBase64 } : {}),
          ...(sent.message.audioMimeType ? { audioMimeType: sent.message.audioMimeType } : {}),
          ...(sent.sessionEnded ? { sessionEnded: true } : {}),
          state: sent.state,
        };
      }

      // mode === 'command'
      const cleanCommand = transcript.trim();
      if (!cleanCommand) {
        this.setListeningState(channel, this.idleStateFor(channel));
        const state = this.buildState(channel);
        this.emitState(channel);
        return {
          transcript: '',
          wakeDetected: false,
          commandText: '',
          state,
        };
      }

      const wake = detectHeySovraWake(cleanCommand);
      if (wake.matched) {
        const changed = this.ensureConversationForWakeUnlocked(channel);
        this.touchChannelWake(channel);
        this.channels[channel].lastError = null;
        if (changed) {
          await this.persistChannelConversations(channel);
        }
        await this.deps.store.setSettings(this.settings);

        if (!wake.commandText) {
          const isBackgroundWake = input.source === 'wake-mac' || input.source === 'wake-mobile';
          if (isBackgroundWake) {
            if (channel === 'desktop' && this.deps.showOverlayWindow) {
              this.deps.showOverlayWindow({ focus: false });
            }
            this.setListeningState(channel, 'wake-detected');
            const state = this.buildState(channel);
            this.eventHost.emit(undefined, {
              type: 'wake',
              channel,
              state,
              wakeSource: input.source,
              autoListen: false,
              ...(input.source === 'wake-mac' ? { daemonCapturing: true } : {}),
              ...(channel === 'desktop' && this.deps.showOverlayWindow
                ? { targetSurface: 'overlay' as const }
                : {}),
              ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
            });
            return {
              transcript: cleanCommand,
              wakeDetected: true,
              commandText: '',
              state,
            };
          }

          this.setListeningState(channel, this.idleStateFor(channel));
          const state = this.buildState(channel);
          this.emitState(channel);
          return {
            transcript: cleanCommand,
            wakeDetected: true,
            commandText: '',
            state,
          };
        }

        const sent = await this.sendMessageUnlocked({
          text: wake.commandText,
          source: input.source,
          includeAudio: input.includeAudio,
        });
        return {
          transcript: cleanCommand,
          wakeDetected: true,
          commandText: wake.commandText,
          reply: sent.message,
          ...(sent.message.audioBase64 ? { audioBase64: sent.message.audioBase64 } : {}),
          ...(sent.message.audioMimeType ? { audioMimeType: sent.message.audioMimeType } : {}),
          ...(sent.sessionEnded ? { sessionEnded: true } : {}),
          state: sent.state,
        };
      }

      const sent = await this.sendMessageUnlocked({
        text: cleanCommand,
        source: input.source,
        includeAudio: input.includeAudio,
      });
      return {
        transcript: cleanCommand,
        wakeDetected: false,
        commandText: cleanCommand,
        reply: sent.message,
        ...(sent.message.audioBase64 ? { audioBase64: sent.message.audioBase64 } : {}),
        ...(sent.message.audioMimeType ? { audioMimeType: sent.message.audioMimeType } : {}),
        ...(sent.sessionEnded ? { sessionEnded: true } : {}),
        state: sent.state,
      };
    });
  }

  async handleAgentEvent(event: AgentEvent): Promise<void> {
    if (this.disposed) return;
    if (event.type !== 'stop' && event.type !== 'error') return;
    const convId = event.conversationId?.trim();
    if (!convId) return;

    const prev = this.agentEventQueues.get(convId) ?? Promise.resolve();
    const current = prev
      .catch(() => {})
      .then(() => this.handleAgentEventQueued(event))
      .catch((error) => {
        this.deps.logger?.warn('Hey Sovra görev tamamlama olayı işlenemedi', {
          conversationId: convId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    this.agentEventQueues.set(convId, current);
    void current.finally(() => {
      if (this.agentEventQueues.get(convId) === current) {
        this.agentEventQueues.delete(convId);
      }
    });
    return current;
  }

  private async resolveFinalAssistantReply(event: AgentEvent): Promise<string | null> {
    const inline = event.payload?.lastAssistantMessage?.trim();
    if (inline) return inline;

    const reader = this.deps.readConversationLatestReply;
    if (reader) {
      const [firstDelayMs, secondDelayMs] =
        this.deps.replyReadRetryDelaysMs ?? DEFAULT_REPLY_RETRY_DELAYS_MS;
      await waitMs(firstDelayMs);
      if (this.disposed) return null;
      const firstTry = await withTimeout(
        reader(event.conversationId),
        LATEST_REPLY_READ_TIMEOUT_MS,
        null
      );
      if (typeof firstTry === 'string' && firstTry.trim()) return firstTry.trim();

      await waitMs(secondDelayMs);
      if (this.disposed) return null;
      const secondTry = await withTimeout(
        reader(event.conversationId),
        LATEST_REPLY_READ_TIMEOUT_MS,
        null
      );
      if (typeof secondTry === 'string' && secondTry.trim()) return secondTry.trim();
    }

    if (event.type === 'error') {
      const errMsg = event.payload?.message?.trim();
      if (errMsg) return errMsg;
    }
    return null;
  }

  private async handleAgentEventQueued(event: AgentEvent): Promise<void> {
    if (this.disposed) return;
    await this.ensureHydrated();
    this.pruneTrackedTasks();

    let tracked = this.trackedTasks.find((t) => t.conversationId === event.conversationId);
    if (!tracked) {
      if (!this.settings.announceTaskCompletions || this.settings.taskAnnouncementScope !== 'all') {
        return;
      }
      if (!this.deps.resolveConversationMeta) return;
      const meta = await this.deps.resolveConversationMeta(event.conversationId).catch(() => null);
      if (!meta || meta.isBackgroundWorker === true) return;
      tracked = {
        conversationId: event.conversationId,
        taskId: meta.taskId,
        projectId: meta.projectId,
        projectName: meta.projectName,
        taskTitle: meta.taskTitle,
        agentPrompt: '',
        provider: meta.provider,
        channel: 'desktop',
        heySovraConversationId: this.getActiveConversation('desktop').id,
        status: 'running',
        dispatchedAt: event.timestamp || this.now(),
        completedAt: null,
        lastAssistantText: null,
        announcedTurnKey: null,
      };
      this.upsertTrackedTask(tracked);
    }

    const rawReply = await this.resolveFinalAssistantReply(event);
    if (this.disposed) return;

    const outcome: 'completed' | 'error' = event.type === 'error' ? 'error' : 'completed';
    tracked.status = outcome;
    tracked.completedAt = this.now();
    if (rawReply) {
      tracked.lastAssistantText = rawReply.slice(0, 6_000);
    }
    // Ayar kapalı olsa bile takip durumunu kaydet ki kullanıcı sorduğunda bilsin.
    await this.persistTrackedTasks().catch(() => {});

    const turnKey = buildAnnouncementTurnKey(event.conversationId, event.type, rawReply ?? '');
    const now = this.now();
    const recentAt = this.recentAnnouncements.get(turnKey);
    if (
      tracked.announcedTurnKey === turnKey ||
      (recentAt !== undefined && now - recentAt < DUPLICATE_ANNOUNCEMENT_WINDOW_MS)
    ) {
      return;
    }

    if (!this.settings.announceTaskCompletions) {
      return;
    }

    let summaryText: string;
    if (this.deps.router.summarizeTaskCompletion) {
      try {
        summaryText = await this.deps.router.summarizeTaskCompletion({
          projectName: tracked.projectName,
          taskTitle: tracked.taskTitle,
          agentPrompt: tracked.agentPrompt,
          rawReply,
          outcome,
          modelId: this.settings.modelId,
        });
      } catch {
        summaryText = buildFallbackTaskCompletionSummary({
          projectName: tracked.projectName,
          taskTitle: tracked.taskTitle,
          rawReply,
          outcome,
        });
      }
    } else {
      summaryText = buildFallbackTaskCompletionSummary({
        projectName: tracked.projectName,
        taskTitle: tracked.taskTitle,
        rawReply,
        outcome,
      });
    }
    if (this.disposed) return;

    tracked.announcedTurnKey = turnKey;
    this.recentAnnouncements.set(turnKey, this.now());
    if (this.recentAnnouncements.size > 64) {
      const expiry = this.now() - DUPLICATE_ANNOUNCEMENT_WINDOW_MS;
      for (const [k, ts] of this.recentAnnouncements.entries()) {
        if (ts < expiry) this.recentAnnouncements.delete(k);
      }
    }
    await this.persistTrackedTasks().catch(() => {});

    const targetChannel = tracked.channel;
    const dispatchedTask: HeySovraDispatchedTask = {
      projectId: tracked.projectId,
      projectName: tracked.projectName,
      taskId: tracked.taskId,
      conversationId: tracked.conversationId,
      taskTitle: tracked.taskTitle,
      agentPrompt: tracked.agentPrompt,
      provider: tracked.provider,
    };

    const announcementMessage = await this.exclusiveForChannel(targetChannel, async () => {
      this.pruneExpiredConversations(targetChannel);
      const conv = this.getActiveConversation(targetChannel);
      const ts = this.now();
      const message: HeySovraMessage = {
        id: randomUUID(),
        role: 'assistant',
        text: summaryText,
        createdAt: ts,
        source: targetChannel === 'mobile' ? 'mobile' : 'desktop',
        intent: 'status',
        dispatchedTask,
      };
      conv.messages = [...conv.messages, message].slice(-MAX_STORED_MESSAGES);
      conv.updatedAt = ts;
      if (!conv.title || conv.title === DEFAULT_CONVERSATION_TITLE) {
        conv.title = deriveConversationTitle(tracked.taskTitle || summaryText);
      }
      await this.persistChannelConversations(targetChannel);
      const state = this.buildState(targetChannel);
      this.eventHost.emit(undefined, {
        type: 'reply',
        channel: targetChannel,
        state,
        message,
        announcement: true,
        announcementText: summaryText,
        ...(this.desktopOverlayActive(targetChannel) ? { overlayActive: true } : {}),
      });
      return message;
    });

    if (this.disposed) return;

    const synthesized = await this.synthesizeReplyAudio(summaryText);
    if (!synthesized || this.disposed) return;

    if (targetChannel === 'desktop') {
      this.suppressDaemonFor(estimateSpeechDurationMs(summaryText, synthesized.durationMs));
      const desktopRendererReady =
        this.eventSubscribersActive &&
        (this.deps.hasDesktopWindowOpen ? this.deps.hasDesktopWindowOpen() : true);
      this.eventHost.emit(undefined, {
        type: 'audio',
        channel: 'desktop',
        state: this.buildState('desktop'),
        messageId: announcementMessage.id,
        audioBase64: synthesized.audioBase64,
        audioMimeType: synthesized.audioMimeType,
        announcement: true,
        announcementText: summaryText,
        ...(this.desktopOverlayActive('desktop') ? { overlayActive: true } : {}),
      });
      if (!desktopRendererReady && this.deps.playHostAudioFallback) {
        await this.deps
          .playHostAudioFallback(synthesized.bytes, synthesized.audioMimeType)
          .catch(() => {});
      }
      return;
    }

    this.eventHost.emit(undefined, {
      type: 'audio',
      channel: 'mobile',
      state: this.buildState('mobile'),
      messageId: announcementMessage.id,
      audioBase64: synthesized.audioBase64,
      audioMimeType: synthesized.audioMimeType,
      announcement: true,
      announcementText: summaryText,
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.clearListenWatchdog('desktop');
    this.clearListenWatchdog('mobile');
    this.clearBusyWatchdog('desktop');
    this.clearBusyWatchdog('mobile');
    this.deps.router.dispose();
  }

  private buildWatchdogTimeoutResult(
    channel: HeySovraChannel,
    source: HeySovraSource
  ): HeySovraSendMessageOutput {
    return {
      message: {
        id: randomUUID(),
        role: 'assistant',
        text: 'Yanıt süresi aşıldı, tekrar deneyebilirsin.',
        createdAt: this.now(),
        source,
        intent: 'chat',
      },
      state: this.buildState(channel),
    };
  }

  private async sendMessageUnlocked(
    input: HeySovraSendMessageInput
  ): Promise<HeySovraSendMessageOutput> {
    await this.ensureHydrated();

    const text = input.text.trim();
    const source: HeySovraSource = input.source ?? 'desktop';
    const channel = resolveChannelForSource(source);
    const ch = this.channels[channel];
    this.pruneExpiredConversations(channel);

    const conv = this.getActiveConversation(channel);
    const historyBefore = [...conv.messages];
    const userTimestamp = this.now();
    this.touchChannelWake(channel, userTimestamp);

    const userMessage: HeySovraMessage = {
      id: randomUUID(),
      role: 'user',
      text,
      createdAt: userTimestamp,
      source,
    };

    conv.messages = [...conv.messages, userMessage].slice(-MAX_STORED_MESSAGES);
    conv.updatedAt = userTimestamp;
    if (!conv.title || conv.title === DEFAULT_CONVERSATION_TITLE) {
      conv.title = deriveConversationTitle(text);
    }
    this.pruneExpiredConversations(channel);

    const turnToken = ++ch.turnSeq;
    let watchdogFired = false;
    let resolveWatchdog!: () => void;
    const watchdogPromise = new Promise<'watchdog-timeout'>((resolve) => {
      resolveWatchdog = () => resolve('watchdog-timeout');
    });

    ch.busy = true;
    ch.lastError = null;
    this.setListeningState(channel, 'thinking');
    this.armBusyWatchdog(channel, () => {
      if (this.disposed || ch.turnSeq !== turnToken || !ch.busy) return;
      watchdogFired = true;
      ch.busy = false;
      ch.lastError = 'Yanıt süresi aşıldı, tekrar deneyebilirsin.';
      this.setListeningState(channel, this.idleStateFor(channel));
      this.emitState(channel);
      resolveWatchdog();
    });

    await this.persistChannelConversations(channel);
    await this.deps.store.setSettings(this.settings).catch(() => {});
    this.emitState(channel);

    const raceWithWatchdog = async <T>(
      work: Promise<T>
    ): Promise<{ timedOut: true } | { timedOut: false; value: T }> => {
      work.catch(() => {});
      return Promise.race([
        work.then((value) => ({ timedOut: false as const, value })),
        watchdogPromise.then(() => ({ timedOut: true as const })),
      ]);
    };

    try {
      const closeMatch = detectHeySovraCloseCommand(text);
      let decision: Awaited<ReturnType<HeySovraServiceDeps['router']['route']>>;
      let projects: readonly HeySovraProjectRecord[] = [];

      if (closeMatch.matched) {
        decision = {
          intent: 'end_conversation',
          reply: closeMatch.reply,
        };
      } else {
        const atlasPort = this.settings.atlasAccessEnabled ? this.deps.atlas : undefined;
        const [loadedProjects, recentTasks, atlasContext] = await Promise.all([
          this.deps.listProjects().catch(() => []),
          this.collectRecentTasksForRouter(channel, conv.id).catch(() => []),
          atlasPort
            ? withTimeout(atlasPort.getContextSnapshot(), ATLAS_CONTEXT_TIMEOUT_MS, null)
            : Promise.resolve(null),
        ]);
        projects = loadedProjects;
        this.syncDaemonHotwords(projects);

        const routeRace = await raceWithWatchdog(
          this.deps.router.route({
            userText: text,
            history: historyBefore,
            projects,
            ...(recentTasks.length > 0 ? { recentTasks } : {}),
            ...(atlasContext ? { atlasContext } : {}),
            ...(atlasPort ? { atlas: atlasPort } : {}),
            modelId: this.settings.modelId,
          })
        );
        if (routeRace.timedOut || watchdogFired || this.disposed) {
          return this.buildWatchdogTimeoutResult(channel, source);
        }
        decision = routeRace.value;
      }

      let dispatchedTask: HeySovraDispatchedTask | undefined;
      let replyText = decision.reply;
      let finalIntent: HeySovraMessage['intent'] = decision.intent;

      if (decision.intent === 'dispatch_project_task' && decision.projectId) {
        const targetProject = projects.find((p) => p.id === decision.projectId);
        if (targetProject) {
          const provider =
            input.preferredProvider?.trim() ||
            this.settings.dispatchProvider?.trim() ||
            (await this.deps.resolveDefaultProvider?.().catch(() => DEFAULT_PROVIDER_ID)) ||
            DEFAULT_PROVIDER_ID;
          const availableAgents = this.deps.listDispatchAgents?.() ?? [];
          const rawModel =
            this.settings.dispatchProvider && this.settings.dispatchProvider !== provider
              ? null
              : this.settings.dispatchModel;
          const { model, effort } = resolveEffectiveDispatchModel(
            provider,
            rawModel,
            this.settings.dispatchEffort,
            availableAgents
          );
          const permissionMode = this.settings.dispatchPermissionMode ?? undefined;
          const permissionDefaults = permissionMode
            ? resolveDefaultPermissionForProvider(provider, permissionMode)
            : undefined;
          const dispatchRace = await raceWithWatchdog(
            this.dispatchTaskToProject({
              project: targetProject,
              taskTitle: decision.taskTitle ?? text.slice(0, 80),
              agentPrompt: decision.agentPrompt ?? text,
              provider,
              model,
              effort,
              modeId: permissionDefaults?.modeId,
              autoApprove: permissionDefaults?.autoApprove,
              permissionMode,
            })
          );
          if (dispatchRace.timedOut || watchdogFired || this.disposed) {
            return this.buildWatchdogTimeoutResult(channel, source);
          }
          const dispatched = dispatchRace.value;
          if (dispatched.ok) {
            dispatchedTask = dispatched.task;
            this.upsertTrackedTask({
              conversationId: dispatched.task.conversationId,
              taskId: dispatched.task.taskId,
              projectId: dispatched.task.projectId,
              projectName: dispatched.task.projectName,
              taskTitle: dispatched.task.taskTitle,
              agentPrompt: dispatched.task.agentPrompt,
              provider: dispatched.task.provider,
              channel,
              heySovraConversationId: conv.id,
              status: 'running',
              dispatchedAt: this.now(),
              completedAt: null,
              lastAssistantText: null,
              announcedTurnKey: null,
            });
            await this.persistTrackedTasks().catch(() => {});
            this.kickoffAutonomousConversation(dispatched.task.conversationId);
          } else {
            finalIntent = 'clarify';
            replyText = `${targetProject.name} projesinde görevi açarken sorun yaşadım: ${dispatched.error}`;
          }
        }
      }

      const sessionEnded = finalIntent === 'end_conversation';
      const wantAudio = input.includeAudio ?? this.autoSpeakFor(channel);
      const needsInlineAudio = source === 'wake-mobile';
      let audioBase64: string | undefined;
      let audioMimeType: string | undefined;

      if (wantAudio && replyText.trim() && needsInlineAudio) {
        this.setListeningState(channel, 'speaking');
        this.emitState(channel);
        const ttsRace = await raceWithWatchdog(this.synthesizeReplyAudio(replyText));
        if (ttsRace.timedOut || watchdogFired || this.disposed) {
          return this.buildWatchdogTimeoutResult(channel, source);
        }
        const synthesized = ttsRace.value;
        if (synthesized) {
          audioBase64 = synthesized.audioBase64;
          audioMimeType = synthesized.audioMimeType;
        }
      }

      const assistantTimestamp = this.now();
      const persistedAssistantMessage: HeySovraMessage = {
        id: randomUUID(),
        role: 'assistant',
        text: replyText,
        createdAt: assistantTimestamp,
        source,
        intent: finalIntent,
        ...(dispatchedTask ? { dispatchedTask } : {}),
      };

      conv.messages = [...conv.messages, persistedAssistantMessage].slice(-MAX_STORED_MESSAGES);
      conv.updatedAt = assistantTimestamp;
      if (sessionEnded) {
        this.startFreshConversationUnlocked(channel);
        this.clearListenWatchdog(channel);
      }
      ch.busy = false;
      this.setListeningState(channel, this.idleStateFor(channel));
      this.clearBusyWatchdog(channel);
      await this.persistChannelConversations(channel);

      const liveAssistantMessage: HeySovraMessage = {
        ...persistedAssistantMessage,
        ...(audioBase64 ? { audioBase64 } : {}),
        ...(audioMimeType ? { audioMimeType } : {}),
      };

      const state = this.buildState(channel);
      this.eventHost.emit(undefined, {
        type: dispatchedTask ? 'task-dispatched' : 'reply',
        channel,
        state,
        message: liveAssistantMessage,
        ...(sessionEnded ? { sessionEnded: true } : {}),
        ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
      });

      // Etkileşimli masaüstü/mobil çağrılarda metni anında teslim et; TTS arka planda `audio` olayıyla gelir.
      if (wantAudio && replyText.trim() && !needsInlineAudio) {
        const messageId = persistedAssistantMessage.id;
        void this.synthesizeReplyAudio(replyText).then((synthesized) => {
          if (!synthesized || this.disposed) return;
          if (channel === 'desktop') {
            this.suppressDaemonFor(estimateSpeechDurationMs(replyText, synthesized.durationMs));
          }
          this.eventHost.emit(undefined, {
            type: 'audio',
            channel,
            state: this.buildState(channel),
            messageId,
            audioBase64: synthesized.audioBase64,
            audioMimeType: synthesized.audioMimeType,
            ...(sessionEnded ? { sessionEnded: true } : {}),
            ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
          });
        });
      }

      return {
        message: liveAssistantMessage,
        state,
        ...(sessionEnded ? { sessionEnded: true } : {}),
      };
    } catch (error) {
      if (watchdogFired) {
        return this.buildWatchdogTimeoutResult(channel, source);
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      ch.busy = false;
      ch.lastError = errorMessage;
      this.setListeningState(channel, 'error');
      this.deps.logger?.warn('Hey Sovra yanıtı üretilemedi', { channel, error: errorMessage });

      const fallbackTimestamp = this.now();
      const fallbackMessage: HeySovraMessage = {
        id: randomUUID(),
        role: 'assistant',
        text: 'Şu an yanıt veremedim, birazdan tekrar dener misin?',
        createdAt: fallbackTimestamp,
        source,
        intent: 'chat',
      };
      conv.messages = [...conv.messages, fallbackMessage].slice(-MAX_STORED_MESSAGES);
      conv.updatedAt = fallbackTimestamp;
      await this.persistChannelConversations(channel);

      const state = this.buildState(channel);
      this.eventHost.emit(undefined, {
        type: 'reply',
        channel,
        state,
        message: fallbackMessage,
      });
      return { message: fallbackMessage, state };
    } finally {
      this.clearBusyWatchdog(channel);
      if (ch.turnSeq === turnToken && ch.busy) {
        ch.busy = false;
        this.setListeningState(channel, this.idleStateFor(channel));
        this.emitState(channel);
      }
    }
  }

  private kickoffAutonomousConversation(conversationId: string): void {
    const starter = this.dispatchedConversationStarter ?? this.deps.startDispatchedConversation;
    if (!starter || this.disposed) return;

    void starter(conversationId).catch(async (error) => {
      if (this.disposed) return;
      const errMsg = error instanceof Error ? error.message : String(error);
      this.deps.logger?.warn('Hey Sovra otonom sohbet başlatılamadı', {
        conversationId,
        error: errMsg,
      });
      const tracked = this.trackedTasks.find((t) => t.conversationId === conversationId);
      if (tracked && tracked.status === 'running') {
        tracked.status = 'error';
        tracked.completedAt = this.now();
        tracked.lastAssistantText = `Otonom ajan başlatılırken sorun oluştu: ${errMsg}`.slice(
          0,
          6_000
        );
        await this.persistTrackedTasks().catch(() => {});
      }
    });
  }

  private async dispatchTaskToProject(input: {
    project: HeySovraProjectRecord;
    taskTitle: string;
    agentPrompt: string;
    provider: string;
    model?: string;
    effort?: string;
    modeId?: string;
    autoApprove?: boolean;
    permissionMode?: HeySovraDispatchPermissionMode;
  }): Promise<
    { ok: true; task: HeySovraDispatchedTask } | { ok: false; error: string }
  > {
    const taskId = randomUUID();
    const conversationId = randomUUID();

    const makeParams = (workspaceConfig: CreateTaskParams['workspaceConfig']): CreateTaskParams => ({
      id: taskId,
      projectId: input.project.id,
      taskConfig: {
        version: '1',
        name: input.taskTitle,
        initialConversation: {
          id: conversationId,
          provider: input.provider,
          title: input.taskTitle,
          initialPrompt: input.agentPrompt,
          type: 'acp',
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.modeId ? { modeId: input.modeId } : {}),
          ...(input.autoApprove !== undefined ? { autoApprove: input.autoApprove } : {}),
        },
      },
      workspaceConfig,
    });

    const attempts: CreateTaskParams['workspaceConfig'][] = [];
    const baseBranch = input.project.baseRef?.trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
    if (baseBranch) {
      attempts.push({
        version: '2',
        git: {
          kind: 'create-branch',
          branchName: buildWorktreeBranchName(input.taskTitle),
          fromBranch: { type: 'local', branch: baseBranch },
        },
        workspace: { kind: 'new-worktree' },
      });
    }
    if (input.project.repositoryWorkspaceId) {
      attempts.push({
        version: '2',
        git: { kind: 'none' },
        workspace: {
          kind: 'repository-instance',
          workspaceId: input.project.repositoryWorkspaceId,
        },
      });
    }
    if (attempts.length === 0) {
      attempts.push({
        version: '2',
        git: {
          kind: 'create-branch',
          branchName: buildWorktreeBranchName(input.taskTitle),
          fromBranch: { type: 'local', branch: 'main' },
        },
        workspace: { kind: 'new-worktree' },
      });
    }

    let lastError = 'Görev oluşturulamadı.';
    for (const workspaceConfig of attempts) {
      const result = await this.deps.taskService.createTask(makeParams(workspaceConfig));
      if (result.success) {
        return {
          ok: true,
          task: {
            projectId: input.project.id,
            projectName: input.project.name,
            taskId: result.data.task.id,
            conversationId: result.data.initialConversation?.id ?? conversationId,
            taskTitle: result.data.task.name,
            agentPrompt: input.agentPrompt,
            provider: input.provider,
            ...(input.model ? { model: input.model } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          },
        };
      }
      lastError =
        'message' in result.error && typeof result.error.message === 'string'
          ? result.error.message
          : result.error.type;
    }

    return { ok: false, error: lastError };
  }

  private async transcribePcm16Clip(
    channel: HeySovraChannel,
    pcm16Base64: string,
    sampleRate: number,
    hotwords: readonly string[]
  ): Promise<string> {
    const chunks = splitPcm16Base64Chunks(pcm16Base64);
    if (chunks.length === 0) return '';

    const stt = this.deps.voice.streamingStt;
    if (stt) {
      const started = await stt.startSession({ hotwords });
      if (!started.success) {
        this.channels[channel].lastError =
          'message' in started.error ? started.error.message : 'Ses tanıma başlatılamadı.';
        return '';
      }
      const sessionId = started.data.sessionId;
      try {
        for (const chunk of chunks) {
          const pushed = await stt.pushChunk({ sessionId, pcm16Base64: chunk, sampleRate });
          if (!pushed.success) {
            await stt.cancelSession(sessionId).catch(() => {});
            return '';
          }
        }
        const finished = await stt.finishSession(sessionId);
        return finished.success ? finished.data.text.trim() : '';
      } catch {
        await stt.cancelSession(sessionId).catch(() => {});
        return '';
      }
    }

    // Yedek yol: doğrudan VoiceService dikte akışı
    if (
      this.deps.voice.startDictationStream &&
      this.deps.voice.pushDictationChunk &&
      this.deps.voice.finishDictationStream
    ) {
      const started = await this.deps.voice.startDictationStream({ language: 'tr' });
      if (!started.success) return '';
      const sessionId = started.data.sessionId;
      try {
        for (const chunk of chunks) {
          const pushed = await this.deps.voice.pushDictationChunk({
            sessionId,
            pcm16Base64: chunk,
            sampleRate,
          });
          if (!pushed.success) {
            await this.deps.voice.cancelDictationStream?.(sessionId).catch(() => {});
            return '';
          }
        }
        const finished = await this.deps.voice.finishDictationStream(sessionId);
        return finished.success ? finished.data.text.trim() : '';
      } catch {
        await this.deps.voice.cancelDictationStream?.(sessionId).catch(() => {});
        return '';
      }
    }

    return '';
  }

  private desktopOverlayActive(channel: HeySovraChannel): boolean {
    return channel === 'desktop' && Boolean(this.deps.isOverlayWindowVisible?.());
  }

  private async synthesizeReplyAudio(
    text: string
  ): Promise<{
    bytes: Uint8Array;
    audioBase64: string;
    audioMimeType: string;
    durationMs?: number;
  } | null> {
    try {
      const result = await this.deps.voice.synthesize({ text });
      if (!result.success) return null;
      if (result.data.bytes.byteLength === 0 || result.data.bytes.byteLength > MAX_REPLY_AUDIO_BYTES) {
        return null;
      }
      return {
        bytes: result.data.bytes,
        audioBase64: Buffer.from(result.data.bytes).toString('base64'),
        audioMimeType: result.data.mimeType,
        ...(typeof result.data.durationMs === 'number' ? { durationMs: result.data.durationMs } : {}),
      };
    } catch (error) {
      this.deps.logger?.warn('Hey Sovra sesli yanıt sentezlenemedi', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}
