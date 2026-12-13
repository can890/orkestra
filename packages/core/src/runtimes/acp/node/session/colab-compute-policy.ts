import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readHostLoadSnapshot, type HostLoadSnapshot } from './colab-host-load';

const DEFAULT_COMPUTE_IDLE_TIMEOUT_MINUTES = 120;
const DEFAULT_AI_IDLE_TIMEOUT_MINUTES = 120;
const INACTIVE_PHASES = new Set(['stopped', 'stopping', 'error']);
const SLASH_COMMAND_RE = /^\s*\/[a-z][\w-]*(?:\s|$)/i;
/** Colab'daki yapay zekâ modelinde (llama-server) çalışan ajan; motoru kapatırsa kendini kapatır. */
const COLAB_AI_PROVIDER_ID = 'qwen-colab';

export type ColabComputeHardware = {
  gpuShort: string | null;
  gpuName: string | null;
  vramTotalMb: number | null;
  vramUsedMb: number | null;
  cpuCores: number | null;
  ramGb: number | null;
};

export type ColabOffloadMode = 'hybrid' | 'colab_all' | 'off';

export type ColabComputePolicySnapshot = {
  ownerPid: number | null;
  active: boolean;
  activeSession: boolean;
  phase: string;
  aiStatus: string;
  variant: string | null;
  offloadMode: ColabOffloadMode;
  autoOffloadEnabled: boolean;
  computeIdleTimeoutMinutes: number;
  aiIdleTimeoutMinutes: number;
  hardware: ColabComputeHardware | null;
  stageLabel: string | null;
  updatedAt: number | null;
};

type RawColabHardware = {
  gpuShort?: unknown;
  gpuName?: unknown;
  vramTotalMb?: unknown;
  vramUsedMb?: unknown;
  cpuCores?: unknown;
  ramGb?: unknown;
};

type RawColabStatus = {
  activeSession?: unknown;
  phase?: unknown;
  aiStatus?: unknown;
  variant?: unknown;
  offloadMode?: unknown;
  autoOffloadEnabled?: unknown;
  computeIdleTimeoutMinutes?: unknown;
  aiIdleTimeoutMinutes?: unknown;
  hardware?: unknown;
  stageLabel?: unknown;
  updatedAt?: unknown;
};

type RawColabRuntimeState = {
  ownerPid?: unknown;
  status?: unknown;
};

let cachedSnapshot: {
  path: string;
  mtimeMs: number;
  size: number;
  snapshot: ColabComputePolicySnapshot | null;
} | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readOptionalFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readPositiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeColabOffloadMode(
  rawOffloadMode: unknown,
  rawAutoOffloadEnabled: unknown
): ColabOffloadMode {
  if (typeof rawOffloadMode === 'string') {
    const normalized = rawOffloadMode.trim().toLowerCase();
    if (normalized === 'hybrid' || normalized === 'colab_all' || normalized === 'off') {
      return normalized;
    }
  }
  return rawAutoOffloadEnabled === false ? 'off' : 'hybrid';
}

function safeReadHostLoadSnapshot(): HostLoadSnapshot | null {
  try {
    return readHostLoadSnapshot();
  } catch {
    return null;
  }
}

function parseHardware(raw: unknown): ColabComputeHardware | null {
  if (!isRecord(raw)) return null;
  const hw = raw as RawColabHardware;
  const gpuShort = readOptionalString(hw.gpuShort);
  const gpuName = readOptionalString(hw.gpuName);
  const vramTotalMb = readOptionalFiniteNumber(hw.vramTotalMb);
  const vramUsedMb = readOptionalFiniteNumber(hw.vramUsedMb);
  const cpuCores = readOptionalFiniteNumber(hw.cpuCores);
  const ramGb = readOptionalFiniteNumber(hw.ramGb);
  if (
    gpuShort === null &&
    gpuName === null &&
    vramTotalMb === null &&
    vramUsedMb === null &&
    cpuCores === null &&
    ramGb === null
  ) {
    return null;
  }
  return { gpuShort, gpuName, vramTotalMb, vramUsedMb, cpuCores, ramGb };
}

