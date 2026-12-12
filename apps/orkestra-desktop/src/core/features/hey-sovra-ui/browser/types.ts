export type HeySovraChannel = 'desktop' | 'mobile';

export type HeySovraTaskAnnouncementScope = 'hey-sovra' | 'all';
export type HeySovraSpeakerLockStrictness = 'loose' | 'normal' | 'strict';

export type HeySovraTaskAnnouncementMode = 'voice-and-notification' | 'voice' | 'notification';

export type HeySovraDispatchPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypass';

export type HeySovraDispatchOption = {
  id: string;
  name: string;
};

export type HeySovraDispatchAgentOption = {
  id: string;
  name: string;
  models: HeySovraDispatchOption[];
  efforts: HeySovraDispatchOption[];
};

export type HeySovraDockEdge = 'right' | 'left' | 'top' | 'bottom';

export type HeySovraDockPosition = {
  edge: HeySovraDockEdge;
  ratio: number;
  /** Pencere içi serbest yatay merkez oranı (0..1). */
  xRatio?: number;
  /** Pencere içi serbest dikey merkez oranı (0..1). */
  yRatio?: number;
};

export type HeySovraSource = 'desktop' | 'mobile' | 'wake-mac' | 'wake-mobile';

export type HeySovraIntent =
  | 'chat'
  | 'dispatch_project_task'
  | 'status'
  | 'clarify'
  | 'end_conversation';

export type HeySovraListeningState =
  | 'off'
  | 'idle'
  | 'listening'
  | 'wake-detected'
  | 'thinking'
  | 'speaking'
  | 'error';

export type HeySovraDispatchedTask = {
  projectId: string;
  projectName: string;
  taskId: string;
  conversationId: string;
  taskTitle: string;
  agentPrompt: string;
  provider: string;
  model?: string;
  effort?: string;
  permissionMode?: HeySovraDispatchPermissionMode;
};

export type HeySovraMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  source: HeySovraSource;
  intent?: HeySovraIntent;
  dispatchedTask?: HeySovraDispatchedTask;
  audioBase64?: string;
  audioMimeType?: string;
  turnId?: string;
};

export type HeySovraConversationSummary = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  lastMessagePreview: string;
};

export type HeySovraAttachmentKind = 'screenshot' | 'image' | 'clipboard';

export type HeySovraAttachment = {
  kind: HeySovraAttachmentKind;
  mimeType: string;
  dataBase64?: string;
  text?: string;
  label?: string;
};

export type HeySovraPendingConfirmation = {
  id: string;
  actionType: string;
  summary: string;
  createdAt: number;
  expiresAt: number;
};

export type HeySovraPendingPermission = {
  requestId: string;
  conversationId: string;
  projectName: string;
  title: string;
  detail?: string;
  createdAt: number;
};

export type HeySovraClientActionType =
  | 'open_app'
  | 'dial_contact'
  | 'set_alarm'
  | 'set_timer'
  | 'navigate'
  | 'device_control'
  | 'read_notifications';

export type HeySovraClientAction = {
  type: HeySovraClientActionType;
  params: Record<string, string | number | boolean>;
};

export type HeySovraResolveConfirmationInput = {
  id: string;
  approved: boolean;
  channel?: HeySovraChannel;
};

export type HeySovraResolveAgentPermissionInput = {
  requestId: string;
  conversationId: string;
  approved: boolean;
  channel?: HeySovraChannel;
};

export type HeySovraContextCaptureOutput = {
  ok: boolean;
  attachment?: HeySovraAttachment;
  error?: string;
};

export type HeySovraVacuumLanCandidate = {
  ip: string;
  did: string;
  hostname?: string;
  mac?: string;
};

export type HeySovraVacuumConfigSummary = {
  configured: boolean;
  name?: string;
  model?: string;
  did?: string;
  localIp?: string;
  mac?: string;
  hostname?: string;
  protocol?: 'miot' | 'miio-legacy';
  tokenPreview?: string;
  supportsMop?: boolean;
  supportsFan?: boolean;
  lanCandidate?: HeySovraVacuumLanCandidate | null;
};

