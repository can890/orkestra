import { defineContract, eventStream, procedure } from '@orkestra/wire/rpc';
import { z } from 'zod';

/** Hey Sovra sesli ve yazılı mini asistan alanının Wire sözleşmesi. */
export const heySovraDomain = 'heySovra' as const;

export const DEFAULT_HEY_SOVRA_MODEL_ID = 'gemini-4-hydrogen-low' as const;
export const DEFAULT_HEY_SOVRA_HOTKEY = 'CommandOrControl+Shift+S' as const;
export const HEY_SOVRA_CONVERSATION_TTL_MS = 24 * 60 * 60 * 1000;
export const HEY_SOVRA_INACTIVITY_RESET_MS = 60 * 60 * 1000;
export const HEY_SOVRA_MAX_ATTACHMENTS = 3;
export const HEY_SOVRA_MAX_ATTACHMENT_BASE64_CHARS = 2 * 1024 * 1024;
export const HEY_SOVRA_MAX_ATTACHMENT_TEXT_CHARS = 24_000;
export const SUPPORTED_HEY_SOVRA_MODELS = [
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
] as const;

export const heySovraChannelSchema = z.enum(['desktop', 'mobile']);
export type HeySovraChannel = z.infer<typeof heySovraChannelSchema>;

export const heySovraTaskAnnouncementScopeSchema = z.enum(['hey-sovra', 'all']);

/** Ses parmak izi sıkılığı: gevşek (az reddeder), normal, sıkı (TV'yi en iyi eler). */
export const heySovraSpeakerLockStrictnessSchema = z.enum(['loose', 'normal', 'strict']);
export type HeySovraSpeakerLockStrictness = z.infer<typeof heySovraSpeakerLockStrictnessSchema>;
export type HeySovraTaskAnnouncementScope = z.infer<typeof heySovraTaskAnnouncementScopeSchema>;

export const heySovraTaskAnnouncementModeSchema = z.enum([
  'voice-and-notification',
  'voice',
  'notification',
]);
export type HeySovraTaskAnnouncementMode = z.infer<typeof heySovraTaskAnnouncementModeSchema>;

export const heySovraDispatchPermissionModeSchema = z.enum([
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypass',
]);
export type HeySovraDispatchPermissionMode = z.infer<typeof heySovraDispatchPermissionModeSchema>;

export const heySovraDispatchOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type HeySovraDispatchOption = z.infer<typeof heySovraDispatchOptionSchema>;

export const heySovraDispatchAgentOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  models: z.array(heySovraDispatchOptionSchema),
  efforts: z.array(heySovraDispatchOptionSchema),
});
export type HeySovraDispatchAgentOption = z.infer<typeof heySovraDispatchAgentOptionSchema>;

export const heySovraSourceSchema = z.enum(['desktop', 'mobile', 'wake-mac', 'wake-mobile']);
export type HeySovraSource = z.infer<typeof heySovraSourceSchema>;

export const heySovraWakeSourceSchema = z.enum([
  'desktop',
  'mobile',
  'wake-mac',
  'wake-mobile',
  'tray',
  'daemon',
  'shortcut',
]);
export type HeySovraWakeSource = z.infer<typeof heySovraWakeSourceSchema>;

export const heySovraListeningStateSchema = z.enum([
  'off',
  'idle',
  'listening',
  'wake-detected',
  'thinking',
  'speaking',
  'error',
]);
export type HeySovraListeningState = z.infer<typeof heySovraListeningStateSchema>;

export const heySovraIntentSchema = z.enum([
  'chat',
  'dispatch_project_task',
  'steer_task',
  'create_project',
  'status',
  'clarify',
  'end_conversation',
]);
export type HeySovraIntent = z.infer<typeof heySovraIntentSchema>;

export const heySovraTaskActionKindSchema = z.enum([
  'dispatched',
  'steered',
  'created_project',
]);
export type HeySovraTaskActionKind = z.infer<typeof heySovraTaskActionKindSchema>;

export const heySovraDispatchedTaskSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  taskId: z.string(),
  conversationId: z.string(),
  taskTitle: z.string(),
  agentPrompt: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  effort: z.string().optional(),
  permissionMode: heySovraDispatchPermissionModeSchema.optional(),
  actionKind: heySovraTaskActionKindSchema.optional(),
});
export type HeySovraDispatchedTask = z.infer<typeof heySovraDispatchedTaskSchema>;

export const heySovraTrackedTaskSummarySchema = z.object({
  conversationId: z.string(),
  taskId: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  taskTitle: z.string(),
  status: z.enum(['running', 'completed', 'error']),
  dispatchedAt: z.number(),
  completedAt: z.number().nullable(),
  summaryPreview: z.string(),
});
export type HeySovraTrackedTaskSummary = z.infer<typeof heySovraTrackedTaskSummarySchema>;

export const heySovraAttachmentSchema = z.object({
  kind: z.enum(['screenshot', 'image', 'clipboard']),
  mimeType: z.string().min(1).max(128),
  dataBase64: z.string().max(HEY_SOVRA_MAX_ATTACHMENT_BASE64_CHARS).optional(),
  text: z.string().max(HEY_SOVRA_MAX_ATTACHMENT_TEXT_CHARS).optional(),
  label: z.string().max(200).optional(),
});
export type HeySovraAttachment = z.infer<typeof heySovraAttachmentSchema>;

