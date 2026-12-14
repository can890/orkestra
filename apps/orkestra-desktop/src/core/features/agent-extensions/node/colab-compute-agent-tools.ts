/**
 * ColabComputeAgentTools — Global Colab compute offload MCP server (`orkestra-colab`).
 *
 * Exposes compute & runtime control tools to every local and remote (SSH) ACP/PTY
 * conversation through `AgentToolsBridgeHost`, so any AI provider (Claude, Codex,
 * Gemini, Antigravity, Kimi, Qwen 4, etc.) can offload GPU/CPU workloads to the
 * user's active Google Colab VM, transfer files, pause/resume the Qwen 4 AI server
 * independently to free VRAM, and configure idle auto-shutdown protection.
 */

import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { sshConnectionIdOf } from '@orkestra/core/primitives/host/api';
import {
  COLAB_MAIN_MEDIA_ROLE_MESSAGE,
  downloadColabPathToHost,
  downloadFromColab,
  ensureColabQwenReady,
  ensureColabToolboxForWorkspace,
  execOnColab,
  getColabJobStatus,
  getColabQwenStatus,
  refreshColabQwenStatus,
  runMacProject,
  supportsMacWorker,
  runProjectOnColab,
  startColabAiEngine,
  startColabComputeVm,
  getColabWorkSlotStatus,
  closeColabWorkspace,
  getDefaultColabWorkSlotId,
  getPrimaryColabWorkspaceId,
  listColabWorkSlots,
  listColabWorkspaceJobs,
  resolveColabWorkspaceRef,
  resolveAutoScaledColabTarget,
  setDefaultColabWorkSlot,
  startColabJob,
  startColabWorkSlot,
  stopColabWorkSlot,
  stopColabAiEngine,
  stopColabJob,
  stopColabQwenRuntime,
  updateColabComputeConfig,
  uploadHostPathToColab,
  uploadToColab,
  type ColabAiFamily,
  type ColabComputeConfig,
  type ColabGpuTier,
  type ColabOffloadMode,
  type ColabQwenStatus,
  type ColabQwenVariant,
  type ColabRemoteProjectHost,
  type WorkRoute,
} from '@orkestra/plugins/agents';
import {
  getMediaStudioStatus,
  startMediaStudioGeneration,
  type MediaStudioGenerateRequest,
  type MediaStudioMode,
  type MediaStudioPresetId,
} from '@orkestra/plugins/media-studio';
import type { Logger } from '@orkestra/shared/logger';
import type { SshClientProxy } from '@core/primitives/ssh/api/node/ssh-client-proxy';
import type {
  AgentToolCallResult,
  AgentToolsMcpServer,
  ConversationMcpServerProvider,
  ConversationToolContext,
} from '@core/services/agent-tools/api/agent-tools';
import { AGENT_TOOLS_BRIDGE_ENV } from '@core/services/agent-tools/node/agent-tools-bridge';
import type { AgentToolsBridgeHost } from '@core/services/agent-tools/node/agent-tools-host';
import {
  ColabRunHistory,
  readProjectHostLoad,
  readRouteTiming,
  type ReadColabHostLoad,
} from './colab-host-profile';
import { ColabMacJobs, needsSourceComputer } from './colab-mac-jobs';
import { createSshColabProjectHost } from './colab-remote-host';

export const COLAB_MCP_SERVER_NAME = 'orkestra-colab';
export const COLAB_TOOLS_SERVER_ID = 'colab-compute';

const VALID_VARIANTS: ReadonlySet<ColabQwenVariant> = new Set(['original', 'uncensored']);
const ALL_AI_FAMILIES: readonly ColabAiFamily[] = [
  'qwen',
  'deepseek',
  'deepseek41',
  'deepseek41_1214',
];
const VALID_AI_FAMILIES: ReadonlySet<ColabAiFamily> = new Set(ALL_AI_FAMILIES);
const ALL_OFFLOAD_MODES: readonly ColabOffloadMode[] = ['hybrid', 'colab_all', 'off'];
const VALID_OFFLOAD_MODES: ReadonlySet<ColabOffloadMode> = new Set(ALL_OFFLOAD_MODES);
const ALL_GPU_TIERS: readonly ColabGpuTier[] = [
  'G4',
  'H100',
  'A100',
  'A100_HM',
  'L4',
  'T4',
  'T4_HM',
  'CPU',
  'CPU_HM',
  'V5E1',
  'V6E1',
];
const VALID_GPU_TIERS: ReadonlySet<ColabGpuTier> = new Set(ALL_GPU_TIERS);

const ALL_STUDIO_MODES: readonly MediaStudioMode[] = [
  'flux2_txt2img',
  'flux2_edit',
  'wan22_t2v',
  'wan22_i2v',
  'wan22_flf2v',
  'wan22_ti2v_5b',
];
const VALID_STUDIO_MODES: ReadonlySet<MediaStudioMode> = new Set(ALL_STUDIO_MODES);

const ALL_STUDIO_PRESET_IDS: readonly MediaStudioPresetId[] = [
  'flux2-dev-fp8',
  'flux2-dev-bf16',
  'flux2-klein-9b-uncensored',
  'flux2-klein-4b',
  'wan22-t2v-14b-fp16',
  'wan22-t2v-14b-fp8',
  'wan22-i2v-14b-fp16',
  'wan22-i2v-14b-fp8',
  'wan22-ti2v-5b-fp16',
];
const VALID_STUDIO_PRESET_IDS: ReadonlySet<MediaStudioPresetId> = new Set(ALL_STUDIO_PRESET_IDS);

const COLAB_COMPUTE_INSTRUCTIONS = [
  'Google Colab remote compute tools (`orkestra-colab`).',
  '- HYBRID ROUTING DEFAULT (`offloadMode: "hybrid"`): whenever a Colab VM is active (`activeSession: true`, `running` or `compute_only`), split work for maximum speed and host protection:',
  '  - FAST LOCAL: file edits/reads with your normal file tools, codebase searches (`rg`, `grep`, `fd`, `find`), tiny `git` commands (`status`, `diff`, `log`, `commit`, `branch`), and device-only operations (macOS code signing/packaging, opening apps, USB/phone/device access, keychain/secrets).',
  '  - Use colab_project_run without workspace for each independent project step. For authorized SSH projects including Huawei, send even single-threaded tasks through colab_project_run. It compares the SSH host, Mac and ready Colab workers. If executed=false and target=local, run it once with your native shell on that host using normal approvals. A wait result means no suitable worker yet. Never treat either as command output.',
  '  - For other tasks, check colab_route before uploading. For an authorized SSH project use colab_project_run even without Colab. If colab_route selects mac use colab_project_run without workspace. Parallel builds and CPU ray tracing prefer G4 then TPU v6e host CPUs. When the host is busy, consider ready H100, v5e, A100 and L4 workers. Do not run CUDA on TPUs. Never wait for a faster slot if useful local work is possible.',
  '  - Only move unstarted tests, frames or other independent work. Check colab_route with local_seconds (full run), remaining_seconds and overhead_seconds before any safe restart. Never duplicate side effects or stop a live job automatically.',
  '  - STRICT `colab_all` MODE: if `offloadMode` is set to `"colab_all"`, run ALL shell commands on Colab (only normal file edits/reads, tiny git status/diff/log/commit, and device-only ops stay local).',
  '- `colab_project_run` uploads only changed files and never sends git-ignored folders (node_modules, build output); install dependencies on Colab inside the project copy (they persist until the VM stops). Bring outputs back with its `download` option or `colab_download`.',
  '- PARALLEL EXECUTION (NO QUEUING): Colab executes multiple commands and background jobs concurrently over multiplexed SSH channels. Emit independent `colab_project_run` / `colab_exec` calls in parallel in the same turn instead of chaining unrelated commands sequentially; use `background: true` or `colab_job_start` for long commands (>90s) so they never hit MCP timeouts while you continue other work, and let Sovra choose the fastest compatible workspace per independent step. With auto-scale enabled Sovra can prepare a temporary worker, installs the toolbox/deps, balances work onto it, and closes it 10 min after its jobs finish.',
  "- The same works when the project lives on another machine connected over SSH (e.g. Huawei): pass that machine's absolute paths to `colab_project_run` (`local_dir`), `colab_upload` and `colab_download`; Sovra streams the files between that machine and Colab.",
  '- Colab work machines get a base toolbox automatically when they open (an AI-only machine only once commands are sent to it): (Node 24 + pnpm, ripgrep, fd, jq, ffmpeg, melt (MLT), sox, git-lfs, faster-whisper (CUDA), auto-editor, yt-dlp), then within ~5 minutes in the background: Blender 5 (GPU), Android SDK + JDK 17/21, Flutter, Go, Rust, Bun, Deno, headless Chromium (Playwright), LibreOffice, pandoc, ImageMagick, Tesseract OCR, PostgreSQL, Redis and more; their paths are set in Colab commands. If a tool is not found yet, run `sovra-hazir <pack>` (yardimci, ofis, tarayici, diller, veritabani, blender, android, flutter; `sovra-hazir` alone shows status).',
  '- For media or ML, select a compatible accelerator first. Keep uploads, execution and downloads on that same workspace. Never transfer credentials or private data without permission.',
  '- Sub-agents must follow the same routing policy. A failed command may have side effects. Verify job status before any retry.',
  '- Use `colab_status` for VM phase, active `offloadMode`, live local `hostLoad`, GPU/VRAM telemetry, credit balance, active jobs and idle countdowns; `colab_job_status` / `colab_job_stop` for background jobs.',
  '- Use `colab_ai_control(action="stop")` to pause the Qwen 4 AI model (`llama-server`) independently and free GPU VRAM without shutting down the VM; resume with `action="start"` or switch editions with `action="switch"`.',
  '- Several separate work machines ("workspaces") can be open at once (e.g. an L4 and an A100). Unpinned commands are routed by workload and current load; pass `workspace` (its id like "sovra-is-2", its machine name like "A100", or "main" for the AI machine) to run on a specific one. `colab_status` lists them in `workSlots`; `colab_job_status` with `workspace: "all"` shows which job runs where.',
  '- Open another workspace with `colab_machine_control(action="start_work", gpu=..., add_workspace=true)`; close one with `action="stop_work", workspace=..., move_jobs_to=...` (running jobs restart from the beginning on the target workspace).',
  '- Idle auto-shutdown protects Colab credits (default: 2 hours idle for compute machines and 2 hours for the AI engine, adjustable up to 12 hours). Adjust `offload_mode` (`"hybrid"`, `"colab_all"`, `"off"`) or idle timeouts via `colab_machine_control(action="configure")`, or start/stop/switch machines via `colab_machine_control`.',
  '- Use `colab_studio_status` to inspect Colab Media Studio (ComfyUI health, installed FLUX.2 & Wan 2.2 presets, VRAM/disk, active jobs) and `colab_studio_generate` to launch FLUX.2 image or Wan 2.2 video generations on Colab.',
].join('\n');

