import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';
import {
  WireError,
  type Controller,
  type LiveSnapshot,
  type LiveSource,
  type LiveUpdate,
  type WireFile,
} from '@orkestra/wire/rpc';
import { z } from 'zod';
import {
  colabAiFamilySchema,
  colabGpuTierSchema,
  colabQwenVariantSchema,
} from '@core/features/agents/api/contract';
import {
  MAX_LOOP_INTERVAL_MS,
  MAX_LOOP_MAX_RUNS,
  MIN_LOOP_INTERVAL_MS,
} from '@core/features/conversations/api/conversation-loop';
import {
  mediaStudioModeSchema,
  mediaStudioPresetIdSchema,
} from '@core/features/media-studio/api/model';
import { TEAM_EFFORT_LEVELS } from '@core/features/orchestra/api/orchestra-team-blueprint';
import {
  HEY_SOVRA_MAX_ATTACHMENT_BASE64_CHARS,
  HEY_SOVRA_MAX_ATTACHMENT_TEXT_CHARS,
  HEY_SOVRA_MAX_ATTACHMENTS,
  heySovraSpeakerLockStrictnessSchema,
  heySovraSuppressDaemonInputSchema,
  heySovraSyncSnapshotSchema,
  heySovraSmartHomeActionInputSchema,
  heySovraSmartHomeConfigureIcseeInputSchema,
  heySovraSmartHomeConnectBekoHomeWhizInputSchema,
  heySovraSmartHomeConnectHaierHonInputSchema,
  heySovraSmartHomeConnectSmartThingsInputSchema,
  heySovraSmartHomeDisconnectProviderInputSchema,
  heySovraSmartHomeQrPollInputSchema,
  heySovraSmartHomeStartGoogleOAuthInputSchema,
  heySovraSmartHomeStartSmartLifeQrInputSchema,
  heySovraVacuumActionInputSchema,
  heySovraVacuumQrPollInputSchema,
  heySovraVacuumSaveManualInputSchema,
} from '@core/features/hey-sovra/api/contract';
import {
  phoneHelloInputSchema,
  phoneRespondInputSchema,
} from '@core/features/phone-control/api/contract';
import { issueProviderIdSchema } from '@core/primitives/linked-issues/api';
import { sidebarSnoozeInput } from '@core/primitives/mementos/api';
import {
  defaultRemoteMediaCacheDir,
  sanitizeRemoteHistoryResult,
  wrapLiveSourceForRemote,
  type RemotePayloadGuardOptions,
} from './remote-payload-guard';

/**
 * UZAK (MOBİL) OTURUMLARA AÇILAN YÜZEYİN TEK KAYNAĞI.
 *
 * Bu dosya bir İZİN LİSTESİDİR: burada adı geçmeyen her Wire yordamı ve canlı konu, varsayılan
 * olarak reddedilir (`UNKNOWN_PROCEDURE` / `UNKNOWN_TOPIC`). Yeni bir uç nokta eklenince uzak
 * yüzeye KENDİLİĞİNDEN girmez. Şunlar hiçbir koşulda eklenmez: sırlar ve token'lar, SSH kimlik
 * bilgileri, hesap/sağlayıcı oturum açma, terminal/PTY, dosya yazma/okuma ve ayar değiştirme,
 * proje/görev oluşturma-silme, MCP, entegrasyon ve `remoteAccess` (eşleştirme) alanı.
 *
 * Liste `agents/architecture/remote-access.md` ile eşleşmelidir (remote-surface.test.ts denetler).
 */

type Guard = (input: unknown) => string | null;

const conversationIdInput = z.object({ conversationId: z.string().min(1).max(256) });
const MOBILE_IMAGE_MAX_BYTES = 512 * 1024;
const MOBILE_IMAGE_MAX_BASE64_CHARS = 699_056;
const MOBILE_FILE_MAX_BYTES = 2 * 1024 * 1024;
const MOBILE_FILE_MAX_BASE64_CHARS = 2_796_204;

const MOBILE_FILE_MIME_TYPES = [
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'text/html',
  'text/xml',
  'text/javascript',
  'text/typescript',
  'text/css',
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/ogg',
  'audio/webm',
] as const;

const mobileImage = z
  .object({
    name: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[^/\\\u0000-\u001f]+$/u),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
    data: z
      .string()
      .min(4)
      .max(MOBILE_IMAGE_MAX_BASE64_CHARS)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();

const mobileFile = z
  .object({
    name: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[^/\\\u0000-\u001f]+$/u),
    mimeType: z.enum(MOBILE_FILE_MIME_TYPES),
    data: z
      .string()
      .min(4)
      .max(MOBILE_FILE_MAX_BASE64_CHARS)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();

const sendPromptInput = z.object({
  conversationId: z.string().min(1).max(256),
  promptId: z.string().uuid(),
  prompt: z
    .object({
      text: z.string().max(100_000),
      // Mobil görseller ve dosyalar yalnızca aşağıdaki kısıtlı bayt alanlarıyla alınır.
      hiddenContext: z.undefined().optional(),
      attachments: z.array(z.never()).max(0).optional(),
      mobileDelivery: z.literal(true).optional(),
      mobileImages: z.array(mobileImage).min(1).max(4).optional(),
      mobileFiles: z.array(mobileFile).min(1).max(3).optional(),
    })
    .strict()
    .refine((prompt) =>
      Boolean(prompt.text.trim() || prompt.mobileImages?.length || prompt.mobileFiles?.length)
    )
    .refine(
      (prompt) => (!prompt.mobileImages && !prompt.mobileFiles) || prompt.mobileDelivery === true
    ),
  placement: z.enum(['auto', 'queue', 'steer']).optional(),
});
const loadHistoryInput = z.object({
  conversationId: z.string().min(1).max(256),
  before: z.number().int().optional(),
  limit: z.number().int().min(1).max(200),
});
// Telefon sıradaki mesajı yerinde düzenleyebilir, silebilir ya da öne alabilir.
const editQueuedPromptInput = z.union([
  z
    .object({
      conversationId: z.string().min(1).max(256),
      id: z.string().min(1).max(256),
      input: z
        .object({
          text: z.string().trim().min(1).max(100_000),
          hiddenContext: z.undefined().optional(),
          attachments: z.array(z.never()).max(0).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      conversationId: z.string().min(1).max(256),
      id: z.string().min(1).max(256),
      text: z.string().trim().min(1).max(100_000),
    })
    .strict(),
]);
const renameConversationInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    name: z.string().trim().min(1).max(200),
  })
  .strict();
const moveTaskToProjectInput = z
  .object({
    taskId: z.string().min(1).max(256),
    toProjectId: z.string().min(1).max(256),
    chatTitle: z.string().trim().min(1).max(200).optional(),
    createdProject: z.boolean().optional(),
  })
  .strict();
const renameTaskRemoteInput = z.union([
  z
    .object({
      key: z.object({ projectId: z.string().min(1).max(256) }).strict(),
      input: z
        .object({
          taskId: z.string().min(1).max(256),
          newName: z.string().trim().min(1).max(200),
        })
        .strict(),
      mutationId: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      projectId: z.string().min(1).max(256),
      taskId: z.string().min(1).max(256),
      newName: z.string().trim().min(1).max(200),
    })
    .strict(),
]);
const deleteQueuedPromptInput = z
  .object({ conversationId: z.string().min(1).max(256), id: z.string().min(1).max(256) })
  .strict();
const changeQueuePromptOrderInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    ids: z.array(z.string().min(1).max(256)).max(200),
  })
  .strict();
const resolvePermissionInput = z.object({
  conversationId: z.string().min(1).max(256),
  requestId: z.string().min(1).max(512),
  optionId: z.string().min(1).max(512),
});
const resolveElicitationInput = z.object({
  conversationId: z.string().min(1).max(256),
  requestId: z.string().min(1).max(512),
  action: z.enum(['accept', 'decline', 'cancel']),
  content: z
    .record(
      z.string().max(256),
      z.union([
        z.string().max(8000),
        z.number(),
        z.boolean(),
        z.array(z.string().max(1000)).max(64),
      ])
    )
    .optional(),
});
const resolveRepositoryDestinationInput = z
  .object({
    host: z.object({ type: z.literal('local') }).strict(),
    name: z.string().trim().min(1).max(120),
  })
  .strict();
const createProjectInput = z
  .object({
    type: z.literal('local'),
    name: z.string().trim().min(1).max(120),
    path: z.string().trim().min(1).max(512),
    initGitRepository: z.boolean().optional(),
  })
  .strict();
/**
 * Telefondan sohbet (görev) silme. Seçenek kabul edilmez: uzak yüzey her zaman yalnız sohbet
 * kayıtlarını siler; görevin çalışma klasörü (worktree) ve dalı telefondan asla silinmez.
 */
const deleteTaskRemoteInput = z
  .object({
    projectId: z.string().min(1).max(256),
    taskId: z.string().min(1).max(256),
  })
  .strict();

const createTaskInput = z
  .object({
    id: z.string().uuid(),
    projectId: z.string().min(1).max(256),
    taskConfig: z
      .object({
        version: z.literal('1'),
        name: z.string().trim().min(1).max(200),
        initialConversation: z
          .object({
            id: z.string().uuid(),
            provider: z.string().min(1).max(64),
            title: z.string().trim().min(1).max(200).optional(),
            initialPrompt: z.string().max(100_000).optional(),
            type: z.literal('acp'),
          })
          .strict()
          .optional(),
      })
      .strict(),
    workspaceConfig: z
      .object({
        version: z.literal('2'),
        git: z.object({ kind: z.literal('none') }).strict(),
        workspace: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('new-worktree') }).strict(),
          z
            .object({
              kind: z.literal('repository-instance'),
              workspaceId: z.string().min(1).max(256),
            })
            .strict(),
        ]),
      })
      .strict(),
  })
  .strict();
const createConversationInput = z
  .object({
    id: z.string().uuid(),
    projectId: z.string().min(1).max(256),
    taskId: z.string().min(1).max(256),
    provider: z.string().min(1).max(64),
    title: z.string().trim().min(1).max(200),
    initialPrompt: z.string().max(100_000).optional(),
    type: z.literal('acp'),
  })
  .strict();
const setOptionInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    key: z.enum(['model', 'mode', 'effort', 'collaborationMode']),
    value: z.string().min(1).max(256),
  })
  .strict();
const cancelSubagentInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    runId: z.string().uuid(),
  })
  .strict();
const handoffChainSegmentSchema = z
  .object({
    conversationId: z.string().min(1).max(256),
    fromProviderId: z.string().min(1).max(64),
    fromModelLabel: z.string().min(1).max(256),
    toProviderId: z.string().min(1).max(64),
    toModelLabel: z.string().min(1).max(256),
    createdAt: z.number().finite(),
  })
  .strict();
const handoffPutInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    record: z
      .object({
        version: z.literal(1),
        mode: z.enum(['fork', 'handoff', 'inline-handoff', 'context-handoff']),
        sourceConversationId: z.string().min(1).max(256),
        sourceTitle: z.string().min(1).max(300),
        sourceItemId: z.string().min(1).max(256).optional(),
        context: z.string().min(0).max(50_000),
        contextDelivered: z.boolean().optional(),
        createdAt: z.number().finite(),
        targetEffort: z.string().min(1).max(64).optional(),
        chain: z.array(handoffChainSegmentSchema).max(32).optional(),
      })
      .strict(),
  })
  .strict();
const handoffMarkSupersededInput = z
  .object({
    oldConversationId: z.string().min(1).max(256),
    newConversationId: z.string().min(1).max(256),
  })
  .strict();
const changedFilesInput = z
  .object({
    workspaceId: z.string().min(1).max(256),
    target: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('staged-vs-head') }).strict(),
      z.object({ kind: z.literal('working-vs-index') }).strict(),
    ]),
  })
  .strict();
