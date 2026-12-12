import { nativeHostsFromRecords } from './agent-notifications/host-sync';
import type { PairingRecord } from './pairing-store';
import { unwrapResult } from './wire-client';

export const HEY_SOVRA_EVENTS_TOPIC = 'heySovra.events';
export const HEY_SOVRA_MAX_PCM_BASE64 = 2_400_000;
export const HEY_SOVRA_SAMPLE_RATE = 16_000;

export type HeySovraConnection = {
  call(path: string, input: unknown, options?: { timeoutMs?: number }): Promise<unknown>;
  attach(
    topic: string,
    push: (update: { delta?: unknown }) => void,
    options?: { onReattach?: () => void }
  ): Promise<() => void>;
};

export type HeySovraDispatchedTask = {
  projectId: string;
  projectName: string;
  taskId: string;
  taskTitle: string;
  conversationId: string;
  providerId: string;
  promptText: string;
};

export type HeySovraMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  source?: string;
  intent?: string;
  audioBase64?: string;
  audioMimeType?: string;
  dispatchedTask?: HeySovraDispatchedTask | null;
  clientAction?: HeySovraClientAction | null;
};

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

export type HeySovraTaskAnnouncementMode = 'voice-and-notification' | 'voice' | 'notification';

export type HeySovraSettings = {
  wakeWordEnabled: boolean;
  autoSpeakReplies: boolean;
  announceTaskCompletions: boolean;
  taskAnnouncementMode?: HeySovraTaskAnnouncementMode;
  atlasAccessEnabled: boolean;
  autoRelistenOnClarify?: boolean;
  streamingTtsEnabled?: boolean;
  dispatchProvider: string | null;
  dispatchModel: string | null;
  dispatchEffort: string | null;
  dispatchPermissionMode: HeySovraDispatchPermissionMode | null;
  modelId: string;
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

export type HeySovraClientActionResult = {
  ok: boolean;
  actionType: string;
  message: string;
  needsPermission?: boolean;
  settingsTarget?: string;
};

export type HeySovraContextCaptureResult = {
  ok: boolean;
  attachment?: HeySovraAttachment;
  error?: string;
  needsAccessibility?: boolean;
};

export type HeySovraState = {
  messages: HeySovraMessage[];
  settings: HeySovraSettings;
  busy: boolean;
  modelLabel: string;
  activeConversationId?: string;
  conversations: HeySovraConversationSummary[];
  dispatchAgents: HeySovraDispatchAgentOption[];
  pendingConfirmation?: HeySovraPendingConfirmation | null;
  pendingPermissions?: HeySovraPendingPermission[];
};

export type HeySovraSendResult = {
  message: HeySovraMessage | null;
  state: HeySovraState;
  sessionEnded?: boolean;
  autoRelisten?: boolean;
  clientAction?: HeySovraClientAction | null;
};

export type HeySovraChannel = 'desktop' | 'mobile';

export type HeySovraVoiceClipResult = {
  transcript: string;
  wakeDetected: boolean;
  commandText: string;
  reply?: string;
  replyMessageId?: string;
  audioBase64?: string;
  audioMimeType?: string;
  state: HeySovraState;
  sessionEnded?: boolean;
  autoRelisten?: boolean;
  clientAction?: HeySovraClientAction | null;
};

export type HeySovraEvent = {
  type: 'state' | 'wake' | 'reply' | 'reply-delta' | 'task-dispatched' | 'audio';
  channel?: HeySovraChannel;
  state?: HeySovraState;
  message?: HeySovraMessage | null;
  messageId?: string;
  turnId?: string;
  text?: string;
  overlayActive?: boolean;
  durationMs?: number;
  chunkIndex?: number;
  chunkCount?: number;
  isFinalChunk?: boolean;
  autoRelisten?: boolean;
  audioBase64?: string;
  audioMimeType?: string;
  announcement?: boolean;
  announcementText?: string;
  taskStatus?: 'completed' | 'error';
  dispatchedTask?: HeySovraDispatchedTask;
  wakeSource?: string;
  autoListen?: boolean;
  sessionEnded?: boolean;
  clientAction?: HeySovraClientAction | null;
};

export type HeySovraNativeInAppStartResult = {
  ok: boolean;
  pendingPermission?: boolean;
  error?: string;
};

export type HeySovraNativeInAppEvent =
  | { type: 'inapp-started'; mode?: string }
  | { type: 'inapp-level'; level: number }
  | { type: 'inapp-partial'; text: string }
  | { type: 'inapp-final'; text: string }
  | { type: 'inapp-captured'; pcm16Base64: string; sampleRate: number; durationMs: number }
  | { type: 'inapp-empty'; message: string }
  | { type: 'inapp-cancelled' }
  | { type: 'inapp-error'; error: string };

export type HeySovraNativeState =
  | 'off'
  | 'listening'
  | 'wake'
  | 'thinking'
  | 'speaking'
  | 'offline'
  | 'unsupported'
  | 'error';

export type HeySovraNativeStatus = {
  supported: boolean;
  enabled: boolean;
  running: boolean;
  hasMicPermission: boolean;
  hasOverlayPermission?: boolean;
  hasNotificationListenerAccess?: boolean;
  hasAccessibilityAccess?: boolean;
  ignoringBatteryOptimizations: boolean;
  speakWhenLocked: boolean;
  headsetTriggerEnabled?: boolean;
  localWakeOnlyEnabled?: boolean;
  onDeviceWakeAvailable?: boolean;
  pendingOfflineNotesCount?: number;
  quickSettingsTileSupported?: boolean;
  state: HeySovraNativeState;
  lastTranscript: string;
  lastReply: string;
  lastError: string;
  lastConversationId: string;
  lastHostId: string;
  activeHostId?: string;
  activeHostName?: string;
};

export type HeySovraPendingOpen = {
  open: boolean;
  autoStart: boolean;
  conversationId: string;
  hostId: string;
  token?: number;
};

type HeySovraNativeBridgeApi = {
  getStatusJson?: () => string;
  setEnabled?: (enabled: boolean) => string;
  setSpeakWhenLocked?: (enabled: boolean) => string;
  setHeadsetTriggerEnabled?: (enabled: boolean) => string;
  setLocalWakeOnlyEnabled?: (enabled: boolean) => string;
  syncHosts?: (hostsJson: string) => boolean;
  setPreferredHostId?: (hostId: string) => void;
  suppressMicFor?: (durationMs: number) => void;
  requestBatteryOptimizationExemption?: () => boolean;
  requestOverlayPermission?: () => boolean;
  openDefaultAssistantSettings?: () => boolean;
  openNotificationListenerSettings?: () => boolean;
  openAccessibilitySettings?: () => boolean;
  triggerListen?: () => boolean;
  startInAppListen?: () => string;
  stopInAppListen?: () => void;
  cancelInAppListen?: () => void;
  executeClientAction?: (actionJson: string) => string;
  captureScreenAsync?: (requestId: string) => void;
  readClipboardJson?: () => string;
  speakText?: (text: string) => boolean;
  stopSpeaking?: () => void;
  consumePendingOpen?: () => string;
};

declare global {
  interface Window {
    SovraHeySovra?: HeySovraNativeBridgeApi;
    __sovraHeySovraEvent?: (payload: unknown) => void;
  }
}

export const EMPTY_HEY_SOVRA_STATE: HeySovraState = {
  messages: [],
  settings: {
    wakeWordEnabled: false,
    autoSpeakReplies: true,
    announceTaskCompletions: true,
    taskAnnouncementMode: 'voice-and-notification',
    atlasAccessEnabled: true,
    autoRelistenOnClarify: true,
    streamingTtsEnabled: true,
    dispatchProvider: null,
    dispatchModel: null,
    dispatchEffort: null,
    dispatchPermissionMode: null,
    modelId: 'gemini-4-hydrogen-low',
  },
  busy: false,
  modelLabel: 'Hydrogen',
  conversations: [],
  dispatchAgents: [],
  pendingConfirmation: null,
  pendingPermissions: [],
};

export const UNSUPPORTED_HEY_SOVRA_NATIVE: HeySovraNativeStatus = {
  supported: false,
  enabled: false,
  running: false,
  hasMicPermission: false,
  hasOverlayPermission: true,
  ignoringBatteryOptimizations: true,
  speakWhenLocked: true,
  state: 'off',
  lastTranscript: '',
  lastReply: '',
  lastError: '',
  lastConversationId: '',
  lastHostId: '',
};

const KNOWN_NATIVE_STATES: ReadonlySet<string> = new Set([
  'off',
  'listening',
  'wake',
  'thinking',
  'speaking',
  'offline',
  'unsupported',
  'error',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function normalizeDispatchedTask(raw: unknown): HeySovraDispatchedTask | null {
  if (!isRecord(raw)) return null;
  const conversationId = asString(raw['conversationId']);
  const projectName = asString(raw['projectName']);
  const taskTitle = asString(raw['taskTitle'] ?? raw['title'] ?? raw['taskName']);
  const promptText = asString(
    raw['agentPrompt'] ?? raw['promptText'] ?? raw['prompt'] ?? raw['forwardedPrompt'] ?? raw['instruction']
  );
  if (!conversationId && !projectName && !taskTitle) return null;
  return {
    projectId: asString(raw['projectId']),
    projectName,
    taskId: asString(raw['taskId']),
    taskTitle,
    conversationId,
    providerId: asString(raw['providerId'] ?? raw['provider']),
    promptText,
  };
}

export function normalizeHeySovraMessage(raw: unknown): HeySovraMessage | null {
  if (!isRecord(raw)) return null;
  const text = asString(raw['text'] ?? raw['content']).trim();
  const roleRaw = asString(raw['role']);
  const role: 'user' | 'assistant' = roleRaw === 'user' ? 'user' : 'assistant';
  const dispatchedTask = normalizeDispatchedTask(
    raw['dispatchedTask'] ?? raw['taskDispatch'] ?? raw['action']
  );
  const clientAction = normalizeHeySovraClientAction(raw['clientAction']);
  if (!text && !dispatchedTask && !clientAction) return null;
  const id =
    asString(raw['id']) || `hs_${asNumber(raw['createdAt'] ?? raw['timestamp'], Date.now())}_${role}`;
  const audioBase64 = asString(raw['audioBase64']);
  const audioMimeType = asString(raw['audioMimeType']);
  const source = asString(raw['source']);
  const intent = asString(raw['intent']);
  return {
    id,
    role,
    text,
    createdAt: asNumber(raw['createdAt'] ?? raw['timestamp'], Date.now()),
    ...(source ? { source } : {}),
    ...(intent ? { intent } : {}),
    ...(audioBase64 ? { audioBase64 } : {}),
    ...(audioMimeType ? { audioMimeType } : {}),
    ...(dispatchedTask ? { dispatchedTask } : {}),
    ...(clientAction ? { clientAction } : {}),
  };
}

export function normalizeHeySovraConversationSummary(
  raw: unknown
): HeySovraConversationSummary | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw['id']).trim();
  if (!id) return null;
  const createdAt = asNumber(raw['createdAt'], Date.now());
  const updatedAt = asNumber(raw['updatedAt'], createdAt);
  const title = asString(raw['title']).trim() || 'Konuşma';
  const messageCount = Math.max(0, Math.floor(asNumber(raw['messageCount'], 0)));
  const lastMessagePreview = asString(raw['lastMessagePreview']).trim();
  return {
    id,
    title,
    createdAt,
    updatedAt,
    messageCount,
    lastMessagePreview,
  };
}

function asOptionalNullableString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

const KNOWN_DISPATCH_PERMISSION_MODES: ReadonlySet<string> = new Set([
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypass',
]);

function normalizeDispatchPermissionMode(raw: unknown): HeySovraDispatchPermissionMode | null {
  if (typeof raw !== 'string') return null;
  return KNOWN_DISPATCH_PERMISSION_MODES.has(raw) ? (raw as HeySovraDispatchPermissionMode) : null;
}

function normalizeDispatchOptions(raw: unknown): HeySovraDispatchOption[] {
  if (!Array.isArray(raw)) return [];
  const options: HeySovraDispatchOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = asString(item['id']).trim();
    if (!id) continue;
    const name = asString(item['name']).trim() || id;
    options.push({ id, name });
  }
  return options;
}

