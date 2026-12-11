import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import {
  assignColabMainMachineToMedia,
  getColabQwenStatus,
  getMainColabSession,
  isColabAiStartingPhase,
  isColabMainAssignedToMedia,
  mainColabBinary,
  markColabMainAssignedToMedia,
  recordColabComputeActivity,
  startColabAiEngine,
  stopColabAiEngine,
} from '../agents/impl/qwen-colab/runtime';
import {
  addColabSshForward,
  cancelColabSshForward,
  ensureColabSshMaster,
  runColabSshCommand,
  shellQuote,
  type ColabGpuTier,
} from '../agents/impl/qwen-colab/ssh';
import {
  colabWorkSlotLabel,
  listColabWorkSlots,
  resolveColabComputeTarget,
  resolveColabWorkspaceRef,
  startColabWorkSlot,
} from '../agents/impl/qwen-colab/work-slot';
import {
  COMFYUI_LOCAL_PORT,
  COMFYUI_REMOTE_DIR,
  COMFYUI_REMOTE_PORT,
  COMFYUI_REPO_URL,
  COMFYUI_TARGET_VERSION,
  MEDIA_STUDIO_PRESETS,
  getMediaStudioPreset,
  isFastLoraInstalled,
  isModelFileInstalled,
  isPresetInstalled,
  planPresetFileDeletion,
  presetRequiredDiskGb,
  type MediaStudioMode,
  type MediaStudioModelSubdir,
  type MediaStudioPresetId,
} from './catalog';
import {
  checkComfyHealth,
  downloadComfyOutputFile,
  extractComfyOutputFiles,
  getComfyHistory,
  getComfyQueue,
  interruptComfy,
  queueComfyPrompt,
  uploadComfyImage,
} from './comfy-client';
import {
  addMediaStudioGalleryItem,
  getMediaStudioOutputDir,
  type MediaStudioGalleryItem,
} from './gallery';
import {
  buildComfyWorkflow,
  type MediaStudioGenerateRequest,
  type UploadedStudioImages,
} from './workflows';

export type MediaStudioPhase =
  | 'idle'
  | 'starting_gpu'
  | 'bootstrapping'
  | 'opening_tunnel'
  | 'ready'
  | 'downloading'
  | 'generating'
  | 'stopping'
  | 'error';

