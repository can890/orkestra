import { err, ok } from '@orkestra/shared';
import { describe, expect, it, vi } from 'vitest';
import type { HeySovraEvent, HeySovraMessage } from '../api/contract';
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
  savedHistory: HeySovraMessage[];
  savedSettings: HeySovraPersistedSettings;
} {
  const store = {
    savedHistory: [] as HeySovraMessage[],
    savedSettings: {
      wakeWordEnabled: false,
      autoSpeakReplies: true,
      modelId: 'gemini-4-hydrogen-low',
      lastWakeAt: null,
    } as HeySovraPersistedSettings,
    async getHistory() {
      return store.savedHistory.map((m) => ({ ...m }));
    },
    async setHistory(messages: readonly HeySovraMessage[]) {
      store.savedHistory = messages.map((m) => ({ ...m }));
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
  transcript?: string;
  ttsBytes?: Uint8Array;
  ttsFails?: boolean;
  createTaskImpl?: HeySovraTaskDispatcher['createTask'];
}) {
  const store = createMemoryStore();
  const route = vi.fn(
    async () =>
      overrides?.decision ?? {
        intent: 'chat' as const,
        reply: 'Merhaba, senin için buradayım.',
      }
  );
  const startSession = vi.fn(async () => ok({ sessionId: 'stt-1', sampleRate: 16000 }));
  const pushChunk = vi.fn(async () => ok({ text: overrides?.transcript ?? '', isEndpoint: false }));
  const finishSession = vi.fn(async () =>
    ok({ text: overrides?.transcript ?? '', languageCode: 'tr' })
  );
  const cancelSession = vi.fn(async () => {});
  const synthesize = vi.fn(async () => {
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

  const daemon: HeySovraDaemonPort = {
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
  it('handles normal chat without creating a task and omits audio from persisted DB history', async () => {
    const f = createFixture();
    const result = await f.service.sendMessage({
      text: 'Selam nasılsın?',
      source: 'desktop',
      includeAudio: true,
    });

    expect(result.message.role).toBe('assistant');
    expect(result.message.intent).toBe('chat');
    expect(result.message.audioBase64).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));
    expect(result.message.audioMimeType).toBe('audio/wav');
    expect(f.createTask).not.toHaveBeenCalled();

    // DB'de saklanan geçmişte ses base64'ü olmamalıdır.
    expect(f.store.savedHistory).toHaveLength(2);
    expect(f.store.savedHistory[1]?.audioBase64).toBeUndefined();
    expect(f.store.savedHistory[1]?.audioMimeType).toBeUndefined();
    f.unsub();
  });

  it('drops oversized TTS audio silently without failing the text reply', async () => {
    const oversized = new Uint8Array(3 * 1024 * 1024);
    const f = createFixture({ ttsBytes: oversized });
    const result = await f.service.sendMessage({ text: 'Merhaba', includeAudio: true });

    expect(result.message.text).toBe('Merhaba, senin için buradayım.');
    expect(result.message.audioBase64).toBeUndefined();
    f.unsub();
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
    expect(f.events.some((ev) => ev.type === 'task-dispatched')).toBe(true);
    f.unsub();
  });

  it('handles wake-check voice clips for non-wake, wake-only, and wake+command utterances', async () => {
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
    expect(f1.route).not.toHaveBeenCalled();
    expect(f1.startSession).toHaveBeenCalledWith({
      hotwords: ['Hey Sovra', 'Sovra', 'cansellerai'],
    });
    f1.unsub();

    // 2. Yalnızca "Hey Sovra"
    const f2 = createFixture({ transcript: 'Hey Sovra' });
    const r2 = await f2.service.processVoiceClip({
      pcm16Base64: pcm,
      mode: 'wake-check',
      source: 'wake-mobile',
    });
    expect(r2.wakeDetected).toBe(true);
    expect(r2.commandText).toBe('');
    expect(f2.route).not.toHaveBeenCalled();
    expect(f2.events.some((ev) => ev.type === 'wake' && ev.autoListen === true)).toBe(true);
    f2.unsub();

    // 3. "Hey Sovra" + komut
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
    expect(r3.audioBase64).toBeDefined();
    f3.unsub();
  });

  it('triggers wake event, brings window to front, and installs/uninstalls daemon via setSettings', async () => {
    const f = createFixture();
    await f.service.triggerWake({ source: 'shortcut' });
    expect(f.showMainWindow).toHaveBeenCalledTimes(1);
    expect(
      f.events.some((ev) => ev.type === 'wake' && ev.wakeSource === 'shortcut' && ev.autoListen)
    ).toBe(true);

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
  });
});
