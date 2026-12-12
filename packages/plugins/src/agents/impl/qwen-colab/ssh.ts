import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type ColabGpuTier =
  | 'G4'
  | 'H100'
  | 'A100'
  | 'A100_HM'
  | 'L4'
  | 'T4'
  | 'T4_HM'
  | 'CPU'
  | 'CPU_HM'
  | 'V5E1'
  | 'V6E1';

export interface ColabHardwareInfo {
  gpuName: string | null;
  gpuShort: string | null;
  vramTotalMb: number | null;
  vramUsedMb: number | null;
  gpuUtilPct: number | null;
  cpuCores: number | null;
  ramGb: number | null;
  /** Anlık kullanılan RAM (GB). */
  ramUsedGb?: number | null;
  /** Anlık kalan / kullanılabilir RAM (GB). */
  ramFreeGb?: number | null;
  /** Toplam SSD / disk alanı (GB). */
  diskTotalGb?: number | null;
  /** Kullanılan SSD / disk alanı (GB). */
  diskUsedGb?: number | null;
  /** Kalan (boş) SSD / disk alanı (GB). */
  diskFreeGb?: number | null;
}

export type ColabOffloadMode = 'hybrid' | 'colab_all' | 'off';

export interface ColabComputeConfig {
  autoOffloadEnabled: boolean;
  /** Komut yönlendirme modu: hibrit, tümü Colab veya kapalı. */
  offloadMode?: ColabOffloadMode;
  /** Darboğaz algılandığında otomatik yedek L4/T4 makine açıp iş bitince kapatma. */
  autoScaleEnabled?: boolean;
  computeIdleTimeoutMinutes: number;
  aiIdleTimeoutMinutes: number;
}

/** Boşta kalınca kapanma süreleri (dakika); kullanıcı arayüzden değiştirebilir. */
export const DEFAULT_COMPUTE_IDLE_MINUTES = 120;
export const DEFAULT_AI_IDLE_MINUTES = 120;
export const MIN_COMPUTE_IDLE_MINUTES = 5;
export const MAX_COMPUTE_IDLE_MINUTES = 720;
export const MIN_AI_IDLE_MINUTES = 5;
export const MAX_AI_IDLE_MINUTES = 720;
/** Önceki sürümlerin varsayılanları; bunlar elle seçilmemişti, yeni varsayılana taşınır. */
export const LEGACY_DEFAULT_COMPUTE_IDLE_MINUTES = 30;
export const LEGACY_DEFAULT_AI_IDLE_MINUTES = 60;

export const COLAB_COMPUTE_DIR = '/content/.sovra-compute';
export const COLAB_COMPUTE_JOBS_DIR = `${COLAB_COMPUTE_DIR}/jobs`;
export const COLAB_GUARD_SCRIPT_PATH = '/content/.sovra-colab-guard.py';

const VALID_COLAB_SESSION_RE = /^[A-Za-z0-9._-]+$/;

export interface RemoteComputeActivity {
  activeJobs: number;
  lastActivityAt: number | null;
}

