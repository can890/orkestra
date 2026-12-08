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

export type HeySovraSettings = {
  wakeWordEnabled: boolean;
  autoSpeakReplies: boolean;
  announceTaskCompletions: boolean;
  atlasAccessEnabled: boolean;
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

export type HeySovraState = {
  messages: HeySovraMessage[];
  settings: HeySovraSettings;
  busy: boolean;
  modelLabel: string;
  activeConversationId?: string;
  conversations: HeySovraConversationSummary[];
  dispatchAgents: HeySovraDispatchAgentOption[];
};

export type HeySovraSendResult = {
  message: HeySovraMessage | null;
  state: HeySovraState;
  sessionEnded?: boolean;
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
};

export type HeySovraEvent = {
  type: 'state' | 'wake' | 'reply' | 'task-dispatched' | 'audio';
  channel?: HeySovraChannel;
  state?: HeySovraState;
  message?: HeySovraMessage | null;
  messageId?: string;
  audioBase64?: string;
  audioMimeType?: string;
  announcement?: boolean;
  announcementText?: string;
  wakeSource?: string;
  autoListen?: boolean;
  sessionEnded?: boolean;
};

export type HeySovraNativeInAppStartResult = {
  ok: boolean;
  pendingPermission?: boolean;
  error?: string;
};

export type HeySovraNativeInAppEvent =
  | { type: 'inapp-started' }
  | { type: 'inapp-level'; level: number }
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
  ignoringBatteryOptimizations: boolean;
  speakWhenLocked: boolean;
  state: HeySovraNativeState;
  lastTranscript: string;
  lastReply: string;
  lastError: string;
  lastConversationId: string;
  lastHostId: string;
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
  syncHosts?: (hostsJson: string) => boolean;
  requestBatteryOptimizationExemption?: () => boolean;
  requestOverlayPermission?: () => boolean;
  triggerListen?: () => boolean;
  startInAppListen?: () => string;
  stopInAppListen?: () => void;
  cancelInAppListen?: () => void;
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
    atlasAccessEnabled: true,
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
  if (!text && !dispatchedTask) return null;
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
  return {
    messages,
    settings: {
      wakeWordEnabled: settingsRaw['wakeWordEnabled'] === true,
      autoSpeakReplies: settingsRaw['autoSpeakReplies'] !== false,
      announceTaskCompletions: settingsRaw['announceTaskCompletions'] !== false,
      atlasAccessEnabled: settingsRaw['atlasAccessEnabled'] !== false,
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
  const audioBase64 = asString(raw['audioBase64']) || message?.audioBase64 || '';
  const audioMimeType = asString(raw['audioMimeType']) || message?.audioMimeType || '';
  const announcementText = asString(raw['announcementText']).trim();
  const wakeSource = asString(raw['wakeSource']);
  const sessionEnded = raw['sessionEnded'] === true || message?.intent === 'end_conversation';
  return {
    type,
    ...(channel ? { channel } : {}),
    ...(state ? { state } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(messageId ? { messageId } : {}),
    ...(audioBase64 ? { audioBase64 } : {}),
    ...(audioMimeType ? { audioMimeType } : {}),
    ...(typeof raw['announcement'] === 'boolean' ? { announcement: raw['announcement'] } : {}),
    ...(announcementText ? { announcementText } : {}),
    ...(wakeSource ? { wakeSource } : {}),
    ...(typeof raw['autoListen'] === 'boolean' ? { autoListen: raw['autoListen'] } : {}),
    ...(sessionEnded ? { sessionEnded: true } : {}),
  };
}

// ── Wire RPC İstemcisi ───────────────────────────────────────────────────────

export async function fetchHeySovraState(connection: HeySovraConnection): Promise<HeySovraState> {
  const raw = unwrapResult(await connection.call('heySovra.getState', { channel: 'mobile' }));
  return normalizeHeySovraState(raw);
}

export async function sendHeySovraMessage(
  connection: HeySovraConnection,
  input: { text: string; includeAudio?: boolean }
): Promise<HeySovraSendResult> {
  const raw = unwrapResult(
    await connection.call(
      'heySovra.sendMessage',
      {
        text: input.text,
        source: 'mobile',
        includeAudio: input.includeAudio ?? true,
      },
      { timeoutMs: 30_000 }
    )
  );
  if (!isRecord(raw)) {
    return { message: null, state: EMPTY_HEY_SOVRA_STATE };
  }
  const message = normalizeHeySovraMessage(raw['message']);
  const sessionEnded = raw['sessionEnded'] === true || message?.intent === 'end_conversation';
  return {
    message,
    state: normalizeHeySovraState(raw['state'] ?? raw),
    ...(sessionEnded ? { sessionEnded: true } : {}),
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
  }
): Promise<HeySovraVoiceClipResult> {
  if (input.pcm16Base64.length > HEY_SOVRA_MAX_PCM_BASE64) {
    throw new Error('Ses kaydı çok uzun; daha kısa konuşup tekrar dene.');
  }
  const raw = unwrapResult(
    await connection.call(
      'heySovra.processVoiceClip',
      {
        pcm16Base64: input.pcm16Base64,
        sampleRate: input.sampleRate ?? HEY_SOVRA_SAMPLE_RATE,
        mode: input.mode,
        source: input.source ?? 'mobile',
        includeAudio: input.includeAudio ?? true,
      },
      { timeoutMs: 30_000 }
    )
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
  return {
    transcript: asString(raw['transcript']),
    wakeDetected: raw['wakeDetected'] === true,
    commandText: asString(raw['commandText']),
    ...(reply ? { reply } : {}),
    ...(replyMessageId ? { replyMessageId } : {}),
    ...(audioBase64 ? { audioBase64 } : {}),
    ...(audioMimeType ? { audioMimeType } : {}),
    ...(sessionEnded ? { sessionEnded: true } : {}),
    state: normalizeHeySovraState(raw['state']),
  };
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

export type HeySovraSettingsPatch = {
  autoSpeakReplies?: boolean;
  announceTaskCompletions?: boolean;
  atlasAccessEnabled?: boolean;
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
  return {
    supported: true,
    enabled: parsed['enabled'] === true,
    running: parsed['running'] === true,
    hasMicPermission: parsed['hasMicPermission'] === true,
    hasOverlayPermission: parsed['hasOverlayPermission'] !== false,
    ignoringBatteryOptimizations: parsed['ignoringBatteryOptimizations'] === true,
    speakWhenLocked: parsed['speakWhenLocked'] !== false,
    state,
    lastTranscript: asString(parsed['lastTranscript']),
    lastReply: asString(parsed['lastReply']),
    lastError: asString(parsed['lastError']),
    lastConversationId: asString(parsed['lastConversationId']),
    lastHostId: asString(parsed['lastHostId']),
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
    case 'inapp-started':
      return { type: 'inapp-started' };
    case 'inapp-level': {
      const level = asNumber(raw['level'], 0);
      return { type: 'inapp-level', level: Math.max(0, Math.min(1, level)) };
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

export function subscribeHeySovraNativeInAppEvents(
  listener: (event: HeySovraNativeInAppEvent) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  let lastPayloadRef: unknown = null;
  const handle = (payload: unknown): void => {
    if (!isRecord(payload)) return;
    if (payload === lastPayloadRef) return;
    const parsed = parseHeySovraNativeInAppEvent(payload);
    if (!parsed) return;
    lastPayloadRef = payload;
    listener(parsed);
  };
  const prev = window.__sovraHeySovraEvent;
  window.__sovraHeySovraEvent = (payload) => {
    prev?.(payload);
    handle(payload);
  };
  const onDomEvent = (event: Event): void => {
    handle((event as CustomEvent).detail);
  };
  window.addEventListener('sovra:hey-sovra', onDomEvent);
  return () => {
    window.removeEventListener('sovra:hey-sovra', onDomEvent);
    if (window.__sovraHeySovraEvent) {
      window.__sovraHeySovraEvent = prev;
    }
  };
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
  if (typeof window === 'undefined') return () => {};
  let lastPayloadRef: unknown = null;
  const handle = (payload: unknown): void => {
    if (!isRecord(payload)) return;
    if (payload === lastPayloadRef) return;
    const type = asString(payload['type']);
    if (type.startsWith('inapp-')) return;
    lastPayloadRef = payload;
    listener(parseHeySovraNativeStatus(payload), payload);
  };
  const prev = window.__sovraHeySovraEvent;
  window.__sovraHeySovraEvent = (payload) => {
    prev?.(payload);
    handle(payload);
  };
  const onDomEvent = (event: Event): void => {
    handle((event as CustomEvent).detail);
  };
  window.addEventListener('sovra:hey-sovra', onDomEvent);
  return () => {
    window.removeEventListener('sovra:hey-sovra', onDomEvent);
    if (window.__sovraHeySovraEvent) {
      window.__sovraHeySovraEvent = prev;
    }
  };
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
  const maxDurationMs = options?.maxDurationMs ?? 10_000;
  const silenceStopMs = options?.silenceStopMs ?? 1_300;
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
    let totalSamples = 0;
    let heardSpeech = false;
    let noiseFloor = 0.004;
    let lastSpeechAt = Date.now();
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
      if (cancelled || totalSamples < HEY_SOVRA_SAMPLE_RATE / 4) {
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
          autoGainControl: true,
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
          options?.onLevel?.(level);

          const pcm = downsampleToPcm16(input, inputRate, HEY_SOVRA_SAMPLE_RATE);
          chunks.push(pcm);
          totalSamples += pcm.length;

          const now = Date.now();
          if (rms >= (heardSpeech ? threshold * 0.72 : threshold)) {
            heardSpeech = true;
            lastSpeechAt = now;
          } else {
            if (!heardSpeech) {
              noiseFloor = Math.min(0.04, Math.max(0.001, noiseFloor * 0.94 + rms * 0.06));
            }
            if (heardSpeech && now - lastSpeechAt >= silenceStopMs) {
              finalize();
            } else if (!heardSpeech && now - startedAt >= 5_500) {
              finalize();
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

// ── Sesli Yanıt Oynatıcı (Base64 Audio + Yerel TTS Yedeği) ───────────────────

export type ReplyAudioPlayer = {
  play(options: { audioBase64?: string; audioMimeType?: string; fallbackText?: string }): void;
  stop(): void;
};

export function createReplyAudioPlayer(onPlayingChange?: (playing: boolean) => void): ReplyAudioPlayer {
  let activeAudio: HTMLAudioElement | null = null;
  let activeUrl: string | null = null;

  const stop = (): void => {
    if (activeAudio) {
      try {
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
    onPlayingChange?.(false);
  };

  const speakFallback = (text?: string): void => {
    const clean = text?.trim();
    if (!clean) {
      onPlayingChange?.(false);
      return;
    }
    const bridge = nativeBridge();
    if (bridge?.speakText) {
      onPlayingChange?.(true);
      bridge.speakText(clean);
      setTimeout(() => onPlayingChange?.(false), Math.min(18_000, Math.max(2_200, clean.length * 75)));
      return;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        const utter = new SpeechSynthesisUtterance(clean);
        utter.lang = 'tr-TR';
        utter.onend = () => onPlayingChange?.(false);
        utter.onerror = () => onPlayingChange?.(false);
        onPlayingChange?.(true);
        window.speechSynthesis.speak(utter);
        return;
      } catch {
        // yoksay
      }
    }
    onPlayingChange?.(false);
  };

  return {
    play(options) {
      stop();
      const b64 = options.audioBase64?.trim();
      if (!b64) {
        speakFallback(options.fallbackText);
        return;
      }
      try {
        const clean = b64.startsWith('data:') && b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
        const raw = atob(clean);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i += 1) {
          bytes[i] = raw.charCodeAt(i);
        }
        const blob = new Blob([bytes], { type: options.audioMimeType || 'audio/wav' });
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        activeAudio = audio;
        activeUrl = url;
        onPlayingChange?.(true);
        audio.onended = () => {
          if (activeAudio === audio) stop();
        };
        audio.onerror = () => {
          if (activeAudio === audio) {
            stop();
            speakFallback(options.fallbackText);
          }
        };
        void audio.play().catch(() => {
          if (activeAudio === audio) {
            stop();
            speakFallback(options.fallbackText);
          }
        });
      } catch {
        speakFallback(options.fallbackText);
      }
    },
    stop,
  };
}
