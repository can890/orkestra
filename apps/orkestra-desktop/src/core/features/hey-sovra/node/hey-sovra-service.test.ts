import { err, ok } from '@orkestra/shared';
import { describe, expect, it, vi } from 'vitest';
import type { HeySovraChannel, HeySovraEvent, HeySovraMessage } from '../api/contract';
import {
  HeySovraService,
  type HeySovraDaemonPort,
  type HeySovraPersistedSettings,
  type HeySovraProjectRecord,
  type HeySovraStore,
  type HeySovraTaskDispatcher,
  type HeySovraVoicePort,
} from './hey-sovra-service';
import type { HydrogenRouteDecision } from './hydrogen-router';

function createMemoryStore(): HeySovraStore & {
  savedHistoryByChannel: Record<HeySovraChannel, HeySovraMessage[]>;
  savedSettings: HeySovraPersistedSettings;
} {
  const store = {
    savedHistoryByChannel: {
      desktop: [] as HeySovraMessage[],
      mobile: [] as HeySovraMessage[],
    },
    savedSettings: {
      wakeWordEnabled: false,
      autoSpeakDesktop: true,
      autoSpeakMobile: true,
      autoSpeakReplies: true,
      modelId: 'gemini-4-hydrogen-low',
      lastWakeAt: null,
    } as HeySovraPersistedSettings,
    async getHistory(channel: HeySovraChannel) {
      return store.savedHistoryByChannel[channel].map((m) => ({ ...m }));
    },
    async setHistory(channel: HeySovraChannel, messages: readonly HeySovraMessage[]) {
      store.savedHistoryByChannel[channel] = messages.map((m) => ({ ...m }));
    },
    async getSettings() {
      return { ...store.savedSettings };
    },
    async setSettings(settings: HeySovraPersistedSettings) {
      store.savedSettings = { ...settings };
    },
  };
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
  }) => Promise<HydrogenRouteDecision>;
  transcript?: string;
  ttsBytes?: Uint8Array;
  ttsFails?: boolean;
  ttsDelayMs?: number;
  listenWatchdogMs?: number;
  createTaskImpl?: HeySovraTaskDispatcher['createTask'];
}) {
  const store = createMemoryStore();
  const route = vi.fn(
    overrides?.routeImpl ??
      (async () =>
        overrides?.decision ?? {
          intent: 'chat' as const,
          reply: 'Merhaba, senin için buradayım.',
        })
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
  const service = new HeySovraService({
    store,
    router: { route, dispose: vi.fn() },
    voice,
    taskService: { createTask },
    listProjects: async () => PROJECTS,
    resolveDefaultProvider: async () => 'antigravity',
    daemon,
    showMainWindow,
    listenWatchdogMs: overrides?.listenWatchdogMs,
    now: () => 1_700_000_000_000,
  });

  const events: HeySovraEvent[] = [];
  const sub = service.eventHost.resolve(undefined);
  const unsub = sub.subscribe((update) => {
    const ev = (update as { delta?: { event?: HeySovraEvent } }).delta?.event;
    if (ev) events.push(ev);
  });

  return {
    service,
    store,
    route,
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
      hotwords: ['Hey Sovra', 'Sovra', 'cansellerai'],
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
});