function normalizeDispatchAgents(raw: unknown): HeySovraDispatchAgentOption[] {
  if (!Array.isArray(raw)) return [];
  const agents: HeySovraDispatchAgentOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = asString(item['id']).trim();
    if (!id) continue;
    const name = asString(item['name']).trim() || id;
    agents.push({
      id,
      name,
      models: normalizeDispatchOptions(item['models']),
      efforts: normalizeDispatchOptions(item['efforts']),
    });
  }
  return agents;
}

const KNOWN_CLIENT_ACTION_TYPES: ReadonlySet<string> = new Set([
  'open_app',
  'dial_contact',
  'set_alarm',
  'set_timer',
  'navigate',
  'device_control',
  'read_notifications',
]);

export function normalizeHeySovraAttachment(raw: unknown): HeySovraAttachment | null {
  if (!isRecord(raw)) return null;
  const kind = asString(raw['kind']);
  if (kind !== 'screenshot' && kind !== 'image' && kind !== 'clipboard') return null;
  const mimeType =
    asString(raw['mimeType']).trim() || (kind === 'clipboard' ? 'text/plain' : 'image/jpeg');
  const dataBase64 = asString(raw['dataBase64']);
  const text = asString(raw['text']);
  const label = asString(raw['label']).trim();
  if (!dataBase64 && !text) return null;
  return {
    kind,
    mimeType,
    ...(dataBase64 ? { dataBase64 } : {}),
    ...(text ? { text } : {}),
    ...(label ? { label } : {}),
  };
}

export function normalizeHeySovraClientAction(raw: unknown): HeySovraClientAction | null {
  if (!isRecord(raw)) return null;
  const type = asString(raw['type']).trim();
  if (!KNOWN_CLIENT_ACTION_TYPES.has(type)) return null;
  const rawParams = isRecord(raw['params']) ? raw['params'] : {};
  const params: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(rawParams)) {
    if (typeof value === 'string' || typeof value === 'boolean') {
      params[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      params[key] = value;
    }
  }
  return { type: type as HeySovraClientActionType, params };
}

export function normalizeHeySovraPendingConfirmation(
  raw: unknown
): HeySovraPendingConfirmation | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw['id']).trim();
  const summary = asString(raw['summary']).trim();
  if (!id || !summary) return null;
  return {
    id,
    actionType: asString(raw['actionType']).trim(),
    summary,
    createdAt: asNumber(raw['createdAt'], 0),
    expiresAt: asNumber(raw['expiresAt'], 0),
  };
}

export function normalizeHeySovraPendingPermissions(raw: unknown): HeySovraPendingPermission[] {
  if (!Array.isArray(raw)) return [];
  const out: HeySovraPendingPermission[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const requestId = asString(item['requestId']).trim();
    const conversationId = asString(item['conversationId']).trim();
    if (!requestId || !conversationId) continue;
    const detail = asString(item['detail']).trim();
    out.push({
      requestId,
      conversationId,
      projectName: asString(item['projectName']).trim(),
      title: asString(item['title']).trim() || 'Ajan izin isteği',
      ...(detail ? { detail } : {}),
      createdAt: asNumber(item['createdAt'], 0),
    });
  }
  return out;
}

export function normalizeHeySovraState(raw: unknown): HeySovraState {
  if (!isRecord(raw)) return EMPTY_HEY_SOVRA_STATE;
  const rawMessages = Array.isArray(raw['messages']) ? raw['messages'] : [];
  const messages: HeySovraMessage[] = [];
  for (const item of rawMessages) {
    const parsed = normalizeHeySovraMessage(item);
    if (parsed) messages.push(parsed);
  }
  const rawConversations = Array.isArray(raw['conversations']) ? raw['conversations'] : [];
  const conversations: HeySovraConversationSummary[] = [];
  for (const item of rawConversations) {
    const parsed = normalizeHeySovraConversationSummary(item);
    if (parsed) conversations.push(parsed);
  }
  const activeConversationId = asString(raw['activeConversationId']).trim();
  const settingsRaw = isRecord(raw['settings']) ? raw['settings'] : raw;
  const modelId = asString(settingsRaw['modelId'], 'gemini-4-hydrogen-low');
  const pendingConfirmation = normalizeHeySovraPendingConfirmation(raw['pendingConfirmation']);
  const pendingPermissions = normalizeHeySovraPendingPermissions(raw['pendingPermissions']);
  const rawTaskAnnouncementMode = settingsRaw['taskAnnouncementMode'];
  const taskAnnouncementMode: HeySovraTaskAnnouncementMode =
    rawTaskAnnouncementMode === 'voice' ||
    rawTaskAnnouncementMode === 'notification' ||
    rawTaskAnnouncementMode === 'voice-and-notification'
      ? rawTaskAnnouncementMode
      : 'voice-and-notification';
  return {
    messages,
    settings: {
      wakeWordEnabled: settingsRaw['wakeWordEnabled'] === true,
      autoSpeakReplies: settingsRaw['autoSpeakReplies'] !== false,
      announceTaskCompletions: settingsRaw['announceTaskCompletions'] !== false,
      taskAnnouncementMode,
      atlasAccessEnabled: settingsRaw['atlasAccessEnabled'] !== false,
      autoRelistenOnClarify: settingsRaw['autoRelistenOnClarify'] !== false,
      streamingTtsEnabled: settingsRaw['streamingTtsEnabled'] !== false,
      dispatchProvider: asOptionalNullableString(settingsRaw['dispatchProvider']),
      dispatchModel: asOptionalNullableString(settingsRaw['dispatchModel']),
      dispatchEffort: asOptionalNullableString(settingsRaw['dispatchEffort']),
      dispatchPermissionMode: normalizeDispatchPermissionMode(
        settingsRaw['dispatchPermissionMode']
      ),
      modelId,
    },
    busy: raw['busy'] === true || raw['status'] === 'thinking',
    modelLabel: modelId.toLowerCase().includes('hydrogen') ? 'Hydrogen' : modelId,
    ...(activeConversationId ? { activeConversationId } : {}),
    conversations,
    dispatchAgents: normalizeDispatchAgents(raw['dispatchAgents']),
    pendingConfirmation,
    pendingPermissions,
  };
}

