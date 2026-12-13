import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, dirname, posix } from 'node:path';
import {
  beginColabComputeJob,
  COLAB_QWEN_SESSION,
  getMainColabSession,
  endColabComputeJob,
  getColabQwenStatus,
  noteRemoteBackgroundJobStarted,
  recordColabComputeActivity,
  setRemoteBackgroundJobCount,
} from './runtime';
import {
  assertValidColabSessionName,
  buildColabProcessEnv,
  buildVmGuardianScript,
  COLAB_COMPUTE_DIR,
  COLAB_COMPUTE_JOBS_DIR,
  execFileAsync,
  inspectColabHardwareViaSsh,
  inspectRemoteComputeActivityViaSsh,
  parseColabHardwareOutput,
  parseRemoteComputeActivityOutput,
  resolveColabSshTransport,
  runColabSshCommand,
  shellQuote,
  streamLocalFileOverSsh,
  type ColabHardwareInfo,
  type RemoteComputeActivity,
} from './ssh';
import { findColabJobRecord, recordColabJob } from './job-registry';
import {
  recordColabSessionBackgroundActivity,
  recordColabJobCount,
  resolveAutoScaledColabTarget,
  trackColabSessionOpEnd,
  trackColabSessionOpStart,
} from './autoscaler';
import { COLAB_TOOLBOX_ENV_FILE } from './toolbox';
import { resolveColabComputeTarget } from './work-slot';
import { readColabWorkSlots } from './work-slot-state';

/** Araç kutusunun kurduğu dillerin ve Android araçlarının yollarını komuta tanıtır. */
const TOOLBOX_ENV_SOURCE = `[ -f ${COLAB_TOOLBOX_ENV_FILE} ] && . ${COLAB_TOOLBOX_ENV_FILE}`;

export {
  assertValidColabSessionName,
  buildVmGuardianScript,
  inspectRemoteComputeActivityViaSsh,
  parseColabHardwareOutput,
  parseRemoteComputeActivityOutput,
  type RemoteComputeActivity,
};

export interface ColabExecOptions {
  command?: string;
  python?: string;
  script?: string;
  mode?: 'shell' | 'bash' | 'python';
  cwd?: string;
  env?: Record<string, string>;
  timeoutSec?: number;
  session?: string;
}

export interface ColabExecResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  session: string;
}

export interface ColabJobStartOptions {
  command?: string;
  python?: string;
  script?: string;
  mode?: 'shell' | 'bash' | 'python';
  cwd?: string;
  env?: Record<string, string>;
  name?: string;
  label?: string;
  jobId?: string;
  session?: string;
  /** İş colab_project_run ile başladıysa yerel proje klasörü (başka alana taşımak için). */
  localDir?: string;
}

export interface ColabJobInfo {
  jobId: string;
  name: string;
  pid: number | null;
  status: 'running' | 'completed' | 'failed';
  startedAt: number;
  cwd: string;
  logPath: string;
  session: string;
}

export interface ColabJobDetail {
  jobId: string;
  name: string;
  status: 'running' | 'completed' | 'failed';
  pid: number | null;
  exitCode: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  cwd: string | null;
  logPath: string;
  logTail?: string;
}

export interface ColabJobStatusResult {
  job: ColabJobDetail | null;
  jobs: ColabJobDetail[];
  activeCount: number;
}

export interface ColabUploadOptions {
  localPath: string;
  remotePath?: string;
  timeoutSec?: number;
  session?: string;
}

export interface ColabDownloadOptions {
  remotePath: string;
  localPath: string;
  timeoutSec?: number;
  session?: string;
}

export interface ColabTransferResult {
  ok: boolean;
  localPath: string;
  remotePath: string;
  isDirectory: boolean;
  bytesTransferred: number;
  durationMs: number;
}

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_JOB_ID_RE = /^[A-Za-z0-9._-]+$/;

function validateJobId(jobId: string): string {
  const trimmed = jobId.trim();
  if (!trimmed || trimmed.includes('..') || !VALID_JOB_ID_RE.test(trimmed)) {
    throw new Error(`Geçersiz iş kimliği: ${jobId}`);
  }
  return trimmed;
}

