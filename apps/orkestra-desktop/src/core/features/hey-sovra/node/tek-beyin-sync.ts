import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type { Logger } from '@orkestra/shared/logger';
import {
  HEY_SOVRA_CONVERSATION_TTL_MS,
  heySovraSyncSnapshotSchema,
  type HeySovraChannel,
  type HeySovraMessage,
  type HeySovraSyncConversation,
  type HeySovraSyncSnapshot,
  type HeySovraSyncTrackedTask,
} from '@core/features/hey-sovra/api/contract';

export const TEK_BEYIN_SNAPSHOT_FILENAME = 'hey-sovra-tek-beyin.json';
const MAX_SYNC_CONVERSATIONS = 30;
const MAX_SYNC_MESSAGES = 60;
const MAX_SYNC_TRACKED_TASKS = 20;
const DEFAULT_CONVERSATION_TITLE = 'Yeni konuşma';

export type TekBeyinSyncPort = {
  readSnapshot(): Promise<HeySovraSyncSnapshot | null>;
  writeSnapshot(snapshot: HeySovraSyncSnapshot): Promise<void>;
};

export type TekBeyinSyncStoreOptions = {
  /** Birincil dosya yolu veya `userData` dizini (mutlak yol). */
  userDataDir: string;
  /** İsteğe bağlı doğrudan birincil dosya yolu (verilirse `userDataDir` yerine kullanılır). */
  primaryFilePath?: string;
  /** İsteğe bağlı Atlas ayna dosya yolu (null verilirse otomatik algılama kapatılır). */
  atlasMirrorPath?: string | null;
  /** Testler için ev dizini geçersiz kılma. */
  homeDir?: string;
  /** Testler için ortam değişkenleri. */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  logger?: Pick<Logger, 'warn' | 'debug'>;
};

function stripAudioFromMessage(message: HeySovraMessage): HeySovraMessage {
  const { audioBase64: _a, audioMimeType: _m, ...clean } = message;
  return clean;
}

function sanitizeSyncConversation(
  conv: HeySovraSyncConversation,
  cutoff: number
): HeySovraSyncConversation | null {
  const id = conv.id.trim();
  if (!id) return null;
  const messages = conv.messages
    .filter((m) => Number.isFinite(m.createdAt) && m.createdAt >= cutoff)
    .map(stripAudioFromMessage)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-MAX_SYNC_MESSAGES);
  if (messages.length === 0 && conv.updatedAt < cutoff) {
    return null;
  }
  const latestMsgAt = messages[messages.length - 1]?.createdAt ?? conv.updatedAt;
  const updatedAt = Math.max(conv.updatedAt, latestMsgAt);
  if (updatedAt < cutoff) return null;
  const createdAt = Math.min(conv.createdAt, messages[0]?.createdAt ?? conv.createdAt);
  return {
    id,
    title: conv.title.trim() || DEFAULT_CONVERSATION_TITLE,
    createdAt,
    updatedAt,
    messages,
  };
}

