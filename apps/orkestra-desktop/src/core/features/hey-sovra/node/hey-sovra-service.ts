import { randomUUID } from 'node:crypto';
import { createEventStreamHost } from '@orkestra/wire/live';
import type { Logger } from '@orkestra/shared/logger';
import {
  DEFAULT_HEY_SOVRA_HOTKEY,
  DEFAULT_HEY_SOVRA_MODEL_ID,
  heySovraContract,
  type HeySovraChannel,
  type HeySovraChannelInput,
  type HeySovraDispatchedTask,
  type HeySovraListeningState,
  type HeySovraMessage,
  type HeySovraProcessVoiceClipInput,
  type HeySovraProcessVoiceClipOutput,
  type HeySovraSendMessageInput,
  type HeySovraSendMessageOutput,
  type HeySovraSetSettingsInput,
  type HeySovraSource,
  type HeySovraState,
  type HeySovraTriggerWakeInput,
  type HeySovraWakeSource,
} from '@core/features/hey-sovra/api/contract';
import type { CreateTaskParams, CreateTaskSuccess, CreateTaskError } from '@core/primitives/tasks/api';
import type { Result } from '@orkestra/shared';
import type { AppDb } from '@core/services/app-db/node/db';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import type { Transcription, VoiceError } from '@core/features/voice/api/contract';
import {
  normalizeHydrogenModelId,
  type HydrogenProjectRef,
  type HydrogenRouter,
} from './hydrogen-router';
import type { MacWakeDaemonStatus } from './mac-wake-daemon';
import { detectHeySovraWake } from './wake-word';

const MAX_STORED_MESSAGES = 60;
const MAX_REPLY_AUDIO_BYTES = Math.floor(2.5 * 1024 * 1024);
const STREAM_CHUNK_RAW_BYTES = 160_000;
const DEFAULT_PROVIDER_ID = 'antigravity';
const DEFAULT_LISTEN_WATCHDOG_MS = 16_000;

export function resolveChannelForSource(source?: HeySovraSource): HeySovraChannel {
  return source === 'mobile' || source === 'wake-mobile' ? 'mobile' : 'desktop';
}

export type HeySovraPersistedSettings = {
  wakeWordEnabled: boolean;
  autoSpeakDesktop: boolean;
  autoSpeakMobile: boolean;
  /** Eski kayıtlarla uyumluluk için tutulur (`autoSpeakDesktop` ile aynıdır). */
  autoSpeakReplies?: boolean;
  modelId: string;
  lastWakeAt: number | null;
};

const DEFAULT_SETTINGS: HeySovraPersistedSettings = {
  wakeWordEnabled: false,
  autoSpeakDesktop: true,
  autoSpeakMobile: true,
  autoSpeakReplies: true,
  modelId: DEFAULT_HEY_SOVRA_MODEL_ID,
  lastWakeAt: null,
};

export type HeySovraStore = {
  getHistory(channel: HeySovraChannel): Promise<HeySovraMessage[]>;
  setHistory(channel: HeySovraChannel, messages: readonly HeySovraMessage[]): Promise<void>;
  getSettings(): Promise<HeySovraPersistedSettings>;
  setSettings(settings: HeySovraPersistedSettings): Promise<void>;
};

type HeySovraKvSchema = {
  history: HeySovraMessage[];
  historyDesktop: HeySovraMessage[];
  historyMobile: HeySovraMessage[];
  settings: Partial<HeySovraPersistedSettings>;
};