function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${randomBytes(3).toString('hex')}`;
}

function buildEnvExports(env?: Record<string, string>): string {
  if (!env) return '';
  const lines: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!VALID_ENV_KEY_RE.test(key)) {
      throw new Error(`Geçersiz ortam değişkeni adı: ${key}`);
    }
    lines.push(`export ${key}=${shellQuote(String(value))}`);
  }
  return lines.join('\n');
}

function buildPayloadExecution(options: {
  command?: string;
  python?: string;
  script?: string;
  mode?: 'shell' | 'bash' | 'python';
}): string {
  const explicitPython = options.python?.trim();
  const scriptBody = options.script?.trim();
  const commandBody = options.command?.trim();

  if (explicitPython) {
    const marker = `__SOVRA_PY_${randomBytes(6).toString('hex')}__`;
    return `python3 - <<'${marker}'\n${options.python}\n${marker}`;
  }

  if (options.mode === 'python') {
    const source = scriptBody ? options.script! : commandBody ? options.command! : '';
    if (!source.trim()) {
      throw new Error('Çalıştırılacak Python kodu (python/script/command) belirtilmelidir.');
    }
    const marker = `__SOVRA_PY_${randomBytes(6).toString('hex')}__`;
    return `python3 - <<'${marker}'\n${source}\n${marker}`;
  }

  if (scriptBody) {
    const marker = `__SOVRA_SH_${randomBytes(6).toString('hex')}__`;
    return `bash <<'${marker}'\n${options.script}\n${marker}`;
  }

  if (commandBody) {
    return `bash -c ${shellQuote(options.command!)}`;
  }

  throw new Error(
    'Çalıştırılacak komut (command), betik (script) veya Python kodu (python) belirtilmelidir.'
  );
}

const ACTIVE_SESSION_CACHE_MS = 15_000;
const verifiedSessionsUntil = new Map<string, number>();
const inFlightSessionProbes = new Map<
  string,
  Promise<{ stdout: string; stderr: string; code: number }>
>();

/** Testler için aktif oturum önbelleğini temizler. */
export function resetActiveColabSessionCache(): void {
  verifiedSessionsUntil.clear();
  inFlightSessionProbes.clear();
}

export async function assertActiveColabSession(
  colabBin: string,
  session: string,
  options: {
    runSessions?: (
      bin: string,
      args: string[],
      opts?: { timeoutMs?: number }
    ) => Promise<{ stdout: string; stderr: string; code: number }>;
    now?: () => number;
  } = {}
): Promise<void> {
  const status = getColabQwenStatus();
  if (status.activeSession && session === getMainColabSession()) {
    return;
  }

  // Açık çalışma alanı makineleri zaten yerel durum dosyasında kayıtlıdır; her komutta
  // Google Colab API'sine ek `colab sessions` sorgusu atıp eşzamanlı çağrıları yavaşlatma.
  const workSlots = readColabWorkSlots();
  if (
    workSlots.slots.some(
      (slot) => slot.active && (slot.session === session || slot.id === session)
    )
  ) {
    return;
  }

  const now = options.now ?? Date.now;
  const cacheKey = `${colabBin}\u0000${session}`;
  const cachedUntil = verifiedSessionsUntil.get(cacheKey) ?? 0;
  if (now() < cachedUntil) {
    return;
  }

  const runSessions = options.runSessions ?? execFileAsync;
  let probe = inFlightSessionProbes.get(colabBin);
  if (!probe) {
    probe = runSessions(colabBin, ['sessions'], { timeoutMs: 15_000 })
      .catch(() => ({ stdout: '', stderr: '', code: 1 }))
      .finally(() => {
        if (inFlightSessionProbes.get(colabBin) === probe) {
          inFlightSessionProbes.delete(colabBin);
        }
      });
    inFlightSessionProbes.set(colabBin, probe);
  }
  const sessionsRes = await probe;
  if (sessionsRes.code === 0) {
    const expiresAt = now() + ACTIVE_SESSION_CACHE_MS;
    for (const match of sessionsRes.stdout.matchAll(/\[([A-Za-z0-9._-]+)\]/g)) {
      const liveSession = match[1];
      if (liveSession) verifiedSessionsUntil.set(`${colabBin}\u0000${liveSession}`, expiresAt);
    }
  }
  const escaped = session.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const live = sessionsRes.code === 0 && new RegExp(`\\b${escaped}\\b`).test(sessionsRes.stdout);
  if (!live) {
    verifiedSessionsUntil.delete(cacheKey);
    throw new Error(
      'Aktif bir Google Colab makinesi bulunamadı. Önce Colab işlem gücünü veya Qwen 4 makinesini başlatın.'
    );
  }
  verifiedSessionsUntil.set(cacheKey, now() + ACTIVE_SESSION_CACHE_MS);
}

export async function inspectColabHardware(
  session: string = COLAB_QWEN_SESSION
): Promise<ColabHardwareInfo | null> {
  const target = resolveColabComputeTarget(session);
  const validSession = assertValidColabSessionName(target.session);
  return await inspectColabHardwareViaSsh(target.colabBin, validSession);
}

export async function execOnColab(options: ColabExecOptions): Promise<ColabExecResult> {
  const commandHint = options.command ?? options.script ?? options.python;
  const routed = resolveAutoScaledColabTarget({
    explicitSession: options.session,
    command: commandHint,
  });
  const target = resolveColabComputeTarget(routed.session);
  const session = assertValidColabSessionName(target.session);
  const cwd = options.cwd?.trim() || '/content';
  const payload = buildPayloadExecution(options);
  const envExports = buildEnvExports(options.env);
  const colabBin = target.colabBin;

  await assertActiveColabSession(colabBin, session);

  const execId = generateId('exec');
  const lockFile = `${COLAB_COMPUTE_JOBS_DIR}/${execId}.pid`;
  const timeoutMs = Math.max(5_000, Math.round((options.timeoutSec ?? 300) * 1000));
  const startedAt = Date.now();

  const remoteScript = `set -o pipefail
