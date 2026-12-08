import type { Result } from '@orkestra/shared';
import type { Logger } from '@orkestra/shared/logger';
import { cleanCliOutput, type AtlasError } from '@core/features/atlas/api/atlas-model';
import type {
  HydrogenAtlasLookupRequest,
  HydrogenAtlasLookupResult,
  HydrogenAtlasPort,
} from './hydrogen-router';

export type HeySovraAtlasServiceLike = {
  readContext(options?: { maxChars?: number }): Promise<Result<string, AtlasError>>;
  search(
    rawQuery: unknown,
    rawLimit?: unknown,
    options?: { requireSearchEnabled?: boolean; recordError?: boolean }
  ): Promise<Result<string, AtlasError>>;
  projectHistoryByName(
    rawProjectName: unknown,
    rawCount?: unknown,
    options?: { requireSearchEnabled?: boolean; recordError?: boolean }
  ): Promise<Result<string, AtlasError>>;
  listOpenItems(): Promise<Result<string, AtlasError>>;
  recentSummary(rawDays?: unknown): Promise<Result<string, AtlasError>>;
};

export type HeySovraAtlasPortOptions = {
  cacheTtlMs?: number;
  lookupTimeoutMs?: number;
  contextMaxChars?: number;
  now?: () => number;
  logger?: Pick<Logger, 'debug' | 'warn'>;
};

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_LOOKUP_TIMEOUT_MS = 6_000;
const DEFAULT_CONTEXT_MAX_CHARS = 2_800;

/**
 * Atlas bağlamını sesli/yazılı yönlendiriciye uygun olacak şekilde sadeleştirir:
 * ham transkript yolları içeren 'Kartsız kapanan oturumlar' bölümünü ve tekrar eden
 * başlık satırlarını ayıklar.
 */
export function compactAtlasContextForRouter(
  raw: string,
  maxChars = DEFAULT_CONTEXT_MAX_CHARS
): string {
  const lines = raw.split(/\r?\n/);
  const filteredLines: string[] = [];
  let skippingUnsignedSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+Kartsız kapanan oturumlar\b/i.test(trimmed)) {
      skippingUnsignedSection = true;
      continue;
    }
    if (skippingUnsignedSection && /^##\s+/.test(trimmed)) {
      skippingUnsignedSection = false;
    }
    if (skippingUnsignedSection) continue;
    if (trimmed && /^(Aşağısı Atlas beyninden okunmuş|Tam dosyalar:)/i.test(trimmed)) {
      continue;
    }
    filteredLines.push(line);
  }

  return cleanCliOutput(filteredLines.join('\n'), maxChars);
}

async function withTimeoutFallback<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
  onError: (error: unknown) => T
): Promise<T> {
  if (timeoutMs <= 0) {
    return promise.catch(onError);
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.catch(onError),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout()), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sourceNameForAction(action: HydrogenAtlasLookupRequest['action']): string {
  switch (action) {
    case 'search':
      return 'atlas ara';
    case 'project_history':
      return 'atlas gecmis';
    case 'open_items':
      return 'atlas konu liste';
    case 'summary':
      return 'atlas ozet';
  }
}

/**
 * AtlasService üzerinde salt okunur ve önbellekli Hey Sovra adaptörü kurar.
 * Hatalar akışı durdurmaz; okunaklı Türkçe fallback sonucu döndürür.
 */
export function createHeySovraAtlasPort(
  atlas: HeySovraAtlasServiceLike,
  options?: HeySovraAtlasPortOptions
): HydrogenAtlasPort & { invalidateCache(): void } {
  const cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const lookupTimeoutMs = options?.lookupTimeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS;
  const contextMaxChars = options?.contextMaxChars ?? DEFAULT_CONTEXT_MAX_CHARS;
  const now = options?.now ?? Date.now;
  const logger = options?.logger;

  let cached: { value: string | null; expiresAt: number } | null = null;
  let inflightContext: Promise<string | null> | null = null;

  const fetchContextSnapshot = async (): Promise<string | null> => {
    try {
      const result = await withTimeoutFallback(
        atlas.readContext({ maxChars: contextMaxChars * 2 }),
        lookupTimeoutMs,
        () => ({
          success: false as const,
          error: { code: 'timeout' as const, message: 'Atlas bağlam okuması zaman aşımına uğradı.' },
        }),
        (error) => ({
          success: false as const,
          error: {
            code: 'failed' as const,
            message: error instanceof Error ? error.message : String(error),
          },
        })
      );
      if (!result.success) {
        logger?.debug('Hey Sovra Atlas bağlamı okunamadı', {
          code: result.error.code,
          message: result.error.message,
        });
        return null;
      }
      const compacted = compactAtlasContextForRouter(result.data, contextMaxChars);
      return compacted || null;
    } catch (error) {
      logger?.debug('Hey Sovra Atlas bağlamı okunurken hata oluştu', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  return {
    invalidateCache(): void {
      cached = null;
      inflightContext = null;
    },

    async getContextSnapshot(): Promise<string | null> {
      const currentNow = now();
      if (cached && cached.expiresAt > currentNow) {
        return cached.value;
      }
      if (!inflightContext) {
        inflightContext = fetchContextSnapshot().then((value) => {
          cached = { value, expiresAt: now() + cacheTtlMs };
          inflightContext = null;
          return value;
        });
      }
      return inflightContext;
    },

    async lookup(request: HydrogenAtlasLookupRequest): Promise<HydrogenAtlasLookupResult> {
      const source = sourceNameForAction(request.action);

      const runLookup = async (): Promise<Result<string, AtlasError>> => {
        switch (request.action) {
          case 'search': {
            const query = request.query?.trim() ?? '';
            if (!query) {
              return {
                success: false,
                error: { code: 'invalid-input', message: 'Arama terimi boş olamaz.' },
              };
            }
            return atlas.search(query, request.limit ?? 5, {
              requireSearchEnabled: false,
              recordError: false,
            });
          }
          case 'project_history': {
            const projectName = request.projectName?.trim() ?? '';
            if (!projectName) {
              return {
                success: false,
                error: { code: 'invalid-input', message: 'Proje adı belirtilmedi.' },
              };
            }
            return atlas.projectHistoryByName(projectName, request.limit ?? 8, {
              requireSearchEnabled: false,
              recordError: false,
            });
          }
          case 'open_items':
            return atlas.listOpenItems();
          case 'summary':
            return atlas.recentSummary(request.days ?? 7);
        }
      };

      try {
        const result = await withTimeoutFallback(
          runLookup(),
          lookupTimeoutMs,
          () => ({
            success: false as const,
            error: { code: 'timeout' as const, message: 'Atlas sorgusu zaman aşımına uğradı.' },
          }),
          (error) => ({
            success: false as const,
            error: {
              code: 'failed' as const,
              message: error instanceof Error ? error.message : String(error),
            },
          })
        );

        if (!result.success) {
          logger?.debug('Hey Sovra Atlas sorgusu başarısız oldu', {
            action: request.action,
            code: result.error.code,
          });
          return {
            ok: false,
            source,
            content: `Atlas sorgusu şu an yanıt vermedi: ${result.error.message}`,
          };
        }

        const trimmed = result.data.trim();
        return {
          ok: true,
          source,
          content: trimmed || '(Eşleşen kayıt bulunamadı)',
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger?.warn('Hey Sovra Atlas sorgusunda beklenmeyen hata', {
          action: request.action,
          error: msg,
        });
        return {
          ok: false,
          source,
          content: `Atlas sorgusu şu an yanıt vermedi: ${msg}`,
        };
      }
    },
  };
}