export const heySovraPendingConfirmationSchema = z.object({
  id: z.string(),
  actionType: z.string(),
  summary: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
});
export type HeySovraPendingConfirmation = z.infer<typeof heySovraPendingConfirmationSchema>;

export const heySovraPendingPermissionSchema = z.object({
  requestId: z.string(),
  conversationId: z.string(),
  projectName: z.string(),
  title: z.string(),
  detail: z.string().optional(),
  createdAt: z.number(),
});
export type HeySovraPendingPermission = z.infer<typeof heySovraPendingPermissionSchema>;

export const heySovraClientActionTypeSchema = z.enum([
  'open_app',
  'dial_contact',
  'set_alarm',
  'set_timer',
  'navigate',
  'device_control',
  'read_notifications',
]);
export type HeySovraClientActionType = z.infer<typeof heySovraClientActionTypeSchema>;

export const heySovraClientActionSchema = z.object({
  type: heySovraClientActionTypeSchema,
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});
export type HeySovraClientAction = z.infer<typeof heySovraClientActionSchema>;

export const heySovraMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  createdAt: z.number(),
  source: heySovraSourceSchema,
  intent: heySovraIntentSchema.optional(),
  dispatchedTask: heySovraDispatchedTaskSchema.optional(),
  clientAction: heySovraClientActionSchema.optional(),
  audioBase64: z.string().optional(),
  audioMimeType: z.string().optional(),
});
export type HeySovraMessage = z.infer<typeof heySovraMessageSchema>;

export const heySovraConversationSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  messageCount: z.number().int().nonnegative(),
  lastMessagePreview: z.string(),
});
export type HeySovraConversationSummary = z.infer<typeof heySovraConversationSummarySchema>;

export const heySovraStateSchema = z.object({
  channel: heySovraChannelSchema,
  activeConversationId: z.string(),
  conversations: z.array(heySovraConversationSummarySchema),
  messages: z.array(heySovraMessageSchema),
  busy: z.boolean(),
  wakeWordEnabled: z.boolean(),
  backgroundDaemonInstalled: z.boolean(),
  backgroundDaemonRunning: z.boolean(),
  listeningState: heySovraListeningStateSchema,
  lastWakeAt: z.number().nullable(),
  lastError: z.string().nullable(),
  modelId: z.string(),
  autoSpeakReplies: z.boolean(),
  announceTaskCompletions: z.boolean(),
  taskAnnouncementMode: heySovraTaskAnnouncementModeSchema.optional(),
  taskAnnouncementScope: heySovraTaskAnnouncementScopeSchema,
  atlasAccessEnabled: z.boolean(),
  dispatchProvider: z.string().nullable(),
  dispatchModel: z.string().nullable(),
  dispatchEffort: z.string().nullable(),
  dispatchPermissionMode: heySovraDispatchPermissionModeSchema.nullable(),
  dispatchAgents: z.array(heySovraDispatchAgentOptionSchema),
  trackedTasks: z.array(heySovraTrackedTaskSummarySchema).optional(),
  hotkey: z.string(),
  hostName: z.string().optional(),
  mediaDuckOnWake: z.boolean().optional(),
  autoRelistenOnClarify: z.boolean().optional(),
  streamingTtsEnabled: z.boolean().optional(),
  /** "Yalnızca benim sesim": Mac yalnız kayıtlı ses parmak izine benzeyen sese cevap verir. */
  speakerLockEnabled: z.boolean().optional(),
  speakerLockStrictness: heySovraSpeakerLockStrictnessSchema.optional(),
  /** Bu Mac'te kayıtlı bir ses parmak izi var mı. */
  speakerEnrolled: z.boolean().optional(),
  pendingConfirmation: heySovraPendingConfirmationSchema.nullable().optional(),
  pendingPermissions: z.array(heySovraPendingPermissionSchema).optional(),
});
export type HeySovraState = z.infer<typeof heySovraStateSchema>;

export const heySovraEventSchema = z.object({
  type: z.enum(['state', 'wake', 'reply', 'reply-delta', 'task-dispatched', 'audio']),
  channel: heySovraChannelSchema,
  state: heySovraStateSchema.optional(),
  text: z.string().optional(),
  message: heySovraMessageSchema.optional(),
  wakeSource: heySovraWakeSourceSchema.optional(),
  autoListen: z.boolean().optional(),
  daemonCapturing: z.boolean().optional(),
  messageId: z.string().optional(),
  turnId: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  audioBase64: z.string().optional(),
  audioMimeType: z.string().optional(),
  chunkIndex: z.number().int().nonnegative().optional(),
  chunkCount: z.number().int().positive().optional(),
  isFinalChunk: z.boolean().optional(),
  autoRelisten: z.boolean().optional(),
  remoteMode: z.boolean().optional(),
  announcement: z.boolean().optional(),
  announcementText: z.string().optional(),
  taskStatus: z.enum(['completed', 'error']).optional(),
  dispatchedTask: heySovraDispatchedTaskSchema.optional(),
  sessionEnded: z.boolean().optional(),
  overlayActive: z.boolean().optional(),
  targetSurface: z.enum(['dock', 'overlay']).optional(),
  clientAction: heySovraClientActionSchema.nullable().optional(),
});
export type HeySovraEvent = z.infer<typeof heySovraEventSchema>;