mkdir -p ${COLAB_COMPUTE_JOBS_DIR}
echo $$ > ${shellQuote(lockFile)}
date +%s > ${COLAB_COMPUTE_DIR}/last_activity
cleanup() {
  rm -f ${shellQuote(lockFile)}
  date +%s > ${COLAB_COMPUTE_DIR}/last_activity
}
trap cleanup EXIT
${TOOLBOX_ENV_SOURCE}
export SOVRA_COLAB=1
${envExports}
cd ${shellQuote(cwd)}
${payload}
`;

  beginColabComputeJob();
  trackColabSessionOpStart(session, commandHint);
  try {
    const res = await runColabSshCommand(colabBin, session, ['bash'], {
      timeoutMs,
      input: remoteScript,
    });
    return {
      ok: res.code === 0,
      exitCode: res.code,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: Date.now() - startedAt,
      session,
    };
  } finally {
    trackColabSessionOpEnd(session, commandHint);
    endColabComputeJob();
  }
}

export async function startColabJob(options: ColabJobStartOptions): Promise<ColabJobInfo> {
  const commandHint = options.command ?? options.script ?? options.python;
  const routed = resolveAutoScaledColabTarget({
    explicitSession: options.session,
    command: commandHint,
  });
  const target = resolveColabComputeTarget(routed.session);
  const session = assertValidColabSessionName(target.session);
  const cwd = options.cwd?.trim() || '/content';
  const jobId = options.jobId ? validateJobId(options.jobId) : generateId('job');
  const name = options.label?.trim() || options.name?.trim() || jobId;
  const payload = buildPayloadExecution(options);
  const envExports = buildEnvExports(options.env);
  const colabBin = target.colabBin;

  await assertActiveColabSession(colabBin, session);

  const startedAt = Date.now();
  const jobBase = `${COLAB_COMPUTE_JOBS_DIR}/${jobId}`;
  const runnerPath = `${jobBase}.sh`;
  const logPath = `${jobBase}.log`;
  const pidPath = `${jobBase}.pid`;
  const exitPath = `${jobBase}.exit`;
  const metaPath = `${jobBase}.meta.json`;

  const runnerMarker = `__SOVRA_RUNNER_${randomBytes(6).toString('hex')}__`;
  const metaJson = JSON.stringify(
    {
      jobId,
      name,
      cwd,
      startedAt,
      logPath,
      ...(options.localDir ? { localDir: options.localDir } : {}),
    },
    null,
    2
  );

  const runnerContent = `#!/usr/bin/env bash