const fileHunksInput = z
  .object({
    workspaceId: z.string().min(1).max(256),
    path: z.string().min(1).max(1024),
    scope: z.enum(['unstaged', 'staged']),
  })
  .strict();

const readMediaPreviewInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    uri: z.string().min(1).max(2048),
    // Dosya boyutu sınırı yok: telefon çok GB'lık çıktıları aralık aralık (Range) oynatır.
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    // Çağrı başına üst sınır: base64 (4/3) + zarf 16 MiB çerçeve bütçesinin altında kalır.
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(8 * 1024 * 1024)
      .optional(),
  })
  .strict();

const reviewWorkspaceInput = z.object({ workspaceId: z.string().min(1).max(256) }).strict();
const reviewPullRequestInput = reviewWorkspaceInput
  .extend({ url: z.string().min(1).max(2048) })
  .strict();
const reviewFileInput = reviewPullRequestInput
  .extend({
    path: z.string().min(1).max(1024),
    revision: z.string().min(1).max(4096),
  })
  .strict();

const generatePromptSuggestionsInput = z
  .object({
    lastUserText: z.string().max(2000).optional(),
    lastAssistantText: z.string().max(8000),
    projectName: z.string().max(200).optional(),
    taskName: z.string().max(200).optional(),
    activity: z
      .object({
        outcome: z.enum(['done', 'cancelled', 'error', 'interrupted']).optional(),
        editedFiles: z.array(z.string().max(300)).max(30).optional(),
        readFilesCount: z.number().int().nonnegative().optional(),
        executedCommands: z
          .array(
            z
              .object({
                command: z.string().max(400),
                failed: z.boolean().optional(),
              })
              .strict()
          )
          .max(20)
          .optional(),
        createdPlan: z.boolean().optional(),
        failedToolsCount: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const voiceRemoteEmotion = z.enum(['sakin', 'neutral', 'mutlu', 'şaşkın', 'üzgün', 'kızgın']);
const voiceSynthesizeRemoteInput = z
  .object({
    text: z.string().trim().min(1).max(2000),
    voiceId: z.string().min(1).max(64).optional(),
    emotion: voiceRemoteEmotion.optional(),
  })
  .strict();
const voiceRemotePreferencesInput = z
  .object({
    localTtsVoice: z.string().min(1).max(64).optional(),
    localTtsEmotion: voiceRemoteEmotion.optional(),
    ttsPlaybackRate: z.number().min(0.75).max(2.25).optional(),
    autoSpeakReplies: z.boolean().optional(),
  })
  .strict();

// Ajan Takımı (Orkestra) sıkı uzak erişim şemaları
const remoteOrchestraWorkerModelSchema = z
  .object({
    id: z.string().min(1).max(256),
    name: z.string().min(1).max(200),
    description: z.string().max(1000).optional(),
    intelligence: z.number().finite().optional(),
    speed: z.number().finite().optional(),
  })
  .strict();

const remoteOrchestraWorkerAgentSchema = z
  .object({
    providerId: z.string().min(1).max(64),
    name: z.string().min(1).max(120),
    models: z.array(remoteOrchestraWorkerModelSchema).max(100),
  })
  .strict();

const remoteTeamRoleSlotSchema = z
  .object({
    providerId: z.string().min(1).max(64),
    modelId: z.string().min(1).max(256),
    effort: z.enum(TEAM_EFFORT_LEVELS).optional(),
  })
  .strict();

const remoteOrchestraTeamBlueprintSchema = z
  .object({
    enabled: z.boolean(),
    presetId: z.string().min(1).max(64),
    presetName: z.string().min(1).max(120),
    lead: remoteTeamRoleSlotSchema,
    worker: remoteTeamRoleSlotSchema,
    verifier: remoteTeamRoleSlotSchema,
    scribe: remoteTeamRoleSlotSchema,
    leadNoCodeEdit: z.boolean().optional(),
    maxFixRounds: z.number().int().min(1).max(4).optional(),
    enforceProofGate: z.boolean().optional(),
    offLimitsWall: z.boolean().optional(),
    offLimitsPatterns: z.array(z.string().min(1).max(160)).max(24).optional(),
    lockStablePrefix: z.boolean().optional(),
    enableScribeLoop: z.boolean().optional(),
    requireUserMergeApproval: z.boolean().optional(),
  })
  .strict();

const remoteOrchestraSettingsSchema = z
  .object({
    conductorProviderId: z.string().min(1).max(64),
    conductorModel: z.string().max(256).nullable(),
    workers: z.array(remoteOrchestraWorkerAgentSchema).min(1).max(16),
    maxParallel: z.number().int().min(0).max(6),
    autoApproveWorkers: z.boolean(),
    isolateWorktrees: z.boolean().optional(),
    routingNotes: z.string().max(8000),
    teamBlueprint: remoteOrchestraTeamBlueprintSchema.optional(),
  })
  .strict();

const orchestraRegisterInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    projectId: z.string().min(1).max(256),
    taskId: z.string().min(1).max(256),
    settings: remoteOrchestraSettingsSchema,
  })
  .strict();

const orchestraPostBoardInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    author: z.string().min(1).max(120).optional(),
    to: z.string().min(1).max(120).optional(),
    kind: z.enum(['brief', 'update', 'question', 'result']).optional(),
    text: z.string().trim().min(1).max(4000),
  })
  .strict();

const orchestraCancelWorkerInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    workerId: z.string().min(1).max(256),
  })
  .strict();

// allowOffLimits bilerek dışarıda bırakılır (.strict()): uzak istemciler koruma duvarını aşamaz.
const orchestraMergeWorkerInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    workerId: z.string().min(1).max(256),
    cleanup: z.boolean().optional(),
  })
  .strict();

// allowOffLimits bilerek dışarıda bırakılır (.strict()): uzak istemciler koruma duvarını aşamaz.
const orchestraMergeAllWorkersInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    cleanup: z.boolean().optional(),
  })
  .strict();

// Kontrol noktaları (geri sarma / rewind)
const checkpointSeqInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    seq: z.number().int().positive(),
  })
  .strict();

// Sohbet döngüleri / zamanlayıcıları
const createLoopRemoteInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    kind: z.enum(['recurring', 'once']),
    intervalMs: z.number().int().min(MIN_LOOP_INTERVAL_MS).max(MAX_LOOP_INTERVAL_MS),
    prompt: z.string().trim().min(1).max(4000),
    maxRuns: z.number().int().min(1).max(MAX_LOOP_MAX_RUNS).optional(),
  })
  .strict();

const loopIdInput = z.object({ id: z.string().min(1).max(256) }).strict();

// İş akışları (yalnızca listeleme, çalıştırma ve iptal; save/delete kapalı)
const workflowListRunsInput = z
  .object({ taskId: z.string().min(1).max(256).optional() })
  .strict()
  .optional();

const startWorkflowRunInput = z
  .object({
    projectId: z.string().min(1).max(256),
    taskId: z.string().min(1).max(256),
    workflowId: z.string().min(1).max(64),
    input: z.string().max(10_000),
    autoApprove: z.boolean(),
    maxConcurrency: z.number().int().min(1).max(4),
    isolateWorktrees: z.boolean().optional(),
  })
  .strict();

const cancelWorkflowRunInput = z.object({ runId: z.string().min(1).max(256) }).strict();

// Genel mesaj araması, proje hafızası (salt okunur) ve akıllı alt ajan yönlendirme önizlemesi
const searchMessagesRemoteInput = z
  .object({
    query: z.string().trim().min(1).max(200),
    projectId: z.string().min(1).max(256).optional(),
    taskId: z.string().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(30).optional(),
  })
  .strict();

const projectMemoryGetStateInput = z.object({ projectId: z.string().min(1).max(256) }).strict();

const projectMemoryCleanNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
  .refine((name) => !name.includes('..'));

const projectMemoryReadInput = z
  .object({
    projectId: z.string().min(1).max(256),
    name: z.string().min(1).max(256),
  })
  .strict();

const projectMemorySetEnabledInput = z
  .object({
    projectId: z.string().min(1).max(256),
    enabled: z.boolean(),
  })
  .strict();

const projectMemoryWriteInput = z
  .object({
    projectId: z.string().min(1).max(256),
    name: projectMemoryCleanNameSchema,
    description: z.string().trim().min(1).max(400),
    content: z.string().max(24_000),
  })
  .strict();

const projectMemoryRemoveInput = z
  .object({
    projectId: z.string().min(1).max(256),
    name: projectMemoryCleanNameSchema,
  })
  .strict();

const subagentRoutingPreviewInput = z
  .object({ refresh: z.boolean().optional() })
  .strict()
  .optional();

// Colab yeni nesil çalışma alanları ve Medya Stüdyosu sıkı uzak erişim şemaları
const colabWorkStartRemoteInput = z
  .object({
    gpu: colabGpuTierSchema,
    account: z.string().min(1).max(32).optional(),
    slotId: z.string().min(1).max(64).optional(),
    add: z.boolean().optional(),
  })
  .strict();

const colabWorkCloseRemoteInput = z
  .object({
    slotId: z.string().min(1).max(64),
    moveJobsTo: z.string().min(1).max(64).nullable().optional(),
  })
  .strict();

const colabWorkSlotIdRemoteInput = z
  .object({
    slotId: z.string().min(1).max(64),
  })
  .strict();

const colabWorkAdoptRemoteInput = z
  .object({ stopAi: z.boolean().optional() })
  .strict()
  .optional();

const colabWorkShareMainRemoteInput = z.object({ shared: z.boolean() }).strict();

const colabAssignMediaRemoteInput = z
  .object({ presetId: z.string().min(1).max(64).optional() })
  .strict()
  .optional();

const mediaStudioMobileImageSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[^/\\\u0000-\u001f]+$/u),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    data: z
      .string()
      .min(4)
      .max(MOBILE_IMAGE_MAX_BASE64_CHARS)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();

const mediaStudioStatusRemoteInput = z
  .object({
    workspace: z.string().min(1).max(64).optional(),
    refresh: z.boolean().optional(),
  })
  .strict()
  .optional();

const mediaStudioBootstrapRemoteInput = z
  .object({
    workspace: z.string().min(1).max(64).optional(),
    spawnDedicatedGpu: colabGpuTierSchema.optional(),
    pauseAiIfNeeded: z.boolean().optional(),
  })
  .strict()
  .optional();

const mediaStudioStopServerRemoteInput = z
  .object({
    workspace: z.string().min(1).max(64).optional(),
  })
  .strict()
  .optional();

const mediaStudioAssignMainRemoteInput = z
  .object({
    presetId: mediaStudioPresetIdSchema.optional(),
  })
  .strict()
  .optional();

const mediaStudioToggleAiRemoteInput = z
  .object({
    action: z.enum(['pause', 'resume']),
  })
  .strict();

const mediaStudioDownloadPresetRemoteInput = z
  .object({
    presetId: mediaStudioPresetIdSchema,
    includeFastLora: z.boolean().optional(),
    workspace: z.string().min(1).max(64).optional(),
  })
  .strict();

const mediaStudioDeletePresetRemoteInput = z
  .object({
    presetId: mediaStudioPresetIdSchema,
    workspace: z.string().min(1).max(64).optional(),
    keepFilesFor: z.array(mediaStudioPresetIdSchema).max(9).optional(),
  })
  .strict();

