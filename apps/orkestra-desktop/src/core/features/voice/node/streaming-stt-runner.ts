import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, readdir } from 'node:fs/promises';
import { cpus, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { err, ok, type Result } from '@orkestra/shared';
import type {
  StreamingSttStatus,
  Transcription,
  VoiceError,
} from '@core/features/voice/api/contract';
import { buildEnrichedPath, defaultHfHubDir, findBinaryInPath } from './local-stt-runner';

const execFileAsync = promisify(execFile);

export const STREAMING_STT_MODEL_REPO = 'mihuai/turkish-stt-66m-v2';
export const STREAMING_STT_MODEL_SIZE_MB = 71;
const DETECT_CACHE_TTL_MS = 30_000;
// Masaüstünde wake_daemon zaten Sherpa-ONNX tuttuğu için ikinci işçi 3 dk boşta kalınca kapatılır.
// Yalnız yavaş Huawei sunucusunda (SOVRA_HEADLESS=1) 6 saat sıcak tutulur.
export const DESKTOP_STREAMING_STT_IDLE_UNLOAD_MS = 3 * 60_000;
export const HEADLESS_STREAMING_STT_IDLE_UNLOAD_MS = 6 * 60 * 60_000;

export function resolveStreamingSttIdleUnloadMs(env: NodeJS.ProcessEnv = process.env): number {
  return env.SOVRA_HEADLESS === '1'
    ? HEADLESS_STREAMING_STT_IDLE_UNLOAD_MS
    : DESKTOP_STREAMING_STT_IDLE_UNLOAD_MS;
}

const REQUEST_TIMEOUT_MS = 45_000;
const CHUNK_TIMEOUT_MS = 15_000;

const REQUIRED_MODEL_FILES = [
  'tokens.txt',
  'encoder.int8.onnx',
  'decoder.int8.onnx',
  'joiner.int8.onnx',
] as const;

export type StreamingSttPort = {
  detect(options?: { forceRefresh?: boolean }): Promise<StreamingSttStatus>;
  startSession(options?: {
    hotwords?: readonly string[];
    signal?: AbortSignal;
  }): Promise<Result<{ sessionId: string; sampleRate: number }, VoiceError>>;
  pushChunk(input: {
    sessionId: string;
    pcm16Base64: string;
    sampleRate?: number;
    signal?: AbortSignal;
  }): Promise<Result<{ text: string; isEndpoint: boolean }, VoiceError>>;
  finishSession(
    sessionId: string,
    signal?: AbortSignal
  ): Promise<Result<Transcription, VoiceError>>;
  cancelSession(sessionId: string): Promise<void>;
  test(): Promise<
    Result<{ engine: 'sherpa-turkish'; model: string; latencyMs: number }, VoiceError>
  >;
  install(): Promise<Result<StreamingSttStatus, VoiceError>>;
  ensureInstalledInBackground?(): void;
  dispose(): void;
};

type WorkerResponse =
  | {
      id: string;
      ok: true;
      model?: string;
      modelDir?: string;
      sampleRate?: number;
      damgaAvailable?: boolean;
      sessionId?: string;
      text?: string;
      partial?: string;
      isEndpoint?: boolean;
      language?: string;
    }
  | { id: string; ok: false; error: string };

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function hasRequiredModelFiles(dir: string): Promise<boolean> {
  for (const name of REQUIRED_MODEL_FILES) {
    if (!(await fileExists(join(dir, name)))) return false;
  }
  return true;
}

async function resolveStreamingModelDir(options: {
  resourcesPath?: string;
  userDataDir?: string;
  hubDir: string;
}): Promise<string | null> {
  const candidates: string[] = [];
  if (options.resourcesPath) {
    candidates.push(join(options.resourcesPath, 'streaming-stt', 'model'));
  }
  if (options.userDataDir) {
    candidates.push(join(options.userDataDir, 'streaming-stt', 'model'));
  }

  for (const dir of candidates) {
    if (await hasRequiredModelFiles(dir)) return dir;
  }

  // Hugging Face yerel önbelleğinde varsa doğrudan çevrimdışı snapshot kullan.
  const snapshotsDir = join(options.hubDir, 'models--mihuai--turkish-stt-66m-v2', 'snapshots');
  try {
    const revs = await readdir(snapshotsDir, { withFileTypes: true });
    for (const rev of revs) {
      if (!rev.isDirectory()) continue;
      const dir = join(snapshotsDir, rev.name);
      if (await hasRequiredModelFiles(dir)) return dir;
    }
  } catch {
    // Önbellekte yoksa geç
  }

  return null;
}

async function resolveWorkerScriptPath(options: {
  resourcesPath?: string;
  appPath?: string;
}): Promise<string | null> {
  const candidates = [
    options.resourcesPath ? join(options.resourcesPath, 'streaming-stt', 'worker.py') : null,
    options.appPath ? join(options.appPath, 'resources', 'streaming-stt', 'worker.py') : null,
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return null;
}

async function listCandidatePythons(options: {
  resourcesPath?: string;
  userDataDir?: string;
}): Promise<string[]> {
  const candidates: string[] = [];
  const pyBinName = process.platform === 'win32' ? 'python.exe' : 'python';
  const pyDirName = process.platform === 'win32' ? 'Scripts' : 'bin';

  if (options.resourcesPath) {
    candidates.push(join(options.resourcesPath, 'streaming-stt', 'venv', pyDirName, pyBinName));
  }
  if (options.userDataDir) {
    candidates.push(join(options.userDataDir, 'streaming-stt', 'venv', pyDirName, pyBinName));
    if (process.platform !== 'win32') {
      candidates.push(join(options.userDataDir, 'streaming-stt', 'venv', 'bin', 'python3'));
    }
  }

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await isExecutable(candidate)) unique.push(candidate);
  }
  return unique;
}

