import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

export type HeySovraAtlasCliRunResult = {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly notFound?: boolean;
  readonly timedOut?: boolean;
};

export type HeySovraAtlasCliRunner = (
  command: string,
  args: readonly string[],
  options?: { readonly stdin?: string; readonly timeoutMs?: number }
) => Promise<HeySovraAtlasCliRunResult>;

export type HeySovraAtlasWriteResult = {
  readonly ok: boolean;
  readonly source: string;
  readonly summary: string;
  readonly raw?: string;
};

export type HeySovraAtlasNoteInput = {
  readonly text: string;
  readonly target?: 'card' | 'inbox';
  readonly tag?: string;
  readonly projectName?: string;
};

export type HeySovraAtlasAddOpenItemInput = {
  readonly text: string;
  readonly note?: string;
};

export type HeySovraAtlasCloseOpenItemInput = {
  readonly id: string;
  readonly result?: string;
};

export type HeySovraAtlasHandoffInput = {
  readonly mode?: 'status' | 'write';
  readonly summary?: string;
  readonly target?: string;
  readonly project?: string;
};

export type HeySovraAtlasRuyaSearchInput = {
  readonly query: string;
  readonly project?: string;
  readonly provider?: string;
  readonly limit?: number;
};

export type HeySovraAtlasPort = HydrogenAtlasPort & {
  invalidateCache(): void;
  writeNote(input: HeySovraAtlasNoteInput): Promise<HeySovraAtlasWriteResult>;
  addOpenItem(input: HeySovraAtlasAddOpenItemInput): Promise<HeySovraAtlasWriteResult>;
  closeOpenItem(input: HeySovraAtlasCloseOpenItemInput): Promise<HeySovraAtlasWriteResult>;
  handoffStatus(input?: HeySovraAtlasHandoffInput): Promise<HeySovraAtlasWriteResult>;
  ruyaSearch(input: HeySovraAtlasRuyaSearchInput): Promise<HeySovraAtlasWriteResult>;
};