function formatGigabytes(mb: number): string {
  const gb = mb / 1024;
  return Number.isInteger(gb) ? `${gb} GB` : `${gb.toFixed(1)} GB`;
}

function formatHardwareSummary(hardware: ColabComputeHardware | null): string | null {
  if (!hardware) return null;
  const parts: string[] = [];

  if (hardware.gpuShort && hardware.gpuName) {
    if (hardware.gpuShort.toLowerCase() === hardware.gpuName.toLowerCase()) {
      parts.push(`GPU: ${hardware.gpuShort}`);
    } else {
      parts.push(`GPU: ${hardware.gpuShort} (${hardware.gpuName})`);
    }
  } else if (hardware.gpuShort) {
    parts.push(`GPU: ${hardware.gpuShort}`);
  } else if (hardware.gpuName) {
    parts.push(`GPU: ${hardware.gpuName}`);
  }

  if (hardware.vramTotalMb !== null && hardware.vramTotalMb > 0) {
    if (hardware.vramUsedMb !== null && hardware.vramUsedMb >= 0) {
      parts.push(
        `VRAM: ${formatGigabytes(hardware.vramUsedMb)} / ${formatGigabytes(hardware.vramTotalMb)} (${Math.round(hardware.vramUsedMb)}/${Math.round(hardware.vramTotalMb)} MB)`
      );
    } else {
      parts.push(
        `VRAM: ${formatGigabytes(hardware.vramTotalMb)} (${Math.round(hardware.vramTotalMb)} MB)`
      );
    }
  }

  if (hardware.cpuCores !== null && hardware.cpuCores > 0) {
    parts.push(`CPU: ${hardware.cpuCores} cores`);
  }

  if (hardware.ramGb !== null && hardware.ramGb > 0) {
    const ramText = Number.isInteger(hardware.ramGb)
      ? `${hardware.ramGb}`
      : hardware.ramGb.toFixed(1);
    parts.push(`RAM: ${ramText} GB`);
  }

  return parts.length > 0 ? parts.join(', ') : null;
}

function formatAiEngineState(snapshot: ColabComputePolicySnapshot): string {
  const normalized = snapshot.aiStatus.toLowerCase();
  if (normalized === 'running' || (!normalized && snapshot.phase === 'running')) {
    return snapshot.variant ? `running (${snapshot.variant})` : 'running';
  }
  if (normalized === 'paused') {
    return 'paused';
  }
  if (!normalized || normalized === 'stopped' || normalized === 'off') {
    return 'stopped/paused';
  }
  return snapshot.variant ? `${normalized} (${snapshot.variant})` : normalized;
}

/** Resolves the Google Colab runtime state JSON file path. */
export function resolveColabComputeStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SOVRA_COLAB_STATE_FILE?.trim();
  if (override) return override;
  const home = env.HOME?.trim() || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'runtime-state.json');
}

/**
 * Ayrı çalışma alanı makinesi açık mı? (Yapay zekâ makinesi kapalıyken de Colab kuralı
 * geçerli olmalı.) Dosya ana durum dosyasının yanındaki work-slot.json'dur.
 */
export interface ColabWorkspaceSummary {
  id: string;
  machine: string | null;
  isDefault: boolean;
}

/**
 * Açık çalışma alanlarını okur (v2: birden fazla alan; v1: tek alan). `machine` geriye dönük
 * uyumluluk için varsayılan alanın makinesidir.
 */