export function assertValidColabSessionName(session: string): string {
  if (typeof session !== 'string' || !VALID_COLAB_SESSION_RE.test(session)) {
    throw new Error(
      `Geçersiz Colab oturum adı: ${JSON.stringify(session)} (yalnızca harf, rakam, ".", "_" ve "-" kullanılabilir)`
    );
  }
  return session;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildColabProcessEnv(
  env: Record<string, string | undefined> = process.env
): NodeJS.ProcessEnv {
  const home = env.HOME || homedir();
  return {
    ...env,
    PATH: `${join(home, '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:${env.PATH ?? ''}`,
  };
}

export function buildColabSshArgs(
  colabBin: string,
  session: string,
  extraArgs: string[] = [],
  options?: { force?: boolean; cmdMode?: boolean }
): string[] {
  const validSession = assertValidColabSessionName(session);
  const forceFlag = options?.force === true ? ' --force' : '';
  // Komut modu, `colab ssh -s X -- CMD` ile aynı köprüdür: oturum yoksa YENİ MAKİNE AÇMAZ
  // (düz --proxy-mode -s X eksik oturumu kendiliğinden oluşturup kredi harcar).
  const modeFlag = options?.cmdMode === true ? ' --colab-internal-mode cmd' : '';
  return [
    '-o',
    `ProxyCommand=${shellQuote(colabBin)} ssh --proxy-mode${forceFlag} -s ${shellQuote(validSession)}${modeFlag}`,
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    'UserKnownHostsFile=/dev/null',
    '-o',
    'ServerAliveInterval=30',
    ...extraArgs,
  ];
}

// Colab bir çalışma zamanına aynı anda yalnızca TEK SSH bağlantısına izin verir: ikinci
// `colab ssh` ya öncekini koparır ya da HTTP 429 ile reddedilir. Bu yüzden tüm komutlar,
// dosya aktarımları ve yapay zekâ tüneli tek bir OpenSSH ana bağlantısı (ControlMaster)
// içinde kanal olarak taşınır. Soket yolu sabit olduğu için diğer Sovra süreçleri de aynı
// ana bağlantıyı paylaşır.
const COLAB_MUX_REMOTE_PREFIX = 'cd /content 2>/dev/null || true;';
const COLAB_MUX_READY_TIMEOUT_MS = 45_000;
const COLAB_MUX_ALIVE_CACHE_MS = 1_500;
const COLAB_MUX_SESSION_LIMIT_BACKOFF_MS = [150, 300, 500, 800, 1200, 1500] as const;
export const COLAB_SSHD_MAX_SESSIONS = 100;

interface ColabSshMasterHandle {
  proc: ChildProcess;
  controlPath: string;
}

const ownedMasters = new Map<string, ColabSshMasterHandle>();
const inFlightMasterStarts = new Map<string, Promise<boolean>>();
const masterAliveUntil = new Map<string, number>();
const masterExitListeners = new Set<(session: string) => void>();

export function isColabSshMultiplexSupported(
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform !== 'win32' && process.env.SOVRA_COLAB_SSH_MUX !== '0';
}

export function resolveColabSshControlPath(
  session: string,
  env: Record<string, string | undefined> = process.env,
  colabBin?: string
): string {
  const validSession = assertValidColabSessionName(session);
  const home = env.HOME || homedir();
  // Ek hesapların sarmalayıcısı .../accounts/<hesap>/colab; aynı oturum adı iki hesapta
  // açılırsa bağlantıları karışmasın diye hesap adı sokete eklenir.
  const account = colabBin ? /\/accounts\/([a-z0-9_-]+)\/colab$/.exec(colabBin)?.[1] : undefined;
  const suffix = account ? `-${account}` : '';
  return join(home, '.local', 'share', 'sovra-colab-qwen4', `mux-${validSession}${suffix}.sock`);
}

export function buildColabMuxSshArgs(
  colabBin: string,
  session: string,
  extraArgs: string[] = [],
  env: Record<string, string | undefined> = process.env
): string[] {
  // Ana bağlantı yoksa istemci doğrudan bağlanır; komut modu eksik oturumu açmasın diye şart.
  return buildColabSshArgs(
    colabBin,
    session,
    [
      '-o',
      `ControlPath=${resolveColabSshControlPath(session, env, colabBin)}`,
      '-o',
      'ControlMaster=no',
      '-o',
      'LogLevel=ERROR',
      ...extraArgs,
    ],
    { cmdMode: true }
  );
}

/** Uzak komutu Colab'ın varsayılan çalışma klasöründe (/content) başlatır. */
export function wrapColabMuxRemoteCommand(command: string): string {
  return `${COLAB_MUX_REMOTE_PREFIX} ${command}`;
}

export function subscribeColabSshMasterExit(listener: (session: string) => void): () => void {
  masterExitListeners.add(listener);
  return () => masterExitListeners.delete(listener);
}

function notifyColabSshMasterExit(session: string): void {
  for (const listener of masterExitListeners) {
    try {
      listener(session);
    } catch {
      // Dinleyici hatası ana bağlantı yönetimini bozmamalı.
    }
  }
}

/** Testler için ana SSH bağlantısı kapanış olayını tetikler. */
export function notifyColabSshMasterExitForTests(session: string): void {
  notifyColabSshMasterExit(session);
}

async function isColabSshMasterAlive(
  colabBin: string,
  session: string,
  options: { skipCache?: boolean } = {}
): Promise<boolean> {
  const controlPath = resolveColabSshControlPath(session, process.env, colabBin);
  if (!options.skipCache) {
    const cachedUntil = masterAliveUntil.get(controlPath) ?? 0;
    if (Date.now() < cachedUntil && existsSync(controlPath)) {
      return true;
    }
  }
  const res = await execFileAsync(
    'ssh',
    [...buildColabMuxSshArgs(colabBin, session, ['-O', 'check']), 'root@colab'],
    { timeoutMs: 5_000 }
  ).catch(() => ({ code: 1, stdout: '', stderr: '' }));
  if (res.code === 0) {
    masterAliveUntil.set(controlPath, Date.now() + COLAB_MUX_ALIVE_CACHE_MS);
    return true;
  }
  masterAliveUntil.delete(controlPath);
  return false;
}

function readMasterLog(logPath: string): string {
  try {
    return readFileSync(logPath, 'utf8').trim().slice(-2000);
  } catch {
    return '';
  }
}

async function startColabSshMasterAttempt(
  colabBin: string,
  session: string
): Promise<{ ok: boolean; stderr: string }> {
  const controlPath = resolveColabSshControlPath(session, process.env, colabBin);
  mkdirSync(dirname(controlPath), { recursive: true });
  // Yaşamayan ana bağlantıdan kalan soket yeni ana bağlantıyı mux'sız başlatır; temizle.
  rmSync(controlPath, { force: true });
  const logPath = `${controlPath}.log`;
  const logFd = openSync(logPath, 'w');

  let proc: ChildProcess;
  try {
    proc = spawn(
      'ssh',
      [
        ...buildColabSshArgs(
          colabBin,
          session,
          [
            '-M',
            '-N',
            '-o',
            `ControlPath=${controlPath}`,
            '-o',
            'ControlPersist=no',
            '-o',
            'ServerAliveCountMax=4',
            '-o',
            'LogLevel=ERROR',
          ],
          { cmdMode: true }
        ),
        'root@colab',
      ],
      {
        // Kalıcı süreç: stdout/stderr boruya bağlanırsa uygulama kapanınca SIGPIPE alabilir.
        stdio: ['ignore', 'ignore', logFd],
        env: buildColabProcessEnv(),
        detached: true,
      }
    );
  } finally {
    closeSync(logFd);
  }
  proc.unref();

  let exited = false;
  proc.on('exit', () => {
    exited = true;
    masterAliveUntil.delete(controlPath);
    if (ownedMasters.get(controlPath)?.proc === proc) {
      ownedMasters.delete(controlPath);
      notifyColabSshMasterExit(session);
    }
  });
  proc.on('error', () => {
    exited = true;
  });

  const deadline = Date.now() + COLAB_MUX_READY_TIMEOUT_MS;
  while (!exited && Date.now() < deadline) {
    if (
      existsSync(controlPath) &&
      (await isColabSshMasterAlive(colabBin, session, { skipCache: true }))
    ) {
      ownedMasters.set(controlPath, { proc, controlPath });
      return { ok: true, stderr: '' };
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  if (!exited) {
    try {
      proc.kill('SIGTERM');
    } catch {
      // Süreç kapanmış olabilir.
    }
  }
  return { ok: false, stderr: readMasterLog(logPath) || 'Colab SSH ana bağlantısı kurulamadı.' };
}

/**
 * Oturum için paylaşılan SSH ana bağlantısını hazırlar. Başka bir Sovra süreci kurmuşsa onu
 * kullanır; geçici bir bağlantı hatasında bir kez yeniden dener.
 */
export async function ensureColabSshMaster(colabBin: string, session: string): Promise<boolean> {
  if (!isColabSshMultiplexSupported()) return false;
  const validSession = assertValidColabSessionName(session);
  const key = resolveColabSshControlPath(validSession, process.env, colabBin);
  const pending = inFlightMasterStarts.get(key);
  if (pending) return await pending;

  const start = (async () => {
    if (await isColabSshMasterAlive(colabBin, validSession)) return true;
    const first = await startColabSshMasterAttempt(colabBin, validSession);
    if (first.ok) return true;
    if (!isRetryableColabSshTransportError({ code: 1, stdout: '', stderr: first.stderr })) {
      return false;
    }
    // Aynı anda başka bir Sovra süreci kurmuş olabilir; yeniden kurmadan önce tekrar bak.
    if (await isColabSshMasterAlive(colabBin, validSession)) return true;
    const second = await startColabSshMasterAttempt(colabBin, validSession);
    return second.ok;
  })().finally(() => {
    inFlightMasterStarts.delete(key);
  });
  inFlightMasterStarts.set(key, start);
  return await start;
}

/** Ana bağlantıyı (ve içindeki tüm kanalları/tünelleri) kapatır; VM kapatılırken kullanılır. */
export async function closeColabSshMaster(colabBin: string, session: string): Promise<void> {
  const validSession = assertValidColabSessionName(session);
  const key = resolveColabSshControlPath(validSession, process.env, colabBin);
  masterAliveUntil.delete(key);
  await execFileAsync(
    'ssh',
    [...buildColabMuxSshArgs(colabBin, validSession, ['-O', 'exit']), 'root@colab'],
    { timeoutMs: 5_000 }
  ).catch(() => undefined);
  const owned = ownedMasters.get(key);
  if (owned) {
    ownedMasters.delete(key);
    try {
      owned.proc.kill('SIGTERM');
    } catch {
      // Süreç kapanmış olabilir.
    }
  }
  notifyColabSshMasterExit(validSession);
}

/** Ana bağlantı hazırsa onun üzerinden, değilse doğrudan bağlanan ssh argümanlarını döndürür. */
export async function resolveColabSshTransport(
  colabBin: string,
  session: string,
  remoteCommand: string,
  extraArgs: string[] = []
): Promise<{ args: string[]; multiplexed: boolean }> {
  const multiplexed = await ensureColabSshMaster(colabBin, session).catch(() => false);
  if (multiplexed) {
    return {
      args: [
        ...buildColabMuxSshArgs(colabBin, session, extraArgs),
        'root@colab',
        wrapColabMuxRemoteCommand(remoteCommand),
      ],
      multiplexed: true,
    };
  }
  return {
    args: [
      ...buildColabSshArgs(colabBin, session, extraArgs, { cmdMode: true }),
      'root@colab',
      wrapColabMuxRemoteCommand(remoteCommand),
    ],
    multiplexed: false,
  };
}

/** Ana bağlantı içinde yerel porttan Colab'a yönlendirme açar (yapay zekâ tüneli). */
export async function addColabSshForward(
  colabBin: string,
  session: string,
  forwardSpec: string
): Promise<{ ok: boolean; stderr: string }> {
  // Önceki oturumdan kalmış aynı yönlendirme varsa "address already in use" vermesin.
  await execFileAsync(
    'ssh',
    [...buildColabMuxSshArgs(colabBin, session, ['-O', 'cancel', '-L', forwardSpec]), 'root@colab'],
    { timeoutMs: 5_000 }
  ).catch(() => undefined);
  const res = await execFileAsync(
    'ssh',
    [
      ...buildColabMuxSshArgs(colabBin, session, [
        '-o',
        'ExitOnForwardFailure=yes',
        '-O',
        'forward',
        '-L',
        forwardSpec,
      ]),
      'root@colab',
    ],
    { timeoutMs: 10_000 }
  ).catch((err: unknown) => ({
    code: 1,
    stdout: '',
    stderr: err instanceof Error ? err.message : String(err),
  }));
  return { ok: res.code === 0, stderr: res.stderr };
}

export async function cancelColabSshForward(
  colabBin: string,
  session: string,
  forwardSpec: string
): Promise<void> {
  await execFileAsync(
    'ssh',
    [...buildColabMuxSshArgs(colabBin, session, ['-O', 'cancel', '-L', forwardSpec]), 'root@colab'],
    { timeoutMs: 5_000 }
  ).catch(() => undefined);
}

const NON_RETRYABLE_COLAB_SSH_ERROR_RE =
  /\b(?:404|401|403)\b|endpoint not found|session\b[^\n]*\bnot found|not found|unauthorized|forbidden|authentication required|invalid credentials|no active sessions?/i;

const RETRYABLE_COLAB_SSH_TRANSPORT_ERROR_RE =
  /\b429\b|too many|kex_exchange_identification|ssh_exchange_identification|connection refused|connection reset|connection closed|broken pipe|ssh session[^\n]*already|stale ssh|could not resolve|proxycommand|banner exchange|connection timed out|client_loop:\s*send disconnect/i;

const MUX_SESSION_LIMIT_ERROR_RE =
  /session open refused by peer|maxsessions|mux_client_request_session:\s*session request failed|channel open failed/i;

const inFlightForceRecoveryBySession = new Map<string, Promise<void>>();

/**
 * Tek SSH ana bağlantısındaki (ControlMaster) anlık kanal tavanı (varsayılan MaxSessions=10)
 * eşzamanlı komut patlamasında geçici olarak doldu mu? Bu durumda bağlantı koparılmaz, kısa
 * aralıkla yeniden denenir.
 */
export function isColabSshMuxSessionLimitError(res: {
  code: number;
  stdout: string;
  stderr: string;
}): boolean {
  if (res.code !== 255) return false;
  return MUX_SESSION_LIMIT_ERROR_RE.test(`${res.stderr ?? ''}\n${res.stdout ?? ''}`);
}

/**
 * Colab sshd'nin tek ana bağlantı üstündeki paralel oturum sınırını (varsayılan 10) güvenli
 * biçimde 100'e çıkarır; yapılandırma `sshd -t` ile doğrulanmazsa yedeğe döner, aktif oturumları
 * koparmadan yalnız dinleyiciye SIGHUP yollar.
 */
export function buildRaiseColabSshdMaxSessionsSnippet(backupDir: string): string {
  return [
    `if [ -f /etc/ssh/sshd_config ] && ! grep -qE '^[[:space:]]*MaxSessions[[:space:]]+${COLAB_SSHD_MAX_SESSIONS}\\b' /etc/ssh/sshd_config; then`,
    `  cp -f /etc/ssh/sshd_config ${shellQuote(`${backupDir}/sshd_config.bak`)} 2>/dev/null || true`,
    `  sed -i '/^[[:space:]]*MaxSessions[[:space:]]/d' /etc/ssh/sshd_config 2>/dev/null || true`,
    `  printf '\\nMaxSessions ${COLAB_SSHD_MAX_SESSIONS}\\n' >> /etc/ssh/sshd_config 2>/dev/null || true`,
    '  if sshd -t 2>/dev/null; then',
    "    SSHD_LISTEN_PID=$(pgrep -f '/usr/sbin/sshd -D' 2>/dev/null | head -n1 || true)",
    '    [ -n "$SSHD_LISTEN_PID" ] && kill -HUP "$SSHD_LISTEN_PID" 2>/dev/null || true',
    `  elif [ -f ${shellQuote(`${backupDir}/sshd_config.bak`)} ]; then`,
    `    cp -f ${shellQuote(`${backupDir}/sshd_config.bak`)} /etc/ssh/sshd_config 2>/dev/null || true`,
    '  fi',
    'fi',
  ].join('\n');
}

export function isRetryableColabSshTransportError(res: {
  code: number;
  stdout: string;
  stderr: string;
}): boolean {
  if (res.code === 0) return false;
  const combined = `${res.stderr ?? ''}\n${res.stdout ?? ''}`;
  if (NON_RETRYABLE_COLAB_SSH_ERROR_RE.test(combined)) {
    return false;
  }
  return RETRYABLE_COLAB_SSH_TRANSPORT_ERROR_RE.test(combined);
}

const muxPressureBySession = new Map<string, number>();

/** SSH mux kanal doluluğunun son görüldüğü zamanı kaydeder (darboğaz sinyali). */
export function recordColabMuxPressure(session: string, now: number = Date.now()): void {
  muxPressureBySession.set(session, now);
}

/** Oturumda son mux kanal doluluğu zamanı (ms); yoksa null. */
export function getColabMuxPressureAt(session: string): number | null {
  return muxPressureBySession.get(session) ?? null;
}

/** Testler için mux baskı kaydını temizler. */
export function resetColabMuxPressureForTests(): void {
  muxPressureBySession.clear();
}

export async function runColabSshCommand(
  colabBin: string,
  session: string,
  remoteArgs: string[],
  options: {
    timeoutMs?: number;
    input?: string;
    allowForceFallback?: boolean;
    runCommand?: typeof execFileAsync;
    /** Varsayılan: gerçek çalıştırmada açık, enjekte edilmiş runCommand ile (testler) kapalı. */
    useMultiplex?: boolean;
    ensureMaster?: (colabBin: string, session: string) => Promise<boolean>;
    isMasterAlive?: (colabBin: string, session: string) => Promise<boolean>;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<{ stdout: string; stderr: string; code: number }> {
  const validSession = assertValidColabSessionName(session);
  const runCommand = options.runCommand ?? execFileAsync;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const execOptions = {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.input !== undefined ? { input: options.input } : {}),
  };

  if (options.useMultiplex ?? options.runCommand === undefined) {
    const ensureMaster = options.ensureMaster ?? ensureColabSshMaster;
    const isMasterAlive =
      options.isMasterAlive ??
      ((bin: string, sess: string) => isColabSshMasterAlive(bin, sess, { skipCache: true }));
    const controlPath = resolveColabSshControlPath(validSession, process.env, colabBin);
    let reconnectAttempted = false;
    let muxLimitRetries = 0;

    for (;;) {
      const ready = await ensureMaster(colabBin, validSession).catch(() => false);
      if (!ready) break;
      const res = await runCommand(
        'ssh',
        [
          ...buildColabMuxSshArgs(colabBin, validSession),
          'root@colab',
          COLAB_MUX_REMOTE_PREFIX,
          // colab ssh ile aynı: tek argüman kabuk satırı, birden çoksa birebir argv.
          remoteArgs.length === 1 ? (remoteArgs[0] ?? '') : remoteArgs.map(shellQuote).join(' '),
        ],
        execOptions
      );
      if (res.code !== 255) return res;

      // Paralel komut patlamasında MaxSessions sınırı dolduysa ana bağlantıyı öldürmeden kısa bekle.
      if (
        isColabSshMuxSessionLimitError(res) &&
        muxLimitRetries < COLAB_MUX_SESSION_LIMIT_BACKOFF_MS.length
      ) {
        recordColabMuxPressure(validSession);
        const delayMs = COLAB_MUX_SESSION_LIMIT_BACKOFF_MS[muxLimitRetries]!;
        muxLimitRetries += 1;
        await sleep(delayMs);
        continue;
      }

      // 255 ssh/mux hatasıdır; ana bağlantı düştüyse bir kez yeniden kurup tekrar dene.
      if (reconnectAttempted) return res;
      masterAliveUntil.delete(controlPath);
      if (await isMasterAlive(colabBin, validSession)) return res;
      reconnectAttempted = true;
    }
  }

  const initialRes = await runCommand(
    colabBin,
    ['ssh', '-s', validSession, '--', ...remoteArgs],
    execOptions
  );

  if (
    initialRes.code === 0 ||
    options.allowForceFallback === false ||
    !isRetryableColabSshTransportError(initialRes)
  ) {
    return initialRes;
  }

  // Eşzamanlı başarısızlıklarda ikinci bir --force çağrısının yeni kurtarılan sshd'yi öldürmesini önle.
  const activeForceRecovery = inFlightForceRecoveryBySession.get(validSession);
  if (activeForceRecovery) {
    await activeForceRecovery;
    return await runCommand(
      colabBin,
      ['ssh', '-s', validSession, '--', ...remoteArgs],
      execOptions
    );
  }

  let releaseRecovery!: () => void;
  const recoveryGuard = new Promise<void>((resolve) => {
    releaseRecovery = resolve;
  });
  inFlightForceRecoveryBySession.set(validSession, recoveryGuard);

  try {
    return await runCommand(
      colabBin,
      ['ssh', '--force', '-s', validSession, '--', ...remoteArgs],
      execOptions
    );
  } finally {
    if (inFlightForceRecoveryBySession.get(validSession) === recoveryGuard) {
      inFlightForceRecoveryBySession.delete(validSession);
    }
    releaseRecovery();
  }
}

export function execFileAsync(
  file: string,
  args: string[],
  options: { timeoutMs?: number; input?: string; signal?: AbortSignal } = {}
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
        env: buildColabProcessEnv(),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const exitCode = typeof error.code === 'number' ? error.code : 1;
          resolve({
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? error.message),
            code: exitCode,
          });
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code: 0 });
      }
    );
    if (options.input !== undefined && child.stdin) {
      child.stdin.write(options.input);
      child.stdin.end();
    }
    child.on('error', reject);
  });
}