function parseChannel(raw: unknown): HeySovraChannel | undefined {
  return raw === 'desktop' || raw === 'mobile' ? raw : undefined;
}

export function normalizeHeySovraEvent(raw: unknown): HeySovraEvent | null {
  if (!isRecord(raw)) return null;
  const channel = parseChannel(raw['channel']);
  const type = asString(raw['type']);
  if (
    type !== 'state' &&
    type !== 'wake' &&
    type !== 'reply' &&
    type !== 'reply-delta' &&
    type !== 'task-dispatched' &&
    type !== 'audio'
  ) {
    if (Array.isArray(raw['messages'])) {
      return {
        type: 'state',
        ...(channel ? { channel } : {}),
        state: normalizeHeySovraState(raw),
      };
    }
    return null;
  }
  const state = isRecord(raw['state']) ? normalizeHeySovraState(raw['state']) : undefined;
  const message = raw['message'] ? normalizeHeySovraMessage(raw['message']) : undefined;
  const messageId = asString(raw['messageId']) || message?.id || '';
  const turnId = asString(raw['turnId']).trim();
  const text = asString(raw['text']);
  const overlayActive = typeof raw['overlayActive'] === 'boolean' ? raw['overlayActive'] : undefined;
  const durationMs =
    typeof raw['durationMs'] === 'number' && Number.isFinite(raw['durationMs']) && raw['durationMs'] >= 0
      ? raw['durationMs']
      : undefined;
  const chunkIndex =
    typeof raw['chunkIndex'] === 'number' && Number.isInteger(raw['chunkIndex']) && raw['chunkIndex'] >= 0
      ? raw['chunkIndex']
      : undefined;
  const chunkCount =
    typeof raw['chunkCount'] === 'number' && Number.isInteger(raw['chunkCount']) && raw['chunkCount'] >= 0
      ? raw['chunkCount']
      : undefined;
  const isFinalChunk = typeof raw['isFinalChunk'] === 'boolean' ? raw['isFinalChunk'] : undefined;
  const autoRelisten =
    typeof raw['autoRelisten'] === 'boolean'
      ? raw['autoRelisten']
      : isRecord(raw['message']) && typeof raw['message']['autoRelisten'] === 'boolean'
        ? raw['message']['autoRelisten']
        : undefined;
  const audioBase64 = asString(raw['audioBase64']) || message?.audioBase64 || '';
  const audioMimeType = asString(raw['audioMimeType']) || message?.audioMimeType || '';
  const announcementText = asString(raw['announcementText']).trim();
  const rawTaskStatus = raw['taskStatus'];
  const taskStatus =
    rawTaskStatus === 'completed' || rawTaskStatus === 'error' ? rawTaskStatus : undefined;
  const dispatchedTask = isRecord(raw['dispatchedTask'])
    ? normalizeHeySovraMessage({ id: 'tmp', role: 'assistant', text: '', dispatchedTask: raw['dispatchedTask'] })
        ?.dispatchedTask
    : undefined;
  const wakeSource = asString(raw['wakeSource']);
  const sessionEnded = raw['sessionEnded'] === true || message?.intent === 'end_conversation';
  const clientAction = normalizeHeySovraClientAction(
    raw['clientAction'] ?? (isRecord(raw['message']) ? raw['message']['clientAction'] : undefined)
  );
  return {
    type,
    ...(channel ? { channel } : {}),
    ...(state ? { state } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(messageId ? { messageId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(text ? { text } : {}),
    ...(overlayActive !== undefined ? { overlayActive } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(chunkIndex !== undefined ? { chunkIndex } : {}),
    ...(chunkCount !== undefined ? { chunkCount } : {}),
    ...(isFinalChunk !== undefined ? { isFinalChunk } : {}),
    ...(autoRelisten !== undefined ? { autoRelisten } : {}),
    ...(audioBase64 ? { audioBase64 } : {}),
    ...(audioMimeType ? { audioMimeType } : {}),
    ...(typeof raw['announcement'] === 'boolean' ? { announcement: raw['announcement'] } : {}),
    ...(announcementText ? { announcementText } : {}),
    ...(taskStatus ? { taskStatus } : {}),
    ...(dispatchedTask ? { dispatchedTask } : {}),
    ...(wakeSource ? { wakeSource } : {}),
    ...(typeof raw['autoListen'] === 'boolean' ? { autoListen: raw['autoListen'] } : {}),
    ...(sessionEnded ? { sessionEnded: true } : {}),
    ...(clientAction ? { clientAction } : {}),
  };
}

// ── Wire RPC İstemcisi ───────────────────────────────────────────────────────

export async function fetchHeySovraState(connection: HeySovraConnection): Promise<HeySovraState> {
  const raw = unwrapResult(await connection.call('heySovra.getState', { channel: 'mobile' }));
  return normalizeHeySovraState(raw);
}

export async function sendHeySovraMessage(
  connection: HeySovraConnection,
  input: { text: string; includeAudio?: boolean; attachments?: HeySovraAttachment[] }
): Promise<HeySovraSendResult> {
  const payload: Record<string, unknown> = {
    text: input.text,
    source: 'mobile',
    includeAudio: input.includeAudio ?? true,
  };
  if (input.attachments && input.attachments.length > 0) {
    payload['attachments'] = input.attachments;
  }
  const raw = unwrapResult(
    await connection.call('heySovra.sendMessage', payload, { timeoutMs: 30_000 })
  );
  if (!isRecord(raw)) {
    return { message: null, state: EMPTY_HEY_SOVRA_STATE };
  }
  const message = normalizeHeySovraMessage(raw['message']);
  const sessionEnded = raw['sessionEnded'] === true || message?.intent === 'end_conversation';
  const autoRelisten =
    raw['autoRelisten'] === true ||
    (isRecord(raw['message']) && raw['message']['autoRelisten'] === true);
  const clientAction = normalizeHeySovraClientAction(
    raw['clientAction'] ?? (isRecord(raw['message']) ? raw['message']['clientAction'] : undefined)
  );
  return {
    message,
    state: normalizeHeySovraState(raw['state'] ?? raw),
    ...(sessionEnded ? { sessionEnded: true } : {}),
    ...(autoRelisten ? { autoRelisten: true } : {}),
    ...(clientAction ? { clientAction } : {}),
  };
}

export async function sendHeySovraVoiceClip(
  connection: HeySovraConnection,
  input: {
    pcm16Base64: string;
    sampleRate?: number;
    mode: 'wake-check' | 'command';
    source?: 'mobile' | 'wake-mobile';
    includeAudio?: boolean;
    attachments?: HeySovraAttachment[];
  }
): Promise<HeySovraVoiceClipResult> {
  if (input.pcm16Base64.length > HEY_SOVRA_MAX_PCM_BASE64) {
    throw new Error('Ses kaydı çok uzun; daha kısa konuşup tekrar dene.');
  }
  const payload: Record<string, unknown> = {
    pcm16Base64: input.pcm16Base64,
    sampleRate: input.sampleRate ?? HEY_SOVRA_SAMPLE_RATE,
    mode: input.mode,
    source: input.source ?? 'mobile',
    includeAudio: input.includeAudio ?? true,
  };
  if (input.attachments && input.attachments.length > 0) {
    payload['attachments'] = input.attachments;
  }
  const raw = unwrapResult(
    await connection.call('heySovra.processVoiceClip', payload, { timeoutMs: 30_000 })
  );
  if (!isRecord(raw)) {
    return {
      transcript: '',
      wakeDetected: false,
      commandText: '',
      state: EMPTY_HEY_SOVRA_STATE,
    };
  }
  const replyMessage = isRecord(raw['reply']) ? normalizeHeySovraMessage(raw['reply']) : null;
  const reply = replyMessage?.text || asString(raw['reply']);
  const replyMessageId = replyMessage?.id || asString(raw['messageId']);
  const audioBase64 = asString(raw['audioBase64']) || replyMessage?.audioBase64 || '';
  const audioMimeType = asString(raw['audioMimeType']) || replyMessage?.audioMimeType || '';
  const sessionEnded = raw['sessionEnded'] === true || replyMessage?.intent === 'end_conversation';
  const autoRelisten =
    raw['autoRelisten'] === true ||
    (isRecord(raw['reply']) && raw['reply']['autoRelisten'] === true);
  const clientAction = normalizeHeySovraClientAction(
    raw['clientAction'] ?? (isRecord(raw['reply']) ? raw['reply']['clientAction'] : undefined)
  );
  return {
    transcript: asString(raw['transcript']),
    wakeDetected: raw['wakeDetected'] === true,
    commandText: asString(raw['commandText']),
    ...(reply ? { reply } : {}),
    ...(replyMessageId ? { replyMessageId } : {}),
    ...(audioBase64 ? { audioBase64 } : {}),
    ...(audioMimeType ? { audioMimeType } : {}),
    ...(sessionEnded ? { sessionEnded: true } : {}),
    ...(autoRelisten ? { autoRelisten: true } : {}),
    ...(clientAction ? { clientAction } : {}),
    state: normalizeHeySovraState(raw['state']),
  };
}

export async function resolveHeySovraConfirmation(
  connection: HeySovraConnection,
  input: { id: string; approved: boolean }
): Promise<HeySovraState> {
  const raw = unwrapResult(
    await connection.call('heySovra.resolveConfirmation', {
      id: input.id,
      approved: input.approved,
      channel: 'mobile',
    })
  );
  return normalizeHeySovraState(isRecord(raw) && isRecord(raw['state']) ? raw['state'] : raw);
}

export async function resolveHeySovraAgentPermission(
  connection: HeySovraConnection,
  input: { requestId: string; conversationId: string; approved: boolean }
): Promise<HeySovraState> {
  const raw = unwrapResult(
    await connection.call('heySovra.resolveAgentPermission', {
      requestId: input.requestId,
      conversationId: input.conversationId,
      approved: input.approved,
      channel: 'mobile',
    })
  );
  return normalizeHeySovraState(isRecord(raw) && isRecord(raw['state']) ? raw['state'] : raw);
}

export async function clearHeySovraHistory(connection: HeySovraConnection): Promise<HeySovraState> {
  const raw = unwrapResult(await connection.call('heySovra.clearHistory', { channel: 'mobile' }));
  return normalizeHeySovraState(raw);
}

export async function startNewHeySovraConversation(
  connection: HeySovraConnection
): Promise<HeySovraState> {
  const raw = unwrapResult(await connection.call('heySovra.newConversation', { channel: 'mobile' }));
  return normalizeHeySovraState(raw);
}

export async function selectHeySovraConversation(
  connection: HeySovraConnection,
  conversationId: string
): Promise<HeySovraState> {
  const raw = unwrapResult(
    await connection.call('heySovra.selectConversation', { conversationId, channel: 'mobile' })
  );
  return normalizeHeySovraState(raw);
}

export async function cancelHeySovraListen(connection: HeySovraConnection): Promise<HeySovraState> {
  const raw = unwrapResult(await connection.call('heySovra.cancelListen', { channel: 'mobile' }));
  return normalizeHeySovraState(raw);
}

export async function claimHeySovraWake(
  connection: HeySovraConnection,
  input?: { channel?: HeySovraChannel; source?: string }
): Promise<{ granted: boolean; owner?: string; unsupported?: boolean }> {
  try {
    const raw = unwrapResult(
      await connection.call(
        'heySovra.claimWake',
        {
          channel: input?.channel ?? 'mobile',
          source: input?.source ?? 'wake-mobile',
        },
        { timeoutMs: 2_000 }
      )
    );
    if (!isRecord(raw)) return { granted: true };
    let granted = true;
    if (typeof raw['granted'] === 'boolean') granted = raw['granted'];
    else if (typeof raw['claimed'] === 'boolean') granted = raw['claimed'];
    else if (typeof raw['allowed'] === 'boolean') granted = raw['allowed'];
    if (raw['suppressed'] === true) granted = false;
    const owner =
      asString(raw['activeOwner']).trim() ||
      asString(raw['owner']).trim() ||
      asString(raw['claimedBy']).trim();
    return { granted, ...(owner ? { owner } : {}) };
  } catch {
    return { granted: true, unsupported: true };
  }
}

export type HeySovraSettingsPatch = {
  autoSpeakReplies?: boolean;
  announceTaskCompletions?: boolean;
  taskAnnouncementMode?: HeySovraTaskAnnouncementMode;
  atlasAccessEnabled?: boolean;
  autoRelistenOnClarify?: boolean;
  streamingTtsEnabled?: boolean;
  dispatchProvider?: string | null;
  dispatchModel?: string | null;
  dispatchEffort?: string | null;
  dispatchPermissionMode?: HeySovraDispatchPermissionMode | null;
};

export async function updateHeySovraSettings(
  connection: HeySovraConnection,
  settings: HeySovraSettingsPatch
): Promise<HeySovraState> {
  const raw = unwrapResult(
    await connection.call('heySovra.setSettings', { ...settings, channel: 'mobile' })
  );
  return normalizeHeySovraState(raw);
}

export function subscribeHeySovraEvents(
  connection: HeySovraConnection,
  onEvent: (event: HeySovraEvent) => void,
  onReattach?: () => void
): () => void {
  let active = true;
  let detach: (() => void) | null = null;
  void connection
    .attach(
      HEY_SOVRA_EVENTS_TOPIC,
      (update) => {
        if (!active) return;
        const delta = update?.delta;
        const candidate = isRecord(delta) && 'event' in delta ? delta['event'] : delta ?? update;
        const parsed = normalizeHeySovraEvent(candidate);
        if (parsed) onEvent(parsed);
      },
      onReattach ? { onReattach } : undefined
    )
    .then((unsub) => {
      if (!active) {
        unsub();
        return;
      }
      detach = unsub;
    })
    .catch(() => {
      // Masaüstü henüz Hey Sovra olay akışını desteklemiyorsa sessizce yoksay.
    });
  return () => {
    active = false;
    detach?.();
    detach = null;
  };
}

// ── Android Native Köprü (`window.SovraHeySovra`) ────────────────────────────

function nativeBridge(): HeySovraNativeBridgeApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.SovraHeySovra;
}

export function isHeySovraNativeAvailable(): boolean {
  return typeof nativeBridge()?.getStatusJson === 'function';
}

export function parseHeySovraNativeStatus(raw: unknown): HeySovraNativeStatus {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return UNSUPPORTED_HEY_SOVRA_NATIVE;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return UNSUPPORTED_HEY_SOVRA_NATIVE;
    }
  }
  if (!isRecord(parsed) || parsed['supported'] !== true) {
    return UNSUPPORTED_HEY_SOVRA_NATIVE;
  }
  const rawState = asString(parsed['state'], 'off');
  const state: HeySovraNativeState = KNOWN_NATIVE_STATES.has(rawState)
    ? (rawState as HeySovraNativeState)
    : 'off';
  const activeHostId = asString(parsed['activeHostId'] ?? parsed['hostId']);
  const activeHostName = asString(parsed['activeHostName'] ?? parsed['hostName']);
  return {
    supported: true,
    enabled: parsed['enabled'] === true,
    running: parsed['running'] === true,
    hasMicPermission: parsed['hasMicPermission'] === true,
    hasOverlayPermission: parsed['hasOverlayPermission'] !== false,
    ...(typeof parsed['hasNotificationListenerAccess'] === 'boolean'
      ? { hasNotificationListenerAccess: parsed['hasNotificationListenerAccess'] }
      : {}),
    ...(typeof parsed['hasAccessibilityAccess'] === 'boolean'
      ? { hasAccessibilityAccess: parsed['hasAccessibilityAccess'] }
      : {}),
    ignoringBatteryOptimizations: parsed['ignoringBatteryOptimizations'] === true,
    speakWhenLocked: parsed['speakWhenLocked'] !== false,
    ...(typeof parsed['headsetTriggerEnabled'] === 'boolean'
      ? { headsetTriggerEnabled: parsed['headsetTriggerEnabled'] }
      : {}),
    ...(typeof parsed['localWakeOnlyEnabled'] === 'boolean'
      ? { localWakeOnlyEnabled: parsed['localWakeOnlyEnabled'] }
      : {}),
    ...(typeof parsed['onDeviceWakeAvailable'] === 'boolean'
      ? { onDeviceWakeAvailable: parsed['onDeviceWakeAvailable'] }
      : {}),
    ...(typeof parsed['pendingOfflineNotesCount'] === 'number' &&
    Number.isFinite(parsed['pendingOfflineNotesCount'])
      ? { pendingOfflineNotesCount: Math.max(0, Math.floor(parsed['pendingOfflineNotesCount'])) }
      : {}),
    ...(typeof parsed['quickSettingsTileSupported'] === 'boolean'
      ? { quickSettingsTileSupported: parsed['quickSettingsTileSupported'] }
      : {}),
    state,
    lastTranscript: asString(parsed['lastTranscript']),
    lastReply: asString(parsed['lastReply']),
    lastError: asString(parsed['lastError']),
    lastConversationId: asString(parsed['lastConversationId']),
    lastHostId: asString(parsed['lastHostId']),
    ...(activeHostId ? { activeHostId } : {}),
    ...(activeHostName ? { activeHostName } : {}),
  };
}

export function readHeySovraNativeStatus(): HeySovraNativeStatus {
  try {
    const raw = nativeBridge()?.getStatusJson?.();
    return parseHeySovraNativeStatus(raw);
  } catch {
    return UNSUPPORTED_HEY_SOVRA_NATIVE;
  }
}

export function syncHeySovraNativeHosts(records: readonly PairingRecord[]): boolean {
  try {
    const bridge = nativeBridge();
    if (!bridge?.syncHosts) return false;
    const hosts = nativeHostsFromRecords(records);
    return bridge.syncHosts(JSON.stringify(hosts));
  } catch {
    return false;
  }
}

export function setHeySovraPreferredHostId(hostId: string): void {
  try {
    nativeBridge()?.setPreferredHostId?.(hostId);
  } catch {
    // yoksay
  }
}

export function setHeySovraNativeEnabled(
  enabled: boolean,
  records?: readonly PairingRecord[]
): HeySovraNativeStatus {
  try {
    const bridge = nativeBridge();
    if (!bridge?.setEnabled) return UNSUPPORTED_HEY_SOVRA_NATIVE;
    if (enabled && records && records.length > 0) {
      syncHeySovraNativeHosts(records);
    }
    return parseHeySovraNativeStatus(bridge.setEnabled(enabled));
  } catch {
    return UNSUPPORTED_HEY_SOVRA_NATIVE;
  }
}

export function setHeySovraSpeakWhenLocked(enabled: boolean): HeySovraNativeStatus {
  try {
    const bridge = nativeBridge();
    if (!bridge?.setSpeakWhenLocked) return readHeySovraNativeStatus();
    return parseHeySovraNativeStatus(bridge.setSpeakWhenLocked(enabled));
  } catch {
    return readHeySovraNativeStatus();
  }
}

export function setHeySovraHeadsetTriggerEnabled(enabled: boolean): HeySovraNativeStatus {
  try {
    const bridge = nativeBridge();
    if (!bridge?.setHeadsetTriggerEnabled) return readHeySovraNativeStatus();
    return parseHeySovraNativeStatus(bridge.setHeadsetTriggerEnabled(enabled));
  } catch {
    return readHeySovraNativeStatus();
  }
}

export function setHeySovraLocalWakeOnlyEnabled(enabled: boolean): HeySovraNativeStatus {
  try {
    const bridge = nativeBridge();
    if (!bridge?.setLocalWakeOnlyEnabled) return readHeySovraNativeStatus();
    return parseHeySovraNativeStatus(bridge.setLocalWakeOnlyEnabled(enabled));
  } catch {
    return readHeySovraNativeStatus();
  }
}

export function stopHeySovraNativeSpeaking(): void {
  try {
    nativeBridge()?.stopSpeaking?.();
  } catch {
    // yoksay
  }
}

export function openHeySovraDefaultAssistantSettings(): boolean {
  try {
    return nativeBridge()?.openDefaultAssistantSettings?.() === true;
  } catch {
    return false;
  }
}

export function openHeySovraNotificationListenerSettings(): boolean {
  try {
    return nativeBridge()?.openNotificationListenerSettings?.() === true;
  } catch {
    return false;
  }
}

export function openHeySovraAccessibilitySettings(): boolean {
  try {
    return nativeBridge()?.openAccessibilitySettings?.() === true;
  } catch {
    return false;
  }
}

export function executeHeySovraClientAction(
  action: HeySovraClientAction
): HeySovraClientActionResult {
  try {
    const bridge = nativeBridge();
    if (!bridge?.executeClientAction) {
      return {
        ok: false,
        actionType: action.type,
        message: 'Yerel telefon eylemi yalnızca Android uygulamasında desteklenir.',
      };
    }
    const raw = bridge.executeClientAction(JSON.stringify(action));
    if (!raw) {
      return { ok: false, actionType: action.type, message: 'Telefon eylemi yürütülemedi.' };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return { ok: false, actionType: action.type, message: 'Telefon eylemi yanıtı okunamadı.' };
    }
    const settingsTarget = asString(parsed['settingsTarget']).trim();
    return {
      ok: parsed['ok'] === true,
      actionType: asString(parsed['actionType'], action.type),
      message: asString(parsed['message']),
      ...(parsed['needsPermission'] === true ? { needsPermission: true } : {}),
      ...(settingsTarget ? { settingsTarget } : {}),
    };
  } catch {
    return { ok: false, actionType: action.type, message: 'Telefon eylemi sırasında hata oluştu.' };
  }
}

function parseCaptureResult(raw: unknown): HeySovraContextCaptureResult {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return { ok: false, error: 'Bağlam okunamadı.' };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'Bağlam yanıtı çözümlenemedi.' };
    }
  }
  if (!isRecord(parsed)) return { ok: false, error: 'Bağlam alınamadı.' };
  const attachment = normalizeHeySovraAttachment(parsed['attachment']);
  const error = asString(parsed['error']).trim();
  return {
    ok: parsed['ok'] === true && Boolean(attachment),
    ...(attachment ? { attachment } : {}),
    ...(error ? { error } : {}),
    ...(parsed['needsAccessibility'] === true ? { needsAccessibility: true } : {}),
  };
}