// Ham disk yolları (referenceImagePaths, startImagePath, endImagePath) uzak yüzeyde kesinlikle kapalıdır.
const mediaStudioGenerateRemoteInput = z
  .object({
    mode: mediaStudioModeSchema,
    presetId: mediaStudioPresetIdSchema,
    prompt: z.string().trim().min(1).max(8_000),
    negativePrompt: z.string().max(4_000).optional(),
    width: z.number().int().min(256).max(2048),
    height: z.number().int().min(256).max(2048),
    steps: z.number().int().min(1).max(100).optional(),
    cfg: z.number().min(0.5).max(20).optional(),
    seed: z.number().int().optional(),
    useFastLora: z.boolean().optional(),
    frames: z.number().int().min(17).max(161).optional(),
    fps: z.number().int().min(8).max(60).optional(),
    shift: z.number().min(1).max(20).optional(),
    loras: z
      .array(
        z
          .object({
            name: z.string().min(1).max(256),
            strength: z.number().min(0).max(2).optional(),
          })
          .strict()
      )
      .max(4)
      .optional(),
    workspace: z.string().min(1).max(64).optional(),
    mobileReferenceImages: z.array(mediaStudioMobileImageSchema).min(1).max(2).optional(),
    mobileStartImage: mediaStudioMobileImageSchema.optional(),
  })
  .strict();

const mediaStudioCancelGenerationRemoteInput = z
  .object({
    jobId: z.string().min(1).max(256).optional(),
  })
  .strict()
  .optional();

const mediaStudioDeleteGalleryItemRemoteInput = z
  .object({
    id: z.string().min(1).max(256),
  })
  .strict();

const mediaStudioReadGalleryMediaRemoteInput = z
  .object({
    id: z.string().min(1).max(256),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(8 * 1024 * 1024)
      .optional(),
  })
  .strict();

// Git yazma ve PR aksiyonları (force push, amend, noVerify ve bypassRequirements kapalı)
const remoteGitFilePath = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\\\u0000-\u001f]+$/u);

const sourceControlStagePathsRemoteInput = z.union([
  z
    .object({
      key: z.object({ workspaceId: z.string().min(1).max(256) }).strict(),
      input: z.object({ paths: z.array(remoteGitFilePath).min(1).max(500) }).strict(),
      mutationId: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      workspaceId: z.string().min(1).max(256),
      paths: z.array(remoteGitFilePath).min(1).max(500),
    })
    .strict(),
]);

const sourceControlStageAllRemoteInput = z.union([
  z
    .object({
      key: z.object({ workspaceId: z.string().min(1).max(256) }).strict(),
      input: z.object({}).strict().optional(),
      mutationId: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z.object({ workspaceId: z.string().min(1).max(256) }).strict(),
]);

// amend, noVerify ve diğer commit seçenekleri uzak oturumda kesinlikle kapalıdır.
const sourceControlCommitRemoteInput = z.union([
  z
    .object({
      key: z.object({ workspaceId: z.string().min(1).max(256) }).strict(),
      input: z.object({ message: z.string().trim().min(1).max(8_000) }).strict(),
      mutationId: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      workspaceId: z.string().min(1).max(256),
      message: z.string().trim().min(1).max(8_000),
    })
    .strict(),
]);

// force, forceWithLease ve credentials uzak oturumda kesinlikle kapalıdır.
const sourceControlPushStartRemoteInput = z
  .object({
    workspaceId: z.string().min(1).max(256),
    options: z
      .object({
        remote: z.string().trim().min(1).max(128).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const sourceControlPushCancelRemoteInput = z
  .object({
    jobId: z.string().min(1).max(256),
  })
  .strict();

const pullRequestRepoUrlSchema = z.string().trim().min(1).max(2048);
const pullRequestMergeStrategyRemoteSchema = z.enum(['merge', 'squash', 'rebase']);

const pullRequestsGetForHeadRemoteInput = z
  .object({
    repositoryUrl: pullRequestRepoUrlSchema,
    headRepositoryUrl: pullRequestRepoUrlSchema,
    headRefName: z.string().trim().min(1).max(256),
  })
  .strict();

const pullRequestsGetByUrlRemoteInput = z
  .object({
    repositoryUrl: pullRequestRepoUrlSchema,
    url: z.string().trim().min(1).max(2048),
  })
  .strict();

const pullRequestsCreateRemoteInput = z
  .object({
    repositoryUrl: pullRequestRepoUrlSchema,
    headRepositoryUrl: pullRequestRepoUrlSchema.optional(),
    head: z.string().trim().min(1).max(256),
    base: z.string().trim().min(1).max(256),
    title: z.string().trim().min(1).max(300),
    body: z.string().max(64_000).optional(),
    draft: z.boolean(),
  })
  .strict();

const pullRequestsMarkReadyRemoteInput = z
  .object({
    repositoryUrl: pullRequestRepoUrlSchema,
    number: z.number().int().positive().max(10_000_000),
  })
  .strict();

// bypassRequirements uzak oturumda bilerek kapalıdır.
const pullRequestsMergeRemoteInput = z
  .object({
    repositoryUrl: pullRequestRepoUrlSchema,
    number: z.number().int().positive().max(10_000_000),
    options: z
      .object({
        strategy: pullRequestMergeStrategyRemoteSchema,
        commitHeadOid: z
          .string()
          .regex(/^[0-9a-f]{40,64}$/i)
          .optional(),
      })
      .strict(),
  })
  .strict();

const pullRequestsSetAutoMergeRemoteInput = z
  .object({
    repositoryUrl: pullRequestRepoUrlSchema,
    number: z.number().int().positive().max(10_000_000),
    enabled: z.boolean(),
    strategy: pullRequestMergeStrategyRemoteSchema,
  })
  .strict();

// Otomasyonlar (yalnızca listeleme, çalıştırma, iptal ve sahiplenme; create/update/delete/webhook kapalı)
const automationsListRemoteInput = z
  .object({ projectId: z.string().min(1).max(256).optional() })
  .strict()
  .optional();

const automationsListRunsRemoteInput = z
  .object({
    projectId: z.string().min(1).max(256),
    automationId: z.string().min(1).max(256),
    status: z
      .enum([
        'scheduled',
        'queued',
        'provisioning_workspace',
        'starting_session',
        'done',
        'failed',
        'skipped',
        'cancelled',
      ])
      .optional(),
    before: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

const automationsStartRunRemoteInput = z
  .object({
    projectId: z.string().min(1).max(256),
    automationId: z.string().min(1).max(256),
  })
  .strict();

const automationsCancelRunRemoteInput = z
  .object({
    projectId: z.string().min(1).max(256),
    automationId: z.string().min(1).max(256),
    runId: z.string().min(1).max(256),
  })
  .strict();

const automationsAdoptRunRemoteInput = z
  .object({
    automationId: z.string().min(1).max(256),
    runId: z.string().min(1).max(256),
  })
  .strict();

// Kod iş akışları (hooks ve openFolder kapalı; status.folder temizlenir)
const codeWorkflowsListRunsRemoteInput = z
  .object({ limit: z.number().int().min(1).max(200).optional() })
  .strict()
  .optional();

const codeWorkflowsStartRemoteInput = z
  .object({
    workflow: z.string().min(1).max(256),
    input: z.string().max(100_000),
    key: z.string().max(500).optional(),
  })
  .strict();

const codeWorkflowsAnswerRemoteInput = z
  .object({
    runId: z.string().min(1).max(256),
    name: z.string().min(1).max(256),
    choice: z.string().min(1).max(500),
    reason: z.string().max(4000).optional(),
  })
  .strict();

const codeWorkflowsRunIdRemoteInput = z
  .object({
    runId: z.string().min(1).max(256),
  })
  .strict();

const codeWorkflowsCancelRemoteInput = z
  .object({
    runId: z.string().min(1).max(256),
    reason: z.string().max(1000).optional(),
  })
  .strict();

// İstem kütüphanesi (en çok 100 istem)
const promptLibraryUpdateRemoteInput = z
  .object({
    prompts: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(128),
            title: z.string().trim().min(1).max(200),
            prompt: z.string().trim().min(1).max(16_000),
          })
          .strict()
      )
      .max(100),
  })
  .strict();

// Atlas, maliyet/kredi, önizleme sunucuları, ağ paylaşımları, issue'lar ve uzak makine sağlığı
const atlasGetStatusRemoteInput = z
  .object({ refresh: z.boolean().optional() })
  .strict()
  .optional();

const atlasSearchRemoteInput = z
  .object({
    query: z.string().trim().min(1).max(400),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

const atlasProjectHistoryRemoteInput = z
  .object({ projectId: z.string().min(1).max(256) })
  .strict();

const atlasSetSkippedRemoteInput = z
  .object({
    conversationId: z.string().min(1).max(256),
    skipped: z.boolean(),
  })
  .strict();

const remoteHostRefSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('local'), id: z.literal('local') }).strict(),
  z
    .object({
      type: z.literal('remote'),
      id: z
        .string()
        .min(1)
        .max(128)
        .refine((id) => !id.includes('\0')),
    })
    .strict(),
]);

const usageLimitsConsumeResetCreditRemoteInput = z
  .object({
    host: remoteHostRefSchema,
    providerId: z.string().min(1).max(64),
    creditId: z.string().min(1).max(256).optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
  })
  .strict();

const usageLimitsGetLedgerSummaryRemoteInput = z
  .object({ rangeDays: z.number().int().min(1).max(90).optional() })
  .strict()
  .optional();

const previewServersListRemoteInput = z
  .object({
    projectId: z.string().min(1).max(256),
    workspaceId: z.string().min(1).max(256),
  })
  .strict();

const previewServerIdRemoteInput = z.object({ id: z.string().min(1).max(256) }).strict();

const ARTIFACT_SHARE_REMOTE_MAX_TOTAL_BYTES = 5 * 1024 * 1024;
const artifactShareRelPathSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\\\u0000-\u001f]+$/u);

const artifactSharesCreateRemoteInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    entry: artifactShareRelPathSchema,
    files: z
      .array(
        z
          .object({
            path: artifactShareRelPathSchema,
            base64: z
              .string()
              .max(Math.ceil((ARTIFACT_SHARE_REMOTE_MAX_TOTAL_BYTES * 4) / 3) + 4)
              .regex(/^[A-Za-z0-9+/]*={0,2}$/),
          })
          .strict()
      )
      .min(1)
      .max(20),
  })
  .strict()
  .refine((payload) => {
    let totalBytes = 0;
    for (const file of payload.files) {
      totalBytes += Buffer.from(file.base64, 'base64').length;
      if (totalBytes > ARTIFACT_SHARE_REMOTE_MAX_TOTAL_BYTES) return false;
    }
    return true;
  });

const artifactSharesRevokeRemoteInput = z.object({ id: z.string().min(1).max(256) }).strict();

// projectPath bilerek dışarıda bırakılır: uzak istemci ham disk yolu geçiremez.
const issueQueryOptsRemoteSchema = z
  .object({
    accountContext: z.string().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    projectId: z.string().min(1).max(256).optional(),
    remote: z.string().min(1).max(256).optional(),
    repositoryUrl: z.string().min(1).max(2048).optional(),
  })
  .strict();

const issuesListRemoteInput = z
  .object({
    provider: issueProviderIdSchema,
    options: issueQueryOptsRemoteSchema,
  })
  .strict();

const issuesSearchRemoteInput = z
  .object({
    provider: issueProviderIdSchema,
    options: issueQueryOptsRemoteSchema
      .extend({ searchTerm: z.string().trim().min(1).max(400) })
      .strict(),
  })
  .strict();

const issuesGetContextRemoteInput = z
  .object({
    provider: issueProviderIdSchema,
    options: issueQueryOptsRemoteSchema
      .extend({
        identifier: z.string().trim().min(1).max(256),
        accountId: z.string().min(1).max(256).optional(),
        issueUrl: z.string().min(1).max(2048).optional(),
      })
      .strict(),
  })
  .strict();

const machinesGetMetricsRemoteInput = z
  .object({ machineId: z.string().min(1).max(256).optional() })
  .strict()
  .optional();

const heySovraVerifySpeakerRemoteInput = z
  .object({
    pcm16Base64: z.string().min(16).max(2_400_000),
    sampleRate: z.number().int().min(8000).max(48000).optional(),
  })
  .strict();

function sanitizeRemoteOrchestraSession(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  const workers = record['workers'];
  if (!Array.isArray(workers)) return result;
  return {
    ...record,
    workers: workers.map((worker) => {
      if (typeof worker !== 'object' || worker === null || Array.isArray(worker)) return worker;
      const { worktreePath: _omitted, ...safeWorker } = worker as Record<string, unknown>;
      return safeWorker;
    }),
  };
}

