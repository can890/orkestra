import { open as fsOpen, realpath as fsRealpath, stat as fsStat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { ColabGpuTierDto } from '@core/features/agents/api/contract';
import { MEDIA_STUDIO_GALLERY_MAX_CHUNK_BYTES } from '@core/features/media-studio/api/contract';
import type {
  MediaStudioCatalogDto,
  MediaStudioDownloadJobDto,
  MediaStudioGalleryItemDto,
  MediaStudioGenerateRequestDto,
  MediaStudioGenerationJobDto,
  MediaStudioModelFileSpecDto,
  MediaStudioPhaseDto,
  MediaStudioPresetIdDto,
  MediaStudioPresetSpecDto,
  MediaStudioStatusDto,
  MediaStudioWorkspaceOptionDto,
} from '@core/features/media-studio/api/model';
import {
  bootstrapMediaStudio,
  cancelMediaStudioGeneration,
  COMFYUI_LOCAL_PORT,
  assignMainMachineToMedia,
  COMFYUI_REPO_URL,
  COMFYUI_TARGET_VERSION,
  DEFAULT_WAN22_NEGATIVE_PROMPT,
  deleteMediaStudioGalleryItem,
  deleteMediaStudioPreset,
  downloadCustomLora,
  downloadMediaStudioPreset,
  getMediaStudioOutputDir,
  getMediaStudioStatus,
  listMediaStudioGallery,
  MEDIA_STUDIO_PRESETS,
  startMediaStudioGeneration,
  stopMediaStudioServer,
  toggleAiOnMainWorkspace,
  type MediaStudioDownloadJob,
  type MediaStudioGalleryItem,
  type MediaStudioGenerationJob,
  type MediaStudioModelFileSpec,
  type MediaStudioPhase,
  type MediaStudioPresetSpec,
  type MediaStudioStatus,
  type MediaStudioWorkspaceOption,
} from '@orkestra/plugins/media-studio';

export interface MediaStudioStatusInput {
  workspace?: string;
  refresh?: boolean;
}

export interface MediaStudioBootstrapInput {
  workspace?: string;
  spawnDedicatedGpu?: ColabGpuTierDto;
  pauseAiIfNeeded?: boolean;
}

export interface MediaStudioStopServerInput {
  workspace?: string;
}

export interface MediaStudioToggleAiInput {
  action: 'pause' | 'resume';
}

export interface MediaStudioDownloadPresetInput {
  presetId: MediaStudioPresetIdDto;
  includeFastLora?: boolean;
  workspace?: string;
}

export interface MediaStudioDeletePresetInput {
  presetId: MediaStudioPresetIdDto;
  workspace?: string;
  keepFilesFor?: MediaStudioPresetIdDto[];
}

export interface MediaStudioDownloadCustomLoraInput {
  url: string;
  fileName?: string;
  workspace?: string;
}

export interface MediaStudioAssignMainInput {
  presetId?: MediaStudioPresetIdDto;
}

export interface MediaStudioReadGalleryMediaInput {
  id: string;
  offset?: number;
  maxBytes?: number;
}

export interface MediaStudioReadGalleryMediaOutput {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  offset: number;
  base64: string;
  eof: boolean;
  maxChunkBytes: number;
}

const DEFAULT_GALLERY_MEDIA_CHUNK_BYTES = 4 * 1024 * 1024;

export interface MediaStudioCancelGenerationInput {
  jobId?: string;
}

export interface MediaStudioEnginePort {
  catalog(): MediaStudioCatalogDto;
  status(input?: MediaStudioStatusInput): Promise<MediaStudioStatusDto>;
  bootstrap(input?: MediaStudioBootstrapInput): Promise<MediaStudioStatusDto>;
  stopServer(input?: MediaStudioStopServerInput): Promise<MediaStudioStatusDto>;
  toggleAiOnMain(input: MediaStudioToggleAiInput): Promise<MediaStudioStatusDto>;
  assignMainMachine(input?: MediaStudioAssignMainInput): Promise<MediaStudioStatusDto>;
  downloadPreset(input: MediaStudioDownloadPresetInput): Promise<MediaStudioDownloadJobDto>;
  deletePreset(input: MediaStudioDeletePresetInput): Promise<MediaStudioStatusDto>;
  downloadCustomLora(
    input: MediaStudioDownloadCustomLoraInput
  ): Promise<MediaStudioDownloadJobDto>;
  generate(input: MediaStudioGenerateRequestDto): Promise<MediaStudioGenerationJobDto>;
  cancelGeneration(input?: MediaStudioCancelGenerationInput): Promise<MediaStudioStatusDto>;
  listGallery(): Promise<MediaStudioGalleryItemDto[]> | MediaStudioGalleryItemDto[];
  deleteGalleryItem(id: string): Promise<{ deleted: boolean }> | { deleted: boolean };
  getOutputDir(): string;
}

export interface MediaStudioServiceDeps {
  engine?: MediaStudioEnginePort;
  pickImage: () => Promise<string | null>;
  showItemInFolder: (filePath: string) => void;
  openExternal: (url: string) => Promise<void> | void;
  getOutputDir?: () => string;
}

export function assertPathInsideMediaStudioOutputDir(
  filePath: string,
  outputDir: string
): string {
  if (!filePath || !filePath.trim() || filePath.includes('\0')) {
    throw new Error('Geçersiz çıktı dosya yolu.');
  }
  const resolvedOutputDir = resolve(outputDir);
  const resolvedTarget = resolve(filePath);
  const rel = relative(resolvedOutputDir, resolvedTarget);
  if (
    !rel ||
    rel === '.' ||
    rel.startsWith('..') ||
    isAbsolute(rel) ||
    !resolvedTarget.startsWith(`${resolvedOutputDir}${sep}`)
  ) {
    throw new Error(
      'Güvenlik engeli: yalnızca Medya Stüdyosu çıktı klasöründeki dosyalar açılabilir.'
    );
  }
  return resolvedTarget;
}

export function assertSafeComfyUiUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Geçersiz ComfyUI adresi.');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('Güvenlik engeli: ComfyUI adresi yalnızca http protokolü kullanabilir.');
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(
      'Güvenlik engeli: ComfyUI adresi yalnızca yerel makine (127.0.0.1 veya localhost) olabilir.'
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('Güvenlik engeli: ComfyUI adresinde kimlik bilgisi bulunamaz.');
  }
  return parsed.toString();
}