export async function streamLocalFileOverSsh(
  colabBin: string,
  session: string,
  localFilePath: string,
  remoteCommand: string,
  timeoutMs = 180_000
): Promise<{ stdout: string; stderr: string; code: number; bytesTransferred: number }> {
  const first = await streamLocalFileOverSshOnce(
    colabBin,
    session,
    localFilePath,
    remoteCommand,
    timeoutMs
  );
  // Aktarım başka bir bağlantıyla çakıştıysa (429 / kopma / kanal doluluğu) kısa bekleme sonrası dene.
  if (
    first.code === 0 ||
    (!isRetryableColabSshTransportError(first) && !isColabSshMuxSessionLimitError(first))
  ) {
    return first;
  }
  if (isColabSshMuxSessionLimitError(first)) {
    recordColabMuxPressure(assertValidColabSessionName(session));
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  return await streamLocalFileOverSshOnce(
    colabBin,
    session,
    localFilePath,
    remoteCommand,
    timeoutMs
  );
}

async function streamLocalFileOverSshOnce(
  colabBin: string,
  session: string,
  localFilePath: string,
  remoteCommand: string,
  timeoutMs: number
): Promise<{ stdout: string; stderr: string; code: number; bytesTransferred: number }> {
  const transport = await resolveColabSshTransport(colabBin, session, remoteCommand);
  return await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let bytesTransferred = 0;

    const child = spawn('ssh', transport.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildColabProcessEnv(),
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Süreç kapanmış olabilir.
      }
      resolve({
        stdout,
        stderr: `${stderr}\nSSH dosya aktarımı zaman aşımına uğradı.`,
        code: 1,
        bytesTransferred,
      });
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? 1, bytesTransferred });
    });

    const stream = createReadStream(localFilePath);
    stream.on('data', (chunk: string | Buffer) => {
      bytesTransferred += Buffer.byteLength(chunk);
    });
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        // Süreç kapanmış olabilir.
      }
      reject(err);
    });
    if (child.stdin) {
      child.stdin.on('error', () => {
        // Uzak taraf bağlantıyı erken kapattıysa close olayı sonucu bildirir.
      });
      stream.pipe(child.stdin);
    }
  });
}

