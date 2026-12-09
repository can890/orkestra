import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const COLAB_QWEN_SESSION = 'qwen4';
export const COLAB_QWEN_PORT = 8099;
export const COLAB_QWEN_BASE_URL = `http://127.0.0.1:${COLAB_QWEN_PORT}`;
export const COLAB_QWEN_MODEL_ID = 'qwen4-uncensored';
export const COLAB_QWEN_MODEL_REPO = 'AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF';
export const COLAB_QWEN_MODEL_FILES = [
  'Qwen4-35B-A3B-Uncensored-Q8_0-00001-of-00002.gguf',
  'Qwen4-35B-A3B-Uncensored-Q8_0-00002-of-00002.gguf',
  'mmproj-Qwen4-35B-A3B-BF16.gguf',
] as const;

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

let currentStatus: ColabQwenStatus = {
  phase: 'stopped',
  stageLabel: 'Colab G4 makinesi kapalı',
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

interface PersistedStateFile {
  ownerPid: number;
  status: ColabQwenStatus;
}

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
      currentStatus = shared.status;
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
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? error.message), code: exitCode });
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
        `ProxyCommand=${colabBin} ssh --proxy-mode -s ${COLAB_QWEN_SESSION}`,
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
  const inProgress =
    currentStatus.phase === 'starting_vm' ||
    currentStatus.phase === 'uploading_engine' ||
    currentStatus.phase === 'downloading_model' ||
    currentStatus.phase === 'starting_server' ||
    currentStatus.phase === 'opening_tunnel' ||
    currentStatus.phase === 'stopping';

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
            stageLabel: 'Colab G4 hazır (96 GB)',
            error: null,
          }
        : activeSession
          ? {
              phase: 'stopped',
              stageLabel: 'Colab makinesi açık, tünel kapalı',
              error: null,
            }
          : {
              phase: 'stopped',
              stageLabel: 'Colab G4 makinesi kapalı',
              error: null,
            }),
  });
}