const WORKSPACE_PROPERTY = {
  type: 'string',
  description:
    'Optional workspace to run on: workspace id (e.g. "sovra-is-2"), machine name (e.g. "A100", "L4") or "main" for the AI machine. Omit for automatic routing. Pin for stateful steps, transfers and commands that need files from an earlier run.',
} as const;

/** Komut çalıştıran araçlara isteğe bağlı "workspace" alanı eklenir. */
const WORKSPACE_AWARE_TOOLS: ReadonlySet<string> = new Set([
  'colab_project_run',
  'colab_exec',
  'colab_job_start',
  'colab_job_status',
  'colab_job_stop',
  'colab_upload',
  'colab_download',
  'colab_studio_status',
  'colab_studio_generate',
]);

const TIMING_PROPERTIES = {
  local_seconds: {
    type: 'number',
    exclusiveMinimum: 0,
    description:
      'Expected full runtime on the project computer, including its queue. Omit when unknown.',
  },
  overhead_seconds: {
    type: 'number',
    minimum: 0,
    description: 'Expected setup, transfer both ways and remote queue time, in seconds.',
  },
  memory_gb: {
    type: 'number',
    exclusiveMinimum: 0,
    description: 'Minimum available system RAM in GiB, if known.',
  },
};

const BASE_COLAB_COMPUTE_TOOLS = [
  {
    name: 'colab_status',
    description:
      'Inspect the current Google Colab VM state, active offloadMode, live local hostLoad snapshot, Qwen 4 AI engine status, GPU/VRAM/CPU/RAM hardware telemetry, credit balance, active compute jobs, auto-offload setting, and idle shutdown countdowns.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: {
          type: 'boolean',
          description:
            'Set true to force a live refresh from the Google Colab CLI and remote VM telemetry (default: false).',
        },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Colab status & telemetry', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'colab_route',
    description:
      'Compare the project host, authorized Mac and ready Colab workspaces. Never runs the command, moves a running process or uploads files. Recheck at safe task boundaries. Pass remaining_seconds to compare continuing against a full restart. Only prepare=true may warm a compatible worker if automatic scaling is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command to classify, without credentials.' },
        local_dir: { type: 'string', description: 'Project directory for timing history.' },
        ...TIMING_PROPERTIES,
        remaining_seconds: {
          type: 'number',
          minimum: 0,
          description:
            'Time to finish on the current host. Supply local_seconds for a complete restart or the next independent piece.',
        },
        last_local_seconds: {
          type: 'number',
          exclusiveMinimum: 0,
          description: 'Actual duration of a previous successful local run of this exact command.',
        },
        prepare: {
          type: 'boolean',
          description: 'Allow nonblocking worker preparation for an authorized job.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    annotations: { title: 'Choose execution host', readOnlyHint: false, openWorldHint: true },
  },
  {
    name: 'colab_project_run',
    description:
      'Automatically compare the project computer, an authorized Mac and compatible Colab workers. Mac jobs run offline in an isolated temporary project copy. Use relative paths, request new result files in download and poll mac- job ids via colab_job_status. Keep source edits and system operations on the original host. A local decision returns executed=false without uploading anything. Then run the command with the normal project shell and its permissions. A wait decision means no compatible worker is ready. To force remote execution pin an open workspace. Remote runs sync changed files, support parallel jobs, background and download. Use background for commands over 90s.',
    inputSchema: {
      type: 'object',
      properties: {
        ...TIMING_PROPERTIES,
        local_dir: {
          type: 'string',
          description:
            'Absolute path of the project / worktree folder you are working in on this machine (your current working directory).',
        },
        command: {
          type: 'string',
          description:
            'Shell command to run inside the synced project copy on Colab (bash, cwd = project root).',
        },
        timeout_seconds: {
          type: 'number',
          description: 'Optional timeout for foreground runs (default 300).',
        },
        background: {
          type: 'boolean',
          description:
            'Run as a background Colab job instead (returns a job_id; poll with colab_job_status).',
        },
        label: {
          type: 'string',
          description: 'Optional short label for background jobs.',
        },
        download: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional project-relative files or folders to copy back to this machine after a foreground run (e.g. build outputs, reports).',
        },
        env: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional environment variables for the command.',
        },
      },
      required: ['local_dir', 'command'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Run in project on Colab',
      readOnlyHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'colab_exec',
    description:
      'Run a synchronous shell command or Python script on the active Google Colab VM and return stdout, stderr, and exit code. Provide either "command" or "script".',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command or one-liner to execute on the Colab VM.',
        },
        script: {
          type: 'string',
          description: 'Multi-line shell or Python script body to execute on the Colab VM.',
        },
        mode: {
          type: 'string',
          enum: ['shell', 'python'],
          description: 'Execution interpreter: "shell" (default) or "python".',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory on the Colab VM (e.g. "/content").',
        },
        env: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional string environment variables to inject into the remote command.',
        },
        timeout_seconds: {
          type: 'number',
          description: 'Optional timeout in seconds before aborting the command.',
        },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Execute on Colab VM', readOnlyHint: false, openWorldHint: true },
  },
  {
    name: 'colab_job_start',
    description:
      'Launch a long-running background shell or Python compute job on the active Google Colab VM and return its job ID immediately. Keeps the VM idle watchdog alive while running.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command to launch as a background job on Colab.',
        },
        script: {
          type: 'string',
          description: 'Multi-line shell or Python script to run in the background on Colab.',
        },
        mode: {
          type: 'string',
          enum: ['shell', 'python'],
          description: 'Execution interpreter: "shell" (default) or "python".',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory on the Colab VM.',
        },
        env: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional string environment variables for the job.',
        },
        label: {
          type: 'string',
          description: 'Short human-readable label for tracking the job (e.g. "whisper-render").',
        },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Start Colab background job', readOnlyHint: false, openWorldHint: true },
  },
  {
    name: 'colab_job_status',
    description:
      'Check status, exit code, and recent log tail of one Colab background job (by job_id) or list all tracked jobs when job_id is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Optional Colab job ID. Omit to list all tracked jobs.',
        },
        tail_lines: {
          type: 'number',
          description: 'Optional number of recent log lines to return.',
        },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Colab job status', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'colab_job_stop',
    description: 'Terminate a running background job on the Google Colab VM by job_id.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Colab background job ID to terminate.',
        },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
    annotations: { title: 'Stop Colab background job', readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'colab_upload',
    description:
      'Upload a file or directory to the active Google Colab VM from the machine this conversation works on (this Mac, or the SSH machine such as Huawei when the project lives there).',
    inputSchema: {
      type: 'object',
      properties: {
        local_path: {
          type: 'string',
          description:
            'Absolute path of the file or directory to upload, on the machine this conversation works on.',
        },
        remote_path: {
          type: 'string',
          description: 'Optional destination path on the Colab VM (defaults to /content/...).',
        },
        timeout_seconds: {
          type: 'number',
          description: 'Optional transfer timeout in seconds.',
        },
      },
      required: ['local_path'],
      additionalProperties: false,
    },
    annotations: { title: 'Upload file to Colab', readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'colab_download',
    description:
      'Download a file or directory from the active Google Colab VM back to the machine this conversation works on (this Mac, or the SSH machine such as Huawei).',
    inputSchema: {
      type: 'object',
      properties: {
        remote_path: {
          type: 'string',
          description: 'Source path on the Colab VM to download.',
        },
        local_path: {
          type: 'string',
          description: 'Absolute destination path on the machine this conversation works on.',
        },
        timeout_seconds: {
          type: 'number',
          description: 'Optional transfer timeout in seconds.',
        },
      },
      required: ['remote_path', 'local_path'],
      additionalProperties: false,
    },
    annotations: { title: 'Download file from Colab', readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'colab_ai_control',
    description:
      'Control the Qwen 4 AI engine (`llama-server`) independently from the Colab VM: stop it to free full GPU VRAM for pure compute jobs, start it again, or switch between "original" and "uncensored" variants.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['stop', 'start', 'switch'],
          description:
            '"stop" pauses llama-server while keeping the VM alive; "start" brings Qwen 4 back up; "switch" restarts with the other or requested variant.',
        },
        variant: {
          type: 'string',
          enum: ['original', 'uncensored'],
          description: 'Optional AI model edition for "start" or "switch".',
        },
        family: {
          type: 'string',
          enum: [...ALL_AI_FAMILIES],
          description:
            'Optional Colab AI model family ("qwen", "deepseek", "deepseek41", or "deepseek41_1214"). DeepSeek models require G4.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { title: 'Control Colab AI engine', readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'colab_machine_control',
    description:
      'Start or shut down the Google Colab VM, or configure auto-offload and idle auto-shutdown credit protection timeouts.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'stop', 'configure', 'start_work', 'stop_work', 'set_default_work'],
          description:
            '"start"/"stop" control the main (AI-capable) Colab machine; "start_work"/"stop_work" open or close a separate work machine (workspace) that receives commands while the AI machine stays independent; several workspaces can be open at once; "set_default_work" picks which workspace receives commands by default; "configure" changes idle limits and auto-offload.',
        },
        with_ai: {
          type: 'boolean',
          description:
            'For action="start": set true to also load the Qwen 4 AI engine; false (default unless variant is provided) boots pure compute GPU/CPU mode.',
        },
        variant: {
          type: 'string',
          enum: ['original', 'uncensored'],
          description: 'Optional AI model variant when starting with AI.',
        },
        family: {
          type: 'string',
          enum: [...ALL_AI_FAMILIES],
          description:
            'Optional Colab AI model family when starting with AI ("qwen", "deepseek", "deepseek41", or "deepseek41_1214").',
        },
        gpu: {
          type: 'string',
          enum: [...ALL_GPU_TIERS],
          description:
            'Optional Colab machine when starting the VM: CPU / CPU_HM (high RAM), T4 / T4_HM, L4, A100 / A100_HM, H100, G4 (RTX PRO 6000, 96 GB), V5E1 / V6E1 (TPU). Choosing a different machine while one is open shuts the open one down and opens the chosen one. Qwen 4 AI only runs on G4, H100 and A100.',
        },
        account: {
          type: 'string',
          description:
            'Optional Colab account id for start / start_work (e.g. "ana", "ikinci"; see colab_status accounts). If that account has no balance left the other account is used automatically.',
        },
        add_workspace: {
          type: 'boolean',
          description:
            'For action="start_work": open an additional workspace instead of replacing the default one.',
        },
        workspace: {
          type: 'string',
          description:
            'For "start_work" (restart that workspace with the given gpu), "stop_work" (which workspace to close; default: the default workspace) and "set_default_work": workspace id or machine name ("main" with "set_default_work" also uses the AI machine as a shared workspace).',
        },
        move_jobs_to: {
          type: 'string',
          description:
            'For action="stop_work": move the running jobs of the closing workspace to this workspace (id, machine name or "main") before closing. They restart from the beginning there.',
        },
        offload_mode: {
          type: 'string',
          enum: ['hybrid', 'colab_all', 'off'],
          description:
            'Compute routing mode: "hybrid" (recommended — local single-thread work, adaptive parallel execution), "colab_all" (strict all commands on Colab), or "off".',
        },
        auto_offload: {
          type: 'boolean',
          description: 'For action="configure": enable or disable automatic compute offloading.',
        },
        auto_scale: {
          type: 'boolean',
          description:
            'For action="configure": enable or disable automatic compatible capacity (G4 then v6e for CPU work, NVIDIA only for CUDA) (auto-closes 10 min after its jobs finish).',
        },
        compute_idle_minutes: {
          type: 'number',
          description:
            'For action="configure": idle shutdown timeout in minutes (5–720) for compute machines (default 120).',
        },
        ai_idle_minutes: {
          type: 'number',
          description:
            'For action="configure": idle stop timeout in minutes (5–720) for the AI engine (default 120).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Control Colab VM & config',
      readOnlyHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'colab_studio_status',
    description:
      'Inspect Colab Media Studio status: ComfyUI server health and version, installed FLUX.2 and Wan 2.2 presets, VRAM/disk headroom, and active download or generation jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: {
          type: 'boolean',
          description:
            'Set true to force a live remote probe of ComfyUI, installed models, VRAM, and disk (default: false).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Colab Media Studio status',
      readOnlyHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'colab_studio_generate',
    description:
      'Start a FLUX.2 image or Wan 2.2 video generation job on Colab Media Studio (ComfyUI) and return the generation job info.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: [...ALL_STUDIO_MODES],
          description:
            'Generation mode: flux2_txt2img, flux2_edit, wan22_t2v, wan22_i2v, wan22_flf2v, or wan22_ti2v_5b.',
        },
        preset_id: {
          type: 'string',
          enum: [...ALL_STUDIO_PRESET_IDS],
          description: 'Installed FLUX.2 or Wan 2.2 model preset id.',
        },
        prompt: {
          type: 'string',
          description: 'Positive text prompt describing the image or video to generate.',
        },
        negative_prompt: {
          type: 'string',
          description: 'Optional negative prompt (especially useful for Wan 2.2 video modes).',
        },
        width: {
          type: 'number',
          description: 'Optional output width in pixels (256–2048).',
        },
        height: {
          type: 'number',
          description: 'Optional output height in pixels (256–2048).',
        },
        steps: {
          type: 'number',
          description: 'Optional sampling step count (1–100).',
        },
        cfg: {
          type: 'number',
          description: 'Optional CFG / guidance scale (0.5–20).',
        },
        seed: {
          type: 'number',
          description: 'Optional deterministic integer seed.',
        },
        use_fast_lora: {
          type: 'boolean',
          description: 'Set true to use Turbo / LightX2V fast LoRA when installed.',
        },
        frames: {
          type: 'number',
          description: 'Optional video frame count for Wan 2.2 modes (17–161).',
        },
        fps: {
          type: 'number',
          description: 'Optional video frame rate for Wan 2.2 modes (8–60).',
        },
        start_image_path: {
          type: 'string',
          description: 'Optional local path to the starting frame image (for I2V / FLF2V / TI2V).',
        },
        end_image_path: {
          type: 'string',
          description: 'Optional local path to the ending frame image (for FLF2V).',
        },
        reference_image_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional array of up to 4 local reference image paths (for flux2_edit).',
        },
      },
      required: ['mode', 'preset_id', 'prompt'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Generate media on Colab Studio',
      readOnlyHint: false,
      openWorldHint: false,
    },
  },
] as const;