export function readColabWorkSlotActive(env: NodeJS.ProcessEnv = process.env): {
  active: boolean;
  machine: string | null;
  workspaces: ColabWorkspaceSummary[];
  pending?: boolean;
} {
  const none = { active: false, machine: null, workspaces: [] };
  if (
    env.VITEST &&
    !env.SOVRA_COLAB_STATE_FILE?.trim() &&
    !env.SOVRA_COLAB_WORK_STATE_FILE?.trim()
  ) {
    return none;
  }
  try {
    const filePath =
      env.SOVRA_COLAB_WORK_STATE_FILE?.trim() ||
      join(dirname(resolveColabComputeStateFile(env)), 'work-slot.json');
    if (!existsSync(filePath)) return none;
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!isRecord(raw)) return none;
    const slots = Array.isArray(raw.slots) ? raw.slots.filter(isRecord) : [raw];
    const open = slots.filter(
      (slot) => slot.active === true && (!slot.phase || slot.phase === 'running')
    );
    if (open.length === 0)
      return slots.some((slot) => slot.phase === 'starting') ? { ...none, pending: true } : none;
    const idOf = (slot: Record<string, unknown>) =>
      readOptionalString(slot.id) ?? readOptionalString(slot.session) ?? 'sovra-is';
    const wantedDefault = readOptionalString(raw.defaultId);
    // Yapay zekâ makinesi ortak kullanılıyor ve birincil seçildiyse komutlar ona gider.
    const mainPrimary =
      raw.mainShared === true &&
      wantedDefault === 'main' &&
      readColabComputeSnapshot(env)?.activeSession === true;
    const defaultId = mainPrimary
      ? 'main'
      : open.some((slot) => idOf(slot) === wantedDefault)
        ? wantedDefault
        : idOf(open[0]!);
    const workspaces = [
      ...(mainPrimary ? [{ id: 'main', machine: 'AI machine (shared)', isDefault: true }] : []),
      ...open.map((slot) => ({
        id: idOf(slot),
        machine: readOptionalString(slot.machine) ?? null,
        isDefault: idOf(slot) === defaultId,
      })),
    ];
    return {
      active: true,
      machine: workspaces.find((w) => w.isDefault)?.machine ?? null,
      workspaces,
    };
  } catch {
    return none;
  }
}

function describeWorkspaces(workspaces: ColabWorkspaceSummary[]): string {
  if (workspaces.length <= 1) {
    return `Separate work machine: ${workspaces[0]?.machine ?? 'active'} (available for compatible tasks)`;
  }
  const list = workspaces
    .map((w) => `${w.machine ?? 'Colab'} [workspace "${w.id}"${w.isDefault ? ', default' : ''}]`)
    .join(', ');
  return `Separate work machines: ${list} (automatic scheduling; pin workspace only for explicit or stateful work)`;
}

/** Clears the mtime-based snapshot cache (primarily for unit tests). */
export function resetColabComputePolicyCache(): void {
  cachedSnapshot = null;
}

/**
 * Reads the persisted Google Colab runtime state with mtime caching.
 * Under Vitest, returns `null` unless `SOVRA_COLAB_STATE_FILE` is explicitly set
 * so unit tests never accidentally pick up the developer's live home state file.
 */
export function readColabComputeSnapshot(
  env: NodeJS.ProcessEnv = process.env
): ColabComputePolicySnapshot | null {
  if (env.VITEST && !env.SOVRA_COLAB_STATE_FILE?.trim()) {
    return null;
  }

  try {
    const filePath = resolveColabComputeStateFile(env);
    if (!existsSync(filePath)) {
      cachedSnapshot = null;
      return null;
    }

    const stat = statSync(filePath);
    if (
      cachedSnapshot &&
      cachedSnapshot.path === filePath &&
      cachedSnapshot.mtimeMs === stat.mtimeMs &&
      cachedSnapshot.size === stat.size
    ) {
      return cachedSnapshot.snapshot;
    }

    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as RawColabRuntimeState;
    if (!isRecord(raw) || !isRecord(raw.status)) {
      cachedSnapshot = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, snapshot: null };
      return null;
    }

    const status = raw.status as RawColabStatus;
    const phase = readOptionalString(status.phase)?.toLowerCase() ?? '';
    const activeSession = status.activeSession === true;
    const active =
      !INACTIVE_PHASES.has(phase) &&
      (activeSession || phase === 'running' || phase === 'compute_only');
    const aiStatus = readOptionalString(status.aiStatus)?.toLowerCase() ?? '';
    const variant = readOptionalString(status.variant);
    const offloadMode = normalizeColabOffloadMode(status.offloadMode, status.autoOffloadEnabled);
    const autoOffloadEnabled = offloadMode !== 'off';
    const computeIdleTimeoutMinutes = readPositiveNumber(
      status.computeIdleTimeoutMinutes,
      DEFAULT_COMPUTE_IDLE_TIMEOUT_MINUTES
    );
    const aiIdleTimeoutMinutes = readPositiveNumber(
      status.aiIdleTimeoutMinutes,
      DEFAULT_AI_IDLE_TIMEOUT_MINUTES
    );
    const hardware = parseHardware(status.hardware);
    const stageLabel = readOptionalString(status.stageLabel);
    const updatedAt = readOptionalFiniteNumber(status.updatedAt);
    const ownerPid = readOptionalFiniteNumber(raw.ownerPid);

    const snapshot: ColabComputePolicySnapshot = {
      ownerPid,
      active,
      activeSession,
      phase,
      aiStatus,
      variant,
      offloadMode,
      autoOffloadEnabled,
      computeIdleTimeoutMinutes,
      aiIdleTimeoutMinutes,
      hardware,
      stageLabel,
      updatedAt,
    };

    cachedSnapshot = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, snapshot };
    return snapshot;
  } catch {
    return null;
  }
}

