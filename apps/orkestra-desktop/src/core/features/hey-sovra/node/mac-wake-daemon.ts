import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { access, chmod, mkdir, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from '@orkestra/shared/logger';

const execFileAsync = promisify(execFile);

export const HEY_SOVRA_LAUNCH_AGENT_LABEL = 'app.sovra.heysovra';
const MAX_BRIDGE_BODY_BYTES = 16 * 1024;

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
};

export type WakeBridgeMetaUpdate = {
  readonly suppressUntilMs?: number;
  readonly hotwords?: readonly string[];
};

export type MacWakeDaemonFs = {
  mkdir: (path: string, options?: { recursive?: boolean; mode?: number }) => Promise<unknown>;
  writeFile: (path: string, data: string, options?: { encoding?: BufferEncoding; mode?: number }) => Promise<void>;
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
  readonly deepLinkScheme?: string;
  readonly onWake: (payload: WakeBridgePayload) => void | Promise<void>;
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
  writeFile: (p, data, opts) => writeFile(p, data, opts),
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

  /**
   * Uygulama açıkken daemon'ın anında uyandırma gönderebilmesi için 127.0.0.1 üzerinde
   * rastgele port ve 32-bayt gizli jeton ile yerel HTTP köprüsü başlatır.
   */
  async startBridge(): Promise<{ port: number; token: string } | null> {
    if (this.server && this.bridgePort !== null && this.bridgeToken) {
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

    return { port: address.port, token };
  }

  /**
   * Yankı bastırma penceresi (`suppressUntilMs`) ve güncel proje anahtar kelimelerini
   * (`hotwords`) ek port açmadan doğrudan köprü JSON dosyasına yazar.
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
    await this.fs.mkdir(dirname(this.plistPath), { recursive: true });
    await this.fs.mkdir(dirname(this.logPath), { recursive: true });

    const resolvedResourcesDir = dirname(dirname(scriptPath));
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
        PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        PYTHONUNBUFFERED: '1',
      },
    });

    await this.fs.writeFile(this.plistPath, plistContent, { encoding: 'utf8', mode: 0o644 });

    // Önce varsa eski örneği sessizce kaldır, sonra yeniden başlat.
    await this.exec('launchctl', ['bootout', this.serviceTarget]).catch(() => {});
    try {
      await this.exec('launchctl', ['bootstrap', this.domainTarget, this.plistPath]);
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

  async uninstallLaunchAgent(): Promise<MacWakeDaemonStatus> {
    if (this.platform !== 'darwin') {
      return this.getStatus();
    }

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
      if (/state\s*=\s*running/i.test(stdout)) return true;
      if (/pid\s*=\s*\d+/i.test(stdout)) return true;
      // Mock ya da eski launchctl çıktısı boş değilse yüklü/aktif kabul et
      return stdout.trim().length > 0 && !/state\s*=\s*(not running|exited|stopped)/i.test(stdout);
    } catch {
      return false;
    }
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

  private async resolvePythonPath(): Promise<string> {
    const candidates = [
      this.options.resourcesPath
        ? join(this.options.resourcesPath, 'streaming-stt', 'venv', 'bin', 'python')
        : null,
      join(this.options.userDataDir, 'streaming-stt', 'venv', 'bin', 'python'),
      join(this.homeDir, '.local', 'share', 'orkestra', 'streaming-stt', 'venv', 'bin', 'python'),
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
      '/usr/bin/python3',
    ].filter((entry): entry is string => Boolean(entry));

    for (const candidate of candidates) {
      if (await this.fs.exists(candidate)) return candidate;
    }
    return '/usr/bin/python3';
  }

  private async writeBridgeFile(filePath: string, payload: string): Promise<void> {
    try {
      await this.fs.mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      await this.fs.writeFile(filePath, payload, { encoding: 'utf8', mode: 0o600 });
      await this.fs.chmod(filePath, 0o600);
    } catch (error) {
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
    if (rawBody.trim()) {
      try {
        const parsed = JSON.parse(rawBody) as {
          commandText?: unknown;
          phase?: unknown;
          daemonCapturing?: unknown;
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
      };
      await this.options.onWake(wakePayload);
      send(200, { ok: true });
    } catch (error) {
      this.options.logger?.warn('Hey Sovra uyandırma köprüsü isteği işlenemedi', {
        error: error instanceof Error ? error.message : String(error),
      });
      send(500, { ok: false, error: 'wake_failed' });
    }
  }
}
