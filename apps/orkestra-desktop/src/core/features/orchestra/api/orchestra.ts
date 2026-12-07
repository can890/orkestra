import { procedure } from '@orkestra/wire/rpc';
import { z } from 'zod';
import {
  orchestraTeamBlueprintSchema,
  orchestraTeamStateSchema,
  TEAM_ROLE_KINDS,
} from './orchestra-team-blueprint';

/** Ajan seçicide gösterilen sanal Orkestra girdisinin kimliği. Gerçek bir eklenti değildir. */
export const ORCHESTRA_AGENT_ID = 'orkestra';

/** Şefin yönetebileceği bir işçi ajan; renderer kurulu ve ACP destekli ajanlardan üretir. */
export const orchestraWorkerAgentSchema = z.object({
  providerId: z.string().min(1),
  name: z.string().min(1),
  models: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string().optional(),
      intelligence: z.number().optional(),
      speed: z.number().optional(),
    })
  ),
});
export type OrchestraWorkerAgent = z.infer<typeof orchestraWorkerAgentSchema>;

export const orchestraSettingsSchema = z.object({
  conductorProviderId: z.string().min(1),
  conductorModel: z.string().nullable(),
  workers: z.array(orchestraWorkerAgentSchema).min(1),
  /** Aynı anda çalışabilecek işçi sayısı; 0 sınırsız demektir. */
  maxParallel: z.number().int().min(0).max(1000),
  autoApproveWorkers: z.boolean(),
  /** Her işçiye ayrı geçici Git çalışma kopyası (worktree) açılsın mı. */
  isolateWorktrees: z.boolean().optional(),
  /** Kullanıcının yönlendirme tercihleri; yerleşik profillerin önüne geçer. */
  routingNotes: z.string().max(8000),
  /** Opsiyonel Ajan Takımı (3 katmanlı Blueprint) yapılandırması. */
  teamBlueprint: orchestraTeamBlueprintSchema.optional(),
});
export type OrchestraSettings = z.infer<typeof orchestraSettingsSchema>;

export const orchestraBoardMessageKindSchema = z.enum(['brief', 'update', 'question', 'result']);
export type OrchestraBoardMessageKind = z.infer<typeof orchestraBoardMessageKindSchema>;

export const orchestraBoardMessageSchema = z.object({
  id: z.string(),
  author: z.string().min(1).max(120),
  to: z.string().max(120).nullable().optional(),
  kind: orchestraBoardMessageKindSchema,
  text: z.string().min(1).max(4000),
  createdAt: z.number().int(),
});
export type OrchestraBoardMessage = z.infer<typeof orchestraBoardMessageSchema>;

export const orchestraWorkerMergeStatusSchema = z.enum([
  'pending',
  'merged',
  'conflict',
  'cleaned',
]);
export type OrchestraWorkerMergeStatus = z.infer<typeof orchestraWorkerMergeStatusSchema>;

export const orchestraWorkerStatusSchema = z.enum([
  'starting',
  'running',
  'awaiting-permission',
  'done',
  'error',
  'cancelled',
  /** Sonuç belirlenemedi: oturum kayboldu, konuşma silindi ya da tur yarıda kesildi. */
  'lost',
]);
export type OrchestraWorkerStatus = z.infer<typeof orchestraWorkerStatusSchema>;

export const orchestraWorkerSummarySchema = z.object({
  workerId: z.string(),
  providerId: z.string(),
  agentName: z.string(),
  model: z.string().nullable(),
  title: z.string(),
  role: z.string().nullable(),
  createdAt: z.number(),
  modelName: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  difficulty: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  /** İzole Git çalışma kopyası bilgileri (paralel dosya çakışmasını önlemek için). */
  worktreePath: z.string().nullable().optional(),
  branchName: z.string().nullable().optional(),
  mergeStatus: orchestraWorkerMergeStatusSchema.nullable().optional(),
  /** Blueprint rolü ve dosya sahipliği kısıtları. */
  teamRole: z.enum(TEAM_ROLE_KINDS).nullable().optional(),
  ownedPaths: z.array(z.string()).optional(),
  readOnly: z.boolean().optional(),
  offLimitsBlocked: z.array(z.string()).optional(),
  /** İşçinin son bilinen durumu, bitiş zamanı ve raporu (alt ajan kartları için). */
  status: orchestraWorkerStatusSchema.optional(),
  settledAt: z.number().nullable().optional(),
  report: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
});
export type OrchestraWorkerSummary = z.infer<typeof orchestraWorkerSummarySchema>;

