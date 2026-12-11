import { WireError, type Controller, type WireFile } from '@orkestra/wire/rpc';
import { z } from 'zod';
import {
  MAX_LOOP_INTERVAL_MS,
  MAX_LOOP_MAX_RUNS,
  MIN_LOOP_INTERVAL_MS,
} from '@core/features/conversations/api/conversation-loop';
import { TEAM_EFFORT_LEVELS } from '@core/features/orchestra/api/orchestra-team-blueprint';
import {
  HEY_SOVRA_MAX_ATTACHMENT_BASE64_CHARS,
  HEY_SOVRA_MAX_ATTACHMENT_TEXT_CHARS,
  HEY_SOVRA_MAX_ATTACHMENTS,
  heySovraSuppressDaemonInputSchema,
  heySovraSyncSnapshotSchema,
} from '@core/features/hey-sovra/api/contract';
import {
  phoneHelloInputSchema,
  phoneRespondInputSchema,
} from '@core/features/phone-control/api/contract';
import { sidebarSnoozeInput } from '@core/primitives/mementos/api';
import {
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
      .max(349_528)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();

const sendPromptInput = z.object({
  conversationId: z.string().min(1).max(256),
  promptId: z.string().uuid(),
  prompt: z
    .object({
      text: z.string().max(100_000),
      // Mobil görseller yalnızca aşağıdaki kısıtlı bayt alanıyla alınır.
      hiddenContext: z.undefined().optional(),
      attachments: z.array(z.never()).max(0).optional(),
      mobileDelivery: z.literal(true).optional(),
      mobileImages: z.array(mobileImage).min(1).max(2).optional(),
    })
    .strict()
    .refine((prompt) => Boolean(prompt.text.trim() || prompt.mobileImages?.length))
    .refine((prompt) => !prompt.mobileImages || prompt.mobileDelivery === true),
  placement: z.enum(['auto', 'queue', 'steer']).optional(),
});
const loadHistoryInput = z.object({
  conversationId: z.string().min(1).max(256),
  before: z.number().int().optional(),
  limit: z.number().int().min(1).max(200),
});
// Telefon kendi sıraya aldığı mesajı silebilir ya da "Şimdi gönder" ile öne alabilir.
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

const projectMemoryReadInput = z
  .object({
    projectId: z.string().min(1).max(256),
    name: z.string().min(1).max(256),
  })
  .strict();

const subagentRoutingPreviewInput = z
  .object({ refresh: z.boolean().optional() })
  .strict()
  .optional();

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

/** Uzak (mobil) oturum Hey Sovra ayarlarında mobil sesli okuma, biten görev anonsu, Atlas, akıcı ses ve görev ajan ayarlarını değiştirebilir. */
const heySovraSetSettingsRemoteInput = z
  .object({
    autoSpeakReplies: z.boolean().optional(),
    announceTaskCompletions: z.boolean().optional(),
    taskAnnouncementMode: z.enum(['voice-and-notification', 'voice', 'notification']).optional(),
    atlasAccessEnabled: z.boolean().optional(),
    autoRelistenOnClarify: z.boolean().optional(),
    streamingTtsEnabled: z.boolean().optional(),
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
  'mementos.getSidebarSnoozes': guardWith(z.undefined()),
  'mementos.patchSidebarSnooze': guardWith(sidebarSnoozeInput),
  // Sohbet listeleri ve yeni ACP sohbeti başlatma
  'conversations.getConversations': null,
  'conversations.getConversationsForTask': null,
  'conversations.getConversationsForProject': null,
  'conversations.createConversation': guardWith(createConversationInput),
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
  // Ajan listesi, temizlenmiş model kataloğu, bağlı hesaplar ve kullanım limitleri (salt okunur)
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
    z.object({ variant: z.enum(['original', 'uncensored']).optional() }).strict().optional()
  ),
  'agents.colabQwenStop': guardWith(z.undefined()),
  'agents.colabAiStop': guardWith(z.undefined()),
  'agents.colabAiStart': guardWith(
    z.object({ variant: z.enum(['original', 'uncensored']).optional() }).strict().optional()
  ),
  'agents.colabComputeStart': guardWith(
    z
      .object({ gpu: z.enum(['G4', 'H100', 'A100', 'L4', 'T4', 'CPU']).optional() })
      .strict()
      .optional()
  ),
  'agents.colabComputeConfig': guardWith(
    z
      .object({
        autoOffloadEnabled: z.boolean().optional(),
        computeIdleTimeoutMinutes: z.number().int().min(5).max(240).optional(),
        aiIdleTimeoutMinutes: z.number().int().min(5).max(120).optional(),
      })
      .strict()
  ),
  'usageLimits.get': null,
  // Kurulu yetenekler (temizlenmiş salt okunur özet), genel mesaj araması, proje hafızası ve alt ajan yönlendirme önizlemesi
  'skills.listRemoteInstalled': guardWith(z.undefined()),
  'search.searchMessages': guardWith(searchMessagesRemoteInput),
  'projectMemory.getState': guardWith(projectMemoryGetStateInput),
  'projectMemory.read': guardWith(projectMemoryReadInput),
  'subagentRouting.preview': guardWith(subagentRoutingPreviewInput),
  // Git değişen dosyalar ve hunk görünümü (salt okunur)
  'sourceControl.checkout.getChangedFiles': guardWith(changedFilesInput),
  'sourceControl.checkout.getFileHunks': guardWith(fileHunksInput),
  'sourceControl.review.list': guardWith(reviewWorkspaceInput),
  'sourceControl.review.files': guardWith(reviewPullRequestInput),
  'sourceControl.review.hunks': guardWith(reviewFileInput),
  'sourceControl.review.setViewed': guardWith(
    reviewFileInput
      .extend({ viewed: z.boolean(), account: z.string().regex(/^[0-9a-f]{64}$/) })
      .strict()
  ),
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
  'heySovra.claimWake': guardWith(heySovraClaimWakeRemoteInput),
  'heySovra.suppressDaemon': guardWith(heySovraSuppressDaemonRemoteInput),
  'heySovra.getSyncSnapshot': guardWith(heySovraGetSyncSnapshotRemoteInput),
  'heySovra.mergeSyncSnapshot': guardWith(heySovraMergeSyncSnapshotRemoteInput),
  'heySovra.resolveConfirmation': guardWith(heySovraResolveConfirmationRemoteInput),
  'heySovra.resolveAgentPermission': guardWith(heySovraResolveAgentPermissionRemoteInput),
  'heySovra.captureScreenContext': guardWith(heySovraCaptureContextRemoteInput),
  'heySovra.readClipboardContext': guardWith(heySovraCaptureContextRemoteInput),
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

function wireImage(image: z.infer<typeof mobileImage>): WireFile {
  const bytes = Buffer.from(image.data, 'base64');
  if (bytes.length > 256 * 1024 || bytes.toString('base64') !== image.data) {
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
          : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) throw new WireError('CONTRACT_MISMATCH', 'Invalid mobile image format');
  const meta = { name: image.name, mimeType: format, size: bytes.length };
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

async function sendMobilePrompt(
  controller: Controller,
  path: string,
  input: z.infer<typeof sendPromptInput>
): Promise<unknown> {
  const { text, mobileImages } = input.prompt;
  const images = (mobileImages ?? []).map(wireImage);
  const attachments: { id: string; type: 'attachment'; name: string; mimeType: string }[] = [];
  let submissionStarted = false;
  let submitted = false;
  try {
    for (const image of images) {
      const uploaded = (await controller.call(
        'attachments.upload',
        {
          conversationId: input.conversationId,
        },
        { uploadFile: image }
      )) as { success: boolean; data?: { id: string } };
      if (!uploaded.success || !uploaded.data)
        return { success: false, error: { message: 'Görsel yüklenemedi.' } };
      attachments.push({
        id: uploaded.data.id,
        type: 'attachment',
        name: image.name,
        mimeType: image.mimeType,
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
        (path === 'conversations.workflows.listRuns' || path === 'subagentRouting.preview') &&
        input === undefined
      ) {
        forwardInput = {};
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
      return result;
    },
    resolveLive(topic) {
      if (!policy.topicAllowed(topic)) return null;
      const routed = routeToDomain(topic, controllers);
      const source = routed ? routed.controller.resolveLive(routed.path) : null;
      return source ? wrapLiveSourceForRemote(topic, source, payloadGuard) : null;
    },
    acquireLive(topic) {
      if (!policy.topicAllowed(topic)) return null;
      const routed = routeToDomain(topic, controllers);
      const lease = routed ? routed.controller.acquireLive(routed.path) : null;
      if (!lease) return null;
      // Kiralama kaynağı `ready()` ile verilir; koruma, tüketicinin aldığı kaynağa uygulanmalı.
      return {
        ready: async () => wrapLiveSourceForRemote(topic, await lease.ready(), payloadGuard),
        release: () => lease.release(),
      };
    },
  };
}
