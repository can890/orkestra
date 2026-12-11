import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, readdir } from 'node:fs/promises';
import { cpus, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { err, ok, type Result } from '@orkestra/shared';
import {
  DEFAULT_LOCAL_TTS_EMOTION,
  DEFAULT_LOCAL_TTS_VOICE_ID,
  POCKET_TTS_EMOTIONS,
  POCKET_TTS_VOICES,
  type LocalTtsStatus,
  type TtsEmotion,
  type VoiceError,
} from '@core/features/voice/api/contract';
import { buildEnrichedPath, defaultHfHubDir, findBinaryInPath } from './local-stt-runner';

const execFileAsync = promisify(execFile);

const POCKET_TTS_REPO_ID = 'wite-tech/pocket-tts-turkish';
const DETECT_CACHE_TTL_MS = 30_000;
// Masaüstünde (~700 MB RAM) 10 dk boşta kalınca kapatılır; uyanma anında paralel ısınır.
// Yalnız yavaş Huawei sunucusunda (SOVRA_HEADLESS=1) 6 saat sıcak tutulur.
export const DESKTOP_TTS_IDLE_UNLOAD_MS = 10 * 60_000;
export const HEADLESS_TTS_IDLE_UNLOAD_MS = 6 * 60 * 60_000;

export function resolveLocalTtsIdleUnloadMs(env: NodeJS.ProcessEnv = process.env): number {
  return env.SOVRA_HEADLESS === '1' ? HEADLESS_TTS_IDLE_UNLOAD_MS : DESKTOP_TTS_IDLE_UNLOAD_MS;
}

const REQUEST_TIMEOUT_MS = 90_000;
const AUDIO_CACHE_LIMIT = 80;

const DEFAULT_VOICES = POCKET_TTS_VOICES.map((v) => v.id);
const DEFAULT_EMOTIONS: TtsEmotion[] = POCKET_TTS_EMOTIONS.map((e) => e.id);

export type LocalTtsAudio = {
  bytes: Uint8Array;
  mimeType: string;
  voice: string;
  emotion: TtsEmotion;
  durationMs?: number;
};

export type LocalTtsPort = {
  detect(options?: { customPythonPath?: string; forceRefresh?: boolean }): Promise<LocalTtsStatus>;
  synthesize(input: {
    text: string;
    voice?: string;
    emotion?: TtsEmotion;
    customPythonPath?: string;
    signal?: AbortSignal;
  }): Promise<Result<LocalTtsAudio, VoiceError>>;
  test(options?: { voice?: string; emotion?: TtsEmotion; customPythonPath?: string }): Promise<
    Result<
      {
        engine: 'pocket-tts-turkish';
        voice: string;
        emotion: TtsEmotion;
        latencyMs: number;
      },
      VoiceError
    >
  >;
  install(): Promise<Result<LocalTtsStatus, VoiceError>>;
  ensureInstalledInBackground?(): void;
  warmUp?(): void;
  dispose(): void;
};

type WorkerResponse =
  | {
      id: string;
      ok: true;
      audio?: string;
      mimeType?: string;
      voice?: string;
      emotion?: string;
      durationMs?: number;
      voices?: string[];
    }
  | { id: string; ok: false; error: string };

/** Harici resources/pocket-tts/worker.py bulunamadığında devreye giren yedek gömülü işçi. */
const FALLBACK_WORKER_SCRIPT = [
  'import base64, io, json, os, sys, threading, wave',
  'real_stdout = sys.stdout',
  'sys.stdout = sys.stderr',
  'MODEL_SOURCE = os.environ.get("SOVRA_POCKET_TTS_MODEL", "wite-tech/pocket-tts-turkish")',
  'DEFAULT_VOICE = os.environ.get("SOVRA_POCKET_TTS_VOICE", "female_2")',
  'DEFAULT_EMOTION = os.environ.get("SOVRA_POCKET_TTS_EMOTION", "sakin")',
  'THREADS = max(1, min(8, int(os.environ.get("SOVRA_POCKET_TTS_THREADS", "6"))))',
  'FIXED_SEED = 42',
  'PRONUNCIATIONS = {"AI":"yapay zeka","API":"ey pi ay","UI":"yu ay","URL":"adres","SSH":"es es eyç","GitHub":"githab","TypeScript":"taypskript","JavaScript":"cavaskript","Python":"payton","macOS":"mek o es","Mac":"mek","Huawei":"huavey","Claude":"klod","Gemini":"cemini","Codex":"kodeks","Docker":"dokır","JSON":"ceysın","SQL":"es kü el","TTS":"seslendirme","STT":"dikte","MCP":"em si pi","3D":"üç boyutlu","3d":"üç boyutlu","360°":"üç yüz altmış derece","WhatsApp":"Vatsap"}',
  '_tts = None; _np = None; _lameenc = None',
  'def init_model():',
  '  global _tts, _np, _lameenc',
  '  if _tts is not None: return _tts',
  '  import numpy as np, torch',
  '  from pocket_tts_turkish import TurkishTTS',
  '  torch.set_num_threads(THREADS)',
  '  _np = np',
  '  try:',
  '    import lameenc; _lameenc = lameenc',
  '  except Exception:',
  '    _lameenc = None',
  '  _tts = TurkishTTS.from_pretrained(MODEL_SOURCE, device="cpu", pronunciations=PRONUNCIATIONS)',
  '  return _tts',
  'def norm_emo(raw):',
  '  if raw is None: return None',
  '  v = str(raw).strip().lower()',
  '  return None if v in ("", "neutral", "nötr", "none", "dogal", "doğal") else v',
  'def encode_audio(samples, sr):',
  '  pcm = (_np.clip(samples, -1.0, 1.0) * 32767.0).astype(_np.int16).tobytes()',
  '  if _lameenc is not None:',
  '    enc = _lameenc.Encoder(); enc.set_bit_rate(96); enc.set_in_sample_rate(sr); enc.set_channels(1); enc.set_quality(5)',
  '    out = bytearray(); p = enc.encode(pcm)',
  '    if p: out.extend(p)',
  '    t = enc.flush()',
  '    if t: out.extend(t)',
  '    if len(out) >= 128: return bytes(out), "audio/mpeg"',
  '  buf = io.BytesIO()',
  '  with wave.open(buf, "wb") as wf:',
  '    wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(sr); wf.writeframes(pcm)',
  '  return buf.getvalue(), "audio/wav"',
  'for raw in sys.stdin:',
  '  line = raw.strip()',
  '  if not line: continue',
  '  req_id = "unknown"',
  '  try:',
  '    req = json.loads(line); req_id = str(req.get("id") or "unknown")',
  '    tts = init_model()',
  '    action = req.get("action") or "synthesize"',
  '    if action == "ping":',
  '      out = {"id": req_id, "ok": True, "voices": list(tts.voices)}',
  '    else:',
  '      text = str(req.get("text") or "").strip()',
  '      if not text: raise ValueError("Okunacak metin boş.")',
  '      voice = str(req.get("voice") or DEFAULT_VOICE).strip() or DEFAULT_VOICE',
  '      if voice not in tts.voices: voice = tts.default_voice',
  '      emo = norm_emo(req.get("emotion") if "emotion" in req else DEFAULT_EMOTION)',
  '      audio = tts.generate(text, voice=voice, emotion=emo, seed=FIXED_SEED)',
  '      data, mime = encode_audio(audio, tts.sample_rate)',
  '      out = {"id": req_id, "ok": True, "audio": base64.b64encode(data).decode("ascii"), "mimeType": mime, "voice": voice, "emotion": emo or "neutral", "durationMs": int(round((len(audio) / float(tts.sample_rate)) * 1000))}',
  '    real_stdout.write(json.dumps(out, ensure_ascii=False) + "\\n")',
  '  except Exception as exc:',
  '    real_stdout.write(json.dumps({"id": req_id, "ok": False, "error": str(exc)[:400]}, ensure_ascii=False) + "\\n")',
  '  real_stdout.flush()',
].join('\n');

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

async function listModelVoices(modelDir: string): Promise<string[]> {
  try {
    const entries = await readdir(join(modelDir, 'voices'), { withFileTypes: true });
    const names = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.wav'))
      .map((entry) => entry.name.slice(0, -4));
    if (names.length === 0) return [...DEFAULT_VOICES];
    // Katalog sırasını koru, bilinmeyen özel sesler varsa sona ekle.
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const known of DEFAULT_VOICES) {
      if (names.includes(known)) {
        ordered.push(known);
        seen.add(known);
      }
    }
    for (const extra of names.sort((a, b) => a.localeCompare(b))) {
      if (!seen.has(extra)) ordered.push(extra);
    }
    return ordered;
  } catch {
    return [...DEFAULT_VOICES];
  }
}

