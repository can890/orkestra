import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const COLAB_QWEN_SESSION = 'qwen4';
export const COLAB_QWEN_PORT = 8099;
export const COLAB_QWEN_BASE_URL = `http://127.0.0.1:${COLAB_QWEN_PORT}`;
export const COLAB_QWEN_DEFAULT_CONTEXT_WINDOW = 262_144;
export const COLAB_QWEN_ORIGINAL_MODEL_ID = 'qwen4-original';
export const COLAB_QWEN_UNCENSORED_MODEL_ID = 'qwen4-uncensored';
/** Geriye dönük varsayılan model kimliği (orijinal tam güç kodlama). */
export const COLAB_QWEN_MODEL_ID = COLAB_QWEN_ORIGINAL_MODEL_ID;
export const COLAB_QWEN_BASE_REPO = 'unsloth/Qwen4-35B-A3B-GGUF';
export const COLAB_QWEN_LORA_REPO = 'OS-Software/Qwen4-35B-A3B-Uncensored-Heretic-v2-GGUF';
export const COLAB_QWEN_LORA_FILE = 'lora/Qwen4-35B-A3B-Uncensored-Heretic-v2-LoRA.gguf';
export const COLAB_QWEN_REMOTE_TEMPLATE_PATH = '/content/models/qwen4-chat-template.jinja';
const QWEN4_UNEXPECTED_PART_RAISE =
  "{{- raise_exception('Unexpected content part type ' ~ item.get('type') ~ '. Supported types are text, image, image_url, video, video_url, audio and audio_url.') -}}";
const QWEN4_SAFE_PART_FALLBACK =
  "{%- if item is mapping and item.get('type') == 'tool_reference' -%}{{- '[tool_reference: ' ~ (item.get('tool_name') or item.get('name') or (item | tojson)) ~ ']' -}}{%- elif item is mapping and item.get('text') -%}{{- item.get('text') -}}{%- else -%}{{- item | tojson -}}{%- endif -%}";
export const COLAB_QWEN_MODEL_FILES_Q8 = [
  'Q8_0/Qwen4-35B-A3B-Q8_0-00001-of-00002.gguf',
  'Q8_0/Qwen4-35B-A3B-Q8_0-00002-of-00002.gguf',
  'mmproj-BF16.gguf',
] as const;
export const COLAB_QWEN_MODEL_FILES_Q5 = [
  'UD-Q5_K_M/Qwen4-35B-A3B-UD-Q5_K_M-00001-of-00002.gguf',
  'UD-Q5_K_M/Qwen4-35B-A3B-UD-Q5_K_M-00002-of-00002.gguf',
  'mmproj-BF16.gguf',
] as const;

export type ColabQwenVariant = 'original' | 'uncensored';

export function variantFromModelId(modelId: string | null | undefined): ColabQwenVariant {
  return modelId === COLAB_QWEN_UNCENSORED_MODEL_ID || modelId === 'haiku'
    ? 'uncensored'
    : 'original';
}

export function variantDisplayLabel(variant: ColabQwenVariant): string {
  return variant === 'uncensored' ? 'Sansürsüz (Heretic v2)' : 'Orijinal (Kodlama)';
}

export type ColabQwenPhase =
  | 'stopped'
  | 'starting_vm'
  | 'uploading_engine'
  | 'downloading_model'
  | 'starting_server'
  | 'opening_tunnel'
  | 'running'
  | 'stopping'
  | 'error';

export interface ColabQwenStatus {
  phase: ColabQwenPhase;
  variant: ColabQwenVariant;
  stageLabel: string;
  balanceUnits: number | null;
  usageRatePerHour: number | null;
  activeSession: boolean;
  tunnelOpen: boolean;
  serverHealthy: boolean;
  error: string | null;
  updatedAt: number;
}

type StatusListener = (status: ColabQwenStatus) => void;

interface PersistedStateFile {
  ownerPid: number;
  status: ColabQwenStatus;
}

let currentStatus: ColabQwenStatus = {
  phase: 'stopped',
  variant: 'original',
  stageLabel: 'Colab makinesi kapalı',
  balanceUnits: null,
  usageRatePerHour: null,
  activeSession: false,
  tunnelOpen: false,
  serverHealthy: false,
  error: null,
  updatedAt: Date.now(),
};

