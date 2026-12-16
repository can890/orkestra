import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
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
  type HeySovraClaimWakeInput,
  type HeySovraClaimWakeOutput,
  type HeySovraClientAction,
  type HeySovraContextCaptureOutput,
  type HeySovraConversationSummary,
  type HeySovraDispatchAgentOption,
  type HeySovraDispatchedTask,
  type HeySovraDispatchPermissionMode,
  type HeySovraEnrollSpeakerInput,
  type HeySovraEnrollSpeakerOutput,
  type HeySovraListeningState,
  type HeySovraMessage,
  type HeySovraPendingPermission,
  type HeySovraProcessVoiceClipInput,
  type HeySovraProcessVoiceClipOutput,
  type HeySovraResolveAgentPermissionInput,
  type HeySovraResolveConfirmationInput,
  type HeySovraSelectConversationInput,
  type HeySovraSendMessageInput,
  type HeySovraSendMessageOutput,
  type HeySovraSetSettingsInput,
  type HeySovraSource,
  type HeySovraSpeakerLockStrictness,
  type HeySovraState,
  type HeySovraSuppressDaemonInput,
  type HeySovraSuppressDaemonOutput,
  type HeySovraSyncSnapshot,
  type HeySovraTaskAnnouncementMode,
  type HeySovraTaskAnnouncementScope,
  type HeySovraTrackedTaskSummary,
  type HeySovraTranscribePartialInput,
  type HeySovraTranscribePartialOutput,
  type HeySovraTriggerWakeInput,
  type HeySovraSmartHomeActionInput,
  type HeySovraSmartHomeConfigureIcseeInput,
  type HeySovraSmartHomeConnectBekoHomeWhizInput,
  type HeySovraSmartHomeConnectHaierHonInput,
  type HeySovraSmartHomeConnectResult,
  type HeySovraSmartHomeConnectSmartThingsInput,
  type HeySovraSmartHomeDisconnectProviderInput,
  type HeySovraSmartHomePublicState,
  type HeySovraSmartHomeQrPollInput,
  type HeySovraSmartHomeQrPollOutput,
  type HeySovraSmartHomeQrStartOutput,
  type HeySovraSmartHomeStartGoogleOAuthInput,
  type HeySovraSmartHomeStartGoogleOAuthOutput,
  type HeySovraSmartHomeStartSmartLifeQrInput,
  type HeySovraVacuumActionInput,
  type HeySovraVacuumActionOutput,
  type HeySovraVacuumConfigSummary,
  type HeySovraVacuumQrPollInput,
  type HeySovraVacuumQrPollOutput,
  type HeySovraVacuumQrStartOutput,
  type HeySovraVacuumSaveManualInput,
  type HeySovraVerifySpeakerInput,
  type HeySovraVerifySpeakerOutput,
  type HeySovraWakeSource,
} from '@core/features/hey-sovra/api/contract';
import type { AgentEvent } from '@core/primitives/agents/api';
import type { GitBranchRef } from '@core/primitives/git/api';
import type { CreateTaskParams, CreateTaskSuccess, CreateTaskError } from '@core/primitives/tasks/api';
import type { Result } from '@orkestra/shared';
import type { AppDb } from '@core/services/app-db/node/db';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import type { Transcription, VoiceError } from '@core/features/voice/api/contract';
import {
  applyCustomWords,
  applyTechPhoneticFixes,
  buildStreamingHotwords,
  HEY_SOVRA_SPOKEN_PROJECT_ALIASES,
} from '@core/features/voice/api/custom-words';
import { splitSpeechChunks } from '@core/features/voice/api/speech-text';
import {
  COMMAND_REFINE_TIMEOUT_MS,
  type HeySovraCommandRefinerPort,
  acceptRefinedText,
  buildCommandRefinePrompt,
  pickRefinedCommand,
} from './command-refiner';
import { resolveEffectiveDispatchModel } from './dispatch-agents';
import {
  HeySovraCommandHub,
  type CommandHubActionCall,
  type CommandHubConfirmationPayload,
  type CommandHubExecutionResult,
  type CommandHubPersistedReminder,
  type CommandHubPorts,
} from './command-hub';
import { HeySovraDeviceActions } from './device-actions';
import { matchFastPath } from './fast-path-router';
import {
  buildFallbackTaskCompletionSummary,
  buildHeySovraAgentHiddenContext,
  normalizeHydrogenModelId,
  type HydrogenAtlasPort,
  type HydrogenProjectRef,
  type HydrogenRouter,
  type HydrogenTrackedTaskContext,
} from './hydrogen-router';
import type {
  MacWakeDaemonStatus,
  SpeakerEnrollResult,
  SpeakerProfileStatus,
  SpeakerVerifyResult,
  WakeBridgeMetaUpdate,
} from './mac-wake-daemon';
import {
  detectConfirmationVoiceReply,
  detectPermissionVoiceReply,
  SafetyConfirmationGate,
} from './safety-gate';
import { mergeSyncSnapshot, type TekBeyinSyncPort } from './tek-beyin-sync';
import {
  detectHeySovraCloseCommand,
  detectHeySovraInterruptCommand,
  detectHeySovraWake,
} from './wake-word';

const MAX_STORED_MESSAGES = 60;
const MAX_STORED_CONVERSATIONS = 30;
const MAX_TRACKED_TASKS = 20;
const RECENT_TASK_CONTEXT_WINDOW_MS = 2 * 60 * 60 * 1000;
const MAX_RECENT_TASKS_FOR_ROUTER = 5;
const LATEST_REPLY_READ_TIMEOUT_MS = 1_500;
const ROUTER_PREFETCH_CAP_MS = 150;
const PREFETCH_CACHE_TTL_MS = 60_000;
const FIRST_STREAMING_TTS_CHUNK_MAX_CHARS = 110;
const FIRST_STREAMING_TTS_SINGLE_LIMIT_CHARS = 120;
const NEXT_STREAMING_TTS_CHUNK_MAX_CHARS = 300;
const SPECULATIVE_SENTENCE_MIN_CHARS = 18;
const DUPLICATE_ANNOUNCEMENT_WINDOW_MS = 5_000;
const DEFAULT_REPLY_RETRY_DELAYS_MS: readonly [number, number] = [300, 600];
const MAX_CONVERSATION_TITLE_CHARS = 48;
const MAX_PREVIEW_CHARS = 120;
const DEFAULT_CONVERSATION_TITLE = 'Yeni konuşma';
const MAX_REPLY_AUDIO_BYTES = Math.floor(2.5 * 1024 * 1024);
const STREAM_CHUNK_RAW_BYTES = 160_000;
const DEFAULT_PROVIDER_ID = 'antigravity';
const DEFAULT_LISTEN_WATCHDOG_MS = 45_000;
export const BUSY_WATCHDOG_MS = 40_000;
export const BUSY_WATCHDOG_ATLAS_MS = 55_000;
/**
 * Telefon / saat sesli turları için üst süre: istemcilerin RPC zaman aşımından (30 sn) kısa
 * tutulur; takılan bir tur istemcide "zaman aşımı" hatası yerine düzgün bir cevapla biter ve
 * sıradaki komutları bekletmez.
 */
export const VOICE_TURN_WATCHDOG_MS = 26_000;
/** Son TV komutundan sonra kısa komutların ("durdur", "aşağı") TV'ye gittiği süre. */
export const TV_REMOTE_MODE_MS = 4 * 60_000;
/** Telefon ve saat aynı uyanmayı bildirdiğinde istekleri toplama penceresi. */
// Mac yerel olarak, telefon/saat ağ üzerinden bildirir: hepsinin aynı tura girmesi için pencere.
export const MOBILE_ARBITRATION_WINDOW_MS = 900;
/** Eski Mac uyandırma servisi puan göndermezse kullanılan orta düzey puan (dB). */
export const MAC_DEFAULT_WAKE_SCORE_DB = 12;
/** Kazanan cihazın "konuşulan cihaz" sayıldığı süre. */
export const MOBILE_DEVICE_LEASE_MS = 20_000;
/** Bir cevabın başka cihazdan yankı olarak dönebileceği süre. */
const ECHO_WINDOW_MS = 30_000;
/** Bir cihaz sırayı aldıktan sonra bu süre içinde başka cihaz devralamaz (aynı "Hey Sovra"ya çift cevap olmasın). */
export const WAKE_TAKEOVER_GRACE_MS = 8_000;

function echoWords(text: string): string[] {
  return text
    .toLocaleLowerCase('tr-TR')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

/** İki kelime dizisinin aynı sırada geçen en uzun ortak parçasının uzunluğu. */
function longestCommonWordRun(a: readonly string[], b: readonly string[]): number {
  let best = 0;
  const prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const above = prev[j] ?? 0;
      const value = a[i - 1] === b[j - 1] ? diagonal + 1 : 0;
      diagonal = above;
      prev[j] = value;
      if (value > best) best = value;
    }
  }
  return best;
}
type WakeDevice = 'mac' | 'phone' | 'watch';
/** Öteki cihazın devralması için gereken ek netlik (dB). */
export const MOBILE_DEVICE_TAKEOVER_DB = 6;
const DEFAULT_WAKE_LEASE_MS = 12_000;
const PRUNE_SWEEP_INTERVAL_MS = 15 * 60_000;
const PARTIAL_TRANSCRIBE_TIMEOUT_MS = 3_000;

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
  taskAnnouncementMode: HeySovraTaskAnnouncementMode;
  taskAnnouncementScope: HeySovraTaskAnnouncementScope;
  atlasAccessEnabled: boolean;
  dispatchProvider: string | null;
  dispatchModel: string | null;
  dispatchEffort: string | null;
  dispatchPermissionMode: HeySovraDispatchPermissionMode | null;
  mediaDuckOnWake?: boolean;
  autoRelistenOnClarify?: boolean;
  streamingTtsEnabled?: boolean;
  /** "Yalnızca benim sesim" (ses parmak izi kilidi). */
  speakerLockEnabled?: boolean;
  speakerLockStrictness?: HeySovraSpeakerLockStrictness;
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

const VALID_TASK_ANNOUNCEMENT_MODES = new Set<HeySovraTaskAnnouncementMode>([
  'voice-and-notification',
  'voice',
  'notification',
]);

function normalizeTaskAnnouncementMode(value: unknown): HeySovraTaskAnnouncementMode {
  if (typeof value === 'string' && VALID_TASK_ANNOUNCEMENT_MODES.has(value as HeySovraTaskAnnouncementMode)) {
    return value as HeySovraTaskAnnouncementMode;
  }
  return 'voice-and-notification';
}

/** Ses parmak izi benzerlik eşikleri (speaker_gate.py ile aynı). */
export const SPEAKER_LOCK_THRESHOLDS: Record<HeySovraSpeakerLockStrictness, number> = {
  loose: 0.3,
  normal: 0.37,
  strict: 0.44,
};

function normalizeSpeakerLockStrictness(value: unknown): HeySovraSpeakerLockStrictness {
  return value === 'loose' || value === 'strict' ? value : 'normal';
}

