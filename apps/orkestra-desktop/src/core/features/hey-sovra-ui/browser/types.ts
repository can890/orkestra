export type HeySovraChannel = 'desktop' | 'mobile';

export type HeySovraTaskAnnouncementScope = 'hey-sovra' | 'all';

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
};

export type HeySovraConversationSummary = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  lastMessagePreview: string;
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
  taskAnnouncementScope: HeySovraTaskAnnouncementScope;
  atlasAccessEnabled: boolean;
  dispatchProvider: string | null;
  dispatchModel: string | null;
  dispatchEffort: string | null;
  dispatchPermissionMode: HeySovraDispatchPermissionMode | null;
  dispatchAgents: HeySovraDispatchAgentOption[];
  hotkey: string;
};

export type HeySovraSendMessageInput = {
  text: string;
  source: 'desktop';
  includeAudio?: boolean;
};

export type HeySovraSendMessageOutput = {
  message: HeySovraMessage;
  state: HeySovraState;
  sessionEnded?: boolean;
};

export type HeySovraProcessVoiceClipInput = {
  pcm16Base64: string;
  sampleRate: 16000;
  mode: 'command' | 'wake-check';
  source: 'desktop';
  includeAudio?: boolean;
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
};

export type HeySovraSetSettingsInput = {
  channel?: HeySovraChannel;
  wakeWordEnabled?: boolean;
  autoSpeakReplies?: boolean;
  announceTaskCompletions?: boolean;
  taskAnnouncementScope?: HeySovraTaskAnnouncementScope;
  atlasAccessEnabled?: boolean;
  dispatchProvider?: string | null;
  dispatchModel?: string | null;
  dispatchEffort?: string | null;
  dispatchPermissionMode?: HeySovraDispatchPermissionMode | null;
  installBackgroundDaemon?: boolean;
  modelId?: string;
};

export type HeySovraTriggerWakeInput = {
  source: 'desktop';
};

export type HeySovraEvent = {
  type: 'state' | 'wake' | 'reply' | 'task-dispatched' | 'audio';
  channel?: HeySovraChannel;
  state: HeySovraState;
  message?: HeySovraMessage;
  wakeSource?: string;
  autoListen?: boolean;
  daemonCapturing?: boolean;
  messageId?: string;
  audioBase64?: string;
  audioMimeType?: string;
  announcement?: boolean;
  announcementText?: string;
  sessionEnded?: boolean;
  overlayActive?: boolean;
  targetSurface?: 'dock' | 'overlay';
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
  taskAnnouncementScope: 'hey-sovra',
  atlasAccessEnabled: true,
  dispatchProvider: null,
  dispatchModel: null,
  dispatchEffort: null,
  dispatchPermissionMode: null,
  dispatchAgents: [],
  hotkey: '⌘⇧S',
};