const listeners = new Set<StatusListener>();
let tunnelProcess: ChildProcess | null = null;
let inFlightEnsure: Promise<ColabQwenStatus> | null = null;
let cancelRequested = false;

function resolveSharedStatePath(env: Record<string, string | undefined> = process.env): string {
  const home = env.HOME || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'runtime-state.json');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isBusyPhase(phase: ColabQwenPhase): boolean {
  return (
    phase === 'starting_vm' ||
    phase === 'uploading_engine' ||
    phase === 'downloading_model' ||
    phase === 'starting_server' ||
    phase === 'opening_tunnel' ||
    phase === 'stopping'
  );
}

function readSharedState(): PersistedStateFile | null {
  try {
    const file = resolveSharedStatePath();
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as PersistedStateFile;
    if (!parsed || typeof parsed.ownerPid !== 'number' || !parsed.status) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeSharedState(status: ColabQwenStatus): void {
  try {
    const file = resolveSharedStatePath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ownerPid: process.pid, status }), 'utf8');
  } catch {
    // Diske yazılamazsa bellek içi durumla devam et.
  }
}

function emitStatus(patch: Partial<ColabQwenStatus>): ColabQwenStatus {
  currentStatus = {
    ...currentStatus,
    ...patch,
    updatedAt: Date.now(),
  };
  writeSharedState(currentStatus);
  for (const listener of listeners) {
    try {
      listener(currentStatus);
    } catch {
      // Dinleyici hataları akışı bozmamalı.
    }
  }
  return currentStatus;
}

export function getColabQwenStatus(): ColabQwenStatus {
  const shared = readSharedState();
  if (
    shared &&
    shared.ownerPid !== process.pid &&
    shared.status.updatedAt > currentStatus.updatedAt
  ) {
    if (!isBusyPhase(shared.status.phase) || isPidAlive(shared.ownerPid)) {
      currentStatus = {
        ...shared.status,
        variant: shared.status.variant === 'uncensored' ? 'uncensored' : 'original',
      };
    }
  }
  return currentStatus;
}

export function subscribeColabQwenStatus(listener: StatusListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resolveColabBinary(env: Record<string, string | undefined> = process.env): string {
  const home = env.HOME || homedir();
  const candidates = [
    env.COLAB_CLI_PATH?.trim(),
    join(home, '.local', 'bin', 'colab'),
    '/opt/homebrew/bin/colab',
    '/usr/local/bin/colab',
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'colab';
}

export function resolveCachedEngineArchive(
  cudaArch: string = '120',
  env: Record<string, string | undefined> = process.env
): string {
  const home = env.HOME || homedir();
  const suffix = cudaArch === '80' ? 'llama-sm80.tar.gz' : 'llama-sm120.tar.gz';
  return join(home, '.local', 'share', 'sovra-colab-qwen4', suffix);
}

export function resolveCachedHereticLora(
  env: Record<string, string | undefined> = process.env
): string {
  const home = env.HOME || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'Qwen4-35B-A3B-Uncensored-Heretic-v2-LoRA.gguf');
}

export function resolveCachedChatTemplate(
  env: Record<string, string | undefined> = process.env
): string {
  const home = env.HOME || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'qwen4-chat-template.jinja');
}

export function patchQwen4ChatTemplate(template: string): string {
  if (!template.includes(QWEN4_UNEXPECTED_PART_RAISE)) {
    return template;
  }
  return template.replace(QWEN4_UNEXPECTED_PART_RAISE, QWEN4_SAFE_PART_FALLBACK);
}

export function parseColabUsage(output: string): {
  balanceUnits: number | null;
  usageRatePerHour: number | null;
  activeAssignments: number | null;
} {
  const balanceMatch = /Current balance:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(output);
  const rateMatch = /Usage rate:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(output);
  const activeMatch = /Active assignments:\s*([0-9]+)/i.exec(output);
  return {
    balanceUnits: balanceMatch ? Number(balanceMatch[1]) : null,
    usageRatePerHour: rateMatch ? Number(rateMatch[1]) : null,
    activeAssignments: activeMatch ? Number(activeMatch[1]) : null,
  };
}