const COLAB_COMPUTE_TOOLS = BASE_COLAB_COMPUTE_TOOLS.map((tool) =>
  WORKSPACE_AWARE_TOOLS.has(tool.name)
    ? {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: { ...tool.inputSchema.properties, workspace: WORKSPACE_PROPERTY },
        },
      }
    : tool
);

export type ColabComputeActions = {
  getColabQwenStatus: () => ColabQwenStatus | Promise<ColabQwenStatus>;
  refreshColabQwenStatus: () => Promise<ColabQwenStatus>;
  ensureColabQwenReady: (opts?: {
    variant?: ColabQwenVariant;
    family?: ColabAiFamily;
    gpu?: ColabGpuTier;
    account?: string;
  }) => Promise<ColabQwenStatus>;
  stopColabQwenRuntime: () => Promise<ColabQwenStatus>;
  stopColabAiEngine: () => Promise<ColabQwenStatus>;
  startColabAiEngine: (opts?: {
    variant?: ColabQwenVariant;
    family?: ColabAiFamily;
  }) => Promise<ColabQwenStatus>;
  startColabComputeVm: (opts?: {
    gpu?: ColabGpuTier;
    account?: string;
  }) => Promise<ColabQwenStatus>;
  startColabWorkSlot: (opts: {
    machine: ColabGpuTier;
    account?: string;
    slotId?: string;
    add?: boolean;
  }) => Promise<unknown>;
  stopColabWorkSlot: (slotId?: string) => Promise<unknown>;
  getColabWorkSlotStatus: () => unknown;
  listColabWorkSlots: () => ReadonlyArray<{ id: string; session: string; active: boolean }>;
  getDefaultColabWorkSlotId: () => string | null;
  /** Komutların gittiği birincil alan (çalışma alanı ya da ortak yapay zekâ makinesi `main`). */
  getPrimaryColabWorkspaceId?: () => string | null;
  resolveColabWorkspaceRef: typeof resolveColabWorkspaceRef;
  resolveAutoScaledColabTarget: typeof resolveAutoScaledColabTarget;
  setDefaultColabWorkSlot: (id: string) => unknown;
  closeColabWorkspace: (
    slotId: string,
    options?: { moveJobsTo?: string | null }
  ) => Promise<unknown>;
  listColabWorkspaceJobs: () => Promise<unknown>;
  updateColabComputeConfig: (
    patch: Partial<ColabComputeConfig>
  ) => ColabQwenStatus | Promise<ColabQwenStatus>;
  runProjectOnColab: typeof runProjectOnColab;
  runMacProject: typeof runMacProject;
  supportsMacWorker: typeof supportsMacWorker;
  execOnColab: (opts: {
    command?: string;
    script?: string;
    mode?: 'shell' | 'python';
    cwd?: string;
    env?: Record<string, string>;
    timeoutSec?: number;
    session?: string;
  }) => Promise<unknown>;
  startColabJob: (opts: {
    command?: string;
    script?: string;
    mode?: 'shell' | 'python';
    cwd?: string;
    env?: Record<string, string>;
    label?: string;
    session?: string;
  }) => Promise<unknown>;
  getColabJobStatus: (opts?: {
    jobId?: string;
    tailLines?: number;
    session?: string;
  }) => Promise<unknown>;
  stopColabJob: (jobId: string, opts?: { session?: string }) => Promise<unknown>;
  uploadToColab: (opts: {
    localPath: string;
    remotePath?: string;
    timeoutSec?: number;
    session?: string;
  }) => Promise<unknown>;
  downloadFromColab: (opts: {
    remotePath: string;
    localPath: string;
    timeoutSec?: number;
    session?: string;
  }) => Promise<unknown>;
  /** Uzak (SSH) makinedeki yolu Colab'a yükler. */
  uploadHostPathToColab: (opts: {
    host: ColabRemoteProjectHost;
    localPath: string;
    remotePath?: string;
    session?: string;
  }) => Promise<unknown>;
  /** Colab'daki yolu uzak (SSH) makineye indirir. */
  downloadColabPathToHost: (opts: {
    host: ColabRemoteProjectHost;
    remotePath: string;
    localPath: string;
    session?: string;
  }) => Promise<unknown>;
  /** Komuttan önce Colab araç kutusunun kurulu olmasını sağlar (ilk açılışta bekler). */
  ensureColabToolboxForWorkspace: (session?: string) => Promise<boolean>;
  getMediaStudioStatus: (opts?: { workspace?: string; refresh?: boolean }) => Promise<unknown>;
  startMediaStudioGeneration: (request: MediaStudioGenerateRequest) => Promise<unknown>;
};