export interface MediaStudioDownloadJob {
  id: string;
  kind: 'preset' | 'custom_lora';
  presetId?: MediaStudioPresetId;
  label: string;
  status: 'queued' | 'downloading' | 'completed' | 'failed';
  progressPct: number;
  downloadedBytes: number;
  totalBytes: number;
  currentFile: string | null;
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

export interface MediaStudioGenerationJob {
  id: string;
  promptId: string | null;
  mode: MediaStudioMode;
  presetId: MediaStudioPresetId;
  presetName: string;
  prompt: string;
  negativePrompt?: string;
  status:
    | 'queued'
    | 'uploading'
    | 'running'
    | 'downloading_output'
    | 'completed'
    | 'failed'
    | 'cancelled';
  progressPct: number;
  currentStep: number;
  totalSteps: number;
  stageLabel: string;
  width: number;
  height: number;
  steps: number;
  cfg: number;
  seed: number;
  frames?: number;
  fps?: number;
  useFastLora: boolean;
  outputPaths: string[];
  galleryItemIds: string[];
  error: string | null;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface MediaStudioWorkspaceOption {
  id: string;
  session: string;
  kind: 'main' | 'work';
  label: string;
  machine: ColabGpuTier | null;
  active: boolean;
  aiRunning: boolean;
  gpuName: string | null;
  vramTotalGb: number | null;
  vramUsedGb: number | null;
}

export interface MediaStudioStatus {
  phase: MediaStudioPhase;
  stageLabel: string;
  error: string | null;
  workspace: string | null;
  session: string | null;
  workspaces: MediaStudioWorkspaceOption[];
  comfyRunning: boolean;
  comfyVersion: string | null;
  comfyUrl: string;
  tunnelOpen: boolean;
  gpuName: string | null;
  vramTotalGb: number | null;
  vramUsedGb: number | null;
  vramFreeGb: number | null;
  freeDiskGb: number | null;
  totalDiskGb: number | null;
  aiRunningOnTarget: boolean;
  /** Ana Colab makinesinin görevi: sohbet yapay zekâsı ya da Medya Stüdyosu. */
  mainRole: 'ai' | 'media';
  installedFiles: string[];
  installedLoras: string[];
  installedPresetIds: MediaStudioPresetId[];
  fastLoraInstalledPresetIds: MediaStudioPresetId[];
  downloads: MediaStudioDownloadJob[];
  activeJob: MediaStudioGenerationJob | null;
  recentJobs: MediaStudioGenerationJob[];
  outputDir: string;
  updatedAt: number;
}

export interface BootstrapMediaStudioOptions {
  workspace?: string;
  spawnDedicatedGpu?: ColabGpuTier;
  pauseAiIfNeeded?: boolean;
  version?: string;
  localPort?: number;
  remotePort?: number;
}

export interface DownloadPresetOptions {
  presetId: MediaStudioPresetId;
  includeFastLora?: boolean;
  workspace?: string;
}

export interface DownloadCustomLoraOptions {
  url: string;
  filename?: string;
  workspace?: string;
}

export interface DownloadFileTask {
  source: 'hf' | 'url';
  repo?: string;
  remotePath?: string;
  url?: string;
  targetSubdir: MediaStudioModelSubdir;
  localName: string;
  sizeBytesHint?: number;
}

export interface RemoteInspectPayload {
  comfyRunning: boolean;
  comfyPid: number | null;
  comfyVersion: string | null;
  freeDiskGb: number | null;
  totalDiskGb: number | null;
  gpuName: string | null;
  vramTotalGb: number | null;
  vramUsedGb: number | null;
  installedFiles: string[];
  installedLoras: string[];
  downloads: MediaStudioDownloadJob[];
}

export const STUDIO_DOWNLOAD_STATE_DIR = '/content/.sovra-studio-dl';

const LIGHTWEIGHT_COMFY_PACKAGES = [
  'huggingface_hub',
  'av',
  'einops',
  'safetensors',
  'aiohttp',
  'pyyaml',
  'pillow',
  'scipy',
  'tqdm',
  'psutil',
  'kornia',
  'spandrel',
  'comfyui-frontend-package',
  'comfyui-workflow-templates',
  'torchsde',
  'alembic',
  'SQLAlchemy',
  'pydantic-settings',
] as const;

const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_LORA_FILE_RE = /^[A-Za-z0-9._-]+$/;

function sanitizeJobId(jobId: string): string {
  const cleaned = jobId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  if (!cleaned || !SAFE_JOB_ID_RE.test(cleaned)) {
    throw new Error(`Geçersiz indirme iş kimliği: ${jobId}`);
  }
  return cleaned;
}

export function validateCustomLoraUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Geçerli bir LoRA indirme adresi (https://...) girin.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Güvenlik gereği yalnızca HTTPS adreslerinden LoRA indirilebilir.');
  }
  return parsed;
}

export function sanitizeLoraFilename(rawName: string | undefined, sourceUrl: URL): string {
  const urlBase = decodeURIComponent(sourceUrl.pathname.split('/').pop() ?? '').trim();
  const candidate = (rawName?.trim() || urlBase || 'custom-lora.safetensors')
    .replace(/^.*[/\\]/, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  if (!candidate) {
    throw new Error('LoRA dosya adı geçersiz.');
  }
  const withExt = candidate.toLowerCase().endsWith('.safetensors')
    ? candidate
    : `${candidate.replace(/\.[^.]+$/, '')}.safetensors`;
  if (!SAFE_LORA_FILE_RE.test(withExt) || withExt.includes('..')) {
    throw new Error(`Güvensiz LoRA dosya adı: ${withExt}`);
  }
  return withExt;
}

/**
 * Colab Linux + Blackwell sm_120 (torch 2.14.1+cu130) güvenli ComfyUI v0.48.0 kurulum betiği.
 * Mevcut PyTorch kurulumuna kesinlikle dokunmaz ve xformers kurmaz.
 */
export function buildComfyBootstrapScript(options?: {
  version?: string;
  port?: number;
}): string {
  const version = (options?.version ?? COMFYUI_TARGET_VERSION).trim();
  const port = Math.max(1024, Math.min(65535, Math.round(options?.port ?? COMFYUI_REMOTE_PORT)));
  const pkgListJson = JSON.stringify(LIGHTWEIGHT_COMFY_PACKAGES);

  return [
    'set -euo pipefail',
    `COMFY_DIR=${shellQuote(COMFYUI_REMOTE_DIR)}`,
    `TARGET_VER=${shellQuote(version)}`,
    `COMFY_PORT=${port}`,
    `REPO_URL=${shellQuote(COMFYUI_REPO_URL)}`,
    '',
    'if [ ! -d "$COMFY_DIR/.git" ]; then',
    '  git clone --depth 1 --branch "$TARGET_VER" "$REPO_URL" "$COMFY_DIR"',
    'else',
    '  CURRENT_TAG=$(git -C "$COMFY_DIR" describe --tags --exact-match 2>/dev/null || true)',
    '  if [ "$CURRENT_TAG" != "$TARGET_VER" ]; then',
    '    git -C "$COMFY_DIR" fetch --tags --depth 1 origin "$TARGET_VER" || git -C "$COMFY_DIR" fetch --tags origin',
    '    git -C "$COMFY_DIR" checkout -q "$TARGET_VER"',
    '  fi',
    'fi',
    '',
    'mkdir -p "$COMFY_DIR/models/diffusion_models" "$COMFY_DIR/models/text_encoders" "$COMFY_DIR/models/vae" "$COMFY_DIR/models/loras" /content/.sovra-studio-dl',
    '',
    // torch, torchvision, torchaudio, triton sürümlerini sabitle ve xformers/torch kurulumunu engelle.
    'python3 - "$COMFY_DIR/requirements.txt" <<\'PYEOF\'',
    'import importlib.metadata as md',
    'import re, subprocess, sys',
    'from pathlib import Path',
    '',
    'FORBIDDEN_RE = re.compile(r"^\\s*(torch|torchvision|torchaudio|xformers|triton)(?:[\\s<>=!~;\\[]|$)", re.IGNORECASE)',
    'PIN_PKGS = ("torch", "torchvision", "torchaudio", "triton")',
    'pinned = []',
    'for pkg in PIN_PKGS:',
    '    try:',
    '        ver = md.version(pkg)',
    '    except md.PackageNotFoundError:',
    '        continue',
    '    pinned.append(f"{pkg}=={ver}")',
    'constraints_file = Path("/tmp/comfyui-torch-constraints.txt")',
    'constraints_file.write_text("\\n".join(pinned) + ("\\n" if pinned else ""), encoding="utf-8")',
    '',
    'req_path = Path(sys.argv[1])',
    'safe_reqs = []',
    'if req_path.exists():',
    '    for line in req_path.read_text(encoding="utf-8", errors="ignore").splitlines():',
    '        stripped = line.strip()',
    '        if not stripped or stripped.startswith("#"):',
    '            continue',
    '        if FORBIDDEN_RE.match(stripped):',
    '            continue',
    '        safe_reqs.append(stripped)',
    '',
    `extra_pkgs = ${pkgListJson}`,
    'def normalize_pkg(spec: str) -> str:',
    '    name = re.split(r"[<>=!~;\\s\\[]", spec.strip(), maxsplit=1)[0]',
    '    return re.sub(r"[-_.]+", "-", name).lower()',
    '',
    'installed = set()',
    'for dist in md.distributions():',
    '    name = dist.metadata.get("Name")',
    '    if name:',
    '        installed.add(re.sub(r"[-_.]+", "-", name).lower())',
    '',
    'missing = []',
    'seen = set()',
    'for spec in safe_reqs + list(extra_pkgs):',
    '    if FORBIDDEN_RE.match(spec):',
    '        continue',
    '    key = normalize_pkg(spec)',
    '    if not key or key in seen or key in installed:',
    '        continue',
    '    seen.add(key)',
    '    missing.append(spec)',
    '',
    'filtered_file = Path("/tmp/comfyui-safe-requirements.txt")',
    'filtered_file.write_text("\\n".join(missing) + ("\\n" if missing else ""), encoding="utf-8")',
    'if missing:',
    '    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-c", str(constraints_file), "-r", str(filtered_file)], check=True)',
    'PYEOF',
    '',
    'if ! curl -fsS --max-time 2 "http://127.0.0.1:${COMFY_PORT}/system_stats" >/dev/null 2>&1; then',
    '  cd "$COMFY_DIR"',
    '  nohup python3 main.py --listen 127.0.0.1 --port "${COMFY_PORT}" --use-pytorch-cross-attention --disable-auto-launch > /content/comfyui.log 2>&1 < /dev/null &',
    '  echo $! > /content/comfyui.pid',
    '  READY=0',
    '  for _ in $(seq 1 45); do',
    '    if curl -fsS --max-time 2 "http://127.0.0.1:${COMFY_PORT}/system_stats" >/dev/null 2>&1; then',
    '      READY=1',
    '      break',
    '    fi',
    '    sleep 1',
    '  done',
    '  if [ "$READY" -ne 1 ]; then',
    '    echo "COMFY_BOOT_FAILED" >&2',
    '    tail -n 60 /content/comfyui.log >&2 || true',
    '    exit 1',
    '  fi',
    'fi',
    'echo "COMFY_READY"',
  ].join('\n');
}

/**
 * Arka planda çalışan, ilerlemeyi /content/.sovra-studio-dl/<jobId>.json dosyasına atomik
 * yazan model / LoRA indirme betiği üretir.
 */
export function buildModelDownloadScript(
  jobId: string,
  files: DownloadFileTask[],
  meta: {
    kind?: 'preset' | 'custom_lora';
    presetId?: MediaStudioPresetId;
    label?: string;
  } = {}
): string {
  const safeId = sanitizeJobId(jobId);
  const payload = JSON.stringify({
    id: safeId,
    kind: meta.kind ?? 'preset',
    presetId: meta.presetId,
    label: meta.label ?? safeId,
    comfyDir: COMFYUI_REMOTE_DIR,
    stateDir: STUDIO_DOWNLOAD_STATE_DIR,
    files,
  });

  const pyScriptPath = `${STUDIO_DOWNLOAD_STATE_DIR}/${safeId}.py`;
  const pyLogPath = `${STUDIO_DOWNLOAD_STATE_DIR}/${safeId}.log`;

  return [
    'set -euo pipefail',
    `mkdir -p ${shellQuote(STUDIO_DOWNLOAD_STATE_DIR)}`,
    `cat <<'PYEOF' > ${shellQuote(pyScriptPath)}`,
    'import json, os, shutil, sys, tempfile, threading, time, urllib.request',
    'from pathlib import Path',
    '',
    `SPEC = json.loads(${JSON.stringify(payload)})`,
    'STATE_DIR = Path(SPEC["stateDir"])',
    'STATE_DIR.mkdir(parents=True, exist_ok=True)',
    'STATE_PATH = STATE_DIR / f"{SPEC[\'id\']}.json"',
    'COMFY_MODELS = Path(SPEC["comfyDir"]) / "models"',
    'STARTED_AT = int(time.time() * 1000)',
    '',
    'total_bytes = sum(int(item.get("sizeBytesHint") or 0) for item in SPEC["files"])',
    'completed_bytes = 0',
    '',
    'def write_state(status, downloaded_bytes, current_file=None, error=None):',
    '    effective_total = max(total_bytes, downloaded_bytes) if total_bytes > 0 else downloaded_bytes',
    '    if status == "completed":',
    '        pct = 100',
    '    elif effective_total > 0:',
    '        pct = min(99, max(0, int((downloaded_bytes / effective_total) * 100)))',
    '    else:',
    '        pct = 0',
    '    doc = {',
    '        "id": SPEC["id"],',
    '        "kind": SPEC["kind"],',
    '        "presetId": SPEC.get("presetId"),',
    '        "label": SPEC["label"],',
    '        "status": status,',
    '        "progressPct": pct,',
    '        "downloadedBytes": int(downloaded_bytes),',
    '        "totalBytes": int(effective_total),',
    '        "currentFile": current_file,',
    '        "error": error,',
    '        "startedAt": STARTED_AT,',
    '        "updatedAt": int(time.time() * 1000),',
    '    }',
    '    tmp = STATE_DIR / f".{SPEC[\'id\']}.{os.getpid()}.tmp"',
    '    tmp.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")',
    '    os.replace(tmp, STATE_PATH)',
    '',
    'def dir_size(root: Path) -> int:',
    '    total = 0',
    '    if not root.exists():',
    '        return 0',
    '    for p in root.rglob("*"):',
    '        if p.is_file():',
    '            try:',
    '                total += p.stat().st_size',
    '            except OSError:',
    '                pass',
    '    return total',
    '',
    'def download_url(url: str, dest: Path, label_name: str, base_bytes: int) -> int:',
    '    part = dest.with_suffix(dest.suffix + ".part")',
    '    req = urllib.request.Request(url, headers={"User-Agent": "Sovra-Media-Studio/1.0"})',
    '    got = 0',
    '    last_emit = 0.0',
    '    with urllib.request.urlopen(req, timeout=120) as resp, open(part, "wb") as fh:',
    '        cl = resp.headers.get("Content-Length")',
    '        if cl and cl.isdigit():',
    '            global total_bytes',
    '            if total_bytes < base_bytes + int(cl):',
    '                total_bytes = base_bytes + int(cl)',
    '        while True:',
    '            chunk = resp.read(1024 * 1024)',
    '            if not chunk:',
    '                break',
    '            fh.write(chunk)',
    '            got += len(chunk)',
    '            now = time.time()',
    '            if now - last_emit >= 1.0:',
    '                write_state("downloading", base_bytes + got, label_name, None)',
    '                last_emit = now',
    '    if not part.exists() or part.stat().st_size <= 0:',
    '        part.unlink(missing_ok=True)',
    '        raise RuntimeError(f"İndirilen dosya boş: {label_name}")',
    '    os.replace(part, dest)',
    '    return dest.stat().st_size',
    '',
    'def download_hf(repo: str, remote_path: str, dest: Path, label_name: str, base_bytes: int) -> int:',
    '    from huggingface_hub import hf_hub_download',
    '    tmp_dir = Path(tempfile.mkdtemp(prefix="sovra-hf-", dir=str(dest.parent)))',
    '    stop_ev = threading.Event()',
    '    def monitor():',
    '        while not stop_ev.wait(1.5):',
    '            cur = dir_size(tmp_dir)',
    '            write_state("downloading", base_bytes + cur, label_name, None)',
    '    t = threading.Thread(target=monitor, daemon=True)',
    '    t.start()',
    '    try:',
    '        downloaded = Path(hf_hub_download(repo_id=repo, filename=remote_path, local_dir=str(tmp_dir)))',
    '        if not downloaded.exists() or downloaded.stat().st_size <= 0:',
    '            raise RuntimeError(f"HuggingFace dosyası doğrulanamadı: {label_name}")',
    '        size = downloaded.stat().st_size',
    '        os.replace(downloaded, dest)',
    '        return size',
    '    finally:',
    '        stop_ev.set()',
    '        t.join(timeout=2.0)',
    '        shutil.rmtree(tmp_dir, ignore_errors=True)',
    '',
    'try:',
    '    write_state("downloading", 0, SPEC["files"][0]["localName"] if SPEC["files"] else None, None)',
    '    for item in SPEC["files"]:',
    '        subdir = COMFY_MODELS / item["targetSubdir"]',
    '        subdir.mkdir(parents=True, exist_ok=True)',
    '        dest = subdir / item["localName"]',
    '        if dest.exists() and dest.stat().st_size > 0:',
    '            completed_bytes += dest.stat().st_size',
    '            write_state("downloading", completed_bytes, item["localName"], None)',
    '            continue',
    '        write_state("downloading", completed_bytes, item["localName"], None)',
    '        if item["source"] == "hf":',
    '            size = download_hf(item["repo"], item["remotePath"], dest, item["localName"], completed_bytes)',
    '        else:',
    '            size = download_url(item["url"], dest, item["localName"], completed_bytes)',
    '        completed_bytes += size',
    '        write_state("downloading", completed_bytes, item["localName"], None)',
    '    write_state("completed", completed_bytes, None, None)',
    'except Exception as exc:',
    '    write_state("failed", completed_bytes, None, str(exc))',
    '    sys.exit(1)',
    'PYEOF',
    `nohup python3 ${shellQuote(pyScriptPath)} > ${shellQuote(pyLogPath)} 2>&1 < /dev/null &`,
    'echo $!',
  ].join('\n');
}

/**
 * Tek seferlik hızlı uzak durum sorgusu: ComfyUI sağlığı, disk, VRAM, kurulu modeller ve
 * aktif/tamamlanan indirme işlerini JSON olarak döndürür.
 */
export function buildRemoteInspectScript(options?: { port?: number }): string {
  const port = Math.max(1024, Math.min(65535, Math.round(options?.port ?? COMFYUI_REMOTE_PORT)));
  return [
    'python3 - <<\'PYEOF\'',
    'import json, os, shutil, subprocess, urllib.request',
    'from pathlib import Path',
    '',
    `PORT = ${port}`,
    `COMFY_DIR = Path(${JSON.stringify(COMFYUI_REMOTE_DIR)})`,
    `DL_DIR = Path(${JSON.stringify(STUDIO_DOWNLOAD_STATE_DIR)})`,
    '',
    'comfy_running = False',
    'comfy_version = None',
    'try:',
    '    with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/system_stats", timeout=2) as r:',
    '        if r.status == 200:',
    '            comfy_running = True',
    '            data = json.loads(r.read().decode("utf-8", errors="ignore"))',
    '            comfy_version = (data.get("system") or {}).get("comfyui_version")',
    'except Exception:',
    '    pass',
    '',
    'comfy_pid = None',
    'pid_file = Path("/content/comfyui.pid")',
    'if pid_file.exists():',
    '    try:',
    '        val = int(pid_file.read_text().strip())',
    '        os.kill(val, 0)',
    '        comfy_pid = val',
    '    except Exception:',
    '        comfy_pid = None',
    '',
    'free_disk_gb = None',
    'total_disk_gb = None',
    'try:',
    '    du = shutil.disk_usage("/content")',
    '    free_disk_gb = round(du.free / (1024 ** 3), 2)',
    '    total_disk_gb = round(du.total / (1024 ** 3), 2)',
    'except Exception:',
    '    pass',
    '',
    'gpu_name = None',
    'vram_total_gb = None',
    'vram_used_gb = None',
    'try:',
    '    out = subprocess.check_output(',
    '        ["nvidia-smi", "--query-gpu=name,memory.total,memory.used", "--format=csv,noheader,nounits"],',
    '        stderr=subprocess.DEVNULL,',
    '        timeout=3,',
    '        text=True,',
    '    ).strip()',
    '    first = out.splitlines()[0] if out else ""',
    '    parts = [p.strip() for p in first.split(",")]',
    '    if len(parts) >= 3:',
    '        gpu_name = parts[0] or None',
    '        vram_total_gb = round(float(parts[1]) / 1024.0, 2)',
    '        vram_used_gb = round(float(parts[2]) / 1024.0, 2)',
    'except Exception:',
    '    pass',
    '',
    'installed_files = []',
    'installed_loras = []',
    'for sub in ("diffusion_models", "text_encoders", "vae", "loras"):',
    '    d = COMFY_DIR / "models" / sub',
    '    if not d.exists():',
    '        continue',
    '    for p in sorted(d.iterdir()):',
    '        if not p.is_file():',
    '            continue',
    '        if p.name.endswith(".part") or p.name.endswith(".tmp") or p.name.startswith("."):',
    '            continue',
    '        try:',
    '            if p.stat().st_size <= 0:',
    '                continue',
    '        except OSError:',
    '            continue',
    '        installed_files.append(f"{sub}/{p.name}")',
    '        if sub == "loras":',
    '            installed_loras.append(p.name)',
    '',
    'downloads = []',
    'if DL_DIR.exists():',
    '    for p in sorted(DL_DIR.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True)[:20]:',
    '        try:',
    '            downloads.append(json.loads(p.read_text(encoding="utf-8")))',
    '        except Exception:',
    '            pass',
    '',
    'print(json.dumps({',
    '    "comfyRunning": comfy_running,',
    '    "comfyPid": comfy_pid,',
    '    "comfyVersion": comfy_version,',
    '    "freeDiskGb": free_disk_gb,',
    '    "totalDiskGb": total_disk_gb,',
    '    "gpuName": gpu_name,',
    '    "vramTotalGb": vram_total_gb,',
    '    "vramUsedGb": vram_used_gb,',
    '    "installedFiles": installed_files,',
    '    "installedLoras": installed_loras,',
    '    "downloads": downloads,',
    '}, ensure_ascii=False))',
    'PYEOF',
  ].join('\n');
}

interface ResolvedStudioTarget {
  workspaceId: string;
  session: string;
  colabBin: string;
  kind: 'main' | 'work';
  aiRunning: boolean;
  gpuName: string | null;
  vramTotalGb: number | null;
  vramUsedGb: number | null;
}

type StudioStatusListener = (status: MediaStudioStatus) => void;

const MAX_RECENT_JOBS = 30;
const DISK_SAFETY_MARGIN_GB = 2;

function roundGb(mb: number | null | undefined): number | null {
  if (typeof mb !== 'number' || !Number.isFinite(mb) || mb <= 0) return null;
  return Math.round((mb / 1024) * 10) / 10;
}

function parseInspectJson(stdout: string): RemoteInspectPayload | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const candidate = line.trim();
    if (!candidate.startsWith('{') || !candidate.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(candidate) as Partial<RemoteInspectPayload>;
      return {
        comfyRunning: Boolean(parsed.comfyRunning),
        comfyPid: typeof parsed.comfyPid === 'number' ? parsed.comfyPid : null,
        comfyVersion: typeof parsed.comfyVersion === 'string' ? parsed.comfyVersion : null,
        freeDiskGb: typeof parsed.freeDiskGb === 'number' ? parsed.freeDiskGb : null,
        totalDiskGb: typeof parsed.totalDiskGb === 'number' ? parsed.totalDiskGb : null,
        gpuName: typeof parsed.gpuName === 'string' ? parsed.gpuName : null,
        vramTotalGb: typeof parsed.vramTotalGb === 'number' ? parsed.vramTotalGb : null,
        vramUsedGb: typeof parsed.vramUsedGb === 'number' ? parsed.vramUsedGb : null,
        installedFiles: Array.isArray(parsed.installedFiles)
          ? parsed.installedFiles.filter((f): f is string => typeof f === 'string')
          : [],
        installedLoras: Array.isArray(parsed.installedLoras)
          ? parsed.installedLoras.filter((f): f is string => typeof f === 'string')
          : [],
        downloads: Array.isArray(parsed.downloads)
          ? (parsed.downloads as MediaStudioDownloadJob[])
          : [],
      };
    } catch {
      // Sonraki satırı dene.
    }
  }
  return null;
}

