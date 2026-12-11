/**
 * Sovra Mobil 2.0 sade yerel tercihleri ve istem taslak zulası.
 * Tüm okumalar SSR/Node test ortamlarında `localStorage` yokluğuna dayanıklıdır.
 */

export const PROJECT_CHAT_LIMIT_KEY = 'sovra.mobile.projectChatLimit' as const;
export const DRAFT_STASHES_KEY = 'sovra.mobile.draftStashes' as const;
export const MOBILE_PREFS_EVENT = 'sovra:prefs-changed' as const;

export type ProjectChatLimit = '3' | '5' | '10' | 'all';

const VALID_PROJECT_CHAT_LIMITS: readonly ProjectChatLimit[] = ['3', '5', '10', 'all'];
const DEFAULT_PROJECT_CHAT_LIMIT: ProjectChatLimit = '5';
const MAX_DRAFT_STASHES = 12;
const MAX_DRAFT_STASH_CHARS = 24_000;

export type DraftStashItem = {
  id: string;
  text: string;
  createdAt: number;
};

function notifyPrefsChanged(): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new Event(MOBILE_PREFS_EVENT));
    }
  } catch {
    // Olay gönderilemezse sessizce geç.
  }
}

function makeStashId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  return `stash-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function getProjectChatLimit(): ProjectChatLimit {
  try {
    const raw = globalThis.localStorage?.getItem(PROJECT_CHAT_LIMIT_KEY);
    if (raw && (VALID_PROJECT_CHAT_LIMITS as readonly string[]).includes(raw)) {
      return raw as ProjectChatLimit;
    }
  } catch {
    // Depo okunamazsa varsayılana düş.
  }
  return DEFAULT_PROJECT_CHAT_LIMIT;
}

export function setProjectChatLimit(limit: ProjectChatLimit): void {
  if (!(VALID_PROJECT_CHAT_LIMITS as readonly string[]).includes(limit)) return;
  try {
    globalThis.localStorage?.setItem(PROJECT_CHAT_LIMIT_KEY, limit);
  } catch {
    // Depo yazılamıyorsa yine de dinleyicilere haber ver.
  }
  notifyPrefsChanged();
}

export function projectChatLimitToNumber(limit: ProjectChatLimit): number | null {
  if (limit === 'all') return null;
  const parsed = Number(limit);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
}

export function subscribeMobilePrefs(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const onPrefs = () => listener();
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === PROJECT_CHAT_LIMIT_KEY ||
      event.key === DRAFT_STASHES_KEY
    ) {
      listener();
    }
  };
  window.addEventListener(MOBILE_PREFS_EVENT, onPrefs);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(MOBILE_PREFS_EVENT, onPrefs);
    window.removeEventListener('storage', onStorage);
  };
}

export function listDraftStashes(): DraftStashItem[] {
  try {
    const raw = globalThis.localStorage?.getItem(DRAFT_STASHES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: DraftStashItem[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec['id'] === 'string' && rec['id'].trim() ? rec['id'].trim() : '';
      const text = typeof rec['text'] === 'string' ? rec['text'] : '';
      const createdAt =
        typeof rec['createdAt'] === 'number' && Number.isFinite(rec['createdAt'])
          ? rec['createdAt']
          : 0;
      if (!id || !text.trim()) continue;
      out.push({ id, text, createdAt });
      if (out.length >= MAX_DRAFT_STASHES) break;
    }
    return out;
  } catch {
    return [];
  }
}

function writeDraftStashes(items: DraftStashItem[]): void {
  try {
    if (items.length === 0) {
      globalThis.localStorage?.removeItem(DRAFT_STASHES_KEY);
    } else {
      globalThis.localStorage?.setItem(
        DRAFT_STASHES_KEY,
        JSON.stringify(items.slice(0, MAX_DRAFT_STASHES))
      );
    }
  } catch {
    // Depo doluysa sessizce yoksay.
  }
  notifyPrefsChanged();
}

export function saveDraftStash(text: string): DraftStashItem | null {
  const clean = text.trim().slice(0, MAX_DRAFT_STASH_CHARS);
  if (!clean) return null;
  const existing = listDraftStashes().filter((item) => item.text.trim() !== clean);
  const created: DraftStashItem = {
    id: makeStashId(),
    text: clean,
    createdAt: Date.now(),
  };
  writeDraftStashes([created, ...existing].slice(0, MAX_DRAFT_STASHES));
  return created;
}

export function removeDraftStash(id: string): void {
  if (!id) return;
  const next = listDraftStashes().filter((item) => item.id !== id);
  writeDraftStashes(next);
}
