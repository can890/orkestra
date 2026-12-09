import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { access, chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from '@orkestra/shared/logger';

const execFileAsync = promisify(execFile);

export const HEY_SOVRA_LAUNCH_AGENT_LABEL = 'app.sovra.heysovra';
export const SOVRA_WAKE_DAEMON_HASH_ENV = 'SOVRA_WAKE_DAEMON_HASH';
const MAX_BRIDGE_BODY_BYTES = 16 * 1024;
const PYTHON_DEP_CHECK_ARGS = ['-c', 'import sherpa_onnx, numpy'] as const;

export type MacWakeDaemonStatus = {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly running: boolean;
  readonly plistPath: string;
  readonly bridgePort: number | null;
  readonly reason?: string;
};

export type WakeBridgePhase = 'listening' | 'command' | 'cancelled';

export type WakeBridgePayload = {
  readonly source: 'daemon';
  readonly commandText?: string;
  readonly phase?: WakeBridgePhase;
  readonly daemonCapturing?: boolean;
  /** Uyanma sesinin gürültüye oranı (dB); Mac/telefon/saat hakemliğinde kullanılır. */
  readonly score?: number;
};

export type WakeBridgeMetaUpdate = {
  readonly suppressUntilMs?: number;
  readonly hotwords?: readonly string[];
  readonly mediaDuckOnWake?: boolean;
};

export type MacWakeDaemonFs = {
  mkdir: (path: string, options?: { recursive?: boolean; mode?: number }) => Promise<unknown>;
  readFile: (path: string, encoding: BufferEncoding) => Promise<string>;
  writeFile: (
    path: string,
    data: string,
    options?: { encoding?: BufferEncoding; mode?: number }
  ) => Promise<void>;
  rename: (oldPath: string, newPath: string) => Promise<void>;
  chmod: (path: string, mode: number) => Promise<void>;
  unlink: (path: string) => Promise<void>;
  exists: (path: string) => Promise<boolean>;
};

export type MacWakeDaemonExec = (
  file: string,
  args: readonly string[]
) => Promise<{ stdout: string; stderr: string }>;

export type MacWakeDaemonOptions = {
  readonly userDataDir: string;
  readonly resourcesPath?: string;
  readonly appPath?: string;
  readonly appVersion?: string;
  readonly deepLinkScheme?: string;
  /** `false` dönerse Mac uyanmayı başka cihaza bırakır (servis sessiz kalır). */
  readonly onWake: (payload: WakeBridgePayload) => void | boolean | Promise<void | boolean>;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
  /** Testler için platform/ortam enjeksiyonu. */
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly uid?: number;
  readonly fs?: MacWakeDaemonFs;
  readonly exec?: MacWakeDaemonExec;
};

const defaultFs: MacWakeDaemonFs = {
  mkdir: (p, opts) => mkdir(p, opts),
  readFile: (p, encoding) => readFile(p, encoding),
  writeFile: (p, data, opts) => writeFile(p, data, opts),
  rename: (oldPath, newPath) => rename(oldPath, newPath),
  chmod: (p, mode) => chmod(p, mode),
  unlink: (p) => unlink(p),
  exists: async (p) => {
    try {
      await access(p);
      return true;
    } catch {
      return false;
    }
  },
};

const defaultExec: MacWakeDaemonExec = async (file, args) => {
  const result = await execFileAsync(file, [...args], { timeout: 10_000 });
  return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
};

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildLaunchAgentPlist(params: {
  label: string;
  pythonPath: string;
  scriptPath: string;
  logPath: string;
  env: Record<string, string>;
}): string {
  const envEntries = Object.entries(params.env)
    .map(
      ([k, v]) =>
        `      <key>${escapeXml(k)}</key>\n      <string>${escapeXml(v)}</string>`
    )
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(params.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(params.pythonPath)}</string>`,
    `    <string>${escapeXml(params.scriptPath)}</string>`,
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envEntries,
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(params.logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(params.logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function extractPlistEnvValue(plistContent: string, key: string): string | null {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`<key>${escapedKey}</key>\\s*<string>([^<]*)</string>`);
  const match = plistContent.match(pattern);
  return match ? match[1] : null;
}

function constantTimeTokenMatch(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * macOS üzerinde Sovra uygulaması kapalıyken bile "Hey Sovra" dinleyebilen LaunchAgent
 * servisini ve uygulama açıkken çalışan yerel 127.0.0.1 uyandırma HTTP köprüsünü yönetir.
 */
export class MacWakeDaemonController {
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly uid: number;
  private readonly fs: MacWakeDaemonFs;
  private readonly exec: MacWakeDaemonExec;

  private server: Server | null = null;
  private bridgePort: number | null = null;
  private bridgeToken: string | null = null;
  private suppressUntilMs = 0;
  private hotwords: string[] = [];
  private mediaDuckOnWake = true;
  private pendingInstallWhenPythonReady = false;

  constructor(private readonly options: MacWakeDaemonOptions) {
    this.platform = options.platform ?? process.platform;
    this.homeDir = options.homeDir ?? homedir();
    this.uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501);
    this.fs = options.fs ?? defaultFs;
    this.exec = options.exec ?? defaultExec;
  }

  get plistPath(): string {
    return join(this.homeDir, 'Library', 'LaunchAgents', `${HEY_SOVRA_LAUNCH_AGENT_LABEL}.plist`);
  }

  get primaryBridgePath(): string {
    return join(this.homeDir, '.local', 'share', 'orkestra', 'hey-sovra-bridge.json');
  }

  get secondaryBridgePath(): string {
    return join(this.options.userDataDir, 'hey-sovra', 'bridge.json');
  }

  private get logPath(): string {
    return join(this.homeDir, 'Library', 'Logs', 'Sovra', 'hey-sovra-daemon.log');
  }

  private get domainTarget(): string {
    return `gui/${this.uid}`;
  }

  private get serviceTarget(): string {
    return `${this.domainTarget}/${HEY_SOVRA_LAUNCH_AGENT_LABEL}`;
  }

  private get launchAgentPathEnv(): string {
    return `${join(this.homeDir, '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  }

  /**
   * Uygulama açıkken daemon'ın anında uyandırma gönderebilmesi için 127.0.0.1 üzerinde
   * rastgele port ve 32-bayt gizli jeton ile yerel HTTP köprüsü başlatır.
   * Kurulu LaunchAgent varsa betik/sürüm/Python değişikliğini denetleyip otomatik yeniler.
   */
  async startBridge(): Promise<{ port: number; token: string } | null> {
    if (this.server && this.bridgePort !== null && this.bridgeToken) {
      await this.reconcileLaunchAgent().catch(() => {});
      return { port: this.bridgePort, token: this.bridgeToken };
    }

    const token = randomBytes(32).toString('hex');
    const server = createServer((req, res) => {
      void this.handleBridgeRequest(req, res, token);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      return null;
    }

    this.server = server;
    this.bridgePort = address.port;
    this.bridgeToken = token;

    await this.persistBridgeFiles();
    await this.reconcileLaunchAgent().catch((error) => {
      this.options.logger?.warn('Hey Sovra LaunchAgent sürüm eşitlemesi atlandı', {
        error: error instanceof Error ? error.message : String(error),
      });
    });

    return { port: address.port, token };
  }

  /**
   * Yankı bastırma penceresi (`suppressUntilMs`), proje anahtar kelimeleri (`hotwords`) ve
   * medya kısma tercihini (`mediaDuckOnWake`) ek port açmadan köprü JSON dosyasına yazar.
   */
  async updateBridgeMeta(meta: WakeBridgeMetaUpdate): Promise<void> {
    if (typeof meta.suppressUntilMs === 'number' && Number.isFinite(meta.suppressUntilMs)) {
      this.suppressUntilMs = Math.max(0, Math.round(meta.suppressUntilMs));
    }
    if (Array.isArray(meta.hotwords)) {
      const cleaned = [
        ...new Set(
          meta.hotwords
            .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
            .filter((entry) => entry.length >= 2)
        ),
      ].slice(0, 64);
      this.hotwords = cleaned;
    }
    if (typeof meta.mediaDuckOnWake === 'boolean') {
      this.mediaDuckOnWake = meta.mediaDuckOnWake;
    }
    if (this.bridgePort === null || !this.bridgeToken) return;
    await this.persistBridgeFiles();
  }

  async setSuppressUntil(untilMs: number): Promise<void> {
    await this.updateBridgeMeta({ suppressUntilMs: untilMs });
  }

  private async persistBridgeFiles(): Promise<void> {
    if (this.bridgePort === null || !this.bridgeToken) return;
    const payload = JSON.stringify({
      port: this.bridgePort,
      token: this.bridgeToken,
      pid: process.pid,
      updatedAt: Date.now(),
      suppressUntilMs: this.suppressUntilMs,
      hotwords: this.hotwords,
      mediaDuckOnWake: this.mediaDuckOnWake,
    });
    await this.writeBridgeFile(this.primaryBridgePath, payload);
    if (this.secondaryBridgePath !== this.primaryBridgePath) {
      await this.writeBridgeFile(this.secondaryBridgePath, payload);
    }
  }

  async stopBridge(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.bridgePort = null;
    this.bridgeToken = null;

    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    await this.fs.unlink(this.primaryBridgePath).catch(() => {});
    if (this.secondaryBridgePath !== this.primaryBridgePath) {
      await this.fs.unlink(this.secondaryBridgePath).catch(() => {});
    }
  }

  async getStatus(): Promise<MacWakeDaemonStatus> {
    if (this.platform !== 'darwin') {
      return {
        supported: false,
        installed: false,
        running: false,
        plistPath: this.plistPath,
        bridgePort: this.bridgePort,
        reason: 'Arka plan uyandırma servisi şu anda yalnızca macOS üzerinde destekleniyor.',
      };
    }

    if (this.pendingInstallWhenPythonReady) {
      const readyPython = await this.resolvePythonPath();
      if (readyPython) {
        return this.installLaunchAgent();
      }
    }

    const installed = await this.fs.exists(this.plistPath);
    if (!installed) {
      return {
        supported: true,
        installed: false,
        running: false,
        plistPath: this.plistPath,
        bridgePort: this.bridgePort,
      };
    }

    const running = await this.checkLaunchAgentRunning();
    return {
      supported: true,
      installed,
      running,
      plistPath: this.plistPath,
      bridgePort: this.bridgePort,
    };
  }

  /**
   * Kurulu LaunchAgent plist'inin içerik karmasını (`wake_daemon.py` + `mic_capture.swift` +
   * Python yolu + uygulama sürümü) mevcut kaynaklarla karşılaştırır; farklıysa plist'i
   * güncelleyip servisi yeniden başlatır.
   */
  async reconcileLaunchAgent(): Promise<boolean> {
    if (this.platform !== 'darwin') return false;

    const plistExists = await this.fs.exists(this.plistPath);
    if (!plistExists && !this.pendingInstallWhenPythonReady) {
      return false;
    }

    const scriptPath = await this.resolveWakeDaemonScript();
    if (!scriptPath) return false;

    const pythonPath = await this.resolvePythonPath();
    if (!pythonPath) {
      // venv hâlâ kuruluyorsa mevcut plist'i bozuk bir sistem Python'ı ile ezme.
      return false;
    }

    if (!plistExists && this.pendingInstallWhenPythonReady) {
      const installed = await this.installLaunchAgent();
      return installed.installed;
    }

    const expectedHash = await this.computeDaemonContentHash(scriptPath, pythonPath);
    let existingPlist = '';
    try {
      existingPlist = await this.fs.readFile(this.plistPath, 'utf8');
    } catch {
      existingPlist = '';
    }
    const currentHash = extractPlistEnvValue(existingPlist, SOVRA_WAKE_DAEMON_HASH_ENV);

    if (currentHash === expectedHash) {
      return false;
    }

    this.options.logger?.info('Hey Sovra LaunchAgent güncel sürümle eşitleniyor', {
      previousHash: currentHash ?? 'none',
      nextHash: expectedHash,
      pythonPath,
    });
    const refreshed = await this.installLaunchAgent();
    return refreshed.installed;
  }

  async installLaunchAgent(): Promise<MacWakeDaemonStatus> {
    if (this.platform !== 'darwin') {
      return this.getStatus();
    }

    const scriptPath = await this.resolveWakeDaemonScript();
    if (!scriptPath) {
      return {
        supported: true,
        installed: false,
        running: false,
        plistPath: this.plistPath,
        bridgePort: this.bridgePort,
        reason: 'Arka plan uyandırma betiği bulunamadı.',
      };
    }

    const pythonPath = await this.resolvePythonPath();
    if (!pythonPath) {
      this.pendingInstallWhenPythonReady = true;
      return {
        supported: true,
        installed: false,
        running: false,
        plistPath: this.plistPath,
        bridgePort: this.bridgePort,
        reason:
          'Türkçe ses tanıma ortamı (streaming-stt venv) henüz hazır değil; kurulum bitince otomatik başlatılacak.',
      };
    }

    this.pendingInstallWhenPythonReady = false;
    await this.fs.mkdir(dirname(this.plistPath), { recursive: true });
    await this.fs.mkdir(dirname(this.logPath), { recursive: true });

    const resolvedResourcesDir = dirname(dirname(scriptPath));
    const daemonHash = await this.computeDaemonContentHash(scriptPath, pythonPath);
    const plistContent = buildLaunchAgentPlist({
      label: HEY_SOVRA_LAUNCH_AGENT_LABEL,
      pythonPath,
      scriptPath,
      logPath: this.logPath,
      env: {
        SOVRA_USER_DATA_DIR: this.options.userDataDir,
        SOVRA_RESOURCES_DIR: resolvedResourcesDir,
        SOVRA_WAKE_BRIDGE_FILE: this.primaryBridgePath,
        SOVRA_DEEP_LINK_SCHEME: this.options.deepLinkScheme ?? 'orkestra',
        [SOVRA_WAKE_DAEMON_HASH_ENV]: daemonHash,
        PATH: this.launchAgentPathEnv,
        PYTHONUNBUFFERED: '1',
      },
    });

    await this.fs.writeFile(this.plistPath, plistContent, { encoding: 'utf8', mode: 0o644 });

    // Önce varsa eski örneği sessizce kaldır, sonra yeniden başlat. `bootout` eşzamansızdır:
    // servis tamamen kalkmadan `bootstrap` "5: Input/output error" ile düşer ve dinleyici
    // kurulumdan sonra hiç açılmıyordu. Bu yüzden kalkmasını bekle ve birkaç kez dene.
    await this.exec('launchctl', ['bootout', this.serviceTarget]).catch(() => {});
    await this.waitForServiceGone();
    try {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await this.exec('launchctl', ['bootstrap', this.domainTarget, this.plistPath]);
          lastError = null;
          break;
        } catch (bootstrapError) {
          lastError = bootstrapError;
          // Hâlâ yüklüyse (ör. başka bir süreç zaten başlattıysa) yeniden başlatmak yeterli.
          if (await this.isServiceLoaded()) {
            lastError = null;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
      if (lastError) throw lastError;
      await this.exec('launchctl', ['kickstart', '-k', this.serviceTarget]).catch(() => {});
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.options.logger?.warn('Hey Sovra LaunchAgent başlatılamadı', { reason });
      return {
        supported: true,
        installed: true,
        running: false,
        plistPath: this.plistPath,
        bridgePort: this.bridgePort,
        reason,
      };
    }

    return this.getStatus();
  }

  private async isServiceLoaded(): Promise<boolean> {
    try {
      await this.exec('launchctl', ['print', this.serviceTarget]);
      return true;
    } catch {
      return false;
    }
  }

  /** `bootout` sonrası servis launchd'den tamamen kalkana kadar (en çok ~3 sn) bekler. */
  private async waitForServiceGone(): Promise<void> {
    for (let i = 0; i < 15; i += 1) {
      if (!(await this.isServiceLoaded())) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  async uninstallLaunchAgent(): Promise<MacWakeDaemonStatus> {
    if (this.platform !== 'darwin') {
      return this.getStatus();
    }

    this.pendingInstallWhenPythonReady = false;
    await this.exec('launchctl', ['bootout', this.serviceTarget]).catch(() => {});
    await this.fs.unlink(this.plistPath).catch(() => {});
    return this.getStatus();
  }

  async dispose(): Promise<void> {
    await this.stopBridge();
  }

  private async checkLaunchAgentRunning(): Promise<boolean> {
    try {
      const { stdout } = await this.exec('launchctl', ['print', this.serviceTarget]);
      // Çökme döngüsündeki (spawn scheduled / waiting) servisleri çalışıyor diye raporlama.
      if (
        /state\s*=\s*(spawn scheduled|waiting|not running|exited|stopped|xpcproxy)/i.test(stdout)
      ) {
        return false;
      }
      if (/state\s*=\s*running/i.test(stdout)) return true;
      const pidMatch = stdout.match(/\bpid\s*=\s*(\d+)/i);
      return Boolean(pidMatch && Number(pidMatch[1]) > 0);
    } catch {
      return false;
    }
  }

  private async computeDaemonContentHash(scriptPath: string, pythonPath: string): Promise<string> {
    const hash = createHash('sha256');
    const scriptContent = await this.fs.readFile(scriptPath, 'utf8').catch(() => '');
    const swiftPath = join(dirname(scriptPath), 'mic_capture.swift');
    const swiftContent = await this.fs.readFile(swiftPath, 'utf8').catch(() => '');

    hash.update(scriptPath);
    hash.update('\0');
    hash.update(pythonPath);
    hash.update('\0');
    hash.update(this.options.appVersion ?? '');
    hash.update('\0');
    hash.update(this.options.deepLinkScheme ?? 'orkestra');
    hash.update('\0');
    hash.update(this.launchAgentPathEnv);
    hash.update('\0');
    hash.update(scriptContent);
    hash.update('\0');
    hash.update(swiftContent);

    return hash.digest('hex').slice(0, 16);
  }

  private async resolveWakeDaemonScript(): Promise<string | null> {
    const candidates = [
      this.options.resourcesPath
        ? join(this.options.resourcesPath, 'hey-sovra', 'wake_daemon.py')
        : null,
      this.options.appPath
        ? join(this.options.appPath, 'resources', 'hey-sovra', 'wake_daemon.py')
        : null,
    ].filter((entry): entry is string => Boolean(entry));

    for (const candidate of candidates) {
      if (await this.fs.exists(candidate)) return candidate;
    }
    return null;
  }

  private async hasRequiredPythonPackages(pythonPath: string): Promise<boolean> {
    try {
      await this.exec(pythonPath, PYTHON_DEP_CHECK_ARGS);
      return true;
    } catch {
      return false;
    }
  }

  private async resolvePythonPath(): Promise<string | null> {
    const venvCandidates = [
      this.options.resourcesPath
        ? join(this.options.resourcesPath, 'streaming-stt', 'venv', 'bin', 'python')
        : null,
      join(this.options.userDataDir, 'streaming-stt', 'venv', 'bin', 'python'),
      join(this.homeDir, '.local', 'share', 'orkestra', 'streaming-stt', 'venv', 'bin', 'python'),
    ].filter((entry): entry is string => Boolean(entry));

    for (const candidate of venvCandidates) {
      if ((await this.fs.exists(candidate)) && (await this.hasRequiredPythonPackages(candidate))) {
        return candidate;
      }
    }

    const systemCandidates = [
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
      '/usr/bin/python3',
    ];
    for (const candidate of systemCandidates) {
      if ((await this.fs.exists(candidate)) && (await this.hasRequiredPythonPackages(candidate))) {
        return candidate;
      }
    }

    return null;
  }

  private async writeBridgeFile(filePath: string, payload: string): Promise<void> {
    const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await this.fs.mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      await this.fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await this.fs.chmod(tmpPath, 0o600);
      await this.fs.rename(tmpPath, filePath);
    } catch (error) {
      await this.fs.unlink(tmpPath).catch(() => {});
      this.options.logger?.warn('Hey Sovra köprü dosyası yazılamadı', {
        filePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async handleBridgeRequest(
    req: IncomingMessage,
    res: ServerResponse,
    expectedToken: string
  ): Promise<void> {
    const send = (status: number, body: Record<string, unknown>) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    if (req.method !== 'POST') {
      send(405, { ok: false, error: 'method_not_allowed' });
      return;
    }

    const url = req.url?.split('?')[0] ?? '';
    if (url !== '/wake') {
      send(404, { ok: false, error: 'not_found' });
      return;
    }

    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token || !constantTimeTokenMatch(expectedToken, token)) {
      send(401, { ok: false, error: 'unauthorized' });
      return;
    }

    let rawBody = '';
    try {
      for await (const chunk of req) {
        rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        if (rawBody.length > MAX_BRIDGE_BODY_BYTES) {
          send(413, { ok: false, error: 'payload_too_large' });
          return;
        }
      }
    } catch {
      send(400, { ok: false, error: 'read_failed' });
      return;
    }

    let commandText: string | undefined;
    let phase: WakeBridgePhase | undefined;
    let daemonCapturing: boolean | undefined;
    let score: number | undefined;
    if (rawBody.trim()) {
      try {
        const parsed = JSON.parse(rawBody) as {
          commandText?: unknown;
          phase?: unknown;
          daemonCapturing?: unknown;
          score?: unknown;
        };
        if (typeof parsed.commandText === 'string' && parsed.commandText.trim()) {
          commandText = parsed.commandText.trim().slice(0, 4000);
        }
        if (
          parsed.phase === 'listening' ||
          parsed.phase === 'command' ||
          parsed.phase === 'cancelled'
        ) {
          phase = parsed.phase;
        }
        if (typeof parsed.daemonCapturing === 'boolean') {
          daemonCapturing = parsed.daemonCapturing;
        }
        if (typeof parsed.score === 'number' && Number.isFinite(parsed.score)) {
          score = Math.max(-60, Math.min(120, parsed.score));
        }
      } catch {
        send(400, { ok: false, error: 'invalid_json' });
        return;
      }
    }

    try {
      const wakePayload: WakeBridgePayload = {
        source: 'daemon',
        ...(commandText !== undefined ? { commandText } : {}),
        ...(phase !== undefined ? { phase } : {}),
        ...(daemonCapturing !== undefined ? { daemonCapturing } : {}),
        ...(score !== undefined ? { score } : {}),
      };
      const result = await this.options.onWake(wakePayload);
      send(200, { ok: true, granted: result !== false });
    } catch (error) {
      this.options.logger?.warn('Hey Sovra uyandırma köprüsü isteği işlenemedi', {
        error: error instanceof Error ? error.message : String(error),
      });
      send(500, { ok: false, error: 'wake_failed' });
    }
  }
}