async function runProvisionSequence(onProgress?: StatusListener): Promise<ColabQwenStatus> {
  cancelRequested = false;
  const notify = (patch: Partial<ColabQwenStatus>) => {
    const next = emitStatus(patch);
    onProgress?.(next);
    return next;
  };
  const checkCancelled = () => {
    if (cancelRequested) {
      throw new Error('Colab G4 kurulumu kullanıcı tarafından iptal edildi.');
    }
  };

  if (await checkLocalQwenServerHealth(1500)) {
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

  notify({
    phase: 'starting_vm',
    stageLabel: 'G4 ekran kartlı Colab makinesi açılıyor (~45 sn)...',
    error: null,
  });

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
            ? 'G4 ekran kartlı Colab makinesi açılıyor (~45 sn)...'
            : gpu === 'H100'
              ? 'Colab G4 şu an yoğun, 80 GB H100 ekran kartı deneniyor...'
              : 'G4 ve H100 yoğun, A100 ekran kartı deneniyor...',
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

  notify({
    phase: 'uploading_engine',
    stageLabel: 'Hazır derlenmiş hız motoru makineye yükleniyor...',
    activeSession: true,
  });

  // Motor VM içinde zaten kurulu mu kontrol et; Blackwell (120) veya A100 (80) için hazır yedeği yükle.
  const checkBin = await execFileAsync(
    colabBin,
    [
      'ssh',
      '--force',
      '-s',
      COLAB_QWEN_SESSION,
      '--',
      'CAP=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | head -n1 | tr -d " ."); VRAM=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -n1 | tr -d " "); echo "CAP:$CAP VRAM:$VRAM"; test -x /content/llama.cpp/build/bin/llama-server && echo OK',
    ],
    { timeoutMs: 30_000 }
  );
  const capMatch = /CAP:(\d+)/.exec(checkBin.stdout);
  const vramMatch = /VRAM:(\d+)/.exec(checkBin.stdout);
  const cudaArch = capMatch ? capMatch[1] : '120';
  const vramMb = vramMatch ? Number(vramMatch[1]) : 96_000;
  const useCompactQuant = vramMb < 55_000;
  const modelFiles = useCompactQuant
    ? ([
        'Qwen4-35B-A3B-Uncensored-AD-Q5_K_M-00001-of-00002.gguf',
        'Qwen4-35B-A3B-Uncensored-AD-Q5_K_M-00002-of-00002.gguf',
        'mmproj-Qwen4-35B-A3B-BF16.gguf',
      ] as const)
    : COLAB_QWEN_MODEL_FILES;

  if (!checkBin.stdout.includes('OK')) {
    const cachedArchive = resolveCachedEngineArchive(cudaArch);
    if ((cudaArch === '120' || cudaArch === '80') && existsSync(cachedArchive)) {
      const upRes = await execFileAsync(
        colabBin,
        ['upload', '-s', COLAB_QWEN_SESSION, cachedArchive, '/tmp/llama-engine.tar.gz'],
        { timeoutMs: 180_000 }
      );
      if (upRes.code !== 0) {
        throw new Error(`Hazır motor yüklenemedi: ${(upRes.stderr || upRes.stdout).trim()}`);
      }
      const extractRes = await execFileAsync(
        colabBin,
        [
          'ssh',
          '--force',
          '-s',
          COLAB_QWEN_SESSION,
          '--',
          'mkdir -p /content/llama.cpp/build && tar -xzf /tmp/llama-engine.tar.gz -C /content/llama.cpp/build && rm -f /tmp/llama-engine.tar.gz',
        ],
        { timeoutMs: 60_000 }
      );
      if (extractRes.code !== 0) {
        throw new Error(`Motor arşivi açılamadı: ${(extractRes.stderr || extractRes.stdout).trim()}`);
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
    stageLabel: 'Sansürsüz Qwen 4 35B modeli indiriliyor (~2 dk)...',
  });

  const downloadScript = `
set -e
mkdir -p /content/models/qwen4-uncensored
if [ -f /content/models/qwen4-uncensored/${modelFiles[0]} ] && [ -f /content/models/qwen4-uncensored/${modelFiles[1]} ] && [ -f /content/models/qwen4-uncensored/${modelFiles[2]} ]; then
  echo "MODEL_ALREADY_PRESENT"
  exit 0
fi
export HF_XET_HIGH_PERFORMANCE=1
pip install -q -U huggingface_hub 2>/dev/null || true
python3 - << 'PY'
from huggingface_hub import hf_hub_download
repo = "${COLAB_QWEN_MODEL_REPO}"
files = ${JSON.stringify(modelFiles)}
for f in files:
    hf_hub_download(repo_id=repo, filename=f, local_dir="/content/models/qwen4-uncensored")
PY
`;

  const dlRes = await execFileAsync(
    colabBin,
    ['ssh', '--force', '-s', COLAB_QWEN_SESSION, '--', 'bash'],
    { timeoutMs: 600_000, input: downloadScript }
  );
  if (dlRes.code !== 0) {
    throw new Error(`Model indirilemedi: ${(dlRes.stderr || dlRes.stdout).slice(-500)}`);
  }
  checkCancelled();

  notify({
    phase: 'starting_server',
    stageLabel: 'Sansürsüz Qwen 4 ekran kartına yükleniyor (~10 sn)...',
  });

  const launchScript = `
set -e
if curl -sf http://127.0.0.1:${COLAB_QWEN_PORT}/health | grep -q ok; then
  echo "ALREADY_RUNNING"
  exit 0
fi
pkill -x llama-server || true
sleep 1
nohup /content/llama.cpp/build/bin/llama-server \
  -m /content/models/qwen4-uncensored/${modelFiles[0]} \
  --mmproj /content/models/qwen4-uncensored/${modelFiles[2]} \
  -ngl 999 \
  -fa on \
  -ctk q8_0 -ctv q8_0 \
  -c 131072 \
  -np ${useCompactQuant ? 2 : 4} \
  --host 127.0.0.1 --port ${COLAB_QWEN_PORT} \
  --alias ${COLAB_QWEN_MODEL_ID} \
  --jinja \
  > /content/llama-server.log 2>&1 < /dev/null &

for i in $(seq 1 60); do
  if curl -sf http://127.0.0.1:${COLAB_QWEN_PORT}/health | grep -q ok; then
    echo "READY"
    exit 0
  fi
  if ! pgrep -x llama-server >/dev/null; then
    tail -n 30 /content/llama-server.log
    exit 1
  fi
  sleep 2
done
echo "SERVER_START_TIMEOUT"
exit 1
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
    stageLabel: 'Colab G4 hazır (96 GB)',
    balanceUnits: parsed?.balanceUnits ?? currentStatus.balanceUnits,
    usageRatePerHour: parsed?.usageRatePerHour ?? 12.35,
    activeSession: true,
    tunnelOpen: true,
    serverHealthy: true,
    error: null,
  });
}

export function ensureColabQwenReady(onProgress?: StatusListener): Promise<ColabQwenStatus> {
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
      if (await checkLocalQwenServerHealth(1500)) {
        return await refreshColabQwenStatus();
      }
      return await runProvisionSequence(onProgress);
    })().finally(() => {
      inFlightEnsure = null;
    });
    inFlightEnsure = waiter;
    return waiter;
  }

  const run = runProvisionSequence(onProgress)
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      emitStatus({
        phase: cancelRequested ? 'stopped' : 'error',
        stageLabel: cancelRequested ? 'Colab G4 makinesi kapalı' : 'Colab kurulumu başarısız',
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
    stageLabel: 'Colab G4 makinesi kapatılıyor...',
    error: null,
  });

  stopLocalTunnel();
  // Başka bir süreçten açılmış yerel 8099 SSH tüneli varsa onu da temizle.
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
    stageLabel: 'Colab G4 makinesi kapalı',
    balanceUnits: parsed?.balanceUnits ?? currentStatus.balanceUnits,
    usageRatePerHour: parsed?.usageRatePerHour ?? 0,
    activeSession: (parsed?.activeAssignments ?? 0) > 0,
    tunnelOpen: false,
    serverHealthy: false,
    error: null,
  });
}