function sanitizeRemoteSubagentRoutingPreview(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  return {
    ...record,
    snapshotFile: '',
  };
}

function sanitizeRemoteMediaStudioGalleryItem(item: unknown): unknown {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return item;
  const record = item as Record<string, unknown>;
  if (!Object.hasOwn(record, 'filePath')) return item;
  return { ...record, filePath: '' };
}

function sanitizeRemoteMediaStudioGallery(result: unknown): unknown {
  if (!Array.isArray(result)) return result;
  return result.map(sanitizeRemoteMediaStudioGalleryItem);
}

function sanitizeRemoteMediaStudioGenerationJob(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  if (!record['output']) return result;
  return {
    ...record,
    output: sanitizeRemoteMediaStudioGalleryItem(record['output']),
  };
}

function sanitizeRemoteMediaStudioStatus(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  if (!record['activeGeneration']) return result;
  return {
    ...record,
    activeGeneration: sanitizeRemoteMediaStudioGenerationJob(record['activeGeneration']),
  };
}

function sanitizeRemoteCodeWorkflowStatus(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  return {
    ...record,
    folder: '',
  };
}

function sanitizeRemoteAtlasStatus(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  const settings = record['settings'];
  const cli = record['cli'];
  return {
    ...record,
    ...(typeof settings === 'object' && settings !== null && !Array.isArray(settings)
      ? { settings: { ...(settings as Record<string, unknown>), executable: '' } }
      : {}),
    ...(typeof cli === 'object' && cli !== null && !Array.isArray(cli)
      ? { cli: { ...(cli as Record<string, unknown>), executable: null } }
      : {}),
  };
}

/** Uzak istemciye yalnızca makine kimliği, görünen ad ve host adı verilir; tüm SSH sırları soyulur. */
function sanitizeRemoteMachinesResult(result: unknown): unknown {
  if (!Array.isArray(result)) return result;
  return result
    .filter(
      (item): item is Record<string, unknown> =>
        typeof item === 'object' && item !== null && !Array.isArray(item)
    )
    .map((item) => ({
      id: typeof item['id'] === 'string' ? item['id'] : '',
      name: typeof item['name'] === 'string' ? item['name'] : '',
      host: typeof item['host'] === 'string' ? item['host'] : '',
    }));
}

function sanitizeRemoteStorageUsage(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  const categories = record['categories'];
  if (!Array.isArray(categories)) return result;
  return {
    ...record,
    categories: categories.map((category) => {
      if (typeof category !== 'object' || category === null || Array.isArray(category)) {
        return category;
      }
      return { ...(category as Record<string, unknown>), paths: [] };
    }),
  };
}

function sanitizeRemoteStorageCleanupReport(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  const entries = record['entries'];
  if (!Array.isArray(entries)) return result;
  return {
    ...record,
    entries: entries.map((entry) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry;
      const entryRecord = entry as Record<string, unknown>;
      if (!Object.hasOwn(entryRecord, 'path')) return entry;
      return { ...entryRecord, path: '' };
    }),
  };
}

function sanitizeLogHealthPayload(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = sanitizeLogHealthPayload(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  const record = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (key === 'logFilePath') {
      out[key] = null;
      if (entry !== null) changed = true;
      continue;
    }
    const next = sanitizeLogHealthPayload(entry, depth + 1);
    out[key] = next;
    if (next !== entry) changed = true;
  }
  return changed ? out : value;
}

function wrapLogHealthLiveSource(source: LiveSource): LiveSource {
  return {
    async snapshot(): Promise<LiveSnapshot<unknown>> {
      const snap = await source.snapshot();
      const nextData = sanitizeLogHealthPayload(snap.data);
      return nextData === snap.data ? snap : { ...snap, data: nextData };
    },
    subscribe(cb, subscribeOptions) {
      return source.subscribe((update: LiveUpdate) => {
        const nextDelta = sanitizeLogHealthPayload(update.delta);
        cb(nextDelta === update.delta ? update : { ...update, delta: nextDelta });
      }, subscribeOptions);
    },
  };
}

/** Git uzak depo URL'lerindeki gömülü kimlik bilgisi / token'ı (user:pass@ veya token@) soyar. */
function stripUrlCredentials(raw: string): string {
  if (!raw.includes('@')) return raw;
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol === 'http:' ||
        parsed.protocol === 'https:' ||
        parsed.protocol === 'ssh:' ||
        parsed.protocol === 'git:') &&
      (parsed.username || parsed.password)
    ) {
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    }
  } catch {
    // Standart olmayan URL biçimleri için güvenli regex yedeği
  }
  return raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@\s]+@/i, '$1');
}

function sanitizeRemotesPayload(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = sanitizeRemotesPayload(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  const record = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (
      (key === 'url' || key === 'fetchUrl' || key === 'pushUrl') &&
      typeof entry === 'string'
    ) {
      const sanitized = stripUrlCredentials(entry);
      out[key] = sanitized;
      if (sanitized !== entry) changed = true;
      continue;
    }
    const next = sanitizeRemotesPayload(entry, depth + 1);
    out[key] = next;
    if (next !== entry) changed = true;
  }
  return changed ? out : value;
}

function wrapRemotesLiveSource(source: LiveSource): LiveSource {
  return {
    async snapshot(): Promise<LiveSnapshot<unknown>> {
      const snap = await source.snapshot();
      const nextData = sanitizeRemotesPayload(snap.data);
      return nextData === snap.data ? snap : { ...snap, data: nextData };
    },
    subscribe(cb, subscribeOptions) {
      return source.subscribe((update: LiveUpdate) => {
        const nextDelta = sanitizeRemotesPayload(update.delta);
        cb(nextDelta === update.delta ? update : { ...update, delta: nextDelta });
      }, subscribeOptions);
    },
  };
}

function sanitizeRemoteVoicePreferencesResult(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  if (record['success'] !== true) return result;
  const data = record['data'];
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return result;
  const prefs = data as Record<string, unknown>;
  return {
    ...record,
    data: {
      localTtsVoice: prefs['localTtsVoice'],
      localTtsEmotion: prefs['localTtsEmotion'],
      ttsPlaybackRate: prefs['ttsPlaybackRate'],
      autoSpeakReplies: prefs['autoSpeakReplies'],
      ttsVoiceId: prefs['ttsVoiceId'],
      ...(prefs['ttsVoiceName'] !== undefined ? { ttsVoiceName: prefs['ttsVoiceName'] } : {}),
    },
  };
}

const heySovraRemoteSourceSchema = z.enum(['mobile', 'wake-mobile']);

const heySovraMobileChannelInput = z
  .object({
    channel: z.literal('mobile').optional(),
  })
  .strict()
  .optional();

const heySovraSelectConversationRemoteInput = z
  .object({
    conversationId: z.string().min(1).max(128),
    channel: z.literal('mobile').optional(),
  })
  .strict();

const heySovraRemoteAttachmentSchema = z
  .object({
    kind: z.enum(['screenshot', 'image', 'clipboard']),
    mimeType: z.string().min(1).max(128),
    dataBase64: z.string().max(HEY_SOVRA_MAX_ATTACHMENT_BASE64_CHARS).optional(),
    text: z.string().max(HEY_SOVRA_MAX_ATTACHMENT_TEXT_CHARS).optional(),
    label: z.string().max(200).optional(),
  })
  .strict();

const heySovraSendMessageRemoteInput = z
  .object({
    text: z.string().min(1).max(4000),
    source: heySovraRemoteSourceSchema.optional(),
    includeAudio: z.boolean().optional(),
    includeInlineAudio: z.boolean().optional(),
    preferredProvider: z.string().min(1).max(64).optional(),
    targetConversationId: z.string().min(1).max(256).optional(),
    attachments: z.array(heySovraRemoteAttachmentSchema).max(HEY_SOVRA_MAX_ATTACHMENTS).optional(),
    voicePcm16Base64: z.string().min(16).max(2_400_000).optional(),
  })
  .strict();

const heySovraResolveConfirmationRemoteInput = z
  .object({
    id: z.string().min(1).max(128),
    approved: z.boolean(),
    channel: z.literal('mobile').optional(),
  })
  .strict();

const heySovraResolveAgentPermissionRemoteInput = z
  .object({
    requestId: z.string().min(1).max(256),
    conversationId: z.string().min(1).max(256),
    approved: z.boolean(),
    channel: z.literal('mobile').optional(),
  })
  .strict();

const heySovraCaptureContextRemoteInput = z.undefined().optional();
const heySovraVacuumGetConfigRemoteInput = z
  .object({ scanLan: z.boolean().optional() })
  .strict()
  .optional();
const heySovraVacuumSelectDeviceRemoteInput = z
  .object({ did: z.string().min(1).max(64) })
  .strict();

const heySovraClaimWakeRemoteInput = z
  .object({
    channel: z.literal('mobile').optional(),
    source: heySovraRemoteSourceSchema.optional(),
    leaseMs: z.number().int().min(1_000).max(60_000).optional(),
    device: z.enum(['phone', 'watch']).optional(),
    score: z.number().min(-60).max(120).optional(),
    pcm16Base64: z.string().min(16).max(400_000).optional(),
    sampleRate: z.number().int().min(8000).max(48000).optional(),
  })
  .strict();

const heySovraSuppressDaemonRemoteInput = heySovraSuppressDaemonInputSchema.strict();

const heySovraGetSyncSnapshotRemoteInput = z.undefined().optional();

const heySovraMergeSyncSnapshotRemoteInput = heySovraSyncSnapshotSchema.strict();

const heySovraProcessVoiceClipRemoteInput = z
  .object({
    pcm16Base64: z.string().min(16).max(2_400_000),
    sampleRate: z.number().int().min(8000).max(48000).optional(),
    mode: z.enum(['wake-check', 'command']),
    source: heySovraRemoteSourceSchema,
    includeAudio: z.boolean().optional(),
    targetConversationId: z.string().min(1).max(256).optional(),
    attachments: z.array(heySovraRemoteAttachmentSchema).max(HEY_SOVRA_MAX_ATTACHMENTS).optional(),
  })
  .strict();

const heySovraTranscribePartialRemoteInput = z
  .object({
    pcmBase64: z.string().min(16).max(2_400_000),
    sampleRate: z.number().int().min(8000).max(48000).optional(),
    channel: z.literal('mobile').optional(),
  })
  .strict();

