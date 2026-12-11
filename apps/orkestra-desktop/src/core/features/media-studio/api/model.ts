import { z } from 'zod';

export const mediaStudioModeSchema = z.enum([
  'flux2_txt2img',
  'flux2_edit',
  'wan22_t2v',
  'wan22_i2v',
  'wan22_flf2v',
  'wan22_ti2v_5b',
]);

export const mediaStudioFamilySchema = z.enum(['flux2', 'wan22']);

export const mediaStudioPresetIdSchema = z.enum([
  'flux2-dev-fp8',
  'flux2-dev-bf16',
  'flux2-klein-9b-uncensored',
  'flux2-klein-4b',
  'wan22-t2v-14b-fp16',
  'wan22-t2v-14b-fp8',
  'wan22-i2v-14b-fp16',
  'wan22-i2v-14b-fp8',
  'wan22-ti2v-5b-fp16',
]);

export const mediaStudioPhaseSchema = z.enum(['stopped', 'bootstrapping', 'ready', 'error']);

export const mediaStudioModelFileSpecSchema = z.object({
  id: z.string().optional(),
  folder: z.string(),
  filename: z.string(),
  url: z.string(),
  sizeGb: z.number(),
  role: z.string().optional(),
  optional: z.boolean().optional(),
});

export const mediaStudioPresetSpecSchema = z.object({
  id: mediaStudioPresetIdSchema,
  family: mediaStudioFamilySchema,
  modes: z.array(mediaStudioModeSchema),
  name: z.string(),
  shortLabel: z.string().optional(),
  description: z.string(),
  precision: z.string(),
  minVramGb: z.number(),
  totalSizeGb: z.number(),
  defaultWidth: z.number().int(),
  defaultHeight: z.number().int(),
  defaultSteps: z.number().int(),
  defaultCfg: z.number(),
  defaultFrames: z.number().int().optional(),
  defaultFps: z.number().int().optional(),
  defaultShift: z.number().optional(),
  supportsFastLora: z.boolean(),
  fastLoraSteps: z.number().int().optional(),
  fastLoraCfg: z.number().optional(),
  uncensored: z.boolean().optional(),
  recommended: z.boolean().optional(),
  files: z.array(mediaStudioModelFileSpecSchema),
  fastLoraFiles: z.array(mediaStudioModelFileSpecSchema).optional(),
});

export const mediaStudioCatalogSchema = z.object({
  comfyVersion: z.string(),
  comfyRepo: z.string(),
  presets: z.array(mediaStudioPresetSpecSchema),
  defaultNegativePrompt: z.string(),
});

export const mediaStudioGalleryItemSchema = z.object({
  id: z.string(),
  kind: z.enum(['image', 'video']),
  filePath: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationSec: z.number().nullable(),
  fps: z.number().nullable(),
  mode: mediaStudioModeSchema,
  presetId: mediaStudioPresetIdSchema,
  prompt: z.string(),
  negativePrompt: z.string().nullable(),
  seed: z.number().int(),
  steps: z.number().int(),
  cfg: z.number(),
  useFastLora: z.boolean(),
  createdAt: z.number(),
});