const STOP_INTENT_RE =
  /^\s*(?:\/colab[-_\s]?kapat|\/stop[-_\s]?colab|(?:colab(?:'?[ıiuü]|ı|i)?\s+)?(?:g4\s+|gpu\s+|qwen\s+)?(?:makine(?:yi|sini)?|sunucu(?:yu|sunu)?|colab(?:'?[ıiuü]|ı|i)?|gpu(?:'?yu)?)\s+(?:kapat|durdur|sonlandır|kapa)(?:\s+(?:lütfen|artık|kanka|şimdi|hadi))?[.!?]*)\s*$/i;

export function isStopMachineIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 90) return false;
  return STOP_INTENT_RE.test(trimmed);
}

function execFileAsync(
  file: string,
  args: string[],
  options: { timeoutMs?: number; input?: string } = {}
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `${join(homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`,
        },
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

function streamLocalFileOverSsh(
  colabBin: string,
  localFilePath: string,
  remoteCommand: string,
  timeoutMs = 180_000
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawn(
      'ssh',
      [
        '-o',
        `ProxyCommand=${colabBin} ssh --proxy-mode --force -s ${COLAB_QWEN_SESSION}`,
        '-o',
        'StrictHostKeyChecking=no',
        '-o',
        'UserKnownHostsFile=/dev/null',
        '-o',
        'ServerAliveInterval=30',
        'root@colab',
        remoteCommand,
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: `${join(homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`,
        },
      }
    );

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Süreç kapanmış olabilir.
      }
      resolve({ stdout, stderr: `${stderr}\nSSH dosya aktarımı zaman aşımına uğradı.`, code: 1 });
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
      resolve({ stdout, stderr, code: code ?? 1 });
    });

    const stream = createReadStream(localFilePath);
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

export async function checkLocalQwenServerHealth(timeoutMs = 2000): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${COLAB_QWEN_BASE_URL}/health`, {
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const text = await res.text();
    return text.includes('ok');
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface LiveColabSlotUsage {
  contextUsed: number;
  contextSize: number;
  isProcessing: boolean;
}

export function parseLiveColabSlotUsage(slots: unknown): LiveColabSlotUsage | null {
  if (!Array.isArray(slots) || slots.length === 0) return null;
  type RawSlot = {
    n_ctx?: number;
    is_processing?: boolean;
    n_prompt_tokens?: number;
    n_prompt_tokens_cache?: number;
    next_token?: Array<{ n_decoded?: number }>;
  };
  const typed = slots as RawSlot[];
  const slot = typed.find((s) => s && s.is_processing) ?? typed[0];
  const contextSize = typeof slot?.n_ctx === 'number' && slot.n_ctx > 0 ? Math.round(slot.n_ctx) : 0;
  if (contextSize <= 0) return null;

  const promptTokens = Math.max(
    typeof slot?.n_prompt_tokens === 'number' && slot.n_prompt_tokens > 0 ? slot.n_prompt_tokens : 0,
    typeof slot?.n_prompt_tokens_cache === 'number' && slot.n_prompt_tokens_cache > 0
      ? slot.n_prompt_tokens_cache
      : 0
  );
  const decodedTokens =
    Array.isArray(slot?.next_token) &&
    typeof slot.next_token[0]?.n_decoded === 'number' &&
    slot.next_token[0].n_decoded > 0
      ? slot.next_token[0].n_decoded
      : 0;

  return {
    contextUsed: Math.min(contextSize, Math.max(0, Math.round(promptTokens + decodedTokens))),
    contextSize,
    isProcessing: Boolean(slot?.is_processing),
  };
}

export async function fetchLiveColabSlotUsage(timeoutMs = 1800): Promise<LiveColabSlotUsage | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${COLAB_QWEN_BASE_URL}/slots`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const raw: unknown = await res.json();
    return parseLiveColabSlotUsage(raw);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function stopLocalTunnel(): void {
  if (!tunnelProcess) return;
  const proc = tunnelProcess;
  tunnelProcess = null;
  try {
    proc.kill('SIGTERM');
  } catch {
    // Süreç zaten kapanmış olabilir.
  }
}