export const heySovraSendMessageInputSchema = z.object({
  text: z.string().min(1).max(4000),
  source: heySovraSourceSchema.optional(),
  includeAudio: z.boolean().optional(),
  includeInlineAudio: z.boolean().optional(),
  preferredProvider: z.string().min(1).max(64).optional(),
  targetConversationId: z.string().min(1).max(256).optional(),
  attachments: z.array(heySovraAttachmentSchema).max(HEY_SOVRA_MAX_ATTACHMENTS).optional(),
  /** Komutu gönderen cihaz (uzak bağlantı katmanı doldurur); sırası olmayan cihaz susturulur. */
  device: z.enum(['phone', 'watch']).optional(),
  /** Cihazda yazıya çevrilen sesli komutun kaydı (16 kHz mono PCM16); ses kilidi kontrolü için. */
  voicePcm16Base64: z.string().min(16).max(2_400_000).optional(),
});
export type HeySovraSendMessageInput = z.infer<typeof heySovraSendMessageInputSchema>;

export const heySovraSendMessageOutputSchema = z.object({
  message: heySovraMessageSchema,
  state: heySovraStateSchema,
  sessionEnded: z.boolean().optional(),
  autoRelisten: z.boolean().optional(),
  /** TV kumanda turu: sesli okuma yok, istemci kısa titreşimle onaylayıp hemen dinler. */
  remoteMode: z.boolean().optional(),
  clientAction: heySovraClientActionSchema.nullable().optional(),
  /** Komut sesi kayıtlı sahibin sesine benzemedi; cevap verilmedi, istemci sessizce dinlemeye döner. */
  speakerRejected: z.boolean().optional(),
});
export type HeySovraSendMessageOutput = z.infer<typeof heySovraSendMessageOutputSchema>;

export const heySovraProcessVoiceClipInputSchema = z.object({
  pcm16Base64: z.string().min(16).max(2_400_000),
  sampleRate: z.number().int().min(8000).max(48000).optional(),
  mode: z.enum(['wake-check', 'command']),
  source: heySovraSourceSchema,
  includeAudio: z.boolean().optional(),
  targetConversationId: z.string().min(1).max(256).optional(),
  attachments: z.array(heySovraAttachmentSchema).max(HEY_SOVRA_MAX_ATTACHMENTS).optional(),
  /** Sesi gönderen cihaz (uzak bağlantı katmanı doldurur); sırası olmayan cihaz susturulur. */
  device: z.enum(['phone', 'watch']).optional(),
});
export type HeySovraProcessVoiceClipInput = z.infer<typeof heySovraProcessVoiceClipInputSchema>;

export const heySovraProcessVoiceClipOutputSchema = z.object({
  transcript: z.string(),
  wakeDetected: z.boolean(),
  commandText: z.string(),
  reply: heySovraMessageSchema.optional(),
  audioBase64: z.string().optional(),
  audioMimeType: z.string().optional(),
  state: heySovraStateSchema,
  sessionEnded: z.boolean().optional(),
  autoRelisten: z.boolean().optional(),
  clientAction: heySovraClientActionSchema.nullable().optional(),
  /** Ses kayıtlı sahibin sesine benzemedi; hiç işlenmedi. */
  speakerRejected: z.boolean().optional(),
});
export type HeySovraProcessVoiceClipOutput = z.infer<typeof heySovraProcessVoiceClipOutputSchema>;

export const heySovraChannelInputSchema = z
  .object({
    channel: heySovraChannelSchema.optional(),
  })
  .optional();
export type HeySovraChannelInput = z.infer<typeof heySovraChannelInputSchema>;

export const heySovraSelectConversationInputSchema = z.object({
  conversationId: z.string().min(1).max(128),
  channel: heySovraChannelSchema.optional(),
});
export type HeySovraSelectConversationInput = z.infer<
  typeof heySovraSelectConversationInputSchema
>;

export const heySovraSetSettingsInputSchema = z.object({
  channel: heySovraChannelSchema.optional(),
  wakeWordEnabled: z.boolean().optional(),
  autoSpeakReplies: z.boolean().optional(),
  announceTaskCompletions: z.boolean().optional(),
  taskAnnouncementMode: heySovraTaskAnnouncementModeSchema.optional(),
  taskAnnouncementScope: heySovraTaskAnnouncementScopeSchema.optional(),
  atlasAccessEnabled: z.boolean().optional(),
  dispatchProvider: z.string().min(1).max(64).nullable().optional(),
  dispatchModel: z.string().min(1).max(128).nullable().optional(),
  dispatchEffort: z.string().min(1).max(32).nullable().optional(),
  dispatchPermissionMode: heySovraDispatchPermissionModeSchema.nullable().optional(),
  installBackgroundDaemon: z.boolean().optional(),
  mediaDuckOnWake: z.boolean().optional(),
  autoRelistenOnClarify: z.boolean().optional(),
  streamingTtsEnabled: z.boolean().optional(),
  speakerLockEnabled: z.boolean().optional(),
  speakerLockStrictness: heySovraSpeakerLockStrictnessSchema.optional(),
  modelId: z.string().min(1).max(128).optional(),
});
export type HeySovraSetSettingsInput = z.infer<typeof heySovraSetSettingsInputSchema>;