const DEFAULT_SETTINGS: HeySovraPersistedSettings = {
  wakeWordEnabled: false,
  autoSpeakDesktop: true,
  autoSpeakMobile: true,
  autoSpeakReplies: true,
  announceTaskCompletions: true,
  taskAnnouncementMode: 'voice-and-notification',
  taskAnnouncementScope: 'hey-sovra',
  atlasAccessEnabled: true,
  dispatchProvider: null,
  dispatchModel: null,
  dispatchEffort: null,
  dispatchPermissionMode: null,
  mediaDuckOnWake: true,
  autoRelistenOnClarify: true,
  streamingTtsEnabled: true,
  speakerLockEnabled: false,
  speakerLockStrictness: 'normal',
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
    taskAnnouncementMode: normalizeTaskAnnouncementMode(stored?.taskAnnouncementMode),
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
    mediaDuckOnWake:
      typeof stored?.mediaDuckOnWake === 'boolean'
        ? stored.mediaDuckOnWake
        : DEFAULT_SETTINGS.mediaDuckOnWake,
    autoRelistenOnClarify:
      typeof stored?.autoRelistenOnClarify === 'boolean'
        ? stored.autoRelistenOnClarify
        : DEFAULT_SETTINGS.autoRelistenOnClarify,
    streamingTtsEnabled:
      typeof stored?.streamingTtsEnabled === 'boolean'
        ? stored.streamingTtsEnabled
        : DEFAULT_SETTINGS.streamingTtsEnabled,
    speakerLockEnabled: stored?.speakerLockEnabled === true,
    speakerLockStrictness: normalizeSpeakerLockStrictness(stored?.speakerLockStrictness),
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
  getReminders?(): Promise<CommandHubPersistedReminder[]>;
  setReminders?(reminders: readonly CommandHubPersistedReminder[]): Promise<void>;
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
  reminders: CommandHubPersistedReminder[];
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
    async getReminders() {
      const stored = await kv.get('reminders').catch(() => null);
      if (!Array.isArray(stored)) return [];
      return stored.filter(
        (item): item is CommandHubPersistedReminder =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof item.id === 'string' &&
          typeof item.text === 'string' &&
          typeof item.triggerAt === 'number' &&
          Number.isFinite(item.triggerAt)
      );
    },
    async setReminders(reminders) {
      await kv.set('reminders', [...reminders]);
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
  getCustomWords?: () => Promise<readonly string[]>;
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
  updateBridgeMeta?(meta: WakeBridgeMetaUpdate): Promise<void>;
  getSpeakerProfileStatus?(): Promise<SpeakerProfileStatus>;
  enrollSpeaker?(seconds: number): Promise<SpeakerEnrollResult>;
  clearSpeakerProfile?(): Promise<void>;
  verifySpeaker?(pcm16: Buffer, threshold: number): Promise<SpeakerVerifyResult>;
};

export type HeySovraTaskCompletionNotification = {
  readonly id: string;
  readonly turnKey: string;
  readonly conversationId: string;
  readonly taskId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly taskTitle: string;
  readonly summaryText: string;
  readonly outcome: 'completed' | 'error';
  readonly channel: HeySovraChannel;
  readonly deliveryMode: HeySovraTaskAnnouncementMode;
  readonly voiceDelivered: boolean;
};

export type HeySovraServiceDeps = {
  readonly store: HeySovraStore;
  readonly router: Pick<HydrogenRouter, 'route' | 'dispose'> &
    Partial<Pick<HydrogenRouter, 'summarizeTaskCompletion' | 'resetSession' | 'warmUp'>>;
  readonly voice: HeySovraVoicePort;
  /** Mac dinleyicisinin kaydettiği komut sesini güçlü yerel Whisper ile yeniden yazıya döker. */
  readonly commandRefiner?: HeySovraCommandRefinerPort;
  readonly taskService: HeySovraTaskDispatcher;
  readonly listProjects: () => Promise<readonly HeySovraProjectRecord[]>;
  readonly ensureFreeChatProject?: () => Promise<HeySovraProjectRecord | null>;
  readonly commandHubPorts?: CommandHubPorts;
  readonly deviceActions?: HeySovraDeviceActions;
  readonly safetyGate?: SafetyConfirmationGate<CommandHubConfirmationPayload>;
  readonly onReminderNotification?: (reminder: CommandHubPersistedReminder) => void | Promise<void>;
  readonly onTaskCompletionNotification?: (
    notification: HeySovraTaskCompletionNotification
  ) => void | Promise<void>;
  readonly atlas?: HydrogenAtlasPort;
  readonly tekBeyinSync?: TekBeyinSyncPort;
  readonly hostName?: string;
  readonly listDispatchAgents?: () => readonly HeySovraDispatchAgentOption[];
  readonly startDispatchedConversation?: (
    conversationId: string,
    taskId?: string
  ) => Promise<void>;
  readonly steerConversation?: (input: {
    conversationId: string;
    promptText: string;
    hiddenContext?: string;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  readonly createLocalProject?: (input: {
    name: string;
  }) => Promise<
    { ok: true; project: HeySovraProjectRecord; created: boolean } | { ok: false; error: string }
  >;
  readonly listRecentConversations?: () => Promise<
    ReadonlyArray<
      HeySovraConversationMeta & {
        readonly conversationId: string;
        readonly updatedAt?: number;
        readonly status?: 'running' | 'completed' | 'error';
      }
    >
  >;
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
  /** Sovra ana penceresi şu an ekranda ve önde mi (öyleyse konuşma uygulama içi baloncukta açılır). */
  readonly isMainWindowOnScreen?: () => boolean;
  readonly hotkey?: string;
  readonly listenWatchdogMs?: number;
  readonly busyWatchdogMs?: number;
  /** "Hey Sovra" duyulunca dikte ve seslendirme motorlarını arka planda ısıtır (soğuk yükleme gecikmesi olmasın). */
  readonly prewarmVoice?: () => void;
  readonly now?: () => number;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
};

type ChannelRuntime = {
  conversations: HeySovraPersistedConversation[];
  activeConversationId: string;
  busy: boolean;
  turnSeq: number;
  ttsGen: number;
  userResetAt: number | null;
  listeningState: HeySovraListeningState;
  lastError: string | null;
  chain: Promise<unknown>;
  listenWatchdog: ReturnType<typeof setTimeout> | null;
  busyWatchdog: ReturnType<typeof setTimeout> | null;
  /** Süren turu anında iptal eder (yeni sesli komut, "Hey Sovra" söz kesme veya durdur). */
  preemptTurn: (() => void) | null;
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
    ttsGen: 0,
    userResetAt: null,
    listeningState: initialListeningState,
    lastError: null,
    chain: Promise.resolve(),
    listenWatchdog: null,
    busyWatchdog: null,
    preemptTurn: null,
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

/** Uzun bir "Hey Sovra + komut" kaydında yalnızca ilk sözü karşılaştır.
 * 16 kHz mono PCM16, 100 ms'lik bloklar. Kısa örneklere dokunma.
 */
function wakeSpeakerSample(pcm16Base64: string): string {
  const pcm = Buffer.from(pcm16Base64, 'base64');
  const block = 3_200;
  const limit = 12 * block;
  if (pcm.length <= limit) return pcm16Base64;
  let start = 0;
  // Telefon ve saatteki konuşma öncesi tampon en fazla 400 ms.
  while (start < 4 * block) {
    let energy = 0;
    for (let i = start; i < start + block; i += 2) {
      energy += pcm.readInt16LE(i) ** 2;
    }
    if (energy >= 1600 * 115 ** 2) break;
    start += block;
  }
  return pcm.subarray(start, start + limit).toString('base64');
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

const TURKISH_ABBREV_END_RE =
  /(?:^|\s)(?:dr|prof|doç|vb|vs|örn|sn|dk|sa|st|no|sf|yy|m|cm|mm|kg|gr|tl)\.$/iu;

/**
 * Canlı akan asistan yanıtından ilk tam cümleyi (`. ` / `! ` / `? ` / `… `, en az 18 karakter)
 * çıkarır; spekülatif paralel Pocket TTS başlatmak için kullanılır.
 */
export function extractFirstCompleteSentence(
  text: string,
  minChars = SPECULATIVE_SENTENCE_MIN_CHARS,
  maxChars = FIRST_STREAMING_TTS_CHUNK_MAX_CHARS
): string | null {
  const normalized = text.replace(/\s+/g, ' ').trimStart();
  if (normalized.length < minChars) return null;
  const searchBound = Math.min(normalized.length, maxChars + 2);
  const re = /[.!?…]\s/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(normalized)) !== null) {
    const endIdx = match.index + 1;
    if (endIdx > searchBound) return null;
    if (endIdx < minChars) continue;
    const candidate = normalized.slice(0, endIdx).trim();
    if (candidate.length < minChars) continue;
    if (TURKISH_ABBREV_END_RE.test(candidate)) continue;
    return candidate;
  }
  return null;
}

type SynthesizedAudioPayload = {
  bytes: Uint8Array;
  audioBase64: string;
  audioMimeType: string;
  durationMs?: number;
};

function estimateSpeechDurationMs(replyText: string, durationMs?: number): number {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.min(25_000, Math.round(durationMs) + 1_500);
  }
  return Math.min(20_000, Math.max(3_000, replyText.length * 75 + 1_500));
}

/**
 * Proje `baseRef` değerini uzak-takip (`refs/remotes/origin/...`, `origin/...`) anlamını
 * bozmadan `GitBranchRef` yapısına çevirir; yerel dal yerine uzak takip dalını korur.
 */
export function normalizeBaseRefToGitBranchRef(rawBaseRef?: string | null): GitBranchRef | null {
  const trimmed = rawBaseRef?.trim() ?? '';
  if (!trimmed) return null;

  if (trimmed.startsWith('refs/remotes/')) {
    const rest = trimmed.slice('refs/remotes/'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx > 0 && slashIdx < rest.length - 1) {
      const remoteName = rest.slice(0, slashIdx).trim();
      const branch = rest.slice(slashIdx + 1).trim();
      if (remoteName && branch) {
        return {
          type: 'remote',
          branch,
          remote: { name: remoteName, url: '' },
        };
      }
    }
    return null;
  }

  if (trimmed.startsWith('refs/heads/')) {
    const branch = trimmed.slice('refs/heads/'.length).trim();
    return branch ? { type: 'local', branch } : null;
  }

  const remoteShortMatch = trimmed.match(/^(origin|upstream)\/(.+)$/);
  if (remoteShortMatch?.[1] && remoteShortMatch[2]) {
    return {
      type: 'remote',
      branch: remoteShortMatch[2].trim(),
      remote: { name: remoteShortMatch[1], url: '' },
    };
  }

  return { type: 'local', branch: trimmed };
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
  private settingsChain: Promise<unknown> = Promise.resolve();
  private activeWakeLease: { owner: HeySovraChannel; expiresAt: number } | null = null;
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
  private speakerEnrolled = false;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private dispatchedConversationStarter:
    | ((conversationId: string, taskId?: string) => Promise<void>)
    | null = null;
  private conversationSteerer:
    | ((input: {
        conversationId: string;
        promptText: string;
        hiddenContext?: string;
      }) => Promise<{ ok: true } | { ok: false; error: string }>)
    | null = null;
  private localProjectCreator:
    | ((input: {
        name: string;
      }) => Promise<
        | { ok: true; project: HeySovraProjectRecord; created: boolean }
        | { ok: false; error: string }
      >)
    | null = null;
  private readonly pendingPermissions = new Map<string, HeySovraPendingPermission>();
  private readonly safetyGate: SafetyConfirmationGate<CommandHubConfirmationPayload>;
  private readonly deviceActions: HeySovraDeviceActions;
  private readonly commandHub: HeySovraCommandHub;
  private runtimeCommandPorts: CommandHubPorts;
  private cachedAtlasContext: { value: string | null; fetchedAt: number } | null = null;
  private atlasRefreshInFlight: Promise<string | null> | null = null;
  private cachedProjects: { value: readonly HeySovraProjectRecord[]; fetchedAt: number } | null =
    null;
  private projectsRefreshInFlight: Promise<readonly HeySovraProjectRecord[]> | null = null;
  private cachedCustomWords: { value: readonly string[]; fetchedAt: number } | null = null;
  private customWordsRefreshInFlight: Promise<readonly string[]> | null = null;

  constructor(private readonly deps: HeySovraServiceDeps) {
    const initialNow = this.now();
    this.channels = {
      desktop: createChannelRuntime('off', initialNow),
      mobile: createChannelRuntime('idle', initialNow),
    };
    this.safetyGate =
      deps.safetyGate ??
      new SafetyConfirmationGate<CommandHubConfirmationPayload>({
        now: () => this.now(),
      });
    this.deviceActions =
      deps.deviceActions ??
      new HeySovraDeviceActions({
        now: () => this.now(),
        logger: deps.logger,
      });
    this.runtimeCommandPorts = { ...(deps.commandHubPorts ?? {}) };
    this.commandHub = new HeySovraCommandHub({
      ports: this.buildCommandHubPortsProxy(),
      deviceActions: this.deviceActions,
      safetyGate: this.safetyGate,
      now: () => this.now(),
      logger: deps.logger,
    });
    this.pruneTimer = setInterval(() => {
      void this.sweepExpiredConversations();
    }, PRUNE_SWEEP_INTERVAL_MS);
    this.pruneTimer.unref();
  }

  /**
   * Görev oluşturulduktan sonra sohbeti açmaya gerek kalmadan arka planda
   * ACP oturumunu başlatacak bağlayıcıyı kaydeder.
   */
  setDispatchedConversationStarter(
    starter: (conversationId: string, taskId?: string) => Promise<void>
  ): void {
    this.dispatchedConversationStarter = starter;
  }

  /**
   * Mevcut bir görevin ACP sohbetine sesli/yazılı devam veya geliştirme talimatı gönderir.
   */
  setConversationSteerer(
    steerer: (input: {
      conversationId: string;
      promptText: string;
      hiddenContext?: string;
    }) => Promise<{ ok: true } | { ok: false; error: string }>
  ): void {
    this.conversationSteerer = steerer;
  }

  /**
   * Sesli komutla sıfırdan yeni yerel proje klasörü + git deposu oluşturup Sovra'ya kaydeder.
   */
  setLocalProjectCreator(
    creator: (input: {
      name: string;
    }) => Promise<
      | { ok: true; project: HeySovraProjectRecord; created: boolean }
      | { ok: false; error: string }
    >
  ): void {
    this.localProjectCreator = creator;
  }

  /**
   * Denetleyiciler (`conversationsController` vb.) açıldıktan sonra canlı sohbet,
   * yönlendirme, iptal, izin ve Ajan Takımı portlarını geç bağlar.
   */
  setCommandHubPorts(ports: Partial<CommandHubPorts>): void {
    this.runtimeCommandPorts = {
      ...this.runtimeCommandPorts,
      ...ports,
    };
  }

  private buildCommandHubPortsProxy(): CommandHubPorts {
    return {
      listActiveChats: () => this.runtimeCommandPorts.listActiveChats?.() ?? Promise.resolve([]),
      readChatMessages: (conversationId, limit) =>
        this.runtimeCommandPorts.readChatMessages?.(conversationId, limit) ?? Promise.resolve([]),
      steerChat: (conversationId, prompt, hiddenContext) =>
        this.runtimeCommandPorts.steerChat?.(
          conversationId,
          prompt,
          hiddenContext ?? this.buildAgentHiddenContext()
        ) ?? Promise.resolve({ ok: false, error: 'Sohbet yönlendirme bağlı değil.' }),
      cancelChat: (conversationId) =>
        this.runtimeCommandPorts.cancelChat?.(conversationId) ??
        Promise.resolve({ ok: false, error: 'Sohbet durdurma bağlı değil.' }),
      listPendingPermissionsForConversation: (conversationId) =>
        this.runtimeCommandPorts.listPendingPermissionsForConversation?.(conversationId) ??
        Promise.resolve([]),
      resolveAgentPermission: (input) =>
        this.runtimeCommandPorts.resolveAgentPermission?.(input) ??
        Promise.resolve({ ok: false, error: 'Ajan izin çözümleme bağlı değil.' }),
      registerAgentTeam: async (input) => {
        await this.runtimeCommandPorts.registerAgentTeam?.(input);
      },
      createLocalProject: (input) =>
        this.runtimeCommandPorts.createLocalProject?.(input) ??
        Promise.resolve({ ok: false, error: 'Yeni proje oluşturma bağlı değil.' }),
      createAutomation: (input) =>
        this.runtimeCommandPorts.createAutomation?.(input) ??
        Promise.resolve({ ok: false, error: 'Otomasyon servisi bağlı değil.' }),
      getUsageLimits: () => this.runtimeCommandPorts.getUsageLimits?.() ?? Promise.resolve({}),
      listDispatchAgents: () =>
        this.runtimeCommandPorts.listDispatchAgents?.() ?? this.deps.listDispatchAgents?.() ?? [],
      updateSettings: async (patch) => {
        await this.setSettings(patch);
      },
      getReminders: () => this.deps.store.getReminders?.() ?? Promise.resolve([]),
      setReminders: async (reminders) => {
        await this.deps.store.setReminders?.(reminders);
      },
      onReminderTriggered: (reminder) => this.handleReminderTriggered(reminder),
      getPendingPermissions: () => this.listPendingPermissions(),
      resolveLatestPermission: (input) => this.resolveLatestPendingPermissionInternal(input),
      dispatchFreeChat: (input) => this.dispatchFreeChatTaskInternal(input),
      onChatSteered: async (input) => {
        const existing = this.trackedTasks.find((t) => t.conversationId === input.conversationId);
        const resolvedMeta =
          !input.taskId && !existing?.taskId && this.deps.resolveConversationMeta
            ? await this.deps.resolveConversationMeta(input.conversationId).catch(() => null)
            : null;
        const activeConv = this.getActiveConversation(input.channel);
        this.upsertTrackedTask({
          conversationId: input.conversationId,
          taskId: input.taskId || existing?.taskId || resolvedMeta?.taskId || '',
          projectId: input.projectId || existing?.projectId || resolvedMeta?.projectId || '',
          projectName: input.projectName || existing?.projectName || resolvedMeta?.projectName || 'Proje',
          taskTitle: input.taskTitle || existing?.taskTitle || resolvedMeta?.taskTitle || 'Görev',
          agentPrompt: input.prompt,
          provider: input.provider || existing?.provider || resolvedMeta?.provider || DEFAULT_PROVIDER_ID,
          channel: input.channel,
          heySovraConversationId: activeConv.id,
          status: 'running',
          dispatchedAt: this.now(),
          completedAt: null,
          lastAssistantText: existing?.lastAssistantText ?? null,
          announcedTurnKey: null,
        });
        await this.persistTrackedTasks().catch(() => {});
      },
    };
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get hotkey(): string {
    return this.deps.hotkey ?? DEFAULT_HEY_SOVRA_HOTKEY;
  }

  private get resolvedHostName(): string {
    const configured = this.deps.hostName?.trim();
    if (configured) return configured;
    return process.platform === 'darwin' ? 'Mac' : hostname();
  }

  private get listenWatchdogMs(): number {
    return this.deps.listenWatchdogMs ?? DEFAULT_LISTEN_WATCHDOG_MS;
  }

  private get busyWatchdogMs(): number {
    if (this.deps.busyWatchdogMs !== undefined) return this.deps.busyWatchdogMs;
    return this.settings.atlasAccessEnabled && this.deps.atlas
      ? BUSY_WATCHDOG_ATLAS_MS
      : BUSY_WATCHDOG_MS;
  }

  private exclusiveSettings<T>(work: () => Promise<T>): Promise<T> {
    const next = this.settingsChain.then(work, work);
    this.settingsChain = next.catch(() => {});
    return next;
  }

  private releaseWakeLeaseIfOwner(channel: HeySovraChannel): void {
    if (this.activeWakeLease?.owner === channel) {
      this.activeWakeLease = null;
    }
  }

  private bumpTtsGeneration(channel: HeySovraChannel): number {
    const ch = this.channels[channel];
    ch.ttsGen += 1;
    return ch.ttsGen;
  }

  private clearDaemonSuppression(): void {
    if (this.deps.daemon?.setSuppressUntil) {
      void this.deps.daemon.setSuppressUntil(0).catch(() => {});
      return;
    }
    if (this.deps.daemon?.updateBridgeMeta) {
      void this.deps.daemon.updateBridgeMeta({ suppressUntilMs: 0 }).catch(() => {});
    }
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

  private armBusyWatchdog(channel: HeySovraChannel, onTimeout: () => void, overrideMs?: number): void {
    this.clearBusyWatchdog(channel);
    const ms = overrideMs ?? this.busyWatchdogMs;
    if (this.disposed || ms <= 0) return;
    const ch = this.channels[channel];
    ch.busyWatchdog = setTimeout(() => {
      ch.busyWatchdog = null;
      onTimeout();
    }, ms);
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
    if (this.deps.store.setTrackedTasks) {
      this.pruneTrackedTasks();
      await this.deps.store.setTrackedTasks(this.trackedTasks);
    }
    this.scheduleTekBeyinSyncWrite();
  }

  private buildSyncSnapshotUnlocked(): HeySovraSyncSnapshot {
    const desktopConvs = this.channels.desktop.conversations
      .filter((c) => c.messages.length > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      .slice(0, MAX_STORED_CONVERSATIONS)
      .map((c) => ({
        ...c,
        messages: c.messages.slice(-MAX_STORED_MESSAGES).map(stripAudioFields),
      }));
    const mobileConvs = this.channels.mobile.conversations
      .filter((c) => c.messages.length > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      .slice(0, MAX_STORED_CONVERSATIONS)
      .map((c) => ({
        ...c,
        messages: c.messages.slice(-MAX_STORED_MESSAGES).map(stripAudioFields),
      }));
    const latestConvTs = Math.max(
      desktopConvs[0]?.updatedAt ?? 0,
      mobileConvs[0]?.updatedAt ?? 0,
      this.settings.lastWakeDesktopAt ?? 0,
      this.settings.lastWakeMobileAt ?? 0,
      this.trackedTasks[0]?.completedAt ?? 0,
      this.trackedTasks[0]?.dispatchedAt ?? 0
    );
    return {
      version: 1,
      hostName: this.resolvedHostName,
      updatedAt: latestConvTs > 0 ? latestConvTs : this.now(),
      activeConversationIds: {
        desktop: this.channels.desktop.activeConversationId,
        mobile: this.channels.mobile.activeConversationId,
      },
      conversations: {
        desktop: desktopConvs,
        mobile: mobileConvs,
      },
      trackedTasks: this.trackedTasks.slice(0, MAX_TRACKED_TASKS).map((t) => ({ ...t })),
      lastWakeAt: {
        desktop: this.settings.lastWakeDesktopAt,
        mobile: this.settings.lastWakeMobileAt,
      },
    };
  }

  private scheduleTekBeyinSyncWrite(): void {
    const sync = this.deps.tekBeyinSync;
    if (!sync || this.disposed || !this.hydrated) return;
    const snapshot = this.buildSyncSnapshotUnlocked();
    void sync.writeSnapshot(snapshot).catch(() => {});
  }

  private applyMergedSyncSnapshotUnlocked(merged: HeySovraSyncSnapshot): void {
    for (const channel of ['desktop', 'mobile'] as const) {
      const ch = this.channels[channel];
      const nextConvs = merged.conversations[channel].map((c) => ({
        ...c,
        messages: c.messages.slice(-MAX_STORED_MESSAGES).map(stripAudioFields),
      }));
      const desiredActiveId = merged.activeConversationIds[channel];
      if (desiredActiveId && nextConvs.some((c) => c.id === desiredActiveId)) {
        ch.conversations = nextConvs;
        ch.activeConversationId = desiredActiveId;
      } else if (nextConvs.length > 0) {
        // Eğer aktif boş konuşma varsa koru, yoksa en güncel konuşmayı seç.
        const currentActive = ch.conversations.find((c) => c.id === ch.activeConversationId);
        if (currentActive && currentActive.messages.length === 0 && desiredActiveId === currentActive.id) {
          ch.conversations = [currentActive, ...nextConvs];
          ch.activeConversationId = currentActive.id;
        } else {
          ch.conversations = nextConvs;
          ch.activeConversationId = nextConvs[0]!.id;
        }
      }
      this.pruneExpiredConversations(channel);
    }

    this.trackedTasks = merged.trackedTasks.slice(0, MAX_TRACKED_TASKS).map((t) => ({
      ...t,
      announcedTurnKey: t.announcedTurnKey ?? null,
    }));
    this.pruneTrackedTasks();

    if (merged.lastWakeAt) {
      const nextDesktopWake = merged.lastWakeAt.desktop;
      const nextMobileWake = merged.lastWakeAt.mobile;
      if (
        typeof nextDesktopWake === 'number' &&
        nextDesktopWake > (this.settings.lastWakeDesktopAt ?? 0)
      ) {
        this.settings = {
          ...this.settings,
          lastWakeDesktopAt: nextDesktopWake,
          lastWakeAt: Math.max(this.settings.lastWakeAt ?? 0, nextDesktopWake),
        };
      }
      if (
        typeof nextMobileWake === 'number' &&
        nextMobileWake > (this.settings.lastWakeMobileAt ?? 0)
      ) {
        this.settings = {
          ...this.settings,
          lastWakeMobileAt: nextMobileWake,
          lastWakeAt: Math.max(this.settings.lastWakeAt ?? 0, nextMobileWake),
        };
      }
    }
  }

  private async collectRecentTasksForRouter(
    channel: HeySovraChannel,
    heySovraConversationId: string,
    targetConversationId?: string
  ): Promise<HydrogenTrackedTaskContext[]> {
    this.pruneTrackedTasks();
    const now = this.now();
    const cleanTargetId = targetConversationId?.trim() || '';

    type CandidateTask = {
      conversationId: string;
      taskId: string;
      projectId: string;
      projectName: string;
      taskTitle: string;
      status: 'running' | 'completed' | 'error';
      lastAssistantText: string | null;
      trackedRef: HeySovraTrackedTask | null;
      priority: number;
      ts: number;
    };

    const byConvId = new Map<string, CandidateTask>();

    for (const task of this.trackedTasks) {
      const isTarget = Boolean(cleanTargetId && task.conversationId === cleanTargetId);
      const inSameConv = task.heySovraConversationId === heySovraConversationId;
      const inSameChannel = task.channel === channel;
      const ts = Math.max(task.completedAt ?? 0, task.dispatchedAt);
      const isRecent = now - ts <= RECENT_TASK_CONTEXT_WINDOW_MS;
      if (!isTarget && !inSameConv && !isRecent) continue;

      const priority = isTarget ? 4 : inSameConv ? 3 : inSameChannel ? 2 : 1;
      byConvId.set(task.conversationId, {
        conversationId: task.conversationId,
        taskId: task.taskId,
        projectId: task.projectId,
        projectName: task.projectName,
        taskTitle: task.taskTitle,
        status: task.status,
        lastAssistantText: task.lastAssistantText,
        trackedRef: task,
        priority,
        ts,
      });
    }

    if (this.deps.listRecentConversations) {
      const externalList = await this.deps.listRecentConversations().catch(() => []);
      for (const ext of externalList) {
        if (ext.isBackgroundWorker === true) continue;
        const cid = ext.conversationId?.trim();
        if (!cid || byConvId.has(cid)) continue;
        const isTarget = Boolean(cleanTargetId && cid === cleanTargetId);
        const ts =
          typeof ext.updatedAt === 'number' && Number.isFinite(ext.updatedAt) ? ext.updatedAt : 0;
        if (!isTarget && ts > 0 && now - ts > RECENT_TASK_CONTEXT_WINDOW_MS) continue;
        byConvId.set(cid, {
          conversationId: cid,
          taskId: ext.taskId,
          projectId: ext.projectId,
          projectName: ext.projectName,
          taskTitle: ext.taskTitle,
          status: ext.status ?? 'completed',
          lastAssistantText: null,
          trackedRef: null,
          priority: isTarget ? 4 : 0,
          ts,
        });
      }
    }

    if (cleanTargetId && !byConvId.has(cleanTargetId) && this.deps.resolveConversationMeta) {
      const meta = await this.deps.resolveConversationMeta(cleanTargetId).catch(() => null);
      if (meta && meta.isBackgroundWorker !== true) {
        byConvId.set(cleanTargetId, {
          conversationId: cleanTargetId,
          taskId: meta.taskId,
          projectId: meta.projectId,
          projectName: meta.projectName,
          taskTitle: meta.taskTitle,
          status: 'completed',
          lastAssistantText: null,
          trackedRef: null,
          priority: 4,
          ts: now,
        });
      }
    }

    const candidates = [...byConvId.values()]
      .sort((a, b) => b.priority - a.priority || b.ts - a.ts)
      .slice(0, MAX_RECENT_TASKS_FOR_ROUTER);

    if (candidates.length === 0) return [];

    let updated = false;
    const reader = this.deps.readConversationLatestReply;
    const contexts = await Promise.all(
      candidates.map(async (item): Promise<HydrogenTrackedTaskContext> => {
        let latestReply = item.lastAssistantText;
        if (reader) {
          const fresh = await withTimeout(
            reader(item.conversationId),
            ROUTER_PREFETCH_CAP_MS,
            null
          );
          if (typeof fresh === 'string' && fresh.trim()) {
            const trimmed = fresh.trim().slice(0, 6_000);
            if (item.trackedRef && trimmed !== item.trackedRef.lastAssistantText) {
              item.trackedRef.lastAssistantText = trimmed;
              updated = true;
            }
            latestReply = trimmed;
          }
        }
        return {
          conversationId: item.conversationId,
          taskId: item.taskId,
          projectId: item.projectId,
          projectName: item.projectName,
          taskTitle: item.taskTitle,
          status: item.status,
          latestReply,
          ...(cleanTargetId && item.conversationId === cleanTargetId ? { isTarget: true } : {}),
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
    this.scheduleTekBeyinSyncWrite();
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
        const [
          desktopPruned,
          mobilePruned,
          settings,
          trackedTasks,
          daemonStatus,
          externalSnapshot,
          speakerStatus,
        ] = await Promise.all([
            this.loadChannelFromStore('desktop'),
            this.loadChannelFromStore('mobile'),
            this.deps.store.getSettings(),
            this.deps.store.getTrackedTasks?.().catch(() => []) ?? Promise.resolve([]),
            this.deps.daemon?.getStatus().catch(() => null) ?? Promise.resolve(null),
            this.deps.tekBeyinSync?.readSnapshot().catch(() => null) ?? Promise.resolve(null),
            this.deps.daemon?.getSpeakerProfileStatus?.().catch(() => null) ??
              Promise.resolve(null),
          ]);
        this.settings = normalizePersistedSettings(settings);
        this.trackedTasks = Array.isArray(trackedTasks) ? trackedTasks : [];
        const tasksPruned = this.pruneTrackedTasks();
        if (daemonStatus) this.daemonStatus = daemonStatus;
        this.speakerEnrolled = speakerStatus?.enrolled === true;
        this.channels.desktop.listeningState = this.idleStateFor('desktop');
        this.channels.mobile.listeningState = this.idleStateFor('mobile');

        if (externalSnapshot) {
          const merged = mergeSyncSnapshot(this.buildSyncSnapshotUnlocked(), externalSnapshot, {
            now: this.now(),
          });
          this.applyMergedSyncSnapshotUnlocked(merged);
        }

        if (desktopPruned || externalSnapshot) {
          await this.persistChannelConversations('desktop').catch(() => {});
        }
        if (mobilePruned || externalSnapshot) {
          await this.persistChannelConversations('mobile').catch(() => {});
        }
        if (tasksPruned || externalSnapshot) {
          await this.persistTrackedTasks().catch(() => {});
        }
        void this.deps.daemon
          ?.updateBridgeMeta?.({
            mediaDuckOnWake: this.settings.mediaDuckOnWake ?? true,
            ...this.speakerLockBridgeMeta(),
          })
          .catch(() => {});
        await this.commandHub.hydrateReminders();
        this.hydrated = true;
      })();
    }
    await this.hydratePromise;
  }

  private getAtlasContextFast(atlasPort: HydrogenAtlasPort): Promise<string | null> {
    const now = this.now();
    const triggerRefresh = (): Promise<string | null> => {
      if (!this.atlasRefreshInFlight) {
        const work = atlasPort
          .getContextSnapshot()
          .then((snapshot) => {
            if (!this.disposed && this.settings.atlasAccessEnabled) {
              this.cachedAtlasContext = { value: snapshot, fetchedAt: this.now() };
            }
            return snapshot;
          })
          .catch(() => this.cachedAtlasContext?.value ?? null)
          .finally(() => {
            if (this.atlasRefreshInFlight === work) {
              this.atlasRefreshInFlight = null;
            }
          });
        this.atlasRefreshInFlight = work;
      }
      return this.atlasRefreshInFlight;
    };

    if (this.cachedAtlasContext !== null) {
      if (now - this.cachedAtlasContext.fetchedAt >= PREFETCH_CACHE_TTL_MS) {
        void triggerRefresh();
      }
      return Promise.resolve(this.cachedAtlasContext.value);
    }

    return withTimeout(triggerRefresh(), ROUTER_PREFETCH_CAP_MS, null);
  }

  private getProjectsFast(): Promise<readonly HeySovraProjectRecord[]> {
    const now = this.now();
    const triggerRefresh = (): Promise<readonly HeySovraProjectRecord[]> => {
      if (!this.projectsRefreshInFlight) {
        const work = this.deps
          .listProjects()
          .then((list) => {
            if (!this.disposed) {
              this.cachedProjects = { value: list, fetchedAt: this.now() };
            }
            return list;
          })
          .catch(() => this.cachedProjects?.value ?? [])
          .finally(() => {
            if (this.projectsRefreshInFlight === work) {
              this.projectsRefreshInFlight = null;
            }
          });
        this.projectsRefreshInFlight = work;
      }
      return this.projectsRefreshInFlight;
    };

    if (this.cachedProjects !== null) {
      if (now - this.cachedProjects.fetchedAt >= PREFETCH_CACHE_TTL_MS) {
        void triggerRefresh();
      }
      return Promise.resolve(this.cachedProjects.value);
    }

    return withTimeout(triggerRefresh(), ROUTER_PREFETCH_CAP_MS, []);
  }

  private getCustomWordsFast(): Promise<readonly string[]> {
    if (!this.deps.voice.getCustomWords) return Promise.resolve([]);
    const now = this.now();
    const triggerRefresh = (): Promise<readonly string[]> => {
      if (!this.customWordsRefreshInFlight) {
        const work = this.deps.voice
          .getCustomWords!()
          .then((words) => {
            if (!this.disposed) {
              this.cachedCustomWords = { value: words, fetchedAt: this.now() };
            }
            return words;
          })
          .catch(() => this.cachedCustomWords?.value ?? [])
          .finally(() => {
            if (this.customWordsRefreshInFlight === work) {
              this.customWordsRefreshInFlight = null;
            }
          });
        this.customWordsRefreshInFlight = work;
      }
      return this.customWordsRefreshInFlight;
    };

    if (this.cachedCustomWords !== null) {
      if (now - this.cachedCustomWords.fetchedAt >= PREFETCH_CACHE_TTL_MS) {
        void triggerRefresh();
      }
      return Promise.resolve(this.cachedCustomWords.value);
    }

    return withTimeout(triggerRefresh(), ROUTER_PREFETCH_CAP_MS, []);
  }

  private async refreshDaemonStatus(): Promise<void> {
    if (!this.deps.daemon) return;
    try {
      this.daemonStatus = await this.deps.daemon.getStatus();
    } catch {
      // Eski durumla devam et
    }
  }

  private syncDaemonHotwords(
    projects: readonly HeySovraProjectRecord[],
    customWords: readonly string[] = []
  ): void {
    const updateMeta = this.deps.daemon?.updateBridgeMeta;
    if (!updateMeta) return;
    const hotwords = buildStreamingHotwords([
      ...customWords,
      ...HEY_SOVRA_SPOKEN_PROJECT_ALIASES,
      ...projects.map((p) => p.name.trim()).filter((name) => name.length >= 2),
    ]);
    const key = hotwords.join('\u0000');
    if (key === this.lastSyncedHotwordsKey) return;
    this.lastSyncedHotwordsKey = key;
    void updateMeta.call(this.deps.daemon, { hotwords }).catch(() => {});
  }

  private suppressDaemonFor(durationMs: number): number {
    const untilMs = this.now() + Math.max(500, durationMs);
    if (this.deps.daemon?.setSuppressUntil) {
      void this.deps.daemon.setSuppressUntil(untilMs).catch(() => {});
      return untilMs;
    }
    if (this.deps.daemon?.updateBridgeMeta) {
      void this.deps.daemon.updateBridgeMeta({ suppressUntilMs: untilMs }).catch(() => {});
    }
    return untilMs;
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

    const trackedTaskSummaries: HeySovraTrackedTaskSummary[] = this.trackedTasks
      .slice(0, 10)
      .map((t) => ({
        conversationId: t.conversationId,
        taskId: t.taskId,
        projectId: t.projectId,
        projectName: t.projectName,
        taskTitle: t.taskTitle,
        status: t.status,
        dispatchedAt: t.dispatchedAt,
        completedAt: t.completedAt,
        summaryPreview: deriveMessagePreview(t.lastAssistantText ?? ''),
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
      taskAnnouncementMode: this.settings.taskAnnouncementMode,
      taskAnnouncementScope: this.settings.taskAnnouncementScope,
      atlasAccessEnabled: this.settings.atlasAccessEnabled,
      dispatchProvider: this.settings.dispatchProvider,
      dispatchModel: this.settings.dispatchModel,
      dispatchEffort: this.settings.dispatchEffort,
      dispatchPermissionMode: this.settings.dispatchPermissionMode,
      dispatchAgents: [...(this.deps.listDispatchAgents?.() ?? [])],
      trackedTasks: trackedTaskSummaries,
      hotkey: this.hotkey,
      hostName: this.resolvedHostName,
      mediaDuckOnWake: this.settings.mediaDuckOnWake ?? true,
      autoRelistenOnClarify: this.settings.autoRelistenOnClarify ?? true,
      streamingTtsEnabled: this.settings.streamingTtsEnabled ?? true,
      speakerLockEnabled: this.settings.speakerLockEnabled === true,
      speakerLockStrictness: this.settings.speakerLockStrictness ?? 'normal',
      speakerEnrolled: this.speakerEnrolled,
      pendingConfirmation: this.safetyGate.toContractState(channel),
      pendingPermissions: this.listPendingPermissions(),
    };
  }

  private listPendingPermissions(): HeySovraPendingPermission[] {
    return [...this.pendingPermissions.values()].sort((a, b) => b.createdAt - a.createdAt);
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
      this.bumpTtsGeneration(channel);
      const ch = this.channels[channel];
      const now = this.now();
      const fresh = createEmptyConversation(now);
      ch.conversations = [fresh];
      ch.activeConversationId = fresh.id;
      ch.userResetAt = now;
      ch.lastError = null;
      this.deps.router.resetSession?.(channel);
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
      this.bumpTtsGeneration(channel);
      const changed = this.startFreshConversationUnlocked(channel);
      this.channels[channel].userResetAt = this.now();
      this.deps.router.resetSession?.(channel);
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
    this.preemptActiveTurn(channel);
    this.bumpTtsGeneration(channel);
    this.clearListenWatchdog(channel);
    this.releaseWakeLeaseIfOwner(channel);
    if (
      ch.listeningState === 'listening' ||
      ch.listeningState === 'wake-detected' ||
      ch.listeningState === 'speaking'
    ) {
      ch.listeningState = this.idleStateFor(channel);
    }
    const state = this.buildState(channel);
    this.eventHost.emit(undefined, { type: 'state', channel, state });
    return state;
  }

  async clearError(input?: HeySovraChannelInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input?.channel ?? 'desktop';
    await this.ensureHydrated();
    const ch = this.channels[channel];
    ch.lastError = null;
    if (ch.listeningState === 'error' && !ch.busy) {
      ch.listeningState = this.idleStateFor(channel);
    }
    const state = this.buildState(channel);
    this.eventHost.emit(undefined, { type: 'state', channel, state });
    return state;
  }

  async claimWake(input: HeySovraClaimWakeInput): Promise<HeySovraClaimWakeOutput> {
    await this.ensureHydrated();
    // Telefon/saat uyanma sesini de gönderdiyse önce kimin söylediğine bak: TV ya da başka biri
    // hakemliğe hiç girmez (gerçek sahibin cihazını da engellemesin).
    if (await this.isForeignSpeaker(input.pcm16Base64, input.sampleRate, `uyanma (${input.device ?? input.channel})`)) {
      return {
        granted: false,
        activeOwner: null,
        retryAfterMs: 0,
        speakerLockEnabled: true,
        speakerRejected: true,
      };
    }
    const output = await this.claimWakeUnchecked(input);
    return this.speakerLockActive() ? { ...output, speakerLockEnabled: true } : output;
  }

  private async claimWakeUnchecked(input: HeySovraClaimWakeInput): Promise<HeySovraClaimWakeOutput> {
    // "Hey Sovra" duyulduğu an (kullanıcı komutu söylerken) yönlendiriciyi ısıt.
    this.warmRouter(input.channel);
    const leaseMs = Math.min(60_000, Math.max(1_000, input.leaseMs ?? DEFAULT_WAKE_LEASE_MS));
    if (input.device) {
      // Cihaz bilgisi göndermeyen (eski) bir istemci başka kanalda kiralama tuttuysa ona saygı duy.
      const legacyLease = this.activeWakeLease;
      const deviceLeaseActive = Boolean(this.wakeDeviceLease && this.wakeDeviceLease.until > Date.now());
      if (
        legacyLease &&
        legacyLease.expiresAt > this.now() &&
        legacyLease.owner !== input.channel &&
        !deviceLeaseActive &&
        !this.wakeArbitration
      ) {
        return {
          granted: false,
          activeOwner: legacyLease.owner,
          retryAfterMs: Math.max(0, Math.ceil(legacyLease.expiresAt - this.now())),
        };
      }
      // Mac, telefon ve saat aynı "Hey Sovra"yı duyduysa yalnız en net duyan cevap verir.
      const deviceGranted = await this.arbitrateWakeDevice(input.device, input.score ?? 0);
      if (!deviceGranted) {
        const owner = this.wakeDeviceLease?.device;
        return {
          granted: false,
          activeOwner: owner ? (owner === 'mac' ? 'desktop' : 'mobile') : input.channel,
          retryAfterMs: 3_000,
        };
      }
      // Hakemliği kazanan, kanaldan bağımsız olarak uyanma kiralamasını alır.
      this.activeWakeLease = { owner: input.channel, expiresAt: this.now() + leaseMs };
      if (input.channel === 'mobile') {
        this.suppressDaemonFor(leaseMs);
      }
      return { granted: true, activeOwner: input.channel, retryAfterMs: 0 };
    }
    const now = this.now();

    if (this.activeWakeLease && this.activeWakeLease.expiresAt <= now) {
      this.activeWakeLease = null;
    }

    if (!this.activeWakeLease || this.activeWakeLease.owner === input.channel) {
      this.activeWakeLease = {
        owner: input.channel,
        expiresAt: now + leaseMs,
      };
      if (input.channel === 'mobile') {
        this.suppressDaemonFor(leaseMs);
      }
      return {
        granted: true,
        activeOwner: input.channel,
        retryAfterMs: 0,
      };
    }

    return {
      granted: false,
      activeOwner: this.activeWakeLease.owner,
      retryAfterMs: Math.max(0, Math.ceil(this.activeWakeLease.expiresAt - now)),
    };
  }

  // --- Mac / telefon / saat arasında cihaz hakemliği ---

  private wakeArbitration: {
    readonly candidates: Array<{ device: WakeDevice; score: number; resolve: (granted: boolean) => void }>;
  } | null = null;
  private wakeDeviceLease: { device: WakeDevice; score: number; until: number; grantedAt: number } | null = null;

  /** Sırası olmayan cihazdan (telefon/saat) gelen sesli komut mu? */
  private isForeignDeviceDuringLease(device: 'phone' | 'watch' | undefined): boolean {
    if (!device) return false;
    const lease = this.wakeDeviceLease;
    return Boolean(lease && lease.until > Date.now() && lease.device !== device);
  }

  /**
   * Aynı "Hey Sovra"yı birden fazla cihaz (Mac, telefon, saat) duyduğunda yalnız birinin cevap
   * vermesini sağlar: ilk istekten sonra kısa bir pencere boyunca gelen istekler toplanır, sesi en
   * net duyan (gürültüye oranı en yüksek) cihaz kazanır. Kazanan kısa süre "konuşulan cihaz" sayılır;
   * öteki cihazlar bu sürede ancak belirgin biçimde daha net duyarsa devralır.
   */
  private arbitrateWakeDevice(device: WakeDevice, score: number): Promise<boolean> {
    const now = Date.now();
    const lease = this.wakeDeviceLease;
    if (!this.wakeArbitration && lease && lease.until > now) {
      if (lease.device === device) {
        lease.until = now + MOBILE_DEVICE_LEASE_MS;
        lease.grantedAt = now;
        return Promise.resolve(true);
      }
      // Sırayı alan cihaz henüz cevap veriyor: geç duyan cihaz ne kadar net duysa da devralamaz,
      // yoksa ikisi birden konuşuyordu.
      if (now - lease.grantedAt < WAKE_TAKEOVER_GRACE_MS) return Promise.resolve(false);
      if (score < lease.score + MOBILE_DEVICE_TAKEOVER_DB) return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      if (!this.wakeArbitration) {
        this.wakeArbitration = { candidates: [] };
        const timer = setTimeout(() => {
          const round = this.wakeArbitration;
          this.wakeArbitration = null;
          if (!round || round.candidates.length === 0) return;
          let winner = round.candidates[0]!;
          for (const c of round.candidates) if (c.score > winner.score) winner = c;
          this.wakeDeviceLease = {
            device: winner.device,
            score: winner.score,
            until: Date.now() + MOBILE_DEVICE_LEASE_MS,
            grantedAt: Date.now(),
          };
          if (round.candidates.length > 1) {
            this.deps.logger?.info('Hey Sovra cihaz hakemliği', {
              winner: winner.device,
              scores: round.candidates.map((c) => `${c.device}:${c.score.toFixed(1)}`).join(','),
            });
          }
          for (const c of round.candidates) c.resolve(c === winner);
        }, MOBILE_ARBITRATION_WINDOW_MS);
        timer.unref?.();
      }
      // Aynı cihaz turda iki kez bildirirse (ör. Mac dinleme + komut) en yüksek puanı tek aday sayılır.
      const existing = this.wakeArbitration.candidates.find((c) => c.device === device);
      if (existing) {
        existing.score = Math.max(existing.score, score);
        const previous = existing.resolve;
        existing.resolve = (granted) => {
          previous(granted);
          resolve(granted);
        };
        return;
      }
      this.wakeArbitration.candidates.push({ device, score, resolve });
    });
  }

  handleDaemonPartial(text: string): void {
    if (this.disposed || this.channels.desktop.listeningState !== 'listening') return;
    // Ara yazı yalnızca ekranda gösterilir, konuşma geçmişine eklenmez.
    this.eventHost.emit(undefined, {
      type: 'state', channel: 'desktop', daemonCapturing: true, text,
    });
  }

  /**
   * Mac uyandırma servisinden gelen bildirim: önce hakemlik beklenir (kaybederse Mac sessiz kalır,
   * "duydum" sesi ve dinleme ekranı açılmaz), kazanırsa uyanma arka planda işlenir.
   */
  async handleDaemonWake(
    input: NonNullable<HeySovraTriggerWakeInput>,
    audio?: { readonly path: string; readonly hasWake: boolean }
  ): Promise<{ granted: boolean }> {
    await this.ensureHydrated();
    const commandText = input.commandText?.trim() ?? '';
    const isInterrupt = Boolean(commandText) && detectHeySovraInterruptCommand(commandText).matched;
    if (input.phase === 'listening') {
      // Komut gelmeden güçlü modeli belleğe al; komut anında beklenmesin.
      this.deps.commandRefiner?.warmUp();
    }
    if (input.phase !== 'cancelled' && !isInterrupt) {
      const claim = await this.claimWake({
        channel: 'desktop',
        source: 'daemon',
        device: 'mac',
        score: input.score ?? MAC_DEFAULT_WAKE_SCORE_DB,
      });
      if (!claim.granted) {
        this.deps.logger?.info('Hey Sovra: Mac uyanmayı başka cihaza bıraktı', {
          owner: claim.activeOwner,
        });
        if (audio) this.deps.commandRefiner?.discard(audio.path);
        return { granted: false };
      }
    }
    const refiner = this.deps.commandRefiner;
    if (audio && refiner && input.phase === 'command' && commandText && !isInterrupt) {
      void this.refineDaemonCommand(refiner, input, commandText, audio)
        .then((refinedInput) => this.triggerWake(refinedInput, { claimed: true }))
        .catch(() => {});
      return { granted: true };
    }
    if (audio) this.deps.commandRefiner?.discard(audio.path);
    void this.triggerWake(input, { claimed: true }).catch(() => {});
    return { granted: true };
  }

  /**
   * Telefon/saatten gelen sesin hızlı model metnini güçlü yerel Whisper sonucuyla değiştirir.
   * Boş ses, "dur/sus" gibi kesme komutları ve komutsuz yalın "Hey Sovra" hızlı yoldan geçer.
   */
  private async refineClipTranscript(params: {
    readonly fastText: string;
    readonly mode: HeySovraProcessVoiceClipInput['mode'];
    readonly pcm16Base64: string;
    readonly sampleRate: number;
    readonly customWords: readonly string[];
    readonly signal: AbortSignal;
  }): Promise<string> {
    const refiner = this.deps.commandRefiner;
    const fastText = params.fastText.trim();
    if (!refiner || !fastText || params.signal.aborted) return params.fastText;
    if (detectHeySovraInterruptCommand(fastText).matched) return params.fastText;
    if (params.mode === 'wake-check') {
      const fastWake = detectHeySovraWake(fastText);
      if (!fastWake.matched || !fastWake.commandText.trim()) return params.fastText;
    }
    const abort = new AbortController();
    const onParentAbort = () => abort.abort();
    params.signal.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => abort.abort(), COMMAND_REFINE_TIMEOUT_MS);
    try {
      const pcm = Buffer.from(params.pcm16Base64, 'base64');
      const raw = await refiner.refinePcm16({
        pcm16: new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength),
        sampleRate: params.sampleRate,
        signal: abort.signal,
      });
      const accepted = acceptRefinedText(raw, buildCommandRefinePrompt(params.customWords));
      if (!accepted) return params.fastText;
      const refined = applyCustomWords(applyTechPhoneticFixes(accepted), params.customWords).trim();
      if (params.mode === 'wake-check') {
        const wake = detectHeySovraWake(refined);
        // Whisper uyandırma sözünü ayıramazsa komutu güvenle bölemeyiz; hızlı metin kalır.
        if (!wake.matched || !wake.commandText.trim()) return params.fastText;
      }
      if (refined !== fastText) {
        this.deps.logger?.info('Hey Sovra: cihaz komutu güçlü modelle düzeltildi', {
          fast: fastText,
          refined,
        });
      }
      return refined;
    } catch {
      return params.fastText;
    } finally {
      clearTimeout(timer);
      params.signal.removeEventListener('abort', onParentAbort);
    }
  }

  /** Hızlı modelin yazdığı komutu, kayıt varsa Whisper sonucuyla değiştirir; şüphede hızlı metin kalır. */
  private async refineDaemonCommand(
    refiner: HeySovraCommandRefinerPort,
    input: NonNullable<HeySovraTriggerWakeInput>,
    fastText: string,
    audio: { readonly path: string; readonly hasWake: boolean }
  ): Promise<NonNullable<HeySovraTriggerWakeInput>> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), COMMAND_REFINE_TIMEOUT_MS);
    try {
      const [refinedText, customWords] = await Promise.all([
        refiner.refine({ audioPath: audio.path, signal: abort.signal }),
        this.getCustomWordsFast().catch(() => [] as readonly string[]),
      ]);
      const chosen = pickRefinedCommand({
        fastText,
        refinedText,
        audioHasWake: audio.hasWake,
        prompt: buildCommandRefinePrompt(customWords),
      });
      if (chosen !== fastText) {
        this.deps.logger?.info('Hey Sovra: komut güçlü modelle düzeltildi', {
          fast: fastText,
          refined: chosen,
        });
      }
      return { ...input, commandText: chosen };
    } catch {
      return input;
    } finally {
      clearTimeout(timer);
    }
  }

  private speakerLockBridgeMeta(): WakeBridgeMetaUpdate {
    const strictness = this.settings.speakerLockStrictness ?? 'normal';
    return {
      speakerLockEnabled: this.settings.speakerLockEnabled === true && this.speakerEnrolled,
      speakerLockThreshold: SPEAKER_LOCK_THRESHOLDS[strictness],
    };
  }

  /** Kullanıcının sesini kaydedip ses parmak izi çıkarır; başarılıysa kilidi açar. */
  async enrollSpeaker(input?: HeySovraEnrollSpeakerInput): Promise<HeySovraEnrollSpeakerOutput> {
    await this.ensureHydrated();
    const daemon = this.deps.daemon;
    if (!daemon?.enrollSpeaker) {
      return {
        ok: false,
        error: 'Ses tanıtma yalnızca Mac uygulamasında kullanılabilir.',
        state: this.buildState('desktop'),
      };
    }
    const result = await daemon.enrollSpeaker(input?.seconds ?? 15);
    if (!result.ok) {
      return {
        ok: false,
        ...(result.error ? { error: result.error } : {}),
        state: this.buildState('desktop'),
      };
    }
    this.speakerEnrolled = true;
    const state = await this.setSettings({ channel: 'desktop', speakerLockEnabled: true });
    return { ok: true, state };
  }

  async clearSpeakerProfile(): Promise<HeySovraState> {
    await this.ensureHydrated();
    await this.deps.daemon?.clearSpeakerProfile?.().catch(() => {});
    this.speakerEnrolled = false;
    return this.setSettings({ channel: 'desktop', speakerLockEnabled: false });
  }

  async vacuumGetConfig(input?: { scanLan?: boolean }): Promise<HeySovraVacuumConfigSummary> {
    return this.commandHub.ecosystemActions.vacuum.getConfigSummary(input);
  }

  async vacuumStartQrPairing(): Promise<HeySovraVacuumQrStartOutput> {
    return this.commandHub.ecosystemActions.vacuum.startQrPairing();
  }

  async vacuumPollQrPairing(input: HeySovraVacuumQrPollInput): Promise<HeySovraVacuumQrPollOutput> {
    const res = this.commandHub.ecosystemActions.vacuum.pollQrPairing(input.sessionId);
    return {
      status: res.status,
      ...(res.error ? { error: res.error } : {}),
      ...(res.devices ? { devices: [...res.devices] } : {}),
      ...(res.selected ? { selected: res.selected } : {}),
    };
  }

  async vacuumSelectDevice(input: { did: string }): Promise<{
    ok: boolean;
    error?: string;
    config?: HeySovraVacuumConfigSummary;
  }> {
    return this.commandHub.ecosystemActions.vacuum.selectDiscoveredDevice(input.did);
  }

  async vacuumSaveManualConfig(input: HeySovraVacuumSaveManualInput): Promise<{
    ok: boolean;
    error?: string;
    config?: HeySovraVacuumConfigSummary;
  }> {
    return this.commandHub.ecosystemActions.vacuum.saveManualConfig(input);
  }

  async vacuumClearConfig(): Promise<HeySovraVacuumConfigSummary> {
    return this.commandHub.ecosystemActions.vacuum.clearConfig();
  }

  async vacuumAction(input: HeySovraVacuumActionInput): Promise<HeySovraVacuumActionOutput> {
    return this.commandHub.ecosystemActions.vacuum.execute(input);
  }

  async smartHomeGetState(): Promise<HeySovraSmartHomePublicState> {
    const state = await this.commandHub.ecosystemActions.smartHome.getState();
    return {
      providers: [...state.providers],
      devices: [...state.devices],
    };
  }

  async smartHomeStartXiaomiQr(): Promise<HeySovraSmartHomeQrStartOutput> {
    return this.commandHub.ecosystemActions.smartHome.startXiaomiQrPairing();
  }

  async smartHomeStartSmartLifeQr(
    input: HeySovraSmartHomeStartSmartLifeQrInput
  ): Promise<HeySovraSmartHomeQrStartOutput> {
    return this.commandHub.ecosystemActions.smartHome.startSmartLifeQrPairing(input.userCode);
  }

  async smartHomePollQr(input: HeySovraSmartHomeQrPollInput): Promise<HeySovraSmartHomeQrPollOutput> {
    const res = await this.commandHub.ecosystemActions.smartHome.pollQrPairing(input.sessionId);
    return {
      status: res.status,
      ...(res.error ? { error: res.error } : {}),
      ...(res.devices ? { devices: [...res.devices] } : {}),
      ...(res.state
        ? {
            state: {
              providers: [...res.state.providers],
              devices: [...res.state.devices],
            },
          }
        : {}),
    };
  }

  async smartHomeStartGoogleHomeOAuth(
    input: HeySovraSmartHomeStartGoogleOAuthInput
  ): Promise<HeySovraSmartHomeStartGoogleOAuthOutput> {
    return this.commandHub.ecosystemActions.smartHome.startGoogleHomeOAuth(input);
  }

  async smartHomePollGoogleHomeOAuth(
    input: HeySovraSmartHomeQrPollInput
  ): Promise<HeySovraSmartHomeQrPollOutput> {
    const res = await this.commandHub.ecosystemActions.smartHome.pollGoogleHomeOAuth(input.sessionId);
    return {
      status: res.status,
      ...(res.error ? { error: res.error } : {}),
      ...(res.devices ? { devices: [...res.devices] } : {}),
      ...(res.state
        ? {
            state: {
              providers: [...res.state.providers],
              devices: [...res.state.devices],
            },
          }
        : {}),
    };
  }

  async smartHomeConnectSmartThings(
    input: HeySovraSmartHomeConnectSmartThingsInput
  ): Promise<HeySovraSmartHomeConnectResult> {
    const res = await this.commandHub.ecosystemActions.smartHome.connectSmartThings(input);
    return {
      ok: res.ok,
      ...(res.error ? { error: res.error } : {}),
      ...(res.summary ? { summary: res.summary } : {}),
      ...(res.state
        ? { state: { providers: [...res.state.providers], devices: [...res.state.devices] } }
        : {}),
    };
  }

  async smartHomeConnectHaierHon(
    input: HeySovraSmartHomeConnectHaierHonInput
  ): Promise<HeySovraSmartHomeConnectResult> {
    const res = await this.commandHub.ecosystemActions.smartHome.connectHaierHon(input);
    return {
      ok: res.ok,
      ...(res.error ? { error: res.error } : {}),
      ...(res.summary ? { summary: res.summary } : {}),
      ...(res.state
        ? { state: { providers: [...res.state.providers], devices: [...res.state.devices] } }
        : {}),
    };
  }

  async smartHomeConnectBekoHomeWhiz(
    input: HeySovraSmartHomeConnectBekoHomeWhizInput
  ): Promise<HeySovraSmartHomeConnectResult> {
    const res = await this.commandHub.ecosystemActions.smartHome.connectBekoHomeWhiz(input);
    return {
      ok: res.ok,
      ...(res.error ? { error: res.error } : {}),
      ...(res.summary ? { summary: res.summary } : {}),
      ...(res.state
        ? { state: { providers: [...res.state.providers], devices: [...res.state.devices] } }
        : {}),
    };
  }

  async smartHomeConfigureIcsee(
    input: HeySovraSmartHomeConfigureIcseeInput
  ): Promise<HeySovraSmartHomeConnectResult> {
    const res = await this.commandHub.ecosystemActions.smartHome.configureIcseeFeeder(input);
    return {
      ok: res.ok,
      ...(res.error ? { error: res.error } : {}),
      ...(res.summary ? { summary: res.summary } : {}),
      ...(res.state
        ? { state: { providers: [...res.state.providers], devices: [...res.state.devices] } }
        : {}),
    };
  }

  async smartHomeDisconnectProvider(
    input: HeySovraSmartHomeDisconnectProviderInput
  ): Promise<HeySovraSmartHomePublicState> {
    const state = await this.commandHub.ecosystemActions.smartHome.disconnectProvider(input.provider);
    return {
      providers: [...state.providers],
      devices: [...state.devices],
    };
  }

  async smartHomeAction(input: HeySovraSmartHomeActionInput): Promise<HeySovraVacuumActionOutput> {
    return this.commandHub.ecosystemActions.smartHome.execute(input);
  }

  /** Bağlı akıllı ev cihazlarının arka plan canlı olay takibini (ör. kedi tuvaleti anlık ağırlık/ziyaret) başlatır. */
  startSmartHomeTracking(): void {
    this.commandHub.ecosystemActions.startSmartHomeTracking();
  }

  /** Ses kilidi açık ve kayıtlı ses parmak izi var mı. */
  private speakerLockActive(): boolean {
    return this.settings.speakerLockEnabled === true && this.speakerEnrolled;
  }

  /**
   * Sesin kayıtlı sahibe ait OLMADIĞI kesinse true döner. Kilit kapalıysa, ses yoksa ya da
   * kontrol yapılamazsa (eski kurulum, hata) false: asistan yanlışlıkla susmasın.
   */
  private async isForeignSpeaker(
    pcm16Base64: string | undefined,
    sampleRate: number | undefined,
    label: string
  ): Promise<boolean> {
    if (!pcm16Base64 || !this.speakerLockActive()) return false;
    const result = await this.verifySpeaker({
      pcm16Base64: wakeSpeakerSample(pcm16Base64),
      ...(sampleRate !== undefined ? { sampleRate } : {}),
    }).catch(() => null);
    if (result?.checked && !result.verified) {
      this.deps.logger?.info('Hey Sovra: sahibin sesi değil, yok sayıldı', {
        where: label,
        score: result.score,
      });
      return true;
    }
    return false;
  }

  /** Uyandırma örneğini doğrular. Eski istemcilerin doğrudan sorgularını da destekler. */
  async verifySpeaker(input: HeySovraVerifySpeakerInput): Promise<HeySovraVerifySpeakerOutput> {
    await this.ensureHydrated();
    const daemon = this.deps.daemon;
    if (this.settings.speakerLockEnabled !== true || !this.speakerEnrolled || !daemon?.verifySpeaker) {
      return { verified: true, checked: false, score: null };
    }
    const sampleRate = input.sampleRate ?? 16_000;
    if (sampleRate !== 16_000) {
      return { verified: true, checked: false, score: null };
    }
    const pcm = Buffer.from(input.pcm16Base64, 'base64');
    const strictness = this.settings.speakerLockStrictness ?? 'normal';
    const result = await daemon.verifySpeaker(pcm, SPEAKER_LOCK_THRESHOLDS[strictness]);
    if (result.checked && !result.verified) {
      this.deps.logger?.info?.('Hey Sovra: ses tanınmadı, komut yok sayıldı', {
        score: result.score,
      });
    }
    return result;
  }

  async suppressDaemon(input: HeySovraSuppressDaemonInput): Promise<HeySovraSuppressDaemonOutput> {
    await this.ensureHydrated();
    const clampedMs = Math.min(60_000, Math.max(500, Math.round(input.ms)));
    const suppressedUntilMs = this.suppressDaemonFor(clampedMs);
    return { suppressedUntilMs };
  }

  async getSyncSnapshot(): Promise<HeySovraSyncSnapshot> {
    await this.ensureHydrated();
    this.pruneExpiredConversations('desktop');
    this.pruneExpiredConversations('mobile');
    this.pruneTrackedTasks();
    return this.buildSyncSnapshotUnlocked();
  }

  async mergeSyncSnapshot(incoming: HeySovraSyncSnapshot): Promise<HeySovraSyncSnapshot> {
    await this.ensureHydrated();
    return this.exclusiveForChannel('desktop', async () =>
      this.exclusiveForChannel('mobile', async () => {
        const local = this.buildSyncSnapshotUnlocked();
        const merged = mergeSyncSnapshot(local, incoming, { now: this.now() });
        this.applyMergedSyncSnapshotUnlocked(merged);
        await Promise.all([
          this.persistChannelConversations('desktop').catch(() => {}),
          this.persistChannelConversations('mobile').catch(() => {}),
          this.persistTrackedTasks().catch(() => {}),
          this.deps.store.setSettings(this.settings).catch(() => {}),
        ]);
        const finalSnapshot = this.buildSyncSnapshotUnlocked();
        if (this.deps.tekBeyinSync) {
          await this.deps.tekBeyinSync.writeSnapshot(finalSnapshot).catch(() => {});
        }
        this.emitState('desktop');
        this.emitState('mobile');
        return finalSnapshot;
      })
    );
  }

  async setSettings(input: HeySovraSetSettingsInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input.channel ?? 'desktop';
    return this.exclusiveSettings(async () => {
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
      if (input.taskAnnouncementMode !== undefined) {
        next.taskAnnouncementMode = normalizeTaskAnnouncementMode(input.taskAnnouncementMode);
      }
      if (input.taskAnnouncementScope === 'hey-sovra' || input.taskAnnouncementScope === 'all') {
        next.taskAnnouncementScope = input.taskAnnouncementScope;
      }
      if (typeof input.atlasAccessEnabled === 'boolean') {
        next.atlasAccessEnabled = input.atlasAccessEnabled;
        this.cachedAtlasContext = null;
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
      if (typeof input.mediaDuckOnWake === 'boolean') {
        next.mediaDuckOnWake = input.mediaDuckOnWake;
        void this.deps.daemon
          ?.updateBridgeMeta?.({ mediaDuckOnWake: input.mediaDuckOnWake })
          .catch(() => {});
      }
      if (typeof input.autoRelistenOnClarify === 'boolean') {
        next.autoRelistenOnClarify = input.autoRelistenOnClarify;
      }
      if (typeof input.streamingTtsEnabled === 'boolean') {
        next.streamingTtsEnabled = input.streamingTtsEnabled;
      }
      let speakerLockChanged = false;
      if (typeof input.speakerLockEnabled === 'boolean') {
        // Ses parmak izi yokken kilit açılamaz (aksi hâlde hiçbir şeyi filtrelemez).
        next.speakerLockEnabled = input.speakerLockEnabled && this.speakerEnrolled;
        speakerLockChanged = true;
      }
      if (input.speakerLockStrictness !== undefined) {
        next.speakerLockStrictness = normalizeSpeakerLockStrictness(input.speakerLockStrictness);
        speakerLockChanged = true;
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
      if (speakerLockChanged) {
        void this.deps.daemon?.updateBridgeMeta?.(this.speakerLockBridgeMeta()).catch(() => {});
      }
      const desktopCh = this.channels.desktop;
      if (
        !desktopCh.busy &&
        desktopCh.listeningState !== 'listening' &&
        desktopCh.listeningState !== 'wake-detected'
      ) {
        this.setListeningState('desktop', this.idleStateFor('desktop'));
      }
      await this.deps.store.setSettings(this.settings);
      const desktopState = this.buildState('desktop');
      const mobileState = this.buildState('mobile');
      this.eventHost.emit(undefined, { type: 'state', channel: 'desktop', state: desktopState });
      this.eventHost.emit(undefined, { type: 'state', channel: 'mobile', state: mobileState });
      return channel === 'mobile' ? mobileState : desktopState;
    });
  }

  async triggerWake(
    input?: HeySovraTriggerWakeInput,
    options?: { claimed?: boolean }
  ): Promise<HeySovraState> {
    await this.ensureHydrated();
    const channel: HeySovraChannel = 'desktop';
    const wakeSource: HeySovraWakeSource = input?.source ?? 'desktop';
    const commandText = input?.commandText?.trim() ?? '';
    const phase = input?.phase;
    const daemonCapturing = Boolean(input?.daemonCapturing);

    // İptal fazında pencereyi öne getirme ve hata gösterme; yalnızca dinlemeyi temizle.
    if (phase === 'cancelled') {
      this.bumpTtsGeneration(channel);
      this.clearListenWatchdog(channel);
      this.releaseWakeLeaseIfOwner(channel);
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

    // Kesme/susturma komutları ("sus", "dur", "durdur", "yeter") konuşmayı kapatmadan yalnızca dinlemeyi/oynatmayı durdurur.
    if (
      (phase === 'command' || commandText) &&
      commandText &&
      detectHeySovraInterruptCommand(commandText).matched
    ) {
      this.bumpTtsGeneration(channel);
      this.clearDaemonSuppression();
      this.clearListenWatchdog(channel);
      this.releaseWakeLeaseIfOwner(channel);
      const ch = this.channels.desktop;
      ch.lastError = null;
      if (!ch.busy) {
        ch.listeningState = this.idleStateFor(channel);
      }
      const state = this.buildState(channel);
      this.eventHost.emit(undefined, { type: 'state', channel, state });
      return state;
    }

    // Cihazlar arası Tek Beyin uyandırma hakemliği: mobil aktif kiralama tutuyorsa arka plan Mac daemon'ı sessiz kalır.
    if (options?.claimed) {
      // Hakemlik handleDaemonWake'te kazanıldı; yine de uyanma başında yönlendirici + ses motorunu ısıt.
      this.warmRouter(channel);
    } else if (wakeSource === 'daemon') {
      const claim = await this.claimWake({
        channel: 'desktop',
        source: wakeSource,
        device: 'mac',
        score: input?.score ?? MAC_DEFAULT_WAKE_SCORE_DB,
      });
      if (!claim.granted) {
        return this.buildState(channel);
      }
    } else {
      await this.claimWake({ channel: 'desktop', source: wakeSource });
    }

    this.bumpTtsGeneration(channel);
    this.clearDaemonSuppression();

    if ((phase === 'command' || commandText) && commandText && detectHeySovraCloseCommand(commandText).matched) {
      const source: HeySovraSource = wakeSource === 'daemon' ? 'wake-mac' : 'desktop';
      const result = await this.sendMessage({
        text: commandText,
        source,
        includeAudio: this.autoSpeakFor(channel),
      });
      return result.state;
    }

    const surface = this.presentWakeSurface(channel, {
      focus: wakeSource === 'shortcut' || wakeSource === 'tray',
    });

    const wakeTargetMeta = {
      targetSurface: surface,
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

  async resolveConfirmation(input: HeySovraResolveConfirmationInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input.channel ?? 'desktop';
    return this.exclusiveForChannel(channel, async () => {
      await this.ensureHydrated();
      const record = this.safetyGate.consume(channel, input.id);
      if (!record) {
        const state = this.buildState(channel);
        this.emitState(channel);
        return state;
      }

      const source: HeySovraSource = channel === 'mobile' ? 'mobile' : 'desktop';
      let replyText = 'Tamam, işlemi iptal ettim.';
      let clientAction: HeySovraClientAction | undefined;
      let dispatchedTask: HeySovraDispatchedTask | undefined;

      if (input.approved) {
        const projects = await this.deps.listProjects().catch(() => []);
        const execResult = await this.commandHub.executeConfirmedRecord(record, projects);
        replyText = execResult.summary;
        clientAction = execResult.clientAction;
        dispatchedTask = execResult.dispatchedTask;
      }

      const conv = this.getActiveConversation(channel);
      const ts = this.now();
      const assistantMessage: HeySovraMessage = {
        id: randomUUID(),
        role: 'assistant',
        text: replyText,
        createdAt: ts,
        source,
        intent: dispatchedTask ? 'dispatch_project_task' : 'chat',
        ...(dispatchedTask ? { dispatchedTask } : {}),
        ...(clientAction ? { clientAction } : {}),
      };
      conv.messages = [...conv.messages, assistantMessage].slice(-MAX_STORED_MESSAGES);
      conv.updatedAt = ts;
      await this.persistChannelConversations(channel);

      const state = this.buildState(channel);
      this.eventHost.emit(undefined, {
        type: dispatchedTask ? 'task-dispatched' : 'reply',
        channel,
        state,
        message: assistantMessage,
        messageId: assistantMessage.id,
        turnId: assistantMessage.id,
        ...(clientAction ? { clientAction } : {}),
        ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
      });

      if (this.autoSpeakFor(channel) && replyText.trim()) {
        void this.synthesizeAndEmitBackgroundAudio(channel, assistantMessage.id, replyText, {
          turnId: assistantMessage.id,
          sessionEnded: false,
        });
      }

      return state;
    });
  }

  async resolveAgentPermission(input: HeySovraResolveAgentPermissionInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input.channel ?? 'desktop';
    await this.ensureHydrated();
    const resolved = await this.runtimeCommandPorts.resolveAgentPermission?.({
      conversationId: input.conversationId,
      requestId: input.requestId,
      approved: input.approved,
    });
    const exactKey = `${input.conversationId}::${input.requestId}`;
    this.pendingPermissions.delete(exactKey);
    if (input.requestId === input.conversationId || resolved?.ok) {
      for (const [k, entry] of this.pendingPermissions.entries()) {
        if (entry.conversationId === input.conversationId && entry.requestId === input.requestId) {
          this.pendingPermissions.delete(k);
        }
      }
    }
    this.emitState('desktop');
    this.emitState('mobile');
    return this.buildState(channel);
  }

  async captureScreenContext(): Promise<HeySovraContextCaptureOutput> {
    return this.deviceActions.captureScreenContext();
  }

  async readClipboardContext(): Promise<HeySovraContextCaptureOutput> {
    return this.deviceActions.readClipboardContext();
  }

  handleAgentStatusChange(change: { conversationId: string; status: string }): void {
    if (this.disposed) return;
    if (change.status !== 'idle' && change.status !== 'completed' && change.status !== 'error') {
      return;
    }
    if (this.clearPendingPermissionsForConversation(change.conversationId)) {
      this.emitState('desktop');
      this.emitState('mobile');
    }
  }

  private clearPendingPermissionsForConversation(conversationId: string): boolean {
    let removed = false;
    for (const [key, entry] of this.pendingPermissions.entries()) {
      if (entry.conversationId === conversationId) {
        this.pendingPermissions.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  private async resolveLatestPendingPermissionInternal(input: {
    channel: HeySovraChannel;
    approved: boolean;
    conversationId?: string;
    requestId?: string;
  }): Promise<{ ok: boolean; summary: string }> {
    const pending = this.listPendingPermissions();
    const target =
      (input.requestId
        ? pending.find((p) => p.requestId === input.requestId)
        : undefined) ??
      (input.conversationId
        ? pending.find((p) => p.conversationId === input.conversationId)
        : undefined) ??
      pending[0];
    if (!target) {
      return { ok: false, summary: 'Şu an onay bekleyen bir ajan izni görünmüyor.' };
    }
    await this.resolveAgentPermission({
      requestId: target.requestId,
      conversationId: target.conversationId,
      approved: input.approved,
      channel: input.channel,
    });
    return {
      ok: true,
      summary: input.approved
        ? `Tamam, ${target.projectName} için bekleyen ajan iznini onayladım.`
        : `Tamam, ${target.projectName} için bekleyen ajan iznini reddettim.`,
    };
  }

  private async dispatchFreeChatTaskInternal(input: {
    title: string;
    prompt: string;
    channel: HeySovraChannel;
    provider?: string;
    model?: string;
    effort?: string;
    permissionMode?: HeySovraDispatchPermissionMode;
    useAgentTeam?: boolean;
    teamPresetId?: string;
  }): Promise<{ ok: true; task: HeySovraDispatchedTask } | { ok: false; error: string }> {
    const freeProject = (await this.deps.ensureFreeChatProject?.().catch(() => null)) ?? null;
    if (!freeProject) {
      return { ok: false, error: 'Serbest sohbet çalışma alanı hazırlanamadı.' };
    }
    const provider =
      input.provider?.trim() ||
      this.settings.dispatchProvider?.trim() ||
      (await this.deps.resolveDefaultProvider?.().catch(() => DEFAULT_PROVIDER_ID)) ||
      DEFAULT_PROVIDER_ID;
    const availableAgents = this.deps.listDispatchAgents?.() ?? [];
    const rawModel =
      input.model?.trim() ||
      (this.settings.dispatchProvider && this.settings.dispatchProvider !== provider
        ? null
        : this.settings.dispatchModel);
    const { model, effort } = resolveEffectiveDispatchModel(
      provider,
      rawModel,
      input.effort?.trim() || this.settings.dispatchEffort,
      availableAgents
    );
    const permissionMode = input.permissionMode ?? this.settings.dispatchPermissionMode ?? undefined;
    const permissionDefaults = permissionMode
      ? resolveDefaultPermissionForProvider(provider, permissionMode)
      : undefined;

    const dispatched = await this.dispatchTaskToProject({
      project: freeProject,
      taskTitle: input.title,
      agentPrompt: input.prompt,
      provider,
      model,
      effort,
      modeId: permissionDefaults?.modeId,
      autoApprove: permissionDefaults?.autoApprove,
      permissionMode,
    });
    if (!dispatched.ok) return dispatched;

    if (input.useAgentTeam) {
      await this.commandHub.registerAgentTeamForTask({
        conversationId: dispatched.task.conversationId,
        projectId: dispatched.task.projectId,
        taskId: dispatched.task.taskId,
        conductorProviderId: provider,
        conductorModel: model ?? null,
        presetId: input.teamPresetId,
      });
    }

    const activeConv = this.getActiveConversation(input.channel);
    this.upsertTrackedTask({
      conversationId: dispatched.task.conversationId,
      taskId: dispatched.task.taskId,
      projectId: dispatched.task.projectId,
      projectName: dispatched.task.projectName,
      taskTitle: dispatched.task.taskTitle,
      agentPrompt: dispatched.task.agentPrompt,
      provider: dispatched.task.provider,
      channel: input.channel,
      heySovraConversationId: activeConv.id,
      status: 'running',
      dispatchedAt: this.now(),
      completedAt: null,
      lastAssistantText: null,
      announcedTurnKey: null,
    });
    await this.persistTrackedTasks().catch(() => {});
    this.kickoffAutonomousConversation(dispatched.task.conversationId, dispatched.task.taskId);
    return dispatched;
  }

  private async handleReminderTriggered(reminder: CommandHubPersistedReminder): Promise<void> {
    if (this.disposed) return;
    const channel = reminder.channel;
    const reminderText = `Hatırlatma: ${reminder.text}`;
    void Promise.resolve(this.deps.onReminderNotification?.(reminder)).catch(() => {});

    const message = await this.exclusiveForChannel(channel, async () => {
      const conv = this.getActiveConversation(channel);
      const ts = this.now();
      const entry: HeySovraMessage = {
        id: randomUUID(),
        role: 'assistant',
        text: reminderText,
        createdAt: ts,
        source: channel === 'mobile' ? 'mobile' : 'desktop',
        intent: 'status',
      };
      conv.messages = [...conv.messages, entry].slice(-MAX_STORED_MESSAGES);
      conv.updatedAt = ts;
      await this.persistChannelConversations(channel);
      const state = this.buildState(channel);
      this.eventHost.emit(undefined, {
        type: 'reply',
        channel,
        state,
        message: entry,
        messageId: entry.id,
        turnId: `reminder::${reminder.id}`,
        announcement: true,
        announcementText: reminderText,
        ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
      });
      return entry;
    });

    const synthesized = await this.synthesizeReplyAudio(reminderText);
    if (!synthesized || this.disposed) return;
    if (channel === 'desktop') {
      this.suppressDaemonFor(estimateSpeechDurationMs(reminderText, synthesized.durationMs));
    }
    this.eventHost.emit(undefined, {
      type: 'audio',
      channel,
      state: this.buildState(channel),
      messageId: message.id,
      turnId: `reminder::${reminder.id}`,
      ...(typeof synthesized.durationMs === 'number' ? { durationMs: synthesized.durationMs } : {}),
      audioBase64: synthesized.audioBase64,
      audioMimeType: synthesized.audioMimeType,
      announcement: true,
      announcementText: reminderText,
      ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
    });
    if (
      channel === 'desktop' &&
      !(this.eventSubscribersActive && (this.deps.hasDesktopWindowOpen ? this.deps.hasDesktopWindowOpen() : true)) &&
      this.deps.playHostAudioFallback
    ) {
      await this.deps
        .playHostAudioFallback(synthesized.bytes, synthesized.audioMimeType)
        .catch(() => {});
    }
  }

  private async synthesizeAndEmitBackgroundAudio(
    channel: HeySovraChannel,
    messageId: string,
    replyText: string,
    options: {
      turnId?: string;
      sessionEnded?: boolean;
      autoRelisten?: boolean;
      announcement?: boolean;
      announcementText?: string;
      speculativeFirstChunk?: {
        text: string;
        promise: Promise<SynthesizedAudioPayload | null>;
      };
    } = {}
  ): Promise<void> {
    const cleanText = replyText.trim();
    if (!cleanText || this.disposed) return;

    const generation = this.bumpTtsGeneration(channel);
    const streamingEnabled = this.settings.streamingTtsEnabled !== false;
    const speculative =
      streamingEnabled &&
      options.speculativeFirstChunk &&
      cleanText.startsWith(options.speculativeFirstChunk.text)
        ? options.speculativeFirstChunk
        : null;

    let chunks: string[];
    if (speculative) {
      const remainder = cleanText.slice(speculative.text.length).trim();
      chunks = remainder
        ? [
            speculative.text,
            ...splitSpeechChunks(remainder, {
              singleChunkLimit: NEXT_STREAMING_TTS_CHUNK_MAX_CHARS,
              firstChunkMax: NEXT_STREAMING_TTS_CHUNK_MAX_CHARS,
              nextChunkMax: NEXT_STREAMING_TTS_CHUNK_MAX_CHARS,
            }),
          ]
        : [speculative.text];
    } else if (streamingEnabled) {
      chunks = splitSpeechChunks(cleanText, {
        singleChunkLimit: FIRST_STREAMING_TTS_SINGLE_LIMIT_CHARS,
        firstChunkMax: FIRST_STREAMING_TTS_CHUNK_MAX_CHARS,
        nextChunkMax: NEXT_STREAMING_TTS_CHUNK_MAX_CHARS,
      });
    } else {
      chunks = [cleanText];
    }
    if (chunks.length === 0) return;

    const resolvedTurnId = options.turnId ?? messageId;
    const chunkCount = chunks.length;

    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      if (this.disposed || this.channels[channel].ttsGen !== generation) {
        return;
      }
      const chunkText = chunks[chunkIndex]!;
      const synthesized =
        chunkIndex === 0 && speculative
          ? await speculative.promise
          : await this.synthesizeReplyAudio(chunkText);
      if (this.disposed || this.channels[channel].ttsGen !== generation) {
        return;
      }
      if (!synthesized) {
        if (chunkIndex === 0) return;
        continue;
      }

      const isFinalChunk = chunkIndex === chunkCount - 1;
      if (channel === 'desktop') {
        const remainingText = chunks.slice(chunkIndex).join(' ');
        const suppressMs = isFinalChunk
          ? estimateSpeechDurationMs(chunkText, synthesized.durationMs)
          : Math.max(
              estimateSpeechDurationMs(chunkText, synthesized.durationMs),
              estimateSpeechDurationMs(remainingText)
            );
        this.suppressDaemonFor(suppressMs);
      }

      this.eventHost.emit(undefined, {
        type: 'audio',
        channel,
        state: this.buildState(channel),
        messageId,
        turnId: resolvedTurnId,
        chunkIndex,
        chunkCount,
        isFinalChunk,
        ...(typeof synthesized.durationMs === 'number'
          ? { durationMs: synthesized.durationMs }
          : {}),
        audioBase64: synthesized.audioBase64,
        audioMimeType: synthesized.audioMimeType,
        ...(options.sessionEnded ? { sessionEnded: true } : {}),
        ...(isFinalChunk && options.autoRelisten ? { autoRelisten: true } : {}),
        ...(options.announcement ? { announcement: true } : {}),
        ...(options.announcementText ? { announcementText: options.announcementText } : {}),
        ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
      });
    }
  }

  async sendMessage(input: HeySovraSendMessageInput): Promise<HeySovraSendMessageOutput> {
    const channel = resolveChannelForSource(input.source);
    const isVoiceOrigin = input.source === 'wake-mac' || input.source === 'wake-mobile';
    if (isVoiceOrigin) {
      // Yeni sesli komut, takılan/eski turu beklemez: süren tur anında iptal edilir.
      this.preemptActiveTurn(channel);
      this.warmRouter(channel);
    }
    return this.exclusiveForChannel(channel, async () =>
      this.sendMessageUnlocked(input, { isVoiceOrigin })
    );
  }

  /** Kanalda süren yanıt turunu (düşünme / araç / seslendirme) hemen bitirir. */
  private preemptActiveTurn(channel: HeySovraChannel): void {
    const ch = this.channels[channel];
    const preempt = ch.preemptTurn;
    if (preempt && ch.busy) {
      this.deps.logger?.info('Hey Sovra süren turu yeni komut için kesti', { channel });
      preempt();
    }
  }

  /** Sesli asistan yönlendiricisini (Hydrogen) soğuk açılışa düşmeden hazır tutar. */
  private warmRouter(channel: HeySovraChannel): void {
    try {
      (this.deps.router as { warmUp?: (scope?: 'desktop' | 'mobile') => void }).warmUp?.(
        channel === 'mobile' ? 'mobile' : 'desktop'
      );
    } catch {
      // Isıtma en iyi çabadır.
    }
    try {
      this.deps.prewarmVoice?.();
    } catch {
      // Isıtma en iyi çabadır.
    }
  }

  /**
   * Konuşma sürerken kanal kilidini (`exclusiveForChannel`) asla bloklamadan hızlı ara
   * transkript üretir. 3 saniyelik sert zaman aşımıyla korunur; hata/iptalde boş metin döner.
   */
  async transcribePartial(
    input: HeySovraTranscribePartialInput
  ): Promise<HeySovraTranscribePartialOutput> {
    if (this.disposed) return { text: '' };
    const chunks = splitPcm16Base64Chunks(input.pcmBase64);
    if (chunks.length === 0) return { text: '' };

    const sampleRate = input.sampleRate ?? 16000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PARTIAL_TRANSCRIBE_TIMEOUT_MS);
    timer.unref();

    const runStt = async (): Promise<string> => {
      const stt = this.deps.voice.streamingStt;
      if (stt) {
        const started = await stt.startSession({ signal: controller.signal });
        if (!started.success || controller.signal.aborted || this.disposed) {
          return '';
        }
        const sessionId = started.data.sessionId;
        try {
          for (const chunk of chunks) {
            if (controller.signal.aborted || this.disposed) {
              await stt.cancelSession(sessionId).catch(() => {});
              return '';
            }
            const pushed = await stt.pushChunk({
              sessionId,
              pcm16Base64: chunk,
              sampleRate,
              signal: controller.signal,
            });
            if (!pushed.success) {
              await stt.cancelSession(sessionId).catch(() => {});
              return '';
            }
          }
          if (controller.signal.aborted || this.disposed) {
            await stt.cancelSession(sessionId).catch(() => {});
            return '';
          }
          const finished = await stt.finishSession(sessionId, controller.signal);
          if (!finished.success) return '';
          return applyTechPhoneticFixes(finished.data.text).trim();
        } catch {
          await stt.cancelSession(sessionId).catch(() => {});
          return '';
        }
      }

      if (
        this.deps.voice.startDictationStream &&
        this.deps.voice.pushDictationChunk &&
        this.deps.voice.finishDictationStream
      ) {
        const started = await this.deps.voice.startDictationStream({ language: 'tr' });
        if (!started.success || controller.signal.aborted || this.disposed) {
          return '';
        }
        const sessionId = started.data.sessionId;
        try {
          for (const chunk of chunks) {
            if (controller.signal.aborted || this.disposed) {
              await this.deps.voice.cancelDictationStream?.(sessionId).catch(() => {});
              return '';
            }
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
          if (!finished.success) return '';
          return applyTechPhoneticFixes(finished.data.text).trim();
        } catch {
          await this.deps.voice.cancelDictationStream?.(sessionId).catch(() => {});
          return '';
        }
      }

      return '';
    };

    try {
      const text = await withTimeout(runStt(), PARTIAL_TRANSCRIBE_TIMEOUT_MS, '');
      return { text };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  async processVoiceClip(
    input: HeySovraProcessVoiceClipInput
  ): Promise<HeySovraProcessVoiceClipOutput> {
    const channel = resolveChannelForSource(input.source);
    // Ses kimliğini yalnızca uyandırma sırasında denetle.
    if (input.mode === 'wake-check') {
      await this.ensureHydrated();
      if (await this.isForeignSpeaker(input.pcm16Base64, input.sampleRate, 'uyanma')) {
        return {
          transcript: '',
          wakeDetected: false,
          commandText: '',
          state: this.buildState(channel),
          speakerRejected: true,
        };
      }
    }
    // Sırayı başka cihaz (ör. saat) aldıysa bu cihazın (ör. telefon) sesi hiç işlenmez:
    // aksi halde iki cihaz birden cevap veriyor ve birbirini duyup konuşuyordu.
    if (this.isForeignDeviceDuringLease(input.device)) {
      this.deps.logger?.info('Hey Sovra: sırası olmayan cihazın sesi yok sayıldı', {
        device: input.device,
        mode: input.mode,
      });
      return {
        transcript: '',
        wakeDetected: false,
        commandText: '',
        state: this.buildState(channel),
      };
    }
    // Ses çözümlenirken yönlendirici ve seslendirme motoru paralel ısınsın.
    this.warmRouter(channel);
    this.deps.commandRefiner?.warmUp();
    return this.exclusiveForChannel(channel, async () => {
      await this.ensureHydrated();
      if (this.pruneExpiredConversations(channel)) {
        await this.persistChannelConversations(channel);
      }

      const [projects, customWords] = await Promise.all([
        this.deps.listProjects().catch(() => []),
        this.deps.voice.getCustomWords?.().catch(() => []) ?? Promise.resolve([]),
      ]);
      this.syncDaemonHotwords(projects, customWords);
      const hotwords = buildStreamingHotwords([
        ...customWords,
        ...HEY_SOVRA_SPOKEN_PROJECT_ALIASES,
        ...projects.map((p) => p.name).filter((name) => name.trim().length >= 2),
      ]);

      const ch = this.channels[channel];
      const clipToken = ++ch.turnSeq;
      const clipAbort = new AbortController();
      let clipWatchdogFired = false;
      ch.busy = true;
      ch.lastError = null;
      this.setListeningState(channel, 'listening');
      this.armBusyWatchdog(channel, () => {
        if (this.disposed || ch.turnSeq !== clipToken || !ch.busy) return;
        clipWatchdogFired = true;
        clipAbort.abort();
        ch.busy = false;
        ch.lastError = 'Ses çözümleme süresi aşıldı, tekrar deneyebilirsin.';
        this.setListeningState(channel, this.idleStateFor(channel));
        this.emitState(channel);
      });
      this.emitState(channel);

      let transcript = '';
      let handedOffToSend = false;
      try {
        transcript = await this.transcribePcm16Clip(
          channel,
          input.pcm16Base64,
          input.sampleRate ?? 16000,
          hotwords,
          customWords,
          clipAbort.signal
        );
        transcript = await this.refineClipTranscript({
          fastText: transcript,
          mode: input.mode,
          pcm16Base64: input.pcm16Base64,
          sampleRate: input.sampleRate ?? 16000,
          customWords,
          signal: clipAbort.signal,
        });
        if (clipWatchdogFired || clipAbort.signal.aborted || this.disposed) {
          return {
            transcript: '',
            wakeDetected: false,
            commandText: '',
            state: this.buildState(channel),
          };
        }

        if (input.mode === 'wake-check') {
          const wake = detectHeySovraWake(transcript);
          if (!wake.matched) {
            ch.busy = false;
            this.clearBusyWatchdog(channel);
            this.setListeningState(channel, this.idleStateFor(channel));
            return {
              transcript,
              wakeDetected: false,
              commandText: '',
              state: this.buildState(channel),
            };
          }

          // Cihazlar arası Tek Beyin hakemliği: masaüstü aktifse mobil sessizce geri çekilir;
          // mobile verilirse Mac daemon anında susturulur.
          const claim = await this.claimWake({ channel, source: input.source });
          if (!claim.granted) {
            ch.busy = false;
            this.clearBusyWatchdog(channel);
            this.setListeningState(channel, this.idleStateFor(channel));
            return {
              transcript,
              wakeDetected: false,
              commandText: '',
              state: this.buildState(channel),
            };
          }

          if (wake.commandText && detectHeySovraInterruptCommand(wake.commandText).matched) {
            this.bumpTtsGeneration(channel);
            ch.busy = false;
            this.clearBusyWatchdog(channel);
            this.releaseWakeLeaseIfOwner(channel);
            this.setListeningState(channel, this.idleStateFor(channel));
            const state = this.buildState(channel);
            this.emitState(channel);
            return {
              transcript,
              wakeDetected: true,
              commandText: wake.commandText,
              state,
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
            ch.busy = false;
            this.clearBusyWatchdog(channel);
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

          this.clearBusyWatchdog(channel);
          handedOffToSend = true;
          const sent = await this.sendMessageUnlocked(
            {
              text: wake.commandText,
              source: input.source,
              includeAudio: input.includeAudio,
              ...(input.targetConversationId
                ? { targetConversationId: input.targetConversationId }
                : {}),
              ...(input.attachments?.length ? { attachments: input.attachments } : {}),
            },
            { isVoiceOrigin: true }
          );
          return {
            transcript,
            wakeDetected: true,
            commandText: wake.commandText,
            reply: sent.message,
            ...(sent.message.audioBase64 ? { audioBase64: sent.message.audioBase64 } : {}),
            ...(sent.message.audioMimeType ? { audioMimeType: sent.message.audioMimeType } : {}),
            ...(sent.sessionEnded ? { sessionEnded: true } : {}),
            ...(sent.autoRelisten ? { autoRelisten: true } : {}),
            ...(sent.clientAction ? { clientAction: sent.clientAction } : {}),
            state: sent.state,
          };
        }

        // mode === 'command'
        const cleanCommand = transcript.trim();
        if (!cleanCommand) {
          ch.busy = false;
          this.clearBusyWatchdog(channel);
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

        if (detectHeySovraInterruptCommand(cleanCommand).matched) {
          this.bumpTtsGeneration(channel);
          ch.busy = false;
          this.clearBusyWatchdog(channel);
          this.releaseWakeLeaseIfOwner(channel);
          this.setListeningState(channel, this.idleStateFor(channel));
          const state = this.buildState(channel);
          this.emitState(channel);
          return {
            transcript: cleanCommand,
            wakeDetected: false,
            commandText: cleanCommand,
            state,
          };
        }

        const wake = detectHeySovraWake(cleanCommand);
        if (wake.matched) {
          if (channel === 'mobile') {
            const claim = await this.claimWake({ channel, source: input.source });
            if (!claim.granted) {
              ch.busy = false;
              this.clearBusyWatchdog(channel);
              this.setListeningState(channel, this.idleStateFor(channel));
              return {
                transcript: cleanCommand,
                wakeDetected: false,
                commandText: '',
                state: this.buildState(channel),
              };
            }
          }

          if (wake.commandText && detectHeySovraInterruptCommand(wake.commandText).matched) {
            this.bumpTtsGeneration(channel);
            ch.busy = false;
            this.clearBusyWatchdog(channel);
            this.releaseWakeLeaseIfOwner(channel);
            this.setListeningState(channel, this.idleStateFor(channel));
            const state = this.buildState(channel);
            this.emitState(channel);
            return {
              transcript: cleanCommand,
              wakeDetected: true,
              commandText: wake.commandText,
              state,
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
            ch.busy = false;
            this.clearBusyWatchdog(channel);
            const isBackgroundWake = input.source === 'wake-mac' || input.source === 'wake-mobile';
            if (isBackgroundWake) {
              const surface =
                channel === 'desktop' ? this.presentWakeSurface(channel, { focus: false }) : null;
              this.setListeningState(channel, 'wake-detected');
              const state = this.buildState(channel);
              this.eventHost.emit(undefined, {
                type: 'wake',
                channel,
                state,
                wakeSource: input.source,
                autoListen: false,
                ...(input.source === 'wake-mac' ? { daemonCapturing: true } : {}),
                ...(surface ? { targetSurface: surface } : {}),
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

          this.clearBusyWatchdog(channel);
          handedOffToSend = true;
          const sent = await this.sendMessageUnlocked(
            {
              text: wake.commandText,
              source: input.source,
              includeAudio: input.includeAudio,
              ...(input.targetConversationId
                ? { targetConversationId: input.targetConversationId }
                : {}),
              ...(input.attachments?.length ? { attachments: input.attachments } : {}),
            },
            { isVoiceOrigin: true }
          );
          return {
            transcript: cleanCommand,
            wakeDetected: true,
            commandText: wake.commandText,
            reply: sent.message,
            ...(sent.message.audioBase64 ? { audioBase64: sent.message.audioBase64 } : {}),
            ...(sent.message.audioMimeType ? { audioMimeType: sent.message.audioMimeType } : {}),
            ...(sent.sessionEnded ? { sessionEnded: true } : {}),
            ...(sent.autoRelisten ? { autoRelisten: true } : {}),
            ...(sent.clientAction ? { clientAction: sent.clientAction } : {}),
            state: sent.state,
          };
        }

        this.clearBusyWatchdog(channel);
        handedOffToSend = true;
        const sent = await this.sendMessageUnlocked(
          {
            text: cleanCommand,
            source: input.source,
            includeAudio: input.includeAudio,
            ...(input.targetConversationId
              ? { targetConversationId: input.targetConversationId }
              : {}),
            ...(input.attachments?.length ? { attachments: input.attachments } : {}),
          },
          { isVoiceOrigin: true }
        );
        return {
          transcript: cleanCommand,
          wakeDetected: false,
          commandText: cleanCommand,
          reply: sent.message,
          ...(sent.message.audioBase64 ? { audioBase64: sent.message.audioBase64 } : {}),
          ...(sent.message.audioMimeType ? { audioMimeType: sent.message.audioMimeType } : {}),
          ...(sent.sessionEnded ? { sessionEnded: true } : {}),
          ...(sent.autoRelisten ? { autoRelisten: true } : {}),
          ...(sent.clientAction ? { clientAction: sent.clientAction } : {}),
          state: sent.state,
        };
      } finally {
        if (!handedOffToSend) {
          this.clearBusyWatchdog(channel);
          if (ch.turnSeq === clipToken && ch.busy) {
            ch.busy = false;
            this.setListeningState(channel, this.idleStateFor(channel));
            this.emitState(channel);
          }
        }
      }
    });
  }

  async handleAgentEvent(event: AgentEvent): Promise<void> {
    if (this.disposed) return;
    const convId = event.conversationId?.trim();
    if (!convId) return;

    if (
      event.type === 'notification' &&
      (event.payload.notificationType === 'permission_prompt' ||
        event.payload.notificationType === 'elicitation_dialog')
    ) {
      await this.handleAgentPermissionNotification(event);
      return;
    }

    if (event.type === 'start') {
      if (this.clearPendingPermissionsForConversation(convId)) {
        this.emitState('desktop');
        this.emitState('mobile');
      }
      return;
    }

    if (event.type !== 'stop' && event.type !== 'error') return;

    if (this.clearPendingPermissionsForConversation(convId)) {
      this.emitState('desktop');
      this.emitState('mobile');
    }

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

  private async handleAgentPermissionNotification(event: AgentEvent): Promise<void> {
    await this.ensureHydrated();
    const convId = event.conversationId.trim();
    const [meta, liveRequests] = await Promise.all([
      this.deps.resolveConversationMeta?.(convId).catch(() => null) ?? Promise.resolve(null),
      this.runtimeCommandPorts.listPendingPermissionsForConversation?.(convId).catch(() => []) ??
        Promise.resolve([]),
    ]);
    const projectName = meta?.projectName?.trim() || 'Proje';
    const createdAt = event.timestamp || this.now();

    if (liveRequests.length > 0) {
      for (const req of liveRequests) {
        const key = `${convId}::${req.requestId}`;
        const detailText = req.detail?.trim() || event.payload.message?.trim() || '';
        this.pendingPermissions.set(key, {
          requestId: req.requestId,
          conversationId: convId,
          projectName,
          title: req.title?.trim() || event.payload.title?.trim() || 'Ajan izin istiyor',
          ...(detailText ? { detail: detailText.slice(0, 300) } : {}),
          createdAt,
        });
      }
    } else {
      const requestId = convId;
      const key = `${convId}::${requestId}`;
      this.pendingPermissions.set(key, {
        requestId,
        conversationId: convId,
        projectName,
        title: event.payload.title?.trim() || 'Ajan izin istiyor',
        ...(event.payload.message?.trim() ? { detail: event.payload.message.trim().slice(0, 300) } : {}),
        createdAt,
      });
    }

    this.emitState('desktop');
    this.emitState('mobile');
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
    const originatedFromHeySovra = Boolean(tracked);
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
        heySovraConversationId: '',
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
      const ch = this.channels[targetChannel];
      const active = this.getActiveConversation(targetChannel);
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

      // Yeni sıfırlanmış veya ilgisiz bir sohbeti arka plan anonslarıyla kirletme.
      let targetConv: HeySovraPersistedConversation | null = null;
      if (originatedFromHeySovra && tracked.heySovraConversationId) {
        targetConv = ch.conversations.find((c) => c.id === tracked.heySovraConversationId) ?? null;
      } else if (!originatedFromHeySovra && active.messages.length === 0 && ch.userResetAt === null) {
        targetConv = active;
      }

      if (targetConv) {
        targetConv.messages = [...targetConv.messages, message].slice(-MAX_STORED_MESSAGES);
        targetConv.updatedAt = ts;
        if (!targetConv.title || targetConv.title === DEFAULT_CONVERSATION_TITLE) {
          targetConv.title = deriveConversationTitle(tracked.taskTitle || summaryText);
        }
        await this.persistChannelConversations(targetChannel);
      }

      const state = this.buildState(targetChannel);
      this.eventHost.emit(undefined, {
        type: 'reply',
        channel: targetChannel,
        state,
        message,
        messageId: message.id,
        turnId: turnKey,
        announcement: true,
        announcementText: summaryText,
        taskStatus: outcome,
        dispatchedTask,
        ...(this.desktopOverlayActive(targetChannel) ? { overlayActive: true } : {}),
      });
      return message;
    });

    if (this.disposed) return;

    const deliveryMode = this.settings.taskAnnouncementMode;
    const wantsVoice =
      deliveryMode === 'voice' || deliveryMode === 'voice-and-notification';
    const wantsNotification =
      deliveryMode === 'notification' || deliveryMode === 'voice-and-notification';
    let voiceDelivered = false;

    if (wantsVoice) {
      const synthesized = await this.synthesizeReplyAudio(summaryText);
      if (this.disposed) return;

      if (synthesized) {
        voiceDelivered = true;
        const durationMeta =
          typeof synthesized.durationMs === 'number' ? { durationMs: synthesized.durationMs } : {};

        if (targetChannel === 'desktop') {
          this.suppressDaemonFor(estimateSpeechDurationMs(summaryText, synthesized.durationMs));
          const desktopRendererReady =
            this.eventSubscribersActive &&
            (this.deps.hasDesktopWindowOpen ? this.deps.hasDesktopWindowOpen() : true);
          this.eventHost.emit(undefined, {
            type: 'audio',
            channel: 'desktop',
            state: this.buildState('desktop'),
            message: announcementMessage,
            messageId: announcementMessage.id,
            turnId: turnKey,
            ...durationMeta,
            audioBase64: synthesized.audioBase64,
            audioMimeType: synthesized.audioMimeType,
            announcement: true,
            announcementText: summaryText,
            taskStatus: outcome,
            dispatchedTask,
            ...(this.desktopOverlayActive('desktop') ? { overlayActive: true } : {}),
          });
          if (!desktopRendererReady && this.deps.playHostAudioFallback) {
            await this.deps
              .playHostAudioFallback(synthesized.bytes, synthesized.audioMimeType)
              .catch(() => {});
          }
        } else {
          this.eventHost.emit(undefined, {
            type: 'audio',
            channel: 'mobile',
            state: this.buildState('mobile'),
            message: announcementMessage,
            messageId: announcementMessage.id,
            turnId: turnKey,
            ...durationMeta,
            audioBase64: synthesized.audioBase64,
            audioMimeType: synthesized.audioMimeType,
            announcement: true,
            announcementText: summaryText,
            taskStatus: outcome,
            dispatchedTask,
          });
        }
      }
    }

    // Bildirim modu seçiliyse veya ses üretimi başarısız olduysa proaktif bildirim yedeğini gönder.
    if ((wantsNotification || !voiceDelivered) && this.deps.onTaskCompletionNotification) {
      await Promise.resolve(
        this.deps.onTaskCompletionNotification({
          id: announcementMessage.id,
          turnKey,
          conversationId: tracked.conversationId,
          taskId: tracked.taskId,
          projectId: tracked.projectId,
          projectName: tracked.projectName,
          taskTitle: tracked.taskTitle,
          summaryText,
          outcome,
          channel: targetChannel,
          deliveryMode,
          voiceDelivered,
        })
      ).catch(() => {});
    }
  }

  dispose(): void {
    this.disposed = true;
    this.bumpTtsGeneration('desktop');
    this.bumpTtsGeneration('mobile');
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.clearListenWatchdog('desktop');
    this.clearListenWatchdog('mobile');
    this.clearBusyWatchdog('desktop');
    this.clearBusyWatchdog('mobile');
    this.commandHub.dispose();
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

  /**
   * Gelen sesli komut, son 30 sn içinde bu kanalda verilmiş bir cevabın yankısı mı?
   * Ölçüt: aynı sırada en az 4 kelimelik ortak parça ve bu parça komutun en az %40'ı.
   * Kısa gerçek komutlar ("televizyonun sesini aç") bu ölçüte takılmaz.
   */
  private isEchoOfRecentReply(channel: HeySovraChannel, text: string): boolean {
    const userWords = echoWords(text);
    if (userWords.length < 4) return false;
    const cutoff = this.now() - ECHO_WINDOW_MS;
    const recentReplies = this.getActiveConversation(channel)
      .messages.filter((m) => m.role === 'assistant' && m.createdAt >= cutoff && m.text.trim())
      .slice(-3);
    for (const reply of recentReplies) {
      const run = longestCommonWordRun(userWords, echoWords(reply.text));
      if (run >= 4 && run / userWords.length >= 0.4) return true;
    }
    return false;
  }

  private async sendMessageUnlocked(
    input: HeySovraSendMessageInput,
    options?: { isVoiceOrigin?: boolean }
  ): Promise<HeySovraSendMessageOutput> {
    await this.ensureHydrated();

    const text = input.text.trim();
    const source: HeySovraSource = input.source ?? 'desktop';
    const isVoiceOrigin =
      options?.isVoiceOrigin === true || source === 'wake-mac' || source === 'wake-mobile';
    const channel = resolveChannelForSource(source);
    const ch = this.channels[channel];

    // Yankı koruması: bir cihazın sesli okuduğu cevabı başka bir cihaz (saat/telefon/Mac)
    // duyup yeni komut sanınca cihazlar "kendi aralarında konuşuyordu". Son cevabın aynısı
    // komut olarak geri gelirse sessizce yok say (sesli okuma yok, yeni dinleme yok).
    const foreignDevice = isVoiceOrigin && this.isForeignDeviceDuringLease(input.device);
    if (foreignDevice || (isVoiceOrigin && this.isEchoOfRecentReply(channel, text))) {
      this.deps.logger?.info(
        foreignDevice
          ? 'Hey Sovra: sırası olmayan cihazın komutu yok sayıldı'
          : 'Hey Sovra: önceki cevabın yankısı yok sayıldı',
        { channel, device: input.device }
      );
      return {
        message: {
          id: randomUUID(),
          role: 'assistant',
          text: '',
          createdAt: this.now(),
          source,
          intent: 'chat',
        },
        state: this.buildState(channel),
      };
    }

    this.bumpTtsGeneration(channel);
    this.pruneExpiredConversations(channel);

    // Yalın kesme/susturma komutları ("sus", "dur", "durdur", "yeter") konuşmayı arşivlemeden
    // ve veda okumadan yalnızca dinlemeyi/oynatmayı durdurur.
    if (detectHeySovraInterruptCommand(text).matched) {
      this.clearListenWatchdog(channel);
      this.releaseWakeLeaseIfOwner(channel);
      ch.lastError = null;
      if (!ch.busy) {
        ch.listeningState = this.idleStateFor(channel);
      }
      const state = this.buildState(channel);
      this.eventHost.emit(undefined, { type: 'state', channel, state });
      return {
        message: {
          id: randomUUID(),
          role: 'assistant',
          text: '',
          createdAt: this.now(),
          source,
          intent: 'chat',
        },
        state,
      };
    }

    // Bekleyen güvenlik onayı varsa kullanıcının kısa Türkçe sesli onay/red yanıtını doğrudan işle.
    const pendingConfirm = this.safetyGate.getPending(channel);
    if (pendingConfirm) {
      const voiceConfirmDecision = detectConfirmationVoiceReply(text, pendingConfirm.actionType);
      if (pendingConfirm.actionType === 'pet_feed' && !voiceConfirmDecision) {
        this.safetyGate.consume(channel, pendingConfirm.id);
      }
      if (voiceConfirmDecision) {
        const consumed = this.safetyGate.consume(channel, pendingConfirm.id);
        const conv = this.getActiveConversation(channel);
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

        let replyText = 'Tamam, işlemi iptal ettim.';
        let clientAction: HeySovraClientAction | undefined;
        let dispatchedTask: HeySovraDispatchedTask | undefined;
        if (voiceConfirmDecision === 'approve' && consumed) {
          const projects = await this.deps.listProjects().catch(() => []);
          const execResult = await this.commandHub.executeConfirmedRecord(consumed, projects);
          replyText = execResult.summary;
          clientAction = execResult.clientAction;
          dispatchedTask = execResult.dispatchedTask;
        }

        const wantAudio = input.includeAudio ?? this.autoSpeakFor(channel);
        const needsInlineAudio = input.includeInlineAudio === true || source === 'wake-mobile';
        let audioBase64: string | undefined;
        let audioMimeType: string | undefined;
        if (wantAudio && replyText.trim() && needsInlineAudio) {
          const synthesized = await this.synthesizeReplyAudio(replyText);
          if (synthesized) {
            audioBase64 = synthesized.audioBase64;
            audioMimeType = synthesized.audioMimeType;
          }
        }

        const assistantTimestamp = this.now();
        const persistedAssistant: HeySovraMessage = {
          id: randomUUID(),
          role: 'assistant',
          text: replyText,
          createdAt: assistantTimestamp,
          source,
          intent: dispatchedTask ? 'dispatch_project_task' : 'chat',
          ...(dispatchedTask ? { dispatchedTask } : {}),
          ...(clientAction ? { clientAction } : {}),
        };
        conv.messages = [...conv.messages, persistedAssistant].slice(-MAX_STORED_MESSAGES);
        conv.updatedAt = assistantTimestamp;
        await this.persistChannelConversations(channel);
        await this.deps.store.setSettings(this.settings).catch(() => {});

        const liveMessage: HeySovraMessage = {
          ...persistedAssistant,
          ...(audioBase64 ? { audioBase64 } : {}),
          ...(audioMimeType ? { audioMimeType } : {}),
        };
        const state = this.buildState(channel);
        this.eventHost.emit(undefined, {
          type: dispatchedTask ? 'task-dispatched' : 'reply',
          channel,
          state,
          message: liveMessage,
          messageId: persistedAssistant.id,
          turnId: persistedAssistant.id,
          ...(clientAction ? { clientAction } : {}),
          ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
        });
        if (wantAudio && replyText.trim() && !needsInlineAudio) {
          void this.synthesizeAndEmitBackgroundAudio(channel, persistedAssistant.id, replyText, {
            turnId: persistedAssistant.id,
            sessionEnded: false,
          });
        }
        return {
          message: liveMessage,
          state,
          ...(clientAction ? { clientAction } : {}),
        };
      }
    }

    // Bekleyen ajan izni varsa kullanıcının kısa "izin ver" / "onayla" / "reddet" yanıtını doğrudan uygula.
    if (this.pendingPermissions.size > 0) {
      const voicePermDecision = detectPermissionVoiceReply(text);
      if (voicePermDecision) {
        const conv = this.getActiveConversation(channel);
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

        const permResult = await this.resolveLatestPendingPermissionInternal({
          channel,
          approved: voicePermDecision === 'approve',
        });
        const replyText = permResult.summary;
        const wantAudio = input.includeAudio ?? this.autoSpeakFor(channel);
        const needsInlineAudio = input.includeInlineAudio === true || source === 'wake-mobile';
        let audioBase64: string | undefined;
        let audioMimeType: string | undefined;
        if (wantAudio && replyText.trim() && needsInlineAudio) {
          const synthesized = await this.synthesizeReplyAudio(replyText);
          if (synthesized) {
            audioBase64 = synthesized.audioBase64;
            audioMimeType = synthesized.audioMimeType;
          }
        }

        const assistantTimestamp = this.now();
        const persistedAssistant: HeySovraMessage = {
          id: randomUUID(),
          role: 'assistant',
          text: replyText,
          createdAt: assistantTimestamp,
          source,
          intent: 'chat',
        };
        conv.messages = [...conv.messages, persistedAssistant].slice(-MAX_STORED_MESSAGES);
        conv.updatedAt = assistantTimestamp;
        await this.persistChannelConversations(channel);
        await this.deps.store.setSettings(this.settings).catch(() => {});

        const liveMessage: HeySovraMessage = {
          ...persistedAssistant,
          ...(audioBase64 ? { audioBase64 } : {}),
          ...(audioMimeType ? { audioMimeType } : {}),
        };
        const state = this.buildState(channel);
        this.eventHost.emit(undefined, {
          type: 'reply',
          channel,
          state,
          message: liveMessage,
          messageId: persistedAssistant.id,
          turnId: persistedAssistant.id,
          ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
        });
        if (wantAudio && replyText.trim() && !needsInlineAudio) {
          void this.synthesizeAndEmitBackgroundAudio(channel, persistedAssistant.id, replyText, {
            turnId: persistedAssistant.id,
            sessionEnded: false,
          });
        }
        return { message: liveMessage, state };
      }
    }

    const conv = this.getActiveConversation(channel);
    const historyBefore = [...conv.messages];
    const userTimestamp = this.now();
    this.touchChannelWake(channel, userTimestamp);
    ch.userResetAt = null;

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
    const turnAbort = new AbortController();
    let watchdogFired = false;
    let resolveWatchdog!: () => void;
    const watchdogPromise = new Promise<'watchdog-timeout'>((resolve) => {
      resolveWatchdog = () => resolve('watchdog-timeout');
    });

    ch.busy = true;
    ch.lastError = null;
    this.setListeningState(channel, 'thinking');
    const voiceTurnFromDevice = source === 'wake-mobile' || source === 'mobile';
    this.armBusyWatchdog(
      channel,
      () => {
        if (this.disposed || ch.turnSeq !== turnToken || !ch.busy) return;
        watchdogFired = true;
        turnAbort.abort();
        ch.busy = false;
        ch.lastError = 'Yanıt süresi aşıldı, tekrar deneyebilirsin.';
        this.setListeningState(channel, this.idleStateFor(channel));
        this.emitState(channel);
        resolveWatchdog();
      },
      voiceTurnFromDevice ? Math.min(VOICE_TURN_WATCHDOG_MS, this.busyWatchdogMs) : undefined
    );
    ch.preemptTurn = () => {
      if (this.disposed || ch.turnSeq !== turnToken || !ch.busy) return;
      watchdogFired = true;
      turnAbort.abort();
      ch.busy = false;
      this.clearBusyWatchdog(channel);
      this.bumpTtsGeneration(channel);
      this.setListeningState(channel, this.idleStateFor(channel));
      this.emitState(channel);
      resolveWatchdog();
    };

    this.emitState(channel);
    const prePersistPromise = Promise.all([
      this.persistChannelConversations(channel).catch(() => {}),
      this.deps.store.setSettings(this.settings).catch(() => {}),
    ]);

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
      const pendingTurnId = randomUUID();
      const wantAudio = input.includeAudio ?? this.autoSpeakFor(channel);
      const needsInlineAudio = input.includeInlineAudio === true || source === 'wake-mobile';
      const canSpeculateTts =
        wantAudio && !needsInlineAudio && this.settings.streamingTtsEnabled !== false;
      let speculativeFirstChunk:
        | { text: string; promise: Promise<SynthesizedAudioPayload | null> }
        | undefined;

      let tvRemoteTurn = false;
      const tvRemoteQuiet = false;
      const closeMatch = detectHeySovraCloseCommand(text);
      let decision: Awaited<ReturnType<HeySovraServiceDeps['router']['route']>>;
      let projects: readonly HeySovraProjectRecord[] = [];

      if (closeMatch.matched) {
        decision = {
          intent: 'end_conversation',
          reply: closeMatch.reply,
        };
      } else {
        const tvChannelNames = await this.commandHub.listTvChannelNames().catch(() => []);
        const fastMatch = matchFastPath({
          userText: text,
          channel,
          hasAttachments: Boolean(input.attachments?.length),
          targetConversationId: input.targetConversationId,
          pendingPermissionsCount: this.pendingPermissions.size,
          now: () => this.now(),
          tvMode: Date.now() - this.commandHub.lastTvActionAt < TV_REMOTE_MODE_MS,
          tvChannelNames,
          ...(this.commandHub.pendingTvChannel && this.commandHub.pendingTvChannel.until > Date.now()
            ? { tvPendingChannel: this.commandHub.pendingTvChannel.name }
            : {}),
        });

        if (fastMatch?.kind === 'instant_reply') {
          decision = {
            intent: fastMatch.intent,
            reply: fastMatch.reply,
          };
        } else if (fastMatch?.kind === 'permission_decision') {
          const permResult = await this.resolveLatestPendingPermissionInternal({
            channel,
            approved: fastMatch.approved,
          });
          decision = {
            intent: 'chat',
            reply: permResult.summary,
          };
        } else if (fastMatch?.kind === 'action_call' || fastMatch?.kind === 'action_calls') {
          const cachedProjects = this.cachedProjects?.value ?? [];
          const calls =
            fastMatch.kind === 'action_calls' ? fastMatch.actionCalls : [fastMatch.actionCall];
          // Birden fazla komut sırayla çalışır; onay/istemci eylemi/görev doğuran komutta durulur.
          const runAll = async () => {
            const results: Array<{
              call: CommandHubActionCall;
              res: CommandHubExecutionResult;
            }> = [];
            for (const call of calls) {
              if (turnAbort.signal.aborted) break;
              const res = await this.commandHub.executeAction(call, {
                channel,
                userText: text,
                projects: cachedProjects,
              });
              results.push({ call, res });
              if (res.pendingConfirmation || res.clientAction || res.dispatchedTask || res.stopLoop) {
                break;
              }
            }
            return results;
          };
          const execRace = await raceWithWatchdog(runAll());
          if (
            execRace.timedOut ||
            watchdogFired ||
            turnAbort.signal.aborted ||
            ch.turnSeq !== turnToken ||
            this.disposed
          ) {
            return this.buildWatchdogTimeoutResult(channel, source);
          }
          const results = execRace.value;
          const last = results[results.length - 1]?.res;
          const isTvCall = results.some(
            ({ call }) =>
              call.action === 'tv_control' ||
              (call.action === 'youtube_play' &&
                /tv|televizyon/i.test(String(call.args['target'] ?? '')))
          );
          if (isTvCall) {
            // Kumanda modu: cevap sonrası hemen yeni komut dinlenir. Her TV komutunun sonucu
            // sesli söylenir; sessiz kumanda modu saatte "cevap vermiyor" izlenimi veriyordu.
            tvRemoteTurn = true;
          }
          const replyParts = results.map(({ res }) => res.summary.trim()).filter(Boolean);
          decision = {
            intent: last?.dispatchedTask ? 'dispatch_project_task' : 'chat',
            reply: replyParts.join(' ') || 'Tamam.',
            ...(last?.clientAction ? { clientAction: last.clientAction } : {}),
            ...(last?.dispatchedTask ? { dispatchedTask: last.dispatchedTask } : {}),
            ...(last?.pendingConfirmation ? { pendingConfirmation: last.pendingConfirmation } : {}),
          };
        } else {
          const atlasPort = this.settings.atlasAccessEnabled ? this.deps.atlas : undefined;
          const [loadedProjects, recentTasks, atlasContext, customWords, preparedAttachments] =
            await Promise.all([
              this.getProjectsFast(),
              this.collectRecentTasksForRouter(channel, conv.id, input.targetConversationId).catch(
                () => []
              ),
              atlasPort ? this.getAtlasContextFast(atlasPort) : Promise.resolve(null),
              this.getCustomWordsFast(),
              this.deviceActions.prepareAttachmentsContext(input.attachments).catch(() => ({
                textBlocks: [],
                images: [],
              })),
            ]);
          projects = loadedProjects;
          this.syncDaemonHotwords(projects, customWords);

          if (
            watchdogFired ||
            turnAbort.signal.aborted ||
            ch.turnSeq !== turnToken ||
            this.disposed
          ) {
            return this.buildWatchdogTimeoutResult(channel, source);
          }

          const pendingPermissionsSnapshot = this.listPendingPermissions();
          const routeRace = await raceWithWatchdog(
            this.deps.router.route({
              userText: text,
              history: historyBefore,
              projects,
              ...(recentTasks.length > 0 ? { recentTasks } : {}),
              ...(atlasContext ? { atlasContext } : {}),
              ...(atlasPort ? { atlas: atlasPort } : {}),
              actionPort: {
                execute: (call, ctx) =>
                  this.commandHub.executeAction(call, {
                    channel: ctx.channel,
                    userText: ctx.userText,
                    projects: ctx.projects,
                  }),
              },
              channel,
              ...(preparedAttachments.textBlocks.length > 0
                ? { attachmentTextBlocks: preparedAttachments.textBlocks }
                : {}),
              ...(preparedAttachments.images.length > 0
                ? { imageAttachments: preparedAttachments.images }
                : {}),
              ...(pendingPermissionsSnapshot.length > 0
                ? { pendingPermissions: pendingPermissionsSnapshot }
                : {}),
              modelId: this.settings.modelId,
              scope: channel,
              signal: turnAbort.signal,
              onReplyDelta: ({ replyText: streamedText }) => {
                if (
                  watchdogFired ||
                  turnAbort.signal.aborted ||
                  ch.turnSeq !== turnToken ||
                  this.disposed
                ) {
                  return;
                }
                this.eventHost.emit(undefined, {
                  type: 'reply-delta',
                  channel,
                  turnId: pendingTurnId,
                  text: streamedText,
                  ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
                });
                if (canSpeculateTts && !speculativeFirstChunk) {
                  const firstSentence = extractFirstCompleteSentence(streamedText);
                  if (firstSentence) {
                    speculativeFirstChunk = {
                      text: firstSentence,
                      promise: this.synthesizeReplyAudio(firstSentence),
                    };
                  }
                }
              },
            })
          );
          if (
            routeRace.timedOut ||
            watchdogFired ||
            turnAbort.signal.aborted ||
            ch.turnSeq !== turnToken ||
            this.disposed
          ) {
            return this.buildWatchdogTimeoutResult(channel, source);
          }
          decision = routeRace.value;
        }
      }

      let dispatchedTask: HeySovraDispatchedTask | undefined = decision.dispatchedTask;
      const clientAction: HeySovraClientAction | undefined = decision.clientAction;
      let replyText = decision.reply;
      let finalIntent: HeySovraMessage['intent'] = decision.intent;

      if (decision.intent === 'steer_task' && decision.conversationId) {
        const steerer =
          this.conversationSteerer ??
          this.deps.steerConversation ??
          (this.runtimeCommandPorts.steerChat
            ? (req: { conversationId: string; promptText: string; hiddenContext?: string }) =>
                this.runtimeCommandPorts.steerChat!(
                  req.conversationId,
                  req.promptText,
                  req.hiddenContext
                )
            : null);
        const promptText = decision.agentPrompt?.trim() || text;
        if (!steerer) {
          finalIntent = 'clarify';
          replyText = 'Görev yönlendirme bağlantısı şu an hazır değil, birazdan tekrar dener misin?';
        } else {
          const steerRace = await raceWithWatchdog(
            steerer({
              conversationId: decision.conversationId,
              promptText,
              hiddenContext: this.buildAgentHiddenContext(),
            })
          );
          if (
            steerRace.timedOut ||
            watchdogFired ||
            turnAbort.signal.aborted ||
            ch.turnSeq !== turnToken ||
            this.disposed
          ) {
            return this.buildWatchdogTimeoutResult(channel, source);
          }
          const steered = steerRace.value;
          if (steered.ok) {
            const existingTracked = this.trackedTasks.find(
              (t) => t.conversationId === decision.conversationId
            );
            const meta =
              existingTracked ??
              (this.deps.resolveConversationMeta
                ? await this.deps
                    .resolveConversationMeta(decision.conversationId)
                    .catch(() => null)
                : null);
            const projectId = decision.projectId ?? meta?.projectId ?? '';
            const projectName = decision.projectName ?? meta?.projectName ?? 'Proje';
            const taskId = existingTracked?.taskId ?? meta?.taskId ?? '';
            const taskTitle = decision.taskTitle ?? meta?.taskTitle ?? 'Görev';
            const provider = existingTracked?.provider ?? meta?.provider ?? DEFAULT_PROVIDER_ID;

            dispatchedTask = {
              projectId,
              projectName,
              taskId,
              conversationId: decision.conversationId,
              taskTitle,
              agentPrompt: promptText,
              provider,
              actionKind: 'steered',
            };
            this.upsertTrackedTask({
              conversationId: decision.conversationId,
              taskId,
              projectId,
              projectName,
              taskTitle,
              agentPrompt: promptText,
              provider,
              channel,
              heySovraConversationId: conv.id,
              status: 'running',
              dispatchedAt: this.now(),
              completedAt: null,
              lastAssistantText: existingTracked?.lastAssistantText ?? null,
              announcedTurnKey: null,
            });
            await this.persistTrackedTasks().catch(() => {});
          } else {
            finalIntent = 'clarify';
            replyText = `Görevi güncellerken sorun oluştu: ${steered.error}`;
          }
        }
      } else if (decision.intent === 'create_project' && decision.newProjectName) {
        const creator = this.localProjectCreator ?? this.deps.createLocalProject;
        if (!creator) {
          finalIntent = 'clarify';
          replyText = 'Yeni proje oluşturma servisi şu an hazır değil.';
        } else {
          const createRace = await raceWithWatchdog(creator({ name: decision.newProjectName }));
          if (
            createRace.timedOut ||
            watchdogFired ||
            turnAbort.signal.aborted ||
            ch.turnSeq !== turnToken ||
            this.disposed
          ) {
            return this.buildWatchdogTimeoutResult(channel, source);
          }
          const createdRes = createRace.value;
          if (!createdRes.ok) {
            finalIntent = 'clarify';
            replyText = `${decision.newProjectName} projesini oluştururken sorun yaşadım: ${createdRes.error}`;
          } else {
            const targetProject = createdRes.project;
            this.cachedProjects = null;
            this.syncDaemonHotwords([...projects, targetProject]);
            if (decision.agentPrompt?.trim()) {
              const provider =
                decision.provider?.trim() ||
                input.preferredProvider?.trim() ||
                this.settings.dispatchProvider?.trim() ||
                (await this.deps.resolveDefaultProvider?.().catch(() => DEFAULT_PROVIDER_ID)) ||
                DEFAULT_PROVIDER_ID;
              const availableAgents = this.deps.listDispatchAgents?.() ?? [];
              const rawModel =
                decision.model?.trim() ||
                (this.settings.dispatchProvider && this.settings.dispatchProvider !== provider
                  ? null
                  : this.settings.dispatchModel);
              const { model, effort } = resolveEffectiveDispatchModel(
                provider,
                rawModel,
                decision.effort?.trim() || this.settings.dispatchEffort,
                availableAgents
              );
              const permissionMode =
                decision.permissionMode ?? this.settings.dispatchPermissionMode ?? undefined;
              const permissionDefaults = permissionMode
                ? resolveDefaultPermissionForProvider(provider, permissionMode)
                : undefined;
              const dispatchRace = await raceWithWatchdog(
                this.dispatchTaskToProject({
                  project: targetProject,
                  taskTitle: decision.taskTitle ?? decision.agentPrompt.slice(0, 80),
                  agentPrompt: decision.agentPrompt,
                  provider,
                  model,
                  effort,
                  modeId: permissionDefaults?.modeId,
                  autoApprove: permissionDefaults?.autoApprove,
                  permissionMode,
                  signal: turnAbort.signal,
                })
              );
              if (
                dispatchRace.timedOut ||
                watchdogFired ||
                turnAbort.signal.aborted ||
                ch.turnSeq !== turnToken ||
                this.disposed
              ) {
                return this.buildWatchdogTimeoutResult(channel, source);
              }
              const dispatched = dispatchRace.value;
              if (dispatched.ok) {
                dispatchedTask = {
                  ...dispatched.task,
                  actionKind: 'created_project',
                };
                if (decision.useAgentTeam) {
                  await this.commandHub.registerAgentTeamForTask({
                    conversationId: dispatched.task.conversationId,
                    projectId: dispatched.task.projectId,
                    taskId: dispatched.task.taskId,
                    conductorProviderId: provider,
                    conductorModel: model ?? null,
                    presetId: decision.teamPresetId,
                  });
                }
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
                this.kickoffAutonomousConversation(
                  dispatched.task.conversationId,
                  dispatched.task.taskId
                );
              } else {
                replyText = `${targetProject.name} projesini oluşturdum ancak ilk görevi açarken sorun yaşadım: ${dispatched.error}`;
              }
            } else {
              dispatchedTask = {
                projectId: targetProject.id,
                projectName: targetProject.name,
                taskId: '',
                conversationId: '',
                taskTitle: 'Yeni proje hazır',
                agentPrompt: '',
                provider: DEFAULT_PROVIDER_ID,
                actionKind: 'created_project',
              };
            }
          }
        }
      } else if (decision.intent === 'dispatch_project_task' && !dispatchedTask && decision.projectId) {
        const targetProject = projects.find((p) => p.id === decision.projectId);
        if (targetProject) {
          const provider =
            decision.provider?.trim() ||
            input.preferredProvider?.trim() ||
            this.settings.dispatchProvider?.trim() ||
            (await this.deps.resolveDefaultProvider?.().catch(() => DEFAULT_PROVIDER_ID)) ||
            DEFAULT_PROVIDER_ID;
          const availableAgents = this.deps.listDispatchAgents?.() ?? [];
          const rawModel =
            decision.model?.trim() ||
            (this.settings.dispatchProvider && this.settings.dispatchProvider !== provider
              ? null
              : this.settings.dispatchModel);
          const { model, effort } = resolveEffectiveDispatchModel(
            provider,
            rawModel,
            decision.effort?.trim() || this.settings.dispatchEffort,
            availableAgents
          );
          const permissionMode =
            decision.permissionMode ?? this.settings.dispatchPermissionMode ?? undefined;
          const permissionDefaults = permissionMode
            ? resolveDefaultPermissionForProvider(provider, permissionMode)
            : undefined;
          if (watchdogFired || turnAbort.signal.aborted || ch.turnSeq !== turnToken || this.disposed) {
            return this.buildWatchdogTimeoutResult(channel, source);
          }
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
              signal: turnAbort.signal,
            })
          );
          if (
            dispatchRace.timedOut ||
            watchdogFired ||
            turnAbort.signal.aborted ||
            ch.turnSeq !== turnToken ||
            this.disposed
          ) {
            return this.buildWatchdogTimeoutResult(channel, source);
          }
          const dispatched = dispatchRace.value;
          if (dispatched.ok) {
            dispatchedTask = dispatched.task;
            if (decision.useAgentTeam) {
              await this.commandHub.registerAgentTeamForTask({
                conversationId: dispatched.task.conversationId,
                projectId: dispatched.task.projectId,
                taskId: dispatched.task.taskId,
                conductorProviderId: provider,
                conductorModel: model ?? null,
                presetId: decision.teamPresetId,
              });
            }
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
            this.kickoffAutonomousConversation(
              dispatched.task.conversationId,
              dispatched.task.taskId
            );
          } else {
            finalIntent = 'clarify';
            replyText = `${targetProject.name} projesinde görevi açarken sorun yaşadım: ${dispatched.error}`;
          }
        }
      }

      const sessionEnded = finalIntent === 'end_conversation';
      let audioBase64: string | undefined;
      let audioMimeType: string | undefined;

      if (wantAudio && !tvRemoteQuiet && replyText.trim() && needsInlineAudio) {
        this.setListeningState(channel, 'speaking');
        this.emitState(channel);
        const ttsRace = await raceWithWatchdog(this.synthesizeReplyAudio(replyText));
        if (ttsRace.timedOut || watchdogFired || turnAbort.signal.aborted || this.disposed) {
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
        id: pendingTurnId,
        role: 'assistant',
        text: replyText,
        createdAt: assistantTimestamp,
        source,
        intent: finalIntent,
        ...(dispatchedTask ? { dispatchedTask } : {}),
        ...(clientAction ? { clientAction } : {}),
      };

      conv.messages = [...conv.messages, persistedAssistantMessage].slice(-MAX_STORED_MESSAGES);
      conv.updatedAt = assistantTimestamp;
      if (sessionEnded) {
        this.startFreshConversationUnlocked(channel);
        this.channels[channel].userResetAt = assistantTimestamp;
        this.deps.router.resetSession?.(channel);
        this.clearListenWatchdog(channel);
        this.releaseWakeLeaseIfOwner(channel);
      }
      ch.busy = false;
      this.setListeningState(channel, this.idleStateFor(channel));
      this.clearBusyWatchdog(channel);
      await prePersistPromise;
      await this.persistChannelConversations(channel);

      const liveAssistantMessage: HeySovraMessage = {
        ...persistedAssistantMessage,
        ...(audioBase64 ? { audioBase64 } : {}),
        ...(audioMimeType ? { audioMimeType } : {}),
      };

      const state = this.buildState(channel);
      const turnId = persistedAssistantMessage.id;
      const pendingConfirmation = this.safetyGate.getPending(channel);
      // Mac'te sesli konuşma sohbet gibi sürer: her sesli cevaptan sonra (saat gibi) bir tur daha
      // dinlenir; kullanıcı konuşmazsa balon kendiliğinden kapanır.
      const desktopConversationMode =
        channel === 'desktop' && this.settings.autoRelistenOnClarify !== false;
      const autoRelisten = Boolean(
        isVoiceOrigin &&
          !sessionEnded &&
          (desktopConversationMode ||
            (this.settings.autoRelistenOnClarify !== false &&
              (finalIntent === 'clarify' || Boolean(pendingConfirmation))) ||
            tvRemoteTurn)
      );
      this.eventHost.emit(undefined, {
        type: dispatchedTask ? 'task-dispatched' : 'reply',
        channel,
        state,
        message: liveAssistantMessage,
        messageId: persistedAssistantMessage.id,
        turnId,
        ...(dispatchedTask ? { dispatchedTask } : {}),
        ...(sessionEnded ? { sessionEnded: true } : {}),
        ...(autoRelisten ? { autoRelisten: true } : {}),
        ...(tvRemoteQuiet ? { remoteMode: true } : {}),
        ...(clientAction ? { clientAction } : {}),
        ...(this.desktopOverlayActive(channel) ? { overlayActive: true } : {}),
      });

      // Etkileşimli masaüstü/mobil çağrılarda metni anında teslim et; TTS arka planda `audio` olayıyla (cümle cümle) gelir.
      if (wantAudio && !tvRemoteQuiet && replyText.trim() && !needsInlineAudio) {
        const messageId = persistedAssistantMessage.id;
        void this.synthesizeAndEmitBackgroundAudio(channel, messageId, replyText, {
          turnId,
          sessionEnded,
          autoRelisten,
          ...(speculativeFirstChunk ? { speculativeFirstChunk } : {}),
        });
      }

      return {
        message: liveAssistantMessage,
        state,
        ...(sessionEnded ? { sessionEnded: true } : {}),
        ...(autoRelisten ? { autoRelisten: true } : {}),
        ...(tvRemoteQuiet ? { remoteMode: true } : {}),
        ...(clientAction ? { clientAction } : {}),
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
      await prePersistPromise;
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

  private kickoffAutonomousConversation(conversationId: string, taskId?: string): void {
    const starter = this.dispatchedConversationStarter ?? this.deps.startDispatchedConversation;
    if (!starter || this.disposed) return;

    void starter(conversationId, taskId).catch(async (error) => {
      if (this.disposed) return;
      const errMsg = error instanceof Error ? error.message : String(error);
      this.deps.logger?.warn('Hey Sovra otonom sohbet başlatılamadı', {
        conversationId,
        error: errMsg,
      });
      const tracked = this.trackedTasks.find((t) => t.conversationId === conversationId);
      if (tracked && tracked.status === 'running') {
        const failureMessage = `Otonom ajan başlatılırken sorun oluştu: ${errMsg}`.slice(0, 6_000);
        await this.handleAgentEvent({
          type: 'error',
          projectId: tracked.projectId,
          taskId: tracked.taskId,
          conversationId,
          providerId: tracked.provider,
          timestamp: this.now(),
          payload: { message: failureMessage },
        }).catch(async () => {
          tracked.status = 'error';
          tracked.completedAt = this.now();
          tracked.lastAssistantText = failureMessage;
          await this.persistTrackedTasks().catch(() => {});
        });
      }
    });
  }

  private buildAgentHiddenContext(): string {
    return buildHeySovraAgentHiddenContext({
      atlasAccessEnabled: this.settings.atlasAccessEnabled,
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
    signal?: AbortSignal;
  }): Promise<
    { ok: true; task: HeySovraDispatchedTask } | { ok: false; error: string }
  > {
    if (input.signal?.aborted) {
      return { ok: false, error: 'Yanıt süresi aşıldı.' };
    }
    const taskId = randomUUID();
    const conversationId = randomUUID();
    const agentHiddenContext = this.buildAgentHiddenContext();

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
          initialQueue: [
            {
              text: input.agentPrompt,
              hiddenContext: agentHiddenContext,
            },
          ],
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
    const normalizedRef = normalizeBaseRefToGitBranchRef(input.project.baseRef);
    if (normalizedRef) {
      attempts.push({
        version: '2',
        git: {
          kind: 'create-branch',
          branchName: buildWorktreeBranchName(input.taskTitle),
          fromBranch: normalizedRef,
        },
        workspace: { kind: 'new-worktree' },
      });
      // Uzak takip dalı mevcut değilse yerel aynı isimli dalı yedek dene.
      if (normalizedRef.type === 'remote') {
        attempts.push({
          version: '2',
          git: {
            kind: 'create-branch',
            branchName: buildWorktreeBranchName(input.taskTitle),
            fromBranch: { type: 'local', branch: normalizedRef.branch },
          },
          workspace: { kind: 'new-worktree' },
        });
      }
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
      if (input.signal?.aborted) {
        return { ok: false, error: 'Yanıt süresi aşıldı.' };
      }
      const result = await this.deps.taskService.createTask(makeParams(workspaceConfig));
      if (input.signal?.aborted) {
        return { ok: false, error: 'Yanıt süresi aşıldı.' };
      }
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
    hotwords: readonly string[],
    customWords: readonly string[] = [],
    signal?: AbortSignal
  ): Promise<string> {
    const chunks = splitPcm16Base64Chunks(pcm16Base64);
    if (chunks.length === 0) return '';

    const normalizeTranscript = (raw: string): string =>
      applyCustomWords(applyTechPhoneticFixes(raw), customWords).trim();

    const extractVoiceError = (error: VoiceError, fallback: string): string =>
      'message' in error && typeof error.message === 'string' && error.message.trim()
        ? error.message.trim()
        : fallback;

    const stt = this.deps.voice.streamingStt;
    if (stt) {
      const started = await stt.startSession({ hotwords, ...(signal ? { signal } : {}) });
      if (!started.success) {
        this.channels[channel].lastError = extractVoiceError(
          started.error,
          'Ses tanıma başlatılamadı.'
        );
        return '';
      }
      const sessionId = started.data.sessionId;
      try {
        for (const chunk of chunks) {
          if (signal?.aborted) {
            await stt.cancelSession(sessionId).catch(() => {});
            return '';
          }
          const pushed = await stt.pushChunk({
            sessionId,
            pcm16Base64: chunk,
            sampleRate,
            ...(signal ? { signal } : {}),
          });
          if (!pushed.success) {
            this.channels[channel].lastError = extractVoiceError(
              pushed.error,
              'Ses parçası çözümlenemedi.'
            );
            await stt.cancelSession(sessionId).catch(() => {});
            return '';
          }
        }
        const finished = await stt.finishSession(sessionId, signal);
        if (!finished.success) {
          this.channels[channel].lastError = extractVoiceError(
            finished.error,
            'Ses tanıma tamamlanamadı.'
          );
          return '';
        }
        return normalizeTranscript(finished.data.text);
      } catch (error) {
        this.channels[channel].lastError =
          error instanceof Error ? error.message : 'Ses tanıma sırasında hata oluştu.';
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
      if (!started.success) {
        this.channels[channel].lastError = extractVoiceError(
          started.error,
          'Ses tanıma başlatılamadı.'
        );
        return '';
      }
      const sessionId = started.data.sessionId;
      try {
        for (const chunk of chunks) {
          if (signal?.aborted) {
            await this.deps.voice.cancelDictationStream?.(sessionId).catch(() => {});
            return '';
          }
          const pushed = await this.deps.voice.pushDictationChunk({
            sessionId,
            pcm16Base64: chunk,
            sampleRate,
          });
          if (!pushed.success) {
            this.channels[channel].lastError = extractVoiceError(
              pushed.error,
              'Ses parçası çözümlenemedi.'
            );
            await this.deps.voice.cancelDictationStream?.(sessionId).catch(() => {});
            return '';
          }
        }
        const finished = await this.deps.voice.finishDictationStream(sessionId);
        if (!finished.success) {
          this.channels[channel].lastError = extractVoiceError(
            finished.error,
            'Ses tanıma tamamlanamadı.'
          );
          return '';
        }
        return normalizeTranscript(finished.data.text);
      } catch (error) {
        this.channels[channel].lastError =
          error instanceof Error ? error.message : 'Ses tanıma sırasında hata oluştu.';
        await this.deps.voice.cancelDictationStream?.(sessionId).catch(() => {});
        return '';
      }
    }

    return '';
  }

  /**
   * Konuşma tek yerde açılır: Sovra ana penceresi ekranda ve öndeyse uygulama içi baloncuk,
   * değilse sağ üst köşedeki mini pencere. Seçilmeyen yüzey kapatılır.
   */
  private presentWakeSurface(
    channel: HeySovraChannel,
    options: { focus: boolean }
  ): 'overlay' | 'dock' {
    const showOverlay = this.deps.showOverlayWindow;
    const mainOnScreen = this.deps.isMainWindowOnScreen?.() === true;
    if (channel === 'desktop' && showOverlay && !mainOnScreen) {
      showOverlay(options);
      return 'overlay';
    }
    if (this.deps.isOverlayWindowVisible?.()) {
      this.deps.hideOverlayWindow?.();
    }
    if (!mainOnScreen) {
      this.deps.showMainWindow?.();
    }
    return 'dock';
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