async function openLocalTunnel(colabBin: string): Promise<void> {
  if (await checkLocalQwenServerHealth(1500)) return;
  stopLocalTunnel();

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const proc = spawn(
      'ssh',
      [
        '-o',
        `ProxyCommand=${colabBin} ssh --proxy-mode --force -s ${COLAB_QWEN_SESSION}`,
        '-o',
        'StrictHostKeyChecking=no',
        '-o',
        'UserKnownHostsFile=/dev/null',
        '-o',
        'ServerAliveInterval=30',
        '-o',
        'ExitOnForwardFailure=yes',
        '-N',
        '-L',
        `127.0.0.1:${COLAB_QWEN_PORT}:127.0.0.1:${COLAB_QWEN_PORT}`,
        'root@colab',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: `${join(homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`,
        },
      }
    );
    tunnelProcess = proc;

    let stderrBuf = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString();
    });

    proc.on('exit', (code) => {
      if (tunnelProcess === proc) {
        tunnelProcess = null;
      }
      if (!settled) {
        settled = true;
        reject(new Error(`Colab SSH tüneli kapandı (kod ${code ?? 'null'}): ${stderrBuf.trim()}`));
      } else if (currentStatus.phase === 'running') {
        emitStatus({
          phase: 'stopped',
          stageLabel: 'Colab bağlantısı kesildi',
          tunnelOpen: false,
          serverHealthy: false,
        });
      }
    });

    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    const deadline = Date.now() + 30_000;
    const poll = async () => {
      while (!settled && Date.now() < deadline) {
        if (await checkLocalQwenServerHealth(1500)) {
          settled = true;
          resolve();
          return;
        }
        await new Promise((r) => setTimeout(r, 800));
      }
      if (!settled) {
        settled = true;
        stopLocalTunnel();
        reject(new Error(`Colab tüneli üzerinden sunucuya ulaşılamadı: ${stderrBuf.trim()}`));
      }
    };
    void poll();
  });
}

export async function refreshColabQwenStatus(): Promise<ColabQwenStatus> {
  getColabQwenStatus();
  const colabBin = resolveColabBinary();
  const [healthy, usageRes] = await Promise.all([
    checkLocalQwenServerHealth(1500),
    execFileAsync(colabBin, ['usage'], { timeoutMs: 12_000 }).catch(() => ({
      stdout: '',
      stderr: '',
      code: 1,
    })),
  ]);

  const parsed = usageRes.code === 0 ? parseColabUsage(usageRes.stdout) : null;
  const activeSession =
    healthy || (parsed?.activeAssignments !== null && (parsed?.activeAssignments ?? 0) > 0);
  const inProgress = isBusyPhase(currentStatus.phase);

  return emitStatus({
    balanceUnits: parsed?.balanceUnits ?? currentStatus.balanceUnits,
    usageRatePerHour: parsed?.usageRatePerHour ?? currentStatus.usageRatePerHour,
    activeSession,
    tunnelOpen: Boolean(tunnelProcess) || healthy,
    serverHealthy: healthy,
    ...(inProgress
      ? {}
      : healthy
        ? {
            phase: 'running',
            stageLabel:
              currentStatus.stageLabel && currentStatus.phase === 'running'
                ? currentStatus.stageLabel
                : `Colab Aktif · ${variantDisplayLabel(currentStatus.variant)}`,
            error: null,
          }
        : activeSession
          ? {
              phase: 'stopped',
              stageLabel: 'Colab makinesi açık, bağlantı kapalı',
              error: null,
            }
          : {
              phase: 'stopped',
              stageLabel: 'Colab makinesi kapalı',
              error: null,
            }),
  });
}