function isFastLoraRole(role: MediaStudioModelFileSpec['role']): boolean {
  return role === 'lora_fast' || role === 'lora_fast_high' || role === 'lora_fast_low';
}

function mapModelFileToDto(file: MediaStudioModelFileSpec): MediaStudioModelFileSpecDto {
  return {
    folder: file.targetSubdir,
    filename: file.localName,
    url: `https://huggingface.co/${file.repo}/resolve/main/${file.remotePath}`,
    sizeGb: file.sizeGb,
    role: file.role,
    ...(file.optional !== undefined ? { optional: file.optional } : {}),
  };
}

function mapPresetToDto(preset: MediaStudioPresetSpec): MediaStudioPresetSpecDto {
  const fastLoraFiles = preset.files.filter((file) => isFastLoraRole(file.role));
  const coreFiles = preset.files.filter((file) => !isFastLoraRole(file.role));
  return {
    id: preset.id,
    family: preset.family,
    modes: [...preset.supportedModes],
    name: preset.name,
    shortLabel: preset.badge,
    description: preset.description,
    precision: preset.precision,
    minVramGb: preset.minVramGb,
    totalSizeGb: preset.diskGb,
    defaultWidth: preset.defaultWidth,
    defaultHeight: preset.defaultHeight,
    defaultSteps: preset.defaultSteps,
    defaultCfg: preset.defaultCfg,
    ...(preset.family === 'wan22' ? { defaultFrames: 81, defaultShift: 8 } : {}),
    ...(preset.defaultFps !== undefined ? { defaultFps: preset.defaultFps } : {}),
    supportsFastLora: fastLoraFiles.length > 0,
    ...(preset.fastSteps !== undefined ? { fastLoraSteps: preset.fastSteps } : {}),
    ...(preset.fastCfg !== undefined ? { fastLoraCfg: preset.fastCfg } : {}),
    ...(preset.uncensoredNote ? { uncensored: true } : {}),
    ...(preset.recommended !== undefined ? { recommended: preset.recommended } : {}),
    files: coreFiles.map(mapModelFileToDto),
    ...(fastLoraFiles.length > 0 ? { fastLoraFiles: fastLoraFiles.map(mapModelFileToDto) } : {}),
  };
}