export const mediaStudioDownloadJobSchema = z.object({
  jobId: z.string(),
  presetId: mediaStudioPresetIdSchema.nullable(),
  label: z.string(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']),
  progressPct: z.number().nullable(),
  currentFile: z.string().nullable(),
  completedFiles: z.number().int().optional(),
  totalFiles: z.number().int().optional(),
  logTail: z.string(),
  error: z.string().nullable(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
});

export const mediaStudioGenerationJobSchema = z.object({
  jobId: z.string(),
  promptId: z.string().nullable(),
  mode: mediaStudioModeSchema,
  presetId: mediaStudioPresetIdSchema,
  prompt: z.string(),
  status: z.enum([
    'queued',
    'uploading',
    'running',
    'downloading',
    'completed',
    'failed',
    'cancelled',
  ]),
  progressPct: z.number().nullable(),
  step: z.number().int().nullable(),
  totalSteps: z.number().int().nullable(),
  stageLabel: z.string(),
  error: z.string().nullable(),
  output: mediaStudioGalleryItemSchema.nullable(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
});

export const mediaStudioWorkspaceOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  session: z.string(),
  gpuName: z.string().nullable(),
  gpuShort: z.string().nullable(),
  vramTotalMb: z.number().nullable(),
  vramUsedMb: z.number().nullable(),
  isMain: z.boolean(),
  aiRunning: z.boolean(),
  active: z.boolean(),
});

export const mediaStudioStatusSchema = z.object({
  phase: mediaStudioPhaseSchema,
  stageLabel: z.string(),
  error: z.string().nullable(),
  workspaceId: z.string().nullable(),
  session: z.string().nullable(),
  workspaces: z.array(mediaStudioWorkspaceOptionSchema),
  comfyInstalled: z.boolean(),
  comfyRunning: z.boolean(),
  comfyVersion: z.string().nullable(),
  comfyUrl: z.string().nullable(),
  localPort: z.number().int().nullable(),
  gpuName: z.string().nullable(),
  vramTotalMb: z.number().nullable(),
  vramUsedMb: z.number().nullable(),
  diskFreeGb: z.number().nullable(),
  diskTotalGb: z.number().nullable(),
  aiRunningOnTarget: z.boolean(),
  /** Ana Colab makinesinin görevi: sohbet yapay zekâsı ya da Medya Stüdyosu. */
  mainRole: z.enum(['ai', 'media']).optional(),
  installedPresets: z.array(mediaStudioPresetIdSchema),
  installedFastLoras: z.array(mediaStudioPresetIdSchema),
  installedCustomLoras: z.array(z.string()),
  activeDownload: mediaStudioDownloadJobSchema.nullable(),
  activeGeneration: mediaStudioGenerationJobSchema.nullable(),
  updatedAt: z.number(),
});

export const mediaStudioLoraSelectionSchema = z.object({
  name: z.string().min(1),
  strength: z.number().min(0).max(2).default(1),
});

export const mediaStudioGenerateRequestSchema = z.object({
  mode: mediaStudioModeSchema,
  presetId: mediaStudioPresetIdSchema,
  prompt: z.string().min(1),
  negativePrompt: z.string().optional(),
  width: z.number().int().min(256).max(2048),
  height: z.number().int().min(256).max(2048),
  steps: z.number().int().min(1).max(100).optional(),
  cfg: z.number().min(0.5).max(20).optional(),
  seed: z.number().int().optional(),
  useFastLora: z.boolean().optional(),
  frames: z.number().int().min(17).max(161).optional(),
  fps: z.number().int().min(8).max(60).optional(),
  shift: z.number().min(1).max(20).optional(),
  referenceImagePaths: z.array(z.string()).max(4).optional(),
  startImagePath: z.string().optional(),
  endImagePath: z.string().optional(),
  loras: z.array(mediaStudioLoraSelectionSchema).max(4).optional(),
  workspace: z.string().optional(),
});

export type MediaStudioModeDto = z.infer<typeof mediaStudioModeSchema>;
export type MediaStudioFamilyDto = z.infer<typeof mediaStudioFamilySchema>;
export type MediaStudioPresetIdDto = z.infer<typeof mediaStudioPresetIdSchema>;
export type MediaStudioPhaseDto = z.infer<typeof mediaStudioPhaseSchema>;
export type MediaStudioModelFileSpecDto = z.infer<typeof mediaStudioModelFileSpecSchema>;
export type MediaStudioPresetSpecDto = z.infer<typeof mediaStudioPresetSpecSchema>;
export type MediaStudioCatalogDto = z.infer<typeof mediaStudioCatalogSchema>;
export type MediaStudioStatusDto = z.infer<typeof mediaStudioStatusSchema>;
export type MediaStudioDownloadJobDto = z.infer<typeof mediaStudioDownloadJobSchema>;
export type MediaStudioGenerationJobDto = z.infer<typeof mediaStudioGenerationJobSchema>;
export type MediaStudioWorkspaceOptionDto = z.infer<typeof mediaStudioWorkspaceOptionSchema>;
export type MediaStudioGenerateRequestDto = z.infer<typeof mediaStudioGenerateRequestSchema>;
export type MediaStudioGalleryItemDto = z.infer<typeof mediaStudioGalleryItemSchema>;
export type MediaStudioLoraSelectionDto = z.infer<typeof mediaStudioLoraSelectionSchema>;