export function createDbHeySovraStore(db: AppDb, logger?: Logger): HeySovraStore {
  const kv = new AppDbKeyValueStore<HeySovraKvSchema>(db, 'hey-sovra', logger);
  return {
    async getHistory(channel) {
      const key = channel === 'mobile' ? 'historyMobile' : 'historyDesktop';
      const stored = await kv.get(key).catch(() => null);
      if (Array.isArray(stored)) {
        return stored.slice(-MAX_STORED_MESSAGES).map(stripAudioFields);
      }
      // Eski tekil `history` anahtarı yalnızca masaüstü kanalına taşınır; mobile asla sızdırılmaz.
      if (channel === 'desktop') {
        const legacy = await kv.get('history').catch(() => null);
        if (Array.isArray(legacy)) {
          const migrated = legacy.slice(-MAX_STORED_MESSAGES).map(stripAudioFields);
          await kv.set('historyDesktop', migrated).catch(() => {});
          return migrated;
        }
      }
      return [];
    },
    async setHistory(channel, messages) {
      const key = channel === 'mobile' ? 'historyMobile' : 'historyDesktop';
      const sanitized = messages.slice(-MAX_STORED_MESSAGES).map(stripAudioFields);
      await kv.set(key, sanitized);
    },
    async getSettings() {
      const stored = await kv.get('settings').catch(() => null);
      const legacyAutoSpeak =
        typeof stored?.autoSpeakReplies === 'boolean' ? stored.autoSpeakReplies : undefined;
      const autoSpeakDesktop =
        typeof stored?.autoSpeakDesktop === 'boolean'
          ? stored.autoSpeakDesktop
          : (legacyAutoSpeak ?? DEFAULT_SETTINGS.autoSpeakDesktop);
      const autoSpeakMobile =
        typeof stored?.autoSpeakMobile === 'boolean'
          ? stored.autoSpeakMobile
          : (legacyAutoSpeak ?? DEFAULT_SETTINGS.autoSpeakMobile);
      return {
        wakeWordEnabled:
          typeof stored?.wakeWordEnabled === 'boolean'
            ? stored.wakeWordEnabled
            : DEFAULT_SETTINGS.wakeWordEnabled,
        autoSpeakDesktop,
        autoSpeakMobile,
        autoSpeakReplies: autoSpeakDesktop,
        modelId: normalizeHydrogenModelId(stored?.modelId),
        lastWakeAt: typeof stored?.lastWakeAt === 'number' ? stored.lastWakeAt : null,
      };
    },
    async setSettings(settings) {
      await kv.set('settings', settings);
    },
  };
}

export type HeySovraProjectRecord = HydrogenProjectRef & {
  readonly baseRef?: string | null;
  readonly repositoryWorkspaceId?: string | null;
};

export type HeySovraStreamingSttPort = {
  startSession(options?: {
    hotwords?: readonly string[];
    signal?: AbortSignal;
  }): Promise<Result<{ sessionId: string; sampleRate: number }, VoiceError>>;
  pushChunk(input: {
    sessionId: string;
    pcm16Base64: string;
    sampleRate?: number;
    signal?: AbortSignal;
  }): Promise<Result<{ text: string; isEndpoint: boolean }, VoiceError>>;
  finishSession(
    sessionId: string,
    signal?: AbortSignal
  ): Promise<Result<Transcription, VoiceError>>;
  cancelSession(sessionId: string): Promise<void>;
};

export type HeySovraSynthesizedSpeech = {
  bytes: Uint8Array;
  mimeType: string;
  durationMs?: number;
};

export type HeySovraVoicePort = {
  streamingStt?: HeySovraStreamingSttPort;
  startDictationStream?: (
    input?: { language?: string }
  ) => Promise<Result<{ sessionId: string; sampleRate: number }, VoiceError>>;
  pushDictationChunk?: (input: {
    sessionId: string;
    pcm16Base64: string;
    sampleRate?: number;
  }) => Promise<Result<{ text: string; isEndpoint: boolean }, VoiceError>>;
  finishDictationStream?: (
    sessionId: string
  ) => Promise<Result<{ text: string; languageCode?: string }, VoiceError>>;
  cancelDictationStream?: (sessionId: string) => Promise<void>;
  synthesize: (input: { text: string }) => Promise<Result<HeySovraSynthesizedSpeech, VoiceError>>;
};

export type HeySovraTaskDispatcher = {
  createTask(params: CreateTaskParams): Promise<Result<CreateTaskSuccess, CreateTaskError>>;
};

export type HeySovraDaemonPort = {
  getStatus(): Promise<MacWakeDaemonStatus>;
  installLaunchAgent(): Promise<MacWakeDaemonStatus>;
  uninstallLaunchAgent(): Promise<MacWakeDaemonStatus>;
  setSuppressUntil?(untilMs: number): Promise<void>;
  updateBridgeMeta?(meta: {
    suppressUntilMs?: number;
    hotwords?: readonly string[];
  }): Promise<void>;
};

export type HeySovraServiceDeps = {
  readonly store: HeySovraStore;
  readonly router: Pick<HydrogenRouter, 'route' | 'dispose'>;
  readonly voice: HeySovraVoicePort;
  readonly taskService: HeySovraTaskDispatcher;
  readonly listProjects: () => Promise<readonly HeySovraProjectRecord[]>;
  readonly resolveDefaultProvider?: () => Promise<string>;
  readonly daemon?: HeySovraDaemonPort;
  readonly showMainWindow?: () => void;
  readonly hotkey?: string;
  readonly listenWatchdogMs?: number;
  readonly now?: () => number;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
};

type ChannelRuntime = {
  messages: HeySovraMessage[];
  busy: boolean;
  listeningState: HeySovraListeningState;
  lastError: string | null;
  chain: Promise<unknown>;
  listenWatchdog: ReturnType<typeof setTimeout> | null;
};