set +e
mkdir -p ${COLAB_COMPUTE_JOBS_DIR}
date +%s > ${COLAB_COMPUTE_DIR}/last_activity
${TOOLBOX_ENV_SOURCE}
export SOVRA_COLAB=1
${envExports}
cd ${shellQuote(cwd)}
${payload}
RC=$?
echo "$RC" > ${shellQuote(exitPath)}
rm -f ${shellQuote(pidPath)}
date +%s > ${COLAB_COMPUTE_DIR}/last_activity
exit "$RC"
`;

  const launchScript = `set -e
mkdir -p ${COLAB_COMPUTE_JOBS_DIR}
cat <<'${runnerMarker}' > ${shellQuote(runnerPath)}
${runnerContent}
${runnerMarker}
chmod +x ${shellQuote(runnerPath)}
cat <<'__SOVRA_META__' > ${shellQuote(metaPath)}
${metaJson}
__SOVRA_META__
rm -f ${shellQuote(exitPath)}
date +%s > ${COLAB_COMPUTE_DIR}/last_activity
nohup bash ${shellQuote(runnerPath)} > ${shellQuote(logPath)} 2>&1 < /dev/null &
JOB_PID=$!
echo "$JOB_PID" > ${shellQuote(pidPath)}
echo "SOVRA_JOB_PID:$JOB_PID"
`;

  const res = await runColabSshCommand(colabBin, session, ['bash'], {
    timeoutMs: 30_000,
    input: launchScript,
  });

  if (res.code !== 0) {
    throw new Error(`Arka plan işi başlatılamadı: ${(res.stderr || res.stdout).trim()}`);
  }

  const pidMatch = /SOVRA_JOB_PID:(\d+)/.exec(res.stdout);
  const pid = pidMatch ? Number(pidMatch[1]) : null;
  noteRemoteBackgroundJobStarted();
  recordColabSessionBackgroundActivity(session);
  recordColabJob({
    jobId,
    name,
    session,
    startedAt,
    spec: {
      cwd,
      ...(options.command !== undefined ? { command: options.command } : {}),
      ...(options.python !== undefined ? { python: options.python } : {}),
      ...(options.script !== undefined ? { script: options.script } : {}),
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.localDir ? { localDir: options.localDir } : {}),
    },
  });

  return {
    jobId,
    name,
    pid,
    status: 'running',
    startedAt,
    cwd,
    logPath,
    session,
  };
}

export async function getColabJobStatus(
  options: { jobId?: string; tailLines?: number; session?: string } = {}
): Promise<ColabJobStatusResult> {
  // Kimliği verilen iş başka bir çalışma alanındaysa oraya sor.
  const recorded =
    !options.session && options.jobId ? findColabJobRecord(options.jobId.trim()) : null;
  const target = resolveColabComputeTarget(options.session ?? recorded?.session);
  const session = assertValidColabSessionName(target.session);
  const targetJobId = options.jobId ? validateJobId(options.jobId) : null;
  const tailLines = Math.max(1, Math.min(500, Math.round(options.tailLines ?? 50)));
  const colabBin = target.colabBin;

  await assertActiveColabSession(colabBin, session);

  const inspectPy = `import json, os
from pathlib import Path

jobs_dir = Path(${JSON.stringify(COLAB_COMPUTE_JOBS_DIR)})
target_id = ${targetJobId === null ? 'None' : JSON.stringify(targetJobId)}
tail_lines = ${tailLines}

def is_alive(pid: int) -> bool:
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
            txt = stat_path.read_text(encoding="utf-8", errors="ignore")
            rp = txt.rfind(")")
            if rp != -1:
                fields = txt[rp + 2:].split()
                if fields and fields[0] == "Z":
                    return False
    except Exception:
        pass
    return True

def read_tail(path: Path, lines: int) -> str:
    if not path.exists():
        return ""
    try:
        content = path.read_text(encoding="utf-8", errors="replace").splitlines()
        return "\\n".join(content[-lines:])
    except Exception:
        return ""