export function deriveGpuShort(gpuName: string | null): string | null {
  if (!gpuName) return null;
  const trimmed = gpuName.trim();
  if (!trimmed) return null;
  if (/6000|Blackwell|\bG4\b/i.test(trimmed)) return 'G4';
  if (/H100/i.test(trimmed)) return 'H100';
  if (/A100/i.test(trimmed)) return 'A100';
  if (/\bL4\b/i.test(trimmed)) return 'L4';
  if (/\bT4\b/i.test(trimmed)) return 'T4';
  return 'GPU';
}

function parseOptionalNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^0-9.-]/g, '').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function bytesToGb(bytes: number | null): number | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return null;
  return Math.round((bytes / (1024 * 1024 * 1024)) * 10) / 10;
}

export function parseColabHardwareOutput(output: string): ColabHardwareInfo | null {
  const trimmed = output.trim();
  if (!trimmed) return null;

  let gpuName: string | null = null;
  let vramTotalMb: number | null = null;
  let vramUsedMb: number | null = null;
  let gpuUtilPct: number | null = null;
  let cpuCores: number | null = null;
  let ramTotalBytes: number | null = null;
  let ramUsedBytes: number | null = null;
  let ramFreeBytes: number | null = null;
  let diskTotalBytes: number | null = null;
  let diskUsedBytes: number | null = null;
  let diskFreeBytes: number | null = null;

  const lines = trimmed.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('GPU:')) {
      const payload = line.slice(4).trim();
      if (payload) {
        const parts = payload.split(',').map((part) => part.trim());
        if (parts[0]) gpuName = parts[0];
        vramTotalMb = parseOptionalNumber(parts[1]);
        vramUsedMb = parseOptionalNumber(parts[2]);
        gpuUtilPct = parseOptionalNumber(parts[3]);
      }
      continue;
    }

    if (line.startsWith('CPU:')) {
      const cores = parseOptionalNumber(line.slice(4));
      if (cores !== null && cores > 0) cpuCores = Math.round(cores);
      continue;
    }

    if (line.startsWith('RAM:')) {
      const parts = line
        .slice(4)
        .split(',')
        .map((part) => parseOptionalNumber(part));
      const total = parts[0] ?? null;
      const used = parts[1] ?? null;
      const avail = parts[2] ?? null;
      if (total !== null && total > 0) {
        ramTotalBytes = total;
        if (avail !== null && avail >= 0) {
          ramFreeBytes = Math.min(total, avail);
          ramUsedBytes = Math.max(0, total - ramFreeBytes);
        } else if (used !== null && used >= 0) {
          ramUsedBytes = Math.min(total, used);
          ramFreeBytes = Math.max(0, total - ramUsedBytes);
        }
      }
      continue;
    }

    if (line.startsWith('DISK:')) {
      const parts = line
        .slice(5)
        .split(',')
        .map((part) => parseOptionalNumber(part));
      const total = parts[0] ?? null;
      const used = parts[1] ?? null;
      const avail = parts[2] ?? null;
      if (total !== null && total > 0) {
        diskTotalBytes = total;
        if (used !== null && used >= 0) {
          diskUsedBytes = Math.min(total, used);
        }
        if (avail !== null && avail >= 0) {
          diskFreeBytes = Math.min(total, avail);
        } else if (diskUsedBytes !== null) {
          diskFreeBytes = Math.max(0, total - diskUsedBytes);
        }
        if (diskUsedBytes === null && diskFreeBytes !== null) {
          diskUsedBytes = Math.max(0, total - diskFreeBytes);
        }
      }
      continue;
    }

    // Ham free -b çıktısı: "Mem:   total  used  free  shared  buff/cache  available"
    const memMatch = /^Mem:\s+(\d+)(?:\s+(\d+))?(?:\s+(\d+))?(?:\s+\d+)?(?:\s+\d+)?(?:\s+(\d+))?/.exec(
      line
    );
    if (memMatch) {
      const total = Number(memMatch[1]);
      if (Number.isFinite(total) && total > 0) {
        ramTotalBytes = total;
        const avail = memMatch[4] ? Number(memMatch[4]) : null;
        const used = memMatch[2] ? Number(memMatch[2]) : null;
        if (avail !== null && Number.isFinite(avail) && avail >= 0) {
          ramFreeBytes = Math.min(total, avail);
          ramUsedBytes = Math.max(0, total - ramFreeBytes);
        } else if (used !== null && Number.isFinite(used) && used >= 0) {
          ramUsedBytes = Math.min(total, used);
          ramFreeBytes = Math.max(0, total - ramUsedBytes);
        }
      }
      continue;
    }

    // Ham nvidia-smi CSV satırı: "NVIDIA RTX PRO 6000 Blackwell Server Edition, 97887, 12450, 18"
    if (gpuName === null && line.includes(',')) {
      const parts = line.split(',').map((part) => part.trim());
      if (parts.length >= 2 && /[A-Za-z]/.test(parts[0] ?? '')) {
        const maybeTotal = parseOptionalNumber(parts[1]);
        if (maybeTotal !== null && maybeTotal > 0) {
          gpuName = parts[0] ?? null;
          vramTotalMb = maybeTotal;
          vramUsedMb = parseOptionalNumber(parts[2]);
          gpuUtilPct = parseOptionalNumber(parts[3]);
          continue;
        }
      }
    }

    // Ham nproc satırı (yalnızca tek pozitif tam sayı)
    if (cpuCores === null && /^\d+$/.test(line)) {
      const cores = Number(line);
      if (Number.isFinite(cores) && cores > 0 && cores <= 1024) {
        cpuCores = cores;
      }
    }
  }

  const ramGb = bytesToGb(ramTotalBytes);
  const ramUsedGb = bytesToGb(ramUsedBytes);
  const ramFreeGb = bytesToGb(ramFreeBytes);
  const diskTotalGb = bytesToGb(diskTotalBytes);
  const diskUsedGb = bytesToGb(diskUsedBytes);
  const diskFreeGb = bytesToGb(diskFreeBytes);
  const gpuShort = gpuName ? deriveGpuShort(gpuName) : cpuCores !== null ? 'CPU' : null;

  if (
    gpuName === null &&
    vramTotalMb === null &&
    vramUsedMb === null &&
    gpuUtilPct === null &&
    cpuCores === null &&
    ramGb === null &&
    diskTotalGb === null
  ) {
    return null;
  }

  return {
    gpuName,
    gpuShort,
    vramTotalMb: vramTotalMb !== null ? Math.round(vramTotalMb) : null,
    vramUsedMb: vramUsedMb !== null ? Math.round(vramUsedMb) : null,
    gpuUtilPct: gpuUtilPct !== null ? Math.round(gpuUtilPct) : null,
    cpuCores,
    ramGb,
    ramUsedGb,
    ramFreeGb,
    diskTotalGb,
    diskUsedGb,
    diskFreeGb,
  };
}

