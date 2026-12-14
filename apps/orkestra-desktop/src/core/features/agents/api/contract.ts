import {
  hostDependencyErrorSchema,
  hostDependencySelectionSchema,
  resolvedHostDependencySchema,
} from '@orkestra/core/primitives/host-dependencies/api';
import { hostRefSchema } from '@orkestra/core/primitives/host/api';
import {
  agentConfigAuthErrorSchema,
  agentConfigContract,
  agentConfigListSchema,
  hooksStatusSchema,
} from '@orkestra/core/runtimes/agent-config/api';
// The auth capability module directly: the plugins barrel drags in the plugin
// host and its node-only dependencies, which this isomorphic contract must not.
import { agentAuthStatusSchema } from '@orkestra/core/services/agent-plugins/api/plugins/capabilities/auth';
import { hostDependencyOperationProgressSchema } from '@orkestra/core/services/host-dependencies/api';
import { runtimeResolveErrorSchema } from '@orkestra/core/services/runtime-broker/api';
import type { Result } from '@orkestra/shared';
import {
  defineContract,
  fallible,
  liveJob,
  liveLog,
  liveModel,
  liveState,
  procedure,
} from '@orkestra/wire/rpc';
import { z } from 'zod';
import type {
  AgentInstallationStatus,
  AgentInstallError,
  AgentMetadata,
  AgentPayload,
  AgentSettings,
  AgentUninstallError,
  AgentUpdateError,
  InstallMethod,
} from '@core/primitives/agents/api';
import type { ProviderCustomConfig } from '@core/primitives/app-settings/api';

const hostInputSchema = z.object({ host: hostRefSchema });
const agentInputSchema = hostInputSchema.extend({ id: z.string() });
const providerInputSchema = hostInputSchema.extend({ providerId: z.string() });
const agentsAuthErrorSchema = z.union([agentConfigAuthErrorSchema, runtimeResolveErrorSchema]);

export const remoteAgentCatalogModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  intelligence: z.number().optional(),
  speed: z.number().optional(),
});

export const remoteAgentCatalogItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  installed: z.boolean(),
  supportsAcp: z.boolean(),
  models: z.array(remoteAgentCatalogModelSchema),
});
export type RemoteAgentCatalogItem = z.infer<typeof remoteAgentCatalogItemSchema>;

export const colabQwenPhaseSchema = z.enum([
  'stopped',
  'starting_vm',
  'uploading_engine',
  'downloading_model',
  'starting_server',
  'opening_tunnel',
  'running',
  'compute_only',
  'stopping',
  'error',
]);

export const colabQwenVariantSchema = z.enum(['original', 'uncensored']);
export const colabAiFamilySchema = z.enum(['qwen', 'deepseek', 'deepseek41', 'deepseek41_1214']);
export type ColabAiFamilyDto = z.infer<typeof colabAiFamilySchema>;
export type ColabQwenVariantDto = z.infer<typeof colabQwenVariantSchema>;

export const colabAiStatusSchema = z.enum(['stopped', 'starting', 'running', 'stopping', 'error']);
export type ColabAiStatusDto = z.infer<typeof colabAiStatusSchema>;

export const colabOffloadModeSchema = z.enum(['hybrid', 'colab_all', 'off']);
export type ColabOffloadModeDto = z.infer<typeof colabOffloadModeSchema>;

export const colabGpuTierSchema = z.enum([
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
]);
export type ColabGpuTierDto = z.infer<typeof colabGpuTierSchema>;

export const colabHardwareInfoSchema = z.object({
  gpuName: z.string().nullable(),
  gpuShort: z.string().nullable(),
  vramTotalMb: z.number().nullable(),
  vramUsedMb: z.number().nullable(),
  gpuUtilPct: z.number().nullable(),
  cpuCores: z.number().nullable(),
  ramGb: z.number().nullable(),
  ramUsedGb: z.number().nullable().optional(),
  ramFreeGb: z.number().nullable().optional(),
  diskTotalGb: z.number().nullable().optional(),
  diskUsedGb: z.number().nullable().optional(),
  diskFreeGb: z.number().nullable().optional(),
});
export type ColabHardwareInfoDto = z.infer<typeof colabHardwareInfoSchema>;

