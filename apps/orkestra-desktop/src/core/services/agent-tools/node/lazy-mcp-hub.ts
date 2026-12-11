import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { Logger } from '@orkestra/shared/logger';

const DEFAULT_IDLE_UNLOAD_MS = 2 * 60_000;
const DEFAULT_WARM_CACHE_UNLOAD_MS = 5_000;
const HANDSHAKE_TIMEOUT_MS = 120_000;
const CALL_TIMEOUT_MS = 15 * 60_000;
const KILL_GRACE_MS = 2_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_REGISTRY_ENTRIES = 64;
export const MAX_DISK_CACHE_FILES = 64;

const NOISY_GLOBAL_ENV_KEYS = new Set([
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
  'TERM',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'TERM_SESSION_ID',
  'TMPDIR',
  'XPC_FLAGS',
  'XPC_SERVICE_NAME',
  '__CF_USER_TEXT_ENCODING',
  '__CFBundleIdentifier',
  'SECURITYSESSIONID',
  'LaunchInstanceID',
  'ELECTRON_RUN_AS_NODE',
  'ORKESTRA_CONVERSATION_ID',
  'ORKESTRA_TOOLS_TOKEN',
  'ORKESTRA_ORCHESTRA_TOKEN',
  'ORKESTRA_COLAB_TOKEN',
  'ORKESTRA_SUBAGENTS_COLAB_MCP',
  'ORKESTRA_INSIDE_LAZY_HUB',
]);

const EPHEMERAL_SCHEMA_ENV_KEYS = new Set([
  'ORKESTRA_SUBAGENTS_PARENT_CONFIG',
  'ORKESTRA_SUBAGENTS_PARENT_PROVIDER',
  'ORKESTRA_SUBAGENTS_COLAB_MCP',
  'ORKESTRA_COLAB_TOKEN',
  'ORKESTRA_TOOLS_TOKEN',
  'ORKESTRA_ORCHESTRA_TOKEN',
  'ORKESTRA_CONVERSATION_ID',
]);

export type LazyStdioMcpHubOptions = {
  stateDir: string;
  baseUrl: string;
  idleUnloadMs?: number;
  warmCacheUnloadMs?: number;
  logger: Logger;
  token?: string;
};

export type LazyMcpServerRegistration = {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
};

type CachedSchema = {
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
  tools: unknown[];
  updatedAt: number;
};

type PendingRpc = {
  resolve: (value: { result?: unknown; error?: { code: number; message: string; data?: unknown } }) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type RunningChild = {
  process: ChildProcessWithoutNullStreams;
  pending: Map<number, PendingRpc>;
  nextId: number;
  buffer: string;
  closed: boolean;
  killTimer: ReturnType<typeof setTimeout> | null;
};

type LazyEntry = {
  key: string;
  schemaCacheKey: string;
  registration: LazyMcpServerRegistration;
  cache: CachedSchema | null;
  cacheLoaded: boolean;
  child: RunningChild | null;
  starting: Promise<RunningChild> | null;
  inFlight: number;
  usedForCall: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastUsedAt: number;
  lastUsedSeq: number;
};

function isEphemeralTempPath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.includes('orkestra-subagents-parent-')) return true;
  const sysTmp = tmpdir().replace(/[\\/]+$/, '');
  if (
    sysTmp &&
    (trimmed === sysTmp || trimmed.startsWith(`${sysTmp}/`) || trimmed.startsWith(`${sysTmp}\\`))
  ) {
    return true;
  }
  if (trimmed.startsWith('/tmp/') || trimmed.startsWith('/private/tmp/')) {
    return true;
  }
  return false;
}

function normalizeSchemaArg(arg: string): string {
  if (arg.includes('orkestra-subagents-parent-')) {
    return '<ephemeral-tmp>';
  }
  if (/^--(?:conversation-id|session-id|token|parent-config)=/i.test(arg)) {
    return `${arg.slice(0, arg.indexOf('=') + 1)}<ephemeral>`;
  }
  if (isEphemeralTempPath(arg) && !/\.(?:[cm]?js|[cm]?ts|py|sh)$/i.test(arg)) {
    return '<ephemeral-tmp>';
  }
  return arg;
}