let nextScreenCaptureReqId = 1;

export async function captureHeySovraScreenContext(
  connection?: HeySovraConnection | null
): Promise<HeySovraContextCaptureResult> {
  const bridge = nativeBridge();
  if (bridge?.captureScreenAsync) {
    const requestId = `scr_${nextScreenCaptureReqId++}_${Date.now()}`;
    return new Promise<HeySovraContextCaptureResult>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        unsub();
        resolve({ ok: false, error: 'Ekran görüntüsü alınırken zaman aşımı oluştu.' });
      }, 6_500);
      const unsub = addNativeRawEventListener((payload) => {
        if (settled) return;
        if (asString(payload['type']) !== 'inapp-screen-captured') return;
        const incomingId = asString(payload['requestId']);
        if (incomingId && incomingId !== requestId) return;
        settled = true;
        clearTimeout(timer);
        unsub();
        resolve(parseCaptureResult(payload));
      });
      try {
        bridge.captureScreenAsync?.(requestId);
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          unsub();
          resolve({ ok: false, error: 'Ekran görüntüsü başlatılamadı.' });
        }
      }
    });
  }
  if (connection) {
    try {
      const raw = unwrapResult(await connection.call('heySovra.captureScreenContext', {}));
      return parseCaptureResult(raw);
    } catch {
      return { ok: false, error: 'Ekran görüntüsü şu an alınamadı.' };
    }
  }
  return { ok: false, error: 'Ekran görüntüsü özelliği bu ortamda desteklenmiyor.' };
}