export const colabWorkSlotSchema = z.object({
  id: z.string().optional(),
  active: z.boolean(),
  phase: z.enum(['stopped', 'starting', 'running', 'stopping', 'error']),
  account: z.string().nullable(),
  session: z.string().optional(),
  machine: colabGpuTierSchema.nullable(),
  stageLabel: z.string(),
  error: z.string().nullable(),
  hardware: colabHardwareInfoSchema.nullable(),
  guardActive: z.boolean(),
  startedAt: z.number().nullable(),
  startBalance: z.number().nullable(),
  autoScaled: z.boolean().optional(),
  updatedAt: z.number(),
});
export type ColabWorkSlotDto = z.infer<typeof colabWorkSlotSchema>;

export const colabWorkspaceJobsSchema = z.array(
  z.object({
    workspaceId: z.string(),
    label: z.string(),
    isDefault: z.boolean(),
    isMain: z.boolean(),
    error: z.string().nullable(),
    jobs: z.array(
      z.object({
        jobId: z.string(),
        name: z.string(),
        status: z.enum(['running', 'completed', 'failed']),
        startedAt: z.number().nullable(),
        finishedAt: z.number().nullable(),
        exitCode: z.number().nullable(),
        movedFrom: z.string().nullable(),
        movable: z.boolean(),
      })
    ),
  })
);
export type ColabWorkspaceJobsDto = z.infer<typeof colabWorkspaceJobsSchema>;

export const colabQwenStatusSchema = z.object({
  phase: colabQwenPhaseSchema,
  variant: colabQwenVariantSchema,
  stageLabel: z.string(),
  balanceUnits: z.number().nullable(),
  usageRatePerHour: z.number().nullable(),
  activeSession: z.boolean(),
  tunnelOpen: z.boolean(),
  serverHealthy: z.boolean(),
  error: z.string().nullable(),
  updatedAt: z.number(),
  aiStatus: colabAiStatusSchema,
  autoOffloadEnabled: z.boolean(),
  offloadMode: colabOffloadModeSchema.optional(),
  autoScaleEnabled: z.boolean().optional(),
  computeIdleTimeoutMinutes: z.number(),
  aiIdleTimeoutMinutes: z.number(),
  lastComputeActivityAt: z.number().nullable(),
  lastAiActivityAt: z.number().nullable(),
  computeIdleRemainingSec: z.number().nullable(),
  aiIdleRemainingSec: z.number().nullable(),
  activeComputeJobs: z.number(),
  hardware: colabHardwareInfoSchema.nullable(),
  vmGuardActive: z.boolean(),
  autoStopNotice: z.string().nullable(),
  machine: colabGpuTierSchema.nullable().optional(),
  measuredRatesPerHour: z.record(z.string(), z.number()).optional(),
  sessionStartBalance: z.number().nullable().optional(),
  account: z.string().nullable().optional(),
  family: colabAiFamilySchema.optional(),
  /** Ana makinenin görevi: sohbet yapay zekâsı ya da Medya Stüdyosu (görsel + video). */
  mainRole: z.enum(['ai', 'media']).optional(),
  accounts: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        balanceUnits: z.number().nullable(),
        usageRatePerHour: z.number().nullable(),
        activeAssignments: z.number().nullable(),
        error: z.string().nullable(),
      })
    )
    .optional(),
  /** Varsayılan çalışma alanı (eski tek alanlı istemciler için). */
  workSlot: colabWorkSlotSchema.nullable().optional(),
  /** Açık, açılan ya da hata veren tüm çalışma alanları. */
  workSlots: z.array(colabWorkSlotSchema).optional(),
  /**
   * Komutların kendiliğinden gittiği alan (birincil): çalışma alanı kimliği ya da yapay zekâ
   * makinesi için `main`.
   */
  defaultWorkSlotId: z.string().nullable().optional(),
  /** Yapay zekâ makinesi aynı zamanda çalışma alanı olarak da kullanılıyor (ortak). */
  mainSharedAsWork: z.boolean().optional(),
});
export type ColabQwenStatusDto = z.infer<typeof colabQwenStatusSchema>;

export const agentsDomain = 'agents' as const;