export const heySovraTriggerWakeInputSchema = z
  .object({
    source: z.enum(['desktop', 'tray', 'daemon', 'shortcut']).optional(),
    commandText: z.string().max(4000).optional(),
    phase: z.enum(['listening', 'command', 'cancelled']).optional(),
    daemonCapturing: z.boolean().optional(),
    /** Mac uyandırma servisinin ölçtüğü sinyal/gürültü oranı (dB); cihazlar arası hakemlikte kullanılır. */
    score: z.number().min(-60).max(120).optional(),
  })
  .optional();
export type HeySovraTriggerWakeInput = z.infer<typeof heySovraTriggerWakeInputSchema>;

export const heySovraSyncConversationSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().max(120),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  messages: z.array(heySovraMessageSchema).max(60),
});
export type HeySovraSyncConversation = z.infer<typeof heySovraSyncConversationSchema>;

export const heySovraSyncTrackedTaskSchema = z.object({
  conversationId: z.string().min(1).max(128),
  taskId: z.string().max(128),
  projectId: z.string().max(128),
  projectName: z.string().max(200),
  taskTitle: z.string().max(200),
  agentPrompt: z.string().max(4000),
  provider: z.string().max(64),
  channel: heySovraChannelSchema,
  heySovraConversationId: z.string().max(128),
  status: z.enum(['running', 'completed', 'error']),
  dispatchedAt: z.number().finite(),
  completedAt: z.number().finite().nullable(),
  lastAssistantText: z.string().max(6000).nullable(),
  announcedTurnKey: z.string().max(400).nullable().optional(),
});
export type HeySovraSyncTrackedTask = z.infer<typeof heySovraSyncTrackedTaskSchema>;

export const heySovraSyncSnapshotSchema = z.object({
  version: z.literal(1),
  hostName: z.string().min(1).max(128),
  updatedAt: z.number().finite().nonnegative(),
  activeConversationIds: z.object({
    desktop: z.string().max(128),
    mobile: z.string().max(128),
  }),
  conversations: z.object({
    desktop: z.array(heySovraSyncConversationSchema).max(30),
    mobile: z.array(heySovraSyncConversationSchema).max(30),
  }),
  trackedTasks: z.array(heySovraSyncTrackedTaskSchema).max(20),
  lastWakeAt: z
    .object({
      desktop: z.number().finite().nullable(),
      mobile: z.number().finite().nullable(),
    })
    .optional(),
});
export type HeySovraSyncSnapshot = z.infer<typeof heySovraSyncSnapshotSchema>;

export const heySovraClaimWakeInputSchema = z.object({
  channel: heySovraChannelSchema,
  source: heySovraWakeSourceSchema,
  leaseMs: z.number().int().min(1_000).max(60_000).optional(),
  /** Uyanmayı duyan cihaz (Mac / telefon / saat): aynı "Hey Sovra"yı en net duyan cevap verir. */
  device: z.enum(['mac', 'phone', 'watch']).optional(),
  /** Uyanma sesinin gürültüye oranı (dB); yüksek olan cihaz kazanır. */
  score: z.number().min(-60).max(120).optional(),
  /** Uyanma sözünün kısa kaydı (16 kHz mono PCM16): "yalnızca benim sesim" kontrolü için. */
  pcm16Base64: z.string().min(16).max(400_000).optional(),
  sampleRate: z.number().int().min(8000).max(48000).optional(),
});
export type HeySovraClaimWakeInput = z.infer<typeof heySovraClaimWakeInputSchema>;

export const heySovraClaimWakeOutputSchema = z.object({
  granted: z.boolean(),
  activeOwner: heySovraChannelSchema.nullable(),
  retryAfterMs: z.number().int().nonnegative(),
  /** Ses kilidi açık ve ses parmak izi var: cihaz komut sesini de göndermeli. */
  speakerLockEnabled: z.boolean().optional(),
  /** Uyanma sesi kayıtlı sahibin sesine benzemedi (TV / başka biri). */
  speakerRejected: z.boolean().optional(),
});
export type HeySovraClaimWakeOutput = z.infer<typeof heySovraClaimWakeOutputSchema>;

export const heySovraEnrollSpeakerInputSchema = z
  .object({
    seconds: z.number().int().min(8).max(40).optional(),
  })
  .optional();
export type HeySovraEnrollSpeakerInput = z.infer<typeof heySovraEnrollSpeakerInputSchema>;

export const heySovraEnrollSpeakerOutputSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  state: heySovraStateSchema,
});
export type HeySovraEnrollSpeakerOutput = z.infer<typeof heySovraEnrollSpeakerOutputSchema>;

export const heySovraVerifySpeakerInputSchema = z.object({
  pcm16Base64: z.string().min(16).max(2_400_000),
  sampleRate: z.number().int().min(8000).max(48000).optional(),
});
export type HeySovraVerifySpeakerInput = z.infer<typeof heySovraVerifySpeakerInputSchema>;

export const heySovraVerifySpeakerOutputSchema = z.object({
  /** Kapı kapalıysa ya da kontrol yapılamadıysa her zaman true döner (asistan susmasın). */
  verified: z.boolean(),
  checked: z.boolean(),
  score: z.number().nullable(),
});
export type HeySovraVerifySpeakerOutput = z.infer<typeof heySovraVerifySpeakerOutputSchema>;

