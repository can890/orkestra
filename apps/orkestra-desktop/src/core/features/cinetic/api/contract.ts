import { defineContract, procedure } from '@orkestra/wire/rpc';
import { z } from 'zod';
import type { CineticRuntimeStatus, CineticSetupResult, CineticSyncResult } from './cinetic-model';

export const cineticDomain = 'cinetic' as const;

export const cineticContract = defineContract({
  /** Cinetic çalışma zamanı (Python, FFmpeg, bağımlılıklar ve ajan yetenekleri) durumunu döndürür. */
  status: procedure({
    input: z.object({ refresh: z.boolean().optional() }),
    output: z.custom<CineticRuntimeStatus>(),
  }),
  /** Yönetilen Python sanal ortamını, paketleri ve ajan yeteneklerini hazırlar veya onarır. */
  ensureReady: procedure({
    input: z.object({ forceReinstall: z.boolean().optional() }),
    output: z.custom<CineticSetupResult>(),
  }),
  /** Paket içi Cinetic v3 yeteneğini yerel ajan dizinlerine eşitler. */
  syncSkills: procedure({
    input: z.object({}).optional(),
    output: z.custom<CineticSyncResult>(),
  }),
});