export async function readHeySovraClipboardContext(
  connection?: HeySovraConnection | null
): Promise<HeySovraContextCaptureResult> {
  const bridge = nativeBridge();
  if (bridge?.readClipboardJson) {
    try {
      return parseCaptureResult(bridge.readClipboardJson());
    } catch {
      return { ok: false, error: 'Pano okunamadı.' };
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) {
        return {
          ok: true,
          attachment: {
            kind: 'clipboard',
            mimeType: 'text/plain',
            text: text.slice(0, 8_000),
            label: 'Pano metni',
          },
        };
      }
      return { ok: false, error: 'Panoda metin bulunamadı.' };
    } catch {
      // Tarayıcı pano izni reddedildiyse masaüstü RPC yedeğini dene.
    }
  }
  if (connection) {
    try {
      const raw = unwrapResult(await connection.call('heySovra.readClipboardContext', {}));
      return parseCaptureResult(raw);
    } catch {
      return { ok: false, error: 'Pano okunamadı.' };
    }
  }
  return { ok: false, error: 'Panoda metin bulunamadı.' };
}

const MAX_IMAGE_WIDTH = 900;
const MAX_IMAGE_BASE64_BYTES = 350 * 1024;

export async function encodeImageFileToAttachment(file: File): Promise<HeySovraAttachment> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Görsel okunamadı.'));
    };
    reader.onerror = () => reject(new Error('Görsel okunamadı.'));
    reader.readAsDataURL(file);
  });

  const stripDataUrl = (url: string): { mimeType: string; base64: string } => {
    const comma = url.indexOf(',');
    if (comma < 0) return { mimeType: file.type || 'image/jpeg', base64: url };
    const header = url.slice(0, comma);
    const mimeMatch = /^data:([^;]+);base64/i.exec(header);
    return {
      mimeType: mimeMatch?.[1] || file.type || 'image/jpeg',
      base64: url.slice(comma + 1),
    };
  };

  // Gerçek tarayıcı/WebView ortamında 900px / 350KB JPEG sınırına küçült.
  if (typeof document !== 'undefined' && typeof Image !== 'undefined') {
    try {
      const scaled = await new Promise<string | null>((resolve) => {
        const img = new Image();
        const timeout = setTimeout(() => resolve(null), 2_500);
        img.onload = () => {
          clearTimeout(timeout);
          try {
            const width = img.naturalWidth || img.width;
            const height = img.naturalHeight || img.height;
            if (!width || !height) {
              resolve(null);
              return;
            }
            const ratio = width > MAX_IMAGE_WIDTH ? MAX_IMAGE_WIDTH / width : 1;
            const targetW = Math.max(1, Math.round(width * ratio));
            const targetH = Math.max(1, Math.round(height * ratio));
            const canvas = document.createElement('canvas');
            canvas.width = targetW;
            canvas.height = targetH;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
              resolve(null);
              return;
            }
            ctx.drawImage(img, 0, 0, targetW, targetH);
            let best: string | null = null;
            for (const q of [0.78, 0.62, 0.45, 0.32]) {
              const encoded = canvas.toDataURL('image/jpeg', q);
              best = encoded;
              if (encoded.length <= MAX_IMAGE_BASE64_BYTES + 32) break;
            }
            resolve(best);
          } catch {
            resolve(null);
          }
        };
        img.onerror = () => {
          clearTimeout(timeout);
          resolve(null);
        };
        img.src = dataUrl;
      });
      if (scaled) {
        const { mimeType, base64 } = stripDataUrl(scaled);
        return {
          kind: 'image',
          mimeType,
          dataBase64: base64,
          label: file.name || 'Fotoğraf',
        };
      }
    } catch {
      // jsdom / canvas yoksa ham base64'e düş.
    }
  }

  const { mimeType, base64 } = stripDataUrl(dataUrl);
  return {
    kind: 'image',
    mimeType,
    dataBase64: base64,
    label: file.name || 'Fotoğraf',
  };
}