export const heySovraSuppressDaemonInputSchema = z.object({
  ms: z.number().int().min(500).max(60_000),
});
export type HeySovraSuppressDaemonInput = z.infer<typeof heySovraSuppressDaemonInputSchema>;

export const heySovraSuppressDaemonOutputSchema = z.object({
  suppressedUntilMs: z.number().int().nonnegative(),
});
export type HeySovraSuppressDaemonOutput = z.infer<typeof heySovraSuppressDaemonOutputSchema>;

export const heySovraResolveConfirmationInputSchema = z.object({
  id: z.string().min(1).max(128),
  approved: z.boolean(),
  channel: heySovraChannelSchema.optional(),
});
export type HeySovraResolveConfirmationInput = z.infer<
  typeof heySovraResolveConfirmationInputSchema
>;

export const heySovraResolveAgentPermissionInputSchema = z.object({
  requestId: z.string().min(1).max(256),
  conversationId: z.string().min(1).max(256),
  approved: z.boolean(),
  channel: heySovraChannelSchema.optional(),
});
export type HeySovraResolveAgentPermissionInput = z.infer<
  typeof heySovraResolveAgentPermissionInputSchema
>;

export const heySovraContextCaptureOutputSchema = z.object({
  ok: z.boolean(),
  attachment: heySovraAttachmentSchema.optional(),
  error: z.string().optional(),
});
export type HeySovraContextCaptureOutput = z.infer<typeof heySovraContextCaptureOutputSchema>;

export const heySovraTranscribePartialInputSchema = z.object({
  pcmBase64: z.string().min(16).max(2_400_000),
  sampleRate: z.number().int().min(8000).max(48000).optional(),
  channel: heySovraChannelSchema.optional(),
});
export type HeySovraTranscribePartialInput = z.infer<typeof heySovraTranscribePartialInputSchema>;

export const heySovraTranscribePartialOutputSchema = z.object({
  text: z.string(),
});
export type HeySovraTranscribePartialOutput = z.infer<typeof heySovraTranscribePartialOutputSchema>;

export const heySovraVacuumLanCandidateSchema = z.object({
  ip: z.string(),
  did: z.string(),
  hostname: z.string().optional(),
  mac: z.string().optional(),
});

export const heySovraVacuumConfigSummarySchema = z.object({
  configured: z.boolean(),
  name: z.string().optional(),
  model: z.string().optional(),
  did: z.string().optional(),
  localIp: z.string().optional(),
  mac: z.string().optional(),
  hostname: z.string().optional(),
  protocol: z.enum(['miot', 'miio-legacy']).optional(),
  tokenPreview: z.string().optional(),
  supportsMop: z.boolean().optional(),
  supportsFan: z.boolean().optional(),
  lanCandidate: heySovraVacuumLanCandidateSchema.nullable().optional(),
});
export type HeySovraVacuumConfigSummary = z.infer<typeof heySovraVacuumConfigSummarySchema>;

export const heySovraVacuumDeviceSummarySchema = z.object({
  did: z.string(),
  name: z.string(),
  model: z.string(),
  localIp: z.string(),
  mac: z.string().optional(),
  server: z.string().optional(),
  isVacuum: z.boolean(),
});
export type HeySovraVacuumDeviceSummary = z.infer<typeof heySovraVacuumDeviceSummarySchema>;

export const heySovraVacuumQrStartOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    sessionId: z.string(),
    qrDataUrl: z.string(),
    loginUrl: z.string(),
    expiresAt: z.number(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
  }),
]);
export type HeySovraVacuumQrStartOutput = z.infer<typeof heySovraVacuumQrStartOutputSchema>;

export const heySovraVacuumQrPollInputSchema = z.object({
  sessionId: z.string().min(1).max(128),
});
export type HeySovraVacuumQrPollInput = z.infer<typeof heySovraVacuumQrPollInputSchema>;

export const heySovraVacuumQrPollOutputSchema = z.object({
  status: z.enum(['waiting', 'fetching_devices', 'completed', 'expired', 'error']),
  error: z.string().optional(),
  devices: z.array(heySovraVacuumDeviceSummarySchema).optional(),
  selected: heySovraVacuumConfigSummarySchema.optional(),
});
export type HeySovraVacuumQrPollOutput = z.infer<typeof heySovraVacuumQrPollOutputSchema>;

export const heySovraVacuumSaveManualInputSchema = z.object({
  ip: z.string().min(7).max(64),
  token: z.string().min(32).max(64),
  name: z.string().max(120).optional(),
  model: z.string().max(120).optional(),
});
export type HeySovraVacuumSaveManualInput = z.infer<typeof heySovraVacuumSaveManualInputSchema>;

export const heySovraVacuumActionInputSchema = z.object({
  action: z.enum([
    'start',
    'pause',
    'stop',
    'dock',
    'status',
    'battery',
    'set_fan',
    'set_mop',
    'locate',
    'inspect',
    'consumables',
    'history',
    'rooms',
    'clean_room',
    'set_volume',
    'set_repeat',
    'set_mop_route',
    'set_dnd',
  ]),
  fanLevel: z.enum(['quiet', 'standard', 'strong', 'turbo']).optional(),
  mopMode: z.enum(['sweep', 'mop', 'sweep_and_mop']).optional(),
  waterLevel: z.enum(['low', 'medium', 'high']).optional(),
  volume: z.number().int().min(0).max(10).optional(),
  enabled: z.boolean().optional(),
  mopRoute: z.enum(['s', 'y']).optional(),
  roomName: z.string().min(1).max(64).optional(),
  roomId: z.number().int().min(0).max(255).optional(),
  dndStartHour: z.number().int().min(0).max(23).optional(),
  dndStartMinute: z.number().int().min(0).max(59).optional(),
  dndEndHour: z.number().int().min(0).max(23).optional(),
  dndEndMinute: z.number().int().min(0).max(59).optional(),
});
export type HeySovraVacuumActionInput = z.infer<typeof heySovraVacuumActionInputSchema>;