function createChannelRuntime(initialListeningState: HeySovraListeningState): ChannelRuntime {
  return {
    messages: [],
    busy: false,
    listeningState: initialListeningState,
    lastError: null,
    chain: Promise.resolve(),
    listenWatchdog: null,
  };
}

function stripAudioFields(message: HeySovraMessage): HeySovraMessage {
  const { audioBase64: _a, audioMimeType: _m, ...clean } = message;
  return clean;
}

function buildWorktreeBranchName(title: string): string {
  const slug = title
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/ç/g, 'c')
    .replace(/ğ/g, 'g')
    .replace(/ö/g, 'o')
    .replace(/ş/g, 's')
    .replace(/ü/g, 'u')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const suffix = randomUUID().slice(0, 6);
  return `hey-sovra/${slug || 'gorev'}-${suffix}`;
}

function splitPcm16Base64Chunks(pcm16Base64: string): string[] {
  const raw = Buffer.from(pcm16Base64, 'base64');
  if (raw.byteLength === 0) return [];
  if (raw.byteLength <= STREAM_CHUNK_RAW_BYTES) {
    return [raw.toString('base64')];
  }
  const chunks: string[] = [];
  // PCM16 her örnek 2 bayt olduğu için parça sınırını çift bayta hizala.
  const step = STREAM_CHUNK_RAW_BYTES - (STREAM_CHUNK_RAW_BYTES % 2);
  for (let offset = 0; offset < raw.byteLength; offset += step) {
    chunks.push(raw.subarray(offset, Math.min(raw.byteLength, offset + step)).toString('base64'));
  }
  return chunks;
}

function estimateSpeechDurationMs(replyText: string, durationMs?: number): number {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.min(25_000, Math.round(durationMs) + 1_500);
  }
  return Math.min(20_000, Math.max(3_000, replyText.length * 75 + 1_500));
}

export class HeySovraService {
  readonly eventHost = createEventStreamHost(heySovraContract.events);

  private readonly channels: Record<HeySovraChannel, ChannelRuntime> = {
    desktop: createChannelRuntime('off'),
    mobile: createChannelRuntime('idle'),
  };
  private settings: HeySovraPersistedSettings = { ...DEFAULT_SETTINGS };
  private hydrated = false;
  private hydratePromise: Promise<void> | null = null;
  private disposed = false;
  private daemonStatus: MacWakeDaemonStatus = {
    supported: process.platform === 'darwin',
    installed: false,
    running: false,
    plistPath: '',
    bridgePort: null,
  };
  private lastSyncedHotwordsKey = '';