export type ColabComputeInstructionOptions = {
  /**
   * Sohbet SSH ile bağlı başka bir makinede (ör. Huawei) çalışıyor. Colab durumu o makinede
   * bulunmadığından kural Mac'te hazırlanıp prompt'a eklenir; ajana yolların o makineye ait
   * olduğu söylenir.
   */
  remote?: boolean;
  /**
   * İsteğe bağlı yerel makine yük ölçümü (deterministik testler veya uzak makine telemetrisi için).
   * Belirtilmezse yerel ve Vitest dışı oturumlarda canlı sensörden güvenli biçimde okunur.
   */
  hostLoad?: HostLoadSnapshot | null;
};

/** Colab'da bağımsız komutların sıraya girmeden paralel çalıştırılması kuralı. */
export const COLAB_PARALLEL_EXECUTION_RULE =
  'PARALLEL EXECUTION (NO QUEUING): Colab runs multiple commands and jobs concurrently over multiplexed channels — do NOT queue unrelated steps behind each other or chain independent checks with `&&` in one long blocking call. Fire independent `colab_project_run` / `colab_exec` calls in parallel in the same turn (e.g. separate package tests, type checks, linters, searches, or renders). For any command expected to take longer than ~90 seconds (full builds, fresh installs, long renders/training), launch it with `background: true` (or `colab_job_start`) so it never hits the MCP timeout while you run other work concurrently, then inspect with `colab_job_status`. Let Sovra route independent tasks automatically. Pin workspace for stateful steps. When enabled, Sovra can prepare a compatible spare and shuts it down 10 min after its jobs finish.';

/** Colab açıkken her sohbete eklenen, ortam ayrıntısı içermeyen ek kurallar. */
export const COLAB_TOOLBOX_AND_DELEGATION_RULES =
  'Colab work machines get a base toolbox automatically when they open (an AI-only machine only once commands are sent to it): (Node 24 + pnpm, ripgrep, fd, jq, ffmpeg, melt, sox, git-lfs, faster-whisper with CUDA, auto-editor, yt-dlp), then within ~5 minutes in the background everything else: Blender 5 (GPU), Android SDK + JDK 17/21, Flutter, Go, Rust, Bun, Deno, headless Chromium (Playwright), LibreOffice, pandoc, ImageMagick, Tesseract OCR (tur), PostgreSQL, Redis, mediainfo, exiftool, mkvtoolnix, rclone, aria2, Xvfb and fonts; their paths (ANDROID_HOME etc.) are set in Colab commands. If one is not found yet, run `sovra-hazir <pack>` (yardimci, ofis, tarayici, diller, veritabani, blender, android, flutter; `sovra-hazir` alone shows status): it waits until the pack is ready. For media or ML, select a compatible workspace before uploading and keep related steps together. Sub-agents you start must follow this routing policy. Never send secrets or restricted projects to Colab.';