async function runProvisionSequence(
  variant: ColabQwenVariant,
  onProgress?: StatusListener
): Promise<ColabQwenStatus> {
  cancelRequested = false;
  const variantLabel = variantDisplayLabel(variant);
  const notify = (patch: Partial<ColabQwenStatus>) => {
    const next = emitStatus({ variant, ...patch });
    onProgress?.(next);
    return next;
  };
  const checkCancelled = () => {
    if (cancelRequested) {
      throw new Error('Colab kurulumu kullanıcı tarafından iptal edildi.');
    }
  };

  getColabQwenStatus();
  const healthyAlready = await checkLocalQwenServerHealth(1500);
  if (healthyAlready && currentStatus.variant === variant && currentStatus.phase === 'running') {
    return await refreshColabQwenStatus();
  }

  const colabBin = resolveColabBinary();
  if (colabBin === 'colab') {
    const check = await execFileAsync('which', ['colab'], { timeoutMs: 5000 });
    if (check.code !== 0) {
      throw new Error(
        'Google Colab CLI kurulu değil. Önce terminalde "uv tool install google-colab-cli" çalıştırın.'
      );
    }
  }

  // Mevcut qwen4 oturumu açık mı kontrol et; değilse G4 → H100 → A100 sırasıyla dene.
  const sessionsRes = await execFileAsync(colabBin, ['sessions'], { timeoutMs: 25_000 });
  const hasSession =
    sessionsRes.code === 0 && new RegExp(`\\b${COLAB_QWEN_SESSION}\\b`).test(sessionsRes.stdout);

  if (!hasSession) {
    let opened = false;
    let lastErr = '';
    for (const gpu of ['G4', 'H100', 'A100'] as const) {
      checkCancelled();
      notify({
        phase: 'starting_vm',
        stageLabel:
          gpu === 'G4'
            ? `G4 ekran kartı açılıyor (${variantLabel})...`
            : gpu === 'H100'
              ? `G4 yoğun, 80 GB H100 deneniyor (${variantLabel})...`
              : `G4 ve H100 yoğun, A100 deneniyor (${variantLabel})...`,
        error: null,
      });
      const newRes = await execFileAsync(colabBin, ['new', '-s', COLAB_QWEN_SESSION, '--gpu', gpu], {
        timeoutMs: 85_000,
      });
      if (newRes.code === 0) {
        opened = true;
        break;
      }
      lastErr = (newRes.stderr || newRes.stdout).trim();
    }
    if (!opened) {
      throw new Error(
        /503|Service Unavailable|timed out|SIGTERM/i.test(lastErr) || !lastErr
          ? 'Google Colab sunucularında anlık yoğunluk (503) var; birkaç dakika sonra Tekrar Dene ile yeniden başlatabilirsiniz.'
          : `Colab ekran kartı açılamadı: ${lastErr}`
      );
    }
  }
  checkCancelled();

  // Sürüm geçişinde eski yerel SSH tüneli varsa bırak.
  stopLocalTunnel();
  await execFileAsync('pkill', ['-f', `127.0.0.1:${COLAB_QWEN_PORT}:127.0.0.1:${COLAB_QWEN_PORT}`], {
    timeoutMs: 4_000,
  }).catch(() => undefined);

  notify({
    phase: 'uploading_engine',
    stageLabel: 'Hazır derlenmiş hız motoru kontrol ediliyor...',
    activeSession: true,
  });

  const checkBin = await execFileAsync(
    colabBin,
    [
      'ssh',
      '--force',
      '-s',
      COLAB_QWEN_SESSION,
      '--',
      'CAP=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | head -n1 | tr -d " ."); VRAM=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -n1 | tr -d " "); GPU=$(nvidia-smi --query-gpu=name --format=csv,noheader | head -n1); echo "CAP:$CAP VRAM:$VRAM GPU:$GPU"; test -x /content/llama.cpp/build/bin/llama-server && echo OK',
    ],
    { timeoutMs: 30_000 }
  );
  const capMatch = /CAP:(\d+)/.exec(checkBin.stdout);
  const vramMatch = /VRAM:(\d+)/.exec(checkBin.stdout);
  const gpuName = (/GPU:([^\n]+)/.exec(checkBin.stdout)?.[1] ?? '').trim();
  const cudaArch = capMatch ? capMatch[1] : '120';
  const vramMb = vramMatch ? Number(vramMatch[1]) : 96_000;
  const useCompactQuant = vramMb < 55_000;
  const modelFiles = useCompactQuant ? COLAB_QWEN_MODEL_FILES_Q5 : COLAB_QWEN_MODEL_FILES_Q8;
  const gpuShort = /6000|Blackwell/i.test(gpuName)
    ? 'G4'
    : /H100/i.test(gpuName)
      ? 'H100'
      : /A100/i.test(gpuName)
        ? 'A100'
        : 'GPU';

  if (!checkBin.stdout.includes('OK')) {
    const cachedArchive = resolveCachedEngineArchive(cudaArch);
    if ((cudaArch === '120' || cudaArch === '80') && existsSync(cachedArchive)) {
      const upRes = await streamLocalFileOverSsh(
        colabBin,
        cachedArchive,
        'mkdir -p /content/llama.cpp/build && tar -xzf - -C /content/llama.cpp/build',
        180_000
      );
      if (upRes.code !== 0) {
        throw new Error(`Hazır motor yüklenemedi: ${(upRes.stderr || upRes.stdout).trim()}`);
      }
    } else {
      notify({
        phase: 'uploading_engine',
        stageLabel: 'Motor bu ekran kartına özel derleniyor (~2 dk)...',
      });
      const buildScript = `
set -e
cd /content
if [ ! -d llama.cpp ]; then git clone --depth 1 https://github.com/ggml-org/llama.cpp.git; fi
cd llama.cpp
cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=${cudaArch} -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF
cmake --build build --config Release --target llama-server -j $(nproc)
`;
      const buildRes = await execFileAsync(
        colabBin,
        ['ssh', '--force', '-s', COLAB_QWEN_SESSION, '--', 'bash'],
        { timeoutMs: 900_000, input: buildScript }
      );
      if (buildRes.code !== 0) {
        throw new Error(`Motor derlenemedi: ${(buildRes.stderr || buildRes.stdout).slice(-500)}`);
      }
    }
  }
  checkCancelled();

  notify({
    phase: 'downloading_model',
    stageLabel:
      variant === 'uncensored'
        ? 'Orijinal Qwen 4 + Heretic v2 zekâ korumalı yama hazırlanıyor...'
        : 'Orijinal tam güç Qwen 4 35B modeli hazırlanıyor...',
  });

  const baseDir = '/content/models/qwen4-base';
  const loraDir = '/content/models/qwen4-heretic-v2';
  const remoteLoraPath = `${loraDir}/${COLAB_QWEN_LORA_FILE}`;
  const downloadScript = `
set -e
mkdir -p ${baseDir} ${loraDir}/lora
export HF_XET_HIGH_PERFORMANCE=1
NEED_BASE=0
for f in "${modelFiles[0]}" "${modelFiles[1]}" "${modelFiles[2]}"; do
  if [ ! -f "${baseDir}/$f" ]; then NEED_BASE=1; fi
done
if [ "$NEED_BASE" = "1" ]; then
  pip install -q -U huggingface_hub 2>/dev/null || true
  python3 - << 'PY'
from huggingface_hub import hf_hub_download
for f in ${JSON.stringify(modelFiles)}:
    hf_hub_download(repo_id="${COLAB_QWEN_BASE_REPO}", filename=f, local_dir="${baseDir}")
PY
fi
if [ "${variant}" = "uncensored" ] && [ ! -f "${remoteLoraPath}" ]; then
  pip install -q -U huggingface_hub 2>/dev/null || true
  python3 - << 'PY' || echo "LORA_HF_FAILED"
from huggingface_hub import hf_hub_download
hf_hub_download(repo_id="${COLAB_QWEN_LORA_REPO}", filename="${COLAB_QWEN_LORA_FILE}", local_dir="${loraDir}")
PY
fi
if [ "${variant}" = "uncensored" ] && [ -f "${remoteLoraPath}" ]; then
  echo "LORA_PRESENT"
fi
`;

  const dlRes = await execFileAsync(
    colabBin,
    ['ssh', '--force', '-s', COLAB_QWEN_SESSION, '--', 'bash'],
    { timeoutMs: 600_000, input: downloadScript }
  );
  if (dlRes.code !== 0) {
    throw new Error(`Model indirilemedi: ${(dlRes.stderr || dlRes.stdout).slice(-500)}`);
  }

  // Sansürsüz yama Hugging Face'ten inemediyse Mac'teki yerel yedekten otomatik yükle.
  if (variant === 'uncensored' && !dlRes.stdout.includes('LORA_PRESENT')) {
    const localLora = resolveCachedHereticLora();
    if (!existsSync(localLora)) {
      throw new Error(
        'Sansürsüz Heretic v2 yaması ne Hugging Face üzerinden ne de yerel yedekten bulunamadı.'
      );
    }
    notify({
      phase: 'downloading_model',
      stageLabel: 'Sansürsüz Heretic v2 yaması Mac yedeğinden yükleniyor...',
    });
    const upLora = await streamLocalFileOverSsh(
      colabBin,
      localLora,
      `mkdir -p ${loraDir}/lora && cat > ${remoteLoraPath}`,
      240_000
    );
    if (upLora.code !== 0) {
      throw new Error(`Yerel Heretic v2 yaması yüklenemedi: ${(upLora.stderr || upLora.stdout).trim()}`);
    }
  }
  checkCancelled();

  // Claude Code tool_reference bloklarında 500 hatasını önleyen uyumlu Qwen 4 sohbet şablonunu yükle.
  const localTemplate = resolveCachedChatTemplate();
  if (existsSync(localTemplate)) {
    const tplRes = await streamLocalFileOverSsh(
      colabBin,
      localTemplate,
      `mkdir -p /content/models && cat > ${COLAB_QWEN_REMOTE_TEMPLATE_PATH}`,
      45_000
    );
    if (tplRes.code !== 0) {
      // Şablon yüklenemezse uzak sunucu başlangıçta kendini otomatik yamayacak.
    }
  }
  checkCancelled();

  notify({
    phase: 'starting_server',
    stageLabel: `Qwen 4 (${variantLabel}) ekran kartına yükleniyor (~10 sn)...`,
  });

  const loraFlag = variant === 'uncensored' ? `--lora ${loraDir}/${COLAB_QWEN_LORA_FILE}` : '';
  const aliasId =
    variant === 'uncensored' ? COLAB_QWEN_UNCENSORED_MODEL_ID : COLAB_QWEN_ORIGINAL_MODEL_ID;
  const launchScript = `
set -e
start_llama_server() {
  local tpl_flag=""
  if [ -s "${COLAB_QWEN_REMOTE_TEMPLATE_PATH}" ]; then
    tpl_flag="--chat-template-file ${COLAB_QWEN_REMOTE_TEMPLATE_PATH}"
  fi
  pkill -x llama-server || true
  sleep 1
  nohup /content/llama.cpp/build/bin/llama-server \
    -m ${baseDir}/${modelFiles[0]} \
    --mmproj ${baseDir}/${modelFiles[2]} \
    ${loraFlag} \
    $tpl_flag \
    -ngl 999 \
    -fa on \
    -ctk q8_0 -ctv q8_0 \
    -c ${useCompactQuant ? 131072 : 262144} \
    -np 1 \
    --host 127.0.0.1 --port ${COLAB_QWEN_PORT} \
    --alias ${aliasId} \
    --jinja \
    > /content/llama-server.log 2>&1 < /dev/null &

  for i in $(seq 1 60); do
    if curl -sf http://127.0.0.1:${COLAB_QWEN_PORT}/health | grep -q ok; then
      return 0
    fi
    if ! pgrep -x llama-server >/dev/null; then
      tail -n 30 /content/llama-server.log
      return 1
    fi
    sleep 2
  done
  echo "SERVER_START_TIMEOUT"
  return 1
}

start_llama_server

# Yerel şablon yedeği yoksa sunucunun kendi GGUF şablonunu tool_reference uyumlu yamala ve yenile.
if [ ! -s "${COLAB_QWEN_REMOTE_TEMPLATE_PATH}" ]; then
  python3 - << 'PYPATCH'
import json, urllib.request
data = json.loads(urllib.request.urlopen("http://127.0.0.1:${COLAB_QWEN_PORT}/props", timeout=10).read().decode("utf-8"))
tpl = data.get("chat_template", "")
old = ${JSON.stringify(QWEN4_UNEXPECTED_PART_RAISE)}
new = ${JSON.stringify(QWEN4_SAFE_PART_FALLBACK)}
if old in tpl:
    open("${COLAB_QWEN_REMOTE_TEMPLATE_PATH}", "w").write(tpl.replace(old, new, 1))
PYPATCH
  if [ -s "${COLAB_QWEN_REMOTE_TEMPLATE_PATH}" ]; then
    start_llama_server
  fi
fi

echo "READY"
`;

  const launchRes = await execFileAsync(
    colabBin,
    ['ssh', '--force', '-s', COLAB_QWEN_SESSION, '--', 'bash'],
    { timeoutMs: 180_000, input: launchScript }
  );
  if (launchRes.code !== 0) {
    throw new Error(
      `Qwen 4 sunucusu başlatılamadı: ${(launchRes.stderr || launchRes.stdout).slice(-500)}`
    );
  }
  checkCancelled();

  notify({
    phase: 'opening_tunnel',
    stageLabel: 'Güvenli tünel bilgisayarına bağlanıyor...',
  });

  await openLocalTunnel(colabBin);
  checkCancelled();

  const usageRes = await execFileAsync(colabBin, ['usage'], { timeoutMs: 15_000 }).catch(() => ({
    stdout: '',
    stderr: '',
    code: 1,
  }));
  const parsed = usageRes.code === 0 ? parseColabUsage(usageRes.stdout) : null;

  return notify({
    phase: 'running',
    variant,
    stageLabel: `Colab ${gpuShort} · ${variantLabel}`,
    balanceUnits: parsed?.balanceUnits ?? currentStatus.balanceUnits,
    usageRatePerHour: parsed?.usageRatePerHour ?? 12.35,
    activeSession: true,
    tunnelOpen: true,
    serverHealthy: true,
    error: null,
  });
}