function inferMediaMimeType(filePath: string, kind: 'image' | 'video'): string {
  switch (extname(filePath).toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.mp4':
      return 'video/mp4';
    case '.webm':
      return 'video/webm';
    case '.mov':
      return 'video/quicktime';
    default:
      return kind === 'video' ? 'video/mp4' : 'image/png';
  }
}

function mapGalleryItemToDto(item: MediaStudioGalleryItem): MediaStudioGalleryItemDto {
  const durationSec =
    item.kind === 'video' && item.frames && item.fps
      ? Math.round((item.frames / item.fps) * 100) / 100
      : null;
  return {
    id: item.id,
    kind: item.kind,
    filePath: item.filePath,
    fileName: item.filename,
    mimeType: inferMediaMimeType(item.filePath, item.kind),
    sizeBytes: item.sizeBytes,
    width: item.width,
    height: item.height,
    durationSec,
    fps: item.fps ?? null,
    mode: item.mode,
    presetId: item.presetId,
    prompt: item.prompt,
    negativePrompt: item.negativePrompt ?? null,
    seed: item.seed,
    steps: item.steps,
    cfg: item.cfg,
    useFastLora: Boolean(item.useFastLora),
    createdAt: item.createdAt,
  };
}

function mapDownloadJobToDto(job: MediaStudioDownloadJob): MediaStudioDownloadJobDto {
  const status: MediaStudioDownloadJobDto['status'] =
    job.status === 'downloading' ? 'running' : job.status;
  return {
    jobId: job.id,
    presetId: job.presetId ?? null,
    label: job.label,
    status,
    progressPct: Number.isFinite(job.progressPct) ? job.progressPct : null,
    currentFile: job.currentFile,
    logTail: job.error ?? '',
    error: job.error,
    startedAt: job.startedAt,
    finishedAt: job.status === 'completed' || job.status === 'failed' ? job.updatedAt : null,
  };
}

