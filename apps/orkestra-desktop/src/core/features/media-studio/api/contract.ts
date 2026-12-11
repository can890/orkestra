import { defineContract, procedure } from '@orkestra/wire/rpc';
import { z } from 'zod';
import { colabGpuTierSchema } from '@core/features/agents/api/contract';
import {
  mediaStudioCatalogSchema,
  mediaStudioDownloadJobSchema,
  mediaStudioGalleryItemSchema,
  mediaStudioGenerateRequestSchema,
  mediaStudioGenerationJobSchema,
  mediaStudioPresetIdSchema,
  mediaStudioStatusSchema,
} from './model';

export const MEDIA_STUDIO_GALLERY_MAX_CHUNK_BYTES = 8 * 1024 * 1024;

export const mediaStudioDomain = 'mediaStudio' as const;

export const mediaStudioContract = defineContract({
  catalog: procedure({
    input: z.void(),
    output: mediaStudioCatalogSchema,
  }),
  status: procedure({
    input: z
      .object({
        workspace: z.string().optional(),
        refresh: z.boolean().optional(),
      })
      .optional(),
    output: mediaStudioStatusSchema,
  }),
  bootstrap: procedure({
    input: z
      .object({
        workspace: z.string().optional(),
        spawnDedicatedGpu: colabGpuTierSchema.optional(),
        pauseAiIfNeeded: z.boolean().optional(),
      })
      .optional(),
    output: mediaStudioStatusSchema,
  }),
  stopServer: procedure({
    input: z
      .object({
        workspace: z.string().optional(),
      })
      .optional(),
    output: mediaStudioStatusSchema,
  }),
  /** Ana makineyi Medya Stüdyosu'na atar: sohbet modeli silinir, stüdyo kurulur. */
  assignMainMachine: procedure({
    input: z
      .object({
        presetId: mediaStudioPresetIdSchema.optional(),
      })
      .optional(),
    output: mediaStudioStatusSchema,
  }),
  toggleAiOnMain: procedure({
    input: z.object({
      action: z.enum(['pause', 'resume']),
    }),
    output: mediaStudioStatusSchema,
  }),
  downloadPreset: procedure({
    input: z.object({
      presetId: mediaStudioPresetIdSchema,
      includeFastLora: z.boolean().optional(),
      workspace: z.string().optional(),
    }),
    output: mediaStudioDownloadJobSchema,
  }),
  deletePreset: procedure({
    input: z.object({
      presetId: mediaStudioPresetIdSchema,
      workspace: z.string().optional(),
      /** Ardından indirilecek modelle ortak dosyalar silinmez. */
      keepFilesFor: z.array(mediaStudioPresetIdSchema).max(9).optional(),
    }),
    output: mediaStudioStatusSchema,
  }),
  downloadCustomLora: procedure({
    input: z.object({
      url: z.string().url(),
      fileName: z.string().optional(),
      workspace: z.string().optional(),
    }),
    output: mediaStudioDownloadJobSchema,
  }),
  generate: procedure({
    input: mediaStudioGenerateRequestSchema,
    output: mediaStudioGenerationJobSchema,
  }),
  cancelGeneration: procedure({
    input: z
      .object({
        jobId: z.string().optional(),
      })
      .optional(),
    output: mediaStudioStatusSchema,
  }),
  listGallery: procedure({
    input: z.void(),
    output: z.array(mediaStudioGalleryItemSchema),
  }),
  deleteGalleryItem: procedure({
    input: z.object({
      id: z.string().min(1),
    }),
    output: z.object({ deleted: z.boolean() }),
  }),
  readGalleryMedia: procedure({
    input: z.object({
      id: z.string().min(1).max(256),
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      maxBytes: z.number().int().min(1024).max(MEDIA_STUDIO_GALLERY_MAX_CHUNK_BYTES).optional(),
    }),
    output: z.object({
      id: z.string(),
      name: z.string(),
      mimeType: z.string(),
      size: z.number().int().nonnegative(),
      offset: z.number().int().nonnegative(),
      base64: z.string(),
      eof: z.boolean(),
      maxChunkBytes: z.number().int().positive(),
    }),
  }),
  pickImage: procedure({
    input: z.void(),
    output: z.object({ path: z.string().nullable() }),
  }),
  revealOutput: procedure({
    input: z.object({
      filePath: z.string().min(1),
    }),
    output: z.object({ ok: z.boolean() }),
  }),
  openComfyUi: procedure({
    input: z.object({
      url: z.string().url(),
    }),
    output: z.object({ ok: z.boolean() }),
  }),
});

export type MediaStudioContract = typeof mediaStudioContract;