function mergeConversationLists(
  local: readonly HeySovraSyncConversation[],
  incoming: readonly HeySovraSyncConversation[],
  cutoff: number
): HeySovraSyncConversation[] {
  const byId = new Map<string, HeySovraSyncConversation>();

  const ingest = (raw: HeySovraSyncConversation) => {
    const clean = sanitizeSyncConversation(raw, cutoff);
    if (!clean) return;
    const existing = byId.get(clean.id);
    if (!existing) {
      byId.set(clean.id, clean);
      return;
    }

    // Mesajları kimlik bazlı birleştir (monoton zaman damgasına göre sıralı, ses baytsız).
    const msgMap = new Map<string, HeySovraMessage>();
    for (const msg of existing.messages) {
      msgMap.set(msg.id, msg);
    }
    for (const msg of clean.messages) {
      const prev = msgMap.get(msg.id);
      if (!prev || msg.createdAt >= prev.createdAt) {
        msgMap.set(msg.id, msg);
      }
    }
    const mergedMessages = [...msgMap.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-MAX_SYNC_MESSAGES);

    const existingIsNewer = existing.updatedAt >= clean.updatedAt;
    const preferredTitle = existingIsNewer
      ? existing.title !== DEFAULT_CONVERSATION_TITLE
        ? existing.title
        : clean.title
      : clean.title !== DEFAULT_CONVERSATION_TITLE
        ? clean.title
        : existing.title;

    const latestMsgAt = mergedMessages[mergedMessages.length - 1]?.createdAt ?? 0;
    byId.set(clean.id, {
      id: clean.id,
      title: preferredTitle || DEFAULT_CONVERSATION_TITLE,
      createdAt: Math.min(existing.createdAt, clean.createdAt),
      updatedAt: Math.max(existing.updatedAt, clean.updatedAt, latestMsgAt),
      messages: mergedMessages,
    });
  };

  for (const conv of local) ingest(conv);
  for (const conv of incoming) ingest(conv);

  return [...byId.values()]
    .filter((c) => c.messages.length > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
    .slice(0, MAX_SYNC_CONVERSATIONS);
}

function taskEffectiveTimestamp(task: HeySovraSyncTrackedTask): number {
  return Math.max(task.completedAt ?? 0, task.dispatchedAt);
}

function isTerminalTaskStatus(status: HeySovraSyncTrackedTask['status']): boolean {
  return status === 'completed' || status === 'error';
}

function mergeTrackedTasks(
  local: readonly HeySovraSyncTrackedTask[],
  incoming: readonly HeySovraSyncTrackedTask[],
  cutoff: number
): HeySovraSyncTrackedTask[] {
  const byConvId = new Map<string, HeySovraSyncTrackedTask>();

  const ingest = (task: HeySovraSyncTrackedTask) => {
    const convId = task.conversationId.trim();
    if (!convId) return;
    const ts = taskEffectiveTimestamp(task);
    if (ts < cutoff) return;

    const existing = byConvId.get(convId);
    if (!existing) {
      byConvId.set(convId, { ...task, conversationId: convId });
      return;
    }

    const existingTs = taskEffectiveTimestamp(existing);
    const incomingWins =
      ts > existingTs ||
      (ts === existingTs &&
        isTerminalTaskStatus(task.status) &&
        !isTerminalTaskStatus(existing.status));

    const winner = incomingWins ? task : existing;
    const loser = incomingWins ? existing : task;
    byConvId.set(convId, {
      ...winner,
      conversationId: convId,
      lastAssistantText: winner.lastAssistantText ?? loser.lastAssistantText,
      announcedTurnKey: winner.announcedTurnKey ?? loser.announcedTurnKey ?? null,
    });
  };

  for (const t of local) ingest(t);
  for (const t of incoming) ingest(t);

  return [...byConvId.values()]
    .sort((a, b) => b.dispatchedAt - a.dispatchedAt)
    .slice(0, MAX_SYNC_TRACKED_TASKS);
}

function pickActiveConversationId(
  channel: HeySovraChannel,
  local: HeySovraSyncSnapshot,
  incoming: HeySovraSyncSnapshot,
  mergedList: readonly HeySovraSyncConversation[]
): string {
  const localId = local.activeConversationIds[channel];
  const incomingId = incoming.activeConversationIds[channel];
  const localConv = local.conversations[channel].find((c) => c.id === localId);
  const incomingConv = incoming.conversations[channel].find((c) => c.id === incomingId);

  const localTs = localConv?.updatedAt ?? local.lastWakeAt?.[channel] ?? local.updatedAt;
  const incomingTs =
    incomingConv?.updatedAt ?? incoming.lastWakeAt?.[channel] ?? incoming.updatedAt;

  const preferred = incomingTs > localTs ? incomingId : localId;
  const fallback = incomingTs > localTs ? localId : incomingId;

  if (preferred && (mergedList.some((c) => c.id === preferred) || preferred === localId || preferred === incomingId)) {
    return preferred;
  }
  if (fallback && mergedList.some((c) => c.id === fallback)) {
    return fallback;
  }
  return mergedList[0]?.id ?? preferred ?? '';
}

function maxNullableTimestamp(a: number | null | undefined, b: number | null | undefined): number | null {
  const aValid = typeof a === 'number' && Number.isFinite(a) ? a : null;
  const bValid = typeof b === 'number' && Number.isFinite(b) ? b : null;
  if (aValid === null) return bValid;
  if (bValid === null) return aValid;
  return Math.max(aValid, bValid);
}

/**
 * Mac ve Huawei (veya Android failover) arasındaki Tek Beyin durumunu monoton zaman damgası
 * (LWW) ile güvenli biçimde birleştirir; sır ve ses baytı içermez.
 */
export function mergeSyncSnapshot(
  local: HeySovraSyncSnapshot,
  incoming: HeySovraSyncSnapshot,
  options?: { now?: number }
): HeySovraSyncSnapshot {
  const now = options?.now ?? Date.now();
  const cutoff = now - HEY_SOVRA_CONVERSATION_TTL_MS;

  const desktopConvs = mergeConversationLists(
    local.conversations.desktop,
    incoming.conversations.desktop,
    cutoff
  );
  const mobileConvs = mergeConversationLists(
    local.conversations.mobile,
    incoming.conversations.mobile,
    cutoff
  );
  const trackedTasks = mergeTrackedTasks(local.trackedTasks, incoming.trackedTasks, cutoff);

  const desktopActive = pickActiveConversationId('desktop', local, incoming, desktopConvs);
  const mobileActive = pickActiveConversationId('mobile', local, incoming, mobileConvs);

  const desktopWake = maxNullableTimestamp(local.lastWakeAt?.desktop, incoming.lastWakeAt?.desktop);
  const mobileWake = maxNullableTimestamp(local.lastWakeAt?.mobile, incoming.lastWakeAt?.mobile);

  return {
    version: 1,
    hostName: local.hostName || incoming.hostName || hostname(),
    updatedAt: Math.max(local.updatedAt, incoming.updatedAt),
    activeConversationIds: {
      desktop: desktopActive,
      mobile: mobileActive,
    },
    conversations: {
      desktop: desktopConvs,
      mobile: mobileConvs,
    },
    trackedTasks,
    lastWakeAt: {
      desktop: desktopWake,
      mobile: mobileWake,
    },
  };
}

/**
 * Ortam değişkeni veya mevcut Atlas dizininden (`~/Atlas/850-Atlas` ya da `~/projects/850-Atlas`)
 * isteğe bağlı Tek Beyin ayna dosya yolunu çözer.
 */
export function resolveTekBeyinAtlasMirrorPath(options?: {
  atlasMirrorPath?: string | null;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string | null {
  if (options?.atlasMirrorPath === null) return null;
  if (typeof options?.atlasMirrorPath === 'string' && options.atlasMirrorPath.trim()) {
    return options.atlasMirrorPath.trim();
  }

  const env = options?.env ?? process.env;
  const fromEnv = env.SOVRA_TEK_BEYIN_ATLAS_PATH?.trim();
  if (fromEnv) return fromEnv;

  const home = options?.homeDir ?? homedir();
  const candidates = [join(home, 'Atlas', '850-Atlas'), join(home, 'projects', '850-Atlas')];
  for (const dir of candidates) {
    if (existsSync(dir)) {
      return join(dir, TEK_BEYIN_SNAPSHOT_FILENAME);
    }
  }
  return null;
}

async function readSnapshotFile(filePath: string): Promise<HeySovraSyncSnapshot | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const validated = heySovraSyncSnapshotSchema.safeParse(parsed);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

async function writeSnapshotFileAtomic(
  filePath: string,
  snapshot: HeySovraSyncSnapshot
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(
    dir,
    `.${TEK_BEYIN_SNAPSHOT_FILENAME}.${process.pid}.${randomUUID()}.tmp`
  );
  const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
  try {
    await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

/**
 * Tek Beyin JSON snapshot'ını `userData` içinde atomik (geçici dosya + rename) olarak saklar
 * ve varsa Atlas ayna klasörüne de yansıtır. Hiçbir sır veya ses verisi yazmaz.
 */
export function createTekBeyinSyncStore(options: TekBeyinSyncStoreOptions): TekBeyinSyncPort {
  const primaryPath =
    options.primaryFilePath?.trim() || join(options.userDataDir, TEK_BEYIN_SNAPSHOT_FILENAME);
  const now = options.now ?? Date.now;
  const logger = options.logger;

  const resolveMirrorPath = (): string | null =>
    resolveTekBeyinAtlasMirrorPath({
      atlasMirrorPath: options.atlasMirrorPath,
      homeDir: options.homeDir,
      env: options.env,
    });

  let writeChain: Promise<void> = Promise.resolve();

  return {
    async readSnapshot(): Promise<HeySovraSyncSnapshot | null> {
      const mirrorPath = resolveMirrorPath();
      const [primary, mirror] = await Promise.all([
        readSnapshotFile(primaryPath),
        mirrorPath && mirrorPath !== primaryPath ? readSnapshotFile(mirrorPath) : Promise.resolve(null),
      ]);
      if (primary && mirror) {
        return mergeSyncSnapshot(primary, mirror, { now: now() });
      }
      return primary ?? mirror ?? null;
    },

    async writeSnapshot(snapshot: HeySovraSyncSnapshot): Promise<void> {
      const sanitized: HeySovraSyncSnapshot = {
        ...snapshot,
        conversations: {
          desktop: snapshot.conversations.desktop.slice(0, MAX_SYNC_CONVERSATIONS).map((c) => ({
            ...c,
            messages: c.messages.slice(-MAX_SYNC_MESSAGES).map(stripAudioFromMessage),
          })),
          mobile: snapshot.conversations.mobile.slice(0, MAX_SYNC_CONVERSATIONS).map((c) => ({
            ...c,
            messages: c.messages.slice(-MAX_SYNC_MESSAGES).map(stripAudioFromMessage),
          })),
        },
        trackedTasks: snapshot.trackedTasks.slice(0, MAX_SYNC_TRACKED_TASKS),
      };

      const job = writeChain.then(async () => {
        try {
          await writeSnapshotFileAtomic(primaryPath, sanitized);
        } catch (error) {
          logger?.warn('Tek Beyin birincil snapshot yazılamadı', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        const mirrorPath = resolveMirrorPath();
        if (mirrorPath && mirrorPath !== primaryPath) {
          try {
            await writeSnapshotFileAtomic(mirrorPath, sanitized);
          } catch (error) {
            logger?.debug('Tek Beyin Atlas aynasına yazılamadı', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      });
      writeChain = job.catch(() => {});
      return job;
    },
  };
}