export const agentsContract = defineContract({
  // Static plugin-registry metadata (icons, display names); identical on every host.
  listMetadata: procedure({ input: z.void(), output: z.custom<AgentMetadata[]>() }),
  // Sanitized read-only catalog for remote/mobile clients (no settings, env vars, paths, or keys).
  listRemoteCatalog: procedure({
    input: z.void(),
    output: z.array(remoteAgentCatalogItemSchema),
  }),
  list: fallible({
    input: hostInputSchema,
    data: z.custom<AgentPayload[]>(),
    error: runtimeResolveErrorSchema,
  }),
  get: fallible({
    input: agentInputSchema,
    data: z.custom<AgentPayload | null>(),
    error: runtimeResolveErrorSchema,
  }),
  listAgentInstallationStatus: fallible({
    input: hostInputSchema,
    data: z.custom<AgentInstallationStatus[]>(),
    error: runtimeResolveErrorSchema,
  }),
  install: liveJob({
    input: agentInputSchema.extend({
      method: z.custom<InstallMethod>().optional(),
      elevate: z.boolean().optional(),
    }),
    progress: hostDependencyOperationProgressSchema,
    result: z.custom<AgentInstallationStatus>(),
    error: z.union([z.custom<AgentInstallError>(), runtimeResolveErrorSchema]),
  }),
  update: liveJob({
    input: agentInputSchema.extend({
      method: z.custom<InstallMethod>().optional(),
      elevate: z.boolean().optional(),
    }),
    progress: hostDependencyOperationProgressSchema,
    result: z.custom<AgentInstallationStatus>(),
    error: z.union([z.custom<AgentUpdateError>(), runtimeResolveErrorSchema]),
  }),
  uninstall: fallible({
    input: agentInputSchema.extend({ method: z.custom<InstallMethod>().optional() }),
    data: z.custom<Result<AgentInstallationStatus, AgentUninstallError>>(),
    error: runtimeResolveErrorSchema,
  }),
  getDefaultSettings: fallible({
    input: agentInputSchema,
    data: z.custom<ProviderCustomConfig>(),
    error: runtimeResolveErrorSchema,
  }),
  getSettings: fallible({
    input: agentInputSchema,
    data: z.custom<AgentSettings>(),
    error: runtimeResolveErrorSchema,
  }),
  updateSettings: fallible({
    input: agentInputSchema.extend({ config: z.custom<Partial<ProviderCustomConfig>>() }),
    data: z.void(),
    error: runtimeResolveErrorSchema,
  }),
  setUsedInstallation: fallible({
    input: agentInputSchema.extend({ selection: hostDependencySelectionSchema }),
    data: z.void(),
    error: z.union([hostDependencyErrorSchema, runtimeResolveErrorSchema]),
  }),
  resolveInstallation: fallible({
    input: agentInputSchema.extend({ selection: hostDependencySelectionSchema.optional() }),
    data: resolvedHostDependencySchema,
    error: z.union([hostDependencyErrorSchema, runtimeResolveErrorSchema]),
  }),
  refreshLatestVersion: fallible({
    input: agentInputSchema,
    data: z.void(),
    error: runtimeResolveErrorSchema,
  }),
  probeAll: fallible({
    input: hostInputSchema,
    data: z.void(),
    error: runtimeResolveErrorSchema,
  }),

  auth: liveModel({
    key: hostInputSchema,
    states: {
      list: liveState({ data: agentConfigListSchema }),
    },
  }),
  accountUsage: fallible({
    input: providerInputSchema,
    data: agentConfigContract.accountUsage.output,
    error: runtimeResolveErrorSchema,
  }),
  hooksStatus: fallible({
    input: agentConfigContract.hooksStatus.input.extend(hostInputSchema.shape),
    data: hooksStatusSchema,
    error: runtimeResolveErrorSchema,
  }),
  startLogin: fallible({
    input: agentConfigContract.startLogin.input.extend(hostInputSchema.shape),
    data: z.void(),
    error: agentsAuthErrorSchema,
  }),
  cancelLogin: fallible({
    input: providerInputSchema,
    data: z.void(),
    error: agentsAuthErrorSchema,
  }),
  sendLoginInput: fallible({
    input: agentConfigContract.sendLoginInput.input.extend(hostInputSchema.shape),
    data: z.void(),
    error: agentsAuthErrorSchema,
  }),
  resizeLogin: fallible({
    input: agentConfigContract.resizeLogin.input.extend(hostInputSchema.shape),
    data: z.void(),
    error: agentsAuthErrorSchema,
  }),
  markUrlHandled: fallible({
    input: agentConfigContract.markUrlHandled.input.extend(hostInputSchema.shape),
    data: z.void(),
    error: agentsAuthErrorSchema,
  }),
  refreshAuthStatus: fallible({
    input: providerInputSchema,
    data: agentAuthStatusSchema,
    error: agentsAuthErrorSchema,
  }),
  loginOutput: liveLog({
    key: providerInputSchema,
  }),
  colabQwenStatus: procedure({
    input: z
      .object({
        refresh: z.boolean().optional(),
        refreshHardware: z.boolean().optional(),
      })
      .optional(),
    output: colabQwenStatusSchema,
  }),
  colabQwenStart: procedure({
    input: z
      .object({
        variant: colabQwenVariantSchema.optional(),
        family: colabAiFamilySchema.optional(),
        gpu: colabGpuTierSchema.optional(),
        account: z.string().max(32).optional(),
      })
      .optional(),
    output: colabQwenStatusSchema,
  }),
  colabQwenStop: procedure({
    input: z.void(),
    output: colabQwenStatusSchema,
  }),
  colabAiStop: procedure({
    input: z.void(),
    output: colabQwenStatusSchema,
  }),
  colabAiStart: procedure({
    input: z
      .object({
        variant: colabQwenVariantSchema.optional(),
        family: colabAiFamilySchema.optional(),
      })
      .optional(),
    output: colabQwenStatusSchema,
  }),
  colabComputeStart: procedure({
    input: z
      .object({ gpu: colabGpuTierSchema.optional(), account: z.string().max(32).optional() })
      .optional(),
    output: colabQwenStatusSchema,
  }),
  colabWorkStart: procedure({
    input: z.object({
      gpu: colabGpuTierSchema,
      account: z.string().max(32).optional(),
      /** Bu alanı (yeniden) aç. */
      slotId: z.string().max(64).optional(),
      /** Açık alanlara dokunmadan yeni alan ekle. */
      add: z.boolean().optional(),
    }),
    output: colabQwenStatusSchema,
  }),
  /** Bir çalışma alanını kapatır; istenirse çalışan işleri önce başka alana taşır. */
  colabWorkClose: procedure({
    input: z.object({
      slotId: z.string().max(64),
      moveJobsTo: z.string().max(64).nullable().optional(),
    }),
    output: z.object({
      status: colabQwenStatusSchema,
      moved: z.array(z.object({ jobId: z.string(), name: z.string() })),
      failed: z.array(z.object({ jobId: z.string(), name: z.string(), reason: z.string() })),
      movedTo: z.string().nullable(),
    }),
  }),
  colabWorkSetDefault: procedure({
    input: z.object({ slotId: z.string().max(64) }),
    output: colabQwenStatusSchema,
  }),
  colabWorkDismiss: procedure({
    input: z.object({ slotId: z.string().max(64) }),
    output: colabQwenStatusSchema,
  }),
  colabWorkspaceJobs: procedure({
    input: z.void(),
    output: colabWorkspaceJobsSchema,
  }),
  colabWorkStop: procedure({
    input: z.void(),
    output: colabQwenStatusSchema,
  }),
  /**
   * Yapay zekâ makinesini kapatmadan çalışma alanına çevirir. Üzerinde yapay zekâ çalışıyorsa
   * `stopAi` ile önce durdurulur (VRAM boşalır); verilmezse çevrilmez ve hata döner.
   */
  colabWorkAdopt: procedure({
    input: z.object({ stopAi: z.boolean().optional() }).optional(),
    output: colabQwenStatusSchema,
  }),
  /** Yapay zekâ makinesini aynı zamanda çalışma alanı olarak kullan (ortak) ya da bırak. */
  colabWorkShareMain: procedure({
    input: z.object({ shared: z.boolean() }),
    output: colabQwenStatusSchema,
  }),
  colabWorkToMain: procedure({
    input: z.void(),
    output: colabQwenStatusSchema,
  }),
  /**
   * Ana makineyi Medya Stüdyosu'na atar: sohbet modeli silinir, ComfyUI kurulur ve istenen
   * görsel/video modeli iner. Geri dönüş için colabAiStart kullanılır (stüdyo dosyaları silinir).
   */
  colabAssignMedia: procedure({
    input: z.object({ presetId: z.string().max(64).optional() }).optional(),
    output: colabQwenStatusSchema,
  }),
  colabComputeConfig: procedure({
    input: z.object({
      autoOffloadEnabled: z.boolean().optional(),
      offloadMode: colabOffloadModeSchema.optional(),
      autoScaleEnabled: z.boolean().optional(),
      computeIdleTimeoutMinutes: z.number().int().min(5).max(720).optional(),
      aiIdleTimeoutMinutes: z.number().int().min(5).max(720).optional(),
    }),
    output: colabQwenStatusSchema,
  }),
});

export type AgentsContract = typeof agentsContract;