export type HeySovraAtlasPortOptions = {
  cacheTtlMs?: number;
  failureBackoffMs?: number;
  lookupTimeoutMs?: number;
  writeTimeoutMs?: number;
  contextMaxChars?: number;
  now?: () => number;
  runCli?: HeySovraAtlasCliRunner;
  resolveBinary?: (name: 'atlas' | 'atlas-ruya') => string | null;
  logger?: Pick<Logger, 'debug' | 'warn'>;
};

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_FAILURE_BACKOFF_MS = 5_000;
const DEFAULT_LOOKUP_TIMEOUT_MS = 6_000;
const DEFAULT_WRITE_TIMEOUT_MS = 10_000;
const DEFAULT_CONTEXT_MAX_CHARS = 2_800;
const MAX_CLI_BUFFER_BYTES = 512 * 1024;
const OPEN_ITEM_ID_RE = /^[A-Za-z]\d{1,5}$/;
const SAFE_TAG_RE = /^[a-z0-9][a-z0-9,_-]{0,63}$/i;
const SAFE_PROJECT_RE = /^[A-Za-z0-9çğıöşüÇĞİÖŞÜ][A-Za-z0-9çğıöşüÇĞİÖŞÜ ._-]{0,79}$/u;
const ALLOWED_RUYA_PROVIDERS = new Set([
  'antigravity',
  'claude',
  'codex',
  'kimi',
  'grok',
  'glm',
  'sovra',
  'gemini',
]);

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultResolveAtlasBinary(name: 'atlas' | 'atlas-ruya'): string | null {
  const home = homedir();
  const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  const dirs = [
    ...new Set([
      ...pathDirs,
      join(home, '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
    ]),
  ];
  for (const dir of dirs) {
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function defaultRunAtlasCli(
  command: string,
  args: readonly string[],
  options?: { readonly stdin?: string; readonly timeoutMs?: number }
): Promise<HeySovraAtlasCliRunResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  return new Promise<HeySovraAtlasCliRunResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const child = spawn(command, [...args], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    const finish = (result: HeySovraAtlasCliRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // yoksay
      }
      finish({
        ok: false,
        stdout,
        stderr: stderr || 'Komut zaman aşımına uğradı.',
        exitCode: null,
        timedOut: true,
      });
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (stdout.length < MAX_CLI_BUFFER_BYTES) {
        stdout += chunk.toString();
      }
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      if (stderr.length < MAX_CLI_BUFFER_BYTES) {
        stderr += chunk.toString();
      }
    });
    child.stdin.on('error', () => {
      // EPIPE hatalarını yut.
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        stdout,
        stderr: error.message,
        exitCode: null,
        notFound: error.code === 'ENOENT',
      });
    });
    child.on('close', (code) => {
      finish({
        ok: !timedOut && code === 0,
        stdout,
        stderr,
        exitCode: code,
        timedOut,
      });
    });

    if (options?.stdin !== undefined) {
      child.stdin.end(options.stdin, 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

function sanitizeNoteText(raw: string, maxChars: number): string {
  return raw.replace(/\0/g, '').replace(/\r\n/g, '\n').trim().slice(0, maxChars);
}

function sanitizeSingleLine(raw: string, maxChars: number): string {
  return raw
    .replace(/[\0\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

function sanitizeTag(raw?: string): string {
  const cleaned = (raw ?? '').trim().replace(/\s+/g, ',');
  if (cleaned && SAFE_TAG_RE.test(cleaned)) return cleaned;
  return 'hey-sovra';
}

function sanitizeProjectName(raw?: string): string | null {
  const cleaned = sanitizeSingleLine(raw ?? '', 80);
  if (!cleaned || cleaned.startsWith('-') || cleaned.includes('..')) return null;
  if (!SAFE_PROJECT_RE.test(cleaned)) return null;
  return cleaned;
}

function sanitizeProviderFilter(raw?: string): string | null {
  const tokens = (raw ?? '')
    .split(/[,\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => ALLOWED_RUYA_PROVIDERS.has(t));
  if (tokens.length === 0) return null;
  return [...new Set(tokens)].join(',');
}

function normalizeHandoffTarget(raw?: string): 'mac' | 'huawei' | null {
  const lower = (raw ?? '').trim().toLowerCase();
  if (lower === 'mac' || lower === 'macos') return 'mac';
  if (lower === 'huawei' || lower === 'linux' || lower === 'sunucu') return 'huawei';
  return null;
}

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
 * AtlasService üzerinde önbellekli okuma, kontrollü yazma ve Rüya sohbet araması sunan
 * Hey Sovra adaptörü. Hatalar akışı durdurmaz; okunaklı Türkçe sonuç döndürür.
 */
export function createHeySovraAtlasPort(
  atlas: HeySovraAtlasServiceLike,
  options?: HeySovraAtlasPortOptions
): HeySovraAtlasPort {
  const cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const failureBackoffMs = options?.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS;
  const lookupTimeoutMs = options?.lookupTimeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS;
  const writeTimeoutMs = options?.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  const contextMaxChars = options?.contextMaxChars ?? DEFAULT_CONTEXT_MAX_CHARS;
  const now = options?.now ?? Date.now;
  const runCli = options?.runCli ?? defaultRunAtlasCli;
  const resolveBinary = options?.resolveBinary ?? defaultResolveAtlasBinary;
  const logger = options?.logger;

  let cached: { value: string | null; expiresAt: number } | null = null;
  let inflightContext: Promise<string | null> | null = null;
  let cacheGeneration = 0;

  const invalidateCache = (): void => {
    cacheGeneration += 1;
    cached = null;
    inflightContext = null;
  };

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

  const runAtlasCommand = async (
    args: readonly string[],
    source: string,
    opts?: { stdin?: string; timeoutMs?: number }
  ): Promise<{ ok: boolean; output: string; errorMessage?: string }> => {
    const bin = resolveBinary('atlas');
    if (!bin) {
      return { ok: false, output: '', errorMessage: 'Atlas aracı bu cihazda kurulu görünmüyor.' };
    }
    const res = await runCli(bin, args, {
      ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
      timeoutMs: opts?.timeoutMs ?? writeTimeoutMs,
    });
    if (!res.ok) {
      const errDetail = cleanCliOutput(res.stderr || res.stdout, 320);
      logger?.debug('Hey Sovra Atlas CLI komutu başarısız oldu', {
        source,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
      });
      if (res.notFound) {
        return { ok: false, output: '', errorMessage: 'Atlas aracı bu cihazda kurulu görünmüyor.' };
      }
      if (res.timedOut) {
        return { ok: false, output: '', errorMessage: 'Atlas komutu zaman aşımına uğradı.' };
      }
      return {
        ok: false,
        output: '',
        errorMessage: errDetail || 'Atlas komutu tamamlanamadı.',
      };
    }
    return {
      ok: true,
      output: cleanCliOutput(res.stdout, 2_400),
    };
  };

  return {
    invalidateCache,

    async getContextSnapshot(): Promise<string | null> {
      const currentNow = now();
      if (cached && cached.expiresAt > currentNow) {
        return cached.value;
      }
      if (!inflightContext) {
        const generation = cacheGeneration;
        const currentPromise = fetchContextSnapshot().then((value) => {
          // İptal (invalidateCache) sonrası uçuşta kalan eski okuma yeni önbelleği ezmemeli.
          if (generation === cacheGeneration) {
            const ttl = value === null ? failureBackoffMs : cacheTtlMs;
            cached = { value, expiresAt: now() + ttl };
          }
          if (inflightContext === currentPromise) {
            inflightContext = null;
          }
          return value;
        });
        inflightContext = currentPromise;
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

    async writeNote(input: HeySovraAtlasNoteInput): Promise<HeySovraAtlasWriteResult> {
      const text = sanitizeNoteText(input.text, 1_800);
      if (!text) {
        return {
          ok: false,
          source: 'atlas kart',
          summary: 'Atlas notu boş olamaz; neyi kaydetmemi istediğini söyler misin?',
        };
      }

      if (input.target === 'inbox') {
        const singleLine = sanitizeSingleLine(text, 800);
        const res = await runAtlasCommand(
          ['gelen', '--ajan', 'hey-sovra', '--', singleLine],
          'atlas gelen'
        );
        if (!res.ok) {
          return {
            ok: false,
            source: 'atlas gelen',
            summary: `Not gelen kutusuna eklenemedi: ${res.errorMessage ?? 'bilinmeyen hata'}`,
          };
        }
        invalidateCache();
        return {
          ok: true,
          source: 'atlas gelen',
          summary: 'Notunu Atlas gelen kutusuna kaydettim.',
          ...(res.output ? { raw: res.output } : {}),
        };
      }

      const tag = sanitizeTag(input.tag);
      const project = sanitizeProjectName(input.projectName);
      const args = ['kart', '--etiket', tag, '--ajan', 'hey-sovra'];
      if (project) {
        args.push('--proje', project);
      }
      const res = await runAtlasCommand(args, 'atlas kart', { stdin: text });
      if (!res.ok) {
        return {
          ok: false,
          source: 'atlas kart',
          summary: `Atlas kartı kaydedilemedi: ${res.errorMessage ?? 'bilinmeyen hata'}`,
        };
      }
      invalidateCache();
      return {
        ok: true,
        source: 'atlas kart',
        summary: 'Notunu Atlas hafızasına yeni kart olarak kaydettim.',
        ...(res.output ? { raw: res.output } : {}),
      };
    },

    async addOpenItem(input: HeySovraAtlasAddOpenItemInput): Promise<HeySovraAtlasWriteResult> {
      const text = sanitizeSingleLine(input.text, 300);
      if (!text) {
        return {
          ok: false,
          source: 'atlas konu ekle',
          summary: 'Açık konulara eklenecek metin boş olamaz.',
        };
      }
      const note = sanitizeSingleLine(input.note ?? '', 400);
      const args = ['konu', 'ekle'];
      if (note) {
        args.push('--not', note);
      }
      args.push('--', text);
      const res = await runAtlasCommand(args, 'atlas konu ekle');
      if (!res.ok) {
        return {
          ok: false,
          source: 'atlas konu ekle',
          summary: `Açık konu eklenemedi: ${res.errorMessage ?? 'bilinmeyen hata'}`,
        };
      }
      invalidateCache();
      return {
        ok: true,
        source: 'atlas konu ekle',
        summary: `"${text}" maddesini Atlas açık konular listesine ekledim.`,
        ...(res.output ? { raw: res.output } : {}),
      };
    },

    async closeOpenItem(input: HeySovraAtlasCloseOpenItemInput): Promise<HeySovraAtlasWriteResult> {
      const id = sanitizeSingleLine(input.id, 12).toUpperCase();
      if (!OPEN_ITEM_ID_RE.test(id)) {
        return {
          ok: false,
          source: 'atlas konu kapat',
          summary: 'Geçerli bir açık konu kimliği belirtilmedi (örneğin K21 gibi).',
        };
      }
      const resultNote = sanitizeSingleLine(input.result ?? '', 300);
      const args = ['konu', 'kapat'];
      if (resultNote) {
        args.push('--sonuc', resultNote);
      }
      args.push('--', id);
      const res = await runAtlasCommand(args, 'atlas konu kapat');
      if (!res.ok) {
        return {
          ok: false,
          source: 'atlas konu kapat',
          summary: `${id} konusu kapatılamadı: ${res.errorMessage ?? 'bilinmeyen hata'}`,
        };
      }
      invalidateCache();
      return {
        ok: true,
        source: 'atlas konu kapat',
        summary: `${id} numaralı açık konuyu kapattım.`,
        ...(res.output ? { raw: res.output } : {}),
      };
    },

    async handoffStatus(input?: HeySovraAtlasHandoffInput): Promise<HeySovraAtlasWriteResult> {
      if (input?.mode === 'write') {
        const summary = sanitizeSingleLine(input.summary ?? '', 500);
        if (!summary) {
          return {
            ok: false,
            source: 'atlas devir',
            summary: 'İş devri bırakmak için kısa bir özet gerekli.',
          };
        }
        const args = ['devir'];
        const target = normalizeHandoffTarget(input.target);
        if (target) {
          args.push('--hedef', target);
        }
        const project = sanitizeProjectName(input.project);
        if (project) {
          args.push('--proje', project);
        }
        args.push('--', summary);
        const res = await runAtlasCommand(args, 'atlas devir');
        if (!res.ok) {
          return {
            ok: false,
            source: 'atlas devir',
            summary: `İş devri oluşturulamadı: ${res.errorMessage ?? 'bilinmeyen hata'}`,
          };
        }
        invalidateCache();
        return {
          ok: true,
          source: 'atlas devir',
          summary: target
            ? `${target === 'huawei' ? 'Huawei' : 'Mac'} için iş devri notu bırakıldı.`
            : 'Mac ve Huawei arası iş devri notu bırakıldı.',
          ...(res.output ? { raw: res.output } : {}),
        };
      }

      const [pendingRes, syncRes] = await Promise.all([
        runAtlasCommand(['devam'], 'atlas devam', { timeoutMs: lookupTimeoutMs }),
        runAtlasCommand(['durum'], 'atlas durum', { timeoutMs: lookupTimeoutMs }),
      ]);
      if (!pendingRes.ok && !syncRes.ok) {
        return {
          ok: false,
          source: 'atlas devam',
          summary: `İş devri durumu okunamadı: ${pendingRes.errorMessage ?? syncRes.errorMessage ?? 'Atlas yanıt vermedi.'}`,
        };
      }
      const parts: string[] = [];
      if (pendingRes.ok && pendingRes.output) {
        parts.push(`Bekleyen devirler:\n${pendingRes.output}`);
      } else if (pendingRes.ok) {
        parts.push('Bekleyen iş devri görünmüyor.');
      }
      if (syncRes.ok && syncRes.output) {
        parts.push(`Eşitleme durumu:\n${syncRes.output}`);
      }
      const combined = parts.join('\n\n').slice(0, 2_400);
      return {
        ok: true,
        source: 'atlas devam',
        summary: combined || 'Bekleyen iş devri görünmüyor.',
        raw: combined,
      };
    },

    async ruyaSearch(input: HeySovraAtlasRuyaSearchInput): Promise<HeySovraAtlasWriteResult> {
      const query = sanitizeSingleLine(input.query, 200);
      const project = sanitizeProjectName(input.project);
      const provider = sanitizeProviderFilter(input.provider);
      const limit =
        typeof input.limit === 'number' && Number.isFinite(input.limit)
          ? Math.min(10, Math.max(1, Math.floor(input.limit)))
          : 5;

      if (!query && !project) {
        return {
          ok: false,
          source: 'atlas-ruya',
          summary: 'Geçmiş sohbetlerde neyi aramamı istediğini söyler misin?',
        };
      }

      const sections: string[] = [];

      if (query) {
        const searchRes = await withTimeoutFallback(
          atlas.search(query, limit, { requireSearchEnabled: false, recordError: false }),
          lookupTimeoutMs,
          () => ({
            success: false as const,
            error: { code: 'timeout' as const, message: 'Atlas araması zaman aşımına uğradı.' },
          }),
          (error) => ({
            success: false as const,
            error: {
              code: 'failed' as const,
              message: error instanceof Error ? error.message : String(error),
            },
          })
        );
        if (searchRes.success && searchRes.data.trim()) {
          sections.push(`Atlas araması:\n${cleanCliOutput(searchRes.data, 1_400)}`);
        }
      }

      const ruyaBin = resolveBinary('atlas-ruya');
      if (ruyaBin && (project || sections.length === 0)) {
        const args = project
          ? [`--proje=${project}`, '--kaynak', 'tumu', '--mesaj-sinir', '220', '--cevap-sinir', '220']
          : ['--listele', '--kaynak', 'tumu'];
        if (provider) {
          args.push('--saglayici', provider);
        }
        const ruyaRes = await runCli(ruyaBin, args, { timeoutMs: lookupTimeoutMs });
        if (ruyaRes.ok && ruyaRes.stdout.trim()) {
          sections.push(`Rüya sohbet taraması:\n${cleanCliOutput(ruyaRes.stdout, 1_400)}`);
        }
      }

      if (sections.length === 0) {
        return {
          ok: true,
          source: 'atlas-ruya',
          summary: 'Geçmiş sohbetlerde bu sorguyla eşleşen bir kayıt bulunamadı.',
        };
      }

      const combined = sections.join('\n\n').slice(0, 2_800);
      return {
        ok: true,
        source: ruyaBin ? 'atlas ara + atlas-ruya' : 'atlas ara',
        summary: combined,
        raw: combined,
      };
    },
  };
}