function sanitizeOutputFilename(original: string, jobId: string): string {
  const clean = original.replace(/^.*[/\\]/, '').replace(/[^A-Za-z0-9._-]/g, '_');
  const ext = extname(clean) || '.png';
  const base = clean.slice(0, Math.max(1, clean.length - ext.length)).slice(0, 48);
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `${stamp}_${jobId.slice(0, 8)}_${base}${ext}`;
}

export const MAIN_MACHINE_NOT_MEDIA_MESSAGE =
  "Ana Colab makinesi sohbet yapay zekâsına ayrılmış. Görsel ve video için önce makineyi Medya Stüdyosu'na ata (sohbet modelinin dosyaları silinir) ya da ayrı bir G4 aç.";

/**
 * Sohbet yapay zekâsı ile görsel/video üretimi aynı makinede birlikte çalışmaz: ana makine
 * yalnız Medya Stüdyosu'na atanmışsa stüdyo kurulur, model iner ya da üretim yapılır.
 */
function assertMainUsableForMedia(target: { kind: 'main' | 'work' }): void {
  if (target.kind === 'main' && !isColabMainAssignedToMedia()) {
    throw new Error(MAIN_MACHINE_NOT_MEDIA_MESSAGE);
  }
}

export class ColabMediaStudioManager {
  private readonly clientId = `sovra-studio-${randomUUID().slice(0, 8)}`;
  private readonly listeners = new Set<StudioStatusListener>();
  private selectedWorkspace: string | null = null;
  private localPort = COMFYUI_LOCAL_PORT;
  private remotePort = COMFYUI_REMOTE_PORT;
  private activeForward: { colabBin: string; session: string; spec: string } | null = null;
  private activeJob: MediaStudioGenerationJob | null = null;
  private recentJobs: MediaStudioGenerationJob[] = [];
  private cancelRequestedJobId: string | null = null;
  private transientPhase: { phase: MediaStudioPhase; stageLabel: string; error: string | null } | null =
    null;
  private lastStatus: MediaStudioStatus | null = null;