export const heySovraVacuumActionOutputSchema = z.object({
  ok: z.boolean(),
  summary: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type HeySovraVacuumActionOutput = z.infer<typeof heySovraVacuumActionOutputSchema>;

export const heySovraSmartHomeProviderIdSchema = z.enum([
  'google_home',
  'xiaomi',
  'smart_life',
  'smartthings',
  'haier_hon',
  'beko_homewhiz',
  'icsee',
]);
export type HeySovraSmartHomeProviderId = z.infer<typeof heySovraSmartHomeProviderIdSchema>;

export const heySovraSmartHomeDeviceKindSchema = z.enum([
  'air_purifier',
  'cat_litter_box',
  'pet_feeder',
  'refrigerator',
  'washer',
  'dryer',
  'dishwasher',
  'other',
]);
export type HeySovraSmartHomeDeviceKind = z.infer<typeof heySovraSmartHomeDeviceKindSchema>;

export const heySovraSmartHomePublicDeviceSchema = z.object({
  id: z.string(),
  provider: heySovraSmartHomeProviderIdSchema,
  kind: heySovraSmartHomeDeviceKindSchema,
  name: z.string(),
  model: z.string().optional(),
  online: z.boolean().optional(),
});
export type HeySovraSmartHomePublicDevice = z.infer<typeof heySovraSmartHomePublicDeviceSchema>;

export const heySovraSmartHomeProviderStatusSchema = z.object({
  provider: heySovraSmartHomeProviderIdSchema,
  connected: z.boolean(),
  label: z.string(),
  accountHint: z.string().optional(),
  deviceCount: z.number().int().nonnegative(),
  updatedAt: z.number().optional(),
});
export type HeySovraSmartHomeProviderStatus = z.infer<typeof heySovraSmartHomeProviderStatusSchema>;

export const heySovraSmartHomePublicStateSchema = z.object({
  providers: z.array(heySovraSmartHomeProviderStatusSchema),
  devices: z.array(heySovraSmartHomePublicDeviceSchema),
});
export type HeySovraSmartHomePublicState = z.infer<typeof heySovraSmartHomePublicStateSchema>;

export const heySovraSmartHomeQrStartOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    sessionId: z.string(),
    qrDataUrl: z.string(),
    loginUrl: z.string().optional(),
    expiresAt: z.number(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
  }),
]);
export type HeySovraSmartHomeQrStartOutput = z.infer<typeof heySovraSmartHomeQrStartOutputSchema>;

export const heySovraSmartHomeStartSmartLifeQrInputSchema = z.object({
  userCode: z.string().min(4).max(64),
});
export type HeySovraSmartHomeStartSmartLifeQrInput = z.infer<
  typeof heySovraSmartHomeStartSmartLifeQrInputSchema
>;

export const heySovraSmartHomeQrPollInputSchema = z.object({
  sessionId: z.string().min(1).max(128),
});
export type HeySovraSmartHomeQrPollInput = z.infer<typeof heySovraSmartHomeQrPollInputSchema>;

export const heySovraSmartHomeQrPollOutputSchema = z.object({
  status: z.enum(['waiting', 'fetching_devices', 'completed', 'expired', 'error']),
  error: z.string().optional(),
  devices: z.array(heySovraSmartHomePublicDeviceSchema).optional(),
  state: heySovraSmartHomePublicStateSchema.optional(),
});
export type HeySovraSmartHomeQrPollOutput = z.infer<typeof heySovraSmartHomeQrPollOutputSchema>;

export const heySovraSmartHomeConnectResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  summary: z.string().optional(),
  state: heySovraSmartHomePublicStateSchema.optional(),
});
export type HeySovraSmartHomeConnectResult = z.infer<typeof heySovraSmartHomeConnectResultSchema>;

export const heySovraSmartHomeConnectSmartThingsInputSchema = z.object({
  useCli: z.literal(true).optional(),
  accessToken: z.string().min(8).max(4096).optional(),
  refreshToken: z.string().max(4096).optional(),
  clientId: z.string().max(256).optional(),
  clientSecret: z.string().max(256).optional(),
}).refine((input) => input.useCli
  ? !input.accessToken && !input.refreshToken && !input.clientId && !input.clientSecret
  : Boolean(input.accessToken));
export type HeySovraSmartHomeConnectSmartThingsInput = z.infer<
  typeof heySovraSmartHomeConnectSmartThingsInputSchema
>;

export const heySovraSmartHomeConnectHaierHonInputSchema = z.object({
  email: z.string().min(3).max(256),
  password: z.string().min(1).max(256),
});
export type HeySovraSmartHomeConnectHaierHonInput = z.infer<
  typeof heySovraSmartHomeConnectHaierHonInputSchema
>;

