import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { err, ok } from '@orkestra/shared';
import { deferred } from '@orkestra/shared/testing';
import type { HeySovraCommandRefinerPort } from './command-refiner';
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@core/primitives/agents/api';
import {
  HEY_SOVRA_CONVERSATION_TTL_MS,
  HEY_SOVRA_INACTIVITY_RESET_MS,
  heySovraProcessVoiceClipInputSchema,
  type HeySovraChannel,
  type HeySovraEvent,
  type HeySovraMessage,
} from '../api/contract';
import {
  HeySovraService,
  SPEAKER_LOCK_THRESHOLDS,
  extractFirstCompleteSentence,
  normalizeBaseRefToGitBranchRef,
  type HeySovraConversationMeta,
  type HeySovraDaemonPort,
  type HeySovraPersistedConversation,
  type HeySovraPersistedSettings,
  type HeySovraProjectRecord,
  type HeySovraStore,
  type HeySovraTaskCompletionNotification,
  type HeySovraTaskDispatcher,
  type HeySovraTrackedTask,
  type HeySovraVoicePort,
} from './hey-sovra-service';
import type {
  HydrogenAtlasPort,
  HydrogenRouteDecision,
  HydrogenRouter,
  HydrogenTaskCompletionSummaryInput,
  HydrogenTrackedTaskContext,
} from './hydrogen-router';

function createMemoryStore(options?: {
  withConversations?: boolean;
  initialConversations?: Partial<Record<HeySovraChannel, HeySovraPersistedConversation[]>>;
  initialTrackedTasks?: HeySovraTrackedTask[];
}): HeySovraStore & {
  savedHistoryByChannel: Record<HeySovraChannel, HeySovraMessage[]>;
  savedConversationsByChannel: Record<HeySovraChannel, HeySovraPersistedConversation[]>;
  savedTrackedTasks: HeySovraTrackedTask[];
  savedSettings: HeySovraPersistedSettings;
} {
  const store: HeySovraStore & {
    savedHistoryByChannel: Record<HeySovraChannel, HeySovraMessage[]>;
    savedConversationsByChannel: Record<HeySovraChannel, HeySovraPersistedConversation[]>;
    savedTrackedTasks: HeySovraTrackedTask[];
    savedSettings: HeySovraPersistedSettings;
  } = {
    savedHistoryByChannel: {
      desktop: [] as HeySovraMessage[],
      mobile: [] as HeySovraMessage[],
    },
    savedConversationsByChannel: {
      desktop: (options?.initialConversations?.desktop ?? []).map((c) => ({
        ...c,
        messages: c.messages.map((m) => ({ ...m })),
      })),
      mobile: (options?.initialConversations?.mobile ?? []).map((c) => ({
        ...c,
        messages: c.messages.map((m) => ({ ...m })),
      })),
    },
    savedTrackedTasks: (options?.initialTrackedTasks ?? []).map((t) => ({ ...t })),
    savedSettings: {
      wakeWordEnabled: false,
      autoSpeakDesktop: true,
      autoSpeakMobile: true,
      autoSpeakReplies: true,
      announceTaskCompletions: true,
      taskAnnouncementMode: 'voice-and-notification',
      taskAnnouncementScope: 'hey-sovra',
      atlasAccessEnabled: true,
      dispatchProvider: null,
      dispatchModel: null,
      dispatchEffort: null,
      dispatchPermissionMode: null,
      modelId: 'gemini-4-hydrogen-low',
      lastWakeAt: null,
      lastWakeDesktopAt: null,
      lastWakeMobileAt: null,
    } as HeySovraPersistedSettings,
    async getHistory(channel: HeySovraChannel) {
      return store.savedHistoryByChannel[channel].map((m) => ({ ...m }));
    },
    async setHistory(channel: HeySovraChannel, messages: readonly HeySovraMessage[]) {
      store.savedHistoryByChannel[channel] = messages.map((m) => ({ ...m }));
    },
    async getTrackedTasks() {
      return store.savedTrackedTasks.map((t) => ({ ...t }));
    },
    async setTrackedTasks(tasks: readonly HeySovraTrackedTask[]) {
      store.savedTrackedTasks = tasks.map((t) => ({ ...t }));
    },
    async getSettings() {
      return { ...store.savedSettings };
    },
    async setSettings(settings: HeySovraPersistedSettings) {
      store.savedSettings = { ...settings };
    },
  };

  if (options?.withConversations) {
    store.getConversations = async (channel: HeySovraChannel) =>
      store.savedConversationsByChannel[channel].map((c) => ({
        ...c,
        messages: c.messages.map((m) => ({ ...m })),
      }));
    store.setConversations = async (
      channel: HeySovraChannel,
      conversations: readonly HeySovraPersistedConversation[]
    ) => {
      store.savedConversationsByChannel[channel] = conversations.map((c) => ({
        ...c,
        messages: c.messages.map((m) => ({ ...m })),
      }));
    };
  }
  return store;
}

const PROJECTS: HeySovraProjectRecord[] = [
  {
    id: 'proj-can',
    name: 'cansellerai',
    path: '/Users/selim/projects/cansellerai',
    baseRef: 'main',
    repositoryWorkspaceId: 'ws-repo-can',
  },
];

function createFixture(overrides?: {
  decision?: HydrogenRouteDecision;
  routeImpl?: (input: {
    userText: string;
    history: readonly Pick<HeySovraMessage, 'role' | 'text'>[];
    recentTasks?: readonly HydrogenTrackedTaskContext[];
    atlasContext?: string | null;
    atlas?: Pick<HydrogenAtlasPort, 'lookup'>;
  }) => Promise<HydrogenRouteDecision>;
  atlas?: HydrogenAtlasPort;
  listDispatchAgents?: () => Array<{
    id: string;
    name: string;
    models: Array<{ id: string; name: string }>;
    efforts: Array<{ id: string; name: string }>;
  }>;
  startDispatchedConversation?: (conversationId: string) => Promise<void>;
  summarizeImpl?: (input: HydrogenTaskCompletionSummaryInput) => Promise<string>;
  readConversationLatestReply?: (conversationId: string) => Promise<string | null>;
  resolveConversationMeta?: (conversationId: string) => Promise<HeySovraConversationMeta | null>;
  hasDesktopWindowOpen?: () => boolean;
  showOverlayWindow?: (options?: { focus?: boolean }) => void;
  hideOverlayWindow?: () => void;
  isOverlayWindowVisible?: () => boolean;
  isMainWindowOnScreen?: () => boolean;
  playHostAudioFallback?: (audioBytes: Uint8Array, mimeType: string) => Promise<void>;
  onTaskCompletionNotification?: (
    notification: HeySovraTaskCompletionNotification
  ) => void | Promise<void>;
  subscribeEvents?: boolean;
  transcript?: string;
  ttsBytes?: Uint8Array;
  ttsFails?: boolean;
  ttsReady?: Promise<void>;
  listenWatchdogMs?: number;
  busyWatchdogMs?: number;
  now?: () => number;
  withConversationsStore?: boolean;
  initialConversations?: Partial<Record<HeySovraChannel, HeySovraPersistedConversation[]>>;
  initialTrackedTasks?: HeySovraTrackedTask[];
  createTaskImpl?: HeySovraTaskDispatcher['createTask'];
  finishSessionImpl?: NonNullable<HeySovraVoicePort['streamingStt']>['finishSession'];
  ttsDurationMs?: number;
  prewarmVoice?: () => void;
  commandRefiner?: HeySovraCommandRefinerPort;
}) {
  const store = createMemoryStore({
    withConversations: overrides?.withConversationsStore,
    initialConversations: overrides?.initialConversations,
    initialTrackedTasks: overrides?.initialTrackedTasks,
  });
  const route = vi.fn(
    overrides?.routeImpl ??
      (async () =>
        overrides?.decision ?? {
          intent: 'chat' as const,
          reply: 'Merhaba, senin için buradayım.',
        })
  );
  const summarizeTaskCompletion = vi.fn(
    overrides?.summarizeImpl ??
      (async (input: HydrogenTaskCompletionSummaryInput) =>
        `${input.projectName} projesindeki ${input.taskTitle} görevi ${input.outcome === 'error' ? 'hata verdi' : 'tamamlandı'}. ${input.rawReply ?? ''}`.trim())
  );
  const startSession = vi.fn(async () => ok({ sessionId: 'stt-1', sampleRate: 16000 }));
  const pushChunk = vi.fn(async () => ok({ text: overrides?.transcript ?? '', isEndpoint: false }));
  const finishSession = vi.fn(
    overrides?.finishSessionImpl ??
      (async () => ok({ text: overrides?.transcript ?? '', languageCode: 'tr' }))
  );
  const cancelSession = vi.fn(async () => {});
  const synthesize = vi.fn(async () => {
    if (overrides?.ttsReady) await overrides.ttsReady;
    if (overrides?.ttsFails) {
      return err({ type: 'local_tts_failed' as const, message: 'tts error' });
    }
    return ok({
      bytes: overrides?.ttsBytes ?? new Uint8Array([1, 2, 3, 4]),
      mimeType: 'audio/wav',
      ...(overrides?.ttsDurationMs !== undefined ? { durationMs: overrides.ttsDurationMs } : {}),
    });
  });

  const voice: HeySovraVoicePort = {
    streamingStt: { startSession, pushChunk, finishSession, cancelSession },
    synthesize,
  };

  const createTask: HeySovraTaskDispatcher['createTask'] =
    overrides?.createTaskImpl ??
    vi.fn<HeySovraTaskDispatcher['createTask']>(async (params) =>
      ok({
        task: {
          id: params.id,
          projectId: params.projectId,
          name: params.taskConfig.name,
          status: 'in_progress' as const,
          createdAt: '2026-12-08T10:00:00Z',
          updatedAt: '2026-12-08T10:00:00Z',
          statusChangedAt: '2026-12-08T10:00:00Z',
          isPinned: false,
          prs: [],
          conversations: {},
          type: 'task' as const,
        },
        initialConversation: params.taskConfig.initialConversation
          ? {
              id: params.taskConfig.initialConversation.id,
              projectId: params.projectId,
              taskId: params.id,
              title: params.taskConfig.initialConversation.title ?? '',
              provider: params.taskConfig.initialConversation.provider,
              providerId: params.taskConfig.initialConversation.provider,
              type: 'acp' as const,
              isInitialConversation: true,
              createdAt: '2026-12-08T10:00:00Z',
              updatedAt: '2026-12-08T10:00:00Z',
              lastInteractedAt: '2026-12-08T10:00:00Z',
            }
          : undefined,
      })
    );

  const daemon: HeySovraDaemonPort & {
    setSuppressUntil: ReturnType<typeof vi.fn>;
    updateBridgeMeta: ReturnType<typeof vi.fn>;
  } = {
    getStatus: vi.fn(async () => ({
      supported: true,
      installed: false,
      running: false,
      plistPath: '/Users/selim/Library/LaunchAgents/app.sovra.heysovra.plist',
      bridgePort: 43210,
    })),
    installLaunchAgent: vi.fn(async () => ({
      supported: true,
      installed: true,
      running: true,
      plistPath: '/Users/selim/Library/LaunchAgents/app.sovra.heysovra.plist',
      bridgePort: 43210,
    })),
    uninstallLaunchAgent: vi.fn(async () => ({
      supported: true,
      installed: false,
      running: false,
      plistPath: '/Users/selim/Library/LaunchAgents/app.sovra.heysovra.plist',
      bridgePort: 43210,
    })),
    setSuppressUntil: vi.fn(async () => {}),
    updateBridgeMeta: vi.fn(async () => {}),
  };

  const showMainWindow = vi.fn();
  const playHostAudioFallback =
    overrides?.playHostAudioFallback ?? vi.fn(async () => {});
  const onTaskCompletionNotification =
    overrides?.onTaskCompletionNotification ?? vi.fn(async () => {});
  const service = new HeySovraService({
    store,
    router: { route, summarizeTaskCompletion, dispose: vi.fn() },
    voice,
    taskService: { createTask },
    listProjects: async () => PROJECTS,
    ...(overrides?.commandRefiner ? { commandRefiner: overrides.commandRefiner } : {}),
    ...(overrides?.atlas ? { atlas: overrides.atlas } : {}),
    ...(overrides?.listDispatchAgents ? { listDispatchAgents: overrides.listDispatchAgents } : {}),
    ...(overrides?.startDispatchedConversation
      ? { startDispatchedConversation: overrides.startDispatchedConversation }
      : {}),
    onTaskCompletionNotification,
    resolveDefaultProvider: async () => 'antigravity',
    readConversationLatestReply: overrides?.readConversationLatestReply,
    resolveConversationMeta: overrides?.resolveConversationMeta,
    hasDesktopWindowOpen: overrides?.hasDesktopWindowOpen,
    playHostAudioFallback,
    replyReadRetryDelaysMs: [5, 5],
    daemon,
    showMainWindow,
    ...(overrides?.showOverlayWindow ? { showOverlayWindow: overrides.showOverlayWindow } : {}),
    ...(overrides?.hideOverlayWindow ? { hideOverlayWindow: overrides.hideOverlayWindow } : {}),
    ...(overrides?.isMainWindowOnScreen
      ? { isMainWindowOnScreen: overrides.isMainWindowOnScreen }
      : {}),
    ...(overrides?.isOverlayWindowVisible
      ? { isOverlayWindowVisible: overrides.isOverlayWindowVisible }
      : {}),
    listenWatchdogMs: overrides?.listenWatchdogMs,
    busyWatchdogMs: overrides?.busyWatchdogMs,
    ...(overrides?.prewarmVoice ? { prewarmVoice: overrides.prewarmVoice } : {}),
    now: overrides?.now ?? (() => 1_700_000_000_000),
  });

  const events: HeySovraEvent[] = [];
  let unsub: () => void = () => {};
  if (overrides?.subscribeEvents !== false) {
    const sub = service.eventHost.resolve(undefined);
    unsub = sub.subscribe((update) => {
      const ev = (update as { delta?: { event?: HeySovraEvent } }).delta?.event;
      if (ev) events.push(ev);
    });
  }

  return {
    service,
    store,
    route,
    summarizeTaskCompletion,
    playHostAudioFallback,
    onTaskCompletionNotification,
    startSession,
    pushChunk,
    finishSession,
    synthesize,
    createTask,
    daemon,
    showMainWindow,
    events,
    unsub,
  };
}