async function probeSherpaPython(
  pythonPath: string
): Promise<{ hasSherpa: boolean; hasDamga: boolean }> {
  const script =
    "import importlib.util as u; print(('1' if (u.find_spec('sherpa_onnx') and u.find_spec('numpy')) else '0') + ',' + ('1' if u.find_spec('damga') else '0'))";
  try {
    const { stdout } = await execFileAsync(pythonPath, ['-c', script], {
      timeout: 3_000,
      env: { ...process.env, PATH: buildEnrichedPath(dirname(pythonPath)) },
    });
    const [sherpaFlag, damgaFlag] = stdout.trim().split(',');
    return { hasSherpa: sherpaFlag === '1', hasDamga: damgaFlag === '1' };
  } catch {
    return { hasSherpa: false, hasDamga: false };
  }
}

export type StreamingSttRunnerOptions = {
  userDataDir?: string;
  resourcesPath?: string;
  appPath?: string;
  hubDir?: string;
  idleUnloadMs?: number;
  logger?: { warn(message: string, context?: Record<string, unknown>): void };
};

export class StreamingSttRunner implements StreamingSttPort {
  private cachedDetect: { expiresAt: number; status: StreamingSttStatus } | null = null;
  private worker: {
    proc: ChildProcessWithoutNullStreams;
    pythonPath: string;
    modelDir: string;
    rejectAll: (error: Error) => void;
  } | null = null;
  private pending = new Map<
    string,
    { resolve: (res: WorkerResponse) => void; reject: (err: Error) => void }
  >();
  private queue: Promise<void> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private warmUpInFlight = false;
  private installPromise: Promise<Result<StreamingSttStatus, VoiceError>> | null = null;
  private installProgress: string | null = null;
  private autoInstallAttempted = false;

  constructor(private readonly options: StreamingSttRunnerOptions = {}) {}

  private managedBaseDir(): string {
    return this.options.userDataDir
      ? join(this.options.userDataDir, 'streaming-stt')
      : join(homedir(), '.local', 'share', 'orkestra', 'streaming-stt');
  }

  /**
   * İlk açılışta hafif anlık Türkçe dikte paketi (~71 MB model + sherpa-onnx)
   * henüz kurulu değilse kullanıcıyı bekletmeden arka planda hazırlar.
   */
  ensureInstalledInBackground(): void {
    if (this.autoInstallAttempted) return;
    if (process.env.CI === 'true' || process.env.ORKESTRA_SKIP_VOICE_STT === '1') return;
    this.autoInstallAttempted = true;
    void this.detect({ forceRefresh: true }).then((status) => {
      if (status.available && status.modelPath) return;
      void this.install();
    });
  }