function mapGenerationJobToDto(
  job: MediaStudioGenerationJob,
  galleryById?: ReadonlyMap<string, MediaStudioGalleryItemDto>
): MediaStudioGenerationJobDto {
  const status: MediaStudioGenerationJobDto['status'] =
    job.status === 'downloading_output' ? 'downloading' : job.status;
  const firstItemId = job.galleryItemIds[0];
  const output = firstItemId && galleryById ? (galleryById.get(firstItemId) ?? null) : null;
  return {
    jobId: job.id,
    promptId: job.promptId,
    mode: job.mode,
    presetId: job.presetId,
    prompt: job.prompt,
    status,
    progressPct: Number.isFinite(job.progressPct) ? job.progressPct : null,
    step: Number.isFinite(job.currentStep) ? job.currentStep : null,
    totalSteps: Number.isFinite(job.totalSteps) ? job.totalSteps : null,
    stageLabel: job.stageLabel,
    error: job.error,
    output,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

function mapWorkspaceOptionToDto(ws: MediaStudioWorkspaceOption): MediaStudioWorkspaceOptionDto {
  return {
    id: ws.id,
    label: ws.label,
    session: ws.session,
    gpuName: ws.gpuName,
    gpuShort: ws.machine,
    vramTotalMb: ws.vramTotalGb !== null ? Math.round(ws.vramTotalGb * 1024) : null,
    vramUsedMb: ws.vramUsedGb !== null ? Math.round(ws.vramUsedGb * 1024) : null,
    isMain: ws.kind === 'main',
    aiRunning: ws.aiRunning,
    active: ws.active,
  };
}

function mapPhaseToDto(phase: MediaStudioPhase, comfyRunning: boolean): MediaStudioPhaseDto {
  switch (phase) {
    case 'error':
      return 'error';
    case 'starting_gpu':
    case 'bootstrapping':
    case 'opening_tunnel':
      return 'bootstrapping';
    case 'ready':
    case 'downloading':
    case 'generating':
      return 'ready';
    case 'idle':
    case 'stopping':
    default:
      return comfyRunning ? 'ready' : 'stopped';
  }
}

function parsePortFromUrl(rawUrl: string): number | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port) {
      const port = Number.parseInt(parsed.port, 10);
      if (Number.isInteger(port) && port > 0) return port;
    }
    return COMFYUI_LOCAL_PORT;
  } catch {
    return null;
  }
}

export function mapStatusToDto(
  status: MediaStudioStatus,
  loadGallery: () => MediaStudioGalleryItem[] = listMediaStudioGallery
): MediaStudioStatusDto {
  const latestDownload =
    status.downloads.find((job) => job.status === 'downloading' || job.status === 'queued') ??
    status.downloads[0] ??
    null;
  const latestJob = status.activeJob ?? status.recentJobs[0] ?? null;
  const galleryById =
    latestJob && latestJob.galleryItemIds.length > 0
      ? new Map(loadGallery().map((item) => [item.id, mapGalleryItemToDto(item)]))
      : undefined;
  return {
    phase: mapPhaseToDto(status.phase, status.comfyRunning),
    stageLabel: status.stageLabel,
    error: status.error,
    workspaceId: status.workspace,
    session: status.session,
    workspaces: status.workspaces.map(mapWorkspaceOptionToDto),
    comfyInstalled: Boolean(status.comfyVersion || status.comfyRunning),
    comfyRunning: status.comfyRunning,
    comfyVersion: status.comfyVersion,
    comfyUrl: status.comfyRunning && status.tunnelOpen ? status.comfyUrl : null,
    localPort: status.tunnelOpen ? parsePortFromUrl(status.comfyUrl) : null,
    gpuName: status.gpuName,
    vramTotalMb: status.vramTotalGb !== null ? Math.round(status.vramTotalGb * 1024) : null,
    vramUsedMb: status.vramUsedGb !== null ? Math.round(status.vramUsedGb * 1024) : null,
    diskFreeGb: status.freeDiskGb,
    diskTotalGb: status.totalDiskGb,
    aiRunningOnTarget: status.aiRunningOnTarget,
    mainRole: status.mainRole,
    installedPresets: [...status.installedPresetIds],
    installedFastLoras: [...status.fastLoraInstalledPresetIds],
    installedCustomLoras: [...status.installedLoras],
    activeDownload: latestDownload ? mapDownloadJobToDto(latestDownload) : null,
    activeGeneration: latestJob ? mapGenerationJobToDto(latestJob, galleryById) : null,
    updatedAt: status.updatedAt,
  };
}