export function parseRemoteComputeActivityOutput(stdout: string): RemoteComputeActivity | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  let activeJobs: number | null = null;
  let lastActivityAt: number | null = null;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('ACTIVE_JOBS:')) {
      const parsed = parseOptionalNumber(line.slice('ACTIVE_JOBS:'.length));
      if (parsed !== null && parsed >= 0) {
        activeJobs = Math.round(parsed);
      }
      continue;
    }

    if (line.startsWith('LAST_ACTIVITY:')) {
      const parsed = parseOptionalNumber(line.slice('LAST_ACTIVITY:'.length));
      if (parsed !== null) {
        if (parsed > 1_000_000_000_000) {
          lastActivityAt = Math.round(parsed);
        } else if (parsed > 1_000_000_000) {
          lastActivityAt = Math.round(parsed * 1000);
        }
      }
    }
  }

  if (activeJobs === null) return null;
  return { activeJobs, lastActivityAt };
}

export async function inspectRemoteComputeActivityViaSsh(
  colabBin: string,
  session: string,
  timeoutMs = 12_000
): Promise<RemoteComputeActivity | null> {
  const validSession = assertValidColabSessionName(session);
  const probeCmd = [
    'COUNT=0',
    `for f in ${COLAB_COMPUTE_JOBS_DIR}/*.pid; do [ -f "$f" ] || continue; PID=$(tr -dc '0-9' < "$f" 2>/dev/null || true); if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then STATE=$(sed 's/.*) //' "/proc/$PID/stat" 2>/dev/null | awk '{print $1}' || true); if [ "$STATE" != "Z" ]; then COUNT=$((COUNT + 1)); fi; fi; done`,
    `LAST=$([ -f ${COLAB_COMPUTE_DIR}/last_activity ] && head -n1 ${COLAB_COMPUTE_DIR}/last_activity 2>/dev/null | tr -dc '0-9.' || true)`,
    'printf "ACTIVE_JOBS:%s\\nLAST_ACTIVITY:%s\\n" "$COUNT" "$LAST"',
  ].join('; ');

  try {
    const res = await runColabSshCommand(colabBin, validSession, [probeCmd], { timeoutMs });
    if (res.code !== 0) return null;
    return parseRemoteComputeActivityOutput(res.stdout);
  } catch {
    return null;
  }
}