  getComfyUrl(): string {
    return `http://127.0.0.1:${this.localPort}`;
  }

  subscribe(listener: StudioStatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(status: MediaStudioStatus): MediaStudioStatus {
    this.lastStatus = status;
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch {
        // Dinleyici hatası motor akışını bozmamalı.
      }
    }
    return status;
  }

  private listWorkspaceOptions(): MediaStudioWorkspaceOption[] {
    const options: MediaStudioWorkspaceOption[] = [];
    const main = getColabQwenStatus();
    if (main.activeSession) {
      const mainSession = getMainColabSession();
      const aiRunning = main.aiStatus === 'running' || main.serverHealthy;
      options.push({
        id: 'main',
        session: mainSession,
        kind: 'main',
        label: `Ana Makine · ${main.machine ?? main.hardware?.gpuShort ?? 'GPU'}${aiRunning ? ' (AI Açık)' : ''}`,
        machine: main.machine,
        active: true,
        aiRunning,
        gpuName: main.hardware?.gpuName ?? null,
        vramTotalGb: roundGb(main.hardware?.vramTotalMb),
        vramUsedGb: roundGb(main.hardware?.vramUsedMb),
      });
    }

    for (const slot of listColabWorkSlots()) {
      if (!slot.active) continue;
      options.push({
        id: slot.id,
        session: slot.session,
        kind: 'work',
        label: `${colabWorkSlotLabel(slot)} (${slot.id})`,
        machine: slot.machine,
        active: true,
        aiRunning: false,
        gpuName: slot.hardware?.gpuName ?? null,
        vramTotalGb: roundGb(slot.hardware?.vramTotalMb),
        vramUsedGb: roundGb(slot.hardware?.vramUsedMb),
      });
    }
    return options;
  }

  private resolveTarget(workspace?: string): ResolvedStudioTarget | null {
    const requested = workspace?.trim() || this.selectedWorkspace || undefined;
    const main = getColabQwenStatus();
    const mainSession = getMainColabSession();
    const mainAiRunning = main.aiStatus === 'running' || main.serverHealthy;

    if (requested) {
      const ref = resolveColabWorkspaceRef(requested);
      if (ref?.kind === 'main') {
        return {
          workspaceId: 'main',
          session: ref.session,
          colabBin: mainColabBinary(),
          kind: 'main',
          aiRunning: mainAiRunning,
          gpuName: main.hardware?.gpuName ?? null,
          vramTotalGb: roundGb(main.hardware?.vramTotalMb),
          vramUsedGb: roundGb(main.hardware?.vramUsedMb),
        };
      }
      if (ref?.kind === 'work') {
        const compute = resolveColabComputeTarget(ref.slot.session);
        return {
          workspaceId: ref.slot.id,
          session: compute.session,
          colabBin: compute.colabBin,
          kind: 'work',
          aiRunning: false,
          gpuName: ref.slot.hardware?.gpuName ?? null,
          vramTotalGb: roundGb(ref.slot.hardware?.vramTotalMb),
          vramUsedGb: roundGb(ref.slot.hardware?.vramUsedMb),
        };
      }
    }

    const activeWork = listColabWorkSlots().filter((s) => s.active);
    if (activeWork.length > 0) {
      // Yüksek VRAM'li çalışma makinesini (G4/A100) tercih et; yoksa ilkini seç.
      const preferred =
        [...activeWork].sort(
          (a, b) => (b.hardware?.vramTotalMb ?? 0) - (a.hardware?.vramTotalMb ?? 0)
        )[0] ?? activeWork[0]!;
      const compute = resolveColabComputeTarget(preferred.session);
      return {
        workspaceId: preferred.id,
        session: compute.session,
        colabBin: compute.colabBin,
        kind: 'work',
        aiRunning: false,
        gpuName: preferred.hardware?.gpuName ?? null,
        vramTotalGb: roundGb(preferred.hardware?.vramTotalMb),
        vramUsedGb: roundGb(preferred.hardware?.vramUsedMb),
      };
    }

    if (main.activeSession) {
      return {
        workspaceId: 'main',
        session: mainSession,
        colabBin: mainColabBinary(),
        kind: 'main',
        aiRunning: mainAiRunning,
        gpuName: main.hardware?.gpuName ?? null,
        vramTotalGb: roundGb(main.hardware?.vramTotalMb),
        vramUsedGb: roundGb(main.hardware?.vramUsedMb),
      };
    }

    return null;
  }

  private isForwardBoundToTarget(target: ResolvedStudioTarget): boolean {
    return (
      this.activeForward !== null &&
      this.activeForward.session === target.session &&
      this.activeForward.colabBin === target.colabBin
    );
  }

