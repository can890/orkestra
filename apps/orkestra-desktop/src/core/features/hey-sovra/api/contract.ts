import { defineContract, eventStream, procedure } from '@orkestra/wire/rpc';
import { z } from 'zod';

/** Hey Sovra sesli ve yazılı mini asistan alanının Wire sözleşmesi. */
export const heySovraDomain = 'heySovra' as const;

export const DEFAULT_HEY_SOVRA_MODEL_ID = 'gemini-4-hydrogen-low' as const;
export const DEFAULT_HEY_SOVRA_HOTKEY = 'CommandOrControl+Shift+S' as const;
export const HEY_SOVRA_CONVERSATION_TTL_MS = 24 * 60 * 60 * 1000;
export const HEY_SOVRA_INACTIVITY_RESET_MS = 60 * 60 * 1000;
export const SUPPORTED_HEY_SOVRA_MODELS = [
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
] as const;

export const heySovraChannelSchema = z.enum(['desktop', 'mobile']);
export type HeySovraChannel = z.infer<typeof heySovraChannelSchema>;

export const heySovraTaskAnnouncementScopeSchema = z.enum(['hey-sovra', 'all']);
export type HeySovraTaskAnnouncementScope = z.infer<typeof heySovraTaskAnnouncementScopeSchema>;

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
  'status',
  'clarify',
  'end_conversation',
]);
export type HeySovraIntent = z.infer<typeof heySovraIntentSchema>;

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
});
export type HeySovraDispatchedTask = z.infer<typeof heySovraDispatchedTaskSchema>;

export const heySovraMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  createdAt: z.number(),
  source: heySovraSourceSchema,
  intent: heySovraIntentSchema.optional(),
  dispatchedTask: heySovraDispatchedTaskSchema.optional(),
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
  taskAnnouncementScope: heySovraTaskAnnouncementScopeSchema,
  atlasAccessEnabled: z.boolean(),
  dispatchProvider: z.string().nullable(),
  dispatchModel: z.string().nullable(),
  dispatchEffort: z.string().nullable(),
  dispatchPermissionMode: heySovraDispatchPermissionModeSchema.nullable(),
  dispatchAgents: z.array(heySovraDispatchAgentOptionSchema),
  hotkey: z.string(),
});
export type HeySovraState = z.infer<typeof heySovraStateSchema>;

export const heySovraEventSchema = z.object({
  type: z.enum(['state', 'wake', 'reply', 'task-dispatched', 'audio']),
  channel: heySovraChannelSchema,
  state: heySovraStateSchema,
  message: heySovraMessageSchema.optional(),
  wakeSource: heySovraWakeSourceSchema.optional(),
  autoListen: z.boolean().optional(),
  daemonCapturing: z.boolean().optional(),
  messageId: z.string().optional(),
  audioBase64: z.string().optional(),
  audioMimeType: z.string().optional(),
  announcement: z.boolean().optional(),
  announcementText: z.string().optional(),
  sessionEnded: z.boolean().optional(),
  overlayActive: z.boolean().optional(),
  targetSurface: z.enum(['dock', 'overlay']).optional(),
});
export type HeySovraEvent = z.infer<typeof heySovraEventSchema>;

export const heySovraSendMessageInputSchema = z.object({
  text: z.string().min(1).max(4000),
  source: heySovraSourceSchema.optional(),
  includeAudio: z.boolean().optional(),
  preferredProvider: z.string().min(1).max(64).optional(),
});
export type HeySovraSendMessageInput = z.infer<typeof heySovraSendMessageInputSchema>;

export const heySovraSendMessageOutputSchema = z.object({
  message: heySovraMessageSchema,
  state: heySovraStateSchema,
  sessionEnded: z.boolean().optional(),
});
export type HeySovraSendMessageOutput = z.infer<typeof heySovraSendMessageOutputSchema>;

export const heySovraProcessVoiceClipInputSchema = z.object({
  pcm16Base64: z.string().min(16).max(2_400_000),
  sampleRate: z.number().int().min(8000).max(48000).optional(),
  mode: z.enum(['wake-check', 'command']),
  source: heySovraSourceSchema,
  includeAudio: z.boolean().optional(),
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
  taskAnnouncementScope: heySovraTaskAnnouncementScopeSchema.optional(),
  atlasAccessEnabled: z.boolean().optional(),
  dispatchProvider: z.string().min(1).max(64).nullable().optional(),
  dispatchModel: z.string().min(1).max(128).nullable().optional(),
  dispatchEffort: z.string().min(1).max(32).nullable().optional(),
  dispatchPermissionMode: heySovraDispatchPermissionModeSchema.nullable().optional(),
  installBackgroundDaemon: z.boolean().optional(),
  modelId: z.string().min(1).max(128).optional(),
});
export type HeySovraSetSettingsInput = z.infer<typeof heySovraSetSettingsInputSchema>;

export const heySovraTriggerWakeInputSchema = z
  .object({
    source: z.enum(['desktop', 'tray', 'daemon', 'shortcut']).optional(),
    commandText: z.string().max(4000).optional(),
    phase: z.enum(['listening', 'command', 'cancelled']).optional(),
    daemonCapturing: z.boolean().optional(),
  })
  .optional();
export type HeySovraTriggerWakeInput = z.infer<typeof heySovraTriggerWakeInputSchema>;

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
  setSettings: procedure({
    input: heySovraSetSettingsInputSchema,
    output: heySovraStateSchema,
  }),
  triggerWake: procedure({
    input: heySovraTriggerWakeInputSchema,
    output: heySovraStateSchema,
  }),
  events: eventStream({
    key: z.void(),
    event: heySovraEventSchema,
  }),
});

export type HeySovraContract = typeof heySovraContract;