export const heySovraSmartHomeConnectBekoHomeWhizInputSchema = z.object({
  username: z.string().min(3).max(256),
  password: z.string().min(1).max(256),
});
export type HeySovraSmartHomeConnectBekoHomeWhizInput = z.infer<
  typeof heySovraSmartHomeConnectBekoHomeWhizInputSchema
>;

export const heySovraSmartHomeConfigureIcseeInputSchema = z.object({
  enabled: z.boolean(),
  name: z.string().max(120).optional(),
  localIp: z.string().max(64).optional(),
  appPackage: z.string().max(120).optional(),
});
export type HeySovraSmartHomeConfigureIcseeInput = z.infer<
  typeof heySovraSmartHomeConfigureIcseeInputSchema
>;

export const heySovraSmartHomeStartGoogleOAuthInputSchema = z.object({
  clientId: z.string().min(8).max(512),
  clientSecret: z.string().min(6).max(512),
  redirectPort: z.number().int().min(1025).max(65535).optional(),
});
export type HeySovraSmartHomeStartGoogleOAuthInput = z.infer<
  typeof heySovraSmartHomeStartGoogleOAuthInputSchema
>;

export const heySovraSmartHomeStartGoogleOAuthOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    sessionId: z.string(),
    authUrl: z.string(),
    redirectUri: z.string(),
    expiresAt: z.number(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
  }),
]);
export type HeySovraSmartHomeStartGoogleOAuthOutput = z.infer<
  typeof heySovraSmartHomeStartGoogleOAuthOutputSchema
>;

export const heySovraSmartHomeDisconnectProviderInputSchema = z.object({
  provider: heySovraSmartHomeProviderIdSchema,
});
export type HeySovraSmartHomeDisconnectProviderInput = z.infer<
  typeof heySovraSmartHomeDisconnectProviderInputSchema
>;

export const heySovraSmartHomeActionInputSchema = z.object({
  target: z.union([heySovraSmartHomeDeviceKindSchema, z.literal('all')]),
  action: z.enum([
    'status',
    'inspect',
    'history',
    'maintenance',
    'list_programs',
    'list_scenes',
    'trigger_scene',
    'turn_on',
    'turn_off',
    'start',
    'pause',
    'resume',
    'stop',
    'clean',
    'empty',
    'deodorize',
    'feed',
    'set_mode',
    'set_fan',
    'set_fan_level',
    'set_temperature',
    'rapid_cool_on',
    'rapid_cool_off',
    'rapid_freeze_on',
    'rapid_freeze_off',
    'set_child_lock',
    'set_display',
    'set_sound',
    'set_light',
    'set_auto_clean',
    'set_delay',
    'set_vacation_mode',
    'set_door_alarm',
    'set_energy_saving',
    'self_check',
    'reset_filter',
    'home_status',
  ]),
  mode: z.string().max(64).optional(),
  fanLevel: z.enum(['low', 'medium', 'high']).optional(),
  fanSpeed: z.number().int().min(0).max(14).optional(),
  portions: z.number().int().min(1).max(10).optional(),
  zone: z.enum(['fridge', 'freezer']).optional(),
  temperature: z.number().min(-30).max(95).optional(),
  deviceName: z.string().max(120).optional(),
  enabled: z.boolean().optional(),
  displayLevel: z.enum(['off', 'dim', 'bright']).optional(),
  lightLevel: z.enum(['low', 'medium', 'high']).optional(),
  lightSetting: z.enum(['interior', 'night', 'gradual']).optional(),
  delaySeconds: z.number().int().min(0).max(600).optional(),
  delayMinutes: z.number().int().min(0).max(1440).optional(),
  alarmSound: z.number().int().min(1).max(4).optional(),
  energyLevel: z.number().int().min(1).max(2).optional(),
  program: z.string().max(80).optional(),
  spinSpeed: z.number().int().min(0).max(1600).optional(),
  dryLevel: z.string().max(32).optional(),
  steam: z.boolean().optional(),
  antiCrease: z.boolean().optional(),
  sceneName: z.string().max(120).optional(),
});
export type HeySovraSmartHomeActionInput = z.infer<typeof heySovraSmartHomeActionInputSchema>;