  private async ensureForwardOpen(target: ResolvedStudioTarget): Promise<boolean> {
    const spec = `127.0.0.1:${this.localPort}:127.0.0.1:${this.remotePort}`;
    if (
      this.activeForward &&
      (this.activeForward.session !== target.session ||
        this.activeForward.colabBin !== target.colabBin ||
        this.activeForward.spec !== spec)
    ) {
      await cancelColabSshForward(
        this.activeForward.colabBin,
        this.activeForward.session,
        this.activeForward.spec
      ).catch(() => undefined);
      this.activeForward = null;
    }

    const masterOk = await ensureColabSshMaster(target.colabBin, target.session).catch(() => false);
    if (!masterOk) return false;
    const fwd = await addColabSshForward(target.colabBin, target.session, spec);
    if (!fwd.ok) return false;
    this.activeForward = { colabBin: target.colabBin, session: target.session, spec };
    return true;
  }

  private async inspectRemote(target: ResolvedStudioTarget): Promise<RemoteInspectPayload | null> {
    const script = buildRemoteInspectScript({ port: this.remotePort });
    const res = await runColabSshCommand(target.colabBin, target.session, [script], {
      timeoutMs: 20_000,
    }).catch(() => ({ stdout: '', stderr: '', code: 1 }));
    if (res.code !== 0) return null;
    return parseInspectJson(res.stdout);
  }

  private buildStatusSnapshot(
    target: ResolvedStudioTarget | null,
    inspect: RemoteInspectPayload | null,
    tunnelOk: boolean,
    localVersion?: string | null
  ): MediaStudioStatus {
    const workspaces = this.listWorkspaceOptions();
    const installedFiles = inspect?.installedFiles ?? [];
    const installedLoras = inspect?.installedLoras ?? [];
    const downloads = inspect?.downloads ?? [];

    const installedPresetIds = MEDIA_STUDIO_PRESETS.filter((preset) =>
      isPresetInstalled(preset, installedFiles)
    ).map((preset) => preset.id);
    const fastLoraInstalledPresetIds = MEDIA_STUDIO_PRESETS.filter((preset) =>
      isFastLoraInstalled(preset, installedFiles)
    ).map((preset) => preset.id);

    const vramTotalGb = inspect?.vramTotalGb ?? target?.vramTotalGb ?? null;
    const vramUsedGb = inspect?.vramUsedGb ?? target?.vramUsedGb ?? null;
    const vramFreeGb =
      vramTotalGb !== null && vramUsedGb !== null
        ? Math.max(0, Math.round((vramTotalGb - vramUsedGb) * 10) / 10)
        : null;

    const comfyRunning = inspect !== null ? Boolean(inspect.comfyRunning) : tunnelOk;
    const effectiveTunnelOpen = comfyRunning && tunnelOk;
    const hasActiveDownload = downloads.some(
      (dl) => dl.status === 'queued' || dl.status === 'downloading'
    );
    const activeJobRunning =
      this.activeJob !== null &&
      (this.activeJob.status === 'queued' ||
        this.activeJob.status === 'uploading' ||
        this.activeJob.status === 'running' ||
        this.activeJob.status === 'downloading_output');

    let phase: MediaStudioPhase = 'idle';
    let stageLabel = target
      ? comfyRunning
        ? effectiveTunnelOpen
          ? 'ComfyUI hazır'
          : 'ComfyUI çalışıyor (tünel bekleniyor)'
        : 'ComfyUI henüz başlatılmadı'
      : 'Açık Colab GPU makinesi yok';
    let error: string | null = null;

    if (this.transientPhase) {
      phase = this.transientPhase.phase;
      stageLabel = this.transientPhase.stageLabel;
      error = this.transientPhase.error;
    } else if (activeJobRunning && this.activeJob) {
      phase = 'generating';
      stageLabel = this.activeJob.stageLabel;
    } else if (hasActiveDownload) {
      const currentDl = downloads.find(
        (dl) => dl.status === 'downloading' || dl.status === 'queued'
      );
      phase = 'downloading';
      stageLabel = currentDl
        ? `${currentDl.label} indiriliyor (%${currentDl.progressPct})`
        : 'Model indiriliyor...';
    } else if (comfyRunning && effectiveTunnelOpen) {
      phase = 'ready';
      stageLabel = 'Medya Stüdyosu hazır';
    }

    return {
      phase,
      stageLabel,
      error,
      workspace: target?.workspaceId ?? null,
      session: target?.session ?? null,
      workspaces,
      comfyRunning,
      comfyVersion: inspect?.comfyVersion ?? (effectiveTunnelOpen ? (localVersion ?? null) : null),
      comfyUrl: this.getComfyUrl(),
      tunnelOpen: effectiveTunnelOpen,
      gpuName: inspect?.gpuName ?? target?.gpuName ?? null,
      vramTotalGb,
      vramUsedGb,
      vramFreeGb,
      freeDiskGb: inspect?.freeDiskGb ?? null,
      totalDiskGb: inspect?.totalDiskGb ?? null,
      aiRunningOnTarget: Boolean(target?.aiRunning),
      mainRole: isColabMainAssignedToMedia() ? 'media' : 'ai',
      installedFiles,
      installedLoras,
      installedPresetIds,
      fastLoraInstalledPresetIds,
      downloads,
      activeJob: this.activeJob ? { ...this.activeJob } : null,
      recentJobs: this.recentJobs.map((job) => ({ ...job })),
      outputDir: getMediaStudioOutputDir(),
      updatedAt: Date.now(),
    };
  }

  async getStatus(options?: {
    workspace?: string;
    refresh?: boolean;
  }): Promise<MediaStudioStatus> {
    if (options?.workspace) {
      this.selectedWorkspace = options.workspace.trim() || null;
    }
    const target = this.resolveTarget(options?.workspace);
    const targetWorkspaceId = target?.workspaceId ?? null;
    const targetSession = target?.session ?? null;

    if (
      !options?.refresh &&
      this.lastStatus &&
      this.lastStatus.workspace === targetWorkspaceId &&
      this.lastStatus.session === targetSession &&
      Date.now() - this.lastStatus.updatedAt < 1_500
    ) {
      return this.lastStatus;
    }
    if (!target) {
      return this.emit(this.buildStatusSnapshot(null, null, false, null));
    }

    const forwardMatchesTarget = this.isForwardBoundToTarget(target);
    const [inspect, health] = await Promise.all([
      this.inspectRemote(target),
      forwardMatchesTarget
        ? checkComfyHealth(this.getComfyUrl(), 1_500)
        : Promise.resolve({ ok: false } as const),
    ]);
    this.inferMainRoleFromMachine(target, inspect);

    return this.emit(
      this.buildStatusSnapshot(
        target,
        inspect,
        forwardMatchesTarget && health.ok,
        forwardMatchesTarget && health.ok ? (health.version ?? null) : null
      )
    );
  }

  /**
   * Ana makine stüdyo dosyalarını taşıyor ama görevi hâlâ "sohbet" görünüyorsa (ör. uygulama
   * güncellemesinden önce elle kurulduysa) görevi Medya Stüdyosu olarak işaretler. Böylece
   * sohbet modeli kendiliğinden açılıp stüdyo dosyalarını silmez.
   */
  private inferMainRoleFromMachine(
    target: ResolvedStudioTarget,
    inspect: RemoteInspectPayload | null
  ): void {
    if (target.kind !== 'main' || !inspect) return;
    if (isColabMainAssignedToMedia()) return;
    const hasMediaFiles = inspect.comfyRunning || inspect.installedFiles.length > 0;
    if (!hasMediaFiles || target.aiRunning) return;
    const main = getColabQwenStatus();
    if (!main.activeSession || main.aiStatus === 'running' || isColabAiStartingPhase(main.phase)) {
      return;
    }
    markColabMainAssignedToMedia();
  }

  /**
   * Ana makineyi Medya Stüdyosu'na atar: sohbet modeli durdurulup silinir, ardından arka
   * planda ComfyUI kurulur ve istenen model iner. Durum, stüdyo durum akışından izlenir.
   */
  async assignMainMachine(
    options: { presetId?: MediaStudioPresetId; includeFastLora?: boolean } = {}
  ): Promise<MediaStudioStatus> {
    this.transientPhase = {
      phase: 'bootstrapping',
      stageLabel: 'Sohbet modeli siliniyor, makine Medya Stüdyosu’na geçiyor...',
      error: null,
    };
    this.emit(this.buildStatusSnapshot(this.resolveTarget('main'), null, false));
    try {
      await assignColabMainMachineToMedia();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.transientPhase = {
        phase: 'error',
        stageLabel: 'Makine Medya Stüdyosu’na geçirilemedi',
        error: message,
      };
      this.emit(this.buildStatusSnapshot(this.resolveTarget('main'), null, false));
      throw err;
    }
    this.selectedWorkspace = 'main';
    void (async () => {
      try {
        await this.bootstrap({ workspace: 'main' });
        if (options.presetId) {
          await this.downloadPreset({
            presetId: options.presetId,
            workspace: 'main',
            includeFastLora: options.includeFastLora ?? true,
          });
        }
      } catch {
        // Kurulum hatası stüdyo durumunda (transientPhase) gösterilir.
      }
    })();
    return this.buildStatusSnapshot(this.resolveTarget('main'), null, false);
  }