/** Uzak (SSH) makinede çalışan sohbete eklenen satır. */
export const COLAB_REMOTE_MACHINE_RULE =
  "REMOTE MACHINE: this conversation runs on a remote SSH machine (e.g. Huawei) and the orkestra-colab tools run through the Mac Sovra app. Pass this machine's absolute paths to colab_project_run (local_dir), colab_upload and colab_download; Sovra streams the files between this machine and Colab.";

const HYBRID_OFFLOAD_RULE =
  'HYBRID OFFLOAD RULE (ADAPTIVE): FAST LOCAL: keep file operations, search, small git commands, single-threaded work on a local project and device-only operations (macOS packaging, signing, USB, secrets) on the project computer. ' +
  'OFFLOAD TO COLAB: use orkestra-colab colab_project_run with local_dir and command, without workspace, for each independent build, test group, parallel render or heavy project step. If executed=false and target=local, immediately run it once with the normal project shell and permissions. Never claim an unexecuted command succeeded. If target=wait, only continue other safe steps. ' +
  'For non-project work use colab_route before colab_exec / colab_job_start. Prefer G4 then the TPU v6e host CPU for large builds and CPU ray tracing. Under pressure use other compatible ready workers when useful. CUDA jobs need NVIDIA, TPU jobs need TPU-compatible code. Use colab_upload / colab_download with the chosen workspace. ' +
  'Start safe host work while capacity is pending. Re-evaluate at independent boundaries, keeping completed tests and frames. For running jobs use colab_route with remaining_seconds, local_seconds (full restart) and overhead_seconds. Never stop or duplicate a running job or repeat side effects. Report known local timings with last_local_seconds for the same command and project. ';

const STRICT_COLAB_ALL_RULE =
  'MANDATORY OFFLOAD RULE (COLAB-FIRST): Because Google Colab is currently active, this machine (Mac or Huawei) must not do the work. Run EVERY shell command on Colab — tests, type checks, linters, formatters, builds, package installs, scripts, dev servers, benchmarks, codebase searches (grep/rg/find), media and ML jobs — using the orkestra-colab MCP tools: colab_project_run (syncs your current project folder to Colab, pass your working directory as local_dir, then runs the command there), colab_exec / colab_job_start / colab_job_status for non-project work, colab_upload / colab_download for files. Locally you may only edit and read files with your normal file tools, run tiny git status/diff/log/commit commands, and do steps that physically require this machine (macOS code signing/packaging, opening apps, USB/phone/device access, keychain/secrets). Never run a command locally just because it is small. If a Colab tool fails twice, tell the user before running anything locally.';

const REMOTE_HYBRID_HOST_GUARD =
  'REMOTE HOST PROTECTION: Sovra compares actual SSH project host load with the authorized Mac and compatible ready Colab workers. For SSH projects including Huawei use unpinned colab_project_run for ALL portable computation, even single-threaded commands. If colab_route selects mac, use colab_project_run, not the SSH shell. Mac runs isolated offline copies. Use relative paths and download for new outputs. Keep edits, git, system operations and Linux-specific services on the source. If executed=false and target=local run once with normal project permissions. Never replay a command that has started.';

/**
 * Produces the global Google Colab compute offload instruction block for all ACP providers
 * whenever Colab is active and offload is not disabled (`off`). Returns `undefined` when Colab is
 * inactive, offload is paused/off, or the prompt is a slash command.
 */