/** Uzak (mobil) oturum Hey Sovra ayarlarında mobil sesli okuma, biten görev anonsu, Atlas, akıcı ses, ses kilidi ve görev ajan ayarlarını değiştirebilir. */
const heySovraSetSettingsRemoteInput = z
  .object({
    autoSpeakReplies: z.boolean().optional(),
    announceTaskCompletions: z.boolean().optional(),
    taskAnnouncementMode: z.enum(['voice-and-notification', 'voice', 'notification']).optional(),
    atlasAccessEnabled: z.boolean().optional(),
    autoRelistenOnClarify: z.boolean().optional(),
    streamingTtsEnabled: z.boolean().optional(),
    speakerLockEnabled: z.boolean().optional(),
    speakerLockStrictness: heySovraSpeakerLockStrictnessSchema.optional(),
    dispatchProvider: z.string().min(1).max(64).nullable().optional(),
    dispatchModel: z.string().min(1).max(128).nullable().optional(),
    dispatchEffort: z.string().min(1).max(32).nullable().optional(),
    dispatchPermissionMode: z.enum(['default', 'acceptEdits', 'plan', 'auto', 'bypass']).nullable().optional(),
    channel: z.literal('mobile').optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.autoSpeakReplies !== undefined ||
      input.announceTaskCompletions !== undefined ||
      input.taskAnnouncementMode !== undefined ||
      input.atlasAccessEnabled !== undefined ||
      input.autoRelistenOnClarify !== undefined ||
      input.streamingTtsEnabled !== undefined ||
      input.speakerLockEnabled !== undefined ||
      input.speakerLockStrictness !== undefined ||
      input.dispatchProvider !== undefined ||
      input.dispatchModel !== undefined ||
      input.dispatchEffort !== undefined ||
      input.dispatchPermissionMode !== undefined
  );
function guardWith(schema: z.ZodType): Guard {
  return (input) => {
    const parsed = schema.safeParse(input);
    return parsed.success ? null : 'invalid input for remote access';
  };
}

/**
 * İzinli yordamlar: tam yol → isteğe bağlı girdi koruması. Koruma, aşağıdaki denetleyicinin kendi
 * şema doğrulamasının ÜSTÜNE ek kısıtlar koyar (ör. prompt'ta ek dosya yok).
 */
export const REMOTE_ALLOWED_PROCEDURES: Readonly<Record<string, Guard | null>> = {
  // Proje ve görev başlatma (sıkı şema korumalı, yalnızca yerel + ACP)
  'projects.resolveRepositoryDestination': guardWith(resolveRepositoryDestinationInput),
  'projects.createProject': guardWith(createProjectInput),
  'projects.ensureFreeChatProject': null,
  'tasks.createTask': guardWith(createTaskInput),
  'tasks.deleteTask': guardWith(deleteTaskRemoteInput),
  'tasks.moveTaskToProject': guardWith(moveTaskToProjectInput),
  'tasks.taskList.rename': guardWith(renameTaskRemoteInput),
  'mementos.getSidebarSnoozes': guardWith(z.undefined()),
  'mementos.patchSidebarSnooze': guardWith(sidebarSnoozeInput),
  // Sohbet listeleri ve yeni ACP sohbeti başlatma
  'conversations.getConversations': null,
  'conversations.getConversationsForTask': null,
  'conversations.getConversationsForProject': null,
  'conversations.createConversation': guardWith(createConversationInput),
  'conversations.renameConversation': guardWith(renameConversationInput),
  'conversations.markConversationSeen': guardWith(conversationIdInput),
  'conversations.readMediaPreview': guardWith(readMediaPreviewInput),
  // Sohbeti sürdürme: oturumu bağla, geçmiş, prompt, iptal, yapılandırma, alt ajan ve devir
  'conversations.sideChat.get': guardWith(
    conversationIdInput.extend({ before: z.string().max(256).optional() }).strict()
  ),
  'conversations.sideChat.clear': guardWith(conversationIdInput.strict()),
  'conversations.sideChat.send': guardWith(
    conversationIdInput.extend({ text: z.string().trim().min(1).max(12_000) }).strict()
  ),

  'conversations.acp.attach': guardWith(conversationIdInput),
  'conversations.acp.loadHistory': guardWith(loadHistoryInput),
  'conversations.acp.sendPrompt': guardWith(sendPromptInput),
  'conversations.acp.editQueuedPrompt': guardWith(editQueuedPromptInput),
  'conversations.acp.cancelTurn': guardWith(conversationIdInput),
  'conversations.acp.deleteQueuedPrompt': guardWith(deleteQueuedPromptInput),
  'conversations.acp.changeQueuePromptOrder': guardWith(changeQueuePromptOrderInput),
  'conversations.acp.setOption': guardWith(setOptionInput),
  'conversations.acp.cancelSubagent': guardWith(cancelSubagentInput),
  'conversations.acp.resolvePermission': guardWith(resolvePermissionInput),
  'conversations.acp.resolveElicitation': guardWith(resolveElicitationInput),
  'conversations.handoff.listAll': null,
  'conversations.handoff.put': guardWith(handoffPutInput),
  'conversations.handoff.markSuperseded': guardWith(handoffMarkSupersededInput),
  // Ajan Takımı (Orkestra)
  'conversations.orchestra.register': guardWith(orchestraRegisterInput),
  'conversations.orchestra.get': guardWith(conversationIdInput),
  'conversations.orchestra.board': guardWith(conversationIdInput),
  'conversations.orchestra.postBoard': guardWith(orchestraPostBoardInput),
  'conversations.orchestra.cancelWorker': guardWith(orchestraCancelWorkerInput),
  'conversations.orchestra.mergeWorker': guardWith(orchestraMergeWorkerInput),
  'conversations.orchestra.mergeAllWorkers': guardWith(orchestraMergeAllWorkersInput),
  // Kontrol noktaları (geri sarma)
  'conversations.checkpoints.list': guardWith(conversationIdInput),
  'conversations.checkpoints.preview': guardWith(checkpointSeqInput),
  'conversations.checkpoints.restore': guardWith(checkpointSeqInput),
  // Sohbet döngüleri / zamanlayıcıları
  'conversations.loops.list': guardWith(conversationIdInput),
  'conversations.loops.create': guardWith(createLoopRemoteInput),
  'conversations.loops.pause': guardWith(loopIdInput),
  'conversations.loops.resume': guardWith(loopIdInput),
  'conversations.loops.cancel': guardWith(loopIdInput),
  'conversations.loops.triggerNow': guardWith(loopIdInput),
  // İş akışları (okuma, çalıştırma ve iptal; save/delete kapalı)
  'conversations.workflows.list': guardWith(z.undefined()),
  'conversations.workflows.listRuns': guardWith(workflowListRunsInput),
  'conversations.workflows.startRun': guardWith(startWorkflowRunInput),
  'conversations.workflows.cancelRun': guardWith(cancelWorkflowRunInput),
  // Kod iş akışları (hooks ve openFolder kapalı; status.folder temizlenir)
  'conversations.codeWorkflows.status': guardWith(z.undefined()),
  'conversations.codeWorkflows.listRuns': guardWith(codeWorkflowsListRunsRemoteInput),
  'conversations.codeWorkflows.start': guardWith(codeWorkflowsStartRemoteInput),
  'conversations.codeWorkflows.answer': guardWith(codeWorkflowsAnswerRemoteInput),
  'conversations.codeWorkflows.pause': guardWith(codeWorkflowsRunIdRemoteInput),
  'conversations.codeWorkflows.resume': guardWith(codeWorkflowsRunIdRemoteInput),
  'conversations.codeWorkflows.cancel': guardWith(codeWorkflowsCancelRemoteInput),
  // Otomasyonlar (yalnızca listeleme, çalıştırma, iptal ve sahiplenme; webhook ve yazma kapalı)
  'automations.list': guardWith(automationsListRemoteInput),
  'automations.listRuns': guardWith(automationsListRunsRemoteInput),
  'automations.startRun': guardWith(automationsStartRunRemoteInput),
  'automations.cancelRun': guardWith(automationsCancelRunRemoteInput),
  'automations.adoptRun': guardWith(automationsAdoptRunRemoteInput),
  // Ajan listesi, temizlenmiş model kataloğu, bağlı hesaplar, Colab çalışma alanları ve kullanım limitleri
  'agents.listMetadata': null,
  'agents.listRemoteCatalog': guardWith(z.undefined()),
  'agents.accountUsage': null,
  'agents.colabQwenStatus': guardWith(
    z
      .object({
        refresh: z.boolean().optional(),
        refreshHardware: z.boolean().optional(),
      })
      .strict()
      .optional()
  ),
  'agents.colabQwenStart': guardWith(
    z
      .object({
        variant: colabQwenVariantSchema.optional(),
        family: colabAiFamilySchema.optional(),
        gpu: colabGpuTierSchema.optional(),
        account: z.string().min(1).max(32).optional(),
      })
      .strict()
      .optional()
  ),
  'agents.colabQwenStop': guardWith(z.undefined()),
  'agents.colabAiStop': guardWith(z.undefined()),
  'agents.colabAiStart': guardWith(
    z
      .object({
        variant: colabQwenVariantSchema.optional(),
        family: colabAiFamilySchema.optional(),
      })
      .strict()
      .optional()
  ),
  'agents.colabComputeStart': guardWith(
    z
      .object({
        gpu: colabGpuTierSchema.optional(),
        account: z.string().min(1).max(32).optional(),
      })
      .strict()
      .optional()
  ),
  'agents.colabComputeConfig': guardWith(
    z
      .object({
        autoOffloadEnabled: z.boolean().optional(),
        offloadMode: z.enum(['hybrid', 'colab_all', 'off']).optional(),
        autoScaleEnabled: z.boolean().optional(),
        computeIdleTimeoutMinutes: z.number().int().min(5).max(720).optional(),
        aiIdleTimeoutMinutes: z.number().int().min(5).max(720).optional(),
      })
      .strict()
  ),
  'agents.colabWorkStart': guardWith(colabWorkStartRemoteInput),
  'agents.colabWorkClose': guardWith(colabWorkCloseRemoteInput),
  'agents.colabWorkSetDefault': guardWith(colabWorkSlotIdRemoteInput),
  'agents.colabWorkDismiss': guardWith(colabWorkSlotIdRemoteInput),
  'agents.colabWorkspaceJobs': guardWith(z.undefined()),
  'agents.colabWorkStop': guardWith(z.undefined()),
  'agents.colabWorkAdopt': guardWith(colabWorkAdoptRemoteInput),
  'agents.colabWorkShareMain': guardWith(colabWorkShareMainRemoteInput),
  'agents.colabWorkToMain': guardWith(z.undefined()),
  'agents.colabAssignMedia': guardWith(colabAssignMediaRemoteInput),
  // Medya Stüdyosu (pickImage, revealOutput, openComfyUi, downloadCustomLora kapalı)
  'mediaStudio.catalog': guardWith(z.undefined()),
  'mediaStudio.status': guardWith(mediaStudioStatusRemoteInput),
  'mediaStudio.bootstrap': guardWith(mediaStudioBootstrapRemoteInput),
  'mediaStudio.stopServer': guardWith(mediaStudioStopServerRemoteInput),
  'mediaStudio.assignMainMachine': guardWith(mediaStudioAssignMainRemoteInput),
  'mediaStudio.toggleAiOnMain': guardWith(mediaStudioToggleAiRemoteInput),
  'mediaStudio.downloadPreset': guardWith(mediaStudioDownloadPresetRemoteInput),
  'mediaStudio.deletePreset': guardWith(mediaStudioDeletePresetRemoteInput),
  'mediaStudio.generate': guardWith(mediaStudioGenerateRemoteInput),
  'mediaStudio.cancelGeneration': guardWith(mediaStudioCancelGenerationRemoteInput),
  'mediaStudio.listGallery': guardWith(z.undefined()),
  'mediaStudio.deleteGalleryItem': guardWith(mediaStudioDeleteGalleryItemRemoteInput),
  'mediaStudio.readGalleryMedia': guardWith(mediaStudioReadGalleryMediaRemoteInput),
  // Kullanım limitleri, sıfırlama kredisi ve maliyet defteri (clearLedger/recordUsage kapalı)
  'usageLimits.get': null,
  'usageLimits.consumeResetCredit': guardWith(usageLimitsConsumeResetCreditRemoteInput),
  'usageLimits.getLedgerSummary': guardWith(usageLimitsGetLedgerSummaryRemoteInput),
  'usageLimits.getConversationStats': guardWith(conversationIdInput.strict()),
  // Kurulu yetenekler, arama, istem kütüphanesi, proje hafızası, Atlas ve alt ajan yönlendirme
  'skills.listRemoteInstalled': guardWith(z.undefined()),
  'search.searchMessages': guardWith(searchMessagesRemoteInput),
  'promptLibrary.get': guardWith(z.undefined()),
  'promptLibrary.update': guardWith(promptLibraryUpdateRemoteInput),
  'projectMemory.getState': guardWith(projectMemoryGetStateInput),
  'projectMemory.read': guardWith(projectMemoryReadInput),
  'projectMemory.setEnabled': guardWith(projectMemorySetEnabledInput),
  'projectMemory.write': guardWith(projectMemoryWriteInput),
  'projectMemory.remove': guardWith(projectMemoryRemoveInput),
  'atlas.getStatus': guardWith(atlasGetStatusRemoteInput),
  'atlas.search': guardWith(atlasSearchRemoteInput),
  'atlas.projectHistory': guardWith(atlasProjectHistoryRemoteInput),
  'atlas.writeCard': guardWith(conversationIdInput.strict()),
  'atlas.conversationState': guardWith(conversationIdInput.strict()),
  'atlas.setSkipped': guardWith(atlasSetSkippedRemoteInput),
  'subagentRouting.preview': guardWith(subagentRoutingPreviewInput),
  // Git değişen dosyalar, hunk, güvenli stage/commit/push (force/amend/noVerify kapalı) ve PR aksiyonları
  'sourceControl.checkout.getChangedFiles': guardWith(changedFilesInput),
  'sourceControl.checkout.getFileHunks': guardWith(fileHunksInput),
  'sourceControl.checkout.model.stage': guardWith(sourceControlStagePathsRemoteInput),
  'sourceControl.checkout.model.unstage': guardWith(sourceControlStagePathsRemoteInput),
  'sourceControl.checkout.model.stageAll': guardWith(sourceControlStageAllRemoteInput),
  'sourceControl.checkout.model.unstageAll': guardWith(sourceControlStageAllRemoteInput),
  'sourceControl.checkout.model.commit': guardWith(sourceControlCommitRemoteInput),
  'sourceControl.checkout.push.start': guardWith(sourceControlPushStartRemoteInput),
  'sourceControl.checkout.push.cancel': guardWith(sourceControlPushCancelRemoteInput),
  'sourceControl.review.list': guardWith(reviewWorkspaceInput),
  'sourceControl.review.files': guardWith(reviewPullRequestInput),
  'sourceControl.review.hunks': guardWith(reviewFileInput),
  'sourceControl.review.setViewed': guardWith(
    reviewFileInput
      .extend({ viewed: z.boolean(), account: z.string().regex(/^[0-9a-f]{64}$/) })
      .strict()
  ),
  'pullRequests.getPullRequestsForHead': guardWith(pullRequestsGetForHeadRemoteInput),
  'pullRequests.getPullRequestByUrl': guardWith(pullRequestsGetByUrlRemoteInput),
  'pullRequests.createPullRequest': guardWith(pullRequestsCreateRemoteInput),
  'pullRequests.markReadyForReview': guardWith(pullRequestsMarkReadyRemoteInput),
  'pullRequests.mergePullRequest': guardWith(pullRequestsMergeRemoteInput),
  'pullRequests.setPullRequestAutoMerge': guardWith(pullRequestsSetAutoMergeRemoteInput),
  // Önizleme sunucuları, ağ paylaşımları, issue'lar, uzak makine sağlığı, depolama ve günlük doktoru
  'previewServers.listForWorkspace': guardWith(previewServersListRemoteInput),
  'previewServers.restart': guardWith(previewServerIdRemoteInput),
  'previewServers.stop': guardWith(previewServerIdRemoteInput),
  'artifactShares.list': guardWith(z.undefined()),
  'artifactShares.create': guardWith(artifactSharesCreateRemoteInput),
  'artifactShares.revoke': guardWith(artifactSharesRevokeRemoteInput),
  'issues.checkAllConnections': guardWith(z.undefined()),
  'issues.listIssues': guardWith(issuesListRemoteInput),
  'issues.searchIssues': guardWith(issuesSearchRemoteInput),
  'issues.getIssueContext': guardWith(issuesGetContextRemoteInput),
  'machines.getMachines': guardWith(z.undefined()),
  'machines.getMachineMetrics': guardWith(machinesGetMetricsRemoteInput),
  'storageCleanup.getUsage': guardWith(z.undefined()),
  'storageCleanup.preview': guardWith(z.undefined()),
  'storageCleanup.runNow': guardWith(z.undefined()),
  'storageCleanup.getLastReport': guardWith(z.undefined()),
  'logHealth.runDoctor': guardWith(z.undefined()),
  // Bildirimler (yalnızca okundu/yok sayma durumu)
  'notifications.feed.markRead': null,
  'notifications.feed.markAllRead': null,
  'notifications.feed.dismiss': null,
  // Bağlam tabanlı takip önerileri (salt okunur)
  'textGeneration.generatePromptSuggestions': guardWith(generatePromptSuggestionsInput),
  // Sesli okuma (yalnızca güvenli TTS sentezi ve temizlenmiş sesli okuma tercihleri)
  'voice.getRemoteStatus': guardWith(z.undefined()),
  'voice.synthesizeRemote': guardWith(voiceSynthesizeRemoteInput),
  'voice.setPreferences': guardWith(voiceRemotePreferencesInput),
  // Hey Sovra sesli ve yazılı mini asistan (sıkı şema + mobil kanal izolasyonu; uzak tarafta daemon/model ayarı yok)
  'heySovra.getState': guardWith(heySovraMobileChannelInput),
  'heySovra.sendMessage': guardWith(heySovraSendMessageRemoteInput),
  'heySovra.processVoiceClip': guardWith(heySovraProcessVoiceClipRemoteInput),
  'heySovra.transcribePartial': guardWith(heySovraTranscribePartialRemoteInput),
  'heySovra.clearHistory': guardWith(heySovraMobileChannelInput),
  'heySovra.newConversation': guardWith(heySovraMobileChannelInput),
  'heySovra.selectConversation': guardWith(heySovraSelectConversationRemoteInput),
  'heySovra.cancelListen': guardWith(heySovraMobileChannelInput),
  'heySovra.clearError': guardWith(heySovraMobileChannelInput),
  'heySovra.setSettings': guardWith(heySovraSetSettingsRemoteInput),
  'heySovra.verifySpeaker': guardWith(heySovraVerifySpeakerRemoteInput),
  'heySovra.claimWake': guardWith(heySovraClaimWakeRemoteInput),
  'heySovra.suppressDaemon': guardWith(heySovraSuppressDaemonRemoteInput),
  'heySovra.getSyncSnapshot': guardWith(heySovraGetSyncSnapshotRemoteInput),
  'heySovra.mergeSyncSnapshot': guardWith(heySovraMergeSyncSnapshotRemoteInput),
  'heySovra.resolveConfirmation': guardWith(heySovraResolveConfirmationRemoteInput),
  'heySovra.resolveAgentPermission': guardWith(heySovraResolveAgentPermissionRemoteInput),
  'heySovra.captureScreenContext': guardWith(heySovraCaptureContextRemoteInput),
  'heySovra.readClipboardContext': guardWith(heySovraCaptureContextRemoteInput),
  'heySovra.vacuumGetConfig': guardWith(heySovraVacuumGetConfigRemoteInput),
  'heySovra.vacuumStartQrPairing': guardWith(heySovraCaptureContextRemoteInput),
  'heySovra.vacuumPollQrPairing': guardWith(heySovraVacuumQrPollInputSchema.strict()),
  'heySovra.vacuumSelectDevice': guardWith(heySovraVacuumSelectDeviceRemoteInput),
  'heySovra.vacuumSaveManualConfig': guardWith(heySovraVacuumSaveManualInputSchema.strict()),
  'heySovra.vacuumClearConfig': guardWith(heySovraCaptureContextRemoteInput),
  'heySovra.vacuumAction': guardWith(heySovraVacuumActionInputSchema.strict()),
  'heySovra.smartHomeGetState': guardWith(heySovraCaptureContextRemoteInput),
  'heySovra.smartHomeStartXiaomiQr': guardWith(heySovraCaptureContextRemoteInput),
  'heySovra.smartHomeStartSmartLifeQr': guardWith(heySovraSmartHomeStartSmartLifeQrInputSchema.strict()),
  'heySovra.smartHomePollQr': guardWith(heySovraSmartHomeQrPollInputSchema.strict()),
  'heySovra.smartHomeStartGoogleHomeOAuth': guardWith(
    heySovraSmartHomeStartGoogleOAuthInputSchema.strict()
  ),
  'heySovra.smartHomePollGoogleHomeOAuth': guardWith(heySovraSmartHomeQrPollInputSchema.strict()),
  'heySovra.smartHomeConnectSmartThings': guardWith(heySovraSmartHomeConnectSmartThingsInputSchema.strict()),
  'heySovra.smartHomeConnectHaierHon': guardWith(heySovraSmartHomeConnectHaierHonInputSchema.strict()),
  'heySovra.smartHomeConnectBekoHomeWhiz': guardWith(heySovraSmartHomeConnectBekoHomeWhizInputSchema.strict()),
  'heySovra.smartHomeConfigureIcsee': guardWith(heySovraSmartHomeConfigureIcseeInputSchema.strict()),
  'heySovra.smartHomeDisconnectProvider': guardWith(heySovraSmartHomeDisconnectProviderInputSchema.strict()),
  'heySovra.smartHomeAction': guardWith(heySovraSmartHomeActionInputSchema.strict()),
};

/**
 * İzinli canlı konular (konu kimliği, anahtar kısmı hariç). `terminals`, `mcpServers` ve
 * `terminalOutput` bilerek yok: komut satırı/çıktı ve MCP yapılandırması taşıyabilirler.
 */
export const REMOTE_ALLOWED_TOPICS: ReadonlySet<string> = new Set([
  'projects.projectList.list',
  'tasks.taskList.list',
  'tasks.taskStats.stats',
  'conversations.events',
  'conversations.acp.sessions.list',
  'conversations.acp.session.state',
  'conversations.acp.session.config',
  'conversations.acp.session.usage',
  'conversations.acp.session.plan',
  'conversations.acp.session.agents',
  'conversations.acp.session.activeTurn',
  'agents.auth.list',
  'sourceControl.repository.model.remotes',
  'sourceControl.checkout.push',
  'sourceControl.checkout.model.status',
  'sourceControl.checkout.model.head',
  'logHealth.report.report',
  'notifications.feed.list',
  'notifications.delivery',
  'heySovra.events',
]);

/**
 * Yalnızca uzak yüzeyde var olan domain'ler (masaüstü renderer sözleşmesinde yoktur; uzak erişim
 * servisi denetleyicilerini kendisi ekler). Şimdilik yalnızca ajan etkinliği akışı: başlık,
 * proje, durum ve kısa önizleme; sohbet içeriği ya da yol taşımaz.
 */
export const REMOTE_ONLY_PROCEDURES: Readonly<Record<string, Guard | null>> = {
  'agentActivity.getSnapshot': null,
};
export const REMOTE_ONLY_TOPICS: ReadonlySet<string> = new Set(['agentActivity.events']);

/**
 * Telefonun arka plan bildirim servisinin yardımcı kanalı (`notifications`) yalnızca bunları
 * görür: ajan etkinliği snapshot'ı ve canlı olayları. Prompt gönderme, izin yanıtlama vb. YOK.
 * Kanal aynı eşleştirme sırrıyla açıldığı için ek bir yetki sınırı değildir; amaç arka planda
 * sürekli açık duran bağlantının yüzeyini en aza indirmektir.
 */
export const REMOTE_NOTIFICATIONS_PROCEDURES: ReadonlySet<string> = new Set([
  'agentActivity.getSnapshot',
]);
export const REMOTE_NOTIFICATIONS_TOPICS: ReadonlySet<string> = new Set(['agentActivity.events']);

/**
 * Telefonun arka plan Hey Sovra uyandırma servisinin yardımcı kanalı (`heySovra`) yalnızca
 * ses klibi işleme (`heySovra.processVoiceClip`) ve kayan alt panelden yazılı mesaj gönderme
 * (`heySovra.sendMessage`) yordamlarını görür; tek canlı konusu `heySovra.events` akışıdır
 * (yalnızca `mobile` kanal olayları: akan yanıt metni, ilk cümle ses parçaları ve anonslar).
 * `notifications` kanalından ayrı tutularak aynı cihazda iki arka plan servisinin birbirini
 * `4409` ile düşürmesi engellenir.
 */
export const REMOTE_HEY_SOVRA_PROCEDURES: ReadonlySet<string> = new Set([
  'heySovra.processVoiceClip',
  'heySovra.transcribePartial',
  'heySovra.verifySpeaker',
  'heySovra.sendMessage',
  'heySovra.claimWake',
  'heySovra.cancelListen',
  'heySovra.getSyncSnapshot',
  'heySovra.mergeSyncSnapshot',
  'heySovra.resolveConfirmation',
  'heySovra.resolveAgentPermission',
]);
export const REMOTE_HEY_SOVRA_TOPICS: ReadonlySet<string> = new Set(['heySovra.events']);

/**
 * Akıllı saat (Wear OS / Galaxy Watch) Hey Sovra kanalının (`heySovraWatch`) dar yüzeyi:
 * Telefonun `heySovra` arka plan servisiyle aynı `deviceId` üzerinden bağlandığında bile `4409`
 * çakışması yaratmaz; sesli komut, görev durumu sorgusu ve biten görev sesli bildirimlerini sunar.
 */
export const REMOTE_HEY_SOVRA_WATCH_PROCEDURES: ReadonlySet<string> = new Set([
  'heySovra.processVoiceClip',
  'heySovra.verifySpeaker',
  'heySovra.sendMessage',
  'heySovra.claimWake',
  'heySovra.cancelListen',
  'heySovra.getState',
  'heySovra.newConversation',
  'heySovra.setSettings',
]);
export const REMOTE_HEY_SOVRA_WATCH_TOPICS: ReadonlySet<string> = new Set(['heySovra.events']);

/**
 * Telefon kontrolü (`phoneControl`, bkz. `agents/architecture/phone-control.md`): YALNIZCA
 * `notifications` kanalında ve yalnızca oturum başına kurulan denetleyici verildiğinde (cihaz
 * kimliği oturumdan gelir). Ana uzak yüzeyde yoktur. Girdiler sözleşme şemasıyla (sınırlar dahil:
 * `respond.image.data` ≤ 4 MiB base64) doğrulanır.
 */
export const REMOTE_PHONE_CONTROL_PROCEDURES: Readonly<Record<string, Guard>> = {
  'phoneControl.hello': guardWith(phoneHelloInputSchema),
  'phoneControl.respond': guardWith(phoneRespondInputSchema),
};
export const REMOTE_PHONE_CONTROL_TOPICS: ReadonlySet<string> = new Set(['phoneControl.commands']);

function topicRefId(topic: string): string {
  const index = topic.indexOf('|');
  return index === -1 ? topic : topic.slice(0, index);
}

export function isRemoteProcedureAllowed(path: string): boolean {
  return (
    Object.hasOwn(REMOTE_ALLOWED_PROCEDURES, path) || Object.hasOwn(REMOTE_ONLY_PROCEDURES, path)
  );
}

/** Konu dizesi `kimlik` ya da `kimlik|anahtar` biçimindedir (bkz. wire `splitTopic`). */
export function isRemoteTopicAllowed(topic: string): boolean {
  const refId = topicRefId(topic);
  return REMOTE_ALLOWED_TOPICS.has(refId) || REMOTE_ONLY_TOPICS.has(refId);
}

function remoteGuardFor(path: string): Guard | null {
  if (Object.hasOwn(REMOTE_ALLOWED_PROCEDURES, path))
    return REMOTE_ALLOWED_PROCEDURES[path] ?? null;
  if (Object.hasOwn(REMOTE_ONLY_PROCEDURES, path)) return REMOTE_ONLY_PROCEDURES[path] ?? null;
  if (Object.hasOwn(REMOTE_PHONE_CONTROL_PROCEDURES, path)) {
    return REMOTE_PHONE_CONTROL_PROCEDURES[path] ?? null;
  }
  return null;
}

type SurfacePolicy = {
  procedureAllowed(path: string): boolean;
  topicAllowed(topic: string): boolean;
  forceInlineAudio?: boolean;
  /** Bu kanalı kullanan cihaz; Hey Sovra komutlarına eklenir (cihazlar arası hakemlik). */
  device?: 'phone' | 'watch';
};

const MAIN_POLICY: SurfacePolicy = {
  procedureAllowed: isRemoteProcedureAllowed,
  topicAllowed: isRemoteTopicAllowed,
};

const NOTIFICATIONS_POLICY: SurfacePolicy = {
  procedureAllowed: (path) =>
    REMOTE_NOTIFICATIONS_PROCEDURES.has(path) ||
    Object.hasOwn(REMOTE_PHONE_CONTROL_PROCEDURES, path),
  topicAllowed: (topic) => {
    const refId = topicRefId(topic);
    return REMOTE_NOTIFICATIONS_TOPICS.has(refId) || REMOTE_PHONE_CONTROL_TOPICS.has(refId);
  },
};

const HEY_SOVRA_POLICY: SurfacePolicy = {
  procedureAllowed: (path) => REMOTE_HEY_SOVRA_PROCEDURES.has(path),
  topicAllowed: (topic) => REMOTE_HEY_SOVRA_TOPICS.has(topicRefId(topic)),
  forceInlineAudio: true,
  device: 'phone',
};

const HEY_SOVRA_WATCH_POLICY: SurfacePolicy = {
  procedureAllowed: (path) => REMOTE_HEY_SOVRA_WATCH_PROCEDURES.has(path),
  topicAllowed: (topic) => REMOTE_HEY_SOVRA_WATCH_TOPICS.has(topicRefId(topic)),
  forceInlineAudio: true,
  device: 'watch',
};

/** `domain.rest` yollarını ilgili alan denetleyicisine yönlendirir (masaüstü gateway'iyle aynı kural). */
function routeToDomain(path: string, controllers: Record<string, Controller>) {
  const [prefix, ...rest] = path.split('.');
  const controller = prefix === undefined ? undefined : controllers[prefix];
  if (!controller || rest.length === 0) return null;
  return { controller, path: rest.join('.') };
}

/**
 * Masaüstü denetleyicilerini izin listesiyle sarar. Kimliği doğrulanmış her uzak oturum
 * yalnızca bu denetleyiciyi görür. Yüklemeler (`meta.uploadFile`) her zaman reddedilir;
 * `dispose` bilerek yoktur (alttaki denetleyiciler uygulamaya aittir).
 */
export function createRemoteSurfaceController(
  controllers: Record<string, Controller>,
  payloadGuard?: RemotePayloadGuardOptions
): Controller {
  return createAllowlistController(controllers, MAIN_POLICY, payloadGuard);
}

/**
 * Arka plan bildirim kanalının denetleyicisi: ajan etkinliği akışı ve (yalnızca `controllers`
 * oturuma bağlı bir `phoneControl` denetleyicisi içeriyorsa) telefon kontrolü.
 */
export function createRemoteNotificationsSurfaceController(
  controllers: Record<string, Controller>,
  payloadGuard?: RemotePayloadGuardOptions
): Controller {
  return createAllowlistController(controllers, NOTIFICATIONS_POLICY, payloadGuard);
}

/**
 * Arka plan Hey Sovra uyandırma kanalının denetleyicisi: yalnızca sıkı şema korumalı
 * `heySovra.processVoiceClip` yordamını açar; canlı konu sunmaz.
 */
export function createRemoteHeySovraSurfaceController(
  controllers: Record<string, Controller>,
  payloadGuard?: RemotePayloadGuardOptions
): Controller {
  return createAllowlistController(controllers, HEY_SOVRA_POLICY, payloadGuard);
}

/**
 * Wear OS / Galaxy Watch Hey Sovra kanalının (`heySovraWatch`) denetleyicisi.
 */
export function createRemoteHeySovraWatchSurfaceController(
  controllers: Record<string, Controller>,
  payloadGuard?: RemotePayloadGuardOptions
): Controller {
  return createAllowlistController(controllers, HEY_SOVRA_WATCH_POLICY, {
    ...payloadGuard,
    allowAllAnnouncements: true,
  });
}

function decodeAndVerifyMobileImageBytes(
  image: { mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string },
  maxBytes: number
): Buffer {
  const bytes = Buffer.from(image.data, 'base64');
  if (bytes.length === 0 || bytes.length > maxBytes || bytes.toString('base64') !== image.data) {
    throw new WireError('CONTRACT_MISMATCH', 'Invalid mobile image encoding');
  }
  const format = image.mimeType;
  const valid =
    format === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      : format === 'image/jpeg'
        ? bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
        : format === 'image/gif'
          ? /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))
          : bytes.length >= 12 &&
            bytes.toString('ascii', 0, 4) === 'RIFF' &&
            bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) throw new WireError('CONTRACT_MISMATCH', 'Invalid mobile image format');
  return bytes;
}