ids = set()
if jobs_dir.exists():
    for entry in jobs_dir.iterdir():
        name = entry.name
        if name.startswith("exec-"):
            continue
        if name.endswith(".meta.json"):
            ids.add(name[:-10])
        elif name.endswith(".pid"):
            ids.add(name[:-4])
        elif name.endswith(".exit"):
            ids.add(name[:-5])

results = []
active_count = 0
for jid in sorted(ids):
    meta_path = jobs_dir / f"{jid}.meta.json"
    pid_path = jobs_dir / f"{jid}.pid"
    exit_path = jobs_dir / f"{jid}.exit"
    log_path = jobs_dir / f"{jid}.log"

    pid = None
    alive = False
    if pid_path.exists():
        try:
            pid = int(pid_path.read_text(encoding="utf-8").strip())
            alive = is_alive(pid)
        except Exception:
            pid = None

    if alive:
        active_count += 1

    if target_id is not None and jid != target_id:
        continue

    meta = {}
    if meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            meta = {}

    exit_code = None
    finished_at = None
    if exit_path.exists():
        try:
            exit_code = int(exit_path.read_text(encoding="utf-8").strip())
            finished_at = int(exit_path.stat().st_mtime * 1000)
        except Exception:
            exit_code = None

    if alive:
        status = "running"
    elif exit_code == 0:
        status = "completed"
    elif exit_code is not None:
        status = "failed"
    else:
        status = "failed"

    item = {
        "jobId": jid,
        "name": meta.get("name") or jid,
        "status": status,
        "pid": pid,
        "exitCode": exit_code,
        "startedAt": meta.get("startedAt"),
        "finishedAt": finished_at,
        "cwd": meta.get("cwd"),
        "logPath": meta.get("logPath") or str(log_path),
    }
    if target_id is not None:
        item["logTail"] = read_tail(log_path, tail_lines)
    results.append(item)

results.sort(key=lambda x: x.get("startedAt") or 0, reverse=True)
print(json.dumps({"jobs": results, "activeCount": active_count}))
`;

  const res = await runColabSshCommand(colabBin, session, ['python3 -'], {
    timeoutMs: 25_000,
    input: inspectPy,
  });
  if (res.code !== 0) {
    throw new Error(`Colab iş durumu sorgulanamadı: ${(res.stderr || res.stdout).trim()}`);
  }

  let parsed: { jobs?: ColabJobDetail[]; activeCount?: number } = {};
  try {
    parsed = JSON.parse(res.stdout.trim()) as { jobs?: ColabJobDetail[]; activeCount?: number };
  } catch {
    throw new Error(`Colab iş durumu yanıtı okunamadı: ${res.stdout.slice(0, 300)}`);
  }

  const jobs = Array.isArray(parsed.jobs) ? parsed.jobs : [];
  const activeCount = typeof parsed.activeCount === 'number' ? parsed.activeCount : 0;

  recordColabJobCount(session, activeCount);
  // Ana makinenin sayacı yalnız ana makinenin işleriyle güncellenir.
  if (session === getMainColabSession()) setRemoteBackgroundJobCount(activeCount);

  return {
    job: targetJobId ? (jobs[0] ?? null) : null,
    jobs,
    activeCount,
  };
}

export async function stopColabJob(
  jobId: string,
  options: { session?: string } = {}
): Promise<{ stopped: boolean; jobId: string; message: string }> {
  const safeId = validateJobId(jobId);
  const recorded = options.session ? null : findColabJobRecord(safeId);
  const target = resolveColabComputeTarget(options.session ?? recorded?.session);
  const session = assertValidColabSessionName(target.session);
  const colabBin = target.colabBin;

  await assertActiveColabSession(colabBin, session);

  const pidPath = `${COLAB_COMPUTE_JOBS_DIR}/${safeId}.pid`;
  const exitPath = `${COLAB_COMPUTE_JOBS_DIR}/${safeId}.exit`;
  const stopScript = `set +e