  constructor(private readonly deps: HeySovraServiceDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get hotkey(): string {
    return this.deps.hotkey ?? DEFAULT_HEY_SOVRA_HOTKEY;
  }

  private get listenWatchdogMs(): number {
    return this.deps.listenWatchdogMs ?? DEFAULT_LISTEN_WATCHDOG_MS;
  }

  private idleStateFor(channel: HeySovraChannel): HeySovraListeningState {
    if (channel === 'mobile') return 'idle';
    return this.settings.wakeWordEnabled || this.daemonStatus.running ? 'idle' : 'off';
  }

  private autoSpeakFor(channel: HeySovraChannel): boolean {
    return channel === 'mobile' ? this.settings.autoSpeakMobile : this.settings.autoSpeakDesktop;
  }

  private exclusiveForChannel<T>(channel: HeySovraChannel, work: () => Promise<T>): Promise<T> {
    const ch = this.channels[channel];
    const next = ch.chain.then(work, work);
    ch.chain = next.catch(() => {});
    return next;
  }

  private clearListenWatchdog(channel: HeySovraChannel): void {
    const ch = this.channels[channel];
    if (ch.listenWatchdog) {
      clearTimeout(ch.listenWatchdog);
      ch.listenWatchdog = null;
    }
  }

  private armListenWatchdog(channel: HeySovraChannel): void {
    this.clearListenWatchdog(channel);
    if (this.disposed || this.listenWatchdogMs <= 0) return;
    const ch = this.channels[channel];
    ch.listenWatchdog = setTimeout(() => {
      ch.listenWatchdog = null;
      if (this.disposed) return;
      if (ch.listeningState === 'listening' || ch.listeningState === 'wake-detected') {
        ch.listeningState = this.idleStateFor(channel);
        this.emitState(channel);
      }
    }, this.listenWatchdogMs);
    ch.listenWatchdog.unref();
  }

  private setListeningState(channel: HeySovraChannel, nextState: HeySovraListeningState): void {
    const ch = this.channels[channel];
    ch.listeningState = nextState;
    if (nextState === 'listening' || nextState === 'wake-detected') {
      this.armListenWatchdog(channel);
    } else {
      this.clearListenWatchdog(channel);
    }
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    if (!this.hydratePromise) {
      this.hydratePromise = (async () => {
        const [desktopHistory, mobileHistory, settings, daemonStatus] = await Promise.all([
          this.deps.store.getHistory('desktop'),
          this.deps.store.getHistory('mobile'),
          this.deps.store.getSettings(),
          this.deps.daemon?.getStatus().catch(() => null) ?? Promise.resolve(null),
        ]);
        this.channels.desktop.messages = desktopHistory
          .slice(-MAX_STORED_MESSAGES)
          .map(stripAudioFields);
        this.channels.mobile.messages = mobileHistory
          .slice(-MAX_STORED_MESSAGES)
          .map(stripAudioFields);
        this.settings = settings;
        if (daemonStatus) this.daemonStatus = daemonStatus;
        this.channels.desktop.listeningState = this.idleStateFor('desktop');
        this.channels.mobile.listeningState = this.idleStateFor('mobile');
        this.hydrated = true;
      })();
    }
    await this.hydratePromise;
  }

  private async refreshDaemonStatus(): Promise<void> {
    if (!this.deps.daemon) return;
    try {
      this.daemonStatus = await this.deps.daemon.getStatus();
    } catch {
      // Eski durumla devam et
    }
  }

  private syncDaemonHotwords(projects: readonly HeySovraProjectRecord[]): void {
    const updateMeta = this.deps.daemon?.updateBridgeMeta;
    if (!updateMeta) return;
    const hotwords = [
      'Hey Sovra',
      'Sovra',
      ...projects.map((p) => p.name.trim()).filter((name) => name.length >= 2),
    ];
    const key = hotwords.join('\u0000');
    if (key === this.lastSyncedHotwordsKey) return;
    this.lastSyncedHotwordsKey = key;
    void updateMeta.call(this.deps.daemon, { hotwords }).catch(() => {});
  }

  private suppressDaemonFor(durationMs: number): void {
    const untilMs = this.now() + Math.max(500, durationMs);
    if (this.deps.daemon?.setSuppressUntil) {
      void this.deps.daemon.setSuppressUntil(untilMs).catch(() => {});
      return;
    }
    if (this.deps.daemon?.updateBridgeMeta) {
      void this.deps.daemon.updateBridgeMeta({ suppressUntilMs: untilMs }).catch(() => {});
    }
  }

  private buildState(channel: HeySovraChannel): HeySovraState {
    const ch = this.channels[channel];
    return {
      channel,
      messages: ch.messages.map((m) => ({ ...m })),
      busy: ch.busy,
      wakeWordEnabled: this.settings.wakeWordEnabled,
      backgroundDaemonInstalled: this.daemonStatus.installed,
      backgroundDaemonRunning: this.daemonStatus.running,
      listeningState: ch.listeningState,
      lastWakeAt: this.settings.lastWakeAt,
      lastError: ch.lastError,
      modelId: this.settings.modelId,
      autoSpeakReplies: this.autoSpeakFor(channel),
      hotkey: this.hotkey,
    };
  }

  private emitState(channel: HeySovraChannel): void {
    this.eventHost.emit(undefined, {
      type: 'state',
      channel,
      state: this.buildState(channel),
    });
  }

  async getState(input?: HeySovraChannelInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input?.channel ?? 'desktop';
    await this.ensureHydrated();
    await this.refreshDaemonStatus();
    return this.buildState(channel);
  }

  async clearHistory(input?: HeySovraChannelInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input?.channel ?? 'desktop';
    return this.exclusiveForChannel(channel, async () => {
      await this.ensureHydrated();
      const ch = this.channels[channel];
      ch.messages = [];
      ch.lastError = null;
      await this.deps.store.setHistory(channel, []);
      const state = this.buildState(channel);
      this.eventHost.emit(undefined, { type: 'state', channel, state });
      return state;
    });
  }

  async cancelListen(input?: HeySovraChannelInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input?.channel ?? 'desktop';
    await this.ensureHydrated();
    const ch = this.channels[channel];
    this.clearListenWatchdog(channel);
    if (ch.listeningState === 'listening' || ch.listeningState === 'wake-detected') {
      ch.listeningState = this.idleStateFor(channel);
    }
    const state = this.buildState(channel);
    this.eventHost.emit(undefined, { type: 'state', channel, state });
    return state;
  }

  async setSettings(input: HeySovraSetSettingsInput): Promise<HeySovraState> {
    const channel: HeySovraChannel = input.channel ?? 'desktop';
    return this.exclusiveForChannel(channel, async () => {
      await this.ensureHydrated();
      const next: HeySovraPersistedSettings = { ...this.settings };
      if (typeof input.wakeWordEnabled === 'boolean') {
        next.wakeWordEnabled = input.wakeWordEnabled;
      }
      if (typeof input.autoSpeakReplies === 'boolean') {
        if (channel === 'mobile') {
          next.autoSpeakMobile = input.autoSpeakReplies;
        } else {
          next.autoSpeakDesktop = input.autoSpeakReplies;
          next.autoSpeakReplies = input.autoSpeakReplies;
        }
      }
      if (typeof input.modelId === 'string' && input.modelId.trim()) {
        next.modelId = normalizeHydrogenModelId(input.modelId);
      }

      if (typeof input.installBackgroundDaemon === 'boolean' && this.deps.daemon) {
        this.daemonStatus = input.installBackgroundDaemon
          ? await this.deps.daemon.installLaunchAgent()
          : await this.deps.daemon.uninstallLaunchAgent();
        if (input.installBackgroundDaemon && this.daemonStatus.reason) {
          this.channels.desktop.lastError = this.daemonStatus.reason;
        } else {
          this.channels.desktop.lastError = null;
        }
      }

      this.settings = next;
      const ch = this.channels[channel];
      if (channel === 'desktop' && !ch.busy && ch.listeningState !== 'listening' && ch.listeningState !== 'wake-detected') {
        this.setListeningState('desktop', this.idleStateFor('desktop'));
      }
      await this.deps.store.setSettings(this.settings);
      const state = this.buildState(channel);
      this.eventHost.emit(undefined, { type: 'state', channel, state });
      return state;
    });
  }

  async triggerWake(input?: HeySovraTriggerWakeInput): Promise<HeySovraState> {
    await this.ensureHydrated();
    const channel: HeySovraChannel = 'desktop';
    const wakeSource: HeySovraWakeSource = input?.source ?? 'desktop';
    const commandText = input?.commandText?.trim() ?? '';
    const phase = input?.phase;
    const daemonCapturing = Boolean(input?.daemonCapturing);

    // İptal fazında pencereyi öne getirme ve hata gösterme; yalnızca dinlemeyi temizle.
    if (phase === 'cancelled') {
      this.clearListenWatchdog(channel);
      const ch = this.channels.desktop;
      if (!ch.busy) {
        ch.listeningState = this.idleStateFor(channel);
      }
      const state = this.buildState(channel);
      this.eventHost.emit(undefined, { type: 'state', channel, state });
      return state;
    }

    this.deps.showMainWindow?.();

    if (phase === 'listening') {
      await this.exclusiveForChannel(channel, async () => {
        this.settings = { ...this.settings, lastWakeAt: this.now() };
        this.channels.desktop.lastError = null;
        this.setListeningState(channel, 'listening');
        await this.deps.store.setSettings(this.settings);
        this.eventHost.emit(undefined, {
          type: 'wake',
          channel,
          state: this.buildState(channel),
          wakeSource,
          autoListen: !daemonCapturing,
          daemonCapturing,
        });
      });
      return this.buildState(channel);
    }

    if (phase === 'command' || commandText) {
      await this.exclusiveForChannel(channel, async () => {
        this.settings = { ...this.settings, lastWakeAt: this.now() };
        this.channels.desktop.lastError = null;
        this.setListeningState(channel, commandText ? 'thinking' : this.idleStateFor(channel));
        await this.deps.store.setSettings(this.settings);
        this.eventHost.emit(undefined, {
          type: 'wake',
          channel,
          state: this.buildState(channel),
          wakeSource,
          autoListen: false,
        });
      });

      if (commandText) {
        const source: HeySovraSource = wakeSource === 'daemon' ? 'wake-mac' : 'desktop';
        const result = await this.sendMessage({
          text: commandText,
          source,
          includeAudio: this.autoSpeakFor(channel),
        });
        return result.state;
      }

      return this.buildState(channel);
    }

    await this.exclusiveForChannel(channel, async () => {
      this.settings = { ...this.settings, lastWakeAt: this.now() };
      this.channels.desktop.lastError = null;
      this.setListeningState(channel, 'wake-detected');
      await this.deps.store.setSettings(this.settings);
      this.eventHost.emit(undefined, {
        type: 'wake',
        channel,
        state: this.buildState(channel),
        wakeSource,
        autoListen: true,
        ...(daemonCapturing ? { daemonCapturing: true } : {}),
      });
    });

    return this.buildState(channel);
  }

  async sendMessage(input: HeySovraSendMessageInput): Promise<HeySovraSendMessageOutput> {
    const channel = resolveChannelForSource(input.source);
    return this.exclusiveForChannel(channel, async () => this.sendMessageUnlocked(input));
  }

  async processVoiceClip(
    input: HeySovraProcessVoiceClipInput
  ): Promise<HeySovraProcessVoiceClipOutput> {
    const channel = resolveChannelForSource(input.source);
    return this.exclusiveForChannel(channel, async () => {
      await this.ensureHydrated();

      const projects = await this.deps.listProjects().catch(() => []);
      this.syncDaemonHotwords(projects);
      const hotwords = [
        'Hey Sovra',
        'Sovra',
        ...projects.map((p) => p.name).filter((name) => name.trim().length >= 2),
      ];

      this.setListeningState(channel, 'listening');
      this.emitState(channel);

      const transcript = await this.transcribePcm16Clip(
        channel,
        input.pcm16Base64,
        input.sampleRate ?? 16000,
        hotwords
      );

      if (input.mode === 'wake-check') {
        const wake = detectHeySovraWake(transcript);
        if (!wake.matched) {
          this.setListeningState(channel, this.idleStateFor(channel));
          return {
            transcript,
            wakeDetected: false,
            commandText: '',
            state: this.buildState(channel),
          };
        }

        this.settings = { ...this.settings, lastWakeAt: this.now() };
        this.channels[channel].lastError = null;
        await this.deps.store.setSettings(this.settings);

        if (!wake.commandText) {
          this.setListeningState(channel, 'wake-detected');
          const state = this.buildState(channel);
          this.eventHost.emit(undefined, {
            type: 'wake',
            channel,
            state,
            wakeSource: input.source,
            autoListen: true,
          });
          return {
            transcript,
            wakeDetected: true,
            commandText: '',
            state,
          };
        }

        this.eventHost.emit(undefined, {
          type: 'wake',
          channel,
          state: this.buildState(channel),
          wakeSource: input.source,
          autoListen: false,
        });

        const sent = await this.sendMessageUnlocked({
          text: wake.commandText,
          source: input.source,
          includeAudio: input.includeAudio,
        });
        return {
          transcript,
          wakeDetected: true,
          commandText: wake.commandText,
          reply: sent.message,
          ...(sent.message.audioBase64 ? { audioBase64: sent.message.audioBase64 } : {}),
          ...(sent.message.audioMimeType ? { audioMimeType: sent.message.audioMimeType } : {}),
          state: sent.state,
        };
      }

      // mode === 'command'
      const cleanCommand = transcript.trim();
      if (!cleanCommand) {
        this.setListeningState(channel, this.idleStateFor(channel));
        const state = this.buildState(channel);
        this.emitState(channel);
        return {
          transcript: '',
          wakeDetected: false,
          commandText: '',
          state,
        };
      }

      const sent = await this.sendMessageUnlocked({
        text: cleanCommand,
        source: input.source,
        includeAudio: input.includeAudio,
      });
      return {
        transcript: cleanCommand,
        wakeDetected: false,
        commandText: cleanCommand,
        reply: sent.message,
        ...(sent.message.audioBase64 ? { audioBase64: sent.message.audioBase64 } : {}),
        ...(sent.message.audioMimeType ? { audioMimeType: sent.message.audioMimeType } : {}),
        state: sent.state,
      };
    });
  }

  dispose(): void {
    this.disposed = true;
    this.clearListenWatchdog('desktop');
    this.clearListenWatchdog('mobile');
    this.deps.router.dispose();
  }

  private async sendMessageUnlocked(
    input: HeySovraSendMessageInput
  ): Promise<HeySovraSendMessageOutput> {
    await this.ensureHydrated();

    const text = input.text.trim();
    const source: HeySovraSource = input.source ?? 'desktop';
    const channel = resolveChannelForSource(source);
    const ch = this.channels[channel];
    const historyBefore = [...ch.messages];

    const userMessage: HeySovraMessage = {
      id: randomUUID(),
      role: 'user',
      text,
      createdAt: this.now(),
      source,
    };

    ch.messages = [...ch.messages, userMessage].slice(-MAX_STORED_MESSAGES);
    ch.busy = true;
    ch.lastError = null;
    this.setListeningState(channel, 'thinking');
    await this.deps.store.setHistory(channel, ch.messages);
    this.emitState(channel);

    try {
      const projects = await this.deps.listProjects().catch(() => []);
      this.syncDaemonHotwords(projects);
      const decision = await this.deps.router.route({
        userText: text,
        history: historyBefore,
        projects,
        modelId: this.settings.modelId,
      });

      let dispatchedTask: HeySovraDispatchedTask | undefined;
      let replyText = decision.reply;
      let finalIntent: HeySovraMessage['intent'] = decision.intent;

      if (decision.intent === 'dispatch_project_task' && decision.projectId) {
        const targetProject = projects.find((p) => p.id === decision.projectId);
        if (targetProject) {
          const provider =
            input.preferredProvider?.trim() ||
            (await this.deps.resolveDefaultProvider?.().catch(() => DEFAULT_PROVIDER_ID)) ||
            DEFAULT_PROVIDER_ID;
          const dispatched = await this.dispatchTaskToProject({
            project: targetProject,
            taskTitle: decision.taskTitle ?? text.slice(0, 80),
            agentPrompt: decision.agentPrompt ?? text,
            provider,
          });
          if (dispatched.ok) {
            dispatchedTask = dispatched.task;
          } else {
            finalIntent = 'clarify';
            replyText = `${targetProject.name} projesinde görevi açarken sorun yaşadım: ${dispatched.error}`;
          }
        }
      }

      const wantAudio = input.includeAudio ?? this.autoSpeakFor(channel);
      const needsInlineAudio = source === 'wake-mobile';
      let audioBase64: string | undefined;
      let audioMimeType: string | undefined;

      if (wantAudio && replyText.trim() && needsInlineAudio) {
        this.setListeningState(channel, 'speaking');
        this.emitState(channel);
        const synthesized = await this.synthesizeReplyAudio(replyText);
        if (synthesized) {
          audioBase64 = synthesized.audioBase64;
          audioMimeType = synthesized.audioMimeType;
        }
      }

      const persistedAssistantMessage: HeySovraMessage = {
        id: randomUUID(),
        role: 'assistant',
        text: replyText,
        createdAt: this.now(),
        source,
        intent: finalIntent,
        ...(dispatchedTask ? { dispatchedTask } : {}),
      };

      ch.messages = [...ch.messages, persistedAssistantMessage].slice(-MAX_STORED_MESSAGES);
      ch.busy = false;
      this.setListeningState(channel, this.idleStateFor(channel));
      await this.deps.store.setHistory(channel, ch.messages);

      const liveAssistantMessage: HeySovraMessage = {
        ...persistedAssistantMessage,
        ...(audioBase64 ? { audioBase64 } : {}),
        ...(audioMimeType ? { audioMimeType } : {}),
      };

      const state = this.buildState(channel);
      this.eventHost.emit(undefined, {
        type: dispatchedTask ? 'task-dispatched' : 'reply',
        channel,
        state,
        message: liveAssistantMessage,
      });

      // Etkileşimli masaüstü/mobil çağrılarda metni anında teslim et; TTS arka planda `audio` olayıyla gelir.
      if (wantAudio && replyText.trim() && !needsInlineAudio) {
        const messageId = persistedAssistantMessage.id;
        void this.synthesizeReplyAudio(replyText).then((synthesized) => {
          if (!synthesized || this.disposed) return;
          if (channel === 'desktop') {
            this.suppressDaemonFor(estimateSpeechDurationMs(replyText, synthesized.durationMs));
          }
          this.eventHost.emit(undefined, {
            type: 'audio',
            channel,
            state: this.buildState(channel),
            messageId,
            audioBase64: synthesized.audioBase64,
            audioMimeType: synthesized.audioMimeType,
          });
        });
      }

      return { message: liveAssistantMessage, state };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      ch.busy = false;
      ch.lastError = errorMessage;
      this.setListeningState(channel, 'error');
      this.deps.logger?.warn('Hey Sovra yanıtı üretilemedi', { channel, error: errorMessage });

      const fallbackMessage: HeySovraMessage = {
        id: randomUUID(),
        role: 'assistant',
        text: 'Şu an yanıt veremedim, birazdan tekrar dener misin?',
        createdAt: this.now(),
        source,
        intent: 'chat',
      };
      ch.messages = [...ch.messages, fallbackMessage].slice(-MAX_STORED_MESSAGES);
      await this.deps.store.setHistory(channel, ch.messages);

      const state = this.buildState(channel);
      this.eventHost.emit(undefined, {
        type: 'reply',
        channel,
        state,
        message: fallbackMessage,
      });
      return { message: fallbackMessage, state };
    }
  }

  private async dispatchTaskToProject(input: {
    project: HeySovraProjectRecord;
    taskTitle: string;
    agentPrompt: string;
    provider: string;
  }): Promise<
    { ok: true; task: HeySovraDispatchedTask } | { ok: false; error: string }
  > {
    const taskId = randomUUID();
    const conversationId = randomUUID();

    const makeParams = (workspaceConfig: CreateTaskParams['workspaceConfig']): CreateTaskParams => ({
      id: taskId,
      projectId: input.project.id,
      taskConfig: {
        version: '1',
        name: input.taskTitle,
        initialConversation: {
          id: conversationId,
          provider: input.provider,
          title: input.taskTitle,
          initialPrompt: input.agentPrompt,
          type: 'acp',
        },
      },
      workspaceConfig,
    });

    const attempts: CreateTaskParams['workspaceConfig'][] = [];
    const baseBranch = input.project.baseRef?.trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
    if (baseBranch) {
      attempts.push({
        version: '2',
        git: {
          kind: 'create-branch',
          branchName: buildWorktreeBranchName(input.taskTitle),
          fromBranch: { type: 'local', branch: baseBranch },
        },
        workspace: { kind: 'new-worktree' },
      });
    }
    if (input.project.repositoryWorkspaceId) {
      attempts.push({
        version: '2',
        git: { kind: 'none' },
        workspace: {
          kind: 'repository-instance',
          workspaceId: input.project.repositoryWorkspaceId,
        },
      });
    }
    if (attempts.length === 0) {
      attempts.push({
        version: '2',
        git: {
          kind: 'create-branch',
          branchName: buildWorktreeBranchName(input.taskTitle),
          fromBranch: { type: 'local', branch: 'main' },
        },
        workspace: { kind: 'new-worktree' },
      });
    }

    let lastError = 'Görev oluşturulamadı.';
    for (const workspaceConfig of attempts) {
      const result = await this.deps.taskService.createTask(makeParams(workspaceConfig));
      if (result.success) {
        return {
          ok: true,
          task: {
            projectId: input.project.id,
            projectName: input.project.name,
            taskId: result.data.task.id,
            conversationId: result.data.initialConversation?.id ?? conversationId,
            taskTitle: result.data.task.name,
            agentPrompt: input.agentPrompt,
            provider: input.provider,
          },
        };
      }
      lastError =
        'message' in result.error && typeof result.error.message === 'string'
          ? result.error.message
          : result.error.type;
    }

    return { ok: false, error: lastError };
  }

  private async transcribePcm16Clip(
    channel: HeySovraChannel,
    pcm16Base64: string,
    sampleRate: number,
    hotwords: readonly string[]
  ): Promise<string> {
    const chunks = splitPcm16Base64Chunks(pcm16Base64);
    if (chunks.length === 0) return '';

    const stt = this.deps.voice.streamingStt;
    if (stt) {
      const started = await stt.startSession({ hotwords });
      if (!started.success) {
        this.channels[channel].lastError =
          'message' in started.error ? started.error.message : 'Ses tanıma başlatılamadı.';
        return '';
      }
      const sessionId = started.data.sessionId;
      try {
        for (const chunk of chunks) {
          const pushed = await stt.pushChunk({ sessionId, pcm16Base64: chunk, sampleRate });
          if (!pushed.success) {
            await stt.cancelSession(sessionId).catch(() => {});
            return '';
          }
        }
        const finished = await stt.finishSession(sessionId);
        return finished.success ? finished.data.text.trim() : '';
      } catch {
        await stt.cancelSession(sessionId).catch(() => {});
        return '';
      }
    }

    // Yedek yol: doğrudan VoiceService dikte akışı
    if (
      this.deps.voice.startDictationStream &&
      this.deps.voice.pushDictationChunk &&
      this.deps.voice.finishDictationStream
    ) {
      const started = await this.deps.voice.startDictationStream({ language: 'tr' });
      if (!started.success) return '';
      const sessionId = started.data.sessionId;
      try {
        for (const chunk of chunks) {
          const pushed = await this.deps.voice.pushDictationChunk({
            sessionId,
            pcm16Base64: chunk,
            sampleRate,
          });
          if (!pushed.success) {
            await this.deps.voice.cancelDictationStream?.(sessionId).catch(() => {});
            return '';
          }
        }
        const finished = await this.deps.voice.finishDictationStream(sessionId);
        return finished.success ? finished.data.text.trim() : '';
      } catch {
        await this.deps.voice.cancelDictationStream?.(sessionId).catch(() => {});
        return '';
      }
    }

    return '';
  }

  private async synthesizeReplyAudio(
    text: string
  ): Promise<{ audioBase64: string; audioMimeType: string; durationMs?: number } | null> {
    try {
      const result = await this.deps.voice.synthesize({ text });
      if (!result.success) return null;
      if (result.data.bytes.byteLength === 0 || result.data.bytes.byteLength > MAX_REPLY_AUDIO_BYTES) {
        return null;
      }
      return {
        audioBase64: Buffer.from(result.data.bytes).toString('base64'),
        audioMimeType: result.data.mimeType,
        ...(typeof result.data.durationMs === 'number' ? { durationMs: result.data.durationMs } : {}),
      };
    } catch (error) {
      this.deps.logger?.warn('Hey Sovra sesli yanıt sentezlenemedi', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}