  async bootstrap(options?: BootstrapMediaStudioOptions): Promise<MediaStudioStatus> {
    if (options?.localPort) this.localPort = options.localPort;
    if (options?.remotePort) this.remotePort = options.remotePort;

    try {
      if (options?.spawnDedicatedGpu) {
        this.transientPhase = {
          phase: 'starting_gpu',
          stageLabel: `Medya Stüdyosu için ayrı ${options.spawnDedicatedGpu} makinesi açılıyor...`,
          error: null,
        };
        this.emit(this.buildStatusSnapshot(this.resolveTarget(), null, false));
        const slot = await startColabWorkSlot({
          machine: options.spawnDedicatedGpu,
          add: true,
        });
        if (!slot.active) {
          throw new Error(slot.error || `${options.spawnDedicatedGpu} makinesi açılamadı.`);
        }
        this.selectedWorkspace = slot.id;
      } else if (options?.workspace) {
        this.selectedWorkspace = options.workspace.trim() || null;
      }

      const target = this.resolveTarget(options?.workspace);
      if (!target) {
        throw new Error(
          'Açık Colab GPU makinesi bulunamadı. Önce bir Colab makinesi açın veya ayrı GPU başlatın.'
        );
      }

      assertMainUsableForMedia(target);

      this.transientPhase = {
        phase: 'bootstrapping',
        stageLabel: `ComfyUI ${options?.version ?? COMFYUI_TARGET_VERSION} hazırlanıyor...`,
        error: null,
      };
      this.emit(this.buildStatusSnapshot(target, null, false));

      const script = buildComfyBootstrapScript({
        version: options?.version ?? COMFYUI_TARGET_VERSION,
        port: this.remotePort,
      });
      const bootRes = await runColabSshCommand(target.colabBin, target.session, [script], {
        timeoutMs: 300_000,
      });
      if (bootRes.code !== 0) {
        const detail = (bootRes.stderr || bootRes.stdout).trim().slice(-600);
        throw new Error(`ComfyUI kurulumu başarısız oldu: ${detail || `çıkış kodu ${bootRes.code}`}`);
      }
      recordColabComputeActivity();

      this.transientPhase = {
        phase: 'opening_tunnel',
        stageLabel: 'ComfyUI yerel tüneli açılıyor...',
        error: null,
      };
      this.emit(this.buildStatusSnapshot(target, null, false));

      const fwdOk = await this.ensureForwardOpen(target);
      if (!fwdOk) {
        throw new Error('Colab SSH port yönlendirmesi (18188 -> 8188) açılamadı.');
      }

      let healthy = false;
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline) {
        const h = await checkComfyHealth(this.getComfyUrl(), 2_000);
        if (h.ok) {
          healthy = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 800));
      }
      if (!healthy) {
        throw new Error('ComfyUI tünel üzerinden yanıt vermedi.');
      }

      this.transientPhase = null;
      return await this.getStatus({ workspace: target.workspaceId, refresh: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.transientPhase = {
        phase: 'error',
        stageLabel: 'Medya Stüdyosu başlatılamadı',
        error: message,
      };
      this.emit(this.buildStatusSnapshot(this.resolveTarget(options?.workspace), null, false));
      throw err;
    }
  }

  async stopServer(options?: { workspace?: string }): Promise<MediaStudioStatus> {
    const target = this.resolveTarget(options?.workspace);
    this.transientPhase = {
      phase: 'stopping',
      stageLabel: 'ComfyUI sunucusu durduruluyor...',
      error: null,
    };
    this.emit(this.buildStatusSnapshot(target, null, false));

    try {
      if (target) {
        await runColabSshCommand(
          target.colabBin,
          target.session,
          [
            'if [ -f /content/comfyui.pid ]; then kill "$(cat /content/comfyui.pid)" 2>/dev/null || true; rm -f /content/comfyui.pid; fi; pkill -f "ComfyUI/main.py" 2>/dev/null || true',
          ],
          { timeoutMs: 20_000 }
        ).catch(() => undefined);
      }
      if (this.activeForward) {
        await cancelColabSshForward(
          this.activeForward.colabBin,
          this.activeForward.session,
          this.activeForward.spec
        ).catch(() => undefined);
        this.activeForward = null;
      }
    } finally {
      this.transientPhase = null;
    }

    return await this.getStatus({ workspace: options?.workspace, refresh: true });
  }

  async toggleAiOnMainWorkspace(action: 'pause' | 'resume'): Promise<MediaStudioStatus> {
    if (action === 'pause') {
      await stopColabAiEngine();
    } else {
      await startColabAiEngine();
    }
    return await this.getStatus({ refresh: true });
  }

  async downloadPreset(options: DownloadPresetOptions): Promise<MediaStudioDownloadJob> {
    const preset = getMediaStudioPreset(options.presetId);
    if (!preset) {
      throw new Error(`Bilinmeyen model paketi: ${options.presetId}`);
    }
    const target = this.resolveTarget(options.workspace);
    if (!target) {
      throw new Error('Model indirmek için önce açık bir Colab makinesi seçin.');
    }
    assertMainUsableForMedia(target);

    const includeFastLora = options.includeFastLora !== false;
    const inspect = await this.inspectRemote(target);
    const installedFiles = inspect?.installedFiles ?? [];
    const missingFiles = preset.files.filter((file) => {
      if (file.optional && !includeFastLora) return false;
      return !isModelFileInstalled(file, installedFiles);
    });

    const now = Date.now();
    if (missingFiles.length === 0) {
      return {
        id: `preset-${preset.id}-ready`,
        kind: 'preset',
        presetId: preset.id,
        label: preset.name,
        status: 'completed',
        progressPct: 100,
        downloadedBytes: 0,
        totalBytes: 0,
        currentFile: null,
        error: null,
        startedAt: now,
        updatedAt: now,
      };
    }

    const neededGb = presetRequiredDiskGb(preset, installedFiles, includeFastLora);
    if (inspect?.freeDiskGb !== null && inspect?.freeDiskGb !== undefined) {
      if (inspect.freeDiskGb < neededGb + DISK_SAFETY_MARGIN_GB) {
        throw new Error(
          `Yetersiz disk alanı: ${preset.name} için yaklaşık ${neededGb.toFixed(1)} GB gerekli (+${DISK_SAFETY_MARGIN_GB} GB pay), ancak makinede ${inspect.freeDiskGb.toFixed(1)} GB boş alan var.`
        );
      }
    }

    const jobId = `dl_${preset.id.replace(/[^a-z0-9]/gi, '_')}_${Date.now().toString(36)}`;
    const tasks: DownloadFileTask[] = missingFiles.map((file) => ({
      source: 'hf',
      repo: file.repo,
      remotePath: file.remotePath,
      targetSubdir: file.targetSubdir,
      localName: file.localName,
      sizeBytesHint: Math.round(file.sizeGb * 1024 * 1024 * 1024),
    }));

    const script = buildModelDownloadScript(jobId, tasks, {
      kind: 'preset',
      presetId: preset.id,
      label: preset.name,
    });
    const res = await runColabSshCommand(target.colabBin, target.session, [script], {
      timeoutMs: 30_000,
    });
    if (res.code !== 0) {
      throw new Error(
        `Model indirme başlatılamadı: ${(res.stderr || res.stdout).trim() || `kod ${res.code}`}`
      );
    }
    recordColabComputeActivity();

    return {
      id: jobId,
      kind: 'preset',
      presetId: preset.id,
      label: preset.name,
      status: 'queued',
      progressPct: 0,
      downloadedBytes: 0,
      totalBytes: tasks.reduce((acc, t) => acc + (t.sizeBytesHint ?? 0), 0),
      currentFile: tasks[0]?.localName ?? null,
      error: null,
      startedAt: now,
      updatedAt: now,
    };
  }