function createDefaultMediaStudioEngine(): MediaStudioEnginePort {
  return {
    catalog: () => ({
      comfyVersion: COMFYUI_TARGET_VERSION,
      comfyRepo: COMFYUI_REPO_URL,
      presets: MEDIA_STUDIO_PRESETS.map(mapPresetToDto),
      defaultNegativePrompt: DEFAULT_WAN22_NEGATIVE_PROMPT,
    }),
    status: async (input) => mapStatusToDto(await getMediaStudioStatus(input)),
    bootstrap: async (input) => mapStatusToDto(await bootstrapMediaStudio(input)),
    stopServer: async (input) => mapStatusToDto(await stopMediaStudioServer(input)),
    toggleAiOnMain: async (input) => mapStatusToDto(await toggleAiOnMainWorkspace(input.action)),
    assignMainMachine: async (input) =>
      mapStatusToDto(
        await assignMainMachineToMedia(input?.presetId ? { presetId: input.presetId } : {})
      ),
    downloadPreset: async (input) => mapDownloadJobToDto(await downloadMediaStudioPreset(input)),
    deletePreset: async (input) => {
      await deleteMediaStudioPreset(input);
      return mapStatusToDto(
        await getMediaStudioStatus({
          ...(input.workspace ? { workspace: input.workspace } : {}),
          refresh: true,
        })
      );
    },
    downloadCustomLora: async (input) =>
      mapDownloadJobToDto(
        await downloadCustomLora({
          url: input.url,
          ...(input.fileName ? { filename: input.fileName } : {}),
          ...(input.workspace ? { workspace: input.workspace } : {}),
        })
      ),
    generate: async (input) => {
      const { loras, ...rest } = input;
      const job = await startMediaStudioGeneration({
        ...rest,
        ...(loras
          ? {
              loras: loras.map((item) => ({
                name: item.name,
                strengthModel: item.strength,
              })),
            }
          : {}),
      });
      return mapGenerationJobToDto(job);
    },
    cancelGeneration: async (input) => {
      await cancelMediaStudioGeneration(input?.jobId);
      return mapStatusToDto(await getMediaStudioStatus({ refresh: true }));
    },
    listGallery: () => listMediaStudioGallery().map(mapGalleryItemToDto),
    deleteGalleryItem: (id) => {
      const res = deleteMediaStudioGalleryItem(id);
      return { deleted: res.deleted };
    },
    getOutputDir: () => getMediaStudioOutputDir(),
  };
}

export class MediaStudioService {
  private readonly engine: MediaStudioEnginePort;

  constructor(private readonly deps: MediaStudioServiceDeps) {
    this.engine = deps.engine ?? createDefaultMediaStudioEngine();
  }

  catalog(): MediaStudioCatalogDto {
    return this.engine.catalog();
  }

  status(input?: MediaStudioStatusInput): Promise<MediaStudioStatusDto> {
    return this.engine.status(input);
  }

  bootstrap(input?: MediaStudioBootstrapInput): Promise<MediaStudioStatusDto> {
    return this.engine.bootstrap(input);
  }

  stopServer(input?: MediaStudioStopServerInput): Promise<MediaStudioStatusDto> {
    return this.engine.stopServer(input);
  }

  toggleAiOnMain(input: MediaStudioToggleAiInput): Promise<MediaStudioStatusDto> {
    return this.engine.toggleAiOnMain(input);
  }

  assignMainMachine(input?: MediaStudioAssignMainInput): Promise<MediaStudioStatusDto> {
    return this.engine.assignMainMachine(input);
  }

  downloadPreset(input: MediaStudioDownloadPresetInput): Promise<MediaStudioDownloadJobDto> {
    return this.engine.downloadPreset(input);
  }

  deletePreset(input: MediaStudioDeletePresetInput): Promise<MediaStudioStatusDto> {
    return this.engine.deletePreset(input);
  }

  downloadCustomLora(
    input: MediaStudioDownloadCustomLoraInput
  ): Promise<MediaStudioDownloadJobDto> {
    return this.engine.downloadCustomLora(input);
  }

  generate(input: MediaStudioGenerateRequestDto): Promise<MediaStudioGenerationJobDto> {
    return this.engine.generate(input);
  }

  cancelGeneration(input?: MediaStudioCancelGenerationInput): Promise<MediaStudioStatusDto> {
    return this.engine.cancelGeneration(input);
  }