function normalizePathEnv(value: string): string {
  const seen = new Set<string>();
  const segments: string[] = [];
  for (const raw of value.split(delimiter)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const stripped = trimmed.replace(/[\\/]+$/, '');
    const normalized = stripped || trimmed[0]!;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    segments.push(normalized);
  }
  return segments.join(delimiter);
}

function isNoisyGlobalEnvKey(key: string): boolean {
  return NOISY_GLOBAL_ENV_KEYS.has(key) || key.startsWith('VSCODE_');
}

export function computeLazyMcpKey(reg: LazyMcpServerRegistration): string {
  const isGlobal = !reg.cwd?.trim();
  const sortedEnv = Object.entries(reg.env ?? {})
    .filter((entry): entry is [string, string] => {
      if (typeof entry[1] !== 'string') return false;
      if (isGlobal && isNoisyGlobalEnvKey(entry[0])) return false;
      return true;
    })
    .map(([key, value]): [string, string] => [
      key,
      isGlobal && key === 'PATH' ? normalizePathEnv(value) : value,
    ])
    .sort(([a], [b]) => a.localeCompare(b));
  const canonical = JSON.stringify({
    name: reg.name,
    command: reg.command,
    args: reg.args,
    cwd: reg.cwd ?? '',
    env: sortedEnv,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/**
 * Disk şema önbelleği (`initialize` / `tools/list`) için kararlı anahtar üretir.
 * Konuşmaya özgü geçici ortam değişkenleri, geçici dizin yolları ve `cwd` dışlanır;
 * böylece örn. `orkestra-subagents` tüm sohbetler ve çalışma dizinleri arasında tek
 * önbellek dosyasını paylaşır.
 */
export function computeLazyMcpSchemaCacheKey(reg: LazyMcpServerRegistration): string {
  const stableEnv = Object.entries(reg.env ?? {})
    .filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' &&
        !EPHEMERAL_SCHEMA_ENV_KEYS.has(entry[0]) &&
        !isEphemeralTempPath(entry[1])
    )
    .sort(([a], [b]) => a.localeCompare(b));
  const normalizedArgs = reg.args.map(normalizeSchemaArg);
  const canonical = JSON.stringify({
    name: reg.name,
    command: reg.command,
    args: normalizedArgs,
    env: stableEnv,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/**
 * Ağır yerel stdio MCP sunucularını (Google Workspace `uvx`, `data-agent-kit`, `orkestra-subagents`
 * vb.) tek bir paylaşılan, önbellekli ve boştayken otomatik uyuyan Streamable HTTP geçidi altında
 * toplar:
 * - `initialize` ve `tools/list` disk önbelleğinden `<1 ms` sürede döner (alt süreç başlatmaz).
 * - İlk `tools/call` (veya önbellek ıskası) geldiğinde her anahtar için tüm ajanlar arasında
 *   yalnızca TEK bir alt süreç başlatılır; eşzamanlı çağrılar yeniden yazılan JSON-RPC kimlikleriyle
 *   çoğullanır.
 * - Yalnızca şema ısındırma (`initialize` / `tools/list`) için açılan alt süreçler `warmCacheUnloadMs`
 *   (varsayılan 5 sn) sonra, gerçek araç çağrısı gören alt süreçler ise `idleUnloadMs` (varsayılan 2 dk)
 *   dolunca süreç grubuyla birlikte kapatılır.
 */
export class LazyStdioMcpHub {
  readonly baseUrl: string;
  readonly token: string;
  readonly discoveryFilePath: string;
  private readonly cacheDir: string;
  private readonly idleUnloadMs: number;
  private readonly warmCacheUnloadMs: number;
  private readonly entries = new Map<string, LazyEntry>();
  private readonly schemaCache = new Map<string, CachedSchema>();
  private useSeq = 0;
  private disposed = false;

  constructor(private readonly options: LazyStdioMcpHubOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token ?? randomBytes(24).toString('hex');
    this.discoveryFilePath = join(options.stateDir, 'lazy-mcp-hub.json');
    this.cacheDir = join(options.stateDir, 'lazy-mcp-cache');
    this.idleUnloadMs = Math.max(50, options.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS);
    this.warmCacheUnloadMs = Math.min(
      this.idleUnloadMs,
      Math.max(20, options.warmCacheUnloadMs ?? DEFAULT_WARM_CACHE_UNLOAD_MS)
    );
  }

  async writeDiscoveryFile(): Promise<void> {
    if (this.disposed) return;
    await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
    const temp = `${this.discoveryFilePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const payload = JSON.stringify({
      url: this.baseUrl,
      token: this.token,
      pid: process.pid,
    });
    await writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, this.discoveryFilePath);
  }

  /** Testler ve tanılama için: verilen anahtarın şu an çalışan alt süreci var mı. */
  hasRunningChild(key: string): boolean {
    const entry = this.entries.get(key);
    return Boolean(entry?.child && !entry.child.closed);
  }

  /** Testler ve tanılama için: kayıtlı toplam sunucu girişi sayısı. */
  get registrySize(): number {
    return this.entries.size;
  }

  /** Testler ve tanılama için: verilen anahtar şu an kayıtlı mı. */
  hasRegisteredEntry(key: string): boolean {
    return this.entries.has(key);
  }

  register(input: LazyMcpServerRegistration): {
    key: string;
    schemaCacheKey: string;
    url: string;
    headers: Record<string, string>;
  } {
    const normalized: LazyMcpServerRegistration = {
      name: input.name.trim(),
      command: input.command.trim(),
      args: Array.isArray(input.args) ? input.args.map(String) : [],
      ...(input.env ? { env: { ...input.env } } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
    };
    const key = computeLazyMcpKey(normalized);
    const schemaCacheKey = computeLazyMcpSchemaCacheKey(normalized);
    const existing = this.entries.get(key);
    if (existing) {
      this.touchEntry(existing);
    } else {
      const now = Date.now();
      this.entries.set(key, {
        key,
        schemaCacheKey,
        registration: normalized,
        cache: null,
        cacheLoaded: false,
        child: null,
        starting: null,
        inFlight: 0,
        usedForCall: false,
        idleTimer: null,
        lastUsedAt: now,
        lastUsedSeq: ++this.useSeq,
      });
      this.evictIdleEntriesIfNeeded(key);
    }
    return {
      key,
      schemaCacheKey,
      url: `${this.baseUrl}/${key}`,
      headers: { authorization: `Bearer ${this.token}` },
    };
  }

  async handleHttpRequest(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const pathname = (request.url ?? '/').split('?')[0] || '/';
    if (!pathname.startsWith('/mcp/lazy')) return false;

    if (pathname === '/mcp/lazy/register') {
      if (request.method !== 'POST') {
        respondMethodNotAllowed(response, 'POST');
        return true;
      }
      if (!this.isAuthorized(request)) {
        respondJson(response, 403, { error: 'Forbidden' });
        return true;
      }
      const body = await readBody(request);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        respondJson(response, 400, { error: 'Invalid JSON' });
        return true;
      }
      const reg = parseRegistration(parsed);
      if (!reg) {
        respondJson(response, 400, { error: 'name and command are required' });
        return true;
      }
      respondJson(response, 200, this.register(reg));
      return true;
    }

    const prefix = '/mcp/lazy/';
    if (!pathname.startsWith(prefix)) return false;
    const key = pathname.slice(prefix.length);
    if (!/^[0-9a-f]{16,64}$/.test(key)) {
      respondJson(response, 404, { error: 'Not found' });
      return true;
    }

    if (request.method === 'GET') {
      respondMethodNotAllowed(response, 'POST, DELETE');
      return true;
    }
    if (request.method === 'DELETE') {
      if (!this.isAuthorized(request)) {
        respondJson(response, 403, { error: 'Forbidden' });
        return true;
      }
      respondJson(response, 200, {});
      return true;
    }
    if (request.method !== 'POST') {
      respondMethodNotAllowed(response, 'POST, DELETE');
      return true;
    }
    if (!this.isAuthorized(request)) {
      respondJson(response, 403, { error: 'Forbidden' });
      return true;
    }
    const entry = this.entries.get(key);
    if (!entry) {
      respondJson(response, 404, { error: 'Unknown lazy MCP server' });
      return true;
    }
    this.touchEntry(entry);

    const body = await readBody(request);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      respondJson(response, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return true;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        respondJson(response, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return true;
      }
      const results = (
        await Promise.all(parsed.map((item) => this.handleJsonRpcMessage(entry, item)))
      ).filter((item): item is Record<string, unknown> => item !== null);
      if (results.length === 0) {
        if (!response.headersSent) {
          response.writeHead(202);
          response.end();
        }
        return true;
      }
      respondJson(response, 200, results);
      return true;
    }

    const result = await this.handleJsonRpcMessage(entry, parsed);
    if (result === null) {
      if (!response.headersSent) {
        response.writeHead(202);
        response.end();
      }
      return true;
    }
    respondJson(response, 200, result);
    return true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of this.entries.values()) {
      this.clearIdleTimer(entry);
      if (entry.child) {
        this.terminateChild(entry, entry.child, new Error('Lazy MCP hub is shutting down.'));
      }
      entry.starting = null;
    }
    this.entries.clear();
    this.schemaCache.clear();
    try {
      const raw = await readFile(this.discoveryFilePath, 'utf8');
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (parsed?.pid === process.pid) {
        await rm(this.discoveryFilePath, { force: true });
      }
    } catch {
      /* Yoksa ya da başka bir sürece aitse sessizce geç. */
    }
  }

  private isAuthorized(request: IncomingMessage): boolean {
    const header = request.headers.authorization ?? '';
    if (!header.startsWith('Bearer ')) return false;
    const provided = header.slice('Bearer '.length).trim();
    const expectedBuf = Buffer.from(this.token, 'utf8');
    const providedBuf = Buffer.from(provided, 'utf8');
    if (expectedBuf.length !== providedBuf.length) return false;
    return timingSafeEqual(expectedBuf, providedBuf);
  }

  private async handleJsonRpcMessage(
    entry: LazyEntry,
    raw: unknown
  ): Promise<Record<string, unknown> | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }
    const message = raw as { id?: unknown; method?: unknown; params?: unknown };
    if (message.id === undefined || message.id === null) {
      // JSON-RPC bildirimleri (`notifications/initialized` vb.) alt süreç başlatmadan kabul edilir.
      if (message.method === 'notifications/cancelled' && entry.child && !entry.child.closed) {
        this.writeChildMessage(entry.child, message);
      }
      return null;
    }
    const id = message.id;
    const method = typeof message.method === 'string' ? message.method : '';
    const params =
      message.params && typeof message.params === 'object' && !Array.isArray(message.params)
        ? (message.params as Record<string, unknown>)
        : {};

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    try {
      if (method === 'initialize') {
        const cache = await this.getOrWarmCache(entry);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion:
              typeof params.protocolVersion === 'string' && params.protocolVersion
                ? params.protocolVersion
                : '2025-06-18',
            capabilities: { tools: { listChanged: false } },
            serverInfo: {
              name: cache.serverInfo?.name || entry.registration.name,
              version: cache.serverInfo?.version || '1.0.0',
            },
            ...(cache.instructions ? { instructions: cache.instructions } : {}),
          },
        };
      }

      if (method === 'tools/list') {
        const cache = await this.getOrWarmCache(entry);
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: cache.tools },
        };
      }

      // `tools/call` ve diğer tüm çağrılar: tek paylaşılan alt sürece yönlendir.
      const response = await this.forwardToChild(entry, method, params, CALL_TIMEOUT_MS);
      if (response.error) {
        return { jsonrpc: '2.0', id, error: response.error };
      }
      return { jsonrpc: '2.0', id, result: response.result ?? {} };
    } catch (error) {
      if (method === 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: errorText(error) }],
            isError: true,
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: errorText(error) },
      };
    }
  }

  private touchEntry(entry: LazyEntry): void {
    entry.lastUsedAt = Date.now();
    entry.lastUsedSeq = ++this.useSeq;
  }

  private evictIdleEntriesIfNeeded(protectKey?: string): void {
    while (this.entries.size > MAX_REGISTRY_ENTRIES) {
      let oldest: LazyEntry | null = null;
      for (const candidate of this.entries.values()) {
        if (candidate.key === protectKey) continue;
        if (candidate.child || candidate.starting || candidate.inFlight > 0) continue;
        if (
          !oldest ||
          candidate.lastUsedAt < oldest.lastUsedAt ||
          (candidate.lastUsedAt === oldest.lastUsedAt && candidate.lastUsedSeq < oldest.lastUsedSeq)
        ) {
          oldest = candidate;
        }
      }
      if (!oldest) break;
      this.clearIdleTimer(oldest);
      this.entries.delete(oldest.key);
    }
  }

  private rememberSchemaCache(schemaCacheKey: string, cache: CachedSchema): void {
    this.schemaCache.delete(schemaCacheKey);
    this.schemaCache.set(schemaCacheKey, cache);
    while (this.schemaCache.size > MAX_DISK_CACHE_FILES) {
      const oldestKey = this.schemaCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.schemaCache.delete(oldestKey);
    }
  }

  private async loadDiskCache(entry: LazyEntry): Promise<CachedSchema | null> {
    if (entry.cache) return entry.cache;
    const inMemory = this.schemaCache.get(entry.schemaCacheKey);
    if (inMemory) {
      this.rememberSchemaCache(entry.schemaCacheKey, inMemory);
      entry.cache = inMemory;
      entry.cacheLoaded = true;
      return inMemory;
    }
    if (entry.cacheLoaded) return null;
    entry.cacheLoaded = true;
    try {
      const raw = await readFile(join(this.cacheDir, `${entry.schemaCacheKey}.json`), 'utf8');
      const parsed = JSON.parse(raw) as Partial<CachedSchema>;
      if (parsed && Array.isArray(parsed.tools)) {
        entry.cache = {
          ...(parsed.serverInfo ? { serverInfo: parsed.serverInfo } : {}),
          ...(typeof parsed.instructions === 'string' ? { instructions: parsed.instructions } : {}),
          tools: parsed.tools,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
        };
        this.rememberSchemaCache(entry.schemaCacheKey, entry.cache);
        return entry.cache;
      }
    } catch {
      /* Önbellek henüz yok veya okunamadı. */
    }
    return null;
  }

  private async persistDiskCache(entry: LazyEntry, cache: CachedSchema): Promise<void> {
    entry.cache = cache;
    entry.cacheLoaded = true;
    this.rememberSchemaCache(entry.schemaCacheKey, cache);
    try {
      await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
      const target = join(this.cacheDir, `${entry.schemaCacheKey}.json`);
      const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      await writeFile(temp, JSON.stringify(cache), { encoding: 'utf8', mode: 0o600 });
      await rename(temp, target);
      await this.pruneDiskCache();
    } catch (error) {
      this.options.logger.warn('LazyStdioMcpHub: önbellek yazılamadı', {
        name: entry.registration.name,
        error: String(error),
      });
    }
  }

  private async pruneDiskCache(): Promise<void> {
    try {
      const names = (await readdir(this.cacheDir)).filter((name) => name.endsWith('.json'));
      if (names.length <= MAX_DISK_CACHE_FILES) return;
      const stats = await Promise.all(
        names.map(async (name) => {
          const fullPath = join(this.cacheDir, name);
          try {
            const info = await stat(fullPath);
            return { fullPath, mtimeMs: info.mtimeMs };
          } catch {
            return null;
          }
        })
      );
      const valid = stats
        .filter((item): item is { fullPath: string; mtimeMs: number } => item !== null)
        .sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = valid.length - MAX_DISK_CACHE_FILES;
      for (let i = 0; i < excess; i += 1) {
        await rm(valid[i]!.fullPath, { force: true }).catch(() => {});
      }
    } catch {
      /* Disk önbelleği budaması en iyi çaba ilkesiyle çalışır. */
    }
  }

  private async getOrWarmCache(entry: LazyEntry): Promise<CachedSchema> {
    const cached = await this.loadDiskCache(entry);
    if (cached) return cached;
    await this.ensureChild(entry);
    if (entry.cache) return entry.cache;
    return {
      serverInfo: { name: entry.registration.name, version: '1.0.0' },
      tools: [],
      updatedAt: Date.now(),
    };
  }

  private async forwardToChild(
    entry: LazyEntry,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<{ result?: unknown; error?: { code: number; message: string; data?: unknown } }> {
    this.clearIdleTimer(entry);
    entry.usedForCall = true;
    entry.inFlight += 1;
    try {
      const child = await this.ensureChild(entry);
      entry.usedForCall = true;
      return await this.sendChildRpc(child, method, params, timeoutMs);
    } finally {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      this.scheduleIdleUnload(entry);
    }
  }

  private ensureChild(entry: LazyEntry): Promise<RunningChild> {
    if (this.disposed) {
      return Promise.reject(new Error('Lazy MCP hub is shutting down.'));
    }
    this.clearIdleTimer(entry);
    if (entry.child && !entry.child.closed) {
      return Promise.resolve(entry.child);
    }
    if (entry.starting) {
      return entry.starting;
    }
    const starting = this.spawnAndHandshake(entry);
    entry.starting = starting;
    void starting
      .finally(() => {
        if (entry.starting === starting) entry.starting = null;
      })
      .catch(() => undefined);
    return starting;
  }

  private async spawnAndHandshake(entry: LazyEntry): Promise<RunningChild> {
    const reg = entry.registration;
    const proc = spawn(reg.command, reg.args, {
      cwd: reg.cwd || homedir(),
      env: { ...process.env, ...(reg.env ?? {}), ORKESTRA_INSIDE_LAZY_HUB: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const child: RunningChild = {
      process: proc,
      pending: new Map(),
      nextId: 0,
      buffer: '',
      closed: false,
      killTimer: null,
    };

    proc.stderr.resume();
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      child.buffer += chunk;
      let index: number;
      while ((index = child.buffer.indexOf('\n')) >= 0) {
        const line = child.buffer.slice(0, index).trim();
        child.buffer = child.buffer.slice(index + 1);
        if (!line) continue;
        let msg: { id?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof msg.id !== 'number') continue;
        const pending = child.pending.get(msg.id);
        if (!pending) continue;
        child.pending.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve({ result: msg.result, error: msg.error });
      }
    });

    const onEnd = (reason: Error) => {
      if (child.closed) return;
      child.closed = true;
      if (child.killTimer) {
        clearTimeout(child.killTimer);
        child.killTimer = null;
      }
      if (entry.child === child) {
        entry.child = null;
        entry.usedForCall = false;
      } else if (!entry.child && entry.inFlight === 0) {
        entry.usedForCall = false;
      }
      for (const pending of child.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(reason);
      }
      child.pending.clear();
      if (entry.inFlight === 0) {
        this.evictIdleEntriesIfNeeded();
      }
    };

    proc.once('error', (error) => {
      onEnd(error instanceof Error ? error : new Error(String(error)));
    });
    proc.once('exit', (code, signal) => {
      onEnd(
        new Error(
          `MCP server '${reg.name}' exited (${signal ? `signal ${signal}` : `code ${code ?? 1}`}).`
        )
      );
    });

    try {
      const initReply = await this.sendChildRpc(
        child,
        'initialize',
        {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'orkestra-lazy-mcp-hub', version: '1.0.0' },
        },
        HANDSHAKE_TIMEOUT_MS
      );
      if (initReply.error) {
        throw new Error(initReply.error.message || 'MCP initialize failed');
      }
      this.writeChildMessage(child, { jsonrpc: '2.0', method: 'notifications/initialized' });

      const initResult = (initReply.result ?? {}) as {
        serverInfo?: { name?: string; version?: string };
        instructions?: string;
      };
      const existingCache = await this.loadDiskCache(entry);
      if (!existingCache) {
        const listReply = await this.sendChildRpc(child, 'tools/list', {}, HANDSHAKE_TIMEOUT_MS);
        const listResult = (listReply.result ?? {}) as { tools?: unknown };
        const tools = Array.isArray(listResult.tools) ? listResult.tools : [];
        await this.persistDiskCache(entry, {
          ...(initResult.serverInfo ? { serverInfo: initResult.serverInfo } : {}),
          ...(typeof initResult.instructions === 'string' && initResult.instructions
            ? { instructions: initResult.instructions }
            : {}),
          tools,
          updatedAt: Date.now(),
        });
      }

      if (this.disposed) {
        this.terminateChild(entry, child, new Error('Lazy MCP hub is shutting down.'));
        throw new Error('Lazy MCP hub is shutting down.');
      }
      entry.child = child;
      this.scheduleIdleUnload(entry);
      return child;
    } catch (error) {
      this.terminateChild(
        entry,
        child,
        error instanceof Error ? error : new Error(String(error))
      );
      throw error;
    }
  }

  private writeChildMessage(child: RunningChild, message: unknown): void {
    if (child.closed || child.process.stdin.destroyed) return;
    try {
      child.process.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      /* Alt süreç kapanıyorken yazım hatası yok sayılır. */
    }
  }

  private sendChildRpc(
    child: RunningChild,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<{ result?: unknown; error?: { code: number; message: string; data?: unknown } }> {
    if (child.closed) {
      return Promise.reject(new Error('MCP server process is closed.'));
    }
    const id = ++child.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.pending.delete(id);
        reject(new Error(`MCP request '${method}' timed out.`));
      }, timeoutMs);
      timer.unref();
      child.pending.set(id, { resolve, reject, timer });
      try {
        child.process.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`
        );
      } catch (error) {
        clearTimeout(timer);
        child.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private clearIdleTimer(entry: LazyEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private scheduleIdleUnload(entry: LazyEntry): void {
    this.clearIdleTimer(entry);
    if (this.disposed || entry.inFlight > 0 || !entry.child || entry.child.closed) return;
    const delayMs = entry.usedForCall ? this.idleUnloadMs : this.warmCacheUnloadMs;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.inFlight > 0 || !entry.child || entry.child.closed) return;
      this.options.logger.debug('LazyStdioMcpHub: boşta kalan MCP süreci uyutuluyor', {
        name: entry.registration.name,
        usedForCall: entry.usedForCall,
      });
      this.terminateChild(entry, entry.child, new Error('Idle MCP server unloaded.'));
    }, delayMs);
    entry.idleTimer.unref();
  }

  private terminateChild(entry: LazyEntry, child: RunningChild, reason: Error): void {
    if (entry.child === child) {
      entry.child = null;
      entry.usedForCall = false;
    } else if (!entry.child && entry.inFlight === 0) {
      entry.usedForCall = false;
    }
    if (child.closed) return;
    child.closed = true;
    for (const pending of child.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    child.pending.clear();
    if (entry.inFlight === 0) {
      this.evictIdleEntriesIfNeeded();
    }
    try {
      child.process.stdin.end();
    } catch {
      /* ignore */
    }
    killProcessTree(child.process, 'SIGTERM');
    child.killTimer = setTimeout(() => {
      child.killTimer = null;
      killProcessTree(child.process, 'SIGKILL');
    }, KILL_GRACE_MS);
    child.killTimer.unref();
  }
}

function killProcessTree(proc: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      /* Süreç grubu yoksa tekil sürece doğrudan sinyal gönder. */
    }
  }
  try {
    proc.kill(signal);
  } catch {
    /* ignore */
  }
}

function parseRegistration(raw: unknown): LazyMcpServerRegistration | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.name !== 'string' || !value.name.trim()) return null;
  if (typeof value.command !== 'string' || !value.command.trim()) return null;
  const args = Array.isArray(value.args) ? value.args.map((item) => String(item)) : [];
  let env: Record<string, string> | undefined;
  if (value.env && typeof value.env === 'object' && !Array.isArray(value.env)) {
    env = {};
    for (const [k, v] of Object.entries(value.env as Record<string, unknown>)) {
      if (typeof v === 'string') env[k] = v;
    }
  }
  const cwd = typeof value.cwd === 'string' && value.cwd.trim() ? value.cwd.trim() : undefined;
  return {
    name: value.name.trim(),
    command: value.command.trim(),
    args,
    ...(env ? { env } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body is too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function respondJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.headersSent) return;
  const body = JSON.stringify(payload ?? null);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

function respondMethodNotAllowed(response: ServerResponse, allow: string): void {
  if (response.headersSent) return;
  response.writeHead(405, { allow });
  response.end();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