describe('HeySovraService', () => {
  it('delivers desktop text immediately without blocking on TTS and emits async audio event with echo suppression', async () => {
    const speech = deferred<void>();
    const f = createFixture({ ttsReady: speech.promise });
    const result = await f.service.sendMessage({
      text: 'Selam nasılsın?',
      source: 'desktop',
      includeAudio: true,
    });

    expect(result.message.role).toBe('assistant');
    expect(result.message.intent).toBe('chat');
    // Etkileşimli masaüstü yanıtı TTS'i beklemeden anında döner.
    expect(f.events.some((event) => event.type === 'audio')).toBe(false);
    expect(result.message.audioBase64).toBeUndefined();
    expect(result.state.channel).toBe('desktop');
    expect(result.state.busy).toBe(false);
    expect(f.createTask).not.toHaveBeenCalled();

    // DB'de saklanan geçmişte ses base64'ü olmamalıdır.
    expect(f.store.savedHistoryByChannel.desktop).toHaveLength(2);
    expect(f.store.savedHistoryByChannel.mobile).toHaveLength(0);
    expect(f.store.savedHistoryByChannel.desktop[1]?.audioBase64).toBeUndefined();

    // Arka plan TTS tamamlandığında `audio` olayı gelir ve daemon yankı bastırması güncellenir.
    speech.resolve();
    await vi.waitFor(() => expect(f.events.some((event) => event.type === 'audio')).toBe(true));
    const audioEvent = f.events.find((ev) => ev.type === 'audio');
    expect(audioEvent).toBeDefined();
    expect(audioEvent?.channel).toBe('desktop');
    expect(audioEvent?.messageId).toBe(result.message.id);
    expect(audioEvent?.audioBase64).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));
    expect(audioEvent?.audioMimeType).toBe('audio/wav');
    expect(f.daemon.setSuppressUntil).toHaveBeenCalledTimes(1);
    f.unsub();
    f.service.dispose();
  });

  it('drops oversized TTS audio silently without failing text reply or emitting audio event', async () => {
    const oversized = new Uint8Array(3 * 1024 * 1024);
    const f = createFixture({ ttsBytes: oversized });
    const result = await f.service.sendMessage({ text: 'Bugünkü notları özetler misin?', includeAudio: true });

    await new Promise((r) => setTimeout(r, 20));
    expect(result.message.text).toBe('Merhaba, senin için buradayım.');
    expect(result.message.audioBase64).toBeUndefined();
    expect(f.events.some((ev) => ev.type === 'audio')).toBe(false);
    f.unsub();
    f.service.dispose();
  });

  it('strictly isolates desktop and mobile histories, settings, busy queues, events, and window focus', async () => {
    let releaseDesktopRoute!: () => void;
    const desktopGate = new Promise<void>((resolve) => {
      releaseDesktopRoute = resolve;
    });

    const f = createFixture({
      routeImpl: async ({ userText }) => {
        if (userText === 'yavas masaustu') {
          await desktopGate;
          return { intent: 'chat', reply: 'Masaüstü yanıtı' };
        }
        return { intent: 'chat', reply: `Yanıt: ${userText}` };
      },
    });

    // Masaüstü yavaş bir soruda meşgulken mobil hiç beklemeden paralel yanıt alabilir.
    const desktopPending = f.service.sendMessage({
      text: 'yavas masaustu',
      source: 'desktop',
      includeAudio: false,
    });
    await new Promise((r) => setTimeout(r, 10));

    const mobileResult = await f.service.sendMessage({
      text: 'hizli mobil',
      source: 'mobile',
      includeAudio: true,
    });
    expect(mobileResult.state.channel).toBe('mobile');
    expect(mobileResult.state.busy).toBe(false);
    expect(mobileResult.state.messages.map((m) => m.text)).toEqual([
      'hizli mobil',
      'Yanıt: hizli mobil',
    ]);
    // Mobil mesaj masaüstünün penceresini asla öne getirmez ve daemon bastırması tetiklemez.
    expect(f.showMainWindow).not.toHaveBeenCalled();

    // Masaüstü hala meşgul ve kendi geçmişini tutuyor.
    const desktopMidState = await f.service.getState({ channel: 'desktop' });
    expect(desktopMidState.busy).toBe(true);
    expect(desktopMidState.messages.map((m) => m.text)).toEqual(['yavas masaustu']);

    releaseDesktopRoute();
    const desktopResult = await desktopPending;
    expect(desktopResult.state.channel).toBe('desktop');
    expect(desktopResult.state.messages.map((m) => m.text)).toEqual([
      'yavas masaustu',
      'Masaüstü yanıtı',
    ]);

    // Mobil ayar ve geçmiş temizleme yalnızca mobil kanalını etkiler.
    const mobileSettings = await f.service.setSettings({
      channel: 'mobile',
      autoSpeakReplies: false,
    });
    expect(mobileSettings.channel).toBe('mobile');
    expect(mobileSettings.autoSpeakReplies).toBe(false);
    expect((await f.service.getState({ channel: 'desktop' })).autoSpeakReplies).toBe(true);

    await f.service.clearHistory({ channel: 'mobile' });
    expect((await f.service.getState({ channel: 'mobile' })).messages).toHaveLength(0);
    expect((await f.service.getState({ channel: 'desktop' })).messages).toHaveLength(2);

    // Mobil sesli yanıt gönderimi masaüstü daemon echo suppression tetiklemez.
    await new Promise((r) => setTimeout(r, 20));
    expect(f.daemon.setSuppressUntil).not.toHaveBeenCalled();
    f.unsub();
    f.service.dispose();
  });

  it('dispatches a project task via TaskService and falls back to repository-instance if worktree fails', async () => {
    const createTask = vi
      .fn<HeySovraTaskDispatcher['createTask']>()
      .mockResolvedValueOnce(err({ type: 'provision-failed', message: 'no git branch' }))
      .mockImplementationOnce(async (params) =>
        ok({
          task: {
            id: params.id,
            projectId: params.projectId,
            name: params.taskConfig.name,
            status: 'in_progress' as const,
            createdAt: '2026-12-08T10:00:00Z',
            updatedAt: '2026-12-08T10:00:00Z',
            statusChangedAt: '2026-12-08T10:00:00Z',
            isPinned: false,
            prs: [],
            conversations: {},
            type: 'task' as const,
          },
          initialConversation: {
            id: params.taskConfig.initialConversation!.id,
            projectId: params.projectId,
            taskId: params.id,
            title: params.taskConfig.name,
            provider: params.taskConfig.initialConversation!.provider,
            providerId: params.taskConfig.initialConversation!.provider,
            type: 'acp' as const,
            isInitialConversation: true,
            createdAt: '2026-12-08T10:00:00Z',
            updatedAt: '2026-12-08T10:00:00Z',
            lastInteractedAt: '2026-12-08T10:00:00Z',
          },
        })
      );

    const f = createFixture({
      decision: {
        intent: 'dispatch_project_task',
        reply: 'Tamam, Can Seller AI projesinde başlattım.',
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskTitle: 'Testleri çalıştır',
        agentPrompt: 'Birim testlerini çalıştır.',
      },
      createTaskImpl: createTask,
    });

    const result = await f.service.sendMessage({
      text: 'Can Seller AI projesinde birim testlerini çalıştır',
      source: 'mobile',
      includeAudio: false,
    });

    expect(createTask).toHaveBeenCalledTimes(2);
    expect(createTask.mock.calls[0]?.[0].workspaceConfig.workspace.kind).toBe('new-worktree');
    expect(createTask.mock.calls[1]?.[0].workspaceConfig.workspace).toEqual({
      kind: 'repository-instance',
      workspaceId: 'ws-repo-can',
    });
    expect(createTask.mock.calls[1]?.[0].taskConfig.initialConversation?.initialPrompt).toBe(
      'Birim testlerini çalıştır.'
    );
    expect(result.message.dispatchedTask).toMatchObject({
      projectId: 'proj-can',
      projectName: 'cansellerai',
      taskTitle: 'Testleri çalıştır',
      agentPrompt: 'Birim testlerini çalıştır.',
      provider: 'antigravity',
    });
    expect(f.events.some((ev) => ev.type === 'task-dispatched' && ev.channel === 'mobile')).toBe(
      true
    );
    f.unsub();
    f.service.dispose();
  });

  it('handles wake-check voice clips on mobile with inline audio for wake-mobile and never touches desktop', async () => {
    const pcm = Buffer.alloc(640).toString('base64');

    // 1. Uyandırma yok
    const f1 = createFixture({ transcript: 'yarın sonra bakalım' });
    const r1 = await f1.service.processVoiceClip({
      pcm16Base64: pcm,
      sampleRate: 16000,
      mode: 'wake-check',
      source: 'wake-mobile',
    });
    expect(r1.wakeDetected).toBe(false);
    expect(r1.state.channel).toBe('mobile');
    expect(f1.route).not.toHaveBeenCalled();
    expect(f1.showMainWindow).not.toHaveBeenCalled();
    expect(f1.startSession).toHaveBeenCalledWith(
      expect.objectContaining({
        hotwords: expect.arrayContaining(['Hey Sovra', 'Sovra', 'Atlas', 'cansellerai', 'Shopify']),
      })
    );
    f1.unsub();
    f1.service.dispose();

    // 2. Yalnızca "Hey Sovra"
    const f2 = createFixture({ transcript: 'Hey Sovra' });
    const r2 = await f2.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'wake-check',
      source: 'wake-mobile',
    });
    expect(r2.wakeDetected).toBe(true);
    expect(r2.commandText).toBe('');
    expect(r2.state.channel).toBe('mobile');
    expect(f2.route).not.toHaveBeenCalled();
    expect(f2.showMainWindow).not.toHaveBeenCalled();
    expect(
      f2.events.some(
        (ev) => ev.type === 'wake' && ev.channel === 'mobile' && ev.autoListen === true
      )
    ).toBe(true);
    expect(f2.events.every((ev) => ev.channel === 'mobile')).toBe(true);
    f2.unsub();
    f2.service.dispose();

    // 3. "Hey Sovra" + komut (wake-mobile kilit ekranı RPC yanıtında inline ses döner)
    const f3 = createFixture({ transcript: 'Hey sofra, bugün nasılsın?' });
    const r3 = await f3.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'wake-check',
      source: 'wake-mobile',
      includeAudio: true,
    });
    expect(r3.wakeDetected).toBe(true);
    expect(r3.commandText).toBe('bugün nasılsın?');
    expect(r3.reply?.text).toBe('Merhaba, senin için buradayım.');
    expect(r3.audioBase64).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));
    expect(r3.audioMimeType).toBe('audio/wav');
    expect(f3.showMainWindow).not.toHaveBeenCalled();
    expect((await f3.service.getState({ channel: 'desktop' })).messages).toHaveLength(0);
    f3.unsub();
    f3.service.dispose();
  });

  it('supports two-phase daemon wake (listening, command, cancelled), cancelListen, and listening watchdog', async () => {
    const f = createFixture({ listenWatchdogMs: 40 });

    // Faz 1: daemonCapturing ile dinlemeye geçer
    const listeningState = await f.service.triggerWake({
      source: 'daemon',
      phase: 'listening',
      daemonCapturing: true,
    });
    expect(f.showMainWindow).toHaveBeenCalledTimes(1);
    expect(listeningState.channel).toBe('desktop');
    expect(listeningState.listeningState).toBe('listening');
    expect(
      f.events.some(
        (ev) =>
          ev.type === 'wake' &&
          ev.channel === 'desktop' &&
          ev.daemonCapturing === true &&
          ev.autoListen === false
      )
    ).toBe(true);

    // İptal fazı: pencereyi öne getirmez, hata üretmeden idle/off'a döner
    const cancelledState = await f.service.triggerWake({
      source: 'daemon',
      phase: 'cancelled',
    });
    expect(f.showMainWindow).toHaveBeenCalledTimes(1);
    expect(cancelledState.listeningState).toBe('off');
    expect(cancelledState.lastError).toBeNull();

    // Faz 2: komut gelince wake-mac ile yanıt üretir
    const commandState = await f.service.triggerWake({
      source: 'daemon',
      phase: 'command',
      commandText: 'Nasılsın?',
    });
    expect(commandState.messages).toHaveLength(2);
    expect(commandState.messages[0]?.source).toBe('wake-mac');
    expect(commandState.listeningState).toBe('off');

    // cancelListen takılı dinlemeyi anında temizler
    await f.service.triggerWake({ source: 'shortcut' });
    expect((await f.service.getState({ channel: 'desktop' })).listeningState).toBe('wake-detected');
    const afterCancel = await f.service.cancelListen({ channel: 'desktop' });
    expect(afterCancel.listeningState).toBe('off');

    // Watchdog: hiçbir şey gelmezse otomatik idle/off'a döner
    await f.service.triggerWake({ source: 'daemon', phase: 'listening', daemonCapturing: true });
    expect((await f.service.getState({ channel: 'desktop' })).listeningState).toBe('listening');
    await new Promise((r) => setTimeout(r, 70));
    expect((await f.service.getState({ channel: 'desktop' })).listeningState).toBe('off');

    const installed = await f.service.setSettings({
      wakeWordEnabled: true,
      installBackgroundDaemon: true,
    });
    expect(f.daemon.installLaunchAgent).toHaveBeenCalledTimes(1);
    expect(installed.backgroundDaemonInstalled).toBe(true);
    expect(installed.backgroundDaemonRunning).toBe(true);

    const removed = await f.service.setSettings({ installBackgroundDaemon: false });
    expect(f.daemon.uninstallLaunchAgent).toHaveBeenCalledTimes(1);
    expect(removed.backgroundDaemonInstalled).toBe(false);
    f.unsub();
    f.service.dispose();
  });

  it('supports newConversation archiving, selectConversation switching, title derivation, and router history isolation', async () => {
    let clock = 1_700_000_000_000;
    const f = createFixture({
      withConversationsStore: true,
      now: () => (clock += 1_000),
      routeImpl: async ({ userText }) => ({
        intent: 'chat',
        reply: `Yanıt: ${userText}`,
      }),
    });

    const first = await f.service.sendMessage({
      text: 'İlk konuşmanın uzun başlığını deniyorum buradan bakabiliriz rahatça',
      source: 'desktop',
      includeAudio: false,
    });
    const firstConvId = first.state.activeConversationId;
    expect(first.state.conversations).toHaveLength(1);
    expect(first.state.conversations[0]?.id).toBe(firstConvId);
    expect(first.state.conversations[0]?.title.length).toBeLessThanOrEqual(48);
    expect(first.state.conversations[0]?.title.endsWith('…')).toBe(true);
    expect(first.state.conversations[0]?.messageCount).toBe(2);

    // Yeni konuşma eskisini arşivde bırakıp temiz boş aktif konuşma açar.
    const fresh = await f.service.newConversation({ channel: 'desktop' });
    const secondConvId = fresh.activeConversationId;
    expect(secondConvId).not.toBe(firstConvId);
    expect(fresh.messages).toHaveLength(0);
    expect(fresh.conversations.map((c) => c.id)).toEqual([firstConvId]);

    // Boş konuşmadayken tekrar newConversation yeni boş kopya üretmez.
    const freshAgain = await f.service.newConversation({ channel: 'desktop' });
    expect(freshAgain.activeConversationId).toBe(secondConvId);

    // İkinci konuşmaya mesaj gönderildiğinde yönlendirici eski konuşma geçmişini görmez.
    await f.service.sendMessage({
      text: 'İkinci konuşma merhaba',
      source: 'desktop',
      includeAudio: false,
    });
    expect(f.route).toHaveBeenLastCalledWith(
      expect.objectContaining({
        userText: 'İkinci konuşma merhaba',
        history: [],
      })
    );

    const afterSecond = await f.service.getState({ channel: 'desktop' });
    expect(afterSecond.conversations.map((c) => c.id)).toEqual([secondConvId, firstConvId]);
    expect(f.store.savedConversationsByChannel.desktop).toHaveLength(2);

    // İlk konuşmaya geri dönünce mesajları ve yönlendirici geçmişi geri gelir.
    const selected = await f.service.selectConversation({
      channel: 'desktop',
      conversationId: firstConvId,
    });
    expect(selected.activeConversationId).toBe(firstConvId);
    expect(selected.messages).toHaveLength(2);

    await f.service.sendMessage({
      text: 'İlk konuşmaya devam',
      source: 'desktop',
      includeAudio: false,
    });
    expect(f.route).toHaveBeenLastCalledWith(
      expect.objectContaining({
        userText: 'İlk konuşmaya devam',
        history: expect.arrayContaining([
          expect.objectContaining({
            text: 'İlk konuşmanın uzun başlığını deniyorum buradan bakabiliriz rahatça',
          }),
        ]),
      })
    );

    // Olmayan veya süresi dolmuş konuşma seçimi hata fırlatmaz.
    const unchanged = await f.service.selectConversation({
      channel: 'desktop',
      conversationId: 'missing-id',
    });
    expect(unchanged.activeConversationId).toBe(firstConvId);

    f.unsub();
    f.service.dispose();
  });

  it('automatically expires conversations older than 24 hours and creates a fresh active conversation', async () => {
    let clock = 1_700_000_000_000;
    const f = createFixture({
      withConversationsStore: true,
      now: () => clock,
      routeImpl: async ({ userText }) => ({
        intent: 'chat',
        reply: `Yanıt: ${userText}`,
      }),
    });

    const conv1 = await f.service.sendMessage({
      text: 'Eski sohbet',
      source: 'mobile',
      includeAudio: false,
    });
    const conv1Id = conv1.state.activeConversationId;

    // 20 saat sonra ikinci konuşma açılır.
    clock += 20 * 60 * 60 * 1000;
    await f.service.newConversation({ channel: 'mobile' });
    const conv2 = await f.service.sendMessage({
      text: 'Yeni sohbet',
      source: 'mobile',
      includeAudio: false,
    });
    const conv2Id = conv2.state.activeConversationId;
    expect(conv2.state.conversations.map((c) => c.id)).toEqual([conv2Id, conv1Id]);

    // 5 saat daha (ilk sohbet 25 saatlik, ikincisi 5 saatlik) -> yalnızca ilki silinir.
    clock += 5 * 60 * 60 * 1000;
    const midState = await f.service.getState({ channel: 'mobile' });
    expect(midState.activeConversationId).toBe(conv2Id);
    expect(midState.conversations.map((c) => c.id)).toEqual([conv2Id]);
    expect(f.store.savedConversationsByChannel.mobile.map((c) => c.id)).toEqual([conv2Id]);

    // 24 saat daha ileri -> aktif konuşma da düşer ve taze boş konuşma otomatik açılır.
    clock += HEY_SOVRA_CONVERSATION_TTL_MS + 1_000;
    const expiredState = await f.service.getState({ channel: 'mobile' });
    expect(expiredState.activeConversationId).not.toBe(conv2Id);
    expect(expiredState.messages).toHaveLength(0);
    expect(expiredState.conversations).toHaveLength(0);
    expect(f.store.savedConversationsByChannel.mobile).toHaveLength(0);

    f.unsub();
    f.service.dispose();
  });

  it('keeps the active conversation across Hey Sovra wakes within 1 hour and archives after 1 hour of inactivity across Mac and Phone', async () => {
    let clock = 1_700_000_000_000;
    let currentTranscript = '';
    const f = createFixture({
      withConversationsStore: true,
      now: () => clock,
      routeImpl: async ({ userText }) => ({
        intent: 'chat',
        reply: `Tamam: ${userText}`,
      }),
    });
    f.finishSession.mockImplementation(async () =>
      ok({ text: currentTranscript, languageCode: 'tr' })
    );

    // --- Mac akışı ---
    const macInitial = await f.service.sendMessage({
      text: 'İlk masaüstü mesajı',
      source: 'desktop',
      includeAudio: false,
    });
    const macConv1 = macInitial.state.activeConversationId;

    // 10 dakika sonra iki aşamalı uyandırma (listening -> command): 1 saat dolmadığı için aynı konuşma devam eder!
    clock += 10 * 60 * 1000;
    const macListening = await f.service.triggerWake({
      source: 'daemon',
      phase: 'listening',
      daemonCapturing: true,
    });
    expect(macListening.activeConversationId).toBe(macConv1);
    expect(macListening.messages).toHaveLength(2);

    clock += 2_000;
    const macAfterCmd = await f.service.triggerWake({
      source: 'daemon',
      phase: 'command',
      commandText: 'Saat kaç?',
    });
    expect(macAfterCmd.activeConversationId).toBe(macConv1);
    expect(macAfterCmd.messages).toHaveLength(4);
    expect(macAfterCmd.conversations.map((c) => c.id)).toEqual([macConv1]);

    // 1 saat boyunca hiç etkileşim olmazsa sonraki uyandırmada eski konuşma 24 saat geçmişe arşivlenir ve yeni konuşma açılır.
    clock += HEY_SOVRA_INACTIVITY_RESET_MS + 1_000;
    const macOneBreath = await f.service.triggerWake({
      source: 'daemon',
      phase: 'command',
      commandText: 'Yeni konu açalım',
    });
    const macConv2 = macOneBreath.activeConversationId;
    expect(macConv2).not.toBe(macConv1);
    expect(macOneBreath.messages).toHaveLength(2);
    expect(macOneBreath.conversations.map((c) => c.id)).toEqual([macConv2, macConv1]);

    // --- Telefon akışı ---
    const pcm = Buffer.alloc(640).toString('base64');
    const mobInitial = await f.service.sendMessage({
      text: 'İlk mobil mesajı',
      source: 'mobile',
      includeAudio: false,
    });
    const mobConv1 = mobInitial.state.activeConversationId;

    // 1. 20 dakika sonra yalın "Hey Sovra" wake-check -> 1 saat dolmadığı için aynı konuşma korunur.
    clock += 20 * 60 * 1000;
    currentTranscript = 'Hey Sovra';
    const mobBareWake = await f.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'wake-check',
      source: 'wake-mobile',
      includeAudio: false,
    });
    expect(mobBareWake.wakeDetected).toBe(true);
    expect(mobBareWake.state.activeConversationId).toBe(mobConv1);
    expect(mobBareWake.state.messages).toHaveLength(2);

    // 2. Takip komutu (mode: 'command') -> aynı konuşmaya eklenir.
    clock += 2_000;
    currentTranscript = 'Bugün hava güzel mi?';
    const mobCmd = await f.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'command',
      source: 'wake-mobile',
      includeAudio: false,
    });
    expect(mobCmd.state.activeConversationId).toBe(mobConv1);
    expect(mobCmd.state.messages).toHaveLength(4);

    // 3. 1 saat sessizlik sonrası "Hey Sovra, merhaba" -> eski konuşma arşivlenir, yeni konuşma başlar.
    clock += HEY_SOVRA_INACTIVITY_RESET_MS + 1_000;
    currentTranscript = 'Hey Sovra, merhaba';
    const mobAfterHour = await f.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'wake-check',
      source: 'wake-mobile',
      includeAudio: false,
    });
    const mobConv2 = mobAfterHour.state.activeConversationId;
    expect(mobAfterHour.wakeDetected).toBe(true);
    expect(mobConv2).not.toBe(mobConv1);
    expect(mobAfterHour.state.messages).toHaveLength(2);
    expect(mobAfterHour.state.conversations.map((c) => c.id)).toEqual([mobConv2, mobConv1]);

    f.unsub();
    f.service.dispose();
  });

  it('recovers cleanly via busy safety watchdog if routing stalls unexpectedly', async () => {
    let shouldHang = true;
    const f = createFixture({
      busyWatchdogMs: 40,
      routeImpl: async ({ userText }) => {
        if (shouldHang) {
          return new Promise<HydrogenRouteDecision>(() => {
            // Bilerek asılı bırakılan tur
          });
        }
        return { intent: 'chat', reply: `Kurtarıldı: ${userText}` };
      },
    });

    const stalledResult = await f.service.sendMessage({
      text: 'Asılı kalan soru',
      source: 'mobile',
      includeAudio: false,
    });
    expect(stalledResult.state.busy).toBe(false);
    expect(stalledResult.state.listeningState).toBe('idle');
    expect(stalledResult.state.lastError).toBeTruthy();

    // Watchdog sonrası aynı kanal yeni soruyu kilitlenmeden işleyebilir.
    shouldHang = false;
    const recovered = await f.service.sendMessage({
      text: 'Şimdi dene',
      source: 'mobile',
      includeAudio: false,
    });
    expect(recovered.state.busy).toBe(false);
    expect(recovered.state.listeningState).toBe('idle');
    expect(recovered.message.text).toBe('Kurtarıldı: Şimdi dene');

    f.unsub();
    f.service.dispose();
  });

  it('warms dictation and speech engines the moment a phone or watch hears "Hey Sovra"', async () => {
    const prewarmVoice = vi.fn();
    const f = createFixture({ prewarmVoice });
    await f.service.claimWake({ channel: 'mobile', source: 'wake-mobile', device: 'watch', score: 20 });
    expect(prewarmVoice).toHaveBeenCalledTimes(1);
    f.service.dispose();
  });

  it('lets only the device that heard "Hey Sovra" most clearly answer (phone vs watch)', async () => {
    const f = createFixture({});
    const [phone, watch] = await Promise.all([
      f.service.claimWake({ channel: 'mobile', source: 'wake-mobile', device: 'phone', score: 12 }),
      f.service.claimWake({ channel: 'mobile', source: 'wake-mobile', device: 'watch', score: 24 }),
    ]);
    expect(watch.granted).toBe(true);
    expect(phone.granted).toBe(false);

    // Kazanan saat konuşulan cihaz; telefon belirgin biçimde daha net duymadıkça devralamaz.
    const phoneLater = await f.service.claimWake({ channel: 'mobile', source: 'wake-mobile', device: 'phone', score: 26 });
    expect(phoneLater.granted).toBe(false);
    const watchAgain = await f.service.claimWake({ channel: 'mobile', source: 'wake-mobile', device: 'watch', score: 10 });
    expect(watchAgain.granted).toBe(true);
    // Saat henüz cevap verirken (8 sn) telefon ne kadar net duysa da devralamaz: çift cevap olmaz.
    const phoneTooEarly = await f.service.claimWake({ channel: 'mobile', source: 'wake-mobile', device: 'phone', score: 40 });
    expect(phoneTooEarly.granted).toBe(false);
    // Sırası olmayan telefonun sesi ve komutu işlenmez.
    const ignoredClip = await f.service.processVoiceClip({
      pcm16Base64: Buffer.alloc(3200).toString('base64'),
      mode: 'command',
      source: 'wake-mobile',
      device: 'phone',
    });
    expect(ignoredClip.commandText).toBe('');
    const ignoredMsg = await f.service.sendMessage({ text: 'televizyonu aç', source: 'wake-mobile', device: 'phone' });
    expect(ignoredMsg.message.text).toBe('');
    // Bekleme geçince belirgin daha net duyan telefon yeni bir "Hey Sovra"da devralabilir.
    (f.service as unknown as { wakeDeviceLease: { grantedAt: number } }).wakeDeviceLease.grantedAt -= 9_000;
    const phoneTakeover = await f.service.claimWake({ channel: 'mobile', source: 'wake-mobile', device: 'phone', score: 40 });
    expect(phoneTakeover.granted).toBe(true);

    // Cihaz bilgisi göndermeyen eski istemciler eskisi gibi izin alır.
    const legacy = await f.service.claimWake({ channel: 'mobile', source: 'wake-mobile' });
    expect(legacy.granted).toBe(true);

    f.unsub();
    f.service.dispose();
  });

  it('ignores a spoken reply that another device heard and sent back as a command (echo loop)', async () => {
    const f = createFixture({ decision: { intent: 'chat', reply: 'Buradayım kanka, seni dinliyorum. Ne yapmak istersin, söylemen yeterli.' } });
    const first = await f.service.sendMessage({ text: 'bugün bana ne önerirsin', source: 'wake-mobile' });
    expect(first.message.text).toContain('Buradayım');
    const routeCalls = f.route.mock.calls.length;

    // Öbür cihaz bu cevabı duyup komut olarak gönderdi: sessizce yok sayılır, yeni cevap yok.
    const echo = await f.service.sendMessage({
      text: 'Oradayım kanka. Seni dinliyorum. Ne yapmak istersiniz? Söylemen yeterli.',
      source: 'wake-mobile',
    });
    expect(echo.message.text).toBe('');
    expect(f.route.mock.calls.length).toBe(routeCalls);

    // Kısa gerçek komut (cevapla birkaç kelime ortak olsa da) normal işlenir.
    const real = await f.service.sendMessage({ text: 'seni dinliyorum dedin ya hadi YouTube aç', source: 'wake-mobile' });
    expect(real.message.text).not.toBe('');

    f.unsub();
    f.service.dispose();
  });

  it('replaces the Mac listener fast transcript with the stronger Whisper result before routing', async () => {
    const refine = vi.fn(async () => 'Televizyonu kapat.');
    const discard = vi.fn();
    const warmUp = vi.fn();
    const f = createFixture({
      commandRefiner: { refine, refinePcm16: vi.fn(async () => null), discard, warmUp },
    });

    await f.service.handleDaemonWake({ source: 'daemon', phase: 'listening', daemonCapturing: true });
    expect(warmUp).toHaveBeenCalledTimes(1);

    const res = await f.service.handleDaemonWake(
      { source: 'daemon', phase: 'command', commandText: 'televizyonu kap' },
      { path: '/clips/cmd-1.wav', hasWake: false }
    );
    expect(res.granted).toBe(true);
    const userTexts = async () =>
      (await f.service.getState({ channel: 'desktop' })).messages
        .filter((m) => m.role === 'user')
        .map((m) => m.text);
    await vi.waitFor(async () => expect(await userTexts()).toContain('Televizyonu kapat.'));
    expect(await userTexts()).not.toContain('televizyonu kap');
    expect(refine).toHaveBeenCalledWith(expect.objectContaining({ audioPath: '/clips/cmd-1.wav' }));
    expect(discard).not.toHaveBeenCalled();

    f.unsub();
    f.service.dispose();
  });

  it('re-transcribes phone and watch voice clips with the stronger Whisper model', async () => {
    const pcm = Buffer.alloc(640).toString('base64');
    const refinePcm16 = vi.fn(async () => 'Hey Sovra, televizyonu kapat.');
    const refiner = { refine: vi.fn(async () => null), refinePcm16, discard: vi.fn(), warmUp: vi.fn() };

    // Tek nefeste "Hey Sovra + komut": komut Whisper metninden ayrılır.
    const f1 = createFixture({ transcript: 'Hey sonra televizyonu kap', commandRefiner: refiner });
    const r1 = await f1.service.processVoiceClip({ pcm16Base64: pcm, mode: 'wake-check', source: 'wake-mobile' });
    expect(r1.wakeDetected).toBe(true);
    expect(r1.commandText).toBe('televizyonu kapat.');
    expect(refinePcm16).toHaveBeenCalledWith(expect.objectContaining({ sampleRate: 16000 }));
    f1.unsub();
    f1.service.dispose();

    // Yalın "Hey Sovra" ve uyandırmasız ses Whisper'a hiç gitmez (hız).
    refinePcm16.mockClear();
    const f2 = createFixture({ transcript: 'Hey Sovra', commandRefiner: refiner });
    await f2.service.processVoiceClip({ pcm16Base64: pcm, mode: 'wake-check', source: 'wake-mobile' });
    const f3 = createFixture({ transcript: 'yarın bakarız', commandRefiner: refiner });
    await f3.service.processVoiceClip({ pcm16Base64: pcm, mode: 'wake-check', source: 'wake-mobile' });
    expect(refinePcm16).not.toHaveBeenCalled();
    for (const f of [f2, f3]) {
      f.unsub();
      f.service.dispose();
    }

    // Takip komutu: Whisper sonucu doğrudan kullanılır; uydurma sonuçta hızlı metin kalır.
    refinePcm16.mockResolvedValueOnce("Dobi'ye mama ver.");
    const f4 = createFixture({ transcript: 'dobiye mama', commandRefiner: refiner });
    const r4 = await f4.service.processVoiceClip({ pcm16Base64: pcm, mode: 'command', source: 'wake-mobile' });
    expect(r4.transcript).toBe("Dobi'ye mama ver.");
    f4.unsub();
    f4.service.dispose();

    refinePcm16.mockResolvedValueOnce('Altyazı M.K.');
    const f5 = createFixture({ transcript: 'saat kaç', commandRefiner: refiner });
    const r5 = await f5.service.processVoiceClip({ pcm16Base64: pcm, mode: 'command', source: 'wake-mobile' });
    expect(r5.transcript).toBe('saat kaç');
    f5.unsub();
    f5.service.dispose();
  });

  it('keeps the fast transcript when Whisper returns nothing and discards unused clips', async () => {
    const refine = vi.fn(async () => null);
    const discard = vi.fn();
    const f = createFixture({
      commandRefiner: { refine, refinePcm16: vi.fn(async () => null), discard, warmUp: vi.fn() },
    });

    await f.service.handleDaemonWake(
      { source: 'daemon', phase: 'command', commandText: 'saat kaç' },
      { path: '/clips/cmd-2.wav', hasWake: true }
    );
    await vi.waitFor(async () =>
      expect(
        (await f.service.getState({ channel: 'desktop' })).messages.some(
          (m) => m.role === 'user' && m.text === 'saat kaç'
        )
      ).toBe(true)
    );

    // "Dur" gibi kesme komutları beklemeden işlenir; kayıt kullanılmadan silinir.
    await f.service.handleDaemonWake(
      { source: 'daemon', phase: 'command', commandText: 'dur' },
      { path: '/clips/cmd-3.wav', hasWake: false }
    );
    expect(discard).toHaveBeenCalledWith('/clips/cmd-3.wav');
    expect(refine).toHaveBeenCalledTimes(1);

    f.unsub();
    f.service.dispose();
  });

  it('lets only one of Mac, phone and watch answer when all three hear the same "Hey Sovra"', async () => {
    const f = createFixture({});
    // Üçü de aynı anda duydu: saat bilekte en net duyan.
    const [mac, phone, watch] = await Promise.all([
      f.service.handleDaemonWake({ source: 'daemon', phase: 'listening', daemonCapturing: true, score: 14 }),
      f.service.claimWake({ channel: 'mobile', source: 'wake-mobile', device: 'phone', score: 10 }),
      f.service.claimWake({ channel: 'mobile', source: 'wake-mobile', device: 'watch', score: 28 }),
    ]);
    expect(watch.granted).toBe(true);
    expect(phone.granted).toBe(false);
    expect(mac.granted).toBe(false);
    // Mac kaybettiği için dinlemeye geçmez.
    expect((await f.service.getState({ channel: 'desktop' })).listeningState).not.toBe('listening');

    // Mac'in aynı tur içindeki geç komutu da sessiz kalır.
    const macLateCommand = await f.service.handleDaemonWake({
      source: 'daemon',
      phase: 'command',
      commandText: 'televizyonu aç',
      score: 15,
    });
    expect(macLateCommand.granted).toBe(false);

    // Saatin turu bittikten sonra kullanıcı Mac'e yakından seslenirse (belirgin daha net) Mac devralır.
    (f.service as unknown as { wakeDeviceLease: { grantedAt: number } }).wakeDeviceLease.grantedAt -= 9_000;
    const macClose = await f.service.handleDaemonWake({
      source: 'daemon',
      phase: 'listening',
      daemonCapturing: true,
      score: 40,
    });
    expect(macClose.granted).toBe(true);

    f.unsub();
    f.service.dispose();
  });

  it('cuts a stalled voice turn immediately when a new voice command or cancelListen arrives', async () => {
    let hang = true;
    const f = createFixture({
      busyWatchdogMs: 60_000,
      routeImpl: async ({ userText }) => {
        if (hang && userText.startsWith('Takıl')) {
          return new Promise<HydrogenRouteDecision>(() => {
            // Bilerek asılı kalan düşünme
          });
        }
        return { intent: 'chat', reply: `Yanıt: ${userText}` };
      },
    });

    const stalled = f.service.sendMessage({ text: 'Takıl kal', source: 'wake-mobile', includeAudio: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    const fresh = await f.service.sendMessage({
      text: 'Yeni komut',
      source: 'wake-mobile',
      includeAudio: false,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fresh.message.text).toBe('Yanıt: Yeni komut');
    const old = await stalled;
    expect(old.state.busy).toBe(false);

    const stalled2 = f.service.sendMessage({ text: 'Takıl yine', source: 'wake-mobile', includeAudio: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await f.service.cancelListen({ channel: 'mobile' });
    const cancelled = await stalled2;
    expect(cancelled.state.busy).toBe(false);
    hang = false;

    f.unsub();
    f.service.dispose();
  });

  it('handles bare Hey Sovra in command mode without invoking router/TTS and respects 1-hour reset rule', async () => {
    let clock = 1_700_000_000_000;
    const pcm = Buffer.alloc(640).toString('base64');
    const f = createFixture({
      withConversationsStore: true,
      transcript: 'Hey Sovra',
      now: () => clock,
      routeImpl: async ({ userText }) => ({
        intent: 'chat',
        reply: `Yanıt: ${userText}`,
      }),
    });

    // Önce dolu bir mobil konuşma oluştur.
    const initial = await f.service.sendMessage({
      text: 'Önceki konuşma',
      source: 'mobile',
      includeAudio: false,
    });
    const prevConvId = initial.state.activeConversationId;
    f.route.mockClear();
    f.synthesize.mockClear();

    // 1. 1 saat dolmadan çıplak "Hey Sovra": router & TTS çağrılmaz, mevcut konuşma korunur.
    clock += 5 * 60 * 1000;
    const withinHourBare = await f.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'command',
      source: 'wake-mobile',
      includeAudio: true,
    });
    expect(withinHourBare.wakeDetected).toBe(true);
    expect(withinHourBare.commandText).toBe('');
    expect(withinHourBare.reply).toBeUndefined();
    expect(withinHourBare.state.activeConversationId).toBe(prevConvId);
    expect(withinHourBare.state.messages).toHaveLength(2);
    expect(f.route).not.toHaveBeenCalled();
    expect(f.synthesize).not.toHaveBeenCalled();

    // 2. 1 saat sessizlik sonrası çıplak "Hey Sovra": router & TTS çağrılmaz, önceki arşivlenir.
    clock += HEY_SOVRA_INACTIVITY_RESET_MS + 1_000;
    const afterHourBare = await f.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'command',
      source: 'wake-mobile',
      includeAudio: true,
    });
    const freshConvId = afterHourBare.state.activeConversationId;
    expect(afterHourBare.wakeDetected).toBe(true);
    expect(afterHourBare.commandText).toBe('');
    expect(afterHourBare.reply).toBeUndefined();
    expect(afterHourBare.audioBase64).toBeUndefined();
    expect(afterHourBare.state.listeningState).toBe('wake-detected');
    expect(afterHourBare.state.messages).toHaveLength(0);
    expect(freshConvId).not.toBe(prevConvId);
    expect(afterHourBare.state.conversations.map((c) => c.id)).toEqual([prevConvId]);
    expect(f.route).not.toHaveBeenCalled();
    expect(f.synthesize).not.toHaveBeenCalled();

    // 3. Zaten boş konuşmadayken tekrar çıplak "Hey Sovra" gelirse çift boş konuşma üretmez.
    clock += 5_000;
    const secondBare = await f.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'command',
      source: 'wake-mobile',
      includeAudio: true,
    });
    expect(secondBare.wakeDetected).toBe(true);
    expect(secondBare.reply).toBeUndefined();
    expect(secondBare.state.activeConversationId).toBe(freshConvId);
    expect(secondBare.state.messages).toHaveLength(0);
    expect(f.route).not.toHaveBeenCalled();
    expect(f.synthesize).not.toHaveBeenCalled();

    // 4. desktop + mode:'command' ile çıplak "Hey Sovra": dinleme durumunda takılı kalmaz (off/idle) ve router çağrılmaz.
    const desktopBare = await f.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'command',
      source: 'desktop',
      includeAudio: true,
    });
    expect(desktopBare.wakeDetected).toBe(true);
    expect(desktopBare.commandText).toBe('');
    expect(desktopBare.reply).toBeUndefined();
    expect(desktopBare.state.listeningState).toBe('off');
    expect(desktopBare.state.messages).toHaveLength(0);
    expect(f.route).not.toHaveBeenCalled();
    expect(f.synthesize).not.toHaveBeenCalled();

    f.unsub();
    f.service.dispose();
  });

  it('strips wake prefix in command mode, continues within 1 hour, and archives after 1 hour', async () => {
    let clock = 1_700_000_000_000;
    const pcm = Buffer.alloc(640).toString('base64');
    const f = createFixture({
      withConversationsStore: true,
      transcript: 'Hey Sovra, devam edelim',
      now: () => clock,
      routeImpl: async ({ userText }) => ({
        intent: 'chat',
        reply: `Açtım: ${userText}`,
      }),
    });

    const initial = await f.service.sendMessage({
      text: 'Eski konu',
      source: 'mobile',
      includeAudio: false,
    });
    const prevConvId = initial.state.activeConversationId;
    f.route.mockClear();

    // 1 saat dolmadan: wake öneki soyulur ve mevcut konuşma geçmişiyle devam edilir.
    clock += 15 * 60 * 1000;
    const continued = await f.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'command',
      source: 'wake-mobile',
      includeAudio: false,
    });
    expect(continued.wakeDetected).toBe(true);
    expect(continued.commandText).toBe('devam edelim');
    expect(continued.state.activeConversationId).toBe(prevConvId);
    expect(f.route).toHaveBeenLastCalledWith(
      expect.objectContaining({
        userText: 'devam edelim',
        history: expect.arrayContaining([expect.objectContaining({ text: 'Eski konu' })]),
      })
    );

    // 1 saat dolduktan sonra: eski konuşma arşivlenir ve temiz konuşmada başlar.
    clock += HEY_SOVRA_INACTIVITY_RESET_MS + 1_000;
    const result = await f.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'command',
      source: 'wake-mobile',
      includeAudio: false,
    });
    const nextConvId = result.state.activeConversationId;

    expect(result.wakeDetected).toBe(true);
    expect(result.commandText).toBe('devam edelim');
    expect(nextConvId).not.toBe(prevConvId);
    expect(result.reply?.text).toBe('Açtım: devam edelim');
    expect(result.state.conversations.map((c) => c.id)).toEqual([nextConvId, prevConvId]);
    expect(f.route).toHaveBeenLastCalledWith(
      expect.objectContaining({
        userText: 'devam edelim',
        history: [],
      })
    );

    f.unsub();
    f.service.dispose();
  });

  it('skips 24h pruning and store mutation in getState while the channel is busy', async () => {
    let clock = 1_700_000_000_000;
    let releaseRoute!: () => void;
    const routeGate = new Promise<void>((resolve) => {
      releaseRoute = resolve;
    });

    const f = createFixture({
      withConversationsStore: true,
      now: () => clock,
      routeImpl: async ({ userText }) => {
        if (userText === 'bekleyen soru') {
          await routeGate;
        }
        return { intent: 'chat', reply: `Yanıt: ${userText}` };
      },
    });

    // 1. Arşivlenecek eski konuşmayı oluştur.
    const oldConv = await f.service.sendMessage({
      text: 'Eski sohbet',
      source: 'mobile',
      includeAudio: false,
    });
    const oldConvId = oldConv.state.activeConversationId;

    // 2. 23 saat sonra yeni konuşmada yavaş bir tur başlat (kanal busy === true).
    clock += 23 * 60 * 60 * 1000;
    await f.service.newConversation({ channel: 'mobile' });
    const pendingTurn = f.service.sendMessage({
      text: 'bekleyen soru',
      source: 'mobile',
      includeAudio: false,
    });
    await new Promise((r) => setTimeout(r, 15));

    // 3. Tur sürerken saat 24 saati aşar; getState meşgul kanalda budama/mutasyon yapmamalıdır.
    clock += 2 * 60 * 60 * 1000;
    const setConversationsSpy = vi.spyOn(f.store, 'setConversations');
    const busyState = await f.service.getState({ channel: 'mobile' });
    expect(busyState.busy).toBe(true);
    expect(busyState.conversations.map((c) => c.id)).toContain(oldConvId);
    expect(setConversationsSpy).not.toHaveBeenCalled();

    // 4. Tur tamamlandıktan sonra getState artık süresi dolan eski konuşmayı güvenle temizler.
    releaseRoute();
    await pendingTurn;
    const afterDoneState = await f.service.getState({ channel: 'mobile' });
    expect(afterDoneState.busy).toBe(false);
    expect(afterDoneState.conversations.map((c) => c.id)).not.toContain(oldConvId);

    f.unsub();
    f.service.dispose();
  });

  it('announces completed dispatched task with summary + audio on source channel, deduplicates, and respects announceTaskCompletions setting', async () => {
    let clock = 1_700_000_000_000;
    const readConversationLatestReply = vi
      .fn<(id: string) => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('Tüm 18 sipariş testi başarıyla geçti ve hata kalmadı.');

    const f = createFixture({
      withConversationsStore: true,
      now: () => clock,
      decision: {
        intent: 'dispatch_project_task',
        reply: 'Tamam, Can Seller AI projesinde başlattım.',
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskTitle: 'Sipariş testlerini çalıştır',
        agentPrompt: 'Sipariş testlerini çalıştır.',
      },
      readConversationLatestReply,
    });

    // Mobil kanaldan görev başlat.
    const dispatched = await f.service.sendMessage({
      text: 'Can Seller AI sipariş testlerini çalıştır',
      source: 'mobile',
      includeAudio: false,
    });
    const taskConvId = dispatched.message.dispatchedTask!.conversationId;
    expect(f.store.savedTrackedTasks).toHaveLength(1);
    expect(f.store.savedTrackedTasks[0]?.status).toBe('running');
    expect(f.store.savedTrackedTasks[0]?.channel).toBe('mobile');

    // start olayı asla anons üretmemelidir.
    await f.service.handleAgentEvent({
      type: 'start',
      projectId: 'proj-can',
      taskId: dispatched.message.dispatchedTask!.taskId,
      conversationId: taskConvId,
      timestamp: clock,
      payload: {},
    });
    expect(f.events.some((e) => e.announcement === true)).toBe(false);

    // stop olayı geldiğinde (lastAssistantMessage boş → readConversationLatestReply yeniden dener) özet + ses yayılır.
    clock += 20_000;
    const stopEvent: AgentEvent = {
      type: 'stop',
      projectId: 'proj-can',
      taskId: dispatched.message.dispatchedTask!.taskId,
      conversationId: taskConvId,
      timestamp: clock,
      payload: {},
    };
    await f.service.handleAgentEvent(stopEvent);

    expect(readConversationLatestReply).toHaveBeenCalledTimes(2);
    expect(f.summarizeTaskCompletion).toHaveBeenCalledTimes(1);
    const replyAnn = f.events.find((e) => e.type === 'reply' && e.announcement === true);
    const audioAnn = f.events.find((e) => e.type === 'audio' && e.announcement === true);
    expect(replyAnn?.channel).toBe('mobile');
    expect(replyAnn?.message?.intent).toBe('status');
    expect(replyAnn?.message?.dispatchedTask?.conversationId).toBe(taskConvId);
    expect(replyAnn?.announcementText).toContain('Tüm 18 sipariş testi başarıyla geçti');
    expect(audioAnn?.channel).toBe('mobile');
    expect(audioAnn?.messageId).toBe(replyAnn?.message?.id);
    expect(audioAnn?.audioBase64).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));
    expect(f.playHostAudioFallback).not.toHaveBeenCalled();

    // Aynı stop olayı tekrar gelirse çift anons yapılmaz.
    await f.service.handleAgentEvent(stopEvent);
    expect(f.events.filter((e) => e.type === 'reply' && e.announcement === true)).toHaveLength(1);

    // announceTaskCompletions: false iken yeni görevde anons yapılmaz ama durum + son yanıt kaydedilir.
    await f.service.setSettings({ announceTaskCompletions: false });
    const second = await f.service.sendMessage({
      text: 'İkinci kontrolü başlat',
      source: 'desktop',
      includeAudio: false,
    });
    const secondConvId = second.message.dispatchedTask!.conversationId;
    clock += 10_000;
    await f.service.handleAgentEvent({
      type: 'stop',
      projectId: 'proj-can',
      taskId: second.message.dispatchedTask!.taskId,
      conversationId: secondConvId,
      timestamp: clock,
      payload: { lastAssistantMessage: 'İkinci kontrol sorunsuz bitti.' },
    });
    expect(
      f.events.filter((e) => e.type === 'reply' && e.announcement === true && e.channel === 'desktop')
    ).toHaveLength(0);
    const savedSecond = f.store.savedTrackedTasks.find((t) => t.conversationId === secondConvId);
    expect(savedSecond?.status).toBe('completed');
    expect(savedSecond?.lastAssistantText).toBe('İkinci kontrol sorunsuz bitti.');

    f.unsub();
    f.service.dispose();
  });

  it('respects taskAnnouncementScope (hey-sovra vs all), skips background workers, and uses host audio fallback when no subscribers exist', async () => {
    const resolveConversationMeta = vi.fn(
      async (conversationId: string): Promise<HeySovraConversationMeta | null> => {
        if (conversationId === 'conv-worker') {
          return {
            projectId: 'proj-can',
            projectName: 'cansellerai',
            taskId: 'task-1',
            taskTitle: '⚡ İşçi: Arka plan işi',
            provider: 'antigravity',
            isBackgroundWorker: true,
          };
        }
        return {
          projectId: 'proj-can',
          projectName: 'cansellerai',
          taskId: 'task-2',
          taskTitle: 'Ana sohbet görevi',
          provider: 'claude',
          isBackgroundWorker: false,
        };
      }
    );

    // Abone olmadan kur -> masaüstü host audio fallback çağrılmalıdır.
    const f = createFixture({
      withConversationsStore: true,
      subscribeEvents: false,
      resolveConversationMeta,
    });

    // Varsayılan kapsam 'hey-sovra': takip edilmeyen sohbet anons edilmez.
    await f.service.handleAgentEvent({
      type: 'stop',
      projectId: 'proj-can',
      taskId: 'task-2',
      conversationId: 'conv-main',
      timestamp: 1_700_000_010_000,
      payload: { lastAssistantMessage: 'Ana iş bitti.' },
    });
    expect(resolveConversationMeta).not.toHaveBeenCalled();
    expect(f.playHostAudioFallback).not.toHaveBeenCalled();

    // Kapsamı 'all' yapınca arka plan işçisi yine atlanır, ana proje sohbeti anons edilir ve host audio fallback çalışır.
    await f.service.setSettings({ taskAnnouncementScope: 'all' });
    await f.service.handleAgentEvent({
      type: 'stop',
      projectId: 'proj-can',
      taskId: 'task-1',
      conversationId: 'conv-worker',
      timestamp: 1_700_000_020_000,
      payload: { lastAssistantMessage: 'İşçi bitti.' },
    });
    expect(f.summarizeTaskCompletion).not.toHaveBeenCalled();
    expect(f.playHostAudioFallback).not.toHaveBeenCalled();

    await f.service.handleAgentEvent({
      type: 'stop',
      projectId: 'proj-can',
      taskId: 'task-2',
      conversationId: 'conv-main',
      timestamp: 1_700_000_030_000,
      payload: { lastAssistantMessage: 'Ana proje görevi tamamlandı.' },
    });
    expect(f.summarizeTaskCompletion).toHaveBeenCalledTimes(1);
    expect(f.playHostAudioFallback).toHaveBeenCalledTimes(1);
    expect(f.daemon.setSuppressUntil).toHaveBeenCalledTimes(1);

    const desktopState = await f.service.getState({ channel: 'desktop' });
    expect(desktopState.taskAnnouncementScope).toBe('all');
    expect(desktopState.messages).toHaveLength(1);
    expect(desktopState.messages[0]?.intent).toBe('status');

    f.service.dispose();
  });

  it('passes recentTasks with live latest reply into router when user asks follow-up status questions', async () => {
    const readConversationLatestReply = vi.fn(
      async () => 'Stok eşitleme betiği güncel ve 120 ürün kontrol edildi.'
    );
    let callIdx = 0;
    const f = createFixture({
      withConversationsStore: true,
      readConversationLatestReply,
      routeImpl: async ({ userText, recentTasks }) => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            intent: 'dispatch_project_task',
            reply: 'Başlattım.',
            projectId: 'proj-can',
            projectName: 'cansellerai',
            taskTitle: 'Stok kontrolü',
            agentPrompt: 'Stok betiğini kontrol et.',
          };
        }
        expect(userText).toBe('Cevap geldi mi, ne diyor?');
        expect(recentTasks).toEqual([
          expect.objectContaining({
            projectName: 'cansellerai',
            taskTitle: 'Stok kontrolü',
            status: 'running',
            latestReply: 'Stok eşitleme betiği güncel ve 120 ürün kontrol edildi.',
          }),
        ]);
        return {
          intent: 'chat',
          reply: 'Stok betiği kontrol edilmiş, 120 ürün güncel görünüyor.',
        };
      },
    });

    await f.service.sendMessage({
      text: 'Can Seller AI stok kontrolü yap',
      source: 'desktop',
      includeAudio: false,
    });
    const followUp = await f.service.sendMessage({
      text: 'Cevap geldi mi, ne diyor?',
      source: 'desktop',
      includeAudio: false,
    });

    expect(readConversationLatestReply).toHaveBeenCalledTimes(1);
    expect(followUp.message.intent).toBe('chat');
    expect(followUp.message.text).toContain('120 ürün güncel');

    f.unsub();
    f.service.dispose();
  });

  it('triggers host audio fallback when event subscribers exist (e.g. mobile) but no desktop window is open', async () => {
    const f = createFixture({
      withConversationsStore: true,
      subscribeEvents: true,
      hasDesktopWindowOpen: () => false,
      decision: {
        intent: 'dispatch_project_task',
        reply: 'Başlattım.',
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskTitle: 'Pencere kapalı anons testi',
        agentPrompt: 'Kontrol et.',
      },
    });

    const dispatched = await f.service.sendMessage({
      text: 'Can Seller AI kontrol et',
      source: 'desktop',
      includeAudio: false,
    });
    const taskConvId = dispatched.message.dispatchedTask!.conversationId;

    await f.service.handleAgentEvent({
      type: 'stop',
      projectId: 'proj-can',
      taskId: dispatched.message.dispatchedTask!.taskId,
      conversationId: taskConvId,
      timestamp: 1_700_000_050_000,
      payload: { lastAssistantMessage: 'Kontrol tamamlandı, sorun yok.' },
    });

    expect(f.playHostAudioFallback).toHaveBeenCalledTimes(1);
    expect(f.playHostAudioFallback).toHaveBeenCalledWith(
      new Uint8Array([1, 2, 3, 4]),
      'audio/wav'
    );
    expect(f.daemon.setSuppressUntil).toHaveBeenCalledTimes(1);

    f.unsub();
    f.service.dispose();
  });

  it('passes Atlas context to router when atlasAccessEnabled is true and skips Atlas when disabled', async () => {
    const atlas: HydrogenAtlasPort = {
      getContextSnapshot: vi.fn(async () => '## Odak\n- Orkestra aktif'),
      lookup: vi.fn(async () => ({ ok: true, source: 'atlas ara', content: 'bulundu' })),
      invalidateCache: vi.fn(),
    };
    const f = createFixture({ atlas });

    await f.service.sendMessage({ text: 'Odakta ne var?', source: 'desktop', includeAudio: false });
    expect(atlas.getContextSnapshot).toHaveBeenCalledTimes(1);
    expect(f.route.mock.calls[0]?.[0]).toMatchObject({
      atlasContext: '## Odak\n- Orkestra aktif',
      atlas,
    });

    await f.service.setSettings({ atlasAccessEnabled: false });
    expect(atlas.invalidateCache).toHaveBeenCalledTimes(1);

    await f.service.sendMessage({ text: 'Bugünkü hava durumu nasıl?', source: 'desktop', includeAudio: false });
    expect(atlas.getContextSnapshot).toHaveBeenCalledTimes(1);
    expect(f.route.mock.calls[1]?.[0]?.atlasContext).toBeUndefined();
    expect(f.route.mock.calls[1]?.[0]?.atlas).toBeUndefined();

    f.unsub();
    f.service.dispose();
  });

  it('ends conversation immediately on "kapat" and "konuşmayı bitireyim", archives history, and emits sessionEnded', async () => {
    let clock = 1_700_000_000_000;
    const f = createFixture({
      withConversationsStore: true,
      now: () => clock,
      decision: { intent: 'chat', reply: 'Normal cevap.' },
    });

    // Önce normal bir tur konuşma oluştur.
    clock += 1_000;
    const first = await f.service.sendMessage({
      text: 'Bugün neler yapalım?',
      source: 'desktop',
      includeAudio: false,
    });
    const firstConvId = first.state.activeConversationId;
    expect(f.route).toHaveBeenCalledTimes(1);

    // "konuşmayı bitireyim" router'a gitmeden anında oturumu kapatmalı.
    clock += 1_000;
    const ended = await f.service.sendMessage({
      text: 'konuşmayı bitireyim',
      source: 'desktop',
      includeAudio: true,
    });
    expect(f.route).toHaveBeenCalledTimes(1);
    expect(ended.message.intent).toBe('end_conversation');
    expect(ended.sessionEnded).toBe(true);
    expect(ended.message.text).toBe('Tamamdır, konuşmayı kapattım.');
    // Biten konuşma 24 saatlik geçmişe arşivlenmiş ve aktif konuşma temizlenmiş olmalı.
    expect(ended.state.activeConversationId).not.toBe(firstConvId);
    expect(ended.state.messages).toHaveLength(0);
    expect(ended.state.conversations).toHaveLength(1);
    expect(ended.state.conversations[0]?.id).toBe(firstConvId);
    expect(ended.state.conversations[0]?.messageCount).toBe(4);
    expect(ended.state.listeningState).toBe('off');

    // TTS async ses olayı dahil yayınlanan reply ve audio olaylarında sessionEnded: true olmalı.
    await new Promise((r) => setTimeout(r, 20));
    const replyEvent = f.events.find(
      (e) => e.type === 'reply' && e.message?.id === ended.message.id
    );
    const audioEvent = f.events.find(
      (e) => e.type === 'audio' && e.messageId === ended.message.id
    );
    expect(replyEvent?.sessionEnded).toBe(true);
    expect(audioEvent?.sessionEnded).toBe(true);

    // "kapat" da aynı şekilde anında oturumu kapatmalı.
    clock += 1_000;
    const closedViaKapat = await f.service.sendMessage({
      text: 'kapat',
      source: 'desktop',
      includeAudio: false,
    });
    expect(f.route).toHaveBeenCalledTimes(1);
    expect(closedViaKapat.sessionEnded).toBe(true);
    expect(closedViaKapat.message.intent).toBe('end_conversation');

    f.unsub();
    f.service.dispose();
  });

  it('immediately kicks off autonomous conversation execution and applies selected provider, model, effort, and permissionMode', async () => {
    const startDispatchedConversation = vi.fn(async () => {});
    const f = createFixture({
      startDispatchedConversation,
      listDispatchAgents: () => [
        {
          id: 'antigravity',
          name: 'Antigravity',
          models: [
            { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (Yüksek)' },
            { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Orta)' },
          ],
          efforts: [
            { id: 'low', name: 'Düşük' },
            { id: 'medium', name: 'Orta' },
            { id: 'high', name: 'Yüksek' },
          ],
        },
        {
          id: 'claude',
          name: 'Claude Code',
          models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
          efforts: [{ id: 'high', name: 'Yüksek' }],
        },
      ],
      decision: {
        intent: 'dispatch_project_task',
        reply: 'Hemen başlattım.',
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskTitle: 'Neon ile test',
        agentPrompt: 'Testleri çalıştır.',
      },
    });

    const configured = await f.service.setSettings({
      dispatchProvider: 'antigravity',
      dispatchModel: 'gemini-4-neon-high',
      dispatchEffort: 'medium',
      dispatchPermissionMode: 'bypass',
    });
    expect(configured.dispatchProvider).toBe('antigravity');
    expect(configured.dispatchModel).toBe('gemini-4-neon-high');
    expect(configured.dispatchEffort).toBe('medium');
    expect(configured.dispatchPermissionMode).toBe('bypass');
    expect(configured.dispatchAgents).toHaveLength(2);

    const dispatched = await f.service.sendMessage({
      text: 'Can Seller AI testlerini çalıştır',
      source: 'desktop',
      includeAudio: false,
    });

    expect(f.createTask).toHaveBeenCalledTimes(1);
    const createParams = vi.mocked(f.createTask).mock.calls[0]![0];
    expect(createParams.taskConfig.initialConversation).toMatchObject({
      provider: 'antigravity',
      model: 'gemini-4-neon-medium',
      effort: 'medium',
      modeId: 'auto',
      autoApprove: true,
    });
    expect(dispatched.message.dispatchedTask).toMatchObject({
      provider: 'antigravity',
      model: 'gemini-4-neon-medium',
      effort: 'medium',
      permissionMode: 'bypass',
    });
    expect(startDispatchedConversation).toHaveBeenCalledTimes(1);
    expect(startDispatchedConversation).toHaveBeenCalledWith(
      dispatched.message.dispatchedTask!.conversationId,
      dispatched.message.dispatchedTask!.taskId
    );

    // Sağlayıcı değiştirilince eski sağlayıcıya ait model otomatik sıfırlanır.
    const switched = await f.service.setSettings({ dispatchProvider: 'claude' });
    expect(switched.dispatchProvider).toBe('claude');
    expect(switched.dispatchModel).toBeNull();

    f.unsub();
    f.service.dispose();
  });

  it('marks tracked task as error when autonomous kickoff rejects without failing sendMessage', async () => {
    const starter = vi.fn(async () => {
      throw new Error('ACP ağ hatası');
    });
    const f = createFixture({
      decision: {
        intent: 'dispatch_project_task',
        reply: 'Başlattım.',
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskTitle: 'Hata testi',
        agentPrompt: 'Kontrol et.',
      },
    });
    f.service.setDispatchedConversationStarter(starter);

    const res = await f.service.sendMessage({
      text: 'Can Seller AI kontrol et',
      source: 'desktop',
      includeAudio: false,
    });
    expect(res.message.intent).toBe('dispatch_project_task');
    expect(starter).toHaveBeenCalledTimes(1);
    expect(starter).toHaveBeenCalledWith(
      res.message.dispatchedTask?.conversationId,
      res.message.dispatchedTask?.taskId
    );

    await new Promise((r) => setTimeout(r, 15));
    expect(f.store.savedTrackedTasks[0]?.status).toBe('error');
    expect(f.store.savedTrackedTasks[0]?.lastAssistantText).toContain('ACP ağ hatası');

    f.unsub();
    f.service.dispose();
  });

  it('ends conversation when Hydrogen router returns end_conversation for indirect farewell', async () => {
    const f = createFixture({
      withConversationsStore: true,
      decision: {
        intent: 'end_conversation',
        reply: 'Görüşürüz, yine buradayım.',
      },
    });

    const result = await f.service.sendMessage({
      text: 'Şimdilik işimiz bitti gibi görünüyor, kaçtım ben',
      source: 'desktop',
      includeAudio: false,
    });

    expect(f.route).toHaveBeenCalledTimes(1);
    expect(result.sessionEnded).toBe(true);
    expect(result.message.intent).toBe('end_conversation');
    expect(result.state.messages).toHaveLength(0);
    expect(result.state.conversations).toHaveLength(1);

    f.unsub();
    f.service.dispose();
  });

  it('returns sessionEnded from processVoiceClip and avoids waking window on daemon close command', async () => {
    const f = createFixture({
      withConversationsStore: true,
      transcript: 'konuşmayı bitireyim',
    });

    const voiceRes = await f.service.processVoiceClip({
      pcm16Base64: 'A'.repeat(32),
      sampleRate: 16_000,
      mode: 'command',
      source: 'mobile',
      includeAudio: false,
    });
    expect(voiceRes.sessionEnded).toBe(true);
    expect(voiceRes.reply?.intent).toBe('end_conversation');
    expect(f.route).not.toHaveBeenCalled();

    const daemonState = await f.service.triggerWake({
      source: 'daemon',
      phase: 'command',
      commandText: 'kapat',
    });
    expect(f.showMainWindow).not.toHaveBeenCalled();
    expect(f.events.some((e) => e.type === 'wake')).toBe(false);
    expect(daemonState.messages).toHaveLength(0);
    expect(f.events.some((e) => e.type === 'reply' && e.sessionEnded === true)).toBe(true);

    f.unsub();
    f.service.dispose();
  });

  it('routes project-scoped close tasks like "CanSellerAI servisini kapat" normally without ending session', async () => {
    const f = createFixture({
      withConversationsStore: true,
      decision: {
        intent: 'dispatch_project_task',
        reply: 'CanSellerAI projesinde işlemi başlattım.',
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskTitle: 'Servisi kapat',
        agentPrompt: 'CanSellerAI servisini kapat',
      },
    });

    const res = await f.service.sendMessage({
      text: 'CanSellerAI servisini kapat',
      source: 'desktop',
      includeAudio: false,
    });
    expect(f.route).toHaveBeenCalledTimes(1);
    expect(res.sessionEnded).toBeUndefined();
    expect(res.message.intent).toBe('dispatch_project_task');
    expect(res.state.messages).toHaveLength(2);

    f.unsub();
    f.service.dispose();
  });

  it('shows the conversation only in the in-app bubble while Sovra is on screen, otherwise only in the corner window', async () => {
    let overlayVisible = true;
    let mainOnScreen = true;
    const showOverlayWindow = vi.fn(() => {
      overlayVisible = true;
    });
    const hideOverlayWindow = vi.fn(() => {
      overlayVisible = false;
    });
    const f = createFixture({
      showOverlayWindow,
      hideOverlayWindow,
      isOverlayWindowVisible: () => overlayVisible,
      isMainWindowOnScreen: () => mainOnScreen,
    });

    // Sovra öndeyken: köşe penceresi kapanır, yalnız uygulama içi baloncuk açılır.
    await f.service.triggerWake({ source: 'daemon', phase: 'listening', daemonCapturing: true });
    expect(showOverlayWindow).not.toHaveBeenCalled();
    expect(hideOverlayWindow).toHaveBeenCalledTimes(1);
    expect(f.showMainWindow).not.toHaveBeenCalled();
    const dockWake = f.events.filter((ev) => ev.type === 'wake').at(-1);
    expect(dockWake?.targetSurface).toBe('dock');
    expect(dockWake?.overlayActive).toBeUndefined();

    // Sovra ekranda değilken: yalnız köşe penceresi.
    mainOnScreen = false;
    await f.service.triggerWake({ source: 'daemon', phase: 'cancelled' });
    await f.service.triggerWake({ source: 'daemon', phase: 'listening', daemonCapturing: true });
    expect(showOverlayWindow).toHaveBeenCalledWith({ focus: false });
    expect(f.events.filter((ev) => ev.type === 'wake').at(-1)?.targetSurface).toBe('overlay');

    f.unsub();
    f.service.dispose();
  });

  it('opens the floating overlay instead of main window when overlay hooks are injected and marks overlayActive', async () => {
    let overlayVisible = false;
    const showOverlayWindow = vi.fn(() => {
      overlayVisible = true;
    });
    const hideOverlayWindow = vi.fn(() => {
      overlayVisible = false;
    });
    const f = createFixture({
      decision: {
        intent: 'chat',
        reply: 'Buradayım, seni dinliyorum.',
      },
      showOverlayWindow,
      hideOverlayWindow,
      isOverlayWindowVisible: () => overlayVisible,
    });

    await f.service.triggerWake({ source: 'daemon', phase: 'listening', daemonCapturing: true });
    expect(showOverlayWindow).toHaveBeenCalledWith({ focus: false });
    expect(f.showMainWindow).not.toHaveBeenCalled();
    expect(
      f.events.some(
        (ev) =>
          ev.type === 'wake' &&
          ev.targetSurface === 'overlay' &&
          ev.overlayActive === true
      )
    ).toBe(true);

    const replyOut = await f.service.sendMessage({
      text: 'Bana kısa bir bilgi ver',
      source: 'desktop',
      includeAudio: false,
    });
    expect(replyOut.message.text).toBe('Buradayım, seni dinliyorum.');
    expect(
      f.events.some(
        (ev) =>
          ev.type === 'reply' &&
          ev.channel === 'desktop' &&
          ev.overlayActive === true
      )
    ).toBe(true);

    await f.service.triggerWake({ source: 'daemon', phase: 'cancelled' });
    expect(hideOverlayWindow).toHaveBeenCalledTimes(1);
    expect(overlayVisible).toBe(false);

    f.unsub();
    f.service.dispose();
  });

  it('arbitrates cross-device wake leases: mobile claim suppresses Mac daemon and desktop claim blocks mobile', async () => {
    let now = 1_700_000_000_000;
    const f = createFixture({ now: () => now });

    // Mobil uyandırma kiralaması alırsa Mac daemon anında susturulur.
    const mobileClaim = await f.service.claimWake({
      channel: 'mobile',
      source: 'wake-mobile',
      leaseMs: 10_000,
    });
    expect(mobileClaim).toEqual({ granted: true, activeOwner: 'mobile', retryAfterMs: 0 });
    expect(f.daemon.setSuppressUntil).toHaveBeenCalledWith(now + 10_000);

    // Mobil kiralama aktifken Mac daemon uyandırması sessizce bastırılır.
    await f.service.triggerWake({ source: 'daemon', phase: 'listening', daemonCapturing: true });
    expect(f.showMainWindow).not.toHaveBeenCalled();

    // Kiralama süresi dolunca desktop kiralama alabilir ve mobil reddedilir.
    now += 11_000;
    const desktopClaim = await f.service.claimWake({
      channel: 'desktop',
      source: 'daemon',
      leaseMs: 8_000,
    });
    expect(desktopClaim).toEqual({ granted: true, activeOwner: 'desktop', retryAfterMs: 0 });

    const rejectedMobile = await f.service.claimWake({
      channel: 'mobile',
      source: 'wake-mobile',
      leaseMs: 8_000,
    });
    expect(rejectedMobile.granted).toBe(false);
    expect(rejectedMobile.activeOwner).toBe('desktop');
    expect(rejectedMobile.retryAfterMs).toBeGreaterThan(0);

    // clearError ve suppressDaemon uçları düzgün çalışır.
    const sup = await f.service.suppressDaemon({ ms: 5_000 });
    expect(sup.suppressedUntilMs).toBe(now + 5_000);
    const cleared = await f.service.clearError({ channel: 'desktop' });
    expect(cleared.lastError).toBeNull();
    expect(cleared.mediaDuckOnWake).toBe(true);
    expect(cleared.hostName).toBeTruthy();

    f.unsub();
    f.service.dispose();
  });

  it('handles bare interrupt ("sus"/"dur") without archiving conversation or speaking farewell', async () => {
    const f = createFixture({
      withConversationsStore: true,
      decision: { intent: 'chat', reply: 'Selam!' },
    });

    await f.service.sendMessage({ text: 'Merhaba', source: 'desktop', includeAudio: false });
    const beforeState = await f.service.getState({ channel: 'desktop' });
    const convId = beforeState.activeConversationId;
    expect(beforeState.messages).toHaveLength(2);

    const interrupted = await f.service.sendMessage({
      text: 'sus',
      source: 'desktop',
      includeAudio: true,
    });
    expect(interrupted.sessionEnded).toBeUndefined();
    expect(interrupted.state.activeConversationId).toBe(convId);
    expect(interrupted.state.messages).toHaveLength(2);
    expect(f.synthesize).not.toHaveBeenCalled();

    f.unsub();
    f.service.dispose();
  });

  it('normalizes remote baseRef cleanly and preserves remote-tracking branch semantics', () => {
    expect(normalizeBaseRefToGitBranchRef('refs/remotes/origin/main')).toEqual({
      type: 'remote',
      branch: 'main',
      remote: { name: 'origin', url: '' },
    });
    expect(normalizeBaseRefToGitBranchRef('origin/develop')).toEqual({
      type: 'remote',
      branch: 'develop',
      remote: { name: 'origin', url: '' },
    });
    expect(normalizeBaseRefToGitBranchRef('refs/heads/release/v2')).toEqual({
      type: 'local',
      branch: 'release/v2',
    });
    expect(normalizeBaseRefToGitBranchRef('main')).toEqual({
      type: 'local',
      branch: 'main',
    });
    expect(normalizeBaseRefToGitBranchRef('  ')).toBeNull();
  });

  it('serializes global setSettings calls and broadcasts updated state to both desktop and mobile channels', async () => {
    const f = createFixture();
    f.events.length = 0;

    await Promise.all([
      f.service.setSettings({ channel: 'desktop', atlasAccessEnabled: false }),
      f.service.setSettings({ channel: 'mobile', announceTaskCompletions: false }),
    ]);

    const desktopState = await f.service.getState({ channel: 'desktop' });
    const mobileState = await f.service.getState({ channel: 'mobile' });
    expect(desktopState.atlasAccessEnabled).toBe(false);
    expect(desktopState.announceTaskCompletions).toBe(false);
    expect(mobileState.atlasAccessEnabled).toBe(false);
    expect(mobileState.announceTaskCompletions).toBe(false);
    expect(f.events.some((e) => e.type === 'state' && e.channel === 'desktop')).toBe(true);
    expect(f.events.some((e) => e.type === 'state' && e.channel === 'mobile')).toBe(true);

    f.unsub();
    f.service.dispose();
  });

  it('does not pollute an unrelated or newly-reset conversation when taskAnnouncementScope is all, and emits dedup metadata', async () => {
    const f = createFixture({
      withConversationsStore: true,
      ttsDurationMs: 1850,
      decision: { intent: 'chat', reply: 'Tamamdır.' },
      resolveConversationMeta: async () => ({
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskId: 'task-bg',
        taskTitle: 'Arka plan görevi',
        provider: 'claude',
        isBackgroundWorker: false,
      }),
    });

    await f.service.setSettings({ taskAnnouncementScope: 'all' });
    await f.service.sendMessage({ text: 'Bambaşka bir konu', source: 'desktop', includeAudio: false });
    await f.service.newConversation({ channel: 'desktop' });
    f.events.length = 0;

    await f.service.handleAgentEvent({
      type: 'stop',
      projectId: 'proj-can',
      taskId: 'task-bg',
      conversationId: 'conv-bg-1',
      timestamp: 1_700_000_050_000,
      payload: { lastAssistantMessage: 'Arka plan işi tamamlandı.' },
    });

    // Yeni açılmış boş sohbet arka plan anonsuyla kirletilmez.
    const state = await f.service.getState({ channel: 'desktop' });
    expect(state.messages).toHaveLength(0);

    const replyEv = f.events.find((e) => e.type === 'reply' && e.announcement === true);
    const audioEv = f.events.find((e) => e.type === 'audio' && e.announcement === true);
    expect(replyEv?.messageId).toBeTruthy();
    expect(replyEv?.turnId).toBeTruthy();
    expect(audioEv?.messageId).toBe(replyEv?.messageId);
    expect(audioEv?.turnId).toBe(replyEv?.turnId);
    expect(typeof audioEv?.durationMs).toBe('number');

    f.unsub();
    f.service.dispose();
  });

  it('prevents orphaned task commit after busy watchdog abort and supports includeInlineAudio on mobile sendMessage', async () => {
    let resolveCreateTask!: () => void;
    const createTask = vi.fn(
      async () =>
        await new Promise<Awaited<ReturnType<HeySovraTaskDispatcher['createTask']>>>((resolve) => {
          resolveCreateTask = () =>
            resolve(
              ok({
                task: {
                  id: 'orphan-task',
                  projectId: 'proj-can',
                  name: 'Yavaş görev',
                  status: 'in_progress',
                  createdAt: '',
                  updatedAt: '',
                  statusChangedAt: '',
                  isPinned: false,
                  prs: [],
                  conversations: {},
                  type: 'task',
                },
                initialConversation: {
                  id: 'orphan-conv',
                  projectId: 'proj-can',
                  taskId: 'orphan-task',
                  title: 'Yavaş görev',
                  provider: 'antigravity',
                  providerId: 'antigravity',
                  type: 'acp' as const,
                  isInitialConversation: true,
                  createdAt: '2026-12-08T10:00:00Z',
                  updatedAt: '2026-12-08T10:00:00Z',
                  lastInteractedAt: '2026-12-08T10:00:00Z',
                },
              })
            );
        })
    );
    const startDispatchedConversation = vi.fn(async () => {});
    const f = createFixture({
      busyWatchdogMs: 30,
      createTaskImpl: createTask,
      startDispatchedConversation,
      decision: {
        intent: 'dispatch_project_task',
        reply: 'Başlattım.',
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskTitle: 'Yavaş görev',
        agentPrompt: 'Yavaş iş',
      },
    });

    const timedOut = await f.service.sendMessage({
      text: 'Can Seller AI yavaş iş başlat',
      source: 'desktop',
      includeAudio: false,
    });
    expect(timedOut.message.text).toContain('süresi aşıldı');
    // Geç çözülen createTask asla takip listesine eklenmez veya otonom başlatılmaz.
    resolveCreateTask();
    await new Promise((r) => setTimeout(r, 20));
    expect(f.store.savedTrackedTasks).toHaveLength(0);
    expect(startDispatchedConversation).not.toHaveBeenCalled();

    // includeInlineAudio: true ile mobile sendMessage doğrudan inline audioBase64 döner.
    const fInline = createFixture({
      decision: { intent: 'chat', reply: 'Inline ses hazır.' },
    });
    const inlineRes = await fInline.service.sendMessage({
      text: 'Selam',
      source: 'mobile',
      includeAudio: true,
      includeInlineAudio: true,
    });
    expect(inlineRes.message.audioBase64).toBeTruthy();
    expect(inlineRes.message.audioMimeType).toBe('audio/wav');

    f.unsub();
    f.service.dispose();
    fInline.unsub();
    fInline.service.dispose();
  });

  it('surfaces finishSession STT errors into lastError and supports Tek Beyin getSyncSnapshot/mergeSyncSnapshot', async () => {
    const f = createFixture({
      finishSessionImpl: vi.fn(async () =>
        err({ type: 'local_stt_failed' as const, message: 'STT modeli çöktü' })
      ),
    });

    const pcm = Buffer.alloc(64).toString('base64');
    const res = await f.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'command',
      source: 'mobile',
    });
    expect(res.transcript).toBe('');
    expect(res.state.lastError).toBe('STT modeli çöktü');

    const localSnap = await f.service.getSyncSnapshot();
    expect(localSnap.version).toBe(1);
    const merged = await f.service.mergeSyncSnapshot({
      version: 1,
      hostName: 'Huawei',
      updatedAt: 1_700_000_090_000,
      activeConversationIds: { desktop: 'conv-h1', mobile: '' },
      conversations: {
        desktop: [
          {
            id: 'conv-h1',
            title: 'Huawei oturumu',
            createdAt: 1_700_000_080_000,
            updatedAt: 1_700_000_090_000,
            messages: [
              {
                id: 'mh1',
                role: 'user',
                text: 'Huawei devam',
                createdAt: 1_700_000_090_000,
                source: 'desktop',
              },
            ],
          },
        ],
        mobile: [],
      },
      trackedTasks: [],
    });
    expect(merged.conversations.desktop.some((c) => c.id === 'conv-h1')).toBe(true);

    f.unsub();
    f.service.dispose();
  });

  it('supports Wave 2A per-utterance overrides, Agent Team registration, and mediaDuckOnWake daemon sync', async () => {
    const registerAgentTeam = vi.fn(async () => {});
    const updateBridgeMeta = vi.fn(async () => {});
    const store = createMemoryStore({ withConversations: true });
    const createTask = vi.fn(async () =>
      ok({
        task: { id: 'task-team', name: 'Takım Görevi' },
        initialConversation: { id: 'conv-team' },
      })
    ) as unknown as HeySovraTaskDispatcher['createTask'];

    const service = new HeySovraService({
      store,
      router: {
        route: vi.fn(async () => ({
          intent: 'dispatch_project_task' as const,
          reply: 'Claude ile plan modunda Ajan Takımını başlattım.',
          projectId: 'proj-can',
          projectName: 'cansellerai',
          taskTitle: 'Takım Görevi',
          agentPrompt: 'Analiz yap',
          provider: 'claude',
          model: 'claude-sonnet-5-5',
          effort: 'high',
          permissionMode: 'plan' as const,
          useAgentTeam: true,
        })),
        dispose: vi.fn(),
      },
      voice: {
        synthesize: vi.fn(async () => err({ type: 'local_tts_unavailable' as const, message: 'off' })),
      },
      taskService: { createTask },
      listProjects: async () => PROJECTS,
      commandHubPorts: { registerAgentTeam },
      daemon: {
        getStatus: async () => ({
          supported: true,
          installed: true,
          running: true,
          plistPath: '/tmp/test.plist',
          bridgePort: 4321,
        }),
        installLaunchAgent: vi.fn(),
        uninstallLaunchAgent: vi.fn(),
        updateBridgeMeta,
      },
    });

    await service.setSettings({ mediaDuckOnWake: false });
    expect(updateBridgeMeta).toHaveBeenCalledWith({ mediaDuckOnWake: false });

    const out = await service.sendMessage({
      text: 'Can SellerAI işini Claude ile plan modunda ajan takımıyla yap',
      source: 'desktop',
      includeAudio: false,
    });

    expect(out.message.dispatchedTask?.provider).toBe('claude');
    expect(out.message.dispatchedTask?.permissionMode).toBe('plan');
    expect(registerAgentTeam).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-team',
        projectId: 'proj-can',
        taskId: 'task-team',
      })
    );
    // Tek seferlik görev geçersiz kılması kalıcı ayarı bozmaz
    expect(store.savedSettings.dispatchProvider).toBeNull();

    service.dispose();
  });

  it('handles Wave 2A safety confirmation gate (voice + button) and pending agent permission approvals', async () => {
    const cancelChat = vi.fn(async () => ({ ok: true }));
    const resolveAgentPermissionPort = vi.fn(async () => ({ ok: true }));
    const store = createMemoryStore({ withConversations: true });

    const route = vi.fn(async (input: Parameters<HydrogenRouter['route']>[0]) => {
      if (input.actionPort && input.userText.includes('durdur')) {
        const res = await input.actionPort.execute(
          { action: 'cancel_chat', args: { projectName: 'cansellerai' } },
          { channel: input.channel ?? 'desktop', userText: input.userText, projects: input.projects }
        );
        return {
          intent: 'chat' as const,
          reply: res.summary,
          ...(res.pendingConfirmation ? { pendingConfirmation: res.pendingConfirmation } : {}),
        };
      }
      return { intent: 'chat' as const, reply: 'Normal yanıt' };
    });

    const service = new HeySovraService({
      store,
      router: { route, dispose: vi.fn() },
      voice: {
        synthesize: vi.fn(async () => err({ type: 'local_tts_unavailable' as const, message: 'off' })),
      },
      taskService: { createTask: vi.fn() },
      listProjects: async () => PROJECTS,
      resolveConversationMeta: async () => ({
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskId: 'task-1',
        taskTitle: 'Yama',
        provider: 'claude',
      }),
      commandHubPorts: {
        listActiveChats: async () => [
          {
            id: 'conv-active',
            projectId: 'proj-can',
            projectName: 'cansellerai',
            title: 'Yama',
            provider: 'claude',
            status: 'running',
            updatedAt: Date.now(),
          },
        ],
        cancelChat,
        listPendingPermissionsForConversation: async () => [
          {
            requestId: 'perm-req-1',
            title: 'git push izni',
            detail: 'origin/main üzerine gönder',
            options: [
              { optionId: 'allow_once', kind: 'allow_once' },
              { optionId: 'reject_once', kind: 'reject_once' },
            ],
          },
        ],
        resolveAgentPermission: resolveAgentPermissionPort,
      },
    });

    // 1. Riskli komut önce onay bekler, henüz yürütülmez
    const first = await service.sendMessage({
      text: 'cansellerai sohbetini durdur',
      source: 'desktop',
      includeAudio: false,
    });
    expect(first.state.pendingConfirmation?.actionType).toBe('cancel_chat');
    expect(cancelChat).not.toHaveBeenCalled();

    // 2. Sesli "evet" onayı gelince yürütülür ve pendingConfirmation temizlenir
    const approved = await service.sendMessage({
      text: 'Evet onayla',
      source: 'desktop',
      includeAudio: false,
    });
    expect(cancelChat).toHaveBeenCalledWith('conv-active');
    expect(approved.state.pendingConfirmation).toBeNull();

    // 3. Ajan izin bildirimi state.pendingPermissions içine düşer ve sesli "izin ver" ile onaylanır
    await service.handleAgentEvent({
      type: 'notification',
      projectId: 'proj-can',
      taskId: 'task-1',
      conversationId: 'conv-active',
      timestamp: Date.now(),
      payload: { notificationType: 'permission_prompt', title: 'git push izni' },
    });
    const stateWithPerm = await service.getState({ channel: 'desktop' });
    expect(stateWithPerm.pendingPermissions).toHaveLength(1);
    expect(stateWithPerm.pendingPermissions?.[0]?.requestId).toBe('perm-req-1');

    const voicePermRes = await service.sendMessage({
      text: 'izin ver',
      source: 'desktop',
      includeAudio: false,
    });
    expect(resolveAgentPermissionPort).toHaveBeenCalledWith({
      conversationId: 'conv-active',
      requestId: 'perm-req-1',
      approved: true,
    });
    expect(voicePermRes.state.pendingPermissions).toEqual([]);

    // 4. Ekran/pano ekleri sendMessage ile yönlendiriciye güvenli şekilde iletilir
    await service.sendMessage({
      text: 'Ekrandaki hatayı açıkla',
      source: 'mobile',
      includeAudio: false,
      attachments: [
        { kind: 'clipboard', mimeType: 'text/plain', text: 'ReferenceError: foo is not defined' },
      ],
    });
    const lastRouteCall = route.mock.calls.at(-1)?.[0];
    expect(lastRouteCall?.attachmentTextBlocks?.join('\n')).toContain('ReferenceError: foo is not defined');

    service.dispose();
  });

  it('streams multi-sentence TTS chunks in order (chunk 0 immediately) and aborts remaining chunks on cancelListen or new turn', async () => {
    const longReply =
      'İlk cümle hemen okunmaya hazır olmalı ve kullanıcı beklemeden ilk sesi duymalıdır. ' +
      'İkinci cümle arka planda hazırlanırken akış kesintisiz biçimde sıraya alınmalıdır. ' +
      'Üçüncü cümle de son parça olarak işaretlenip oynatma bitince akışı tamamlamalıdır.';

    const synthResolvers: Array<() => void> = [];
    const synthCalls: string[] = [];
    const store = createMemoryStore();
    const service = new HeySovraService({
      store,
      router: {
        route: vi.fn(async () => ({ intent: 'chat' as const, reply: longReply })),
        dispose: vi.fn(),
      },
      voice: {
        synthesize: vi.fn(async ({ text }) => {
          synthCalls.push(text);
          await new Promise<void>((resolveFn) => {
            synthResolvers.push(resolveFn);
          });
          return ok({ bytes: new Uint8Array([9, 8, 7]), mimeType: 'audio/wav', durationMs: 800 });
        }),
      },
      taskService: { createTask: vi.fn() },
      listProjects: async () => PROJECTS,
    });

    const audioEvents: HeySovraEvent[] = [];
    const unsub = service.eventHost.resolve(undefined).subscribe((update) => {
      const event = (update as { delta?: { event?: HeySovraEvent } }).delta?.event;
      if (event?.type === 'audio') audioEvents.push(event);
    });

    await service.sendMessage({ text: 'Uzun anlat', source: 'desktop', includeAudio: true });

    // Chunk 0 sentezi hemen başlamış olmalı; çözülünce hemen 0. parça yayınlanır.
    await vi.waitFor(() => {
      expect(synthCalls).toHaveLength(1);
    });
    synthResolvers.shift()?.();

    await vi.waitFor(() => {
      expect(audioEvents).toHaveLength(1);
      expect(synthCalls).toHaveLength(2);
    });
    expect(audioEvents[0]?.chunkIndex).toBe(0);
    expect(audioEvents[0]?.chunkCount).toBeGreaterThanOrEqual(2);
    expect(audioEvents[0]?.isFinalChunk).toBe(false);

    // 2. parça sentezlenirken cancelListen gelirse kalan parçalar anında iptal edilmeli.
    await service.cancelListen({ channel: 'desktop' });
    synthResolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 30));

    expect(audioEvents).toHaveLength(1);
    expect(synthCalls).toHaveLength(2);

    // streamingTtsEnabled: false yapılınca tek parça halinde sentezlenir.
    const updatedState = await service.setSettings({
      streamingTtsEnabled: false,
      channel: 'desktop',
    });
    expect(updatedState.streamingTtsEnabled).toBe(false);
    audioEvents.length = 0;
    synthCalls.length = 0;

    await service.sendMessage({ text: 'Tek parça anlat', source: 'desktop', includeAudio: true });
    await vi.waitFor(() => {
      expect(synthCalls).toHaveLength(1);
    });
    synthResolvers.shift()?.();

    await vi.waitFor(() => {
      expect(audioEvents).toHaveLength(1);
    });
    expect(audioEvents[0]?.chunkIndex).toBe(0);
    expect(audioEvents[0]?.chunkCount).toBe(1);
    expect(audioEvents[0]?.isFinalChunk).toBe(true);

    unsub();
    service.dispose();
  });

  it('sets autoRelisten on voice-origin clarify and pendingConfirmation replies, respecting autoRelistenOnClarify setting', async () => {
    const clarifyReply =
      'Hangi projede işlem yapmamı istersin? ' +
      'Birden fazla uygun proje gördüm ve yanlış projede değişiklik yapmamak için adını netleştirmeni bekliyorum. ' +
      'Lütfen proje adını kısaca söyle.';

    const f = createFixture({
      transcript: 'testleri çalıştır',
      decision: { intent: 'clarify', reply: clarifyReply },
    });

    // 1. Sesli giriş + clarify -> reply, sonuç ve son audio parçasında autoRelisten: true
    const voiceRes = await f.service.processVoiceClip({
      pcm16Base64: 'A'.repeat(64),
      sampleRate: 16000,
      mode: 'command',
      source: 'desktop',
      includeAudio: true,
    });
    expect(voiceRes.autoRelisten).toBe(true);

    await vi.waitFor(() => {
      const audioEvents = f.events.filter((e) => e.type === 'audio');
      expect(audioEvents.some((e) => e.isFinalChunk === true)).toBe(true);
    });
    const audioEvents = f.events.filter((e) => e.type === 'audio');
    const finalAudio = audioEvents.find((e) => e.isFinalChunk === true);
    const nonFinalAudio = audioEvents.find((e) => e.isFinalChunk === false);
    expect(finalAudio?.autoRelisten).toBe(true);
    if (nonFinalAudio) {
      expect(nonFinalAudio.autoRelisten).toBeUndefined();
    }
    const replyEvent = f.events.find((e) => e.type === 'reply');
    expect(replyEvent?.autoRelisten).toBe(true);

    // 2. Yazılı giriş + clarify -> autoRelisten kapalı
    const typedRes = await f.service.sendMessage({
      text: 'yazılı testleri çalıştır',
      source: 'desktop',
      includeAudio: false,
    });
    expect(typedRes.autoRelisten).toBeUndefined();

    // 3. autoRelistenOnClarify: false ayarıyla sesli clarify'da bile autoRelisten kapanır
    const disabledState = await f.service.setSettings({
      autoRelistenOnClarify: false,
      channel: 'desktop',
    });
    expect(disabledState.autoRelistenOnClarify).toBe(false);

    const voiceDisabled = await f.service.processVoiceClip({
      pcm16Base64: 'A'.repeat(64),
      sampleRate: 16000,
      mode: 'command',
      source: 'desktop',
      includeAudio: false,
    });
    expect(voiceDisabled.autoRelisten).toBeUndefined();

    f.unsub();
    f.service.dispose();
  });

  it('keeps the Mac voice conversation going: relistens after any voice reply, not after typed ones', async () => {
    const f = createFixture({
      transcript: 'naber',
      decision: { intent: 'chat', reply: 'İyiyim kanka, sen nasılsın?' },
    });

    const voiceRes = await f.service.processVoiceClip({
      pcm16Base64: 'A'.repeat(64),
      sampleRate: 16000,
      mode: 'command',
      source: 'desktop',
      includeAudio: false,
    });
    expect(voiceRes.autoRelisten).toBe(true);

    const typedRes = await f.service.sendMessage({
      text: 'yazılı naber',
      source: 'desktop',
      includeAudio: false,
    });
    expect(typedRes.autoRelisten).toBeUndefined();

    f.unsub();
    f.service.dispose();
  });

  it('transcribePartial runs out-of-band without blocking exclusiveForChannel and enforces 3s timeout', async () => {
    let releaseSlowRoute!: () => void;
    const slowRouteDone = new Promise<void>((resolveFn) => {
      releaseSlowRoute = resolveFn;
    });

    const store = createMemoryStore();
    const cancelSession = vi.fn(async () => {});
    let hangStt = false;
    const service = new HeySovraService({
      store,
      router: {
        route: vi.fn(async () => {
          await slowRouteDone;
          return { intent: 'chat' as const, reply: 'Tamamlandı.' };
        }),
        dispose: vi.fn(),
      },
      voice: {
        streamingStt: {
          startSession: vi.fn(async () => ok({ sessionId: 'partial-1', sampleRate: 16000 })),
          pushChunk: vi.fn(async () => ok({ text: '', isEndpoint: false })),
          finishSession: vi.fn(async (_sid, signal) => {
            if (hangStt) {
              return new Promise<never>((_resolve, reject) => {
                signal?.addEventListener('abort', () => reject(new Error('aborted')));
              });
            }
            return ok({ text: 'orkestra testlerini', languageCode: 'tr' });
          }),
          cancelSession,
        },
        synthesize: vi.fn(async () => ok({ bytes: new Uint8Array([1, 2]), mimeType: 'audio/wav' })),
      },
      taskService: { createTask: vi.fn() },
      listProjects: async () => PROJECTS,
    });

    // Yavaş bir sendMessage kanal kilidini tutarken transcribePartial bloklanmadan anında dönmeli.
    const slowTurn = service.sendMessage({
      text: 'bekleyen iş',
      source: 'desktop',
      includeAudio: false,
    });

    const partial = await service.transcribePartial({
      pcmBase64: 'A'.repeat(64),
      sampleRate: 16000,
      channel: 'desktop',
    });
    expect(partial.text).toBe('orkestra testlerini');

    releaseSlowRoute();
    await slowTurn;

    // 3 sn zaman aşımı: STT takılırsa 3 saniyede güvenli biçimde boş metin döner, lastError kirletmez.
    vi.useFakeTimers();
    try {
      hangStt = true;
      const timedOutPromise = service.transcribePartial({
        pcmBase64: 'A'.repeat(64),
        sampleRate: 16000,
        channel: 'desktop',
      });
      await vi.advanceTimersByTimeAsync(3_100);
      const timedOut = await timedOutPromise;
      expect(timedOut).toEqual({ text: '' });
      const stateAfter = await service.getState({ channel: 'desktop' });
      expect(stateAfter.lastError).toBeNull();
    } finally {
      vi.useRealTimers();
    }

    service.dispose();
  });

  it('wake_daemon.py enforces high-energy barge-in threshold (max(noise_floor*5, 2600)) for >=300ms and strict Hey/Dur Sovra match', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptDir = resolve(here, '../../../../../resources/hey-sovra');
    const pyCode = [
      'import sys, json',
      `sys.path.insert(0, ${JSON.stringify(scriptDir)})`,
      'import wake_daemon as wd',
      'assert abs(wd._barge_in_threshold(0.004) - (2600.0 / 32768.0)) < 1e-6',
      'assert abs(wd._barge_in_threshold(0.025) - (0.025 * 5.0)) < 1e-6',
      'assert wd.detect_barge_in_wake("Hey Sovra")[0] is True',
      'assert wd.detect_barge_in_wake("Dur Sovra")[0] is True',
      'assert wd.detect_barge_in_wake("Hey Sovra hava durumu") == (True, "hava durumu", "hey sovra")',
      'assert wd.detect_barge_in_wake("ey sonra")[0] is False',
      'assert wd.detect_barge_in_wake("merhaba sovra")[0] is False',
      'gate = wd.BargeInGate()',
      'f = b"\\x00\\x00" * 1600',
      '# Normal hoparlor yankisi (RMS=0.05 < 0.0793) asla tetiklemez',
      'for _ in range(10): assert gate.feed(f, 0.05, 0.004) is None',
      '# Kisa darbe (<300ms, 2 kare) tetiklemez',
      'assert gate.feed(f, 0.12, 0.004) is None',
      'assert gate.feed(f, 0.12, 0.004) is None',
      'for _ in range(6): assert gate.feed(f, 0.01, 0.004) is None',
      '# >=300ms (3 kare) yuksek enerji + sessizlik -> aday kareleri dondurur',
      'assert gate.feed(f, 0.14, 0.004) is None',
      'assert gate.feed(f, 0.15, 0.004) is None',
      'assert gate.feed(f, 0.16, 0.004) is None',
      'assert gate.high_frames == 3',
      'for _ in range(12): assert gate.feed(f, 0.01, 0.004) is None',
      'for _ in range(40): assert gate.feed(f, 0.14, 0.004) is None',
      'for _ in range(21): assert gate.feed(f, 0.01, 0.004) is None',
      'out = gate.feed(f, 0.01, 0.004)',
      'assert out is not None and len(out) >= 3',
      'print(json.dumps({"ok": True, "captured": len(out)}))',
    ].join('\n');

    const stdout = execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout.trim()) as { ok: boolean; captured: number };
    expect(parsed.ok).toBe(true);
    expect(parsed.captured).toBeGreaterThanOrEqual(3);
  });

  it('forwards attachments from processVoiceClip across command, wake-in-command and wake-check paths and enforces schema bounds', async () => {
    const validParsed = heySovraProcessVoiceClipInputSchema.safeParse({
      pcm16Base64: 'A'.repeat(64),
      sampleRate: 16000,
      mode: 'command',
      source: 'desktop',
      attachments: [
        { kind: 'clipboard', mimeType: 'text/plain', text: 'TypeError: boom' },
      ],
    });
    expect(validParsed.success).toBe(true);

    const tooManyParsed = heySovraProcessVoiceClipInputSchema.safeParse({
      pcm16Base64: 'A'.repeat(64),
      sampleRate: 16000,
      mode: 'command',
      source: 'desktop',
      attachments: [
        { kind: 'clipboard', mimeType: 'text/plain', text: '1' },
        { kind: 'clipboard', mimeType: 'text/plain', text: '2' },
        { kind: 'clipboard', mimeType: 'text/plain', text: '3' },
        { kind: 'clipboard', mimeType: 'text/plain', text: '4' },
      ],
    });
    expect(tooManyParsed.success).toBe(false);

    const transcripts = [
      'Ekrandaki hatayı açıkla',
      'Hey Sovra panodaki hataya bak',
      'Hey Sovra şu ekranı özetle',
    ];
    let transcriptIdx = 0;

    const routedInputs: Array<{ attachmentTextBlocks?: readonly string[] }> = [];
    const f = createFixture({
      finishSessionImpl: async () =>
        ok({ text: transcripts[transcriptIdx++] ?? '', languageCode: 'tr' }),
      routeImpl: async (input) => {
        routedInputs.push(input as { attachmentTextBlocks?: readonly string[] });
        return { intent: 'chat' as const, reply: 'Ek bağlamı inceledim.' };
      },
    });

    // 1. mode: 'command' (normal komut)
    await f.service.processVoiceClip({
      pcm16Base64: 'A'.repeat(64),
      sampleRate: 16000,
      mode: 'command',
      source: 'desktop',
      includeAudio: false,
      attachments: [
        { kind: 'clipboard', mimeType: 'text/plain', text: 'CLIP_ERR_COMMAND_1' },
      ],
    });
    expect(routedInputs[0]?.attachmentTextBlocks?.join('\n')).toContain('CLIP_ERR_COMMAND_1');

    // 2. mode: 'command' (uyandırma + komut birlikte)
    await f.service.processVoiceClip({
      pcm16Base64: 'A'.repeat(64),
      sampleRate: 16000,
      mode: 'command',
      source: 'desktop',
      includeAudio: false,
      attachments: [
        { kind: 'clipboard', mimeType: 'text/plain', text: 'CLIP_ERR_WAKE_IN_CMD_2' },
      ],
    });
    expect(routedInputs[1]?.attachmentTextBlocks?.join('\n')).toContain('CLIP_ERR_WAKE_IN_CMD_2');

    // 3. mode: 'wake-check' (uyandırma + komut)
    await f.service.processVoiceClip({
      pcm16Base64: 'A'.repeat(64),
      sampleRate: 16000,
      mode: 'wake-check',
      source: 'wake-mobile',
      includeAudio: false,
      attachments: [
        { kind: 'clipboard', mimeType: 'text/plain', text: 'CLIP_ERR_WAKE_CHECK_3' },
      ],
    });
    expect(routedInputs[2]?.attachmentTextBlocks?.join('\n')).toContain('CLIP_ERR_WAKE_CHECK_3');

    f.service.dispose();
  });

  it('steers an existing task via steer_task and re-announces when the follow-up turn finishes', async () => {
    let clock = 1_700_000_000_000;
    const steerer = vi.fn(
      async (_input: { conversationId: string; promptText: string; hiddenContext?: string }) => ({
        ok: true as const,
      })
    );
    const f = createFixture({
      withConversationsStore: true,
      now: () => (clock += 1_000),
      initialTrackedTasks: [
        {
          conversationId: 'conv-existing-1',
          taskId: 'task-existing-1',
          projectId: 'proj-can',
          projectName: 'cansellerai',
          taskTitle: 'Sipariş ekranı',
          agentPrompt: 'Sipariş ekranını kur.',
          provider: 'antigravity',
          channel: 'desktop',
          heySovraConversationId: 'hs-1',
          status: 'completed',
          dispatchedAt: clock - 30_000,
          completedAt: clock - 10_000,
          lastAssistantText: 'Sipariş ekranı hazır.',
          announcedTurnKey: 'conv-existing-1::stop::Sipariş ekranı hazır.',
        },
      ],
      routeImpl: async ({ recentTasks }) => {
        const target = recentTasks?.find((t) => t.isTarget);
        expect(target?.conversationId).toBe('conv-existing-1');
        return {
          intent: 'steer_task',
          reply: 'Tamam, sipariş ekranı görevine filtre geliştirmesini ilettim.',
          conversationId: 'conv-existing-1',
          projectId: 'proj-can',
          projectName: 'cansellerai',
          taskTitle: 'Sipariş ekranı',
          agentPrompt: 'Sipariş ekranına tarih filtresi de ekle.',
        };
      },
    });
    f.service.setConversationSteerer(steerer);

    const steered = await f.service.sendMessage({
      text: 'Buna tarih filtresi de ekle',
      source: 'wake-mobile',
      includeAudio: false,
      targetConversationId: 'conv-existing-1',
    });

    expect(steerer).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-existing-1',
        promptText: 'Sipariş ekranına tarih filtresi de ekle.',
        hiddenContext: expect.stringContaining("Kullanıcının adı Selim'dir"),
      })
    );
    expect(steerer.mock.calls[0]?.[0]?.hiddenContext).toContain('Atlas notlarına erişimin var');
    expect(steered.message.intent).toBe('steer_task');
    expect(steered.message.dispatchedTask?.actionKind).toBe('steered');
    expect(steered.state.trackedTasks?.[0]).toMatchObject({
      conversationId: 'conv-existing-1',
      status: 'running',
    });

    await f.service.handleAgentEvent({
      type: 'stop',
      projectId: 'proj-can',
      taskId: 'task-existing-1',
      conversationId: 'conv-existing-1',
      timestamp: clock + 5_000,
      payload: { lastAssistantMessage: 'Tarih filtresi eklendi ve doğrulandı.' },
    });

    const audioAnn = f.events.find((e) => e.type === 'audio' && e.announcement === true);
    expect(audioAnn?.channel).toBe('mobile');
    expect(audioAnn?.dispatchedTask?.conversationId).toBe('conv-existing-1');
    expect(audioAnn?.announcementText).toContain('Tarih filtresi eklendi');

    f.unsub();
    f.service.dispose();
  });

  it('creates a brand new local project and dispatches its initial autonomous task on create_project', async () => {
    const projectCreator = vi.fn(async ({ name }: { name: string }) => ({
      ok: true as const,
      created: true,
      project: {
        id: 'proj-new-watch',
        name,
        path: `/Users/selim/projects/${name}`,
        baseRef: null,
        repositoryWorkspaceId: 'ws-new-watch',
      },
    }));
    const starter = vi.fn(async () => {});
    const f = createFixture({
      withConversationsStore: true,
      startDispatchedConversation: starter,
      decision: {
        intent: 'create_project',
        reply: 'Tamam, Fatura Takip projesini oluşturup görevi başlattım.',
        newProjectName: 'Fatura Takip',
        taskTitle: 'Gelir gider tablosu kur',
        agentPrompt: 'Basit bir gelir gider takip ekranı hazırla.',
      },
    });
    f.service.setLocalProjectCreator(projectCreator);

    const out = await f.service.sendMessage({
      text: 'Yeni bir proje başlat adı Fatura Takip olsun, içine gelir gider tablosu kur',
      source: 'wake-mobile',
      includeAudio: false,
    });

    expect(projectCreator).toHaveBeenCalledWith({ name: 'Fatura Takip' });
    expect(out.message.intent).toBe('create_project');
    expect(out.message.dispatchedTask?.projectName).toBe('Fatura Takip');
    expect(out.message.dispatchedTask?.actionKind).toBe('created_project');
    expect(starter).toHaveBeenCalledTimes(1);
    expect(starter).toHaveBeenCalledWith(
      out.message.dispatchedTask?.conversationId,
      out.message.dispatchedTask?.taskId
    );

    f.unsub();
    f.service.dispose();
  });

  it('extractFirstCompleteSentence handles Turkish abbreviations, min length, and max chunk cap', () => {
    expect(extractFirstCompleteSentence('Kısa. Devamı var')).toBeNull();
    expect(
      extractFirstCompleteSentence('Randevuyu Dr. Yılmaz yarın sabah saat onda onayladı. Harika.')
    ).toBe('Randevuyu Dr. Yılmaz yarın sabah saat onda onayladı.');
    expect(
      extractFirstCompleteSentence(
        'Selim, testlerin tamamı geçti ve sürüm yayına hazır! Şimdi detayları da özetliyorum.'
      )
    ).toBe('Selim, testlerin tamamı geçti ve sürüm yayına hazır!');
    expect(extractFirstCompleteSentence('A'.repeat(130) + '. İkinci cümle.')).toBeNull();
  });

  it('routes zero-LLM fast-path replies and direct actions without invoking Hydrogen router', async () => {
    const f = createFixture({
      decision: { intent: 'chat', reply: 'Router çağrıldı.' },
    });

    const timeRes = await f.service.sendMessage({
      text: 'saat kaç',
      source: 'desktop',
      includeAudio: false,
    });
    expect(timeRes.message.intent).toBe('chat');
    expect(timeRes.message.text).toMatch(/Şu an saat \d{2}:\d{2}\./);
    expect(f.route).not.toHaveBeenCalled();

    const greetRes = await f.service.sendMessage({
      text: 'Merhaba',
      source: 'desktop',
      includeAudio: false,
    });
    expect(greetRes.message.intent).toBe('chat');
    expect(greetRes.message.text).toMatch(/Selam|yardımcı/i);
    expect(f.route).not.toHaveBeenCalled();

    const limitsRes = await f.service.sendMessage({
      text: 'limitlerim ne durumda',
      source: 'desktop',
      includeAudio: false,
    });
    expect(limitsRes.message.intent).toBe('chat');
    expect(limitsRes.message.text.trim().length).toBeGreaterThan(0);
    expect(f.route).not.toHaveBeenCalled();

    // Ek varsa fast-path devre dışı kalır ve router çalışır.
    await f.service.sendMessage({
      text: 'Merhaba',
      source: 'desktop',
      includeAudio: false,
      attachments: [{ kind: 'clipboard', mimeType: 'text/plain', text: 'log satırı' }],
    });
    expect(f.route).toHaveBeenCalledTimes(1);

    f.unsub();
    f.service.dispose();
  });

  it('emits live reply-delta events and reuses speculative parallel first-sentence TTS as chunk 0', async () => {
    const synthTexts: string[] = [];
    const store = createMemoryStore();
    const service = new HeySovraService({
      store,
      router: {
        route: vi.fn(async (input) => {
          const sentence1 = 'Selim, kurulumun tamamlandı ve sistem sorunsuz çalışıyor.';
          const sentence2 = 'Şimdi de arka plandaki tüm testleri kontrol ediyorum ve sonuçları birazdan paylaşacağım.';
          input.onReplyDelta?.({ intent: 'chat', replyText: 'Selim, kurulumun ' });
          input.onReplyDelta?.({
            intent: 'chat',
            replyText: `${sentence1} Şimdi`,
          });
          // Spekülatif TTS'in arka planda tetiklenmesi için kısa mikro-tur ver.
          await new Promise((r) => setTimeout(r, 15));
          input.onReplyDelta?.({
            intent: 'chat',
            replyText: `${sentence1} ${sentence2}`,
          });
          return {
            intent: 'chat' as const,
            reply: `${sentence1} ${sentence2}`,
          };
        }),
        dispose: vi.fn(),
      },
      voice: {
        streamingStt: {
          startSession: vi.fn(async () => ok({ sessionId: 's-spec', sampleRate: 16000 })),
          pushChunk: vi.fn(async () => ok({ text: '', isEndpoint: false })),
          finishSession: vi.fn(async () => ok({ text: '', languageCode: 'tr' })),
          cancelSession: vi.fn(async () => {}),
        },
        synthesize: vi.fn(async ({ text }: { text: string }) => {
          synthTexts.push(text);
          return ok({ bytes: new Uint8Array([9, 8, 7, 6]), mimeType: 'audio/wav' });
        }),
      },
      taskService: { createTask: vi.fn() },
      listProjects: async () => PROJECTS,
    });

    const events: HeySovraEvent[] = [];
    const sub = service.eventHost.resolve(undefined);
    const unsub = sub.subscribe((update) => {
      const ev = (update as { delta?: { event?: HeySovraEvent } }).delta?.event;
      if (ev) events.push(ev);
    });

    const res = await service.sendMessage({
      text: 'Sistemin son durumunu uzun uzun anlatır mısın',
      source: 'desktop',
      includeAudio: true,
    });
    expect(res.message.text).toContain('Selim, kurulumun tamamlandı');

    await vi.waitFor(() => {
      const audioEvents = events.filter((e) => e.type === 'audio');
      expect(audioEvents.some((e) => e.isFinalChunk === true)).toBe(true);
    });

    const deltaEvents = events.filter((e) => e.type === 'reply-delta');
    expect(deltaEvents.length).toBeGreaterThanOrEqual(2);
    expect(deltaEvents[0]?.turnId).toBe(res.message.id);

    const audioEvents = events.filter((e) => e.type === 'audio');
    expect(audioEvents.length).toBe(2);
    expect(audioEvents[0]?.chunkIndex).toBe(0);
    expect(audioEvents[0]?.isFinalChunk).toBe(false);
    expect(audioEvents[1]?.chunkIndex).toBe(1);
    expect(audioEvents[1]?.isFinalChunk).toBe(true);

    // İlk cümle spekülatif olarak YALNIZCA BİR KEZ sentezlenip chunk 0 olarak yeniden kullanılmalı.
    expect(synthTexts).toHaveLength(2);
    expect(synthTexts[0]).toBe('Selim, kurulumun tamamlandı ve sistem sorunsuz çalışıyor.');
    expect(synthTexts[1]).toContain('arka plandaki tüm testleri');

    unsub();
    service.dispose();
  });

  it('caps cold Atlas pre-router fetch at ~150ms and serves cached snapshot on subsequent turns', async () => {
    let atlasCalls = 0;
    let resolveColdAtlas!: (value: string) => void;
    const coldAtlasPromise = new Promise<string>((resolve) => {
      resolveColdAtlas = resolve;
    });

    const seenAtlasContexts: Array<string | null | undefined> = [];
    const f = createFixture({
      atlas: {
        getContextSnapshot: vi.fn(async () => {
          atlasCalls += 1;
          return coldAtlasPromise;
        }),
        lookup: vi.fn(async () => ({ ok: true, source: 'atlas', content: '' })),
      },
      routeImpl: async (input) => {
        seenAtlasContexts.push(input.atlasContext);
        return { intent: 'chat' as const, reply: 'Tamam, not aldım.' };
      },
    });

    const t0 = Date.now();
    await f.service.sendMessage({
      text: 'Atlas notlarımda son durum nedir',
      source: 'desktop',
      includeAudio: false,
    });
    const elapsedMs = Date.now() - t0;

    // 150ms sınırından dolayı soğuk Atlas çağrısı yönlendirmeyi uzun süre bloklamamalı.
    expect(elapsedMs).toBeLessThan(600);
    expect(seenAtlasContexts[0]).toBeUndefined();
    expect(atlasCalls).toBe(1);

    // Arka plan Atlas çağrısı tamamlandığında önbellek dolar ve sonraki turda anında (0ms) gelir.
    resolveColdAtlas('## Acik Konular\n- Hiz optimizasyonu');
    await new Promise((r) => setTimeout(r, 20));

    await f.service.sendMessage({
      text: 'Şimdi Atlas notlarıma tekrar bak',
      source: 'desktop',
      includeAudio: false,
    });
    expect(seenAtlasContexts[1]).toContain('Hiz optimizasyonu');
    expect(atlasCalls).toBe(1);

    f.unsub();
    f.service.dispose();
  });

  it('delivers proactive task completion via voice-and-notification, notification-only, and TTS-failure fallback', async () => {
    let clock = 1_700_000_000_000;
    const f = createFixture({
      withConversationsStore: true,
      now: () => clock,
      decision: {
        intent: 'dispatch_project_task',
        reply: 'Tamam, Can Seller AI projesinde başlattım.',
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskTitle: 'Sipariş kontrolü',
        agentPrompt: 'Siparişleri kontrol et.',
      },
    });

    // 1) Varsayılan mod (voice-and-notification): hem sesli anons hem proaktif bildirim gider.
    const first = await f.service.sendMessage({
      text: 'Can Seller AI sipariş kontrolünü başlat',
      source: 'desktop',
      includeAudio: false,
    });
    const firstConvId = first.message.dispatchedTask!.conversationId;
    clock += 5_000;
    await f.service.handleAgentEvent({
      type: 'stop',
      projectId: 'proj-can',
      taskId: first.message.dispatchedTask!.taskId,
      conversationId: firstConvId,
      timestamp: clock,
      payload: { lastAssistantMessage: 'Tüm siparişler temiz.' },
    });

    expect(f.synthesize).toHaveBeenCalledTimes(1);
    expect(f.onTaskCompletionNotification).toHaveBeenCalledTimes(1);
    expect(f.onTaskCompletionNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conversationId: firstConvId,
        outcome: 'completed',
        deliveryMode: 'voice-and-notification',
        voiceDelivered: true,
      })
    );
    const firstReplyEv = f.events.find((e) => e.type === 'reply' && e.announcement === true);
    expect(firstReplyEv?.taskStatus).toBe('completed');

    // 2) Yalnızca bildirim modu (notification): TTS hiç çağrılmaz, bildirim voiceDelivered:false ile gider.
    await f.service.setSettings({ taskAnnouncementMode: 'notification' });
    const second = await f.service.sendMessage({
      text: 'İkinci kontrolü başlat',
      source: 'desktop',
      includeAudio: false,
    });
    const secondConvId = second.message.dispatchedTask!.conversationId;
    clock += 5_000;
    await f.service.handleAgentEvent({
      type: 'stop',
      projectId: 'proj-can',
      taskId: second.message.dispatchedTask!.taskId,
      conversationId: secondConvId,
      timestamp: clock,
      payload: { lastAssistantMessage: 'İkinci kontrol bitti.' },
    });

    expect(f.synthesize).toHaveBeenCalledTimes(1);
    expect(f.onTaskCompletionNotification).toHaveBeenCalledTimes(2);
    expect(f.onTaskCompletionNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conversationId: secondConvId,
        outcome: 'completed',
        deliveryMode: 'notification',
        voiceDelivered: false,
      })
    );
    expect(
      f.events.filter((e) => e.type === 'audio' && e.announcement === true)
    ).toHaveLength(1);

    // 3) Yalnızca sesli mod (voice): TTS başarılıysa bildirim gönderilmez.
    await f.service.setSettings({ taskAnnouncementMode: 'voice' });
    const third = await f.service.sendMessage({
      text: 'Üçüncü kontrolü başlat',
      source: 'desktop',
      includeAudio: false,
    });
    const thirdConvId = third.message.dispatchedTask!.conversationId;
    clock += 5_000;
    await f.service.handleAgentEvent({
      type: 'stop',
      projectId: 'proj-can',
      taskId: third.message.dispatchedTask!.taskId,
      conversationId: thirdConvId,
      timestamp: clock,
      payload: { lastAssistantMessage: 'Üçüncü kontrol bitti.' },
    });

    expect(f.synthesize).toHaveBeenCalledTimes(2);
    expect(f.onTaskCompletionNotification).toHaveBeenCalledTimes(2);

    f.unsub();
    f.service.dispose();

    // 4) Yalnızca sesli modda TTS başarısız olursa otomatik proaktif bildirim yedeği devreye girer.
    const fFallback = createFixture({
      withConversationsStore: true,
      ttsFails: true,
      decision: {
        intent: 'dispatch_project_task',
        reply: 'Tamam, başlattım.',
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskTitle: 'TTS yedek testi',
        agentPrompt: 'Test et.',
      },
    });
    await fFallback.service.setSettings({ taskAnnouncementMode: 'voice' });
    const fourth = await fFallback.service.sendMessage({
      text: 'TTS yedek testini başlat',
      source: 'desktop',
      includeAudio: false,
    });
    await fFallback.service.handleAgentEvent({
      type: 'error',
      projectId: 'proj-can',
      taskId: fourth.message.dispatchedTask!.taskId,
      conversationId: fourth.message.dispatchedTask!.conversationId,
      timestamp: clock + 10_000,
      payload: { message: 'Bağlantı koptu.' },
    });

    expect(fFallback.onTaskCompletionNotification).toHaveBeenCalledTimes(1);
    expect(fFallback.onTaskCompletionNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: fourth.message.dispatchedTask!.conversationId,
        outcome: 'error',
        deliveryMode: 'voice',
        voiceDelivered: false,
      })
    );

    fFallback.unsub();
    fFallback.service.dispose();
  });

  it('proactively notifies the user when autonomous task kickoff fails immediately', async () => {
    const f = createFixture({
      withConversationsStore: true,
      decision: {
        intent: 'dispatch_project_task',
        reply: 'Tamam, başlattım.',
        projectId: 'proj-can',
        projectName: 'cansellerai',
        taskTitle: 'Başlatma hatası testi',
        agentPrompt: 'Çalıştır.',
      },
      startDispatchedConversation: vi.fn(async () => {
        throw new Error('ACP bağlantısı reddedildi');
      }),
    });

    const dispatched = await f.service.sendMessage({
      text: 'Başlatma hatası testini çalıştır',
      source: 'desktop',
      includeAudio: false,
    });

    await vi.waitFor(() => {
      expect(f.onTaskCompletionNotification).toHaveBeenCalledTimes(1);
    });
    expect(f.onTaskCompletionNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: dispatched.message.dispatchedTask!.conversationId,
        outcome: 'error',
      })
    );
    const errReply = f.events.find(
      (e) => e.type === 'reply' && e.announcement === true && e.taskStatus === 'error'
    );
    expect(errReply?.announcementText).toContain('ACP bağlantısı reddedildi');

    f.unsub();
    f.service.dispose();
  });
});