const DEFAULT_COLAB_ACTIONS: ColabComputeActions = {
  getColabQwenStatus,
  refreshColabQwenStatus,
  ensureColabQwenReady,
  stopColabQwenRuntime,
  stopColabAiEngine,
  startColabAiEngine,
  startColabComputeVm,
  startColabWorkSlot,
  stopColabWorkSlot,
  getColabWorkSlotStatus,
  listColabWorkSlots,
  getDefaultColabWorkSlotId,
  getPrimaryColabWorkspaceId,
  resolveAutoScaledColabTarget,
  resolveColabWorkspaceRef,
  setDefaultColabWorkSlot,
  closeColabWorkspace,
  listColabWorkspaceJobs,
  updateColabComputeConfig,
  execOnColab,
  runMacProject,
  supportsMacWorker,
  runProjectOnColab,
  startColabJob,
  getColabJobStatus,
  stopColabJob,
  uploadToColab,
  downloadFromColab,
  uploadHostPathToColab,
  downloadColabPathToHost,
  ensureColabToolboxForWorkspace,
  getMediaStudioStatus,
  startMediaStudioGeneration,
};

export type ColabComputeAgentToolsDeps = {
  tools: AgentToolsBridgeHost;
  logger: Logger;
  actions?: Partial<ColabComputeActions>;
  /** Aracı çağıran sohbetin sağlayıcısı (ör. 'qwen-colab'); bilinmiyorsa null. */
  resolveConversationProvider?: (conversationId: string) => Promise<string | null>;
  /**
   * SSH ile bağlı makinelerin (ör. Huawei) bağlantısı. Verilirse o makinelerde çalışan
   * sohbetlerin proje klasörleri ve dosyaları Mac üzerinden Colab'a aktarılır.
   */
  getSshProxy?: (connectionId: string) => SshClientProxy | undefined;
  /** Proje makinesinin anlık CPU/RAM yükünü okur (`colab_status` içine eklenir). */
  readHostLoad?: ReadColabHostLoad;
  allowMacWorker?: (connectionId: string) => Promise<boolean>;
};

/** Colab'daki yapay zekâ modelinde (llama-server) çalışan sağlayıcı. */
const COLAB_AI_PROVIDER_ID = 'qwen-colab';

export const COLAB_SELF_STOP_REFUSAL =
  'Refused: this conversation itself runs on the Colab AI model (llama-server). Stopping or switching the AI engine or the Colab machine would shut down your own model mid-task and the chat would fail with an API error. Keep the AI running; run compute jobs alongside it. If the user explicitly wants the AI or the machine stopped, tell them to do it from the Colab panel or from another chat.';

/** Colab modelinde çalışan bir ajanın kendi motorunu/makinesini kapatacak çağrısı mı? */
function isSelfStoppingCall(name: string, args: Record<string, unknown>): boolean {
  if (name === 'colab_ai_control') return args.action === 'stop' || args.action === 'switch';
  if (name === 'colab_machine_control') return args.action === 'stop';
  return false;
}

export class ColabComputeAgentTools implements ConversationMcpServerProvider {
  private readonly tokens = new Map<string, string>();
  private readonly convByToken = new Map<string, string>();
  private readonly actions: ColabComputeActions;
  private readonly unregister: () => void;
  /** Sohbet kimliği -> SSH bağlantısı (yalnızca uzak makinede çalışan sohbetler). */
  private readonly remoteConnections = new Map<string, string>();
  private readonly roots = new Map<string, string>();
  private readonly macJobs = new ColabMacJobs();
  /** SSH bağlantısı -> makine adı (ör. "huawei"). */
  private readonly history = new ColabRunHistory();
  // Komut başlamadan, eşitleme sürerken de eşzamanlı işler aynı alana yığılmasın.
  private readonly reservations = new Map<string, number>();
  private readonly hostLabels = new Map<string, string>();

  constructor(private readonly deps: ColabComputeAgentToolsDeps) {
    this.actions = { ...DEFAULT_COLAB_ACTIONS, ...deps.actions };
    this.unregister = deps.tools.register({
      id: COLAB_TOOLS_SERVER_ID,
      authenticate: (token) => this.convByToken.get(token) ?? null,
      handle: (conversationId, method, params) => this.handle(conversationId, method, params),
    });
  }

  async conversationMcpServers(context: ConversationToolContext): Promise<AgentToolsMcpServer[]> {
    // Sohbet SSH ile bağlı bir makinede (ör. Huawei) çalışıyorsa yolları o makineye göre çözülür.
    const connectionId = sshConnectionIdOf(context.host);
    if (connectionId) this.remoteConnections.set(context.conversationId, connectionId);
    else this.remoteConnections.delete(context.conversationId);
    this.roots.delete(context.conversationId);
    if (connectionId && context.workspacePath && posix.isAbsolute(context.workspacePath)) {
      this.roots.set(context.conversationId, posix.normalize(context.workspacePath));
    }
    const server = await this.deps.tools.bridgeServer({
      name: COLAB_MCP_SERVER_NAME,
      host: context.host,
      token: this.tokenFor(context.conversationId),
      env: AGENT_TOOLS_BRIDGE_ENV,
      serverId: COLAB_TOOLS_SERVER_ID,
    });
    return server ? [server] : [];
  }

  dispose(): void {
    this.unregister();
    this.tokens.clear();
    this.convByToken.clear();
    this.remoteConnections.clear();
    this.roots.clear();
    this.macJobs.dispose();
    this.hostLabels.clear();
  }

  /**
   * Sohbetin proje makinesi: Mac'teki sohbetler için null; SSH makinesindekiler için o makinenin
   * arayüzü. Bağlantı yoksa açıklayıcı hata fırlatır.
   */
  private async remoteHostFor(conversationId: string): Promise<ColabRemoteProjectHost | null> {
    const connectionId = this.remoteConnections.get(conversationId);
    if (!connectionId) return null;
    const proxy = this.deps.getSshProxy?.(connectionId);
    if (!proxy?.isConnected) {
      throw new Error(
        'This conversation runs on a remote SSH machine, but that machine is not connected right now. Reconnect it in Sovra and try again.'
      );
    }
    let label = this.hostLabels.get(connectionId);
    if (!label) {
      const res = await proxy
        .execScript('hostname -s 2>/dev/null || hostname', { timeoutMs: 10_000 })
        .catch(() => null);
      label = res?.exitCode === 0 && res.stdout.trim() ? res.stdout.trim() : 'uzak makine';
      this.hostLabels.set(connectionId, label);
    }
    return createSshColabProjectHost(proxy, label);
  }