  async deletePreset(options: {
    presetId: MediaStudioPresetId;
    /** Bu paketlerin dosyaları (ör. ardından indirilecek model) silinmez. */
    keepFilesFor?: readonly MediaStudioPresetId[];
    workspace?: string;
  }): Promise<{ deletedFiles: string[]; keptSharedFiles: string[] }> {
    const preset = getMediaStudioPreset(options.presetId);
    if (!preset) {
      throw new Error(`Bilinmeyen model paketi: ${options.presetId}`);
    }
    const target = this.resolveTarget(options.workspace);
    if (!target) {
      throw new Error('Model silmek için açık bir Colab makinesi gereklidir.');
    }

    const inspect = await this.inspectRemote(target);
    const installedFiles = inspect?.installedFiles ?? [];
    const { toDelete, keptSharedFiles } = planPresetFileDeletion(
      preset,
      installedFiles,
      options.keepFilesFor ?? []
    );

    if (toDelete.length > 0) {
      const rmArgs = toDelete
        .map((rel) => shellQuote(`${COMFYUI_REMOTE_DIR}/models/${rel}`))
        .join(' ');
      await runColabSshCommand(target.colabBin, target.session, [`rm -f ${rmArgs}`], {
        timeoutMs: 20_000,
      });
    }

    return { deletedFiles: toDelete, keptSharedFiles };
  }

  async downloadCustomLora(options: DownloadCustomLoraOptions): Promise<MediaStudioDownloadJob> {
    const parsedUrl = validateCustomLoraUrl(options.url);
    const safeFilename = sanitizeLoraFilename(options.filename, parsedUrl);
    const target = this.resolveTarget(options.workspace);
    if (!target) {
      throw new Error('Özel LoRA indirmek için açık bir Colab makinesi gereklidir.');
    }
    assertMainUsableForMedia(target);

    const inspect = await this.inspectRemote(target);
    if (
      inspect?.freeDiskGb !== null &&
      inspect?.freeDiskGb !== undefined &&
      inspect.freeDiskGb < DISK_SAFETY_MARGIN_GB
    ) {
      throw new Error(
        `Yetersiz disk alanı: LoRA indirmek için en az ${DISK_SAFETY_MARGIN_GB} GB boş alan gerekli (mevcut: ${inspect.freeDiskGb.toFixed(1)} GB).`
      );
    }

    const jobId = `lora_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const task: DownloadFileTask = {
      source: 'url',
      url: parsedUrl.toString(),
      targetSubdir: 'loras',
      localName: safeFilename,
    };

    const script = buildModelDownloadScript(jobId, [task], {
      kind: 'custom_lora',
      label: safeFilename,
    });
    const res = await runColabSshCommand(target.colabBin, target.session, [script], {
      timeoutMs: 30_000,
    });
    if (res.code !== 0) {
      throw new Error(
        `LoRA indirme başlatılamadı: ${(res.stderr || res.stdout).trim() || `kod ${res.code}`}`
      );
    }
    recordColabComputeActivity();

    const now = Date.now();
    return {
      id: jobId,
      kind: 'custom_lora',
      label: safeFilename,
      status: 'queued',
      progressPct: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      currentFile: safeFilename,
      error: null,
      startedAt: now,
      updatedAt: now,
    };
  }

  private pushRecentJob(job: MediaStudioGenerationJob): void {
    this.recentJobs = [
      { ...job },
      ...this.recentJobs.filter((existing) => existing.id !== job.id),
    ].slice(0, MAX_RECENT_JOBS);
  }

  async startGeneration(request: MediaStudioGenerateRequest): Promise<MediaStudioGenerationJob> {
    if (
      this.activeJob &&
      (this.activeJob.status === 'queued' ||
        this.activeJob.status === 'uploading' ||
        this.activeJob.status === 'running' ||
        this.activeJob.status === 'downloading_output')
    ) {
      throw new Error('Devam eden bir üretim işi var; önce bitmesini bekleyin veya iptal edin.');
    }

    const preset = getMediaStudioPreset(request.presetId);
    if (!preset) {
      throw new Error(`Bilinmeyen model paketi: ${request.presetId}`);
    }
    if (!preset.supportedModes.includes(request.mode)) {
      throw new Error(`${preset.name} paketi seçilen üretim modunu desteklemiyor.`);
    }

    const target = this.resolveTarget(request.workspace);
    if (!target) {
      throw new Error('Üretim için açık bir Colab makinesi bulunamadı.');
    }

    const forwardMatchesTarget = this.isForwardBoundToTarget(target);
    const [inspect, initialHealth] = await Promise.all([
      this.inspectRemote(target),
      forwardMatchesTarget
        ? checkComfyHealth(this.getComfyUrl(), 2_000)
        : Promise.resolve({ ok: false } as const),
    ]);

    const remoteRunning = inspect !== null ? Boolean(inspect.comfyRunning) : initialHealth.ok;
    if (!remoteRunning) {
      throw new Error('ComfyUI sunucusu çalışmıyor. Önce Medya Stüdyosunu başlatın.');
    }

    let tunnelOk = forwardMatchesTarget && initialHealth.ok;
    if (!tunnelOk) {
      const reopened = await this.ensureForwardOpen(target);
      if (reopened) {
        const recheck = await checkComfyHealth(this.getComfyUrl(), 3_000);
        tunnelOk = recheck.ok;
      }
    }
    if (!tunnelOk) {
      throw new Error('ComfyUI yerel tüneline ulaşılamıyor. Lütfen stüdyoyu yeniden bağlayın.');
    }

    const installedFiles = inspect?.installedFiles ?? [];
    if (inspect && !isPresetInstalled(preset, installedFiles)) {
      throw new Error(
        `${preset.name} paketi bu makinede tam kurulu değil. Önce paketi indirin.`
      );
    }

    const effectiveUseFastLora = Boolean(
      request.useFastLora && (!inspect || isFastLoraInstalled(preset, installedFiles))
    );

    const jobId = `gen_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const now = Date.now();

    // Referans / başlangıç / bitiş görsellerini ComfyUI'ye yükle.
    const uploaded: UploadedStudioImages = {};
    const baseUrl = this.getComfyUrl();

    if (request.mode === 'flux2_edit' && request.referenceImagePaths?.length) {
      const names: string[] = [];
      for (const localPath of request.referenceImagePaths) {
        if (!existsSync(localPath)) {
          throw new Error(`Referans görsel bulunamadı: ${localPath}`);
        }
        names.push(await uploadComfyImage(baseUrl, localPath));
      }
      uploaded.referenceNames = names;
    }

    if (request.startImagePath) {
      if (!existsSync(request.startImagePath)) {
        throw new Error(`Başlangıç görseli bulunamadı: ${request.startImagePath}`);
      }
      uploaded.startName = await uploadComfyImage(baseUrl, request.startImagePath);
    }

    if (request.endImagePath) {
      if (!existsSync(request.endImagePath)) {
        throw new Error(`Bitiş görseli bulunamadı: ${request.endImagePath}`);
      }
      uploaded.endName = await uploadComfyImage(baseUrl, request.endImagePath);
    }

    const { graph, resolved } = buildComfyWorkflow(
      { ...request, useFastLora: effectiveUseFastLora },
      uploaded
    );

    const promptId = await queueComfyPrompt(baseUrl, graph, this.clientId);
    recordColabComputeActivity();

    const job: MediaStudioGenerationJob = {
      id: jobId,
      promptId,
      mode: request.mode,
      presetId: preset.id,
      presetName: preset.name,
      prompt: request.prompt.trim(),
      ...(request.negativePrompt?.trim() ? { negativePrompt: request.negativePrompt.trim() } : {}),
      status: 'running',
      progressPct: 2,
      currentStep: 0,
      totalSteps: resolved.steps,
      stageLabel: `${preset.name} üretimi kuyruğa alındı...`,
      width: resolved.width,
      height: resolved.height,
      steps: resolved.steps,
      cfg: resolved.cfg,
      seed: resolved.seed,
      ...(resolved.frames !== undefined ? { frames: resolved.frames } : {}),
      ...(resolved.fps !== undefined ? { fps: resolved.fps } : {}),
      useFastLora: resolved.useFastLora,
      outputPaths: [],
      galleryItemIds: [],
      error: null,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
    };

    this.activeJob = job;
    this.cancelRequestedJobId = null;
    this.emit(this.buildStatusSnapshot(target, inspect, true));

    void this.monitorGenerationJob(job, target);
    return { ...job };
  }