export const heySovraContract = defineContract({
  getState: procedure({
    input: heySovraChannelInputSchema,
    output: heySovraStateSchema,
  }),
  sendMessage: procedure({
    input: heySovraSendMessageInputSchema,
    output: heySovraSendMessageOutputSchema,
  }),
  processVoiceClip: procedure({
    input: heySovraProcessVoiceClipInputSchema,
    output: heySovraProcessVoiceClipOutputSchema,
  }),
  transcribePartial: procedure({
    input: heySovraTranscribePartialInputSchema,
    output: heySovraTranscribePartialOutputSchema,
  }),
  clearHistory: procedure({
    input: heySovraChannelInputSchema,
    output: heySovraStateSchema,
  }),
  newConversation: procedure({
    input: heySovraChannelInputSchema,
    output: heySovraStateSchema,
  }),
  selectConversation: procedure({
    input: heySovraSelectConversationInputSchema,
    output: heySovraStateSchema,
  }),
  cancelListen: procedure({
    input: heySovraChannelInputSchema,
    output: heySovraStateSchema,
  }),
  clearError: procedure({
    input: heySovraChannelInputSchema,
    output: heySovraStateSchema,
  }),
  setSettings: procedure({
    input: heySovraSetSettingsInputSchema,
    output: heySovraStateSchema,
  }),
  triggerWake: procedure({
    input: heySovraTriggerWakeInputSchema,
    output: heySovraStateSchema,
  }),
  claimWake: procedure({
    input: heySovraClaimWakeInputSchema,
    output: heySovraClaimWakeOutputSchema,
  }),
  suppressDaemon: procedure({
    input: heySovraSuppressDaemonInputSchema,
    output: heySovraSuppressDaemonOutputSchema,
  }),
  enrollSpeaker: procedure({
    input: heySovraEnrollSpeakerInputSchema,
    output: heySovraEnrollSpeakerOutputSchema,
  }),
  clearSpeakerProfile: procedure({
    input: z.undefined().optional(),
    output: heySovraStateSchema,
  }),
  verifySpeaker: procedure({
    input: heySovraVerifySpeakerInputSchema,
    output: heySovraVerifySpeakerOutputSchema,
  }),
  getSyncSnapshot: procedure({
    input: z.undefined().optional(),
    output: heySovraSyncSnapshotSchema,
  }),
  mergeSyncSnapshot: procedure({
    input: heySovraSyncSnapshotSchema,
    output: heySovraSyncSnapshotSchema,
  }),
  resolveConfirmation: procedure({
    input: heySovraResolveConfirmationInputSchema,
    output: heySovraStateSchema,
  }),
  resolveAgentPermission: procedure({
    input: heySovraResolveAgentPermissionInputSchema,
    output: heySovraStateSchema,
  }),
  captureScreenContext: procedure({
    input: z.undefined().optional(),
    output: heySovraContextCaptureOutputSchema,
  }),
  readClipboardContext: procedure({
    input: z.undefined().optional(),
    output: heySovraContextCaptureOutputSchema,
  }),
  vacuumGetConfig: procedure({
    input: z.object({ scanLan: z.boolean().optional() }).optional(),
    output: heySovraVacuumConfigSummarySchema,
  }),
  vacuumStartQrPairing: procedure({
    input: z.undefined().optional(),
    output: heySovraVacuumQrStartOutputSchema,
  }),
  vacuumPollQrPairing: procedure({
    input: heySovraVacuumQrPollInputSchema,
    output: heySovraVacuumQrPollOutputSchema,
  }),
  vacuumSelectDevice: procedure({
    input: z.object({ did: z.string().min(1).max(64) }),
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      config: heySovraVacuumConfigSummarySchema.optional(),
    }),
  }),
  vacuumSaveManualConfig: procedure({
    input: heySovraVacuumSaveManualInputSchema,
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      config: heySovraVacuumConfigSummarySchema.optional(),
    }),
  }),
  vacuumClearConfig: procedure({
    input: z.undefined().optional(),
    output: heySovraVacuumConfigSummarySchema,
  }),
  vacuumAction: procedure({
    input: heySovraVacuumActionInputSchema,
    output: heySovraVacuumActionOutputSchema,
  }),
  smartHomeGetState: procedure({
    input: z.undefined().optional(),
    output: heySovraSmartHomePublicStateSchema,
  }),
  smartHomeStartXiaomiQr: procedure({
    input: z.undefined().optional(),
    output: heySovraSmartHomeQrStartOutputSchema,
  }),
  smartHomeStartSmartLifeQr: procedure({
    input: heySovraSmartHomeStartSmartLifeQrInputSchema,
    output: heySovraSmartHomeQrStartOutputSchema,
  }),
  smartHomePollQr: procedure({
    input: heySovraSmartHomeQrPollInputSchema,
    output: heySovraSmartHomeQrPollOutputSchema,
  }),
  smartHomeStartGoogleHomeOAuth: procedure({
    input: heySovraSmartHomeStartGoogleOAuthInputSchema,
    output: heySovraSmartHomeStartGoogleOAuthOutputSchema,
  }),
  smartHomePollGoogleHomeOAuth: procedure({
    input: heySovraSmartHomeQrPollInputSchema,
    output: heySovraSmartHomeQrPollOutputSchema,
  }),
  smartHomeConnectSmartThings: procedure({
    input: heySovraSmartHomeConnectSmartThingsInputSchema,
    output: heySovraSmartHomeConnectResultSchema,
  }),
  smartHomeConnectHaierHon: procedure({
    input: heySovraSmartHomeConnectHaierHonInputSchema,
    output: heySovraSmartHomeConnectResultSchema,
  }),
  smartHomeConnectBekoHomeWhiz: procedure({
    input: heySovraSmartHomeConnectBekoHomeWhizInputSchema,
    output: heySovraSmartHomeConnectResultSchema,
  }),
  smartHomeConfigureIcsee: procedure({
    input: heySovraSmartHomeConfigureIcseeInputSchema,
    output: heySovraSmartHomeConnectResultSchema,
  }),
  smartHomeDisconnectProvider: procedure({
    input: heySovraSmartHomeDisconnectProviderInputSchema,
    output: heySovraSmartHomePublicStateSchema,
  }),
  smartHomeAction: procedure({
    input: heySovraSmartHomeActionInputSchema,
    output: heySovraVacuumActionOutputSchema,
  }),
  events: eventStream({
    key: z.void(),
    event: heySovraEventSchema,
  }),
});

export type HeySovraContract = typeof heySovraContract;