export type HeySovraVacuumDeviceSummary = {
  did: string;
  name: string;
  model: string;
  localIp: string;
  mac?: string;
  server?: string;
  isVacuum: boolean;
};

export type HeySovraVacuumQrStartOutput =
  | {
      ok: true;
      sessionId: string;
      qrDataUrl: string;
      loginUrl: string;
      expiresAt: number;
    }
  | {
      ok: false;
      error: string;
    };

export type HeySovraVacuumQrPollOutput = {
  status: 'waiting' | 'fetching_devices' | 'completed' | 'expired' | 'error';
  error?: string;
  devices?: HeySovraVacuumDeviceSummary[];
  selected?: HeySovraVacuumConfigSummary;
};

export type HeySovraVacuumActionInput = {
  action:
    | 'start'
    | 'pause'
    | 'stop'
    | 'dock'
    | 'status'
    | 'battery'
    | 'set_fan'
    | 'set_mop'
    | 'locate'
    | 'inspect'
    | 'consumables'
    | 'history'
    | 'rooms'
    | 'clean_room'
    | 'set_volume'
    | 'set_repeat'
    | 'set_mop_route'
    | 'set_dnd';
  fanLevel?: 'quiet' | 'standard' | 'strong' | 'turbo';
  mopMode?: 'sweep' | 'mop' | 'sweep_and_mop';
  waterLevel?: 'low' | 'medium' | 'high';
  volume?: number;
  enabled?: boolean;
  mopRoute?: 's' | 'y';
  roomName?: string;
  roomId?: number;
  dndStartHour?: number;
  dndStartMinute?: number;
  dndEndHour?: number;
  dndEndMinute?: number;
};

export type HeySovraVacuumActionOutput = {
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
};

export type HeySovraSmartHomeProviderId =
  | 'google_home'
  | 'xiaomi'
  | 'smart_life'
  | 'smartthings'
  | 'haier_hon'
  | 'beko_homewhiz'
  | 'icsee';

export type HeySovraSmartHomeStartGoogleOAuthOutput =
  | {
      ok: true;
      sessionId: string;
      authUrl: string;
      redirectUri: string;
      expiresAt: number;
    }
  | {
      ok: false;
      error: string;
    };

export type HeySovraSmartHomeDeviceKind =
  | 'air_purifier'
  | 'cat_litter_box'
  | 'pet_feeder'
  | 'refrigerator'
  | 'washer'
  | 'dryer'
  | 'dishwasher'
  | 'other';

export type HeySovraSmartHomePublicDevice = {
  id: string;
  provider: HeySovraSmartHomeProviderId;
  kind: HeySovraSmartHomeDeviceKind;
  name: string;
  model?: string;
  online?: boolean;
};

export type HeySovraSmartHomeProviderStatus = {
  provider: HeySovraSmartHomeProviderId;
  connected: boolean;
  label: string;
  accountHint?: string;
  deviceCount: number;
  updatedAt?: number;
};

export type HeySovraSmartHomePublicState = {
  providers: HeySovraSmartHomeProviderStatus[];
  devices: HeySovraSmartHomePublicDevice[];
};

export type HeySovraSmartHomeQrStartOutput =
  | {
      ok: true;
      sessionId: string;
      qrDataUrl: string;
      loginUrl?: string;
      expiresAt: number;
    }
  | {
      ok: false;
      error: string;
    };

export type HeySovraSmartHomeQrPollOutput = {
  status: 'waiting' | 'fetching_devices' | 'completed' | 'expired' | 'error';
  error?: string;
  devices?: HeySovraSmartHomePublicDevice[];
  state?: HeySovraSmartHomePublicState;
};

export type HeySovraSmartHomeConnectResult = {
  ok: boolean;
  error?: string;
  summary?: string;
  state?: HeySovraSmartHomePublicState;
};