export async function inspectColabHardwareViaSsh(
  colabBin: string,
  session: string,
  options: { timeoutMs?: number; allowForceFallback?: boolean } = {}
): Promise<ColabHardwareInfo | null> {
  const validSession = assertValidColabSessionName(session);
  const probeCmd = [
    'GPU_LINE=$(nvidia-smi --query-gpu=name,memory.total,memory.used,utilization.gpu --format=csv,noheader,nounits 2>/dev/null | head -n1 || true)',
    'CPU_CORES=$(nproc 2>/dev/null || true)',
    `RAM_LINE=$(free -b 2>/dev/null | awk '/^Mem:/ {print $2 "," $3 "," ($7 != "" ? $7 : $4)}' || true)`,
    `DISK_LINE=$(df -B1 -P /content 2>/dev/null | awk 'NR==2 {print $2 "," $3 "," $4}' || df -B1 -P / 2>/dev/null | awk 'NR==2 {print $2 "," $3 "," $4}' || true)`,
    'printf "GPU:%s\\nCPU:%s\\nRAM:%s\\nDISK:%s\\n" "$GPU_LINE" "$CPU_CORES" "$RAM_LINE" "$DISK_LINE"',
  ].join('; ');

  try {
    const res = await runColabSshCommand(colabBin, validSession, [probeCmd], {
      timeoutMs: options.timeoutMs ?? 15_000,
      ...(options.allowForceFallback !== undefined
        ? { allowForceFallback: options.allowForceFallback }
        : {}),
    });
    if (res.code !== 0) return null;
    return parseColabHardwareOutput(res.stdout);
  } catch {
    return null;
  }
}