  async detect(opts?: { forceRefresh?: boolean }): Promise<StreamingSttStatus> {
    const now = Date.now();
    if (!opts?.forceRefresh && this.cachedDetect && this.cachedDetect.expiresAt > now) {
      return this.cachedDetect.status;
    }

    const hubDir = this.options.hubDir ?? defaultHfHubDir();
    const [modelDir, pythonCandidates] = await Promise.all([
      resolveStreamingModelDir({
        resourcesPath: this.options.resourcesPath,
        userDataDir: this.options.userDataDir,
        hubDir,
      }),
      listCandidatePythons({
        resourcesPath: this.options.resourcesPath,
        userDataDir: this.options.userDataDir,
      }),
    ]);

    for (const py of pythonCandidates) {
      const probe = await probeSherpaPython(py);
      if (probe.hasSherpa) {
        const status: StreamingSttStatus = {
          available: Boolean(modelDir),
          engine: 'sherpa-turkish',
          pythonPath: py,
          ...(modelDir ? { modelPath: modelDir } : {}),
          modelId: STREAMING_STT_MODEL_REPO,
          modelSizeMb: STREAMING_STT_MODEL_SIZE_MB,
          damgaAvailable: probe.hasDamga,
          ...(this.installPromise
            ? {
                installing: true,
                installProgress: this.installProgress ?? 'Anlık Türkçe dikte modeli indiriliyor…',
              }
            : !modelDir
              ? {
                  reason:
                    'Anlık Türkçe dikte modeli henüz indirilmemiş. Ayarlar > Ses bölümünden tek tıkla kurabilirsiniz.',
                }
              : {}),
        };
        this.cachedDetect = { expiresAt: now + DETECT_CACHE_TTL_MS, status };
        return status;
      }
    }

    const status: StreamingSttStatus = {
      available: false,
      ...(modelDir ? { modelPath: modelDir } : {}),
      modelId: STREAMING_STT_MODEL_REPO,
      modelSizeMb: STREAMING_STT_MODEL_SIZE_MB,
      ...(this.installPromise
        ? {
            installing: true,
            installProgress: this.installProgress ?? 'Anlık Türkçe dikte paketi kuruluyor…',
            reason: this.installProgress ?? 'Anlık Türkçe dikte paketi arka planda kuruluyor…',
          }
        : {
            reason:
              'Anlık Türkçe dikte motoru henüz kurulmamış. Ayarlar > Ses bölümünden tek tıkla kurabilirsiniz.',
          }),
    };
    this.cachedDetect = { expiresAt: now + DETECT_CACHE_TTL_MS, status };
    return status;
  }