export type HeySovraSmartHomeActionInput = {
  target: HeySovraSmartHomeDeviceKind | 'all';
  action:
    | 'status'
    | 'inspect'
    | 'history'
    | 'maintenance'
    | 'list_programs'
    | 'list_scenes'
    | 'trigger_scene'
    | 'turn_on'
    | 'turn_off'
    | 'start'
    | 'pause'
    | 'resume'
    | 'stop'
    | 'clean'
    | 'empty'
    | 'deodorize'
    | 'feed'
    | 'set_mode'
    | 'set_fan'
    | 'set_fan_level'
    | 'set_temperature'
    | 'rapid_cool_on'
    | 'rapid_cool_off'
    | 'rapid_freeze_on'
    | 'rapid_freeze_off'
    | 'set_child_lock'
    | 'set_display'
    | 'set_sound'
    | 'set_light'
    | 'set_auto_clean'
    | 'set_delay'
    | 'set_vacation_mode'
    | 'set_door_alarm'
    | 'set_energy_saving'
    | 'self_check'
    | 'reset_filter'
    | 'home_status';
  mode?: string;
  fanLevel?: 'low' | 'medium' | 'high';
  fanSpeed?: number;
  portions?: number;
  zone?: 'fridge' | 'freezer';
  temperature?: number;
  deviceName?: string;
  enabled?: boolean;
  displayLevel?: 'off' | 'dim' | 'bright';
  lightLevel?: 'low' | 'medium' | 'high';
  lightSetting?: 'interior' | 'night' | 'gradual';
  delaySeconds?: number;
  delayMinutes?: number;
  alarmSound?: number;
  energyLevel?: number;
  program?: string;
  spinSpeed?: number;
  dryLevel?: string;
  steam?: boolean;
  antiCrease?: boolean;
  sceneName?: string;
};

export type HeySovraState = {
  channel?: HeySovraChannel;
  activeConversationId?: string;
  conversations?: HeySovraConversationSummary[];
  messages: HeySovraMessage[];
  busy: boolean;
  wakeWordEnabled: boolean;
  backgroundDaemonInstalled: boolean;
  backgroundDaemonRunning: boolean;
  listeningState: HeySovraListeningState;
  lastWakeAt: number | null;
  lastError: string | null;
  modelId: string;
  autoSpeakReplies: boolean;
  announceTaskCompletions: boolean;
  taskAnnouncementMode?: HeySovraTaskAnnouncementMode;
  taskAnnouncementScope: HeySovraTaskAnnouncementScope;
  atlasAccessEnabled: boolean;
  dispatchProvider: string | null;
  dispatchModel: string | null;
  dispatchEffort: string | null;
  dispatchPermissionMode: HeySovraDispatchPermissionMode | null;
  dispatchAgents: HeySovraDispatchAgentOption[];
  hotkey: string;
  hostName?: string;
  mediaDuckOnWake?: boolean;
  autoRelistenOnClarify?: boolean;
  streamingTtsEnabled?: boolean;
  /** "Yalnızca benim sesim": yalnız kayıtlı ses parmak izine benzeyen sese cevap verilir. */
  speakerLockEnabled?: boolean;
  speakerLockStrictness?: HeySovraSpeakerLockStrictness;
  speakerEnrolled?: boolean;
  pendingConfirmation?: HeySovraPendingConfirmation | null;
  pendingPermissions?: HeySovraPendingPermission[];
};

export type HeySovraSendMessageInput = {
  text: string;
  source: 'desktop';
  includeAudio?: boolean;
  includeInlineAudio?: boolean;
  attachments?: HeySovraAttachment[];
};

export type HeySovraSendMessageOutput = {
  message: HeySovraMessage;
  state: HeySovraState;
  sessionEnded?: boolean;
  conversationEnded?: boolean;
  autoRelisten?: boolean;
  clientAction?: HeySovraClientAction | null;
};