function wireImage(image: z.infer<typeof mobileImage>): WireFile {
  const bytes = decodeAndVerifyMobileImageBytes(image, MOBILE_IMAGE_MAX_BYTES);
  const meta = { name: image.name, mimeType: image.mimeType, size: bytes.length };
  const stream = async function* () {
    yield bytes;
  };
  return {
    ...meta,
    stream,
    bytes: async () => bytes,
    file: async () => ({ ...meta, stream }),
    cancel() {},
  };
}

function wireMobileFile(file: z.infer<typeof mobileFile>): WireFile {
  const bytes = Buffer.from(file.data, 'base64');
  if (
    bytes.length === 0 ||
    bytes.length > MOBILE_FILE_MAX_BYTES ||
    bytes.toString('base64') !== file.data
  ) {
    throw new WireError('CONTRACT_MISMATCH', 'Invalid mobile file encoding');
  }
  if (file.mimeType === 'application/pdf') {
    if (bytes.length < 5 || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-', 'ascii'))) {
      throw new WireError('CONTRACT_MISMATCH', 'Invalid mobile PDF format');
    }
  }
  const meta = { name: file.name, mimeType: file.mimeType, size: bytes.length };
  const stream = async function* () {
    yield bytes;
  };
  return {
    ...meta,
    stream,
    bytes: async () => bytes,
    file: async () => ({ ...meta, stream }),
    cancel() {},
  };
}