export function requestHeySovraBatteryExemption(): boolean {
  try {
    return nativeBridge()?.requestBatteryOptimizationExemption?.() === true;
  } catch {
    return false;
  }
}

export function requestHeySovraOverlayPermission(): boolean {
  try {
    return nativeBridge()?.requestOverlayPermission?.() === true;
  } catch {
    return false;
  }
}

export function triggerHeySovraNativeListen(): boolean {
  try {
    return nativeBridge()?.triggerListen?.() === true;
  } catch {
    return false;
  }
}

export function isHeySovraNativeInAppListenAvailable(): boolean {
  return typeof nativeBridge()?.startInAppListen === 'function';
}

export function startHeySovraNativeInAppListen(): HeySovraNativeInAppStartResult {
  try {
    const raw = nativeBridge()?.startInAppListen?.();
    if (!raw) {
      return { ok: false, error: 'Yerel mikrofon köprüsü kullanılamıyor.' };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return { ok: false, error: 'Mikrofon başlatılamadı.' };
    }
    const error = asString(parsed['error']);
    return {
      ok: parsed['ok'] === true,
      ...(parsed['pendingPermission'] === true ? { pendingPermission: true } : {}),
      ...(error ? { error } : {}),
    };
  } catch {
    return { ok: false, error: 'Mikrofon başlatılamadı.' };
  }
}

export function stopHeySovraNativeInAppListen(): void {
  try {
    nativeBridge()?.stopInAppListen?.();
  } catch {
    // yoksay
  }
}

export function cancelHeySovraNativeInAppListen(): void {
  try {
    nativeBridge()?.cancelInAppListen?.();
  } catch {
    // yoksay
  }
}

export function parseHeySovraNativeInAppEvent(raw: unknown): HeySovraNativeInAppEvent | null {
  if (!isRecord(raw)) return null;
  const type = asString(raw['type']);
  switch (type) {
    case 'inapp-started': {
      const mode = asString(raw['mode']).trim();
      return mode ? { type: 'inapp-started', mode } : { type: 'inapp-started' };
    }
    case 'inapp-level': {
      const level = asNumber(raw['level'], 0);
      return { type: 'inapp-level', level: Math.max(0, Math.min(1, level)) };
    }
    case 'inapp-partial': {
      const text = asString(raw['text']).trim();
      if (!text) return null;
      return { type: 'inapp-partial', text };
    }
    case 'inapp-final': {
      const text = asString(raw['text']).trim();
      if (!text) return null;
      return { type: 'inapp-final', text };
    }
    case 'inapp-captured': {
      const pcm16Base64 = asString(raw['pcm16Base64']);
      if (!pcm16Base64) return null;
      return {
        type: 'inapp-captured',
        pcm16Base64,
        sampleRate: asNumber(raw['sampleRate'], HEY_SOVRA_SAMPLE_RATE),
        durationMs: asNumber(raw['durationMs'], 0),
      };
    }
    case 'inapp-empty':
      return {
        type: 'inapp-empty',
        message: asString(raw['message'], 'Konuşma algılanamadı, tekrar dene.'),
      };
    case 'inapp-cancelled':
      return { type: 'inapp-cancelled' };
    case 'inapp-error':
      return {
        type: 'inapp-error',
        error: asString(raw['error'], 'Mikrofon erişimi açılamadı.'),
      };
    default:
      return null;
  }
}

const nativeRawEventListeners = new Set<(payload: Record<string, unknown>) => void>();
let attachedEventWindow: Window | null = null;
let attachedEventCallback: ((payload: unknown) => void) | null = null;
let attachedDomListener: ((event: Event) => void) | null = null;
let lastDispatchedNativePayload: unknown = null;

function dispatchNativeRawPayload(payload: unknown): void {
  if (!isRecord(payload)) return;
  if (payload === lastDispatchedNativePayload) return;
  lastDispatchedNativePayload = payload;
  for (const listener of [...nativeRawEventListeners]) {
    try {
      listener(payload);
    } catch {
      // Dinleyici hatası diğer aboneleri etkilemesin.
    }
  }
}

function detachNativeEventDispatcher(): void {
  if (attachedEventWindow && attachedDomListener) {
    try {
      attachedEventWindow.removeEventListener('sovra:hey-sovra', attachedDomListener);
    } catch {
      // yoksay
    }
  }
  if (
    attachedEventWindow &&
    attachedEventCallback &&
    attachedEventWindow.__sovraHeySovraEvent === attachedEventCallback
  ) {
    try {
      delete attachedEventWindow.__sovraHeySovraEvent;
    } catch {
      attachedEventWindow.__sovraHeySovraEvent = undefined;
    }
  }
  attachedEventWindow = null;
  attachedEventCallback = null;
  attachedDomListener = null;
  lastDispatchedNativePayload = null;
}

function ensureNativeEventDispatcher(): void {
  if (typeof window === 'undefined') return;
  if (attachedEventWindow === window && window.__sovraHeySovraEvent === attachedEventCallback) {
    return;
  }
  if (attachedEventWindow) {
    detachNativeEventDispatcher();
  }
  const cb = (payload: unknown): void => {
    dispatchNativeRawPayload(payload);
  };
  const onDom = (event: Event): void => {
    dispatchNativeRawPayload((event as CustomEvent).detail);
  };
  attachedEventWindow = window;
  attachedEventCallback = cb;
  attachedDomListener = onDom;
  lastDispatchedNativePayload = null;
  window.__sovraHeySovraEvent = cb;
  window.addEventListener('sovra:hey-sovra', onDom);
}

function addNativeRawEventListener(
  listener: (payload: Record<string, unknown>) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  ensureNativeEventDispatcher();
  nativeRawEventListeners.add(listener);
  return () => {
    nativeRawEventListeners.delete(listener);
    if (nativeRawEventListeners.size === 0) {
      detachNativeEventDispatcher();
    }
  };
}

export function subscribeHeySovraNativeInAppEvents(
  listener: (event: HeySovraNativeInAppEvent) => void
): () => void {
  return addNativeRawEventListener((payload) => {
    const parsed = parseHeySovraNativeInAppEvent(payload);
    if (!parsed) return;
    listener(parsed);
  });
}

export function parseHeySovraPendingOpen(raw: unknown): HeySovraPendingOpen | null {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed) || parsed['open'] !== true) return null;
  const tokenRaw = parsed['token'];
  const token = typeof tokenRaw === 'number' && Number.isFinite(tokenRaw) ? tokenRaw : undefined;
  return {
    open: true,
    autoStart: parsed['autoStart'] === true,
    conversationId: asString(parsed['conversationId']),
    hostId: asString(parsed['hostId']),
    ...(token !== undefined ? { token } : {}),
  };
}

export function consumeHeySovraPendingOpen(): HeySovraPendingOpen | null {
  try {
    const raw = nativeBridge()?.consumePendingOpen?.();
    if (!raw) return null;
    return parseHeySovraPendingOpen(raw);
  } catch {
    return null;
  }
}

export function subscribeHeySovraOpenIntents(
  onIntent: (intent: HeySovraPendingOpen) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  let lastHandledToken: number | null = null;

  const deliver = (intent: HeySovraPendingOpen | null): void => {
    if (!intent?.open) return;
    if (intent.token !== undefined && intent.token === lastHandledToken) {
      return;
    }
    if (intent.token !== undefined) {
      lastHandledToken = intent.token;
    }
    onIntent(intent);
  };

  deliver(consumeHeySovraPendingOpen());

  const onOpenEvent = (event: Event): void => {
    const detail = parseHeySovraPendingOpen((event as CustomEvent).detail);
    // Uygulama açıkken gelen olayda da bekleyen native açılış kaydını her zaman tüketip temizle.
    const pending = consumeHeySovraPendingOpen();
    deliver(detail ?? pending);
  };

  window.addEventListener('sovra:open-hey-sovra', onOpenEvent);
  return () => {
    window.removeEventListener('sovra:open-hey-sovra', onOpenEvent);
  };
}