export function colabComputeInstructions(
  providerId: string,
  prompt?: string,
  env: NodeJS.ProcessEnv = process.env,
  options: ColabComputeInstructionOptions = {}
): string | undefined {
  if (!providerId?.trim()) return undefined;
  if (prompt && SLASH_COMMAND_RE.test(prompt)) return undefined;

  const snapshot = readColabComputeSnapshot(env);
  const work = readColabWorkSlotActive(env);
  if (snapshot && (snapshot.offloadMode === 'off' || !snapshot.autoOffloadEnabled)) {
    return undefined;
  }
  if (!work.active && (!snapshot || !snapshot.active)) {
    if (options.remote && snapshot?.offloadMode !== 'colab_all') {
      return [
        COLAB_REMOTE_MACHINE_RULE,
        REMOTE_HYBRID_HOST_GUARD,
        'No Colab worker is ready. Use colab_status to check macWorkerAvailable before portable work.',
      ].join(' ');
    }
    if (work.pending && snapshot?.offloadMode !== 'colab_all') {
      return 'Colab workspace pending. Start supported tasks on the project computer now, then recheck colab_route before the next independent tests or frames. Do not restart running work or duplicate side effects. Use only compatible hardware for accelerator jobs.';
    }
    return undefined;
  }

  const offloadMode: ColabOffloadMode = snapshot?.offloadMode ?? 'hybrid';
  if (offloadMode === 'off') return undefined;

  const hostLoad =
    options.hostLoad !== undefined
      ? options.hostLoad
      : !options.remote && !env.VITEST
        ? safeReadHostLoadSnapshot()
        : null;

  const mainActive = Boolean(snapshot?.active);
  const hardwareSummary = mainActive && snapshot ? formatHardwareSummary(snapshot.hardware) : null;
  const aiState = mainActive && snapshot ? formatAiEngineState(snapshot) : 'stopped';
  const computeIdle = snapshot?.computeIdleTimeoutMinutes ?? DEFAULT_COMPUTE_IDLE_TIMEOUT_MINUTES;
  const aiIdle = snapshot?.aiIdleTimeoutMinutes ?? DEFAULT_AI_IDLE_TIMEOUT_MINUTES;
  const routingLabel =
    offloadMode === 'hybrid' && hostLoad?.level === 'stressed'
      ? 'Routing: hybrid · HOST PROTECTION ACTIVE'
      : `Routing: ${offloadMode}`;

  const statusDetails = [
    routingLabel,
    hostLoad ? `Host: ${hostLoad.summary}` : null,
    work.active ? describeWorkspaces(work.workspaces) : null,
    hardwareSummary ? `Hardware: ${hardwareSummary}` : null,
    `AI engine: ${aiState}`,
    `Idle auto-shutdown: ${computeIdle}m compute / ${aiIdle}m AI max`,
  ]
    .filter(Boolean)
    .join(' | ');

  const hostProtectionWarning =
    offloadMode === 'hybrid' && hostLoad?.level === 'stressed'
      ? `HOST PROTECTION ACTIVE (${hostLoad.summary}): this machine is under memory/CPU pressure — avoid new memory-intensive work here. Use colab_route to check available workers before starting more jobs.`
      : null;

  return [
    `Google Colab compute server is ACTIVE (${statusDetails}).`,
    hostProtectionWarning,
    offloadMode === 'colab_all' ? STRICT_COLAB_ALL_RULE : HYBRID_OFFLOAD_RULE,
    offloadMode === 'hybrid' && options.remote ? REMOTE_HYBRID_HOST_GUARD : null,
    COLAB_PARALLEL_EXECUTION_RULE,
    options.remote ? COLAB_REMOTE_MACHINE_RULE : null,
    COLAB_TOOLBOX_AND_DELEGATION_RULES,
    providerId.trim() === COLAB_AI_PROVIDER_ID
      ? 'SELF-PRESERVATION: you yourself are running on the Colab AI model (llama-server) of this very VM. NEVER call colab_ai_control (stop/switch) or colab_machine_control (stop/start/switch); doing so shuts down your own model mid-task and the conversation dies with an API error. Do not stop the AI to free GPU VRAM; run compute jobs alongside it.'
      : 'Independent AI control: the Colab AI model (llama-server) is managed independently via colab_ai_control (stop/start/switch) — if heavy GPU VRAM is needed or the user asks to pause the uncensored/Qwen AI without shutting down the machine, use colab_ai_control(action="stop") instead of shutting down the VM.',
    `Idle auto-shutdown discipline: Colab auto-shuts down after ${computeIdle} min of compute inactivity (or ${aiIdle} min max when AI is running); never spawn unnecessary background loops that prevent idle shutdown.`,
  ]
    .filter(Boolean)
    .join(' ');
}
