import { err, ok } from '@orkestra/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@core/primitives/agents/api';
import {
  HEY_SOVRA_CONVERSATION_TTL_MS,
  HEY_SOVRA_INACTIVITY_RESET_MS,
  type HeySovraChannel,
  type HeySovraEvent,
  type HeySovraMessage,
} from '../api/contract';
import {
  HeySovraService,
  type HeySovraConversationMeta,
  type HeySovraDaemonPort,
  type HeySovraPersistedConversation,
  type HeySovraPersistedSettings,
  type HeySovraProjectRecord,
  type HeySovraStore,
  type HeySovraTaskDispatcher,
  type HeySovraTrackedTask,
  type HeySovraVoicePort,
} from './hey-sovra-service';
import type {
  HydrogenAtlasPort,
  HydrogenRouteDecision,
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
  playHostAudioFallback?: (audioBytes: Uint8Array, mimeType: string) => Promise<void>;
  subscribeEvents?: boolean;
  transcript?: string;
  ttsBytes?: Uint8Array;
  ttsFails?: boolean;
  ttsDelayMs?: number;
  listenWatchdogMs?: number;
  busyWatchdogMs?: number;
  now?: () => number;
  withConversationsStore?: boolean;
  initialConversations?: Partial<Record<HeySovraChannel, HeySovraPersistedConversation[]>>;
  initialTrackedTasks?: HeySovraTrackedTask[];
  createTaskImpl?: HeySovraTaskDispatcher['createTask'];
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
  const finishSession = vi.fn(async () =>
    ok({ text: overrides?.transcript ?? '', languageCode: 'tr' })
  );
  const cancelSession = vi.fn(async () => {});
  const synthesize = vi.fn(async () => {
    if (overrides?.ttsDelayMs) {
      await new Promise((r) => setTimeout(r, overrides.ttsDelayMs));
    }
    if (overrides?.ttsFails) {
      return err({ type: 'local_tts_failed' as const, message: 'tts error' });
    }
    return ok({
      bytes: overrides?.ttsBytes ?? new Uint8Array([1, 2, 3, 4]),
      mimeType: 'audio/wav',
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
  const service = new HeySovraService({
    store,
    router: { route, summarizeTaskCompletion, dispose: vi.fn() },
    voice,
    taskService: { createTask },
    listProjects: async () => PROJECTS,
    ...(overrides?.atlas ? { atlas: overrides.atlas } : {}),
    ...(overrides?.listDispatchAgents ? { listDispatchAgents: overrides.listDispatchAgents } : {}),
    ...(overrides?.startDispatchedConversation
      ? { startDispatchedConversation: overrides.startDispatchedConversation }
      : {}),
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
    ...(overrides?.isOverlayWindowVisible
      ? { isOverlayWindowVisible: overrides.isOverlayWindowVisible }
      : {}),
    listenWatchdogMs: overrides?.listenWatchdogMs,
    busyWatchdogMs: overrides?.busyWatchdogMs,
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
    const f = createFixture({ ttsDelayMs: 30 });
    const started = Date.now();
    const result = await f.service.sendMessage({
      text: 'Selam nasılsın?',
      source: 'desktop',
      includeAudio: true,
    });
    const elapsed = Date.now() - started;

    expect(result.message.role).toBe('assistant');
    expect(result.message.intent).toBe('chat');
    // Etkileşimli masaüstü yanıtı TTS'i beklemeden anında döner.
    expect(elapsed).toBeLessThan(25);
    expect(result.message.audioBase64).toBeUndefined();
    expect(result.state.channel).toBe('desktop');
    expect(result.state.busy).toBe(false);
    expect(f.createTask).not.toHaveBeenCalled();

    // DB'de saklanan geçmişte ses base64'ü olmamalıdır.
    expect(f.store.savedHistoryByChannel.desktop).toHaveLength(2);
    expect(f.store.savedHistoryByChannel.mobile).toHaveLength(0);
    expect(f.store.savedHistoryByChannel.desktop[1]?.audioBase64).toBeUndefined();

    // Arka plan TTS tamamlandığında `audio` olayı gelir ve daemon yankı bastırması güncellenir.
    await new Promise((r) => setTimeout(r, 60));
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
    const result = await f.service.sendMessage({ text: 'Merhaba', includeAudio: true });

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
    expect(f1.startSession).toHaveBeenCalledWith({
      hotwords: ['Hey Sovra', 'Sovra', 'Atlas', 'cansellerai'],
    });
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

    await f.service.sendMessage({ text: 'Selam', source: 'desktop', includeAudio: false });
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
      text: 'Merhaba Sovra',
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
      dispatched.message.dispatchedTask!.conversationId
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
      text: 'Selam',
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
});