export const orchestraSessionSchema = z.object({
  conversationId: z.string(),
  settings: orchestraSettingsSchema,
  workers: z.array(orchestraWorkerSummarySchema),
  board: z.array(orchestraBoardMessageSchema).optional(),
  teamState: orchestraTeamStateSchema.optional(),
});
export type OrchestraSession = z.infer<typeof orchestraSessionSchema>;

const conversationKey = z.object({ conversationId: z.string() });

export const mergeWorkerResultSchema = z.object({
  ok: z.boolean(),
  merged: z.boolean(),
  conflicted: z.boolean().optional(),
  commitsMerged: z.number().int().nonnegative().optional(),
  offLimitsBlocked: z.array(z.string()).optional(),
  message: z.string(),
});
export type MergeWorkerResult = z.infer<typeof mergeWorkerResultSchema>;

export const mergeAllWorkersItemSchema = z.object({
  workerId: z.string(),
  title: z.string(),
  branchName: z.string(),
  ok: z.boolean(),
  merged: z.boolean(),
  conflicted: z.boolean().optional(),
  message: z.string(),
});
export type MergeAllWorkersItem = z.infer<typeof mergeAllWorkersItemSchema>;

export const mergeAllWorkersResultSchema = z.object({
  ok: z.boolean(),
  mergedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  results: z.array(mergeAllWorkersItemSchema),
  message: z.string(),
});
export type MergeAllWorkersResult = z.infer<typeof mergeAllWorkersResultSchema>;

/** Konuşmalar sözleşmesine `orchestra` alt sözleşmesi olarak eklenir. */
export const orchestraContractDefinitions = {
  register: procedure({
    input: z.object({
      conversationId: z.string(),
      projectId: z.string(),
      taskId: z.string(),
      settings: orchestraSettingsSchema,
    }),
    output: z.void(),
  }),
  get: procedure({
    input: conversationKey,
    output: orchestraSessionSchema.nullable(),
  }),
  /** Şefin ilk istemine gizli bağlam olarak eklenen çalışma kılavuzu; şef değilse null. */
  conductorContext: procedure({
    input: conversationKey,
    output: z.string().nullable(),
  }),
  /** Ortak mesaj panosundaki iletileri okur. */
  board: procedure({
    input: conversationKey,
    output: z.array(orchestraBoardMessageSchema),
  }),
  /** Ortak mesaj panosuna kullanıcı veya şef notu ekler. */
  postBoard: procedure({
    input: z.object({
      conversationId: z.string().min(1),
      author: z.string().min(1).max(120).optional(),
      to: z.string().max(120).optional(),
      kind: orchestraBoardMessageKindSchema.optional(),
      text: z.string().trim().min(1).max(4000),
    }),
    output: orchestraBoardMessageSchema,
  }),
  /** İzole bir işçinin dalını ana görev çalışma kopyasına güvenle birleştirir. */
  mergeWorker: procedure({
    input: z.object({
      conversationId: z.string().min(1),
      workerId: z.string().min(1),
      cleanup: z.boolean().optional(),
      allowOffLimits: z.boolean().optional(),
    }),
    output: mergeWorkerResultSchema,
  }),
  /** Bekleyen tüm izole işçi dallarını sırayla ana görev çalışma kopyasına birleştirir. */
  mergeAllWorkers: procedure({
    input: z.object({
      conversationId: z.string().min(1),
      cleanup: z.boolean().optional(),
      allowOffLimits: z.boolean().optional(),
    }),
    output: mergeAllWorkersResultSchema,
  }),
  /** Çalışan bir Orkestra / Ajan Takımı işçisini alt ajan panelinden durdurur. */
  cancelWorker: procedure({
    input: z.object({
      conversationId: z.string().min(1),
      workerId: z.string().min(1),
    }),
    output: z.object({
      workerId: z.string(),
      cancelled: z.boolean(),
      status: orchestraWorkerStatusSchema,
    }),
  }),
};
