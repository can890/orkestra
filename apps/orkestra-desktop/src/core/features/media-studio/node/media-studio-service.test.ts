import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@orkestra/plugins/media-studio', () => ({
  COMFYUI_LOCAL_PORT: 18188,
  COMFYUI_TARGET_VERSION: 'v0.48.0',
  COMFYUI_REPO_URL: 'https://github.com/Comfy-Org/ComfyUI.git',
  DEFAULT_WAN22_NEGATIVE_PROMPT: 'blurry, low quality',
  MEDIA_STUDIO_PRESETS: [],
  getMediaStudioStatus: vi.fn(),
  bootstrapMediaStudio: vi.fn(),
  stopMediaStudioServer: vi.fn(),
  toggleAiOnMainWorkspace: vi.fn(),
  assignMainMachineToMedia: vi.fn(),
  downloadMediaStudioPreset: vi.fn(),
  deleteMediaStudioPreset: vi.fn(),
  downloadCustomLora: vi.fn(),
  startMediaStudioGeneration: vi.fn(),
  cancelMediaStudioGeneration: vi.fn(),
  listMediaStudioGallery: vi.fn(() => []),
  deleteMediaStudioGalleryItem: vi.fn(() => ({ deleted: true })),
  getMediaStudioOutputDir: vi.fn(() => '/tmp/sovra-media-studio/outputs'),
}));

