import type { PrefixTranscriptTurn } from '@orkestra/chat-ui';
import {
  stripLeakedSystemMessages,
  type TranscriptTurn,
} from '@orkestra/core/runtimes/acp/api/client';

/**
 * Masaüstü ACP sohbetleri için anlık (0 ms) bellek + kalıcı IndexedDB transkript önbelleği.
 *
 * Sohbete tıklandığında CLI/SSH `attach` + `loadHistory` yanıtını beklemeden kayıtlı
 * mesajları anında ekrana çizer; canlı oturum arkada sessizce bağlanıp güncel veriyi eşitler.
 */

const DB_NAME = 'sovra-desktop-transcripts-v1';
const STORE_NAME = 'transcripts';
const PREFIX_KEY_PREFIX = '__prefix__:';
const MAX_CACHED_CONVERSATIONS = 250;
const MAX_CACHED_PREFIX_CONVERSATIONS = 150;
const MAX_TURNS_PER_CONVERSATION = 120;

type CachedTranscriptRecord = {
  conversationId: string;
  turns: TranscriptTurn[];
  savedAt: number;
};

type CachedPrefixRecord = {
  conversationId: string;
  turns: PrefixTranscriptTurn[];
  savedAt: number;
};

function sanitizeCachedTurns<T extends { items: readonly unknown[] }>(turns: readonly T[]): T[] {
  let changed = false;
  const cleaned = turns.map((turn) => {
    if (!turn || !Array.isArray(turn.items)) return turn;
    let itemsChanged = false;
    const nextItems: unknown[] = [];
    for (const item of turn.items) {
      if (
        item &&
        typeof item === 'object' &&
        (item as { kind?: unknown }).kind === 'message' &&
        (item as { role?: unknown }).role === 'assistant' &&
        typeof (item as { text?: unknown }).text === 'string'
      ) {
        const raw = (item as { text: string; artifacts?: unknown[] }).text;
        const nextText = stripLeakedSystemMessages(raw);
        if (nextText !== raw) {
          itemsChanged = true;
          const hasArtifacts =
            Array.isArray((item as { artifacts?: unknown[] }).artifacts) &&
            ((item as { artifacts?: unknown[] }).artifacts?.length ?? 0) > 0;
          if (!nextText.trim() && !hasArtifacts) continue;
          nextItems.push({ ...item, text: nextText });
          continue;
        }
      }
      nextItems.push(item);
    }
    if (!itemsChanged) return turn;
    changed = true;
    return { ...turn, items: nextItems };
  });
  return changed ? cleaned : (turns as T[]);
}

const memoryCache = new Map<string, CachedTranscriptRecord>();
const prefixMemoryCache = new Map<string, CachedPrefixRecord>();
let dbPromise: Promise<IDBDatabase | null> | null = null;
let prewarmStarted = false;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'conversationId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

/** Uygulama açılışında tüm kayıtlı sohbet önbelleğini arka planda RAM'e ısıtır (~5 ms). */
export function prewarmDesktopTranscriptCache(): void {
  if (prewarmStarted || typeof indexedDB === 'undefined') return;
  prewarmStarted = true;
  void openDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = req.result as Array<CachedTranscriptRecord | CachedPrefixRecord> | undefined;
        if (!Array.isArray(rows)) return;
        rows.sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0));
        let regularCount = 0;
        let prefixCount = 0;
        for (const row of rows) {
          if (
            !row ||
            typeof row.conversationId !== 'string' ||
            !Array.isArray(row.turns) ||
            row.turns.length === 0
          ) {
            continue;
          }
          if (row.conversationId.startsWith(PREFIX_KEY_PREFIX)) {
            if (prefixCount >= MAX_CACHED_PREFIX_CONVERSATIONS) continue;
            const convId = row.conversationId.slice(PREFIX_KEY_PREFIX.length);
            if (convId && !prefixMemoryCache.has(convId)) {
              prefixMemoryCache.set(convId, {
                conversationId: convId,
                turns: sanitizeCachedTurns(row.turns as PrefixTranscriptTurn[]),
                savedAt: row.savedAt ?? 0,
              });
              prefixCount += 1;
            }
          } else {
            if (regularCount >= MAX_CACHED_CONVERSATIONS) continue;
            if (!memoryCache.has(row.conversationId)) {
              const rec = row as CachedTranscriptRecord;
              memoryCache.set(row.conversationId, {
                ...rec,
                turns: sanitizeCachedTurns(rec.turns),
              });
              regularCount += 1;
            }
          }
        }
      };
    } catch {
      // IndexedDB okunamazsa sessizce canlı yüklemeye devam edilir.
    }
  });
}

// Tarayıcı/Electron ortamında modül yüklendiği anda önbelleği ısıt.
if (typeof window !== 'undefined' && typeof indexedDB !== 'undefined') {
  prewarmDesktopTranscriptCache();
}

export function getCachedTranscriptSync(conversationId: string): TranscriptTurn[] | null {
  const entry = memoryCache.get(conversationId);
  if (!entry || entry.turns.length === 0) return null;
  return entry.turns;
}