async function resolvePocketModelDir(options: {
  resourcesPath?: string;
  userDataDir?: string;
  hubDir: string;
}): Promise<string | null> {
  const candidates: string[] = [];
  if (options.resourcesPath) {
    candidates.push(join(options.resourcesPath, 'pocket-tts', 'model'));
  }
  if (options.userDataDir) {
    candidates.push(join(options.userDataDir, 'pocket-tts', 'model'));
  }

  for (const dir of candidates) {
    if (
      (await fileExists(join(dir, 'model.safetensors'))) &&
      (await fileExists(join(dir, 'config.yaml')))
    ) {
      return dir;
    }
  }

  // Hugging Face yerel önbelleğinde varsa doğrudan snapshot klasörünü kullan (çevrimdışı).
  const snapshotsDir = join(options.hubDir, 'models--wite-tech--pocket-tts-turkish', 'snapshots');
  try {
    const revs = await readdir(snapshotsDir, { withFileTypes: true });
    for (const rev of revs) {
      if (!rev.isDirectory()) continue;
      const dir = join(snapshotsDir, rev.name);
      if (
        (await fileExists(join(dir, 'model.safetensors'))) &&
        (await fileExists(join(dir, 'config.yaml')))
      ) {
        return dir;
      }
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
    options.resourcesPath ? join(options.resourcesPath, 'pocket-tts', 'worker.py') : null,
    options.appPath ? join(options.appPath, 'resources', 'pocket-tts', 'worker.py') : null,
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return null;
}

async function listCandidatePythons(options: {
  customPythonPath?: string;
  resourcesPath?: string;
  userDataDir?: string;
}): Promise<string[]> {
  const home = homedir();
  const candidates: string[] = [];

  if (options.customPythonPath?.trim()) {
    candidates.push(options.customPythonPath.trim());
  }
  if (options.resourcesPath) {
    candidates.push(
      join(options.resourcesPath, 'pocket-tts', 'venv', 'bin', 'python'),
      join(options.resourcesPath, 'pocket-tts', 'venv', 'bin', 'python3')
    );
  }
  if (options.userDataDir) {
    candidates.push(
      join(options.userDataDir, 'pocket-tts', 'venv', 'bin', 'python'),
      join(options.userDataDir, 'pocket-tts', 'venv', 'bin', 'python3')
    );
  }

  for (const venvRoot of [join(home, '.venvs'), join(home, '.local', 'share')]) {
    try {
      const dirs = await readdir(venvRoot, { withFileTypes: true });
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
        candidates.push(join(venvRoot, dir.name, 'bin', 'python3'));
        candidates.push(join(venvRoot, dir.name, 'bin', 'python'));
      }
    } catch {
      // Dizin yoksa geç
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

async function probePocketTtsPython(pythonPath: string): Promise<boolean> {
  const script =
    "import importlib.util as u; print('ok' if u.find_spec('pocket_tts_turkish') else '')";
  try {
    const { stdout } = await execFileAsync(pythonPath, ['-c', script], {
      timeout: 3_000,
      env: { ...process.env, PATH: buildEnrichedPath(dirname(pythonPath)) },
    });
    return stdout.trim() === 'ok';
  } catch {
    return false;
  }
}

export type LocalTtsRunnerOptions = {
  userDataDir?: string;
  resourcesPath?: string;
  appPath?: string;
  hubDir?: string;
  idleUnloadMs?: number;
  logger?: { warn(message: string, context?: Record<string, unknown>): void };
};

export class LocalTtsRunner implements LocalTtsPort {
  private cachedDetect: { key: string; expiresAt: number; status: LocalTtsStatus } | null = null;
  private worker: {
    proc: ChildProcessWithoutNullStreams;
    pythonPath: string;
    modelSource: string;
    rejectAll: (error: Error) => void;
  } | null = null;
  private pending = new Map<
    string,
    { resolve: (res: WorkerResponse) => void; reject: (err: Error) => void }
  >();
  private queue: Promise<void> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private audioCache = new Map<string, LocalTtsAudio>();
  private installPromise: Promise<Result<LocalTtsStatus, VoiceError>> | null = null;
  private installProgress: string | null = null;
  private autoInstallAttempted = false;
  private warmUpInFlight = false;

  constructor(private readonly options: LocalTtsRunnerOptions = {}) {}

  private managedBaseDir(): string {
    return this.options.userDataDir
      ? join(this.options.userDataDir, 'pocket-tts')
      : join(homedir(), '.local', 'share', 'orkestra', 'pocket-tts');
  }

  /**
   * Uygulama ilk kez açıldığında gömülü Türkçe ses ortamı ve model dosyası henüz yoksa
   * kullanıcıyı bekletmeden arka planda tek seferlik otomatik kurulum başlatır.
   */
  ensureInstalledInBackground(): void {
    if (this.autoInstallAttempted) return;
    if (process.env.CI === 'true' || process.env.ORKESTRA_SKIP_VOICE_TTS === '1') return;
    this.autoInstallAttempted = true;
    void this.detect({ forceRefresh: true }).then((status) => {
      if (status.available && status.modelPath) return;
      void this.install();
    });
  }

  /**
   * Pocket TTS kuruluysa işçiyi arka planda tek bir `ping` ile ısıtarak Torch ve
   * Türkçe ses modelini belleğe önceden yükler; kurulum tetiklemez ve asla hata fırlatmaz.
   */
  warmUp(): void {
    if (this.worker && !this.worker.proc.killed) {
      // Zaten sıcak: boşta kapanma sayacını tazele.
      this.scheduleIdleUnload();
      return;
    }
    if (this.warmUpInFlight) return;
    if (
      process.env.CI === 'true' ||
      process.env.NODE_ENV === 'test' ||
      process.env.ORKESTRA_SKIP_VOICE_TTS === '1'
    ) {
      return;
    }
    this.warmUpInFlight = true;
    void (async () => {
      try {
        const status = await this.detect();
        if (!status.available || !status.pythonPath) return;
        const pythonPath = status.pythonPath;
        const modelSource = status.modelPath ?? POCKET_TTS_REPO_ID;
        await this.runSerialized(async () => {
          if (this.worker && !this.worker.proc.killed) {
            this.scheduleIdleUnload();
            return;
          }
          this.clearIdleUnload();
          try {
            const proc = await this.ensureWorker(pythonPath, modelSource);
            const reqId = randomUUID();
            const payload = JSON.stringify({ id: reqId, action: 'ping' });
            await new Promise<WorkerResponse>((resolve, reject) => {
              const timer = setTimeout(() => {
                this.pending.delete(reqId);
                this.dispose();
                reject(new Error('Yerel ses ısıtma zaman aşımına uğradı.'));
              }, REQUEST_TIMEOUT_MS);
              timer.unref();
              this.pending.set(reqId, {
                resolve: (res) => {
                  clearTimeout(timer);
                  resolve(res);
                },
                reject: (e) => {
                  clearTimeout(timer);
                  reject(e);
                },
              });
              proc.stdin.write(`${payload}\n`, (writeErr) => {
                if (writeErr) {
                  clearTimeout(timer);
                  this.pending.delete(reqId);
                  reject(writeErr);
                }
              });
            });
          } finally {
            if (this.worker && !this.worker.proc.killed) {
              this.scheduleIdleUnload();
            }
          }
        });
      } catch (error) {
        this.options.logger?.warn('Yerel Pocket TTS ön ısıtması atlandı', {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.warmUpInFlight = false;
      }
    })();
  }

  async detect(opts?: {
    customPythonPath?: string;
    forceRefresh?: boolean;
  }): Promise<LocalTtsStatus> {
    const customKey = opts?.customPythonPath?.trim() ?? '';
    const now = Date.now();
    if (
      !opts?.forceRefresh &&
      this.cachedDetect &&
      this.cachedDetect.key === customKey &&
      this.cachedDetect.expiresAt > now
    ) {
      return this.cachedDetect.status;
    }

    const hubDir = this.options.hubDir ?? defaultHfHubDir();
    const [modelDir, pythonCandidates] = await Promise.all([
      resolvePocketModelDir({
        resourcesPath: this.options.resourcesPath,
        userDataDir: this.options.userDataDir,
        hubDir,
      }),
      listCandidatePythons({
        customPythonPath: customKey || undefined,
        resourcesPath: this.options.resourcesPath,
        userDataDir: this.options.userDataDir,
      }),
    ]);

    for (const py of pythonCandidates) {
      if (await probePocketTtsPython(py)) {
        const voices = modelDir ? await listModelVoices(modelDir) : [...DEFAULT_VOICES];
        const status: LocalTtsStatus = {
          available: true,
          engine: 'pocket-tts-turkish',
          pythonPath: py,
          ...(modelDir ? { modelPath: modelDir } : {}),
          voices,
          emotions: [...DEFAULT_EMOTIONS],
          ...(this.installPromise
            ? {
                installing: true,
                installProgress: this.installProgress ?? 'Türkçe ses modeli indiriliyor…',
              }
            : {}),
        };
        this.cachedDetect = { key: customKey, expiresAt: now + DETECT_CACHE_TTL_MS, status };
        return status;
      }
    }

    const status: LocalTtsStatus = {
      available: false,
      ...(modelDir ? { modelPath: modelDir } : {}),
      voices: [...DEFAULT_VOICES],
      emotions: [...DEFAULT_EMOTIONS],
      ...(this.installPromise
        ? {
            installing: true,
            installProgress: this.installProgress ?? 'Yerel Türkçe ses paketi kuruluyor…',
            reason: this.installProgress ?? 'Yerel Türkçe ses paketi arka planda kuruluyor…',
          }
        : {
            reason:
              'Gömülü Pocket TTS Türkçe motoru henüz kurulmamış. Ayarlar > Ses bölümünden tek tıkla kurabilirsiniz.',
          }),
    };
    this.cachedDetect = { key: customKey, expiresAt: now + DETECT_CACHE_TTL_MS, status };
    return status;
  }

  private scheduleIdleUnload(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const delayMs = this.options.idleUnloadMs ?? resolveLocalTtsIdleUnloadMs();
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

  private cacheAudio(key: string, audio: LocalTtsAudio): void {
    this.audioCache.delete(key);
    this.audioCache.set(key, audio);
    while (this.audioCache.size > AUDIO_CACHE_LIMIT) {
      const oldest = this.audioCache.keys().next().value;
      if (oldest !== undefined) this.audioCache.delete(oldest);
      else break;
    }
  }

  private async ensureWorker(
    pythonPath: string,
    modelSource: string
  ): Promise<ChildProcessWithoutNullStreams> {
    if (
      this.worker &&
      this.worker.pythonPath === pythonPath &&
      this.worker.modelSource === modelSource &&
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
    const threads = String(Math.max(1, Math.min(6, cpus().length || 4)));
    const args = workerScript ? ['-u', workerScript] : ['-u', '-c', FALLBACK_WORKER_SCRIPT];

    const proc = spawn(pythonPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PATH: buildEnrichedPath(dirname(pythonPath)),
        SOVRA_POCKET_TTS_MODEL: modelSource,
        SOVRA_POCKET_TTS_VOICE: DEFAULT_LOCAL_TTS_VOICE_ID,
        SOVRA_POCKET_TTS_EMOTION: DEFAULT_LOCAL_TTS_EMOTION,
        SOVRA_POCKET_TTS_THREADS: threads,
        OMP_NUM_THREADS: threads,
        MKL_NUM_THREADS: threads,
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
          `Yerel ses işçisi kapandı (kod=${String(code)}, sinyal=${String(signal)})${
            stderrTail.trim() ? `: ${stderrTail.trim()}` : ''
          }`
        )
      );
    });
    proc.on('error', (error) => rejectAll(error));

    this.worker = { proc, pythonPath, modelSource, rejectAll };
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
    current.rejectAll(new Error('Yerel ses işçisi durduruldu.'));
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

  async synthesize(input: {
    text: string;
    voice?: string;
    emotion?: TtsEmotion;
    customPythonPath?: string;
    signal?: AbortSignal;
  }): Promise<Result<LocalTtsAudio, VoiceError>> {
    const text = input.text.trim();
    if (!text) {
      return err({ type: 'invalid_input', message: 'Okunacak metin boş.' });
    }

    let status = await this.detect({ customPythonPath: input.customPythonPath });
    if ((!status.available || !status.pythonPath) && this.installPromise) {
      await this.installPromise;
      status = await this.detect({ customPythonPath: input.customPythonPath, forceRefresh: true });
    }
    if (!status.available || !status.pythonPath) {
      return err({
        type: 'local_tts_unavailable',
        message:
          status.reason ??
          'Gömülü Pocket TTS Türkçe motoru bulunamadı. Ayarlar > Ses bölümünden kontrol edin.',
      });
    }

    const voice = input.voice?.trim() || DEFAULT_LOCAL_TTS_VOICE_ID;
    const emotion: TtsEmotion = input.emotion ?? DEFAULT_LOCAL_TTS_EMOTION;
    const cacheKey = `${status.pythonPath}|${voice}|${emotion}|${text}`;
    const cached = this.audioCache.get(cacheKey);
    if (cached) {
      this.cacheAudio(cacheKey, cached);
      return ok(cached);
    }

    const modelSource = status.modelPath ?? POCKET_TTS_REPO_ID;

    return this.runSerialized(async () => {
      if (input.signal?.aborted) {
        return err({ type: 'local_tts_failed', message: 'Seslendirme iptal edildi.' });
      }
      const secondHit = this.audioCache.get(cacheKey);
      if (secondHit) return ok(secondHit);

      this.clearIdleUnload();
      try {
        const proc = await this.ensureWorker(status.pythonPath!, modelSource);
        const reqId = randomUUID();
        const payload = JSON.stringify({
          id: reqId,
          action: 'synthesize',
          text,
          voice,
          emotion,
        });

        const response = await new Promise<WorkerResponse>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pending.delete(reqId);
            // Takılı kalan Python işçisini öldür ki sıralı kuyruk kaymasın.
            this.dispose();
            reject(new Error('Yerel seslendirme zaman aşımına uğradı.'));
          }, REQUEST_TIMEOUT_MS);
          timer.unref();

          const onAbort = () => {
            clearTimeout(timer);
            this.pending.delete(reqId);
            reject(new Error('Seslendirme iptal edildi.'));
          };

          if (input.signal?.aborted) {
            onAbort();
            return;
          }
          input.signal?.addEventListener('abort', onAbort, { once: true });

          this.pending.set(reqId, {
            resolve: (res) => {
              clearTimeout(timer);
              input.signal?.removeEventListener('abort', onAbort);
              resolve(res);
            },
            reject: (e) => {
              clearTimeout(timer);
              input.signal?.removeEventListener('abort', onAbort);
              reject(e);
            },
          });

          proc.stdin.write(`${payload}\n`, (writeErr) => {
            if (writeErr) {
              clearTimeout(timer);
              input.signal?.removeEventListener('abort', onAbort);
              this.pending.delete(reqId);
              reject(writeErr);
            }
          });
        });

        if (!response.ok || !response.audio) {
          const errMsg = !response.ok ? response.error : 'Boş ses çıktısı döndü.';
          this.options.logger?.warn('Yerel Pocket TTS başarısız oldu', { error: errMsg });
          return err({ type: 'local_tts_failed', message: errMsg });
        }

        const bytes = new Uint8Array(Buffer.from(response.audio, 'base64'));
        const result: LocalTtsAudio = {
          bytes,
          mimeType: response.mimeType || 'audio/mpeg',
          voice: response.voice || voice,
          emotion,
          durationMs: response.durationMs,
        };
        if (bytes.byteLength > 128) {
          this.cacheAudio(cacheKey, result);
        }
        return ok(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.options.logger?.warn('Yerel Pocket TTS çalıştırma hatası', { message });
        return err({ type: 'local_tts_failed', message });
      } finally {
        this.scheduleIdleUnload();
      }
    });
  }

  async test(opts?: { voice?: string; emotion?: TtsEmotion; customPythonPath?: string }): Promise<
    Result<
      {
        engine: 'pocket-tts-turkish';
        voice: string;
        emotion: TtsEmotion;
        latencyMs: number;
      },
      VoiceError
    >
  > {
    const status = await this.detect({
      customPythonPath: opts?.customPythonPath,
      forceRefresh: true,
    });
    if (!status.available) {
      return err({
        type: 'local_tts_unavailable',
        message: status.reason ?? 'Gömülü Pocket TTS Türkçe motoru bulunamadı.',
      });
    }
    const voice = opts?.voice?.trim() || DEFAULT_LOCAL_TTS_VOICE_ID;
    const emotion: TtsEmotion = opts?.emotion ?? DEFAULT_LOCAL_TTS_EMOTION;
    const started = Date.now();
    const res = await this.synthesize({
      text: 'Merhaba, yerel Türkçe ses motoru hazır.',
      voice,
      emotion,
      customPythonPath: opts?.customPythonPath,
    });
    if (!res.success) return res;
    return ok({
      engine: 'pocket-tts-turkish',
      voice: res.data.voice,
      emotion: res.data.emotion,
      latencyMs: Date.now() - started,
    });
  }

  async install(): Promise<Result<LocalTtsStatus, VoiceError>> {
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
    const existing = await findBinaryInPath('uv', enrichedPath);
    if (existing) return existing;
    const localBinDir = join(baseDir, 'bin');
    const localUv = join(localBinDir, process.platform === 'win32' ? 'uv.exe' : 'uv');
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

  private async performInstall(): Promise<Result<LocalTtsStatus, VoiceError>> {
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

      if (uvBin) {
        if (!(await isExecutable(venvPython))) {
          this.installProgress = 'Türkçe ses ortamı hazırlanıyor (Python 3.12)…';
          this.cachedDetect = null;
          await execFileAsync(uvBin, ['venv', '--python', '3.12', venvDir], {
            timeout: 180_000,
            env: { ...process.env, PATH: enrichedPath },
          });
        }
        if (!(await probePocketTtsPython(venvPython))) {
          this.installProgress = 'Pocket TTS Türkçe paketleri indiriliyor…';
          this.cachedDetect = null;
          await execFileAsync(
            uvBin,
            ['pip', 'install', '--python', venvPython, 'pocket-tts-turkish', 'lameenc'],
            {
              timeout: 360_000,
              env: { ...process.env, PATH: enrichedPath },
            }
          );
        }
      } else {
        const pyBin =
          (await findBinaryInPath('python3.12', enrichedPath)) ??
          (await findBinaryInPath('python3', enrichedPath));
        if (!pyBin) {
          return err({
            type: 'local_tts_unavailable',
            message: 'Kurulum için sistemde uv veya Python 3 bulunamadı.',
          });
        }
        if (!(await isExecutable(venvPython))) {
          this.installProgress = 'Türkçe ses ortamı hazırlanıyor…';
          this.cachedDetect = null;
          await execFileAsync(pyBin, ['-m', 'venv', venvDir], {
            timeout: 180_000,
            env: { ...process.env, PATH: enrichedPath },
          });
        }
        if (!(await probePocketTtsPython(venvPython))) {
          this.installProgress = 'Pocket TTS Türkçe paketleri indiriliyor…';
          this.cachedDetect = null;
          await execFileAsync(
            venvPython,
            ['-m', 'pip', 'install', '--upgrade', 'pocket-tts-turkish', 'lameenc'],
            {
              timeout: 360_000,
              env: { ...process.env, PATH: enrichedPath },
            }
          );
        }
      }

      // 434 MB Türkçe model ve 6 ses örneğini yerel klasöre indir (ilk dinlemede bekleme olmasın).
      const hasModel =
        (await fileExists(join(modelDir, 'model.safetensors'))) &&
        (await fileExists(join(modelDir, 'config.yaml')));
      if (!hasModel) {
        this.installProgress = 'Türkçe ses modeli ve 6 konuşmacı indiriliyor…';
        this.cachedDetect = null;
        await mkdir(modelDir, { recursive: true });
        const downloadScript = [
          'import os',
          'from huggingface_hub import snapshot_download',
          'snapshot_download(',
          '  repo_id="wite-tech/pocket-tts-turkish",',
          '  local_dir=os.environ["SOVRA_MODEL_OUT"],',
          '  allow_patterns=["config.yaml", "model.safetensors", "tokenizer.model", "voices/*.wav"],',
          '  ignore_patterns=["voices/*/*"],',
          ')',
        ].join('\n');
        await execFileAsync(venvPython, ['-c', downloadScript], {
          timeout: 360_000,
          env: {
            ...process.env,
            PATH: enrichedPath,
            SOVRA_MODEL_OUT: modelDir,
            HF_HUB_DISABLE_PROGRESS_BARS: '1',
          },
        });
      }

      this.installProgress = null;
      this.cachedDetect = null;
      const status = await this.detect({ forceRefresh: true });
      if (!status.available) {
        return err({
          type: 'local_tts_failed',
          message: 'Paketler kuruldu ancak Pocket TTS Türkçe motoru doğrulanamadı.',
        });
      }
      return ok(status);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger?.warn('Pocket TTS kurulumu başarısız', { message });
      return err({ type: 'local_tts_failed', message: `Kurulum başarısız: ${message}` });
    }
  }
}