export type HeySovraProcessVoiceClipInput = {
  pcm16Base64: string;
  sampleRate: 16000;
  mode: 'command' | 'wake-check';
  source: 'desktop';
  includeAudio?: boolean;
  attachments?: HeySovraAttachment[];
};

export type HeySovraProcessVoiceClipOutput = {
  transcript: string;
  wakeDetected: boolean;
  commandText: string;
  reply?: HeySovraMessage;
  audioBase64?: string;
  audioMimeType?: string;
  state: HeySovraState;
  sessionEnded?: boolean;
  conversationEnded?: boolean;
  autoRelisten?: boolean;
  clientAction?: HeySovraClientAction | null;
};

export type HeySovraTranscribePartialInput = {
  pcmBase64: string;
  sampleRate?: number;
  channel?: HeySovraChannel;
};

export type HeySovraTranscribePartialOutput = {
  text: string;
};

export type HeySovraSetSettingsInput = {
  channel?: HeySovraChannel;
  wakeWordEnabled?: boolean;
  autoSpeakReplies?: boolean;
  announceTaskCompletions?: boolean;
  taskAnnouncementMode?: HeySovraTaskAnnouncementMode;
  taskAnnouncementScope?: HeySovraTaskAnnouncementScope;
  atlasAccessEnabled?: boolean;
  dispatchProvider?: string | null;
  dispatchModel?: string | null;
  dispatchEffort?: string | null;
  dispatchPermissionMode?: HeySovraDispatchPermissionMode | null;
  installBackgroundDaemon?: boolean;
  mediaDuckOnWake?: boolean;
  autoRelistenOnClarify?: boolean;
  streamingTtsEnabled?: boolean;
  speakerLockEnabled?: boolean;
  speakerLockStrictness?: HeySovraSpeakerLockStrictness;
  modelId?: string;
};

export type HeySovraTriggerWakeInput = {
  source: 'desktop';
};

export type HeySovraEvent = {
  type: 'state' | 'wake' | 'reply' | 'reply-delta' | 'task-dispatched' | 'audio';
  channel?: HeySovraChannel;
  state?: HeySovraState;
  text?: string;
  message?: HeySovraMessage;
  wakeSource?: string;
  autoListen?: boolean;
  daemonCapturing?: boolean;
  messageId?: string;
  turnId?: string;
  audioBase64?: string;
  audioMimeType?: string;
  chunkIndex?: number;
  chunkCount?: number;
  isFinalChunk?: boolean;
  autoRelisten?: boolean;
  announcement?: boolean;
  announcementText?: string;
  taskStatus?: 'completed' | 'error';
  dispatchedTask?: HeySovraDispatchedTask;
  sessionEnded?: boolean;
  conversationEnded?: boolean;
  overlayActive?: boolean;
  targetSurface?: 'dock' | 'overlay';
  clientAction?: HeySovraClientAction | null;
};

export const DEFAULT_HEY_SOVRA_STATE: HeySovraState = {
  channel: 'desktop',
  conversations: [],
  messages: [],
  busy: false,
  wakeWordEnabled: false,
  backgroundDaemonInstalled: false,
  backgroundDaemonRunning: false,
  listeningState: 'idle',
  lastWakeAt: null,
  lastError: null,
  modelId: 'hydrogen',
  autoSpeakReplies: true,
  announceTaskCompletions: true,
  taskAnnouncementMode: 'voice-and-notification',
  taskAnnouncementScope: 'hey-sovra',
  atlasAccessEnabled: true,
  dispatchProvider: null,
  dispatchModel: null,
  dispatchEffort: null,
  dispatchPermissionMode: null,
  dispatchAgents: [],
  hotkey: '⌘⇧S',
  mediaDuckOnWake: true,
  autoRelistenOnClarify: true,
  streamingTtsEnabled: true,
  speakerLockEnabled: false,
  speakerLockStrictness: 'normal',
  speakerEnrolled: false,
  pendingConfirmation: null,
  pendingPermissions: [],
};