import type {
  MediaStudioCatalogDto,
  MediaStudioDownloadJobDto,
  MediaStudioGalleryItemDto,
  MediaStudioGenerationJobDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';
import type {
  MediaStudioDownloadJob,
  MediaStudioGalleryItem,
  MediaStudioGenerationJob,
  MediaStudioStatus,
} from '@orkestra/plugins/media-studio';
import {
  assertPathInsideMediaStudioOutputDir,
  assertSafeComfyUiUrl,
  mapStatusToDto,
  MediaStudioService,
  type MediaStudioEnginePort,
} from './media-studio-service';

const OUTPUT_DIR = '/Users/tester/.sovra/media-studio/outputs';

function sampleStatus(overrides: Partial<MediaStudioStatusDto> = {}): MediaStudioStatusDto {
  return {
    phase: 'ready',
    stageLabel: 'ComfyUI hazır',
    error: null,
    workspaceId: 'sovra-is',
    session: 'sovra-is',
    workspaces: [],
    comfyInstalled: true,
    comfyRunning: true,
    comfyVersion: 'v0.48.0',
    comfyUrl: 'http://127.0.0.1:18188',
    localPort: 18188,
    gpuName: 'NVIDIA RTX PRO 6000',
    vramTotalMb: 98304,
    vramUsedMb: 12000,
    diskFreeGb: 180,
    diskTotalGb: 250,
    aiRunningOnTarget: false,
    installedPresets: ['flux2-dev-fp8'],
    installedFastLoras: [],
    installedCustomLoras: [],
    activeDownload: null,
    activeGeneration: null,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function sampleCatalog(): MediaStudioCatalogDto {
  return {
    comfyVersion: 'v0.48.0',
    comfyRepo: 'https://github.com/Comfy-Org/ComfyUI.git',
    presets: [],
    defaultNegativePrompt: 'blurry, low quality',
  };
}

function sampleDownloadJob(): MediaStudioDownloadJobDto {
  return {
    jobId: 'dl-1',
    presetId: 'flux2-dev-fp8',
    label: 'FLUX.2 Dev FP8',
    status: 'running',
    progressPct: 45,
    currentFile: 'flux2_dev_fp8mixed.safetensors',
    logTail: 'downloading...',
    error: null,
    startedAt: 1_700_000_000_000,
    finishedAt: null,
  };
}

function sampleGenerationJob(): MediaStudioGenerationJobDto {
  return {
    jobId: 'gen-1',
    promptId: 'prompt-1',
    mode: 'flux2_txt2img',
    presetId: 'flux2-dev-fp8',
    prompt: 'cinematic Istanbul sunset',
    status: 'running',
    progressPct: 30,
    step: 6,
    totalSteps: 20,
    stageLabel: 'Üretiliyor (6/20)',
    error: null,
    output: null,
    startedAt: 1_700_000_000_000,
    finishedAt: null,
  };
}

function sampleGalleryItem(): MediaStudioGalleryItemDto {
  return {
    id: 'item-1',
    kind: 'image',
    filePath: join(OUTPUT_DIR, 'flux2_001.png'),
    fileName: 'flux2_001.png',
    mimeType: 'image/png',
    sizeBytes: 1_234_567,
    width: 1024,
    height: 1024,
    durationSec: null,
    fps: null,
    mode: 'flux2_txt2img',
    presetId: 'flux2-dev-fp8',
    prompt: 'cinematic Istanbul sunset',
    negativePrompt: null,
    seed: 42,
    steps: 20,
    cfg: 4,
    useFastLora: false,
    createdAt: 1_700_000_000_000,
  };
}

function createHarness() {
  const engine: MediaStudioEnginePort = {
    catalog: vi.fn(() => sampleCatalog()),
    status: vi.fn(async () => sampleStatus()),
    bootstrap: vi.fn(async () => sampleStatus({ phase: 'bootstrapping' })),
    stopServer: vi.fn(async () => sampleStatus({ phase: 'stopped', comfyRunning: false })),
    toggleAiOnMain: vi.fn(async () => sampleStatus({ aiRunningOnTarget: false })),
    assignMainMachine: vi.fn(async () => sampleStatus({ mainRole: 'media' })),
    downloadPreset: vi.fn(async () => sampleDownloadJob()),
    deletePreset: vi.fn(async () => sampleStatus({ installedPresets: [] })),
    downloadCustomLora: vi.fn(async () => sampleDownloadJob()),
    generate: vi.fn(async () => sampleGenerationJob()),
    cancelGeneration: vi.fn(async () => sampleStatus({ activeGeneration: null })),
    listGallery: vi.fn(async () => [sampleGalleryItem()]),
    deleteGalleryItem: vi.fn(async () => ({ deleted: true })),
    getOutputDir: vi.fn(() => OUTPUT_DIR),
  };

  const pickImage = vi.fn<() => Promise<string | null>>(async () => '/Users/tester/ref.png');
  const showItemInFolder = vi.fn<(filePath: string) => void>();
  const openExternal = vi.fn<(url: string) => Promise<void>>(async () => undefined);

  const service = new MediaStudioService({
    engine,
    pickImage,
    showItemInFolder,
    openExternal,
  });

  return { service, engine, pickImage, showItemInFolder, openExternal };
}

describe('MediaStudioService', () => {
  it('delegates catalog, lifecycle, downloads, generation, and gallery operations to engine', async () => {
    const { service, engine } = createHarness();

    expect(service.catalog()).toMatchObject({ comfyVersion: 'v0.48.0' });
    expect(await service.status({ workspace: 'sovra-is', refresh: true })).toMatchObject({
      phase: 'ready',
    });
    expect(engine.status).toHaveBeenCalledWith({ workspace: 'sovra-is', refresh: true });

    await service.bootstrap({ workspace: 'sovra-is', pauseAiIfNeeded: true });
    expect(engine.bootstrap).toHaveBeenCalledWith({ workspace: 'sovra-is', pauseAiIfNeeded: true });

    await service.stopServer({ workspace: 'sovra-is' });
    expect(engine.stopServer).toHaveBeenCalledWith({ workspace: 'sovra-is' });

    await service.toggleAiOnMain({ action: 'pause' });
    expect(engine.toggleAiOnMain).toHaveBeenCalledWith({ action: 'pause' });

    await service.downloadPreset({
      presetId: 'flux2-dev-fp8',
      includeFastLora: true,
      workspace: 'sovra-is',
    });
    expect(engine.downloadPreset).toHaveBeenCalledWith({
      presetId: 'flux2-dev-fp8',
      includeFastLora: true,
      workspace: 'sovra-is',
    });

    await service.deletePreset({ presetId: 'flux2-dev-fp8' });
    expect(engine.deletePreset).toHaveBeenCalledWith({ presetId: 'flux2-dev-fp8' });

    await service.deletePreset({
      presetId: 'flux2-dev-fp8',
      keepFilesFor: ['flux2-klein-9b-uncensored'],
    });
    expect(engine.deletePreset).toHaveBeenLastCalledWith({
      presetId: 'flux2-dev-fp8',
      keepFilesFor: ['flux2-klein-9b-uncensored'],
    });

    const assigned = await service.assignMainMachine({ presetId: 'flux2-klein-9b-uncensored' });
    expect(engine.assignMainMachine).toHaveBeenCalledWith({
      presetId: 'flux2-klein-9b-uncensored',
    });
    expect(assigned.mainRole).toBe('media');

    await service.downloadCustomLora({
      url: 'https://huggingface.co/org/repo/resolve/main/style.safetensors',
      fileName: 'style.safetensors',
    });
    expect(engine.downloadCustomLora).toHaveBeenCalledWith({
      url: 'https://huggingface.co/org/repo/resolve/main/style.safetensors',
      fileName: 'style.safetensors',
    });

    const genReq = {
      mode: 'flux2_txt2img' as const,
      presetId: 'flux2-dev-fp8' as const,
      prompt: 'neon rainy alley',
      width: 1024,
      height: 1024,
    };
    expect(await service.generate(genReq)).toMatchObject({ jobId: 'gen-1' });
    expect(engine.generate).toHaveBeenCalledWith(genReq);

    await service.cancelGeneration({ jobId: 'gen-1' });
    expect(engine.cancelGeneration).toHaveBeenCalledWith({ jobId: 'gen-1' });

    expect(await service.listGallery()).toHaveLength(1);
    expect(await service.deleteGalleryItem({ id: 'item-1' })).toEqual({ deleted: true });
    expect(engine.deleteGalleryItem).toHaveBeenCalledWith('item-1');
  });

  it('picks an image via injected dialog handler and normalizes empty values to null', async () => {
    const { service, pickImage } = createHarness();
    expect(await service.pickImage()).toEqual({ path: '/Users/tester/ref.png' });

    pickImage.mockResolvedValueOnce(null);
    expect(await service.pickImage()).toEqual({ path: null });

    pickImage.mockResolvedValueOnce('   ');
    expect(await service.pickImage()).toEqual({ path: null });
  });

  it('reveals output files strictly inside the media studio output directory', () => {
    const { service, showItemInFolder } = createHarness();
    const validFile = join(OUTPUT_DIR, '2026', 'flux2_out.png');

    expect(service.revealOutput({ filePath: validFile })).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledWith(validFile);
  });

  it('rejects path traversal and out-of-directory paths in revealOutput', () => {
    const { service, showItemInFolder } = createHarness();

    const badPaths = [
      '',
      '   ',
      OUTPUT_DIR,
      `${OUTPUT_DIR}/..`,
      `${OUTPUT_DIR}/../gallery.json`,
      `${OUTPUT_DIR}/../../etc/passwd`,
      `${OUTPUT_DIR}-evil/stolen.png`,
      '/etc/passwd',
      `${OUTPUT_DIR}/bad\0.png`,
    ];

    for (const filePath of badPaths) {
      expect(() => service.revealOutput({ filePath })).toThrow();
    }
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it('opens only local http ComfyUI URLs (127.0.0.1 or localhost)', async () => {
    const { service, openExternal } = createHarness();

    expect(await service.openComfyUi({ url: 'http://127.0.0.1:18188' })).toEqual({ ok: true });
    expect(openExternal).toHaveBeenLastCalledWith('http://127.0.0.1:18188/');

    expect(await service.openComfyUi({ url: 'http://localhost:8188/?tab=queue' })).toEqual({
      ok: true,
    });
    expect(openExternal).toHaveBeenLastCalledWith('http://localhost:8188/?tab=queue');
  });

  it('rejects non-localhost, non-http, credentialed, or malformed URLs in openComfyUi', async () => {
    const { service, openExternal } = createHarness();

    const badUrls = [
      'https://127.0.0.1:18188',
      'https://localhost:8188',
      'http://evil.com:18188',
      'http://127.0.0.1.evil.com:18188',
      'http://0.0.0.0:18188',
      'http://192.168.1.5:18188',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://user:pass@127.0.0.1:18188',
      'not a url',
    ];

    for (const url of badUrls) {
      await expect(service.openComfyUi({ url })).rejects.toThrow();
    }
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('exports pure security helpers directly', () => {
    expect(assertPathInsideMediaStudioOutputDir(join(OUTPUT_DIR, 'a.mp4'), OUTPUT_DIR)).toBe(
      join(OUTPUT_DIR, 'a.mp4')
    );
    expect(assertSafeComfyUiUrl('http://127.0.0.1:18188')).toBe('http://127.0.0.1:18188/');
  });
});

function samplePluginStatus(overrides: Partial<MediaStudioStatus> = {}): MediaStudioStatus {
  return {
    phase: 'ready',
    stageLabel: 'ComfyUI hazır',
    error: null,
    workspace: 'sovra-is',
    session: 'sovra-is',
    workspaces: [],
    comfyRunning: true,
    comfyVersion: 'v0.48.0',
    comfyUrl: 'http://127.0.0.1:18188',
    tunnelOpen: true,
    gpuName: 'NVIDIA RTX PRO 6000',
    vramTotalGb: 96,
    vramUsedGb: 12,
    vramFreeGb: 84,
    freeDiskGb: 180,
    totalDiskGb: 250,
    aiRunningOnTarget: false,
    mainRole: 'media',
    installedFiles: [],
    installedLoras: [],
    installedPresetIds: ['flux2-dev-fp8'],
    fastLoraInstalledPresetIds: [],
    downloads: [],
    activeJob: null,
    recentJobs: [],
    outputDir: OUTPUT_DIR,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function samplePluginGenJob(
  overrides: Partial<MediaStudioGenerationJob> = {}
): MediaStudioGenerationJob {
  return {
    id: 'gen-recent-1',
    promptId: 'prompt-recent-1',
    mode: 'flux2_txt2img',
    presetId: 'flux2-dev-fp8',
    presetName: 'FLUX.2 Dev 32B · Yüksek (FP8 Mixed)',
    prompt: 'golden hour Istanbul',
    status: 'completed',
    progressPct: 100,
    currentStep: 20,
    totalSteps: 20,
    stageLabel: 'Üretim tamamlandı',
    width: 1024,
    height: 1024,
    steps: 20,
    cfg: 4,
    seed: 99,
    useFastLora: false,
    outputPaths: [join(OUTPUT_DIR, 'flux2_99.png')],
    galleryItemIds: ['item-99'],
    error: null,
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    finishedAt: 1_700_000_010_000,
    ...overrides,
  };
}

function samplePluginGalleryItem(
  overrides: Partial<MediaStudioGalleryItem> = {}
): MediaStudioGalleryItem {
  return {
    id: 'item-99',
    kind: 'image',
    mode: 'flux2_txt2img',
    presetId: 'flux2-dev-fp8',
    presetName: 'FLUX.2 Dev 32B · Yüksek (FP8 Mixed)',
    prompt: 'golden hour Istanbul',
    filePath: join(OUTPUT_DIR, 'flux2_99.png'),
    filename: 'flux2_99.png',
    sizeBytes: 512_000,
    width: 1024,
    height: 1024,
    steps: 20,
    cfg: 4,
    seed: 99,
    useFastLora: false,
    durationMs: 10_000,
    createdAt: 1_700_000_010_000,
    ...overrides,
  };
}

function samplePluginDownloadJob(
  overrides: Partial<MediaStudioDownloadJob> = {}
): MediaStudioDownloadJob {
  return {
    id: 'dl-recent-1',
    kind: 'preset',
    presetId: 'flux2-dev-fp8',
    label: 'FLUX.2 Dev 32B · Yüksek (FP8 Mixed)',
    status: 'completed',
    progressPct: 100,
    downloadedBytes: 54_000_000_000,
    totalBytes: 54_000_000_000,
    currentFile: null,
    error: null,
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    ...overrides,
  };
}

describe('mapStatusToDto', () => {
  it('surfaces recentJobs[0] as activeGeneration with linked gallery item when activeJob is null and completed', () => {
    const pluginStatus = samplePluginStatus({
      activeJob: null,
      recentJobs: [samplePluginGenJob()],
    });

    const dto = mapStatusToDto(pluginStatus, () => [samplePluginGalleryItem()]);
    expect(dto.mainRole).toBe('media');

    expect(dto.activeGeneration).not.toBeNull();
    expect(dto.activeGeneration).toMatchObject({
      jobId: 'gen-recent-1',
      status: 'completed',
      progressPct: 100,
      output: {
        id: 'item-99',
        fileName: 'flux2_99.png',
        filePath: join(OUTPUT_DIR, 'flux2_99.png'),
        mimeType: 'image/png',
      },
    });
  });

  it('surfaces recentJobs[0] with error message when activeJob is null and failed', () => {
    const pluginStatus = samplePluginStatus({
      activeJob: null,
      recentJobs: [
        samplePluginGenJob({
          id: 'gen-fail-1',
          status: 'failed',
          stageLabel: 'Üretim başarısız',
          galleryItemIds: [],
          outputPaths: [],
          error: 'CUDA out of memory',
        }),
      ],
    });

    const dto = mapStatusToDto(pluginStatus, () => []);

    expect(dto.activeGeneration).toMatchObject({
      jobId: 'gen-fail-1',
      status: 'failed',
      error: 'CUDA out of memory',
      output: null,
    });
  });

  it('surfaces completed or failed downloads[0] when no download is currently active', () => {
    const completedDto = mapStatusToDto(
      samplePluginStatus({
        downloads: [samplePluginDownloadJob({ id: 'dl-ok-1', status: 'completed' })],
      }),
      () => []
    );
    expect(completedDto.activeDownload).toMatchObject({
      jobId: 'dl-ok-1',
      status: 'completed',
      label: 'FLUX.2 Dev 32B · Yüksek (FP8 Mixed)',
      finishedAt: 1_700_000_060_000,
    });

    const failedDto = mapStatusToDto(
      samplePluginStatus({
        downloads: [
          samplePluginDownloadJob({
            id: 'dl-err-1',
            status: 'failed',
            error: 'Disk dolu',
          }),
        ],
      }),
      () => []
    );
    expect(failedDto.activeDownload).toMatchObject({
      jobId: 'dl-err-1',
      status: 'failed',
      error: 'Disk dolu',
    });

    const prioritizedDto = mapStatusToDto(
      samplePluginStatus({
        downloads: [
          samplePluginDownloadJob({ id: 'dl-old-done', status: 'completed' }),
          samplePluginDownloadJob({ id: 'dl-live', status: 'downloading', progressPct: 42 }),
        ],
      }),
      () => []
    );
    expect(prioritizedDto.activeDownload).toMatchObject({
      jobId: 'dl-live',
      status: 'running',
      progressPct: 42,
    });
  });
});