export function subscribeHeySovraNativeEvents(
  listener: (status: HeySovraNativeStatus, raw: Record<string, unknown>) => void
): () => void {
  return addNativeRawEventListener((payload) => {
    const type = asString(payload['type']);
    if (type.startsWith('inapp-')) return;
    listener(parseHeySovraNativeStatus(payload), payload);
  });
}

export function describeHeySovraNativeState(status: HeySovraNativeStatus): string {
  if (!status.supported) return 'Yalnızca Android uygulamasında';
  if (!status.enabled && !status.running) return 'Kapalı';
  if (!status.hasMicPermission) return 'Mikrofon izni bekleniyor';
  switch (status.state) {
    case 'listening':
      return 'Dinliyor · Ekran kapalıyken hazır';
    case 'wake':
      return 'Uyandı · Dinliyor…';
    case 'thinking':
      return 'Düşünüyor…';
    case 'speaking':
      return 'Yanıtlıyor…';
    case 'offline':
      return 'Masaüstü çevrimdışı (bağlantı bekleniyor)';
    case 'unsupported':
      return status.lastError || 'Masaüstü uygulamasını güncelle';
    case 'error':
      return status.lastError || 'Bir sorun oluştu';
    default:
      return status.running ? 'Hazır' : 'Başlatılıyor…';
  }
}

// ── Uygulama İçi 16 kHz PCM16 Ses Kaydı ──────────────────────────────────────

/** Float32 ses örneklerini hedef örnekleme hızına (16 kHz) doğrusal ara değerlemeyle PCM16'ya çevirir. */
export function downsampleToPcm16(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = HEY_SOVRA_SAMPLE_RATE
): Int16Array {
  if (input.length === 0 || inputSampleRate <= 0 || targetSampleRate <= 0) {
    return new Int16Array(0);
  }
  if (inputSampleRate === targetSampleRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, input[i] ?? 0));
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return out;
  }
  const ratio = inputSampleRate / targetSampleRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const nextIdx = Math.min(input.length - 1, idx + 1);
    const frac = srcPos - idx;
    const sample = (input[idx] ?? 0) * (1 - frac) + (input[nextIdx] ?? 0) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

/** Little-endian Int16 PCM dizisini standart Base64 metnine çevirir. */
export function pcm16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i] ?? 0;
    bytes[i * 2] = s & 0xff;
    bytes[i * 2 + 1] = (s >>> 8) & 0xff;
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export type RecordedVoiceClip = {
  pcm16Base64: string;
  sampleRate: number;
  durationMs: number;
};

export type InAppVoiceRecorder = {
  stop(): void;
  cancel(): void;
  done: Promise<RecordedVoiceClip | null>;
};

export function startInAppVoiceRecording(options?: {
  maxDurationMs?: number;
  silenceStopMs?: number;
  onLevel?: (level: number) => void;
}): InAppVoiceRecorder {
  const maxDurationMs = options?.maxDurationMs ?? 30_000;
  const silenceStopMs = options?.silenceStopMs ?? 2_200;
  let cancelled = false;
  let stopped = false;
  let finishFn: (() => void) | null = null;

  const done = new Promise<RecordedVoiceClip | null>((resolve, reject) => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      reject(new Error('MIC_UNAVAILABLE'));
      return;
    }
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      reject(new Error('MIC_UNAVAILABLE'));
      return;
    }

    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let processor: ScriptProcessorNode | null = null;
    let sourceNode: MediaStreamAudioSourceNode | null = null;
    let silentGain: GainNode | null = null;
    let maxTimer: ReturnType<typeof setTimeout> | null = null;
    const chunks: Int16Array[] = [];
    const preRoll: Int16Array[] = [];
    const MAX_PRE_ROLL_CHUNKS = 3;
    let totalSamples = 0;
    let heardSpeech = false;
    let noiseFloor = 0.004;
    let lastSpeechAt = Date.now();
    let lastLevelEmitAt = 0;
    const startedAt = Date.now();

    const cleanup = (): void => {
      if (maxTimer) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
      if (processor) {
        processor.onaudioprocess = null;
        try {
          processor.disconnect();
        } catch {
          // yoksay
        }
        processor = null;
      }
      if (silentGain) {
        try {
          silentGain.disconnect();
        } catch {
          // yoksay
        }
        silentGain = null;
      }
      if (sourceNode) {
        try {
          sourceNode.disconnect();
        } catch {
          // yoksay
        }
        sourceNode = null;
      }
      if (stream) {
        for (const track of stream.getTracks()) track.stop();
        stream = null;
      }
      if (ctx) {
        void ctx.close().catch(() => {});
        ctx = null;
      }
      options?.onLevel?.(0);
    };

    const finalize = (): void => {
      if (stopped) return;
      stopped = true;
      cleanup();
      if (cancelled || !heardSpeech || totalSamples < HEY_SOVRA_SAMPLE_RATE / 4) {
        resolve(null);
        return;
      }
      const merged = new Int16Array(totalSamples);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      resolve({
        pcm16Base64: pcm16ToBase64(merged),
        sampleRate: HEY_SOVRA_SAMPLE_RATE,
        durationMs: Math.round((totalSamples / HEY_SOVRA_SAMPLE_RATE) * 1000),
      });
    };

    finishFn = finalize;

    void navigator.mediaDevices
      .getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: false,
        },
      })
      .then((mediaStream) => {
        if (stopped || cancelled) {
          for (const track of mediaStream.getTracks()) track.stop();
          resolve(null);
          return;
        }
        stream = mediaStream;
        ctx = new AudioCtx();
        sourceNode = ctx.createMediaStreamSource(mediaStream);
        processor = ctx.createScriptProcessor(4096, 1, 1);
        silentGain = ctx.createGain();
        silentGain.gain.value = 0;
        const inputRate = ctx.sampleRate || 48_000;

        processor.onaudioprocess = (event) => {
          if (stopped || cancelled) return;
          const input = event.inputBuffer.getChannelData(0);
          let sumSq = 0;
          for (let i = 0; i < input.length; i += 1) {
            const v = input[i] ?? 0;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / Math.max(1, input.length));
          const threshold = Math.max(0.008, noiseFloor * 2.8 + 0.004);
          const level = Math.min(1, Math.max(0, (rms - noiseFloor) / 0.08));
          const nowForLevel = Date.now();
          if (nowForLevel - lastLevelEmitAt >= 65) {
            lastLevelEmitAt = nowForLevel;
            options?.onLevel?.(level);
          }

          const pcm = downsampleToPcm16(input, inputRate, HEY_SOVRA_SAMPLE_RATE);

          const now = Date.now();
          if (rms >= (heardSpeech ? threshold * 0.72 : threshold)) {
            if (!heardSpeech) {
              heardSpeech = true;
              for (const prior of preRoll) {
                chunks.push(prior);
                totalSamples += prior.length;
              }
              preRoll.length = 0;
            }
            chunks.push(pcm);
            totalSamples += pcm.length;
            lastSpeechAt = now;
          } else {
            if (!heardSpeech) {
              noiseFloor = Math.min(0.04, Math.max(0.001, noiseFloor * 0.94 + rms * 0.06));
              preRoll.push(pcm);
              if (preRoll.length > MAX_PRE_ROLL_CHUNKS) {
                preRoll.shift();
              }
              if (now - startedAt >= 5_500) {
                finalize();
              }
            } else {
              if (now - lastSpeechAt > 300) pcm.fill(0);
              chunks.push(pcm);
              totalSamples += pcm.length;
              if (now - lastSpeechAt >= silenceStopMs) {
                finalize();
              }
            }
          }
        };

        sourceNode.connect(processor);
        processor.connect(silentGain);
        silentGain.connect(ctx.destination);
        maxTimer = setTimeout(finalize, maxDurationMs);
      })
      .catch((error: unknown) => {
        cleanup();
        reject(error instanceof Error ? error : new Error('MIC_FAILED'));
      });
  });

  return {
    stop() {
      finishFn?.();
    },
    cancel() {
      cancelled = true;
      finishFn?.();
    },
    done,
  };
}

// ── Sesli Yanıt Oynatıcı (Akışlı Sıralı Parça Kuyruğu + Yerel TTS Yedeği) ────

export type ReplyAudioTurnCompleteInfo = {
  turnKey: string;
  autoRelisten: boolean;
  stopped: boolean;
};

export type ReplyAudioChunkInput = {
  turnId?: string;
  messageId?: string;
  chunkIndex?: number;
  chunkCount?: number;
  isFinalChunk?: boolean;
  autoRelisten?: boolean;
  audioBase64?: string;
  audioMimeType?: string;
  fallbackText?: string;
  onComplete?: (info: ReplyAudioTurnCompleteInfo) => void;
};