PID_FILE=${shellQuote(pidPath)}
EXIT_FILE=${shellQuote(exitPath)}
count_remaining() {
  REM=0
  for f in ${COLAB_COMPUTE_JOBS_DIR}/*.pid; do
    [ -f "$f" ] || continue
    case "$(basename "$f")" in exec-*) continue ;; esac
    P=$(tr -dc '0-9' < "$f" 2>/dev/null || true)
    if [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then
      STATE=$(sed 's/.*) //' "/proc/$P/stat" 2>/dev/null | awk '{print $1}' || true)
      if [ "$STATE" != "Z" ]; then
        REM=$((REM + 1))
      fi
    fi
  done
  echo "ACTIVE_JOBS:$REM"
}
if [ ! -f "$PID_FILE" ]; then
  echo "NOT_RUNNING"
  count_remaining
  exit 0
fi
JOB_PID=$(cat "$PID_FILE" 2>/dev/null || true)
if [ -z "$JOB_PID" ] || ! kill -0 "$JOB_PID" 2>/dev/null; then
  rm -f "$PID_FILE"
  echo "NOT_RUNNING"
  count_remaining
  exit 0
fi
kill -TERM "$JOB_PID" 2>/dev/null || true
pkill -TERM -P "$JOB_PID" 2>/dev/null || true
sleep 1.5
if kill -0 "$JOB_PID" 2>/dev/null; then
  kill -KILL "$JOB_PID" 2>/dev/null || true
  pkill -KILL -P "$JOB_PID" 2>/dev/null || true
fi
rm -f "$PID_FILE"
echo "143" > "$EXIT_FILE"
date +%s > ${COLAB_COMPUTE_DIR}/last_activity
echo "STOPPED:$JOB_PID"
count_remaining
`;

  const res = await runColabSshCommand(colabBin, session, ['bash'], {
    timeoutMs: 20_000,
    input: stopScript,
  });
  const remainingMatch = /ACTIVE_JOBS:(\d+)/.exec(res.stdout);
  if (remainingMatch) {
    setRemoteBackgroundJobCount(Number(remainingMatch[1]));
  }
  recordColabComputeActivity();

  if (res.stdout.includes('STOPPED:')) {
    return {
      stopped: true,
      jobId: safeId,
      message: `Colab arka plan işi (${safeId}) durduruldu.`,
    };
  }
  return {
    stopped: false,
    jobId: safeId,
    message: `Colab arka plan işi (${safeId}) zaten çalışmıyor.`,
  };
}

async function streamDirectoryUploadOverSsh(
  colabBin: string,
  session: string,
  localDir: string,
  remoteDir: string,
  timeoutMs: number
): Promise<{ bytesTransferred: number; code: number; stderr: string }> {
  const remoteCmd = `mkdir -p ${shellQuote(remoteDir)} ${COLAB_COMPUTE_DIR} && tar -xzf - -C ${shellQuote(remoteDir)} && date +%s > ${COLAB_COMPUTE_DIR}/last_activity`;
  const transport = await resolveColabSshTransport(colabBin, session, remoteCmd);
  return await new Promise((resolve, reject) => {
    let settled = false;
    let stderr = '';
    let bytesTransferred = 0;

    const tarProc = spawn('tar', ['-czf', '-', '-C', localDir, '.'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildColabProcessEnv(),
    });
    const sshProc = spawn('ssh', transport.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildColabProcessEnv(),
    });

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ bytesTransferred, code, stderr });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      try {
        tarProc.kill('SIGTERM');
        sshProc.kill('SIGTERM');
      } catch {
        // Süreçler zaten kapanmış olabilir.
      }
      stderr += '\nKlasör yükleme zaman aşımına uğradı.';
      finish(1);
    }, timeoutMs);

    tarProc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    sshProc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    tarProc.stdout.on('data', (chunk: Buffer) => {
      bytesTransferred += chunk.length;
    });

    tarProc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sshProc.kill('SIGTERM');
      } catch {
        // Yoksay.
      }
      reject(err);
    });
    sshProc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        tarProc.kill('SIGTERM');
      } catch {
        // Yoksay.
      }
      reject(err);
    });

    if (sshProc.stdin) {
      sshProc.stdin.on('error', () => {
        // Uzak taraf akışı erken kapatırsa ssh close kodu bildirir.
      });
      tarProc.stdout.pipe(sshProc.stdin);
    }

    sshProc.on('close', (code) => {
      finish(code ?? 1);
    });
  });
}

export async function uploadToColab(options: ColabUploadOptions): Promise<ColabTransferResult> {
  const target = resolveColabComputeTarget(options.session);
  const session = assertValidColabSessionName(target.session);
  const localPath = options.localPath;
  if (!existsSync(localPath)) {
    throw new Error(`Yüklenecek yerel yol bulunamadı: ${localPath}`);
  }

  const stat = statSync(localPath);
  const isDirectory = stat.isDirectory();
  const remotePath = options.remotePath?.trim() || `/content/work/${basename(localPath)}`;
  const timeoutMs = Math.max(10_000, Math.round((options.timeoutSec ?? 300) * 1000));
  const colabBin = target.colabBin;

  await assertActiveColabSession(colabBin, session);

  const startedAt = Date.now();
  beginColabComputeJob();
  try {
    if (isDirectory) {
      const res = await streamDirectoryUploadOverSsh(
        colabBin,
        session,
        localPath,
        remotePath,
        timeoutMs
      );
      if (res.code !== 0) {
        throw new Error(`Colab klasör yükleme başarısız: ${res.stderr.trim()}`);
      }
      return {
        ok: true,
        localPath,
        remotePath,
        isDirectory: true,
        bytesTransferred: res.bytesTransferred,
        durationMs: Date.now() - startedAt,
      };
    }

    const remoteDir = posix.dirname(remotePath);
    const remoteCmd = `mkdir -p ${shellQuote(remoteDir)} ${COLAB_COMPUTE_DIR} && cat > ${shellQuote(remotePath)} && date +%s > ${COLAB_COMPUTE_DIR}/last_activity`;
    const res = await streamLocalFileOverSsh(colabBin, session, localPath, remoteCmd, timeoutMs);
    if (res.code !== 0) {
      throw new Error(`Colab dosya yükleme başarısız: ${(res.stderr || res.stdout).trim()}`);
    }
    return {
      ok: true,
      localPath,
      remotePath,
      isDirectory: false,
      bytesTransferred: res.bytesTransferred,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    endColabComputeJob();
  }
}

async function streamFileDownloadFromSsh(
  colabBin: string,
  session: string,
  remotePath: string,
  localPath: string,
  timeoutMs: number
): Promise<{ bytesTransferred: number; code: number; stderr: string }> {
  const remoteCmd = `mkdir -p ${COLAB_COMPUTE_DIR} && date +%s > ${COLAB_COMPUTE_DIR}/last_activity && cat ${shellQuote(remotePath)}`;
  const transport = await resolveColabSshTransport(colabBin, session, remoteCmd);
  return await new Promise((resolve, reject) => {
    let settled = false;
    let stderr = '';
    let bytesTransferred = 0;

    mkdirSync(dirname(localPath), { recursive: true });
    const outStream = createWriteStream(localPath);
    const sshProc = spawn('ssh', transport.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildColabProcessEnv(),
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        sshProc.kill('SIGTERM');
      } catch {
        // Yoksay.
      }
      outStream.destroy();
      resolve({
        bytesTransferred,
        code: 1,
        stderr: `${stderr}\nDosya indirme zaman aşımına uğradı.`,
      });
    }, timeoutMs);

    sshProc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    sshProc.stdout.on('data', (chunk: Buffer) => {
      bytesTransferred += chunk.length;
    });
    sshProc.stdout.pipe(outStream);

    let sshCode: number | null = null;
    let streamDone = false;

    const tryFinish = () => {
      if (settled || sshCode === null || !streamDone) return;
      settled = true;
      clearTimeout(timer);
      resolve({ bytesTransferred, code: sshCode, stderr });
    };

    sshProc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outStream.destroy();
      reject(err);
    });
    outStream.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sshProc.kill('SIGTERM');
      } catch {
        // Yoksay.
      }
      reject(err);
    });
    outStream.on('finish', () => {
      streamDone = true;
      tryFinish();
    });
    sshProc.on('close', (code) => {
      sshCode = code ?? 1;
      tryFinish();
    });
  });
}

async function streamDirectoryDownloadFromSsh(
  colabBin: string,
  session: string,
  remoteDir: string,
  localDir: string,
  timeoutMs: number
): Promise<{ bytesTransferred: number; code: number; stderr: string }> {
  const remoteCmd = `mkdir -p ${COLAB_COMPUTE_DIR} && date +%s > ${COLAB_COMPUTE_DIR}/last_activity && tar -czf - -C ${shellQuote(remoteDir)} .`;
  const transport = await resolveColabSshTransport(colabBin, session, remoteCmd);
  return await new Promise((resolve, reject) => {
    let settled = false;
    let stderr = '';
    let bytesTransferred = 0;

    mkdirSync(localDir, { recursive: true });
    const sshProc = spawn('ssh', transport.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildColabProcessEnv(),
    });
    const tarProc = spawn('tar', ['-xzf', '-', '-C', localDir], {
      stdio: ['pipe', 'ignore', 'pipe'],
      env: buildColabProcessEnv(),
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        sshProc.kill('SIGTERM');
        tarProc.kill('SIGTERM');
      } catch {
        // Yoksay.
      }
      resolve({
        bytesTransferred,
        code: 1,
        stderr: `${stderr}\nKlasör indirme zaman aşımına uğradı.`,
      });
    }, timeoutMs);

    sshProc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    tarProc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    sshProc.stdout.on('data', (chunk: Buffer) => {
      bytesTransferred += chunk.length;
    });

    if (tarProc.stdin) {
      tarProc.stdin.on('error', () => {
        // Yoksay.
      });
      sshProc.stdout.pipe(tarProc.stdin);
    }

    let sshCode: number | null = null;
    let tarCode: number | null = null;

    const tryFinish = () => {
      if (settled || sshCode === null || tarCode === null) return;
      settled = true;
      clearTimeout(timer);
      resolve({ bytesTransferred, code: sshCode !== 0 ? sshCode : tarCode, stderr });
    };

    sshProc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        tarProc.kill('SIGTERM');
      } catch {
        // Yoksay.
      }
      reject(err);
    });
    tarProc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sshProc.kill('SIGTERM');
      } catch {
        // Yoksay.
      }
      reject(err);
    });
    sshProc.on('close', (code) => {
      sshCode = code ?? 1;
      tryFinish();
    });
    tarProc.on('close', (code) => {
      tarCode = code ?? 1;
      tryFinish();
    });
  });
}

export async function downloadFromColab(
  options: ColabDownloadOptions
): Promise<ColabTransferResult> {
  const target = resolveColabComputeTarget(options.session);
  const session = assertValidColabSessionName(target.session);
  const remotePath = options.remotePath.trim();
  const localPath = options.localPath;
  const timeoutMs = Math.max(10_000, Math.round((options.timeoutSec ?? 300) * 1000));
  const colabBin = target.colabBin;

  await assertActiveColabSession(colabBin, session);

  const startedAt = Date.now();
  beginColabComputeJob();
  try {
    const probeCmd = `if [ -d ${shellQuote(remotePath)} ]; then echo "DIR"; elif [ -f ${shellQuote(remotePath)} ]; then echo "FILE"; else echo "MISSING"; fi`;
    const probeRes = await runColabSshCommand(colabBin, session, [probeCmd], {
      timeoutMs: 20_000,
    });
    const kind = probeRes.stdout.trim();
    if (kind === 'MISSING' || probeRes.code !== 0) {
      throw new Error(`Colab üzerinde indirilecek yol bulunamadı: ${remotePath}`);
    }

    const isDirectory = kind === 'DIR';
    const res = isDirectory
      ? await streamDirectoryDownloadFromSsh(colabBin, session, remotePath, localPath, timeoutMs)
      : await streamFileDownloadFromSsh(colabBin, session, remotePath, localPath, timeoutMs);

    if (res.code !== 0) {
      throw new Error(`Colab indirme başarısız: ${res.stderr.trim()}`);
    }

    return {
      ok: true,
      localPath,
      remotePath,
      isDirectory,
      bytesTransferred: res.bytesTransferred,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    endColabComputeJob();
  }
}