export async function loadCachedTranscript(
  conversationId: string
): Promise<TranscriptTurn[] | null> {
  const syncHit = getCachedTranscriptSync(conversationId);
  if (syncHit) return syncHit;
  const db = await openDb();
  if (!db) return null;
  return await new Promise<TranscriptTurn[] | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(conversationId);
      req.onsuccess = () => {
        const row = req.result as CachedTranscriptRecord | undefined;
        if (row && Array.isArray(row.turns) && row.turns.length > 0) {
          const cleanTurns = sanitizeCachedTurns(row.turns);
          memoryCache.set(conversationId, { ...row, turns: cleanTurns });
          resolve(cleanTurns);
          return;
        }
        resolve(null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function sanitizeTurnsForStorage(turns: readonly TranscriptTurn[]): TranscriptTurn[] {
  const trimmed =
    turns.length > MAX_TURNS_PER_CONVERSATION
      ? turns.slice(turns.length - MAX_TURNS_PER_CONVERSATION)
      : [...turns];
  // MobX / Solid proxy sarmalayıcılarını temizle; IndexedDB structuredClone hatasını önler.
  try {
    return sanitizeCachedTurns(JSON.parse(JSON.stringify(trimmed)) as TranscriptTurn[]);
  } catch {
    return [];
  }
}

export function saveCachedTranscript(
  conversationId: string,
  turns: readonly TranscriptTurn[]
): void {
  if (!conversationId || turns.length === 0) return;
  const clean = sanitizeTurnsForStorage(turns);
  if (clean.length === 0) return;
  const record: CachedTranscriptRecord = {
    conversationId,
    turns: clean,
    savedAt: Date.now(),
  };
  memoryCache.delete(conversationId);
  memoryCache.set(conversationId, record);
  while (memoryCache.size > MAX_CACHED_CONVERSATIONS) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey) memoryCache.delete(oldestKey);
    else break;
  }

  void openDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(record);
      // Nadiren eski kayıtları temizle
      if (memoryCache.size >= MAX_CACHED_CONVERSATIONS) {
        const keysReq = store.getAllKeys();
        keysReq.onsuccess = () => {
          const keys = keysReq.result as string[] | undefined;
          if (!Array.isArray(keys)) return;
          const regularKeys = keys.filter((key) => !key.startsWith(PREFIX_KEY_PREFIX));
          if (regularKeys.length <= MAX_CACHED_CONVERSATIONS + 20) return;
          for (const key of regularKeys) {
            if (!memoryCache.has(key)) {
              try {
                store.delete(key);
              } catch {
                // yoksay
              }
            }
          }
        };
      }
    } catch {
      // Depolama doluysa sessizce yoksay.
    }
  });
}

function prefixStorageKey(conversationId: string): string {
  return `${PREFIX_KEY_PREFIX}${conversationId}`;
}

function sanitizePrefixTurnsForStorage(
  turns: readonly PrefixTranscriptTurn[]
): PrefixTranscriptTurn[] {
  const trimmed =
    turns.length > MAX_TURNS_PER_CONVERSATION
      ? turns.slice(turns.length - MAX_TURNS_PER_CONVERSATION)
      : [...turns];
  try {
    return sanitizeCachedTurns(JSON.parse(JSON.stringify(trimmed)) as PrefixTranscriptTurn[]);
  } catch {
    return [];
  }
}

export function getCachedPrefixTurnsSync(conversationId: string): PrefixTranscriptTurn[] | null {
  const entry = prefixMemoryCache.get(conversationId);
  if (!entry || entry.turns.length === 0) return null;
  return entry.turns;
}

export async function loadCachedPrefixTurns(
  conversationId: string
): Promise<PrefixTranscriptTurn[] | null> {
  const syncHit = getCachedPrefixTurnsSync(conversationId);
  if (syncHit) return syncHit;
  const db = await openDb();
  if (!db) return null;
  return await new Promise<PrefixTranscriptTurn[] | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(prefixStorageKey(conversationId));
      req.onsuccess = () => {
        const row = req.result as CachedPrefixRecord | undefined;
        if (row && Array.isArray(row.turns) && row.turns.length > 0) {
          const cleanTurns = sanitizeCachedTurns(row.turns);
          prefixMemoryCache.set(conversationId, {
            conversationId,
            turns: cleanTurns,
            savedAt: row.savedAt ?? Date.now(),
          });
          resolve(cleanTurns);
          return;
        }
        resolve(null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function saveCachedPrefixTurns(
  conversationId: string,
  turns: readonly PrefixTranscriptTurn[]
): void {
  if (!conversationId || turns.length === 0) return;
  const clean = sanitizePrefixTurnsForStorage(turns);
  if (clean.length === 0) return;
  const now = Date.now();
  prefixMemoryCache.delete(conversationId);
  prefixMemoryCache.set(conversationId, {
    conversationId,
    turns: clean,
    savedAt: now,
  });
  while (prefixMemoryCache.size > MAX_CACHED_PREFIX_CONVERSATIONS) {
    const oldestKey = prefixMemoryCache.keys().next().value;
    if (oldestKey) prefixMemoryCache.delete(oldestKey);
    else break;
  }

  void openDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({
        conversationId: prefixStorageKey(conversationId),
        turns: clean,
        savedAt: now,
      });
      if (prefixMemoryCache.size >= MAX_CACHED_PREFIX_CONVERSATIONS) {
        const keysReq = store.getAllKeys();
        keysReq.onsuccess = () => {
          const keys = keysReq.result as string[] | undefined;
          if (!Array.isArray(keys)) return;
          const prefixKeys = keys.filter((key) => key.startsWith(PREFIX_KEY_PREFIX));
          if (prefixKeys.length <= MAX_CACHED_PREFIX_CONVERSATIONS + 20) return;
          for (const key of prefixKeys) {
            const convId = key.slice(PREFIX_KEY_PREFIX.length);
            if (!prefixMemoryCache.has(convId)) {
              try {
                store.delete(key);
              } catch {
                // yoksay
              }
            }
          }
        };
      }
    } catch {
      // Depolama doluysa sessizce yoksay.
    }
  });
}

export function clearDesktopTranscriptMemoryCacheForTest(): void {
  memoryCache.clear();
  prefixMemoryCache.clear();
}