  /** Komuttan önce araç kutusunu hazırlar; başarısız olsa da komut çalıştırılır. */
  private async prepareToolbox(session?: string): Promise<void> {
    const ok = await this.actions.ensureColabToolboxForWorkspace(session).catch(() => false);
    if (!ok) this.deps.logger.debug('Colab araç kutusu hazırlanamadı; komut yine de çalışıyor');
  }

  private tokenFor(conversationId: string): string {
    let token = this.tokens.get(conversationId);
    if (!token) {
      token = randomBytes(32).toString('hex');
      this.tokens.set(conversationId, token);
    }
    this.convByToken.set(token, conversationId);
    return token;
  }

  private async handle(
    conversationId: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    if (method === 'describe') {
      return {
        name: COLAB_MCP_SERVER_NAME,
        instructions: COLAB_COMPUTE_INSTRUCTIONS,
        tools: COLAB_COMPUTE_TOOLS,
      };
    }
    if (method !== 'call') throw new Error(`Unknown method: ${method}`);

    const name = typeof params.name === 'string' ? params.name : '';
    const args =
      typeof params.arguments === 'object' && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {};

    this.deps.logger.debug('Orkestra Colab aracı çağrıldı', { conversationId, tool: name });

    try {
      if (isSelfStoppingCall(name, args) && (await this.runsOnColabAi(conversationId))) {
        this.deps.logger.warn('Colab modelindeki sohbetin kendi motorunu kapatması engellendi', {
          conversationId,
          tool: name,
          action: args.action,
        });
        return failure(COLAB_SELF_STOP_REFUSAL);
      }
      switch (name) {
        case 'colab_status':
          return await this.runStatus(conversationId, args);
        case 'colab_route': {
          const command = readOptionalNonEmptyString(args.command);
          if (!command) return failure('Parameter "command" must be a non-empty string.');
          const host = await this.remoteHostFor(conversationId);
          const key = this.history.key(
            host,
            readOptionalNonEmptyString(args.local_dir) ?? '',
            command
          );
          if (args.last_local_seconds !== undefined) {
            const seconds = readOptionalPositiveNumber(
              args.last_local_seconds,
              'last_local_seconds'
            );
            if (seconds.error || !seconds.value) return failure('Invalid last_local_seconds.');
            this.history.record(key, 'local', seconds.value);
          }
          return jsonText(
            await this.planRun(conversationId, host, key, command, args, args.prepare === true)
          );
        }
        case 'colab_project_run':
          return await this.runProject(conversationId, args);
        case 'colab_exec':
          return await this.runExec(args);
        case 'colab_job_start':
          return await this.runJobStart(args);
        case 'colab_job_status':
          return await this.runJobStatus(conversationId, args);
        case 'colab_job_stop':
          return await this.runJobStop(conversationId, args);
        case 'colab_upload':
          return await this.runUpload(conversationId, args);
        case 'colab_download':
          return await this.runDownload(conversationId, args);
        case 'colab_ai_control':
          return await this.runAiControl(args);
        case 'colab_machine_control':
          return await this.runMachineControl(args);
        case 'colab_studio_status':
          return await this.runStudioStatus(args);
        case 'colab_studio_generate':
          return await this.runStudioGenerate(args);
        default:
          return failure(`Unknown tool: ${name}`);
      }
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  }

  private async macWorkspace(
    conversationId: string,
    host: ColabRemoteProjectHost | null,
    dir?: string
  ) {
    const id = this.remoteConnections.get(conversationId);
    const root = this.roots.get(conversationId);
    if (
      !id ||
      !root ||
      root === '/' ||
      !host ||
      host.id !== 'ssh:' + id ||
      !this.deps.allowMacWorker ||
      !this.actions.supportsMacWorker() ||
      !(await this.deps.allowMacWorker(id))
    )
      return undefined;
    if (
      dir &&
      (!posix.isAbsolute(dir) ||
        dir.split('/').includes('..') ||
        (posix.normalize(dir) !== root &&
          !posix.normalize(dir).startsWith(root.replace(/\/$/, '') + '/')))
    )
      return undefined;
    return root;
  }

  private async planRun(
    conversationId: string,
    host: ColabRemoteProjectHost | null,
    key: string,
    command: string,
    args: Record<string, unknown>,
    prepare: boolean,
    reserve = false
  ): Promise<WorkRoute & { executed: false; preparing: boolean; next: string }> {
    const timing = readRouteTiming(args);
    const learned = this.history.read(key, 'local');
    if (timing.localSeconds === undefined && learned !== undefined) timing.localSeconds = learned;
    const [projectHost, macRoot] = await Promise.all([
      readProjectHostLoad(host, this.deps.readHostLoad),
      this.macWorkspace(conversationId, host, readOptionalNonEmptyString(args.local_dir)),
    ]);
    const desktop = macRoot ? await readProjectHostLoad(null, this.deps.readHostLoad) : null;
    const plan = this.actions.resolveAutoScaledColabTarget({
      command,
      projectHost,
      sourceOnly: !!host && needsSourceComputer(command),
      ...(desktop
        ? {
            mac: {
              host: desktop,
              supported: this.actions.supportsMacWorker(command),
              running: this.macJobs.running + (this.reservations.get('mac') ?? 0),
              measuredSeconds: this.history.read(key, 'mac'),
              overheadSeconds: this.history.read(key, 'overhead:mac'),
            },
          }
        : {}),
      triggerScale: prepare,
      preparing: this.reservations,
      timing,
      measured: (session) => {
        const run = this.history.read(key, session);
        if (run === undefined) return undefined;
        return (
          run +
          (timing.overheadSeconds === undefined
            ? (this.history.read(key, 'overhead:' + session) ?? 0)
            : 0)
        );
      },
    });
    const route = plan.route;
    if (!route) throw new Error('Çalışma makinesi seçilemedi.');
    if (reserve && route.target === 'colab' && route.session) {
      this.reservations.set(route.session, (this.reservations.get(route.session) ?? 0) + 1);
    }
    if (reserve && route.target === 'mac')
      this.reservations.set('mac', (this.reservations.get('mac') ?? 0) + 1);
    const next =
      route.target === 'mac'
        ? 'Run colab_project_run without workspace from this SSH project. Use relative paths. Only requested new outputs are returned.'
        : route.target === 'local'
          ? 'Use the native shell on the project computer with its normal permissions. Recheck before the next independent step.'
          : route.target === 'wait'
            ? 'No compatible worker is ready. Continue other independent work. Do not substitute an incompatible accelerator.'
            : 'Use the selected Colab session for this step. Do not restart or stop an existing job.';
    return { ...route, executed: false, preparing: plan.triggeredScale, next };
  }

  private async runStatus(
    conversationId: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    const refresh = args.refresh === true;
    const status = refresh
      ? await this.actions.refreshColabQwenStatus()
      : await this.actions.getColabQwenStatus();
    const host = await this.remoteHostFor(conversationId);
    const hostLoad = await readProjectHostLoad(host, this.deps.readHostLoad);
    const mac = await this.macWorkspace(conversationId, host);
    const macHostLoad = mac ? await readProjectHostLoad(null, this.deps.readHostLoad) : null;
    return jsonText({
      ...status,
      offloadMode: status.offloadMode ?? (status.autoOffloadEnabled ? 'hybrid' : 'off'),
      hostLoad,
      ...(host ? { macHostLoad, macWorkerAvailable: !!macHostLoad } : {}),
      workSlot: this.actions.getColabWorkSlotStatus(),
      workSlots: this.actions.listColabWorkSlots(),
      defaultWorkSlotId:
        this.actions.getPrimaryColabWorkspaceId?.() ?? this.actions.getDefaultColabWorkSlotId(),
    });
  }

  /** "workspace" alanını oturum adına çevirir; verilmediyse varsayılan alan kullanılır. */
  private readWorkspace(args: Record<string, unknown>): { session?: string; error?: string } {
    const wanted = readOptionalNonEmptyString(args.workspace);
    if (wanted === undefined) return {};
    const ref = this.actions.resolveColabWorkspaceRef(wanted);
    if (ref?.kind === 'work') return { session: ref.slot.session };
    if (ref?.kind === 'main') return { session: ref.session };
    const open = this.actions
      .listColabWorkSlots()
      .filter((slot) => slot.active)
      .map((slot) => slot.id);
    return {
      error: `No open workspace matches "${wanted}". Open workspaces: ${open.length > 0 ? open.join(', ') : 'none'} (or "main" for the AI machine when it is running).`,
    };
  }

  private async runProject(
    conversationId: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    const localDir = readOptionalNonEmptyString(args.local_dir);
    if (!localDir) return failure('Parameter "local_dir" must be the absolute project path.');
    const command = readOptionalNonEmptyString(args.command);
    if (!command) return failure('Parameter "command" must be a non-empty string.');
    const envResult = readOptionalEnv(args.env);
    if (envResult.error) return failure(envResult.error);
    const timeoutResult = readOptionalPositiveNumber(args.timeout_seconds, 'timeout_seconds');
    if (timeoutResult.error) return failure(timeoutResult.error);
    const download = args.download;
    if (
      download !== undefined &&
      (!Array.isArray(download) ||
        !download.every((entry) => typeof entry === 'string' && entry.trim().length > 0))
    ) {
      return failure('Parameter "download" must be an array of project-relative paths.');
    }
    const label = readOptionalNonEmptyString(args.label);
    const workspace = this.readWorkspace(args);
    if (workspace.error) return failure(workspace.error);
    const host = await this.remoteHostFor(conversationId);
    const key = this.history.key(host, localDir, command);
    let routing: WorkRoute | undefined;
    if (!workspace.session) {
      const plan = await this.planRun(
        conversationId,
        host,
        key,
        commandWithDeviceHint(command, envResult.value),
        args,
        true,
        true
      );
      if (plan.target === 'mac') {
        let task: ReturnType<ColabMacJobs['run']>;
        try {
          const root = await this.macWorkspace(conversationId, host, localDir);
          if (!host || !root) return failure('Mac çalışma izni veya proje bağlantısı değişti.');
          const macRoute: WorkRoute = { target: 'mac', kind: plan.kind, reason: plan.reason };
          const execute = async (signal: AbortSignal) => {
            const started = Date.now();
            const outcome = await this.actions.runMacProject({
              host,
              root,
              localDir,
              command,
              signal,
              ...(Array.isArray(download) ? { download: download as string[] } : {}),
              ...(envResult.value ? { env: envResult.value } : {}),
              ...(timeoutResult.value ? { timeoutSec: timeoutResult.value } : {}),
            });
            if (outcome.result.ok && !outcome.downloads.some((entry) => !entry.ok)) {
              this.history.record(key, 'mac', outcome.result.durationMs / 1000);
              this.history.record(
                key,
                'overhead:mac',
                (Date.now() - started - outcome.result.durationMs) / 1000
              );
            }
            return outcome;
          };
          if (args.background === true) {
            return jsonText({
              routing: macRoute,
              job: this.macJobs.start(conversationId, label, execute),
            });
          }
          task = this.macJobs.run(execute);
        } finally {
          this.releaseReservation('mac');
        }
        return jsonText({
          ...(await task),
          routing: { target: 'mac', kind: plan.kind, reason: plan.reason },
        });
      }
      if (plan.target !== 'colab' || !plan.session) return jsonText(plan);
      workspace.session = plan.session;
      routing = {
        target: plan.target,
        kind: plan.kind,
        reason: plan.reason,
        machine: plan.machine,
        session: plan.session,
      };
    }
    const session = workspace.session;
    try {
      const started = Date.now();
      await this.prepareToolbox(session);
      const result = await this.actions.runProjectOnColab({
        localDir,
        command,
        ...(host ? { host } : {}),
        ...(workspace.session ? { session: workspace.session } : {}),
        ...(args.background === true ? { background: true } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(Array.isArray(download) ? { download: download as string[] } : {}),
        ...(envResult.value !== undefined ? { env: envResult.value } : {}),
        ...(timeoutResult.value !== undefined ? { timeoutSec: timeoutResult.value } : {}),
      });
      if (result.result?.exitCode === 0 && !result.downloads?.some((file) => !file.ok)) {
        this.history.record(key, workspace.session, result.result.durationMs / 1000);
        this.history.record(
          key,
          'overhead:' + workspace.session,
          (Date.now() - started - result.result.durationMs) / 1000
        );
      }
      return jsonText(routing ? { ...result, routing } : result);
    } finally {
      if (routing) this.releaseReservation(session);
    }
  }

  private releaseReservation(session: string) {
    const remaining = (this.reservations.get(session) ?? 1) - 1;
    if (remaining > 0) this.reservations.set(session, remaining);
    else this.reservations.delete(session);
  }

  private async runExec(args: Record<string, unknown>): Promise<AgentToolCallResult> {
    const command = readOptionalNonEmptyString(args.command);
    const script = readOptionalRawNonEmptyString(args.script);
    if (!command && !script) {
      return failure('Either "command" or "script" must be a non-empty string.');
    }
    const modeResult = readOptionalMode(args.mode);
    if (modeResult.error) return failure(modeResult.error);
    const envResult = readOptionalEnv(args.env);
    if (envResult.error) return failure(envResult.error);
    const timeoutResult = readOptionalPositiveNumber(args.timeout_seconds, 'timeout_seconds');
    if (timeoutResult.error) return failure(timeoutResult.error);

    const cwd = readOptionalNonEmptyString(args.cwd);
    const workspace = this.readWorkspace(args);
    if (workspace.error) return failure(workspace.error);
    workspace.session ??= this.actions.resolveAutoScaledColabTarget({
      command: commandWithDeviceHint(command ?? script ?? '', envResult.value),
      preparing: this.reservations,
    }).session;
    await this.prepareToolbox(workspace.session);
    const result = await this.actions.execOnColab({
      ...(workspace.session ? { session: workspace.session } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(script !== undefined ? { script } : {}),
      ...(modeResult.value !== undefined ? { mode: modeResult.value } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(envResult.value !== undefined ? { env: envResult.value } : {}),
      ...(timeoutResult.value !== undefined ? { timeoutSec: timeoutResult.value } : {}),
    });
    return jsonText(result);
  }

  private async runJobStart(args: Record<string, unknown>): Promise<AgentToolCallResult> {
    const command = readOptionalNonEmptyString(args.command);
    const script = readOptionalRawNonEmptyString(args.script);
    if (!command && !script) {
      return failure('Either "command" or "script" must be a non-empty string.');
    }
    const modeResult = readOptionalMode(args.mode);
    if (modeResult.error) return failure(modeResult.error);
    const envResult = readOptionalEnv(args.env);
    if (envResult.error) return failure(envResult.error);

    const cwd = readOptionalNonEmptyString(args.cwd);
    const label = readOptionalNonEmptyString(args.label);
    const workspace = this.readWorkspace(args);
    if (workspace.error) return failure(workspace.error);
    workspace.session ??= this.actions.resolveAutoScaledColabTarget({
      command: commandWithDeviceHint(command ?? script ?? '', envResult.value),
      preparing: this.reservations,
    }).session;
    await this.prepareToolbox(workspace.session);
    const result = await this.actions.startColabJob({
      ...(workspace.session ? { session: workspace.session } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(script !== undefined ? { script } : {}),
      ...(modeResult.value !== undefined ? { mode: modeResult.value } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(envResult.value !== undefined ? { env: envResult.value } : {}),
      ...(label !== undefined ? { label } : {}),
    });
    return jsonText(result);
  }

  private async runJobStatus(
    conversationId: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    const jobId = readOptionalNonEmptyString(args.job_id);
    const tailResult = readOptionalPositiveInt(args.tail_lines, 'tail_lines');
    if (tailResult.error) return failure(tailResult.error);
    if (jobId?.startsWith('mac-') || args.workspace === 'mac')
      return jsonText(this.macJobs.status(conversationId, jobId, tailResult.value));
    if (readOptionalNonEmptyString(args.workspace)?.toLowerCase() === 'all') {
      const cloud = await this.actions.listColabWorkspaceJobs();
      const mac = this.macJobs.status(conversationId);
      return jsonText(
        mac.jobs.length && Array.isArray(cloud)
          ? [...cloud, { workspaceId: 'mac', label: 'Mac', ...mac }]
          : cloud
      );
    }
    const workspace = this.readWorkspace(args);
    if (workspace.error) return failure(workspace.error);
    const result = await this.actions.getColabJobStatus({
      ...(workspace.session ? { session: workspace.session } : {}),
      ...(jobId !== undefined ? { jobId } : {}),
      ...(tailResult.value !== undefined ? { tailLines: tailResult.value } : {}),
    });
    return jsonText(result);
  }

  private async runJobStop(
    conversationId: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    const jobId = readOptionalNonEmptyString(args.job_id);
    if (!jobId) {
      return failure('Parameter "job_id" must be a non-empty string.');
    }
    if (jobId.startsWith('mac-')) return jsonText(this.macJobs.stop(conversationId, jobId));
    const workspace = this.readWorkspace(args);
    if (workspace.error) return failure(workspace.error);
    const result = workspace.session
      ? await this.actions.stopColabJob(jobId, { session: workspace.session })
      : await this.actions.stopColabJob(jobId);
    return jsonText(result);
  }

  private async runUpload(
    conversationId: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    const localPath = readOptionalNonEmptyString(args.local_path);
    if (!localPath) {
      return failure('Parameter "local_path" must be a non-empty path.');
    }
    const remotePath = readOptionalNonEmptyString(args.remote_path);
    const timeoutResult = readOptionalPositiveNumber(args.timeout_seconds, 'timeout_seconds');
    if (timeoutResult.error) return failure(timeoutResult.error);

    const workspace = this.readWorkspace(args);
    if (workspace.error) return failure(workspace.error);
    const host = await this.remoteHostFor(conversationId);
    if (host) {
      return jsonText(
        await this.actions.uploadHostPathToColab({
          host,
          localPath,
          ...(workspace.session ? { session: workspace.session } : {}),
          ...(remotePath !== undefined ? { remotePath } : {}),
        })
      );
    }
    const result = await this.actions.uploadToColab({
      localPath,
      ...(workspace.session ? { session: workspace.session } : {}),
      ...(remotePath !== undefined ? { remotePath } : {}),
      ...(timeoutResult.value !== undefined ? { timeoutSec: timeoutResult.value } : {}),
    });
    return jsonText(result);
  }

  private async runDownload(
    conversationId: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    const remotePath = readOptionalNonEmptyString(args.remote_path);
    if (!remotePath) {
      return failure('Parameter "remote_path" must be a non-empty path.');
    }
    const localPath = readOptionalNonEmptyString(args.local_path);
    if (!localPath) {
      return failure('Parameter "local_path" must be a non-empty path.');
    }
    const timeoutResult = readOptionalPositiveNumber(args.timeout_seconds, 'timeout_seconds');
    if (timeoutResult.error) return failure(timeoutResult.error);

    const workspace = this.readWorkspace(args);
    if (workspace.error) return failure(workspace.error);
    const host = await this.remoteHostFor(conversationId);
    if (host) {
      return jsonText(
        await this.actions.downloadColabPathToHost({
          host,
          remotePath,
          localPath,
          ...(workspace.session ? { session: workspace.session } : {}),
        })
      );
    }
    const result = await this.actions.downloadFromColab({
      remotePath,
      localPath,
      ...(workspace.session ? { session: workspace.session } : {}),
      ...(timeoutResult.value !== undefined ? { timeoutSec: timeoutResult.value } : {}),
    });
    return jsonText(result);
  }

  private async runsOnColabAi(conversationId: string): Promise<boolean> {
    if (!this.deps.resolveConversationProvider) return false;
    try {
      const provider = await this.deps.resolveConversationProvider(conversationId);
      return provider?.trim() === COLAB_AI_PROVIDER_ID;
    } catch {
      return false;
    }
  }

  private async runAiControl(args: Record<string, unknown>): Promise<AgentToolCallResult> {
    const action = args.action;
    if (action !== 'stop' && action !== 'start' && action !== 'switch') {
      return failure('Parameter "action" must be one of "stop", "start", or "switch".');
    }
    const variantResult = readOptionalVariant(args.variant);
    if (variantResult.error) return failure(variantResult.error);
    const familyResult = readOptionalFamily(args.family);
    if (familyResult.error) return failure(familyResult.error);

    if (action === 'stop') {
      const status = await this.actions.stopColabAiEngine();
      return jsonText(status);
    }

    // Makine Medya Stüdyosu'na atanmışsa sohbet modeli ajan tarafından açılmaz; bu, stüdyonun
    // dosyalarını silerdi. Görev değişikliğini yalnız kullanıcı Colab menüsünden yapar.
    const current = await this.actions.getColabQwenStatus();
    if (current.activeSession && current.mainRole === 'media') {
      return failure(COLAB_MAIN_MEDIA_ROLE_MESSAGE);
    }

    if (action === 'start') {
      const startOpts = {
        ...(variantResult.value !== undefined ? { variant: variantResult.value } : {}),
        ...(familyResult.value !== undefined ? { family: familyResult.value } : {}),
      };
      const status = await this.actions.startColabAiEngine(
        Object.keys(startOpts).length > 0 ? startOpts : undefined
      );
      return jsonText(status);
    }

    const targetFamily = familyResult.value;
    let targetVariant = variantResult.value;
    if (!targetVariant && (!targetFamily || targetFamily === current.family)) {
      targetVariant = current.variant === 'uncensored' ? 'original' : 'uncensored';
    }
    const status = await this.actions.startColabAiEngine({
      ...(targetVariant !== undefined ? { variant: targetVariant } : {}),
      ...(targetFamily !== undefined ? { family: targetFamily } : {}),
    });
    return jsonText(status);
  }

  private async runMachineControl(args: Record<string, unknown>): Promise<AgentToolCallResult> {
    const action = args.action;
    if (
      action !== 'start' &&
      action !== 'stop' &&
      action !== 'configure' &&
      action !== 'start_work' &&
      action !== 'stop_work' &&
      action !== 'set_default_work'
    ) {
      return failure(
        'Parameter "action" must be one of "start", "stop", "configure", "start_work", "stop_work" or "set_default_work".'
      );
    }
    if (args.account !== undefined && (typeof args.account !== 'string' || !args.account.trim())) {
      return failure('Parameter "account" must be a non-empty account id.');
    }
    const account = typeof args.account === 'string' ? args.account.trim() : undefined;

    const workspaceName = readOptionalNonEmptyString(args.workspace);
    const workspaceRef = workspaceName
      ? this.actions.resolveColabWorkspaceRef(workspaceName)
      : null;
    const sharesMain = action === 'set_default_work' && workspaceRef?.kind === 'main';
    if (workspaceName && workspaceRef?.kind !== 'work' && !sharesMain && action !== 'start_work') {
      return failure(`No open workspace matches "${workspaceName}".`);
    }

    if (action === 'set_default_work') {
      if (sharesMain) {
        // Yapay zekâ makinesi ortak kullanılır ve birincil olur; yapay zekâ çalışmaya devam eder.
        this.actions.setDefaultColabWorkSlot('main');
        return jsonText({
          defaultWorkSlotId: 'main',
          workSlots: this.actions.listColabWorkSlots(),
        });
      }
      if (workspaceRef?.kind !== 'work') {
        return failure('Parameter "workspace" must name an open workspace.');
      }
      this.actions.setDefaultColabWorkSlot(workspaceRef.slot.id);
      return jsonText({
        defaultWorkSlotId: workspaceRef.slot.id,
        workSlots: this.actions.listColabWorkSlots(),
      });
    }

    if (action === 'stop_work') {
      const slotId =
        workspaceRef?.kind === 'work'
          ? workspaceRef.slot.id
          : (this.actions.getDefaultColabWorkSlotId() ?? undefined);
      if (!slotId) return failure('No work machine (workspace) is open.');
      const moveJobsTo = readOptionalNonEmptyString(args.move_jobs_to);
      return jsonText(
        await this.actions.closeColabWorkspace(slotId, moveJobsTo ? { moveJobsTo } : {})
      );
    }

    if (action === 'start_work') {
      const gpuResult = readOptionalGpu(args.gpu);
      if (gpuResult.error) return failure(gpuResult.error);
      if (args.add_workspace !== undefined && typeof args.add_workspace !== 'boolean') {
        return failure('Parameter "add_workspace" must be a boolean.');
      }
      const status = await this.actions.startColabWorkSlot({
        machine: gpuResult.value ?? 'CPU_HM',
        ...(account ? { account } : {}),
        ...(workspaceRef?.kind === 'work' ? { slotId: workspaceRef.slot.id } : {}),
        ...(args.add_workspace === true && workspaceRef?.kind !== 'work' ? { add: true } : {}),
      });
      return jsonText(status);
    }

    if (action === 'stop') {
      const status = await this.actions.stopColabQwenRuntime();
      return jsonText(status);
    }

    if (action === 'start') {
      const variantResult = readOptionalVariant(args.variant);
      if (variantResult.error) return failure(variantResult.error);
      const familyResult = readOptionalFamily(args.family);
      if (familyResult.error) return failure(familyResult.error);
      const gpuResult = readOptionalGpu(args.gpu);
      if (gpuResult.error) return failure(gpuResult.error);
      if (args.with_ai !== undefined && typeof args.with_ai !== 'boolean') {
        return failure('Parameter "with_ai" must be a boolean.');
      }
      const withAi =
        typeof args.with_ai === 'boolean'
          ? args.with_ai
          : variantResult.value !== undefined || familyResult.value !== undefined;
      if (withAi) {
        const current = await this.actions.getColabQwenStatus();
        if (current.activeSession && current.mainRole === 'media') {
          return failure(COLAB_MAIN_MEDIA_ROLE_MESSAGE);
        }
        const status = await this.actions.ensureColabQwenReady({
          ...(variantResult.value !== undefined ? { variant: variantResult.value } : {}),
          ...(familyResult.value !== undefined ? { family: familyResult.value } : {}),
          ...(gpuResult.value !== undefined ? { gpu: gpuResult.value } : {}),
          ...(account ? { account } : {}),
        });
        return jsonText(status);
      }
      const status = await this.actions.startColabComputeVm(
        gpuResult.value !== undefined || account
          ? {
              ...(gpuResult.value !== undefined ? { gpu: gpuResult.value } : {}),
              ...(account ? { account } : {}),
            }
          : undefined
      );
      return jsonText(status);
    }

    const patch: Partial<ColabComputeConfig> = {};
    if (args.offload_mode !== undefined) {
      if (
        typeof args.offload_mode !== 'string' ||
        !VALID_OFFLOAD_MODES.has(args.offload_mode as ColabOffloadMode)
      ) {
        return failure('Parameter "offload_mode" must be one of "hybrid", "colab_all", or "off".');
      }
      patch.offloadMode = args.offload_mode as ColabOffloadMode;
    }
    if (args.auto_offload !== undefined) {
      if (typeof args.auto_offload !== 'boolean') {
        return failure('Parameter "auto_offload" must be a boolean.');
      }
      patch.autoOffloadEnabled = args.auto_offload;
    }
    if (args.auto_scale !== undefined) {
      if (typeof args.auto_scale !== 'boolean') {
        return failure('Parameter "auto_scale" must be a boolean.');
      }
      patch.autoScaleEnabled = args.auto_scale;
    }
    if (args.compute_idle_minutes !== undefined) {
      const minutes = args.compute_idle_minutes;
      if (
        typeof minutes !== 'number' ||
        !Number.isInteger(minutes) ||
        minutes < 5 ||
        minutes > 720
      ) {
        return failure('Parameter "compute_idle_minutes" must be an integer between 5 and 720.');
      }
      patch.computeIdleTimeoutMinutes = minutes;
    }
    if (args.ai_idle_minutes !== undefined) {
      const minutes = args.ai_idle_minutes;
      if (
        typeof minutes !== 'number' ||
        !Number.isInteger(minutes) ||
        minutes < 5 ||
        minutes > 720
      ) {
        return failure('Parameter "ai_idle_minutes" must be an integer between 5 and 720.');
      }
      patch.aiIdleTimeoutMinutes = minutes;
    }
    if (Object.keys(patch).length === 0) {
      return failure(
        'Provide at least one configuration field: "offload_mode", "auto_offload", "auto_scale", "compute_idle_minutes", or "ai_idle_minutes".'
      );
    }
    const status = await this.actions.updateColabComputeConfig(patch);
    return jsonText(status);
  }

  private async runStudioStatus(args: Record<string, unknown>): Promise<AgentToolCallResult> {
    if (args.refresh !== undefined && typeof args.refresh !== 'boolean') {
      return failure('Parameter "refresh" must be a boolean.');
    }
    const workspace = readOptionalNonEmptyString(args.workspace);
    const status = await this.actions.getMediaStudioStatus({
      ...(workspace !== undefined ? { workspace } : {}),
      ...(args.refresh === true ? { refresh: true } : {}),
    });
    return jsonText(status);
  }

  private async runStudioGenerate(args: Record<string, unknown>): Promise<AgentToolCallResult> {
    const mode = args.mode;
    if (typeof mode !== 'string' || !VALID_STUDIO_MODES.has(mode as MediaStudioMode)) {
      return failure(`Parameter "mode" must be one of ${ALL_STUDIO_MODES.join(', ')}.`);
    }
    const presetId = args.preset_id;
    if (
      typeof presetId !== 'string' ||
      !VALID_STUDIO_PRESET_IDS.has(presetId as MediaStudioPresetId)
    ) {
      return failure(`Parameter "preset_id" must be one of ${ALL_STUDIO_PRESET_IDS.join(', ')}.`);
    }
    const prompt = readOptionalNonEmptyString(args.prompt);
    if (!prompt) {
      return failure('Parameter "prompt" must be a non-empty string.');
    }

    const width = readOptionalIntInRange(args.width, 'width', 256, 2048);
    if (width.error) return failure(width.error);
    const height = readOptionalIntInRange(args.height, 'height', 256, 2048);
    if (height.error) return failure(height.error);
    const steps = readOptionalIntInRange(args.steps, 'steps', 1, 100);
    if (steps.error) return failure(steps.error);
    const cfg = readOptionalNumberInRange(args.cfg, 'cfg', 0.5, 20);
    if (cfg.error) return failure(cfg.error);
    const seed = readOptionalInt(args.seed, 'seed');
    if (seed.error) return failure(seed.error);
    const frames = readOptionalIntInRange(args.frames, 'frames', 17, 161);
    if (frames.error) return failure(frames.error);
    const fps = readOptionalIntInRange(args.fps, 'fps', 8, 60);
    if (fps.error) return failure(fps.error);

    if (args.use_fast_lora !== undefined && typeof args.use_fast_lora !== 'boolean') {
      return failure('Parameter "use_fast_lora" must be a boolean.');
    }

    let referenceImagePaths: string[] | undefined;
    if (args.reference_image_paths !== undefined) {
      if (
        !Array.isArray(args.reference_image_paths) ||
        args.reference_image_paths.length > 4 ||
        !args.reference_image_paths.every(
          (entry) => typeof entry === 'string' && entry.trim().length > 0
        )
      ) {
        return failure(
          'Parameter "reference_image_paths" must be an array of up to 4 non-empty image paths.'
        );
      }
      referenceImagePaths = args.reference_image_paths.map((entry) => entry.trim());
    }

    const negativePrompt = readOptionalNonEmptyString(args.negative_prompt);
    const startImagePath = readOptionalNonEmptyString(args.start_image_path);
    const endImagePath = readOptionalNonEmptyString(args.end_image_path);
    const workspace = readOptionalNonEmptyString(args.workspace);

    const job = await this.actions.startMediaStudioGeneration({
      mode: mode as MediaStudioMode,
      presetId: presetId as MediaStudioPresetId,
      prompt,
      ...(negativePrompt !== undefined ? { negativePrompt } : {}),
      ...(width.value !== undefined ? { width: width.value } : {}),
      ...(height.value !== undefined ? { height: height.value } : {}),
      ...(steps.value !== undefined ? { steps: steps.value } : {}),
      ...(cfg.value !== undefined ? { cfg: cfg.value } : {}),
      ...(seed.value !== undefined ? { seed: seed.value } : {}),
      ...(typeof args.use_fast_lora === 'boolean' ? { useFastLora: args.use_fast_lora } : {}),
      ...(frames.value !== undefined ? { frames: frames.value } : {}),
      ...(fps.value !== undefined ? { fps: fps.value } : {}),
      ...(startImagePath !== undefined ? { startImagePath } : {}),
      ...(endImagePath !== undefined ? { endImagePath } : {}),
      ...(referenceImagePaths !== undefined ? { referenceImagePaths } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
    });
    return jsonText(job);
  }
}

function commandWithDeviceHint(command: string, env?: Record<string, string>): string {
  const device = Object.keys(env ?? {}).find((k) =>
    /^(?:CUDA_VISIBLE_DEVICES|NVIDIA_VISIBLE_DEVICES|TPU_NAME|TPU_WORKER_ID|XRT_TPU_CONFIG)$/.test(
      k
    )
  );
  return device ? device + '=1 ' + command : command;
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalRawNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim().length > 0 ? value : undefined;
}

function readOptionalMode(value: unknown): { value?: 'shell' | 'python'; error?: string } {
  if (value === undefined) return {};
  if (value === 'shell' || value === 'python') return { value };
  return { error: 'Parameter "mode" must be "shell" or "python".' };
}

function readOptionalVariant(value: unknown): { value?: ColabQwenVariant; error?: string } {
  if (value === undefined) return {};
  if (typeof value === 'string' && VALID_VARIANTS.has(value as ColabQwenVariant)) {
    return { value: value as ColabQwenVariant };
  }
  return { error: 'Parameter "variant" must be "original" or "uncensored".' };
}

function readOptionalFamily(value: unknown): { value?: ColabAiFamily; error?: string } {
  if (value === undefined) return {};
  if (typeof value === 'string' && VALID_AI_FAMILIES.has(value as ColabAiFamily)) {
    return { value: value as ColabAiFamily };
  }
  return { error: `Parameter "family" must be one of ${ALL_AI_FAMILIES.join(', ')}.` };
}

function readOptionalGpu(value: unknown): { value?: ColabGpuTier; error?: string } {
  if (value === undefined) return {};
  if (typeof value === 'string' && VALID_GPU_TIERS.has(value as ColabGpuTier)) {
    return { value: value as ColabGpuTier };
  }
  return { error: `Parameter "gpu" must be one of ${ALL_GPU_TIERS.join(', ')}.` };
}

function readOptionalPositiveNumber(
  value: unknown,
  field: string
): { value?: number; error?: string } {
  if (value === undefined) return {};
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return { error: `Parameter "${field}" must be a positive number.` };
  }
  return { value };
}

function readOptionalPositiveInt(
  value: unknown,
  field: string
): { value?: number; error?: string } {
  if (value === undefined) return {};
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return { error: `Parameter "${field}" must be a positive integer.` };
  }
  return { value };
}

function readOptionalInt(value: unknown, field: string): { value?: number; error?: string } {
  if (value === undefined) return {};
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { error: `Parameter "${field}" must be an integer.` };
  }
  return { value };
}

function readOptionalIntInRange(
  value: unknown,
  field: string,
  min: number,
  max: number
): { value?: number; error?: string } {
  if (value === undefined) return {};
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return { error: `Parameter "${field}" must be an integer between ${min} and ${max}.` };
  }
  return { value };
}

function readOptionalNumberInRange(
  value: unknown,
  field: string,
  min: number,
  max: number
): { value?: number; error?: string } {
  if (value === undefined) return {};
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    return { error: `Parameter "${field}" must be a number between ${min} and ${max}.` };
  }
  return { value };
}

function readOptionalEnv(value: unknown): { value?: Record<string, string>; error?: string } {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { error: 'Parameter "env" must be an object of string key-value pairs.' };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string') {
      return { error: `Environment variable "${k}" must have a string value.` };
    }
    out[k] = v;
  }
  return { value: out };
}

function jsonText(value: unknown): AgentToolCallResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function failure(message: string): AgentToolCallResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}