export function buildVmGuardianScript(): string {
  return `#!/usr/bin/env python3
"""Sovra Colab dual-layer idle guardian daemon."""

import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE_DIR = Path("${COLAB_COMPUTE_DIR}")
JOBS_DIR = BASE_DIR / "jobs"
CONFIG_PATH = BASE_DIR / "config.json"
LAST_ACTIVITY_PATH = BASE_DIR / "last_activity"
LAST_AI_ACTIVITY_PATH = BASE_DIR / "last_ai_activity"
GUARD_PID_PATH = BASE_DIR / "guard.pid"
SLOTS_URL = "http://127.0.0.1:8099/slots"
CHECK_INTERVAL_SEC = 30
DEFAULT_COMPUTE_IDLE_MINUTES = ${DEFAULT_COMPUTE_IDLE_MINUTES}
DEFAULT_AI_IDLE_MINUTES = ${DEFAULT_AI_IDLE_MINUTES}


def log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"[sovra-guard {ts}] {msg}", flush=True)


def clamp_int(value: object, default: int, low: int, high: int) -> int:
    try:
        parsed = int(round(float(value)))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default
    return max(low, min(high, parsed))


def read_config() -> tuple[int, int]:
    compute_min = DEFAULT_COMPUTE_IDLE_MINUTES
    ai_min = DEFAULT_AI_IDLE_MINUTES
    try:
        if CONFIG_PATH.exists():
            raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                compute_min = clamp_int(
                    raw.get("compute_idle_minutes"),
                    DEFAULT_COMPUTE_IDLE_MINUTES,
                    ${MIN_COMPUTE_IDLE_MINUTES},
                    ${MAX_COMPUTE_IDLE_MINUTES},
                )
                ai_min = clamp_int(
                    raw.get("ai_idle_minutes"),
                    DEFAULT_AI_IDLE_MINUTES,
                    ${MIN_AI_IDLE_MINUTES},
                    ${MAX_AI_IDLE_MINUTES},
                )
    except Exception as exc:
        log(f"config read error: {exc}")
    return compute_min, ai_min


def read_tbe_runtime_addr() -> str | None:
    direct = os.environ.get("TBE_RUNTIME_ADDR", "").strip()
    if direct:
        return direct
    try:
        raw = Path("/proc/1/environ").read_bytes()
        for entry in raw.split(b"\\x00"):
            if entry.startswith(b"TBE_RUNTIME_ADDR="):
                value = entry.split(b"=", 1)[1].decode("utf-8", errors="ignore").strip()
                if value:
                    return value
    except Exception as exc:
        log(f"/proc/1/environ read error: {exc}")
    return None


def read_timestamp(path: Path, fallback: float) -> float:
    try:
        if path.exists():
            text = path.read_text(encoding="utf-8").strip()
            if text:
                val = float(text.splitlines()[0].strip())
                if val > 1_000_000_000:
                    return val
            return path.stat().st_mtime
    except Exception:
        pass
    return fallback


def write_timestamp(path: Path, ts: float) -> None:
    try:
        BASE_DIR.mkdir(parents=True, exist_ok=True)
        path.write_text(f"{int(ts)}\\n", encoding="utf-8")
    except Exception:
        pass


def is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    stat_path = Path(f"/proc/{pid}/stat")
    try:
        if stat_path.exists():
            stat_text = stat_path.read_text(encoding="utf-8", errors="ignore")
            rparen = stat_text.rfind(")")
            if rparen != -1:
                fields = stat_text[rparen + 2 :].split()
                if fields and fields[0] == "Z":
                    return False
    except Exception:
        pass
    return True


def count_active_jobs(now: float) -> int:
    if not JOBS_DIR.exists():
        return 0
    active = 0
    for pid_file in JOBS_DIR.glob("*.pid"):
        try:
            pid = int(pid_file.read_text(encoding="utf-8").strip())
        except Exception:
            continue
        if is_pid_alive(pid):
            active += 1
        elif pid_file.name.startswith("exec-"):
            try:
                if now - pid_file.stat().st_mtime > 5:
                    pid_file.unlink(missing_ok=True)
            except Exception:
                pass
    return active


def check_llama_server(
    prev_signature: list[tuple[int, int, int]] | None,
) -> tuple[bool, bool, list[tuple[int, int, int]] | None]:
    res = subprocess.run(
        ["pgrep", "-x", "llama-server"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    if res.returncode != 0:
        return False, False, None

    try:
        with urllib.request.urlopen(SLOTS_URL, timeout=2.5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        if not isinstance(payload, list):
            return True, False, prev_signature
        is_processing = False
        signature: list[tuple[int, int, int]] = []
        for slot in payload:
            if not isinstance(slot, dict):
                continue
            if slot.get("is_processing"):
                is_processing = True
            prompt_tokens = int(slot.get("n_prompt_tokens") or 0)
            cache_tokens = int(slot.get("n_prompt_tokens_cache") or 0)
            next_tok = slot.get("next_token")
            decoded = 0
            if isinstance(next_tok, list) and next_tok and isinstance(next_tok[0], dict):
                decoded = int(next_tok[0].get("n_decoded") or 0)
            signature.append((prompt_tokens, cache_tokens, decoded))
        changed = prev_signature is not None and signature != prev_signature
        return True, (is_processing or changed), signature
    except Exception:
        return True, False, prev_signature


def stop_llama_server() -> None:
    subprocess.run(["pkill", "-x", "llama-server"], check=False)


def unassign_colab_vm() -> bool:
    addr = read_tbe_runtime_addr()
    if addr:
        base = addr if addr.startswith(("http://", "https://")) else f"http://{addr}"
        url = f"{base.rstrip('/')}/unassign"
        req = urllib.request.Request(url, data=b"", method="POST")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                log(f"POST {url} -> HTTP {resp.status}")
                if 200 <= resp.status < 300:
                    return True
        except urllib.error.URLError as exc:
            log(f"POST {url} failed: {exc}")
        except Exception as exc:
            log(f"POST {url} error: {exc}")

    try:
        from google.colab import runtime as colab_runtime  # type: ignore[import-not-found]

        colab_runtime.unassign()
        log("fallback google.colab.runtime.unassign() called")
        return True
    except Exception as exc:
        log(f"fallback google.colab.runtime.unassign() failed: {exc}")
        return False


def main() -> None:
    BASE_DIR.mkdir(parents=True, exist_ok=True)
    JOBS_DIR.mkdir(parents=True, exist_ok=True)
    GUARD_PID_PATH.write_text(f"{os.getpid()}\\n", encoding="utf-8")

    boot_ts = time.time()
    if not LAST_ACTIVITY_PATH.exists():
        write_timestamp(LAST_ACTIVITY_PATH, boot_ts)

    prev_ai_running = False
    prev_signature: list[tuple[int, int, int]] | None = None
    log("guardian started")

    while True:
        now = time.time()
        compute_idle_min, ai_idle_min = read_config()
        active_jobs = count_active_jobs(now)
        if active_jobs > 0:
            write_timestamp(LAST_ACTIVITY_PATH, now)

        ai_running, ai_busy, prev_signature = check_llama_server(prev_signature)
        if ai_running and not prev_ai_running and not LAST_AI_ACTIVITY_PATH.exists():
            write_timestamp(LAST_AI_ACTIVITY_PATH, now)
        prev_ai_running = ai_running

        if ai_busy:
            write_timestamp(LAST_AI_ACTIVITY_PATH, now)
            write_timestamp(LAST_ACTIVITY_PATH, now)

        last_compute = read_timestamp(LAST_ACTIVITY_PATH, boot_ts)
        last_ai = read_timestamp(LAST_AI_ACTIVITY_PATH, boot_ts)
        compute_limit = compute_idle_min * 60.0
        ai_limit = ai_idle_min * 60.0
        compute_elapsed = 0.0 if active_jobs > 0 else max(0.0, now - last_compute)

        action = "none"
        if not ai_running:
            if active_jobs == 0 and compute_elapsed >= compute_limit:
                action = "stop_vm"
        else:
            ai_elapsed = 0.0 if ai_busy else max(0.0, now - last_ai)
            if not ai_busy and ai_elapsed >= ai_limit:
                if active_jobs == 0 and compute_elapsed >= compute_limit:
                    action = "stop_vm"
                else:
                    action = "stop_ai"

        if action == "stop_ai":
            log(f"AI idle limit ({ai_idle_min}m) reached while compute active; stopping llama-server")
            stop_llama_server()
            try:
                LAST_AI_ACTIVITY_PATH.unlink()
            except FileNotFoundError:
                pass
            except Exception as exc:
                log(f"failed to clear last_ai_activity: {exc}")
            prev_ai_running = False
            prev_signature = None
        elif action == "stop_vm":
            log(
                f"Idle limit reached (ai_running={ai_running}, compute_idle={compute_idle_min}m, ai_idle={ai_idle_min}m); unassigning VM"
            )
            if unassign_colab_vm():
                log("VM unassign request succeeded; guardian exiting")
                break
            log("VM unassign request failed; will retry on next check tick")

        time.sleep(CHECK_INTERVAL_SEC)


if __name__ == "__main__":
    main()
`;
}