export function ensureColabQwenReady(
  optionsOrProgress?:
    | StatusListener
    | { variant?: ColabQwenVariant; onProgress?: StatusListener }
): Promise<ColabQwenStatus> {
  const onProgress =
    typeof optionsOrProgress === 'function' ? optionsOrProgress : optionsOrProgress?.onProgress;
  const variant: ColabQwenVariant =
    typeof optionsOrProgress === 'function'
      ? getColabQwenStatus().variant
      : (optionsOrProgress?.variant ?? getColabQwenStatus().variant);

  if (inFlightEnsure) {
    if (!onProgress) return inFlightEnsure;
    const unsubscribe = subscribeColabQwenStatus(onProgress);
    return inFlightEnsure.finally(unsubscribe);
  }

  // Başka bir Sovra süreci (ör. main vs worker) zaten kurulum yürütüyorsa çift istek atma, bekle.
  const shared = readSharedState();
  if (
    shared &&
    shared.ownerPid !== process.pid &&
    isBusyPhase(shared.status.phase) &&
    isPidAlive(shared.ownerPid) &&
    Date.now() - shared.status.updatedAt < 10 * 60_000
  ) {
    const waiter = (async (): Promise<ColabQwenStatus> => {
      let lastTs = 0;
      const deadline = Date.now() + 10 * 60_000;
      while (Date.now() < deadline) {
        const latest = readSharedState();
        if (!latest || !isPidAlive(latest.ownerPid)) break;
        if (latest.status.updatedAt !== lastTs) {
          lastTs = latest.status.updatedAt;
          currentStatus = latest.status;
          onProgress?.(latest.status);
        }
        if (latest.status.phase === 'running' && (await checkLocalQwenServerHealth(1500))) {
          return latest.status;
        }
        if (latest.status.phase === 'error') {
          throw new Error(latest.status.error || latest.status.stageLabel);
        }
        if (latest.status.phase === 'stopped') {
          break;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      if ((await checkLocalQwenServerHealth(1500)) && currentStatus.variant === variant) {
        return await refreshColabQwenStatus();
      }
      return await runProvisionSequence(variant, onProgress);
    })().finally(() => {
      inFlightEnsure = null;
    });
    inFlightEnsure = waiter;
    return waiter;
  }

  const run = runProvisionSequence(variant, onProgress)
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      emitStatus({
        phase: cancelRequested ? 'stopped' : 'error',
        stageLabel: cancelRequested ? 'Colab makinesi kapalı' : 'Colab kurulumu başarısız',
        error: cancelRequested ? null : message,
        serverHealthy: false,
      });
      throw err;
    })
    .finally(() => {
      inFlightEnsure = null;
    });

  inFlightEnsure = run;
  return run;
}