function writeRemoteMediaStudioRefImage(
  image: z.infer<typeof mediaStudioMobileImageSchema>,
  cacheDir: string
): string {
  const bytes = decodeAndVerifyMobileImageBytes(image, MOBILE_IMAGE_MAX_BYTES);
  const ext =
    image.mimeType === 'image/png' ? '.png' : image.mimeType === 'image/jpeg' ? '.jpg' : '.webp';
  const digest = createHash('sha256')
    .update(image.mimeType)
    .update(':')
    .update(bytes)
    .digest('hex')
    .slice(0, 32);
  const filePath = joinPath(cacheDir, `media-studio-ref-${digest}${ext}`);
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  if (!existsSync(filePath)) {
    writeFileSync(filePath, bytes, { mode: 0o600 });
  }
  return filePath;
}

function prepareRemoteMediaStudioGenerateInput(
  input: z.infer<typeof mediaStudioGenerateRemoteInput>,
  cacheDir: string
): Record<string, unknown> {
  const { mobileReferenceImages, mobileStartImage, ...rest } = input;
  const referenceImagePaths = mobileReferenceImages?.map((image) =>
    writeRemoteMediaStudioRefImage(image, cacheDir)
  );
  const startImagePath = mobileStartImage
    ? writeRemoteMediaStudioRefImage(mobileStartImage, cacheDir)
    : undefined;
  return {
    ...rest,
    ...(referenceImagePaths && referenceImagePaths.length > 0 ? { referenceImagePaths } : {}),
    ...(startImagePath ? { startImagePath } : {}),
  };
}