export type ReplyAudioPlayer = {
  play(options: ReplyAudioChunkInput): void;
  enqueueChunk(chunk: ReplyAudioChunkInput): void;
  isPlaying(): boolean;
  stop(): void;
};

const CHUNK_GAP_TIMEOUT_MS = 1_600;

export function createReplyAudioPlayer(
  onPlayingChange?: (playing: boolean) => void,
  onTurnComplete?: (info: ReplyAudioTurnCompleteInfo) => void
): ReplyAudioPlayer {
  let activeAudio: HTMLAudioElement | null = null;
  let activeUrl: string | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let gapTimer: ReturnType<typeof setTimeout> | null = null;
  let playingNow = false;

  let activeTurnKey = '';
  let nextExpectedIndex = 0;
  let finalChunkSeen = false;
  let turnAutoRelisten = false;
  let turnOnComplete: ((info: ReplyAudioTurnCompleteInfo) => void) | undefined;
  let generation = 0;
  const chunkBuffer = new Map<number, ReplyAudioChunkInput>();

  const setPlaying = (next: boolean): void => {
    playingNow = next;
    onPlayingChange?.(next);
  };

  const clearFallbackTimer = (): void => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const clearGapTimer = (): void => {
    if (gapTimer !== null) {
      clearTimeout(gapTimer);
      gapTimer = null;
    }
  };

  const cleanupCurrentAudioElement = (): void => {
    clearFallbackTimer();
    if (activeAudio) {
      try {
        activeAudio.onended = null;
        activeAudio.onerror = null;
        activeAudio.pause();
        activeAudio.src = '';
      } catch {
        // yoksay
      }
      activeAudio = null;
    }
    if (activeUrl) {
      URL.revokeObjectURL(activeUrl);
      activeUrl = null;
    }
  };

  const resetQueueState = (): void => {
    clearGapTimer();
    chunkBuffer.clear();
    activeTurnKey = '';
    nextExpectedIndex = 0;
    finalChunkSeen = false;
    turnAutoRelisten = false;
    turnOnComplete = undefined;
  };

  const stop = (): void => {
    generation += 1;
    const hadTurnKey = activeTurnKey;
    const cb = turnOnComplete;
    resetQueueState();
    cleanupCurrentAudioElement();
    try {
      nativeBridge()?.stopSpeaking?.();
    } catch {
      // yoksay
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // yoksay
      }
    }
    setPlaying(false);
    if (hadTurnKey) {
      const info: ReplyAudioTurnCompleteInfo = {
        turnKey: hadTurnKey,
        autoRelisten: false,
        stopped: true,
      };
      cb?.(info);
      onTurnComplete?.(info);
    }
  };

  const finishTurnIfDone = (expectedGen: number): void => {
    if (expectedGen !== generation) return;
    if (playingNow || !finalChunkSeen || chunkBuffer.size > 0) return;
    const completedKey = activeTurnKey || 'default';
    const relisten = turnAutoRelisten;
    const cb = turnOnComplete;
    resetQueueState();
    setPlaying(false);
    const info: ReplyAudioTurnCompleteInfo = {
      turnKey: completedKey,
      autoRelisten: relisten,
      stopped: false,
    };
    cb?.(info);
    onTurnComplete?.(info);
  };

  const scheduleGapAdvance = (expectedGen: number): void => {
    clearGapTimer();
    if (chunkBuffer.size === 0) return;
    gapTimer = setTimeout(() => {
      gapTimer = null;
      if (expectedGen !== generation || playingNow) return;
      pumpNextChunk(expectedGen, true);
    }, CHUNK_GAP_TIMEOUT_MS);
  };

  const speakSingleFallback = (text: string | undefined, expectedGen: number, onDone: () => void): void => {
    const clean = text?.trim();
    if (!clean) {
      onDone();
      return;
    }
    const bridge = nativeBridge();
    if (bridge?.speakText) {
      clearFallbackTimer();
      setPlaying(true);
      bridge.speakText(clean);
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null;
        if (expectedGen !== generation) return;
        onDone();
      }, Math.min(18_000, Math.max(2_200, clean.length * 75)));
      return;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        const utter = new SpeechSynthesisUtterance(clean);
        utter.lang = 'tr-TR';
        utter.onend = () => {
          if (expectedGen === generation) onDone();
        };
        utter.onerror = () => {
          if (expectedGen === generation) onDone();
        };
        setPlaying(true);
        window.speechSynthesis.speak(utter);
        return;
      } catch {
        // yoksay
      }
    }
    onDone();
  };

  const playSingleItem = (item: ReplyAudioChunkInput, expectedGen: number): void => {
    cleanupCurrentAudioElement();
    const onItemDone = (): void => {
      if (expectedGen !== generation) return;
      cleanupCurrentAudioElement();
      playingNow = false;
      pumpNextChunk(expectedGen, false);
    };

    const b64 = item.audioBase64?.trim();
    if (!b64) {
      speakSingleFallback(item.fallbackText, expectedGen, onItemDone);
      return;
    }
    try {
      const clean =
        b64.startsWith('data:') && b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
      const raw = atob(clean);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        bytes[i] = raw.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: item.audioMimeType || 'audio/wav' });
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      activeAudio = audio;
      activeUrl = url;
      setPlaying(true);
      audio.onended = () => {
        if (activeAudio === audio && expectedGen === generation) {
          onItemDone();
        }
      };
      audio.onerror = () => {
        if (activeAudio === audio && expectedGen === generation) {
          cleanupCurrentAudioElement();
          speakSingleFallback(item.fallbackText, expectedGen, onItemDone);
        }
      };
      void audio.play().catch(() => {
        if (activeAudio === audio && expectedGen === generation) {
          cleanupCurrentAudioElement();
          speakSingleFallback(item.fallbackText, expectedGen, onItemDone);
        }
      });
    } catch {
      speakSingleFallback(item.fallbackText, expectedGen, onItemDone);
    }
  };

  const pumpNextChunk = (expectedGen: number, allowGapSkip: boolean): void => {
    if (expectedGen !== generation || playingNow) return;
    clearGapTimer();
    let targetIndex: number | null = null;
    if (chunkBuffer.has(nextExpectedIndex)) {
      targetIndex = nextExpectedIndex;
    } else if (allowGapSkip && chunkBuffer.size > 0) {
      targetIndex = Math.min(...chunkBuffer.keys());
    }
    if (targetIndex === null) {
      if (chunkBuffer.size > 0) {
        scheduleGapAdvance(expectedGen);
      } else {
        finishTurnIfDone(expectedGen);
      }
      return;
    }
    const nextItem = chunkBuffer.get(targetIndex);
    chunkBuffer.delete(targetIndex);
    nextExpectedIndex = targetIndex + 1;
    if (!nextItem) {
      finishTurnIfDone(expectedGen);
      return;
    }
    playSingleItem(nextItem, expectedGen);
  };

  const enqueueChunk = (chunk: ReplyAudioChunkInput): void => {
    const turnKey = (chunk.turnId?.trim() || chunk.messageId?.trim() || 'default');
    const switchingTurn = activeTurnKey !== '' && activeTurnKey !== turnKey;
    if (switchingTurn) {
      stop();
    }
    if (activeTurnKey === '') {
      activeTurnKey = turnKey;
      nextExpectedIndex = 0;
      finalChunkSeen = false;
      turnAutoRelisten = false;
      generation += 1;
    }
    const expectedGen = generation;
    if (chunk.autoRelisten) {
      turnAutoRelisten = true;
    }
    if (chunk.onComplete) {
      turnOnComplete = chunk.onComplete;
    }
    const isChunked = chunk.chunkIndex !== undefined && chunk.chunkIndex >= 0;
    const idx = isChunked ? (chunk.chunkIndex as number) : nextExpectedIndex;
    const inferredFinal =
      chunk.isFinalChunk === true ||
      !isChunked ||
      (typeof chunk.chunkCount === 'number' && chunk.chunkCount > 0 && idx + 1 >= chunk.chunkCount);
    if (inferredFinal) {
      finalChunkSeen = true;
    }
    if (idx < nextExpectedIndex) {
      finishTurnIfDone(expectedGen);
      return;
    }
    if (chunk.audioBase64?.trim() || chunk.fallbackText?.trim()) {
      chunkBuffer.set(idx, chunk);
    } else if (inferredFinal && !playingNow && chunkBuffer.size === 0) {
      finishTurnIfDone(expectedGen);
      return;
    }
    if (!playingNow) {
      pumpNextChunk(expectedGen, false);
    }
  };

  return {
    play(options) {
      stop();
      enqueueChunk({
        ...options,
        chunkIndex: options.chunkIndex ?? 0,
        chunkCount: options.chunkCount ?? 1,
        isFinalChunk: options.isFinalChunk ?? true,
      });
    },
    enqueueChunk,
    isPlaying() {
      return playingNow;
    },
    stop,
  };
}
