import type { TranscriptTurn } from '@orkestra/chat-ui';
import type { HandoffTurn } from '@core/features/conversations/api/handoff-summary';
import { loadCachedTranscript } from '@core/features/conversations/browser/acp/acp-transcript-cache';

export { handoffTitle } from '@core/features/conversations/api/handoff-title';

export const MAX_PAGES = 6;
const DEFAULT_LIVE_HISTORY_TIMEOUT_MS = 2_000;

export type HistoryPageResult =
  | {
      success: true;
      data: { turns: readonly HandoffTurn[]; nextCursor: number | null; unavailable?: true };
    }
  | { success: false; error: unknown };

export type TranscriptHistoryPageResult =
  | {
      success: true;
      data: { turns: readonly TranscriptTurn[]; nextCursor: number | null; unavailable?: true };
    }
  | { success: false; error: unknown };

export type ResilientHistoryAcpClient = {
  loadHistory?: (input: {
    conversationId: string;
    limit: number;
    before?: number;
  }) => Promise<unknown>;
  getCachedHistory?: (input: {
    conversationId: string;
  }) => Promise<{ turns: readonly TranscriptTurn[]; source?: string }>;
  getEarlierTurns?: (input: {
    conversationId: string;
  }) => Promise<{ turns: readonly TranscriptTurn[] }>;
};

function withOptionalTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise.catch(() => null);
  }
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

/**
 * Kaynak/ata sohbet geçmişini dayanıklı biçimde okur:
 * 1. Canlı `acp.loadHistory` (sohbet bağlıysa tam sayfalı güncel geçmişi verir).
 * 2. Bağlı değilse, başarısızsa, zaman aşımına uğradıysa veya boş döndüyse:
 *    - Ana süreç `acp.getCachedHistory` (SQLite `transcript:cache` → yerel disk günlüğü → FTS)
 *    - Masaüstü IndexedDB/bellek önbelleği (`loadCachedTranscript`)
 *    - Gerekirse önceki oturum turları (`acp.getEarlierTurns`)
 *
 * Böylece uygulama yeniden başlatıldığında, üst sohbet açık olmasa veya satır içi devirle
 * gizlenmiş olsa bile geçmiş konuşma eksiksiz yüklenir.
 */
export function createResilientHistoryPageLoader(
  client: ResilientHistoryAcpClient,
  options?: {
    loadLocalCachedTranscript?: (conversationId: string) => Promise<readonly TranscriptTurn[] | null>;
    liveTimeoutMs?: number;
    limit?: number;
  }
): (conversationId: string, before?: number) => Promise<TranscriptHistoryPageResult> {
  const limit = options?.limit ?? 100;
  const liveTimeoutMs = options?.liveTimeoutMs ?? DEFAULT_LIVE_HISTORY_TIMEOUT_MS;
  const readLocalCache =
    options?.loadLocalCachedTranscript ??
    ((conversationId: string) =>
      loadCachedTranscript(conversationId) as Promise<readonly TranscriptTurn[] | null>);

  return async (conversationId: string, before?: number): Promise<TranscriptHistoryPageResult> => {
    let liveResult: TranscriptHistoryPageResult | null = null;
    if (typeof client.loadHistory === 'function') {
      const call = client.loadHistory({
        conversationId,
        limit,
        ...(before === undefined ? {} : { before }),
      }) as Promise<TranscriptHistoryPageResult>;
      liveResult =
        before === undefined
          ? await withOptionalTimeout(call, liveTimeoutMs)
          : await call.catch(() => null);
      if (
        liveResult &&
        liveResult.success &&
        !liveResult.data.unavailable &&
        (before !== undefined || liveResult.data.turns.length > 0)
      ) {
        return liveResult;
      }
    }

    if (before !== undefined) {
      return liveResult ?? { success: false, error: new Error('Sohbet geçmişi okunamadı.') };
    }

    const [cachedRes, localRes] = await Promise.all([
      typeof client.getCachedHistory === 'function'
        ? client.getCachedHistory({ conversationId }).catch(() => null)
        : Promise.resolve(null),
      readLocalCache(conversationId).catch(() => null),
    ]);

    const cachedTurns = Array.isArray(cachedRes?.turns) ? cachedRes.turns : [];
    const localTurns = Array.isArray(localRes) ? localRes : [];
    const bestTurns = localTurns.length > cachedTurns.length ? localTurns : cachedTurns;
    if (bestTurns.length > 0) {
      return {
        success: true,
        data: { turns: bestTurns, nextCursor: null },
      };
    }

    if (typeof client.getEarlierTurns === 'function') {
      const earlierRes = await client.getEarlierTurns({ conversationId }).catch(() => null);
      if (earlierRes && Array.isArray(earlierRes.turns) && earlierRes.turns.length > 0) {
        return {
          success: true,
          data: { turns: earlierRes.turns, nextCursor: null },
        };
      }
    }

    return liveResult ?? { success: false, error: new Error('Sohbet geçmişi okunamadı.') };
  };
}

/**
 * Geçmişi en yeniden geriye doğru sayfalayarak toplar (en fazla `MAX_PAGES` sayfa) ve
 * kronolojik sırada döndürür. Geçmiş okunamıyorsa `fallback` kullanılır; o da yoksa hata fırlatır.
 */
export async function collectHistoryTurns(
  loadPage: (before: number | undefined) => Promise<HistoryPageResult>,
  fallback: readonly HandoffTurn[] = [],
  maxPages: number = MAX_PAGES
): Promise<HandoffTurn[]> {
  const pages: (readonly HandoffTurn[])[] = [];
  let before: number | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await loadPage(before);
    if (!result.success) {
      if (pages.length === 0 && fallback.length > 0) return [...fallback];
      throw new Error('Sohbet geçmişi okunamadı.');
    }
    if (result.data.unavailable) {
      if (pages.length === 0 && fallback.length > 0) return [...fallback];
      break;
    }
    pages.unshift(result.data.turns);
    if (result.data.nextCursor === null) break;
    before = result.data.nextCursor;
  }
  return pages.flat();
}