async function sendMobilePrompt(
  controller: Controller,
  path: string,
  input: z.infer<typeof sendPromptInput>
): Promise<unknown> {
  const { text, mobileImages, mobileFiles } = input.prompt;
  const uploadFiles: WireFile[] = [
    ...(mobileImages ?? []).map(wireImage),
    ...(mobileFiles ?? []).map(wireMobileFile),
  ];
  const attachments: { id: string; type: 'attachment'; name: string; mimeType: string }[] = [];
  let submissionStarted = false;
  let submitted = false;
  try {
    for (const file of uploadFiles) {
      const uploaded = (await controller.call(
        'attachments.upload',
        {
          conversationId: input.conversationId,
        },
        { uploadFile: file }
      )) as { success: boolean; data?: { id: string } };
      if (!uploaded.success || !uploaded.data)
        return { success: false, error: { message: 'Ek dosya yüklenemedi.' } };
      attachments.push({
        id: uploaded.data.id,
        type: 'attachment',
        name: file.name,
        mimeType: file.mimeType,
      });
    }
    submissionStarted = true;
    const result = await controller.call(path, {
      ...input,
      prompt: { text, ...(attachments.length ? { attachments } : {}) },
    });
    submitted = (result as { success?: boolean })?.success === true;
    return result;
  } catch (error) {
    // Durumu belirsiz bir gönderimden sonra ekler kabul edilmiş olabilir.
    submitted = submissionStarted;
    throw error;
  } finally {
    if (!submitted) {
      await Promise.allSettled(
        attachments.map(({ id }) =>
          controller.call('attachments.delete', {
            conversationId: input.conversationId,
            attachmentId: id,
          })
        )
      );
    }
  }
}

const LOG_HEALTH_REPORT_TOPIC = 'logHealth.report.report';
const SOURCE_CONTROL_REMOTES_TOPIC = 'sourceControl.repository.model.remotes';

function wrapRemoteLiveTopic(
  topic: string,
  source: LiveSource,
  payloadGuard?: RemotePayloadGuardOptions
): LiveSource {
  const guarded = wrapLiveSourceForRemote(topic, source, payloadGuard);
  if (topic === LOG_HEALTH_REPORT_TOPIC || topic.startsWith(`${LOG_HEALTH_REPORT_TOPIC}|`)) {
    return wrapLogHealthLiveSource(guarded);
  }
  if (
    topic === SOURCE_CONTROL_REMOTES_TOPIC ||
    topic.startsWith(`${SOURCE_CONTROL_REMOTES_TOPIC}|`)
  ) {
    return wrapRemotesLiveSource(guarded);
  }
  return guarded;
}

const MEDIA_STUDIO_STATUS_PROCEDURES = new Set([
  'mediaStudio.status',
  'mediaStudio.bootstrap',
  'mediaStudio.stopServer',
  'mediaStudio.assignMainMachine',
  'mediaStudio.toggleAiOnMain',
  'mediaStudio.deletePreset',
  'mediaStudio.cancelGeneration',
]);

function createAllowlistController(
  controllers: Record<string, Controller>,
  policy: SurfacePolicy,
  payloadGuard?: RemotePayloadGuardOptions
): Controller {
  const mobileReceipts = new Map<string, Promise<unknown>>();
  const settledReceipts = new Set<string>();
  return {
    async call(path, input, meta) {
      if (meta?.uploadFile || !policy.procedureAllowed(path)) {
        throw new WireError('UNKNOWN_PROCEDURE', `'${path}' is not available over remote access`);
      }
      const guard = remoteGuardFor(path);
      const violation = guard ? guard(input) : null;
      if (violation) throw new WireError('CONTRACT_MISMATCH', violation);
      const routed = routeToDomain(path, controllers);
      if (!routed) {
        throw new WireError('UNKNOWN_PROCEDURE', `'${path}' is not available over remote access`);
      }
      if (path === 'mementos.patchSidebarSnooze') {
        const { taskId, projectId, durationMs } = sidebarSnoozeInput.parse(input);
        if (durationMs !== null) {
          const conversations = await controllers.conversations?.call('getConversationsForTask', {
            taskId,
            projectId,
          });
          if (!Array.isArray(conversations) || conversations.length === 0) {
            throw new WireError('NOT_FOUND', 'Sohbet görevi bulunamadı.');
          }
        }
      }
      if (path === 'conversations.acp.sendPrompt') {
        const prompt = input as z.infer<typeof sendPromptInput>;
        if (prompt.prompt.mobileDelivery) {
          const key = JSON.stringify([prompt.conversationId, prompt.promptId]);
          const existing = mobileReceipts.get(key);
          if (existing) return existing;
          const receipt = sendMobilePrompt(routed.controller, routed.path, prompt);
          mobileReceipts.set(key, receipt);
          void receipt.then(
            (result) => {
              if ((result as { success?: unknown })?.success === true) {
                settledReceipts.add(key);
                if (settledReceipts.size > 2_048) {
                  const oldest = settledReceipts.values().next().value!;
                  settledReceipts.delete(oldest);
                  mobileReceipts.delete(oldest);
                }
              } else mobileReceipts.delete(key);
            },
            () => mobileReceipts.delete(key)
          );
          return receipt;
        }
      }
      let forwardInput: unknown = input;
      if (
        (path === 'conversations.workflows.listRuns' ||
          path === 'conversations.codeWorkflows.listRuns' ||
          path === 'automations.list' ||
          path === 'atlas.getStatus' ||
          path === 'usageLimits.getLedgerSummary' ||
          path === 'machines.getMachineMetrics' ||
          path === 'subagentRouting.preview') &&
        input === undefined
      ) {
        forwardInput = {};
      } else if (path === 'conversations.acp.editQueuedPrompt' && input && typeof input === 'object') {
        const record = input as Record<string, unknown>;
        if (typeof record['text'] === 'string') {
          forwardInput = {
            conversationId: record['conversationId'],
            id: record['id'],
            input: { text: record['text'] },
          };
        }
      } else if (path === 'tasks.taskList.rename' && input && typeof input === 'object') {
        const record = input as Record<string, unknown>;
        if (typeof record['projectId'] === 'string') {
          forwardInput = {
            key: { projectId: record['projectId'] },
            input: { taskId: record['taskId'], newName: record['newName'] },
          };
        }
      } else if (
        (path === 'sourceControl.checkout.model.stage' ||
          path === 'sourceControl.checkout.model.unstage') &&
        input &&
        typeof input === 'object'
      ) {
        const record = input as Record<string, unknown>;
        if (typeof record['workspaceId'] === 'string') {
          forwardInput = {
            key: { workspaceId: record['workspaceId'] },
            input: { paths: record['paths'] },
          };
        }
      } else if (
        (path === 'sourceControl.checkout.model.stageAll' ||
          path === 'sourceControl.checkout.model.unstageAll') &&
        input &&
        typeof input === 'object'
      ) {
        const record = input as Record<string, unknown>;
        if (typeof record['workspaceId'] === 'string') {
          forwardInput = {
            key: { workspaceId: record['workspaceId'] },
            input: {},
          };
        } else if (record['input'] === undefined) {
          forwardInput = { ...record, input: {} };
        }
      } else if (
        path === 'sourceControl.checkout.model.commit' &&
        input &&
        typeof input === 'object'
      ) {
        const record = input as Record<string, unknown>;
        if (typeof record['workspaceId'] === 'string') {
          forwardInput = {
            key: { workspaceId: record['workspaceId'] },
            input: { message: record['message'] },
          };
        }
      } else if (path === 'mediaStudio.generate' && input && typeof input === 'object') {
        forwardInput = prepareRemoteMediaStudioGenerateInput(
          input as z.infer<typeof mediaStudioGenerateRemoteInput>,
          payloadGuard?.cacheDir ?? defaultRemoteMediaCacheDir()
        );
      } else if (
        path === 'heySovra.getState' ||
        path === 'heySovra.clearHistory' ||
        path === 'heySovra.newConversation' ||
        path === 'heySovra.cancelListen' ||
        path === 'heySovra.clearError'
      ) {
        // Uzak istemci `channel` alanını atlasa bile asla masaüstü geçmişini/durumunu sızdırma.
        forwardInput = { channel: 'mobile' };
      } else if (
        (path === 'heySovra.setSettings' ||
          path === 'heySovra.selectConversation' ||
          path === 'heySovra.resolveConfirmation' ||
          path === 'heySovra.resolveAgentPermission' ||
          path === 'heySovra.transcribePartial') &&
        input &&
        typeof input === 'object'
      ) {
        forwardInput = { ...(input as Record<string, unknown>), channel: 'mobile' };
      } else if (path === 'tasks.deleteTask' && input && typeof input === 'object') {
        const record = input as Record<string, unknown>;
        forwardInput = {
          projectId: record['projectId'],
          taskId: record['taskId'],
          options: { deleteConversations: true, deleteWorktree: false, deleteBranch: false },
        };
      } else if (path === 'heySovra.claimWake' && input && typeof input === 'object') {
        const record = input as Record<string, unknown>;
        forwardInput = {
          ...record,
          channel: 'mobile',
          source: record['source'] === 'wake-mobile' ? 'wake-mobile' : 'mobile',
        };
      } else if (
        (path === 'heySovra.sendMessage' || path === 'heySovra.processVoiceClip') &&
        input &&
        typeof input === 'object'
      ) {
        const record = input as Record<string, unknown>;
        forwardInput = {
          ...record,
          source: record['source'] === 'wake-mobile' ? 'wake-mobile' : 'mobile',
          ...(policy.device ? { device: policy.device } : {}),
          ...(path === 'heySovra.sendMessage' && policy.forceInlineAudio
            ? { includeInlineAudio: record['includeInlineAudio'] ?? true }
            : {}),
        };
      }
      const result = await routed.controller.call(routed.path, forwardInput, meta);
      if (path === 'conversations.acp.loadHistory') {
        return sanitizeRemoteHistoryResult(result, payloadGuard);
      }
      if (path === 'voice.setPreferences') {
        return sanitizeRemoteVoicePreferencesResult(result);
      }
      if (path === 'conversations.orchestra.get') {
        return sanitizeRemoteOrchestraSession(result);
      }
      if (path === 'subagentRouting.preview') {
        return sanitizeRemoteSubagentRoutingPreview(result);
      }
      if (path === 'mediaStudio.listGallery') {
        return sanitizeRemoteMediaStudioGallery(result);
      }
      if (path === 'mediaStudio.generate') {
        return sanitizeRemoteMediaStudioGenerationJob(result);
      }
      if (MEDIA_STUDIO_STATUS_PROCEDURES.has(path)) {
        return sanitizeRemoteMediaStudioStatus(result);
      }
      if (path === 'conversations.codeWorkflows.status') {
        return sanitizeRemoteCodeWorkflowStatus(result);
      }
      if (path === 'atlas.getStatus') {
        return sanitizeRemoteAtlasStatus(result);
      }
      if (path === 'machines.getMachines') {
        return sanitizeRemoteMachinesResult(result);
      }
      if (path === 'storageCleanup.getUsage') {
        return sanitizeRemoteStorageUsage(result);
      }
      if (
        path === 'storageCleanup.preview' ||
        path === 'storageCleanup.runNow' ||
        path === 'storageCleanup.getLastReport'
      ) {
        return sanitizeRemoteStorageCleanupReport(result);
      }
      return result;
    },
    resolveLive(topic) {
      if (!policy.topicAllowed(topic)) return null;
      const routed = routeToDomain(topic, controllers);
      const source = routed ? routed.controller.resolveLive(routed.path) : null;
      return source ? wrapRemoteLiveTopic(topic, source, payloadGuard) : null;
    },
    acquireLive(topic) {
      if (!policy.topicAllowed(topic)) return null;
      const routed = routeToDomain(topic, controllers);
      const lease = routed ? routed.controller.acquireLive(routed.path) : null;
      if (!lease) return null;
      // Kiralama kaynağı `ready()` ile verilir; koruma, tüketicinin aldığı kaynağa uygulanmalı.
      return {
        ready: async () => wrapRemoteLiveTopic(topic, await lease.ready(), payloadGuard),
        release: () => lease.release(),
      };
    },
  };
}