describe('HeySovraService "yalnızca benim sesim"', () => {
  function createSpeakerService(options?: { enrolled?: boolean }) {
    let enrolled = options?.enrolled ?? false;
    const daemon = {
      getStatus: vi.fn(async () => ({
        supported: true,
        installed: true,
        running: true,
        plistPath: '/tmp/test.plist',
        bridgePort: 4321,
      })),
      installLaunchAgent: vi.fn(),
      uninstallLaunchAgent: vi.fn(),
      updateBridgeMeta: vi.fn(async () => {}),
      getSpeakerProfileStatus: vi.fn(async () => ({
        available: true,
        enrolled,
        createdAt: enrolled ? 1 : null,
      })),
      enrollSpeaker: vi.fn(async () => {
        enrolled = true;
        return { ok: true, enrolled: true };
      }),
      clearSpeakerProfile: vi.fn(async () => {
        enrolled = false;
      }),
      verifySpeaker: vi.fn(async () => ({ checked: true, verified: false, score: 0.2 })),
    };
    const router = { route: vi.fn(), dispose: vi.fn() };
    const service = new HeySovraService({
      store: createMemoryStore(),
      router: router as never,
      voice: {
        synthesize: vi.fn(async () => err({ type: 'local_tts_unavailable' as const, message: 'off' })),
      },
      taskService: { createTask: vi.fn() as never },
      listProjects: async () => PROJECTS,
      daemon: daemon as never,
    });
    return { service, daemon, router };
  }

  it('ses parmak izi yokken kilit açılamaz ve doğrulama her sesi geçirir', async () => {
    const { service, daemon } = createSpeakerService();
    const state = await service.setSettings({ speakerLockEnabled: true });
    expect(state.speakerLockEnabled).toBe(false);
    expect(state.speakerEnrolled).toBe(false);
    const result = await service.verifySpeaker({ pcm16Base64: 'AAAAAAAAAAAAAAAAAAAAAA==' });
    expect(result).toEqual({ verified: true, checked: false, score: null });
    expect(daemon.verifySpeaker).not.toHaveBeenCalled();
    service.dispose();
  });

  it('sesi tanıtınca kilidi açar, servise eşik gönderir ve yabancı sesi reddeder', async () => {
    const { service, daemon } = createSpeakerService();
    const enrolled = await service.enrollSpeaker({ seconds: 15 });
    expect(enrolled.ok).toBe(true);
    expect(enrolled.state.speakerEnrolled).toBe(true);
    expect(enrolled.state.speakerLockEnabled).toBe(true);
    expect(daemon.enrollSpeaker).toHaveBeenCalledWith(15);
    expect(daemon.updateBridgeMeta).toHaveBeenCalledWith({
      speakerLockEnabled: true,
      speakerLockThreshold: SPEAKER_LOCK_THRESHOLDS.normal,
    });

    await service.setSettings({ speakerLockStrictness: 'strict' });
    const result = await service.verifySpeaker({ pcm16Base64: 'AAAAAAAAAAAAAAAAAAAAAA==' });
    expect(result).toEqual({ checked: true, verified: false, score: 0.2 });
    expect(daemon.verifySpeaker).toHaveBeenCalledWith(
      expect.any(Buffer),
      SPEAKER_LOCK_THRESHOLDS.strict
    );
    service.dispose();
  });

  it('telefon/saat uyanma sesi sahibin değilse hakemliğe girmez, sahibinse kilit bilgisini döner', async () => {
    const { service, daemon } = createSpeakerService({ enrolled: true });
    await service.setSettings({ speakerLockEnabled: true });
    const wake = Buffer.alloc(38_400, 8);
    const pcm = Buffer.concat([Buffer.alloc(12_800), wake, Buffer.alloc(64_000, 2)]).toString('base64');

    const rejected = await service.claimWake({
      channel: 'mobile',
      source: 'wake-mobile',
      device: 'phone',
      score: 30,
      pcm16Base64: pcm,
    });
    expect(rejected).toMatchObject({ granted: false, speakerRejected: true, speakerLockEnabled: true });
    expect(daemon.verifySpeaker).toHaveBeenCalledWith(wake, SPEAKER_LOCK_THRESHOLDS.normal);

    daemon.verifySpeaker.mockResolvedValueOnce({ checked: true, verified: true, score: 0.7 });
    const granted = await service.claimWake({
      channel: 'mobile',
      source: 'wake-mobile',
      pcm16Base64: pcm,
    });
    expect(granted).toMatchObject({ granted: true, speakerLockEnabled: true });
    expect(granted.speakerRejected).toBeUndefined();
    service.dispose();
  });

  it('kilit kapalıyken telefonun sesi kontrol edilmez ve kilit bilgisi dönmez', async () => {
    const { service, daemon } = createSpeakerService({ enrolled: true });
    const out = await service.claimWake({
      channel: 'mobile',
      source: 'wake-mobile',
      pcm16Base64: 'AAAAAAAAAAAAAAAAAAAAAA==',
    });
    expect(out.granted).toBe(true);
    expect(out.speakerLockEnabled).toBeUndefined();
    expect(daemon.verifySpeaker).not.toHaveBeenCalled();
    service.dispose();
  });

  it('eski istemci komutla birlikte ses gönderse de kimliği tekrar kontrol etmez', async () => {
    const { service, daemon, router } = createSpeakerService({ enrolled: true });
    router.route.mockResolvedValue({ text: 'Peki' });
    await service.setSettings({ speakerLockEnabled: true });
    const out = await service.sendMessage({
      text: 'bir şey söyle',
      source: 'wake-mobile',
      device: 'phone',
      voicePcm16Base64: 'AAAAAAAAAAAAAAAAAAAAAA==',
    });
    expect(out.speakerRejected).toBeUndefined();
    expect(daemon.verifySpeaker).not.toHaveBeenCalled();
    service.dispose();
  });

  it('saatten gelen komutu tekrar kimlik kontrolünden geçirmez', async () => {
    const { service, daemon } = createSpeakerService({ enrolled: true });
    await service.setSettings({ speakerLockEnabled: true });
    const out = await service.processVoiceClip({
      pcm16Base64: 'AAAAAAAAAAAAAAAAAAAAAA==',
      mode: 'command',
      source: 'wake-mobile',
      device: 'watch',
    });
    expect(out.speakerRejected).toBeUndefined();
    expect(daemon.verifySpeaker).not.toHaveBeenCalled();
    service.dispose();
  });

  it('masaüstünde yalnızca uyandırma örneğini kontrol eder', async () => {
    const { service, daemon } = createSpeakerService({ enrolled: true });
    await service.setSettings({ speakerLockEnabled: true });

    const desktopOut = await service.processVoiceClip({
      pcm16Base64: 'AAAAAAAAAAAAAAAAAAAAAA==',
      mode: 'command',
      source: 'desktop',
    });
    expect(desktopOut.speakerRejected).toBeUndefined();

    const wakeMacOut = await service.processVoiceClip({
      pcm16Base64: 'AAAAAAAAAAAAAAAAAAAAAA==',
      mode: 'wake-check',
      source: 'wake-mac',
    });
    expect(wakeMacOut).toMatchObject({ transcript: '', wakeDetected: false, speakerRejected: true });
    expect(daemon.verifySpeaker).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('ses kaydı silinince kilit kapanır', async () => {
    const { service, daemon } = createSpeakerService({ enrolled: true });
    await service.setSettings({ speakerLockEnabled: true });
    const state = await service.clearSpeakerProfile();
    expect(daemon.clearSpeakerProfile).toHaveBeenCalled();
    expect(state.speakerEnrolled).toBe(false);
    expect(state.speakerLockEnabled).toBe(false);
    expect(daemon.updateBridgeMeta).toHaveBeenLastCalledWith(
      expect.objectContaining({ speakerLockEnabled: false })
    );
    service.dispose();
  });
});

describe('HeySovraService uyanma anında paralel ön ısıtma', () => {
  it('triggerWake, claimWake ve processVoiceClip girişinde dikte bitmeden prewarmVoice ve router.warmUp çağırır', async () => {
    const prewarmVoice = vi.fn();
    const warmUp = vi.fn();
    const order: string[] = [];
    prewarmVoice.mockImplementation(() => order.push('prewarmVoice'));
    warmUp.mockImplementation((scope?: string) => order.push(`warmUp:${scope ?? 'desktop'}`));

    const store = createMemoryStore();
    const service = new HeySovraService({
      store,
      router: {
        route: vi.fn(async () => ({ intent: 'chat' as const, reply: 'Hazırım.' })),
        warmUp,
        dispose: vi.fn(),
      },
      voice: {
        streamingStt: {
          startSession: vi.fn(async () => {
            order.push('stt:start');
            return ok({ sessionId: 's-1', sampleRate: 16_000 });
          }),
          pushChunk: vi.fn(async () => ok({ text: 'selam', isEndpoint: false })),
          finishSession: vi.fn(async () => ok({ text: 'selam', languageCode: 'tr' })),
          cancelSession: vi.fn(async () => {}),
        },
        synthesize: vi.fn(async () => err({ type: 'local_tts_unavailable' as const, message: 'off' })),
      },
      taskService: { createTask: vi.fn() as never },
      listProjects: async () => PROJECTS,
      prewarmVoice,
    });

    // 1) claimWake (mobil) -> hem router.warmUp('mobile') hem prewarmVoice hemen çağrılır.
    await service.claimWake({ channel: 'mobile', source: 'wake-mobile' });
    expect(warmUp).toHaveBeenCalledWith('mobile');
    expect(prewarmVoice).toHaveBeenCalledTimes(1);

    warmUp.mockClear();
    prewarmVoice.mockClear();

    // 2) triggerWake (claimed: true dahil) -> router.warmUp('desktop') ve prewarmVoice hemen çağrılır.
    await service.triggerWake({ source: 'daemon', phase: 'listening' }, { claimed: true });
    expect(warmUp).toHaveBeenCalledWith('desktop');
    expect(prewarmVoice).toHaveBeenCalledTimes(1);

    warmUp.mockClear();
    prewarmVoice.mockClear();
    order.length = 0;

    // 3) processVoiceClip -> STT başlamadan önce ön ısıtma tetiklenir.
    await service.processVoiceClip({
      pcm16Base64: 'AAAAAAAAAAAAAAAAAAAAAA==',
      mode: 'command',
      source: 'desktop',
    });
    expect(order.indexOf('warmUp:desktop')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('prewarmVoice')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('stt:start')).toBeGreaterThan(order.indexOf('prewarmVoice'));

    service.dispose();
  });

  it('passes Selim user identity and Atlas access rule in hiddenContext to dispatched and steered agents', async () => {
    const f = createFixture({
      routeImpl: async ({ userText }) => {
        if (userText.includes('yönlendir')) {
          return {
            intent: 'steer_task',
            reply: 'Tamam, ilettim.',
            conversationId: 'conv-steer-selim',
            projectId: 'proj-can',
            projectName: 'cansellerai',
            taskTitle: 'Mevcut görev',
            agentPrompt: 'Buna ek test yaz.',
          };
        }
        return {
          intent: 'dispatch_project_task',
          reply: 'Tamam, başlattım.',
          projectId: 'proj-can',
          projectName: 'cansellerai',
          taskTitle: 'Atlas kontrolü',
          agentPrompt: 'Atlas notlarını dikkate alarak raporu hazırla.',
        };
      },
    });
    const steerer = vi.fn(
      async (_input: { conversationId: string; promptText: string; hiddenContext?: string }) => ({
        ok: true as const,
      })
    );
    f.service.setConversationSteerer(steerer);

    await f.service.sendMessage({
      text: 'Can Seller AI projesinde raporu hazırla',
      source: 'desktop',
      includeAudio: false,
    });

    const firstTaskParams = vi.mocked(f.createTask).mock.calls[0]?.[0];
    const initialQueue = firstTaskParams?.taskConfig.initialConversation?.initialQueue;
    expect(initialQueue).toHaveLength(1);
    expect(initialQueue?.[0]?.text).toBe('Atlas notlarını dikkate alarak raporu hazırla.');
    expect(initialQueue?.[0]?.hiddenContext).toContain("Kullanıcının adı Selim'dir");
    expect(initialQueue?.[0]?.hiddenContext).toContain('Atlas notlarına erişimin var');

    // Atlas erişimi kapatılırsa kullanıcı adı (Selim) korunur, Atlas erişimi iddia edilmez.
    await f.service.setSettings({ atlasAccessEnabled: false });
    await f.service.sendMessage({
      text: 'Mevcut görevi yönlendir',
      source: 'desktop',
      includeAudio: false,
    });
    expect(steerer).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-steer-selim',
        promptText: 'Buna ek test yaz.',
      })
    );
    const steeredCtx = steerer.mock.calls[0]?.[0]?.hiddenContext ?? '';
    expect(steeredCtx).toContain("Kullanıcının adı Selim'dir");
    expect(steeredCtx).not.toContain('Atlas notlarına erişimin var');

    f.unsub();
    f.service.dispose();
  });
});

