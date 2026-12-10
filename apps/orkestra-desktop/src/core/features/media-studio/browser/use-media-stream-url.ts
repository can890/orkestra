import { encodeResourceUri } from '@orkestra/core/primitives/path/api';
import { useEffect, useState } from 'react';
import { getFilesClient } from '@core/features/files/api/browser/client';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';

interface CachedMediaHandle {
  url: string;
  token: string;
  refs: number;
  releaseTimer: ReturnType<typeof setTimeout> | null;
}

const RELEASE_GRACE_MS = 3_000;
const handleCache = new Map<string, CachedMediaHandle>();
const pendingOpens = new Map<string, Promise<{ url: string; token: string }>>();

function isDirectUrl(value: string): boolean {
  return /^(?:https?:|data:|blob:|orkestra-media:)/i.test(value);
}

async function acquireMediaHandle(filePath: string): Promise<CachedMediaHandle> {
  const existing = handleCache.get(filePath);
  if (existing) {
    if (existing.releaseTimer !== null) {
      clearTimeout(existing.releaseTimer);
      existing.releaseTimer = null;
    }
    existing.refs += 1;
    return existing;
  }

  let openPromise = pendingOpens.get(filePath);
  if (!openPromise) {
    openPromise = (async () => {
      const ref = hostFileRefFromNativePath(filePath);
      const client = await getFilesClient();
      const result = await client.media.open({ uri: encodeResourceUri(ref) });
      if (!result.success) {
        throw new Error(result.error.message || 'Medya dosyası açılamadı.');
      }
      return { url: result.data.url, token: result.data.token };
    })();
    pendingOpens.set(filePath, openPromise);
  }

  try {
    const opened = await openPromise;
    const afterAwait = handleCache.get(filePath);
    if (afterAwait) {
      if (afterAwait.releaseTimer !== null) {
        clearTimeout(afterAwait.releaseTimer);
        afterAwait.releaseTimer = null;
      }
      afterAwait.refs += 1;
      return afterAwait;
    }
    const created: CachedMediaHandle = {
      url: opened.url,
      token: opened.token,
      refs: 1,
      releaseTimer: null,
    };
    handleCache.set(filePath, created);
    return created;
  } finally {
    if (pendingOpens.get(filePath) === openPromise) {
      pendingOpens.delete(filePath);
    }
  }
}

function releaseMediaHandle(filePath: string): void {
  const entry = handleCache.get(filePath);
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs > 0) return;

  if (entry.releaseTimer !== null) {
    clearTimeout(entry.releaseTimer);
  }
  entry.releaseTimer = setTimeout(() => {
    const current = handleCache.get(filePath);
    if (!current || current.refs > 0) return;
    handleCache.delete(filePath);
    void getFilesClient()
      .then((client) => client.media.release({ token: current.token }))
      .catch(() => undefined);
  }, RELEASE_GRACE_MS);
}

export interface MediaStreamUrlState {
  url: string | null;
  loading: boolean;
  error: string | null;
}

/**
 * Yerel PNG/JPG/MP4 dosyaları için `orkestra-media://` akış adresi üretir, aynı dosya birden
 * fazla kartta gösteriliyorsa belirteci paylaşır ve bileşen ayrıldığında temizce serbest bırakır.
 */
export function useMediaStreamUrl(filePath: string | null | undefined): MediaStreamUrlState {
  const normalized = filePath?.trim() ? filePath.trim() : null;
  const directUrl = normalized && isDirectUrl(normalized) ? normalized : null;
  const cachedImmediate =
    normalized && !directUrl ? (handleCache.get(normalized)?.url ?? null) : null;

  const [state, setState] = useState<MediaStreamUrlState>(() => ({
    url: directUrl ?? cachedImmediate,
    loading: Boolean(normalized && !directUrl && !cachedImmediate),
    error: null,
  }));

  useEffect(() => {
    if (!normalized) {
      setState({ url: null, loading: false, error: null });
      return;
    }

    if (directUrl) {
      setState({ url: directUrl, loading: false, error: null });
      return;
    }

    let cancelled = false;
    let acquired = false;

    const existing = handleCache.get(normalized);
    if (existing) {
      setState({ url: existing.url, loading: false, error: null });
    } else {
      setState({ url: null, loading: true, error: null });
    }

    void acquireMediaHandle(normalized)
      .then((handle) => {
        if (cancelled) {
          releaseMediaHandle(normalized);
          return;
        }
        acquired = true;
        setState({ url: handle.url, loading: false, error: null });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        setState({ url: null, loading: false, error: message });
      });

    return () => {
      cancelled = true;
      if (acquired) {
        releaseMediaHandle(normalized);
      }
    };
  }, [normalized, directUrl]);

  return state;
}