export async function pushColabVmGuardianConfigViaSsh(
  colabBin: string,
  session: string,
  config: { computeIdleTimeoutMinutes: number; aiIdleTimeoutMinutes: number }
): Promise<boolean> {
  const payload = JSON.stringify(
    {
      compute_idle_minutes: config.computeIdleTimeoutMinutes,
      ai_idle_minutes: config.aiIdleTimeoutMinutes,
    },
    null,
    2
  );
  const script = `set -e
mkdir -p ${COLAB_COMPUTE_JOBS_DIR}
cat <<'__SOVRA_CFG__' > ${COLAB_COMPUTE_DIR}/config.json.tmp
${payload}
__SOVRA_CFG__
mv ${COLAB_COMPUTE_DIR}/config.json.tmp ${COLAB_COMPUTE_DIR}/config.json
`;
  const validSession = assertValidColabSessionName(session);
  try {
    const res = await runColabSshCommand(colabBin, validSession, ['bash'], {
      timeoutMs: 15_000,
      input: script,
    });
    return res.code === 0;
  } catch {
    return false;
  }
}

export async function deployColabVmGuardianViaSsh(
  colabBin: string,
  session: string,
  config: {
    computeIdleTimeoutMinutes: number;
    aiIdleTimeoutMinutes: number;
    touchComputeActivity?: boolean;
    touchAiActivity?: boolean;
  }
): Promise<boolean> {
  const guardSource = buildVmGuardianScript();
  const cfgPayload = JSON.stringify(
    {
      compute_idle_minutes: config.computeIdleTimeoutMinutes,
      ai_idle_minutes: config.aiIdleTimeoutMinutes,
    },
    null,
    2
  );

  const touchLines: string[] = [];
  if (config.touchComputeActivity) {
    touchLines.push(`date +%s > ${COLAB_COMPUTE_DIR}/last_activity`);
  } else {
    touchLines.push(
      `[ -f ${COLAB_COMPUTE_DIR}/last_activity ] || date +%s > ${COLAB_COMPUTE_DIR}/last_activity`
    );
  }
  if (config.touchAiActivity) {
    touchLines.push(`date +%s > ${COLAB_COMPUTE_DIR}/last_ai_activity`);
  }

  const deployScript = `set -e
mkdir -p ${COLAB_COMPUTE_JOBS_DIR}
${buildRaiseColabSshdMaxSessionsSnippet(COLAB_COMPUTE_DIR)}
cat <<'__SOVRA_CFG__' > ${COLAB_COMPUTE_DIR}/config.json.tmp
${cfgPayload}
__SOVRA_CFG__
mv ${COLAB_COMPUTE_DIR}/config.json.tmp ${COLAB_COMPUTE_DIR}/config.json
cat <<'__SOVRA_GUARD_PY__' > ${COLAB_GUARD_SCRIPT_PATH}
${guardSource}
__SOVRA_GUARD_PY__
chmod +x ${COLAB_GUARD_SCRIPT_PATH}
${touchLines.join('\n')}
if [ -f ${COLAB_COMPUTE_DIR}/guard.pid ]; then
  OLD_PID=$(cat ${COLAB_COMPUTE_DIR}/guard.pid 2>/dev/null || true)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
    sleep 0.3
  fi
fi
pkill -f "${COLAB_GUARD_SCRIPT_PATH}" 2>/dev/null || true
nohup python3 ${COLAB_GUARD_SCRIPT_PATH} >> ${COLAB_COMPUTE_DIR}/guard.log 2>&1 < /dev/null &
echo "GUARD_OK"
`;

  const validSession = assertValidColabSessionName(session);
  try {
    const res = await runColabSshCommand(colabBin, validSession, ['bash'], {
      timeoutMs: 25_000,
      input: deployScript,
    });
    return res.code === 0 && res.stdout.includes('GUARD_OK');
  } catch {
    return false;
  }
}
