import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { access, chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from '@orkestra/shared/logger';

const execFileAsync = promisify(execFile);

export const HEY_SOVRA_LAUNCH_AGENT_LABEL = 'app.sovra.heysovra';
export const SOVRA_WAKE_DAEMON_HASH_ENV = 'SOVRA_WAKE_DAEMON_HASH';
const MAX_BRIDGE_BODY_BYTES = 16 * 1024;
const PYTHON_DEP_CHECK_ARGS = ['-c', 'import sherpa_onnx, numpy'] as const;
const SPEAKER_WORKER_TIMEOUT_MS = 5_000;
// Masaüstünde ses parmak izi işçisi (speaker_gate.py serve) 90 sn boşta kalınca kapatılır;
// yalnız yavaş Huawei sunucusunda (SOVRA_HEADLESS=1) 6 saat sıcak tutulur.
export const DESKTOP_SPEAKER_GATE_IDLE_UNLOAD_MS = 90_000;
export const HEADLESS_SPEAKER_GATE_IDLE_UNLOAD_MS = 6 * 60 * 60_000;

export function resolveSpeakerGateIdleUnloadMs(env: NodeJS.ProcessEnv = process.env): number {
  return env.SOVRA_HEADLESS === '1'
    ? HEADLESS_SPEAKER_GATE_IDLE_UNLOAD_MS
    : DESKTOP_SPEAKER_GATE_IDLE_UNLOAD_MS;
}

type SpeakerWorkerPending = {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type SpeakerWorkerHandle = {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly key: string;
  buffer: string;
  pending: SpeakerWorkerPending | null;
};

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
  /** Komut sesinin kısa ömürlü WAV kaydı (yalnız uygulama veri klasöründeki clips dizininden). */
  readonly audioPath?: string;
  /** Kayıt "Hey Sovra" sözünü de içeriyor mu (tek nefeste verilen komut). */
  readonly audioHasWake?: boolean;
};

export type WakeBridgeMetaUpdate = {
  readonly suppressUntilMs?: number;
  readonly hotwords?: readonly string[];
  readonly mediaDuckOnWake?: boolean;
  /** "Yalnızca benim sesim": açıkken servis kayıtlı ses parmak izine benzemeyen sesleri yok sayar. */
  readonly speakerLockEnabled?: boolean;
  /** Ses parmak izi benzerlik eşiği (0-1). */
  readonly speakerLockThreshold?: number;
  /** Bu ana kadar servis hiçbir sese tepki vermez (ses tanıtma kaydı sırasında). */
  readonly pauseUntilMs?: number;
};

export type SpeakerProfileStatus = {
  readonly available: boolean;
  readonly enrolled: boolean;
  readonly createdAt: number | null;
  readonly reason?: string;
};

export type SpeakerEnrollResult = {
  readonly ok: boolean;
  readonly enrolled: boolean;
  readonly error?: string;
  readonly voicedSeconds?: number;
};

export type SpeakerVerifyResult = {
  /** Ses parmak izi kontrolü yapılabildi mi (profil/model/ortam hazır mı). */
  readonly checked: boolean;
  readonly verified: boolean;
  readonly score: number | null;
};

/** Speaker gate betiğini çalıştırır; testlerde değiştirilebilir. */
export type SpeakerGateRunner = (
  pythonPath: string,
  args: readonly string[],
  options: { env: Record<string, string>; stdin?: Buffer; timeoutMs: number }
) => Promise<string>;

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
  readonly onPartial?: (text: string) => void;
  /** `false` dönerse Mac uyanmayı başka cihaza bırakır (servis sessiz kalır). */
  readonly onWake: (payload: WakeBridgePayload) => void | boolean | Promise<void | boolean>;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
  /** Testler için platform/ortam enjeksiyonu. */
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly uid?: number;
  readonly fs?: MacWakeDaemonFs;
  readonly exec?: MacWakeDaemonExec;
  readonly speakerGateRunner?: SpeakerGateRunner;
  readonly speakerWorkerTimeoutMs?: number;
  readonly speakerWorkerIdleUnloadMs?: number;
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

const defaultSpeakerGateRunner: SpeakerGateRunner = (pythonPath, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(pythonPath, [...args], {
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error('Ses parmak izi işlemi zaman aşımına uğradı.'));
    }, options.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', () => {});
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.stdin ?? Buffer.alloc(0));
  });

function parseLastJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]) as unknown;
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      // JSON olmayan satırı geç
    }
  }
  return null;
}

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
  private speakerLockEnabled = false;
  private speakerLockThreshold = 0;
  private pauseUntilMs = 0;
  private pendingInstallWhenPythonReady = false;
  private speakerWorker: SpeakerWorkerHandle | null = null;
  private speakerWorkerIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private speakerWorkerQueue: Promise<void> = Promise.resolve();
  private cachedSpeakerGateRuntime: { pythonPath: string; scriptPath: string } | null = null;
  private speakerGateResolvePromise: Promise<{ pythonPath: string; scriptPath: string } | null> | null =
    null;
  private speakerGateRuntimeGen = 0;
  private disposed = false;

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
    if (typeof meta.speakerLockEnabled === 'boolean') {
      this.speakerLockEnabled = meta.speakerLockEnabled;
    }
    if (
      typeof meta.speakerLockThreshold === 'number' &&
      Number.isFinite(meta.speakerLockThreshold) &&
      meta.speakerLockThreshold > 0 &&
      meta.speakerLockThreshold < 1
    ) {
      this.speakerLockThreshold = meta.speakerLockThreshold;
    }
    if (typeof meta.pauseUntilMs === 'number' && Number.isFinite(meta.pauseUntilMs)) {
      this.pauseUntilMs = Math.max(0, Math.round(meta.pauseUntilMs));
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
      speakerLockEnabled: this.speakerLockEnabled,
      ...(this.speakerLockThreshold > 0 ? { speakerLockThreshold: this.speakerLockThreshold } : {}),
      ...(this.pauseUntilMs > 0 ? { pauseUntilMs: this.pauseUntilMs } : {}),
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
    this.disposed = true;
    this.clearSpeakerWorkerIdleTimer();
    this.invalidateSpeakerGateRuntimeCache();
    this.killSpeakerWorker('Denetleyici kapatıldı.');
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
    const speakerGateContent = await this.fs
      .readFile(join(dirname(scriptPath), 'speaker_gate.py'), 'utf8')
      .catch(() => '');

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
    if (speakerGateContent) {
      hash.update('\0');
      hash.update(speakerGateContent);
    }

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

  // --- "Yalnızca benim sesim" (ses parmak izi) ------------------------------------------

  private invalidateSpeakerGateRuntimeCache(): void {
    this.speakerGateRuntimeGen += 1;
    this.cachedSpeakerGateRuntime = null;
    this.speakerGateResolvePromise = null;
  }

  private async resolveSpeakerGate(): Promise<{ pythonPath: string; scriptPath: string } | null> {
    if (this.cachedSpeakerGateRuntime) {
      return this.cachedSpeakerGateRuntime;
    }
    if (this.speakerGateResolvePromise) {
      return this.speakerGateResolvePromise;
    }

    const gen = this.speakerGateRuntimeGen;
    const resolveTask = async (): Promise<{ pythonPath: string; scriptPath: string } | null> => {
      if (this.platform !== 'darwin' && this.platform !== 'linux') return null;
      const daemonScript = await this.resolveWakeDaemonScript();
      const candidates = [
        daemonScript ? join(dirname(daemonScript), 'speaker_gate.py') : null,
        this.options.resourcesPath
          ? join(this.options.resourcesPath, 'hey-sovra', 'speaker_gate.py')
          : null,
        this.options.appPath
          ? join(this.options.appPath, 'resources', 'hey-sovra', 'speaker_gate.py')
          : null,
        join(this.options.userDataDir, 'hey-sovra', 'speaker_gate.py'),
      ].filter((entry): entry is string => Boolean(entry));

      let scriptPath: string | null = null;
      for (const candidate of candidates) {
        if (await this.fs.exists(candidate)) {
          scriptPath = candidate;
          break;
        }
      }
      if (!scriptPath) return null;
      const pythonPath = await this.resolvePythonPath();
      if (!pythonPath) return null;
      return { pythonPath, scriptPath };
    };

    const pending = resolveTask();
    this.speakerGateResolvePromise = pending;
    try {
      const resolved = await pending;
      if (resolved && !this.disposed && this.speakerGateRuntimeGen === gen) {
        this.cachedSpeakerGateRuntime = resolved;
      }
      return resolved;
    } finally {
      if (this.speakerGateResolvePromise === pending) {
        this.speakerGateResolvePromise = null;
      }
    }
  }

  private clearSpeakerWorkerIdleTimer(): void {
    if (this.speakerWorkerIdleTimer) {
      clearTimeout(this.speakerWorkerIdleTimer);
      this.speakerWorkerIdleTimer = null;
    }
  }

  private scheduleSpeakerWorkerIdleUnload(): void {
    this.clearSpeakerWorkerIdleTimer();
    if (this.disposed || !this.speakerWorker) return;
    const delayMs = this.options.speakerWorkerIdleUnloadMs ?? resolveSpeakerGateIdleUnloadMs();
    if (delayMs <= 0) return;
    this.speakerWorkerIdleTimer = setTimeout(() => {
      this.speakerWorkerIdleTimer = null;
      if (this.speakerWorker && !this.speakerWorker.pending) {
        this.killSpeakerWorker('Ses parmak izi işçisi boşta uyutuldu.');
      }
    }, delayMs);
    this.speakerWorkerIdleTimer.unref();
  }

  private killSpeakerWorker(reason = 'Ses parmak izi işçisi kapatıldı.'): void {
    this.clearSpeakerWorkerIdleTimer();
    const worker = this.speakerWorker;
    this.speakerWorker = null;
    if (!worker) return;

    if (worker.pending) {
      const pending = worker.pending;
      worker.pending = null;
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }

    try {
      worker.proc.stdin.end();
    } catch {
      // stdin zaten kapalı
    }

    const proc = worker.proc;
    if (!proc.killed && proc.exitCode === null) {
      try {
        proc.kill('SIGTERM');
      } catch {
        return;
      }
      const forceTimer = setTimeout(() => {
        if (!proc.killed && proc.exitCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // süreç zaten kapanmış
          }
        }
      }, 500);
      forceTimer.unref();
    }
  }

  private ensureSpeakerWorker(runtime: {
    pythonPath: string;
    scriptPath: string;
  }): SpeakerWorkerHandle {
    const key = `${runtime.pythonPath}\0${runtime.scriptPath}\0${this.options.userDataDir}`;
    if (
      this.speakerWorker &&
      this.speakerWorker.key === key &&
      !this.speakerWorker.proc.killed &&
      this.speakerWorker.proc.exitCode === null
    ) {
      return this.speakerWorker;
    }

    this.killSpeakerWorker('Ses parmak izi işçisi yenileniyor.');

    const proc = spawn(runtime.pythonPath, [runtime.scriptPath, 'serve'], {
      env: {
        ...process.env,
        SOVRA_USER_DATA_DIR: this.options.userDataDir,
        PYTHONUNBUFFERED: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const worker: SpeakerWorkerHandle = {
      proc,
      key,
      buffer: '',
      pending: null,
    };
    this.speakerWorker = worker;

    proc.stdout.on('data', (chunk: Buffer) => {
      worker.buffer += chunk.toString('utf8');
      while (true) {
        const nlIdx = worker.buffer.indexOf('\n');
        if (nlIdx === -1) break;
        const line = worker.buffer.slice(0, nlIdx).trim();
        worker.buffer = worker.buffer.slice(nlIdx + 1);
        if (!line) continue;
        if (worker.pending) {
          const pending = worker.pending;
          worker.pending = null;
          clearTimeout(pending.timer);
          pending.resolve(line);
        }
      }
    });
    proc.stderr.on('data', () => {});
    proc.stdin.on('error', () => {});
    proc.on('error', (error) => {
      this.invalidateSpeakerGateRuntimeCache();
      if (this.speakerWorker === worker) {
        this.killSpeakerWorker(error.message);
      } else if (worker.pending) {
        const pending = worker.pending;
        worker.pending = null;
        clearTimeout(pending.timer);
        pending.reject(error);
      }
    });
    proc.on('close', () => {
      if (this.speakerWorker === worker) {
        this.invalidateSpeakerGateRuntimeCache();
        this.killSpeakerWorker('Ses parmak izi işçisi beklenmedik biçimde kapandı.');
      } else if (worker.pending) {
        this.invalidateSpeakerGateRuntimeCache();
        const pending = worker.pending;
        worker.pending = null;
        clearTimeout(pending.timer);
        pending.reject(new Error('Ses parmak izi işçisi beklenmedik biçimde kapandı.'));
      }
    });

    return worker;
  }

  private requestSpeakerWorker(
    runtime: { pythonPath: string; scriptPath: string },
    payload: Record<string, unknown>,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    const run = async (): Promise<Record<string, unknown>> => {
      if (this.disposed) {
        throw new Error('Denetleyici kapatıldı.');
      }
      this.clearSpeakerWorkerIdleTimer();
      try {
        const worker = this.ensureSpeakerWorker(runtime);
        const line = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.invalidateSpeakerGateRuntimeCache();
            if (this.speakerWorker === worker) {
              this.killSpeakerWorker('Ses parmak izi işçisi zaman aşımına uğradı.');
            } else if (worker.pending) {
              const pending = worker.pending;
              worker.pending = null;
              pending.reject(new Error('Ses parmak izi işçisi zaman aşımına uğradı.'));
            }
          }, timeoutMs);
          worker.pending = { resolve, reject, timer };
          try {
            worker.proc.stdin.write(`${JSON.stringify(payload)}\n`);
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            if (this.speakerWorker === worker) {
              this.killSpeakerWorker(err.message);
            } else {
              clearTimeout(timer);
              worker.pending = null;
              reject(err);
            }
          }
        });
        const parsed = parseLastJsonLine(line);
        if (!parsed) {
          throw new Error('Ses parmak izi işçisi geçersiz yanıt döndü.');
        }
        return parsed;
      } finally {
        if (!this.disposed) {
          this.scheduleSpeakerWorkerIdleUnload();
        }
      }
    };

    const resultPromise = this.speakerWorkerQueue.then(run, run);
    this.speakerWorkerQueue = resultPromise.then(
      () => undefined,
      () => undefined
    );
    return resultPromise;
  }

  private async runSpeakerGate(
    args: readonly string[],
    options: { stdin?: Buffer; timeoutMs: number }
  ): Promise<Record<string, unknown> | null> {
    const runtime = await this.resolveSpeakerGate();
    if (!runtime) return null;
    const runner = this.options.speakerGateRunner ?? defaultSpeakerGateRunner;
    const stdout = await runner(runtime.pythonPath, [runtime.scriptPath, ...args], {
      env: { SOVRA_USER_DATA_DIR: this.options.userDataDir, PYTHONUNBUFFERED: '1' },
      ...(options.stdin ? { stdin: options.stdin } : {}),
      timeoutMs: options.timeoutMs,
    });
    return parseLastJsonLine(stdout);
  }

  async getSpeakerProfileStatus(): Promise<SpeakerProfileStatus> {
    try {
      const result = await this.runSpeakerGate(['status'], { timeoutMs: 15_000 });
      if (!result) {
        return {
          available: false,
          enrolled: false,
          createdAt: null,
          reason: 'Ses tanıma ortamı henüz hazır değil.',
        };
      }
      return {
        available: true,
        enrolled: result.enrolled === true,
        createdAt: typeof result.createdAt === 'number' ? result.createdAt : null,
      };
    } catch (error) {
      return {
        available: false,
        enrolled: false,
        createdAt: null,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Kullanıcının sesini `seconds` boyunca kaydedip ses parmak izi çıkarır. Kayıt sürerken
   * arka plan servisi hiçbir sese tepki vermez (kullanıcı "Hey Sovra" da diyecek).
   */
  async enrollSpeaker(seconds: number): Promise<SpeakerEnrollResult> {
    if (this.platform !== 'darwin') {
      return { ok: false, enrolled: false, error: 'Ses tanıtma yalnızca Mac üzerinde yapılır.' };
    }
    const clamped = Math.min(40, Math.max(8, Math.round(seconds)));
    // Model ilk seferde indirilir (~28 MB); kayıt ondan sonra başlar.
    try {
      const model = await this.runSpeakerGate(['ensure-model'], { timeoutMs: 180_000 });
      if (!model) {
        return { ok: false, enrolled: false, error: 'Ses tanıma ortamı henüz hazır değil.' };
      }
      if (model.ok !== true) {
        return {
          ok: false,
          enrolled: false,
          error: typeof model.error === 'string' ? model.error : 'Konuşmacı modeli indirilemedi.',
        };
      }
    } catch (error) {
      return {
        ok: false,
        enrolled: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    await this.updateBridgeMeta({ pauseUntilMs: Date.now() + (clamped + 8) * 1000 }).catch(
      () => {}
    );
    try {
      const result = await this.runSpeakerGate(['enroll', '--seconds', String(clamped)], {
        timeoutMs: (clamped + 60) * 1000,
      });
      if (!result) {
        return { ok: false, enrolled: false, error: 'Ses tanıma ortamı henüz hazır değil.' };
      }
      if (result.ok !== true) {
        return {
          ok: false,
          enrolled: false,
          error: typeof result.error === 'string' ? result.error : 'Ses tanıtılamadı.',
        };
      }
      return {
        ok: true,
        enrolled: true,
        ...(typeof result.voicedSeconds === 'number' ? { voicedSeconds: result.voicedSeconds } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        enrolled: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      await this.updateBridgeMeta({ pauseUntilMs: 0 }).catch(() => {});
    }
  }

  async clearSpeakerProfile(): Promise<void> {
    this.killSpeakerWorker('Ses parmak izi temizlendi.');
    await this.runSpeakerGate(['clear'], { timeoutMs: 15_000 }).catch(() => null);
  }

  /** 16 kHz mono PCM16 sesin kayıtlı kullanıcıya ait olup olmadığını ölçer. */
  async verifySpeaker(pcm16: Buffer, threshold: number): Promise<SpeakerVerifyResult> {
    if (this.disposed) {
      return { checked: false, verified: true, score: null };
    }
    try {
      let result: Record<string, unknown> | null = null;
      if (this.options.speakerGateRunner) {
        result = await this.runSpeakerGate(['verify', '--threshold', threshold.toFixed(3)], {
          stdin: pcm16,
          timeoutMs: 15_000,
        });
      } else {
        const runtime =
          this.speakerWorker &&
          !this.speakerWorker.proc.killed &&
          this.speakerWorker.proc.exitCode === null &&
          this.cachedSpeakerGateRuntime
            ? this.cachedSpeakerGateRuntime
            : await this.resolveSpeakerGate();
        if (!runtime) {
          return { checked: false, verified: true, score: null };
        }
        const workerTimeoutMs = this.options.speakerWorkerTimeoutMs ?? SPEAKER_WORKER_TIMEOUT_MS;
        try {
          result = await this.requestSpeakerWorker(
            runtime,
            {
              cmd: 'verify',
              threshold: Number(threshold.toFixed(3)),
              pcm16Base64: pcm16.toString('base64'),
            },
            workerTimeoutMs
          );
        } catch (workerError) {
          this.invalidateSpeakerGateRuntimeCache();
          this.killSpeakerWorker(
            workerError instanceof Error ? workerError.message : String(workerError)
          );
          if (this.disposed) {
            return { checked: false, verified: true, score: null };
          }
          this.options.logger?.debug(
            'Kalıcı ses parmak izi işçisi yanıt veremedi, tekil doğrulamaya geçiliyor',
            { error: workerError instanceof Error ? workerError.message : String(workerError) }
          );
          result = await this.runSpeakerGate(['verify', '--threshold', threshold.toFixed(3)], {
            stdin: pcm16,
            timeoutMs: 15_000,
          });
        }
      }
      if (!result || result.ok !== true) {
        return { checked: false, verified: true, score: null };
      }
      // Çok kısa ses (ör. "saat kaç"): karar verilemez; reddetmek yerine geçir. Uyanma anı
      // ayrıca kontrol edildiği için TV'nin tek başına komut vermesi yine engellenir.
      if (typeof result.score !== 'number') {
        return { checked: false, verified: true, score: null };
      }
      return {
        checked: true,
        verified: result.verified === true,
        score: result.score,
      };
    } catch {
      return { checked: false, verified: true, score: null };
    }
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

  /** Köprüye gelen kayıt yolunu yalnız uygulamanın kendi komut kaydı klasöründeyse kabul eder. */
  private acceptCommandClipPath(rawPath: string): string | undefined {
    const clipDir = resolve(this.options.userDataDir, 'hey-sovra', 'clips');
    const candidate = resolve(rawPath.trim());
    if (!candidate.toLowerCase().endsWith('.wav')) return undefined;
    if (dirname(candidate) !== clipDir) return undefined;
    return candidate;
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
    if (url !== '/wake' && url !== '/partial') {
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

    if (url === '/partial') {
      try {
        const value = JSON.parse(rawBody)?.text;
        if (typeof value !== 'string' || !value.trim()) {
          send(400, { ok: false });
          return;
        }
        this.options.onPartial?.(value.trim().slice(-4000));
        send(200, { ok: true });
      } catch {
        send(400, { ok: false });
      }
      return;
    }

    let commandText: string | undefined;
    let phase: WakeBridgePhase | undefined;
    let daemonCapturing: boolean | undefined;
    let score: number | undefined;
    let audioPath: string | undefined;
    let audioHasWake: boolean | undefined;
    if (rawBody.trim()) {
      try {
        const parsed = JSON.parse(rawBody) as {
          commandText?: unknown;
          phase?: unknown;
          daemonCapturing?: unknown;
          score?: unknown;
          audioPath?: unknown;
          audioHasWake?: unknown;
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
        if (typeof parsed.audioPath === 'string') {
          audioPath = this.acceptCommandClipPath(parsed.audioPath);
        }
        if (typeof parsed.audioHasWake === 'boolean') {
          audioHasWake = parsed.audioHasWake;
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
        ...(audioPath !== undefined ? { audioPath } : {}),
        ...(audioPath !== undefined && audioHasWake !== undefined ? { audioHasWake } : {}),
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