  async listGallery(): Promise<MediaStudioGalleryItemDto[]> {
    return await this.engine.listGallery();
  }

  async deleteGalleryItem(input: { id: string }): Promise<{ deleted: boolean }> {
    const result = await this.engine.deleteGalleryItem(input.id);
    return { deleted: Boolean(result.deleted) };
  }

  async readGalleryMedia(
    input: MediaStudioReadGalleryMediaInput
  ): Promise<MediaStudioReadGalleryMediaOutput> {
    const id = input.id.trim();
    if (!id) {
      throw new Error('Geçersiz galeri öğesi kimliği.');
    }
    const items = await this.engine.listGallery();
    const item = items.find((entry) => entry.id === id);
    if (!item) {
      throw new Error('Galeri öğesi bulunamadı.');
    }
    const outputDir = this.deps.getOutputDir
      ? this.deps.getOutputDir()
      : this.engine.getOutputDir();
    const safePath = assertPathInsideMediaStudioOutputDir(item.filePath, outputDir);
    const realOutputDir = await fsRealpath(outputDir).catch(() => resolve(outputDir));
    let realPath: string;
    try {
      realPath = await fsRealpath(safePath);
    } catch {
      throw new Error('Galeri dosyası diskte bulunamadı.');
    }
    assertPathInsideMediaStudioOutputDir(realPath, realOutputDir);

    const info = await fsStat(realPath);
    if (!info.isFile()) {
      throw new Error('Galeri öğesi okunabilir bir dosya değil.');
    }

    const requestedOffset =
      typeof input.offset === 'number' && Number.isFinite(input.offset)
        ? Math.floor(input.offset)
        : 0;
    const safeOffset = Math.max(0, Math.min(requestedOffset, info.size));
    const requestedMax =
      typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes)
        ? Math.floor(input.maxBytes)
        : DEFAULT_GALLERY_MEDIA_CHUNK_BYTES;
    const limit = Math.max(1024, Math.min(requestedMax, MEDIA_STUDIO_GALLERY_MAX_CHUNK_BYTES));
    const chunkLen = Math.max(0, Math.min(limit, info.size - safeOffset));

    const buf = Buffer.alloc(chunkLen);
    let bytesRead = 0;
    if (chunkLen > 0) {
      const fh = await fsOpen(realPath, 'r');
      try {
        while (bytesRead < chunkLen) {
          const { bytesRead: n } = await fh.read(
            buf,
            bytesRead,
            chunkLen - bytesRead,
            safeOffset + bytesRead
          );
          if (n === 0) break;
          bytesRead += n;
        }
      } finally {
        await fh.close();
      }
    }

    return {
      id: item.id,
      name: item.fileName,
      mimeType: item.mimeType || inferMediaMimeType(realPath, item.kind),
      size: info.size,
      offset: safeOffset,
      base64: buf.subarray(0, bytesRead).toString('base64'),
      eof: safeOffset + bytesRead >= info.size,
      maxChunkBytes: MEDIA_STUDIO_GALLERY_MAX_CHUNK_BYTES,
    };
  }

  async pickImage(): Promise<{ path: string | null }> {
    const picked = await this.deps.pickImage();
    return { path: picked && picked.trim() ? picked.trim() : null };
  }

  revealOutput(input: { filePath: string }): { ok: boolean } {
    const outputDir = this.deps.getOutputDir
      ? this.deps.getOutputDir()
      : this.engine.getOutputDir();
    const safePath = assertPathInsideMediaStudioOutputDir(input.filePath, outputDir);
    this.deps.showItemInFolder(safePath);
    return { ok: true };
  }

  async openComfyUi(input: { url: string }): Promise<{ ok: boolean }> {
    const safeUrl = assertSafeComfyUiUrl(input.url);
    await this.deps.openExternal(safeUrl);
    return { ok: true };
  }
}
