import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const colabMocks = vi.hoisted(() => ({
  getColabQwenStatus: vi.fn(),
  getMainColabSession: vi.fn(() => 'qwen4'),
  mainColabBinary: vi.fn(() => '/usr/local/bin/colab'),
  recordColabComputeActivity: vi.fn(),
  startColabAiEngine: vi.fn(),
  stopColabAiEngine: vi.fn(),
  assignColabMainMachineToMedia: vi.fn(),
  isColabMainAssignedToMedia: vi.fn(() => true),
  markColabMainAssignedToMedia: vi.fn(),
  addColabSshForward: vi.fn(),
  cancelColabSshForward: vi.fn(),
  ensureColabSshMaster: vi.fn(),
  runColabSshCommand: vi.fn(),
  listColabWorkSlots: vi.fn(),
  resolveColabComputeTarget: vi.fn(),
  resolveColabWorkspaceRef: vi.fn(),
  startColabWorkSlot: vi.fn(),
  colabWorkSlotLabel: vi.fn((slot: { machine?: string | null }) => slot.machine ?? 'Colab'),
  checkComfyHealth: vi.fn(),
  queueComfyPrompt: vi.fn(),
  getComfyHistory: vi.fn(),
  getComfyQueue: vi.fn(),
  interruptComfy: vi.fn(),
  uploadComfyImage: vi.fn(),
  downloadComfyOutputFile: vi.fn(),
}));

vi.mock('../agents/impl/qwen-colab/runtime', () => ({
  getColabQwenStatus: colabMocks.getColabQwenStatus,
  getMainColabSession: colabMocks.getMainColabSession,
  mainColabBinary: colabMocks.mainColabBinary,
  recordColabComputeActivity: colabMocks.recordColabComputeActivity,
  startColabAiEngine: colabMocks.startColabAiEngine,
  stopColabAiEngine: colabMocks.stopColabAiEngine,
  assignColabMainMachineToMedia: colabMocks.assignColabMainMachineToMedia,
  isColabMainAssignedToMedia: colabMocks.isColabMainAssignedToMedia,
  markColabMainAssignedToMedia: colabMocks.markColabMainAssignedToMedia,
  isColabAiStartingPhase: (phase: string) =>
    [
      'starting_vm',
      'uploading_engine',
      'downloading_model',
      'starting_server',
      'opening_tunnel',
    ].includes(phase),
}));

vi.mock('../agents/impl/qwen-colab/ssh', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    addColabSshForward: colabMocks.addColabSshForward,
    cancelColabSshForward: colabMocks.cancelColabSshForward,
    ensureColabSshMaster: colabMocks.ensureColabSshMaster,
    runColabSshCommand: colabMocks.runColabSshCommand,
  };
});

vi.mock('../agents/impl/qwen-colab/work-slot', () => ({
  colabWorkSlotLabel: colabMocks.colabWorkSlotLabel,
  listColabWorkSlots: colabMocks.listColabWorkSlots,
  resolveColabComputeTarget: colabMocks.resolveColabComputeTarget,
  resolveColabWorkspaceRef: colabMocks.resolveColabWorkspaceRef,
  startColabWorkSlot: colabMocks.startColabWorkSlot,
}));

vi.mock('./comfy-client', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    checkComfyHealth: colabMocks.checkComfyHealth,
    queueComfyPrompt: colabMocks.queueComfyPrompt,
    getComfyHistory: colabMocks.getComfyHistory,
    getComfyQueue: colabMocks.getComfyQueue,
    interruptComfy: colabMocks.interruptComfy,
    uploadComfyImage: colabMocks.uploadComfyImage,
    downloadComfyOutputFile: colabMocks.downloadComfyOutputFile,
  };
});