  private async monitorGenerationJob(
    job: MediaStudioGenerationJob,
    target: ResolvedStudioTarget
  ): Promise<void> {
    const baseUrl = this.getComfyUrl();
    const wsUrl = baseUrl.replace(/^http/, 'ws') + `/ws?clientId=${encodeURIComponent(this.clientId)}`;
    let ws: WebSocket | null = null;

    const closeWs = () => {
      if (!ws) return;
      try {
        ws.close();
      } catch {
        // Kapanmış olabilir.
      }
      ws = null;
    };

    try {
      if (typeof WebSocket !== 'undefined') {
        ws = new WebSocket(wsUrl);
        ws.addEventListener('message', (event) => {
          if (typeof event.data !== 'string') return;
          try {
            const msg = JSON.parse(event.data) as {
              type?: string;
              data?: {
                prompt_id?: string;
                value?: number;
                max?: number;
                node?: string | null;
              };
            };
            if (msg.type === 'progress' && typeof msg.data?.value === 'number' && typeof msg.data?.max === 'number' && msg.data.max > 0) {
              const pct = Math.min(95, Math.max(5, Math.round((msg.data.value / msg.data.max) * 90) + 5));
              job.currentStep = msg.data.value;
              job.totalSteps = msg.data.max;
              job.progressPct = pct;
              job.stageLabel = `Örnekleme ${msg.data.value}/${msg.data.max} (%${pct})`;
              job.updatedAt = Date.now();
              if (this.lastStatus) {
                this.emit({
                  ...this.lastStatus,
                  phase: 'generating',
                  stageLabel: job.stageLabel,
                  activeJob: { ...job },
                  updatedAt: job.updatedAt,
                });
              }
            }
          } catch {
            // İkili önizleme veya ilgisiz WS mesajı.
          }
        });
        ws.addEventListener('error', () => {
          // HTTP polling yedek olarak akışı sürdürür.
        });
      }

      const deadline = Date.now() + 45 * 60_000;
      while (Date.now() < deadline) {
        if (this.cancelRequestedJobId === job.id) {
          job.status = 'cancelled';
          job.stageLabel = 'Üretim iptal edildi';
          job.finishedAt = Date.now();
          job.updatedAt = job.finishedAt;
          this.pushRecentJob(job);
          this.activeJob = null;
          await this.getStatus({ workspace: target.workspaceId, refresh: true }).catch(() => undefined);
          return;
        }

        const history = job.promptId
          ? await getComfyHistory(baseUrl, job.promptId).catch(() => null)
          : null;

        if (history) {
          const statusStr = history.status?.status_str;
          if (statusStr === 'error') {
            throw new Error('ComfyUI üretim sırasında hata verdi (sunucu günlüğünü kontrol edin).');
          }
          const outputs = extractComfyOutputFiles(history);
          if (outputs.length > 0 || history.status?.completed) {
            if (outputs.length === 0) {
              throw new Error('Üretim tamamlandı ancak çıktı dosyası bulunamadı.');
            }

            job.status = 'downloading_output';
            job.progressPct = 96;
            job.stageLabel = 'Üretilen çıktı yerel galeriye indiriliyor...';
            job.updatedAt = Date.now();

            const outDir = getMediaStudioOutputDir();
            const outputPaths: string[] = [];
            const galleryIds: string[] = [];
            const finishedAt = Date.now();

            for (const out of outputs) {
              const localFilename = sanitizeOutputFilename(out.filename, job.id);
              const destPath = join(outDir, localFilename);
              const { sizeBytes } = await downloadComfyOutputFile(baseUrl, out, destPath);
              const itemId = `item_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
              const galleryItem: MediaStudioGalleryItem = {
                id: itemId,
                kind: out.kind,
                mode: job.mode,
                presetId: job.presetId,
                presetName: job.presetName,
                prompt: job.prompt,
                ...(job.negativePrompt ? { negativePrompt: job.negativePrompt } : {}),
                filePath: destPath,
                filename: localFilename,
                sizeBytes,
                width: job.width,
                height: job.height,
                steps: job.steps,
                cfg: job.cfg,
                seed: job.seed,
                ...(job.frames !== undefined ? { frames: job.frames } : {}),
                ...(job.fps !== undefined ? { fps: job.fps } : {}),
                useFastLora: job.useFastLora,
                durationMs: finishedAt - job.startedAt,
                createdAt: finishedAt,
              };
              addMediaStudioGalleryItem(galleryItem);
              outputPaths.push(destPath);
              galleryIds.push(itemId);
            }

            job.status = 'completed';
            job.progressPct = 100;
            job.stageLabel = 'Üretim tamamlandı';
            job.outputPaths = outputPaths;
            job.galleryItemIds = galleryIds;
            job.finishedAt = finishedAt;
            job.updatedAt = finishedAt;
            this.pushRecentJob(job);
            this.activeJob = null;
            recordColabComputeActivity();
            await this.getStatus({ workspace: target.workspaceId, refresh: true }).catch(
              () => undefined
            );
            return;
          }
        }

        // Kuyruk kontrolü: iş ne çalışıyor ne de bekliyor ve history de yoksa hata olmuş olabilir.
        const queue = await getComfyQueue(baseUrl).catch(() => null);
        if (queue && job.promptId) {
          const inQueue = [...queue.running, ...queue.pending].some(
            (entry) => Array.isArray(entry) && entry[1] === job.promptId
          );
          if (!inQueue) {
            const lateHistory = await getComfyHistory(baseUrl, job.promptId).catch(() => null);
            if (!lateHistory) {
              throw new Error('Üretim işi ComfyUI kuyruğundan beklenmedik şekilde düştü.');
            }
          }
        }

        recordColabComputeActivity();
        await new Promise((r) => setTimeout(r, 1_500));
      }

      throw new Error('Üretim zaman aşımına uğradı.');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      job.status = this.cancelRequestedJobId === job.id ? 'cancelled' : 'failed';
      job.error = job.status === 'cancelled' ? null : message;
      job.stageLabel = job.status === 'cancelled' ? 'Üretim iptal edildi' : 'Üretim başarısız';
      job.finishedAt = Date.now();
      job.updatedAt = job.finishedAt;
      this.pushRecentJob(job);
      this.activeJob = null;
      await this.getStatus({ workspace: target.workspaceId, refresh: true }).catch(() => undefined);
    } finally {
      closeWs();
    }
  }

  async cancelGeneration(jobId?: string): Promise<{ cancelled: boolean }> {
    if (!this.activeJob) return { cancelled: false };
    if (jobId && this.activeJob.id !== jobId) return { cancelled: false };

    this.cancelRequestedJobId = this.activeJob.id;
    await interruptComfy(this.getComfyUrl()).catch(() => false);
    return { cancelled: true };
  }
}

export const mediaStudioManager = new ColabMediaStudioManager();

export function getMediaStudioStatus(options?: {
  workspace?: string;
  refresh?: boolean;
}): Promise<MediaStudioStatus> {
  return mediaStudioManager.getStatus(options);
}

export function subscribeMediaStudioStatus(listener: StudioStatusListener): () => void {
  return mediaStudioManager.subscribe(listener);
}

export function bootstrapMediaStudio(
  options?: BootstrapMediaStudioOptions
): Promise<MediaStudioStatus> {
  return mediaStudioManager.bootstrap(options);
}

export function stopMediaStudioServer(options?: {
  workspace?: string;
}): Promise<MediaStudioStatus> {
  return mediaStudioManager.stopServer(options);
}

export function assignMainMachineToMedia(
  options: { presetId?: MediaStudioPresetId; includeFastLora?: boolean } = {}
): Promise<MediaStudioStatus> {
  return mediaStudioManager.assignMainMachine(options);
}

export function toggleAiOnMainWorkspace(
  action: 'pause' | 'resume'
): Promise<MediaStudioStatus> {
  return mediaStudioManager.toggleAiOnMainWorkspace(action);
}

export function downloadMediaStudioPreset(
  options: DownloadPresetOptions
): Promise<MediaStudioDownloadJob> {
  return mediaStudioManager.downloadPreset(options);
}

export function deleteMediaStudioPreset(options: {
  presetId: MediaStudioPresetId;
  workspace?: string;
  keepFilesFor?: readonly MediaStudioPresetId[];
}): Promise<{ deletedFiles: string[]; keptSharedFiles: string[] }> {
  return mediaStudioManager.deletePreset(options);
}

export function downloadCustomLora(
  options: DownloadCustomLoraOptions
): Promise<MediaStudioDownloadJob> {
  return mediaStudioManager.downloadCustomLora(options);
}

export function startMediaStudioGeneration(
  request: MediaStudioGenerateRequest
): Promise<MediaStudioGenerationJob> {
  return mediaStudioManager.startGeneration(request);
}

export function cancelMediaStudioGeneration(jobId?: string): Promise<{ cancelled: boolean }> {
  return mediaStudioManager.cancelGeneration(jobId);
}
