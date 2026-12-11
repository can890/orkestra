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
const MAX_MEMORY_CONVERSATIONS = 20;
const MAX_MEMORY_PREFIX_CONVERSATIONS = 12;
const MAX_PREWARM_CONVERSATIONS = 10;
const MAX_PREWARM_PREFIX_CONVERSATIONS = 6;
const PRUNE_WRITE_INTERVAL = 25;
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
let regularDbWriteCount = 0;
let prefixDbWriteCount = 0;

function isHeySovraOverlaySurface(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('surface') === 'hey-sovra-overlay';
  } catch {
    return false;
  }
}

function touchLru<V>(cache: Map<string, V>, key: string): V | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function setLru<V>(cache: Map<string, V>, key: string, value: V, maxSize: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
    else break;
  }
}

function pruneIndexedDbBucket(
  store: IDBObjectStore,
  isPrefix: boolean,
  maxPersisted: number
): void {
  const keysReq = store.getAllKeys();
  keysReq.onsuccess = () => {
    const keys = keysReq.result as string[] | undefined;
    if (!Array.isArray(keys)) return;
    const bucketKeys = keys.filter((key) =>
      isPrefix ? key.startsWith(PREFIX_KEY_PREFIX) : !key.startsWith(PREFIX_KEY_PREFIX)
    );
    if (bucketKeys.length <= maxPersisted + 20) return;

    const entries: Array<{ key: string; savedAt: number }> = [];
    const cursorReq = store.openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        const key = String(cursor.key);
        const matchesBucket = isPrefix
          ? key.startsWith(PREFIX_KEY_PREFIX)
          : !key.startsWith(PREFIX_KEY_PREFIX);
        if (matchesBucket) {
          const val = cursor.value as { savedAt?: number } | undefined;
          entries.push({ key, savedAt: val?.savedAt ?? 0 });
        }
        cursor.continue();
        return;
      }
      if (entries.length <= maxPersisted) return;
      entries.sort((a, b) => b.savedAt - a.savedAt);
      for (const stale of entries.slice(maxPersisted)) {
        try {
          store.delete(stale.key);
        } catch {
          // yoksay
        }
      }
    };
  };
}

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

/** İsteğe bağlı olarak en son birkaç sohbet önbelleğini arka planda sınırlı RAM LRU'suna ısıtır. */
export function prewarmDesktopTranscriptCache(): void {
  if (prewarmStarted || typeof indexedDB === 'undefined' || isHeySovraOverlaySurface()) return;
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
        const recentRegular: CachedTranscriptRecord[] = [];
        const recentPrefix: CachedPrefixRecord[] = [];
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
            if (recentPrefix.length >= MAX_PREWARM_PREFIX_CONVERSATIONS) continue;
            const convId = row.conversationId.slice(PREFIX_KEY_PREFIX.length);
            if (convId && !prefixMemoryCache.has(convId)) {
              recentPrefix.push({
                conversationId: convId,
                turns: sanitizeCachedTurns(row.turns as PrefixTranscriptTurn[]),
                savedAt: row.savedAt ?? 0,
              });
            }
          } else {
            if (recentRegular.length >= MAX_PREWARM_CONVERSATIONS) continue;
            if (!memoryCache.has(row.conversationId)) {
              const rec = row as CachedTranscriptRecord;
              recentRegular.push({
                ...rec,
                turns: sanitizeCachedTurns(rec.turns),
              });
            }
          }
          if (
            recentRegular.length >= MAX_PREWARM_CONVERSATIONS &&
            recentPrefix.length >= MAX_PREWARM_PREFIX_CONVERSATIONS
          ) {
            break;
          }
        }
        // En eski olandan en yeniye ekle ki en son sohbetler LRU'nun en sıcak ucunda kalsın.
        for (let i = recentRegular.length - 1; i >= 0; i -= 1) {
          const rec = recentRegular[i]!;
          setLru(memoryCache, rec.conversationId, rec, MAX_MEMORY_CONVERSATIONS);
        }
        for (let i = recentPrefix.length - 1; i >= 0; i -= 1) {
          const rec = recentPrefix[i]!;
          setLru(prefixMemoryCache, rec.conversationId, rec, MAX_MEMORY_PREFIX_CONVERSATIONS);
        }
      };
    } catch {
      // IndexedDB okunamazsa sessizce canlı yüklemeye devam edilir.
    }
  });
}

export function getCachedTranscriptSync(conversationId: string): TranscriptTurn[] | null {
  const entry = touchLru(memoryCache, conversationId);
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
          setLru(memoryCache, conversationId, { ...row, turns: cleanTurns }, MAX_MEMORY_CONVERSATIONS);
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
  setLru(memoryCache, conversationId, record, MAX_MEMORY_CONVERSATIONS);
  regularDbWriteCount += 1;
  const shouldPrune = regularDbWriteCount % PRUNE_WRITE_INTERVAL === 0;

  void openDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(record);
      // Diskteki kalıcı geçmişi MAX_CACHED_CONVERSATIONS (250) ile sınırla.
      if (shouldPrune) {
        pruneIndexedDbBucket(store, false, MAX_CACHED_CONVERSATIONS);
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
  const entry = touchLru(prefixMemoryCache, conversationId);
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
          setLru(
            prefixMemoryCache,
            conversationId,
            {
              conversationId,
              turns: cleanTurns,
              savedAt: row.savedAt ?? Date.now(),
            },
            MAX_MEMORY_PREFIX_CONVERSATIONS
          );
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
  setLru(
    prefixMemoryCache,
    conversationId,
    {
      conversationId,
      turns: clean,
      savedAt: now,
    },
    MAX_MEMORY_PREFIX_CONVERSATIONS
  );
  prefixDbWriteCount += 1;
  const shouldPrune = prefixDbWriteCount % PRUNE_WRITE_INTERVAL === 0;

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
      if (shouldPrune) {
        pruneIndexedDbBucket(store, true, MAX_CACHED_PREFIX_CONVERSATIONS);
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