export async function stopColabQwenRuntime(): Promise<ColabQwenStatus> {
  cancelRequested = true;
  emitStatus({
    phase: 'stopping',
    stageLabel: 'Colab makinesi kapatılıyor...',
    error: null,
  });

  stopLocalTunnel();
  await execFileAsync('pkill', ['-f', `127.0.0.1:${COLAB_QWEN_PORT}:127.0.0.1:${COLAB_QWEN_PORT}`], {
    timeoutMs: 5_000,
  }).catch(() => undefined);
  const colabBin = resolveColabBinary();
  await execFileAsync(colabBin, ['stop', '--all'], { timeoutMs: 45_000 }).catch(() => undefined);

  const usageRes = await execFileAsync(colabBin, ['usage'], { timeoutMs: 15_000 }).catch(() => ({
    stdout: '',
    stderr: '',
    code: 1,
  }));
  const parsed = usageRes.code === 0 ? parseColabUsage(usageRes.stdout) : null;

  return emitStatus({
    phase: 'stopped',
    stageLabel: 'Colab makinesi kapalı',
    balanceUnits: parsed?.balanceUnits ?? currentStatus.balanceUnits,
    usageRatePerHour: parsed?.usageRatePerHour ?? 0,
    activeSession: (parsed?.activeAssignments ?? 0) > 0,
    tunnelOpen: false,
    serverHealthy: false,
    error: null,
  });
}