import { extractComfyOutputFiles } from './comfy-client';
import {
  addMediaStudioGalleryItem,
  deleteMediaStudioGalleryItem,
  getMediaStudioOutputDir,
  isPathInsideOutputDir,
  listMediaStudioGallery,
  type MediaStudioGalleryItem,
} from './gallery';
import {
  ColabMediaStudioManager,
  MAIN_MACHINE_NOT_MEDIA_MESSAGE,
  STUDIO_DOWNLOAD_STATE_DIR,
  buildComfyBootstrapScript,
  buildModelDownloadScript,
  buildRemoteInspectScript,
  sanitizeLoraFilename,
  validateCustomLoraUrl,
} from './runtime';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sovra-media-studio-test-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('media-studio runtime scripts & helpers', () => {
  it('builds a Blackwell-safe ComfyUI v0.48.0 bootstrap script with torch/triton constraints and transitive deps', () => {
    const script = buildComfyBootstrapScript();

    expect(script).toContain('v0.48.0');
    expect(script).toContain('https://github.com/Comfy-Org/ComfyUI.git');
    expect(script).toContain('/content/ComfyUI');
    expect(script).toContain('--use-pytorch-cross-attention');
    expect(script).toContain('--disable-auto-launch');
    expect(script).toContain('--listen 127.0.0.1');
    expect(script).toContain('/content/comfyui.pid');
    expect(script).toContain('/content/comfyui.log');

    // Pins torch/torchvision/torchaudio/triton into a constraints file so transitive deps install safely
    expect(script).toContain('/tmp/comfyui-torch-constraints.txt');
    expect(script).toContain('PIN_PKGS = ("torch", "torchvision", "torchaudio", "triton")');
    expect(script).toContain('md.version(pkg)');
    expect(script).toContain('for spec in safe_reqs + list(extra_pkgs):');
    expect(script).toContain(
      'subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-c", str(constraints_file), "-r", str(filtered_file)], check=True)'
    );
    expect(script).not.toContain('--no-deps');
    expect(script).not.toContain('check=False');

    // Excludes torch/torchvision/torchaudio/xformers/triton from requirements.txt
    expect(script).toContain('FORBIDDEN_RE');
    expect(script).toContain('torch|torchvision|torchaudio|xformers|triton');
    expect(script).not.toMatch(/pip\s+install[^\n]*\bxformers\b/i);
    expect(script).not.toMatch(/pip\s+install[^\n]*\btorch(?:vision|audio)?\b/i);
  });

  it('builds a detached model download script writing atomic progress JSON', () => {
    const script = buildModelDownloadScript(
      'dl_flux2_test',
      [
        {
          source: 'hf',
          repo: 'Comfy-Org/flux2-dev',
          remotePath: 'split_files/vae/flux2-vae.safetensors',
          targetSubdir: 'vae',
          localName: 'flux2-vae.safetensors',
          sizeBytesHint: 365_000_000,
        },
      ],
      { kind: 'preset', presetId: 'flux2-dev-fp8', label: 'FLUX.2 FP8' }
    );

    expect(script).toContain(STUDIO_DOWNLOAD_STATE_DIR);
    expect(script).toContain('dl_flux2_test.py');
    expect(script).toContain('hf_hub_download');
    expect(script).toContain('os.replace');
    expect(script).toContain('flux2-vae.safetensors');
    expect(script).toContain('nohup python3');
  });

  it('generates downloader Python that actually compiles (no stray nonlocal at module scope)', () => {
    const script = buildModelDownloadScript(
      'dl_compile_check',
      [
        {
          source: 'url',
          url: 'https://example.com/a.safetensors',
          targetSubdir: 'loras',
          localName: 'a.safetensors',
        },
      ],
      { kind: 'custom_lora', label: 'A' }
    );
    const match = /<<'PYEOF'[^\n]*\n([\s\S]*?)\nPYEOF/.exec(script);
    expect(match?.[1]).toBeTruthy();
    const python = match![1]!;
    expect(python).not.toMatch(/\bnonlocal\s+total_bytes\b/);
    expect(python).toMatch(/\bglobal\s+total_bytes\b/);
    const check = spawnSync('python3', ['-c', 'import ast,sys; ast.parse(sys.stdin.read())'], {
      input: python,
      encoding: 'utf8',
    });
    // python3 yoksa (ör. sade CI) derleme denetimi atlanır; metin denetimleri yine geçerlidir.
    if (!check.error) {
      expect(check.stderr).toBe('');
      expect(check.status).toBe(0);
    }
  });

  it('builds a single-shot remote inspect script covering ComfyUI, disk, VRAM, models, and downloads', () => {
    const script = buildRemoteInspectScript({ port: 8188 });
    expect(script).toContain('/system_stats');
    expect(script).toContain('nvidia-smi');
    expect(script).toContain('disk_usage');
    expect(script).toContain('installedFiles');
    expect(script).toContain('installedLoras');
    expect(script).toContain('downloads');
  });

  it('validates custom LoRA URLs and sanitizes filenames strictly', () => {
    expect(() => validateCustomLoraUrl('http://example.com/model.safetensors')).toThrow(/HTTPS/i);
    expect(() => validateCustomLoraUrl('not-a-url')).toThrow();

    const okUrl = validateCustomLoraUrl(
      'https://huggingface.co/user/repo/resolve/main/style_v1.safetensors'
    );
    expect(sanitizeLoraFilename(undefined, okUrl)).toBe('style_v1.safetensors');
    expect(sanitizeLoraFilename('../../evil/my lora!@#.bin', okUrl)).toBe('my_lora___.safetensors');
  });

  it('extracts both image and video outputs from ComfyUI history entries (images, videos, gifs)', () => {
    const files = extractComfyOutputFiles({
      status: { completed: true, status_str: 'success' },
      outputs: {
        '12': {
          images: [
            { filename: 'sovra_flux2_00001_.png', subfolder: '', type: 'output' },
            { filename: 'sovra_wan22_00001_.mp4', subfolder: 'video', type: 'output' },
          ],
        },
        '15': {
          videos: [{ filename: 'sovra_wan22_00001_.mp4', subfolder: 'video', type: 'output' }],
          gifs: [{ filename: 'preview.webm', subfolder: 'video', type: 'output' }],
        },
      },
    });

    expect(files).toEqual([
      { filename: 'sovra_flux2_00001_.png', subfolder: '', type: 'output', kind: 'image' },
      { filename: 'sovra_wan22_00001_.mp4', subfolder: 'video', type: 'output', kind: 'video' },
      { filename: 'preview.webm', subfolder: 'video', type: 'output', kind: 'video' },
    ]);
  });

  it('persists gallery metadata atomically and enforces output-directory path safety on delete', () => {
    const rootDir = createTempDir();
    const env = { SOVRA_MEDIA_STUDIO_DIR: rootDir };
    const outDir = getMediaStudioOutputDir(env);

    const safeFile = join(outDir, 'sample.png');
    const outsideFile = join(rootDir, 'do-not-delete.txt');
    writeFileSync(outsideFile, 'precious', 'utf8');

    const item1: MediaStudioGalleryItem = {
      id: 'item-1',
      kind: 'image',
      mode: 'flux2_txt2img',
      presetId: 'flux2-dev-fp8',
      presetName: 'FLUX.2 Dev FP8',
      prompt: 'first',
      filePath: safeFile,
      filename: 'sample.png',
      sizeBytes: 128,
      width: 1024,
      height: 1024,
      steps: 20,
      cfg: 4,
      seed: 1,
      createdAt: 1000,
    };

    const itemOutside: MediaStudioGalleryItem = {
      ...item1,
      id: 'item-outside',
      prompt: 'outside',
      filePath: outsideFile,
      filename: 'do-not-delete.txt',
      createdAt: 2000,
    };

    addMediaStudioGalleryItem(item1, env);
    addMediaStudioGalleryItem(itemOutside, env);

    mkdirSync(outDir, { recursive: true });
    writeFileSync(safeFile, 'png-bytes', 'utf8');

    expect(isPathInsideOutputDir(safeFile, env)).toBe(true);
    expect(isPathInsideOutputDir(outsideFile, env)).toBe(false);

    const listed = listMediaStudioGallery(env);
    expect(listed.map((i) => i.id)).toEqual(['item-outside', 'item-1']);

    expect(deleteMediaStudioGalleryItem('item-1', env).deleted).toBe(true);
    expect(existsSync(safeFile)).toBe(false);

    expect(deleteMediaStudioGalleryItem('item-outside', env).deleted).toBe(true);
    expect(existsSync(outsideFile)).toBe(true);
    expect(listMediaStudioGallery(env)).toEqual([]);
  });
});