  private scheduleIdleUnload(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const delayMs = this.options.idleUnloadMs ?? resolveStreamingSttIdleUnloadMs();
    if (delayMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.dispose();
    }, delayMs);
    this.idleTimer.unref();
  }

  private clearIdleUnload(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async ensureWorker(
    pythonPath: string,
    modelDir: string
  ): Promise<ChildProcessWithoutNullStreams> {
    if (
      this.worker &&
      this.worker.pythonPath === pythonPath &&
      this.worker.modelDir === modelDir &&
      !this.worker.proc.killed &&
      this.worker.proc.exitCode === null &&
      this.worker.proc.signalCode === null &&
      !this.worker.proc.stdin.destroyed &&
      this.worker.proc.stdin.writable
    ) {
      return this.worker.proc;
    }
    this.dispose();

    const workerScript = await resolveWorkerScriptPath({
      resourcesPath: this.options.resourcesPath,
      appPath: this.options.appPath,
    });
    if (!workerScript) {
      throw new Error('Anlık Türkçe dikte işçi betiği bulunamadı.');
    }

    const threads = String(Math.max(1, Math.min(2, cpus().length || 2)));
    const proc = spawn(pythonPath, ['-u', workerScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PATH: buildEnrichedPath(dirname(pythonPath)),
        SOVRA_STREAMING_STT_MODEL_REPO: STREAMING_STT_MODEL_REPO,
        SOVRA_STREAMING_STT_MODEL_DIR: modelDir,
        SOVRA_STREAMING_STT_THREADS: threads,
        OMP_NUM_THREADS: threads,
        HF_HUB_DISABLE_PROGRESS_BARS: '1',
      },
    });

    let stderrTail = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-1000);
    });

    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as WorkerResponse;
        const entry = this.pending.get(parsed.id);
        if (entry) {
          this.pending.delete(parsed.id);
          entry.resolve(parsed);
        }
      } catch {
        // Beklenmeyen çıktı yoksayılır
      }
    });

    const rejectAll = (error: Error) => {
      rl.close();
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        entry.reject(error);
      }
      if (this.worker?.proc === proc) {
        this.worker = null;
      }
    };

    proc.on('exit', (code, signal) => {
      rejectAll(
        new Error(
          `Anlık dikte işçisi kapandı (kod=${String(code)}, sinyal=${String(signal)})${
            stderrTail.trim() ? `: ${stderrTail.trim()}` : ''
          }`
        )
      );
    });
    proc.on('error', (error) => rejectAll(error));

    this.worker = { proc, pythonPath, modelDir, rejectAll };
    return proc;
  }

  dispose(): void {
    this.clearIdleUnload();
    if (!this.worker) return;
    const current = this.worker;
    this.worker = null;
    try {
      current.proc.kill('SIGTERM');
    } catch {
      // Süreç zaten kapalı olabilir
    }
    current.rejectAll(new Error('Anlık dikte işçisi durduruldu.'));
  }

  private async runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async sendWorkerCommand(
    pythonPath: string,
    modelDir: string,
    payload: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<WorkerResponse> {
    return this.runSerialized(async () => {
      this.clearIdleUnload();
      try {
        const proc = await this.ensureWorker(pythonPath, modelDir);
        const reqId = randomUUID();
        const line = JSON.stringify({ id: reqId, ...payload });
        const timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;

        return await new Promise<WorkerResponse>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pending.delete(reqId);
            // Takılı kalan Python işçisini öldür ki sonraki dikte isteği taze süreçle başlasın.
            this.dispose();
            reject(new Error('Anlık dikte isteği zaman aşımına uğradı.'));
          }, timeoutMs);

          const onAbort = () => {
            clearTimeout(timer);
            this.pending.delete(reqId);
            reject(new Error('Dikte isteği iptal edildi.'));
          };

          if (options?.signal?.aborted) {
            onAbort();
            return;
          }
          options?.signal?.addEventListener('abort', onAbort, { once: true });

          this.pending.set(reqId, {
            resolve: (res) => {
              clearTimeout(timer);
              options?.signal?.removeEventListener('abort', onAbort);
              resolve(res);
            },
            reject: (e) => {
              clearTimeout(timer);
              options?.signal?.removeEventListener('abort', onAbort);
              reject(e);
            },
          });

          proc.stdin.write(`${line}\n`, (writeErr) => {
            if (writeErr) {
              clearTimeout(timer);
              options?.signal?.removeEventListener('abort', onAbort);
              this.pending.delete(reqId);
              reject(writeErr);
            }
          });
        });
      } finally {
        this.scheduleIdleUnload();
      }
    });
  }

  private async requireReadyStatus(): Promise<
    Result<{ pythonPath: string; modelDir: string }, VoiceError>
  > {
    let status = await this.detect();
    if ((!status.available || !status.pythonPath || !status.modelPath) && this.installPromise) {
      await this.installPromise;
      status = await this.detect({ forceRefresh: true });
    }
    if (!status.available || !status.pythonPath || !status.modelPath) {
      return err({
        type: 'local_stt_unavailable',
        message:
          status.reason ??
          'Anlık Türkçe dikte motoru henüz kurulu değil. Ayarlar > Ses bölümünden kurun.',
      });
    }
    return ok({ pythonPath: status.pythonPath, modelDir: status.modelPath });
  }

  async startSession(options?: {
    hotwords?: readonly string[];
    signal?: AbortSignal;
  }): Promise<Result<{ sessionId: string; sampleRate: number }, VoiceError>> {
    const ready = await this.requireReadyStatus();
    if (!ready.success) return ready;

    const tryStart = async (): Promise<
      Result<{ sessionId: string; sampleRate: number }, VoiceError>
    > => {
      const sessionId = randomUUID();
      const response = await this.sendWorkerCommand(
        ready.data.pythonPath,
        ready.data.modelDir,
        {
          action: 'start_session',
          sessionId,
          ...(options?.hotwords?.length ? { hotwords: [...options.hotwords] } : {}),
        },
        { signal: options?.signal }
      );
      if (!response.ok) {
        return err({ type: 'local_stt_failed', message: response.error });
      }
      return ok({
        sessionId: response.sessionId || sessionId,
        sampleRate: response.sampleRate ?? 16_000,
      });
    };

    try {
      return await tryStart();
    } catch (firstError) {
      if (options?.signal?.aborted) {
        const message = firstError instanceof Error ? firstError.message : String(firstError);
        return err({ type: 'local_stt_failed', message });
      }
      // Uyku-uyanma veya eski süreç kopması durumunda işçiyi temizleyip bir kez yeniden başlat.
      this.options.logger?.warn('Anlık dikte işçisi ilk denemede yanıt vermedi; yeniden başlatılıyor', {
        message: firstError instanceof Error ? firstError.message : String(firstError),
      });
      this.dispose();
      try {
        return await tryStart();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.options.logger?.warn('Anlık dikte oturumu başlatılamadı', { message });
        return err({ type: 'local_stt_failed', message });
      }
    }
  }

  async pushChunk(input: {
    sessionId: string;
    pcm16Base64: string;
    sampleRate?: number;
    signal?: AbortSignal;
  }): Promise<Result<{ text: string; isEndpoint: boolean }, VoiceError>> {
    const ready = await this.requireReadyStatus();
    if (!ready.success) return ready;

    try {
      const response = await this.sendWorkerCommand(
        ready.data.pythonPath,
        ready.data.modelDir,
        {
          action: 'feed_pcm',
          sessionId: input.sessionId,
          pcm16Base64: input.pcm16Base64,
          sampleRate: input.sampleRate ?? 16_000,
        },
        { timeoutMs: CHUNK_TIMEOUT_MS, signal: input.signal }
      );
      if (!response.ok) {
        return err({ type: 'local_stt_failed', message: response.error });
      }
      return ok({
        text: response.text ?? '',
        isEndpoint: Boolean(response.isEndpoint),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger?.warn('Anlık dikte ses parçası işlenemedi', { message });
      return err({ type: 'local_stt_failed', message });
    }
  }

  async finishSession(
    sessionId: string,
    signal?: AbortSignal
  ): Promise<Result<Transcription, VoiceError>> {
    const ready = await this.requireReadyStatus();
    if (!ready.success) return ready;

    try {
      const response = await this.sendWorkerCommand(
        ready.data.pythonPath,
        ready.data.modelDir,
        {
          action: 'finish_session',
          sessionId,
        },
        { timeoutMs: CHUNK_TIMEOUT_MS, signal }
      );
      if (!response.ok) {
        return err({ type: 'local_stt_failed', message: response.error });
      }
      return ok({
        text: response.text ?? '',
        languageCode: response.language ?? 'tr',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger?.warn('Anlık dikte oturumu sonlandırılamadı', { message });
      return err({ type: 'local_stt_failed', message });
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    if (!this.worker || this.worker.proc.killed) return;
    try {
      await this.sendWorkerCommand(
        this.worker.pythonPath,
        this.worker.modelDir,
        { action: 'cancel_session', sessionId },
        { timeoutMs: 3_000 }
      );
    } catch {
      // İptal hatası sessizce yutulur
    }
  }

  /**
   * Dikte motoru kuruluysa işçiyi tek bir `ping` ile arka planda ısıtır; zaten sıcaksa boşta
   * kapanma sayacını tazeler. Kurulum tetiklemez, asla hata fırlatmaz.
   */
  warmUp(): void {
    if (
      process.env.CI === 'true' ||
      process.env.NODE_ENV === 'test' ||
      this.warmUpInFlight
    ) {
      return;
    }
    const proc = this.worker?.proc;
    if (proc && !proc.killed && proc.exitCode === null && proc.signalCode === null) {
      this.scheduleIdleUnload();
      return;
    }
    this.warmUpInFlight = true;
    void (async () => {
      try {
        const status = await this.detect();
        if (!status.available || !status.pythonPath || !status.modelPath) return;
        await this.sendWorkerCommand(status.pythonPath, status.modelPath, { action: 'ping' });
      } catch {
        // Isıtma en iyi çaba ile yapılır.
      } finally {
        this.warmUpInFlight = false;
      }
    })();
  }

  async test(): Promise<
    Result<{ engine: 'sherpa-turkish'; model: string; latencyMs: number }, VoiceError>
  > {
    const status = await this.detect({ forceRefresh: true });
    if (!status.available || !status.pythonPath || !status.modelPath) {
      return err({
        type: 'local_stt_unavailable',
        message: status.reason ?? 'Anlık Türkçe dikte motoru bulunamadı.',
      });
    }

    const started = Date.now();
    try {
      const ping = await this.sendWorkerCommand(status.pythonPath, status.modelPath, {
        action: 'ping',
      });
      if (!ping.ok) {
        return err({ type: 'local_stt_failed', message: ping.error });
      }
      // 320 ms sessiz PCM akışını gerçek oturumda doğrula
      const silentPcm = Buffer.alloc(16_000 * 0.32 * 2).toString('base64');
      const res = await this.sendWorkerCommand(status.pythonPath, status.modelPath, {
        action: 'transcribe_pcm',
        pcm16Base64: silentPcm,
        sampleRate: 16_000,
      });
      if (!res.ok) {
        return err({ type: 'local_stt_failed', message: res.error });
      }
      return ok({
        engine: 'sherpa-turkish',
        model: STREAMING_STT_MODEL_REPO,
        latencyMs: Date.now() - started,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return err({ type: 'local_stt_failed', message });
    }
  }

  async install(): Promise<Result<StreamingSttStatus, VoiceError>> {
    if (this.installPromise) return this.installPromise;
    const run = this.performInstall().finally(() => {
      if (this.installPromise === run) {
        this.installPromise = null;
        this.installProgress = null;
        this.cachedDetect = null;
      }
    });
    this.installPromise = run;
    return run;
  }

  private async ensureUvBinary(baseDir: string, enrichedPath: string): Promise<string | null> {
    const uvName = process.platform === 'win32' ? 'uv.exe' : 'uv';
    const existing = await findBinaryInPath(uvName, enrichedPath);
    if (existing) return existing;

    // Pocket TTS tarafından indirilmiş uv varsa tekrar indirmeden onu kullan.
    if (this.options.userDataDir) {
      const sharedUv = join(this.options.userDataDir, 'pocket-tts', 'bin', uvName);
      if (await isExecutable(sharedUv)) return sharedUv;
    }

    const localBinDir = join(baseDir, 'bin');
    const localUv = join(localBinDir, uvName);
    if (await isExecutable(localUv)) return localUv;
    if (process.platform === 'win32') return null;

    this.installProgress = 'Python paket yöneticisi indiriliyor…';
    this.cachedDetect = null;
    await mkdir(localBinDir, { recursive: true });
    await execFileAsync('/bin/sh', ['-c', 'curl -LsSf https://astral.sh/uv/install.sh | sh'], {
      timeout: 120_000,
      env: {
        ...process.env,
        PATH: enrichedPath,
        UV_INSTALL_DIR: localBinDir,
        UV_NO_MODIFY_PATH: '1',
      },
    });
    return (await isExecutable(localUv)) ? localUv : null;
  }

  private async performInstall(): Promise<Result<StreamingSttStatus, VoiceError>> {
    const baseDir = this.managedBaseDir();
    const venvDir = join(baseDir, 'venv');
    const modelDir = join(baseDir, 'model');
    const venvPython = join(
      venvDir,
      process.platform === 'win32' ? 'Scripts' : 'bin',
      process.platform === 'win32' ? 'python.exe' : 'python'
    );
    const enrichedPath = buildEnrichedPath(join(baseDir, 'bin'));

    try {
      await mkdir(baseDir, { recursive: true });
      const uvBin = await this.ensureUvBinary(baseDir, enrichedPath).catch(() => null);

      const probe = (await isExecutable(venvPython))
        ? await probeSherpaPython(venvPython)
        : { hasSherpa: false, hasDamga: false };

      if (!probe.hasSherpa || !probe.hasDamga) {
        if (uvBin) {
          if (!(await isExecutable(venvPython))) {
            this.installProgress = 'Hafif dikte ortamı hazırlanıyor (Python 3.12)…';
            this.cachedDetect = null;
            await execFileAsync(uvBin, ['venv', '--python', '3.12', venvDir], {
              timeout: 180_000,
              env: { ...process.env, PATH: enrichedPath },
            });
          }
          this.installProgress = 'Anlık Türkçe dikte paketleri kuruluyor…';
          this.cachedDetect = null;
          await execFileAsync(
            uvBin,
            [
              'pip',
              'install',
              '--python',
              venvPython,
              'sherpa-onnx',
              'damga',
              'numpy',
              'huggingface_hub',
            ],
            {
              timeout: 240_000,
              env: { ...process.env, PATH: enrichedPath },
            }
          );
        } else {
          const pyBin =
            (await findBinaryInPath('python3.12', enrichedPath)) ??
            (await findBinaryInPath('python3', enrichedPath));
          if (!pyBin) {
            return err({
              type: 'local_stt_unavailable',
              message: 'Kurulum için uv veya Python 3.10+ gerekli.',
            });
          }
          if (!(await isExecutable(venvPython))) {
            this.installProgress = 'Python sanal ortamı oluşturuluyor…';
            this.cachedDetect = null;
            await execFileAsync(pyBin, ['-m', 'venv', venvDir], {
              timeout: 120_000,
              env: { ...process.env, PATH: enrichedPath },
            });
          }
          this.installProgress = 'Anlık Türkçe dikte paketleri kuruluyor…';
          this.cachedDetect = null;
          await execFileAsync(
            venvPython,
            [
              '-m',
              'pip',
              'install',
              '--upgrade',
              'sherpa-onnx',
              'damga',
              'numpy',
              'huggingface_hub',
            ],
            {
              timeout: 300_000,
              env: { ...process.env, PATH: enrichedPath },
            }
          );
        }
      }

      if (!(await hasRequiredModelFiles(modelDir))) {
        await mkdir(modelDir, { recursive: true });
        this.installProgress = 'Türkçe akış modeli indiriliyor (~71 MB)…';
        this.cachedDetect = null;
        const downloadCode = [
          'import os',
          'from huggingface_hub import snapshot_download',
          'snapshot_download(',
          '  repo_id="mihuai/turkish-stt-66m-v2",',
          '  local_dir=os.environ["SOVRA_STT_MODEL_OUT"],',
          '  allow_patterns=["config.json", "tokens.txt", "bpe.model", "encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx"],',
          ')',
        ].join('\n');
        await execFileAsync(venvPython, ['-c', downloadCode], {
          timeout: 300_000,
          env: {
            ...process.env,
            PATH: enrichedPath,
            SOVRA_STT_MODEL_OUT: modelDir,
            HF_HUB_DISABLE_PROGRESS_BARS: '1',
          },
        });
      }

      this.cachedDetect = null;
      const finalStatus = await this.detect({ forceRefresh: true });
      if (!finalStatus.available) {
        return err({
          type: 'local_stt_failed',
          message: 'Kurulum tamamlandı ancak anlık Türkçe dikte motoru doğrulanamadı.',
        });
      }
      return ok(finalStatus);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger?.warn('Anlık Türkçe dikte kurulumu başarısız', { message });
      return err({ type: 'local_stt_failed', message });
    }
  }
}