describe('ColabMediaStudioManager multi-workspace tunnel isolation', () => {
  const workSlot = {
    id: 'sovra-is',
    session: 'sovra-is',
    active: true,
    phase: 'running',
    account: null,
    machine: 'L4' as const,
    stageLabel: 'L4',
    error: null,
    hardware: {
      gpuName: 'NVIDIA L4',
      gpuShort: 'L4',
      vramTotalMb: 23034,
      vramUsedMb: 512,
      gpuUtilPct: 0,
      cpuCores: 12,
      ramGb: 53,
    },
    guardActive: true,
    startedAt: Date.now(),
    startBalance: 100,
    updatedAt: Date.now(),
  };

  function setupTwoWorkspaces() {
    colabMocks.getColabQwenStatus.mockReturnValue({
      activeSession: true,
      aiStatus: 'stopped',
      serverHealthy: false,
      machine: 'G4',
      hardware: {
        gpuName: 'NVIDIA RTX PRO 6000 Blackwell',
        gpuShort: 'G4',
        vramTotalMb: 97887,
        vramUsedMb: 1024,
        gpuUtilPct: 0,
        cpuCores: 48,
        ramGb: 176.9,
      },
    });
    colabMocks.listColabWorkSlots.mockReturnValue([workSlot]);
    colabMocks.resolveColabWorkspaceRef.mockImplementation((ref?: string | null) => {
      if (ref === 'main' || ref === 'qwen4') return { kind: 'main', session: 'qwen4' };
      if (ref === 'sovra-is' || ref === 'L4') return { kind: 'work', slot: workSlot };
      return null;
    });
    colabMocks.resolveColabComputeTarget.mockImplementation((session?: string) => ({
      colabBin: session === 'sovra-is' ? '/usr/local/bin/colab-work' : '/usr/local/bin/colab',
      session: session ?? 'qwen4',
    }));
  }

  it('refuses to set up the studio on the main machine while it is assigned to chat AI', async () => {
    setupTwoWorkspaces();
    colabMocks.isColabMainAssignedToMedia.mockReturnValue(false);
    const manager = new ColabMediaStudioManager();
    try {
      await expect(manager.bootstrap({ workspace: 'main' })).rejects.toThrow(
        MAIN_MACHINE_NOT_MEDIA_MESSAGE
      );
      await expect(
        manager.downloadPreset({ presetId: 'flux2-klein-4b', workspace: 'main' })
      ).rejects.toThrow(MAIN_MACHINE_NOT_MEDIA_MESSAGE);
    } finally {
      colabMocks.isColabMainAssignedToMedia.mockReturnValue(true);
    }
  });

  it('assigns the main machine to media before bootstrapping it', async () => {
    setupTwoWorkspaces();
    colabMocks.assignColabMainMachineToMedia.mockResolvedValue(undefined);
    colabMocks.runColabSshCommand.mockResolvedValue({ stdout: '{}', stderr: '', code: 0 });
    const manager = new ColabMediaStudioManager();
    const status = await manager.assignMainMachine({ presetId: 'flux2-klein-9b-uncensored' });
    expect(colabMocks.assignColabMainMachineToMedia).toHaveBeenCalledTimes(1);
    expect(status.workspace).toBe('main');
    expect(status.phase).toBe('bootstrapping');
  });

  it('bypasses status cache on workspace switch and never leaks main tunnel health to another VM', async () => {
    setupTwoWorkspaces();
    const manager = new ColabMediaStudioManager();

    // Bootstrap main workspace so activeForward is bound to qwen4
    colabMocks.ensureColabSshMaster.mockResolvedValue(true);
    colabMocks.addColabSshForward.mockResolvedValue({ ok: true, stderr: '' });
    colabMocks.cancelColabSshForward.mockResolvedValue(undefined);
    colabMocks.checkComfyHealth.mockResolvedValue({ ok: true, version: '0.48.0' });
    colabMocks.runColabSshCommand.mockImplementation(
      async (_bin: string, session: string, args: string[]) => {
        if (args[0]?.includes('COMFY_READY')) {
          return { stdout: 'COMFY_READY\n', stderr: '', code: 0 };
        }
        if (session === 'qwen4') {
          return {
            stdout: JSON.stringify({
              comfyRunning: true,
              comfyPid: 101,
              comfyVersion: '0.48.0',
              freeDiskGb: 150,
              totalDiskGb: 235,
              gpuName: 'NVIDIA RTX PRO 6000 Blackwell',
              vramTotalGb: 95.6,
              vramUsedGb: 2.0,
              installedFiles: [],
              installedLoras: [],
              downloads: [],
            }),
            stderr: '',
            code: 0,
          };
        }
        // sovra-is does NOT have ComfyUI running
        return {
          stdout: JSON.stringify({
            comfyRunning: false,
            comfyPid: null,
            comfyVersion: null,
            freeDiskGb: 80,
            totalDiskGb: 112,
            gpuName: 'NVIDIA L4',
            vramTotalGb: 22.5,
            vramUsedGb: 0.5,
            installedFiles: [],
            installedLoras: [],
            downloads: [],
          }),
          stderr: '',
          code: 0,
        };
      }
    );

    const mainStatus = await manager.bootstrap({ workspace: 'main' });
    expect(mainStatus.workspace).toBe('main');
    expect(mainStatus.comfyRunning).toBe(true);
    expect(mainStatus.tunnelOpen).toBe(true);
    expect(mainStatus.phase).toBe('ready');

    colabMocks.checkComfyHealth.mockClear();

    // Immediately switch to sovra-is (within 1500ms cache window, refresh omitted):
    // must bypass main's cache, must NOT probe main's tunnel, and must report idle/stopped.
    const workStatus = await manager.getStatus({ workspace: 'sovra-is' });
    expect(workStatus.workspace).toBe('sovra-is');
    expect(workStatus.session).toBe('sovra-is');
    expect(workStatus.comfyRunning).toBe(false);
    expect(workStatus.tunnelOpen).toBe(false);
    expect(workStatus.phase).toBe('idle');
    expect(colabMocks.checkComfyHealth).not.toHaveBeenCalled();

    // Even if inspect on the bound workspace says comfyRunning: false while local health returns ok,
    // never infer comfyRunning = true from a stale local listener.
    colabMocks.runColabSshCommand.mockResolvedValueOnce({
      stdout: JSON.stringify({
        comfyRunning: false,
        comfyPid: null,
        comfyVersion: null,
        freeDiskGb: 150,
        totalDiskGb: 235,
        gpuName: 'NVIDIA RTX PRO 6000 Blackwell',
        vramTotalGb: 95.6,
        vramUsedGb: 1.0,
        installedFiles: [],
        installedLoras: [],
        downloads: [],
      }),
      stderr: '',
      code: 0,
    });
    const staleMainStatus = await manager.getStatus({ workspace: 'main', refresh: true });
    expect(staleMainStatus.comfyRunning).toBe(false);
    expect(staleMainStatus.tunnelOpen).toBe(false);
    expect(staleMainStatus.phase).toBe('idle');
  });

  it('re-points SSH forward to target workspace in startGeneration when switching VMs', async () => {
    setupTwoWorkspaces();
    const manager = new ColabMediaStudioManager();

    colabMocks.ensureColabSshMaster.mockResolvedValue(true);
    colabMocks.addColabSshForward.mockResolvedValue({ ok: true, stderr: '' });
    colabMocks.cancelColabSshForward.mockResolvedValue(undefined);
    colabMocks.checkComfyHealth.mockResolvedValue({ ok: true, version: '0.48.0' });
    colabMocks.queueComfyPrompt.mockResolvedValue('prompt-123');
    colabMocks.getComfyHistory.mockResolvedValue(null);
    colabMocks.getComfyQueue.mockResolvedValue({ running: [[0, 'prompt-123']], pending: [] });
    colabMocks.interruptComfy.mockResolvedValue(true);

    const installedKlein4b = [
      'diffusion_models/flux-2-klein-4b.safetensors',
      'text_encoders/qwen_3_4b_fp4_flux2.safetensors',
      'vae/flux2-vae.safetensors',
    ];

    colabMocks.runColabSshCommand.mockImplementation(
      async (_bin: string, _session: string, args: string[]) => {
        if (args[0]?.includes('COMFY_READY')) {
          return { stdout: 'COMFY_READY\n', stderr: '', code: 0 };
        }
        return {
          stdout: JSON.stringify({
            comfyRunning: true,
            comfyPid: 202,
            comfyVersion: '0.48.0',
            freeDiskGb: 80,
            totalDiskGb: 112,
            gpuName: 'NVIDIA L4',
            vramTotalGb: 22.5,
            vramUsedGb: 2.0,
            installedFiles: installedKlein4b,
            installedLoras: [],
            downloads: [],
          }),
          stderr: '',
          code: 0,
        };
      }
    );

    // First bootstrap main (binds forward to qwen4)
    await manager.bootstrap({ workspace: 'main' });
    colabMocks.addColabSshForward.mockClear();
    colabMocks.cancelColabSshForward.mockClear();

    // Now start generation explicitly on sovra-is -> must cancel qwen4 forward & open sovra-is forward!
    const job = await manager.startGeneration({
      mode: 'flux2_txt2img',
      presetId: 'flux2-klein-4b',
      prompt: 'A minimalist glass greenhouse at dawn',
      workspace: 'sovra-is',
      seed: 42,
    });

    expect(job.promptId).toBe('prompt-123');
    expect(colabMocks.cancelColabSshForward).toHaveBeenCalledWith(
      '/usr/local/bin/colab',
      'qwen4',
      expect.stringContaining(':8188')
    );
    expect(colabMocks.addColabSshForward).toHaveBeenCalledWith(
      '/usr/local/bin/colab-work',
      'sovra-is',
      expect.stringContaining(':8188')
    );

    // Cleanly stop background monitor before test finishes
    await manager.cancelGeneration(job.id);
  });
});
