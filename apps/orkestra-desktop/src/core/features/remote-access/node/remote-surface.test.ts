import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WireError, type Controller } from '@orkestra/wire/rpc';
import { describe, expect, it, vi } from 'vitest';
import { agentActivityContract } from '@core/features/agent-activity/api/contract';
import { phoneControlContract } from '@core/features/phone-control/api/contract';
import { desktopDomainContracts } from '@core/manifests/shared/domain-contracts';
import {
  createRemoteHeySovraSurfaceController,
  createRemoteHeySovraWatchSurfaceController,
  createRemoteNotificationsSurfaceController,
  createRemoteSurfaceController,
  isRemoteProcedureAllowed,
  isRemoteTopicAllowed,
  REMOTE_ALLOWED_PROCEDURES,
  REMOTE_ALLOWED_TOPICS,
  REMOTE_HEY_SOVRA_PROCEDURES,
  REMOTE_HEY_SOVRA_TOPICS,
  REMOTE_HEY_SOVRA_WATCH_PROCEDURES,
  REMOTE_HEY_SOVRA_WATCH_TOPICS,
  REMOTE_NOTIFICATIONS_PROCEDURES,
  REMOTE_NOTIFICATIONS_TOPICS,
  REMOTE_ONLY_PROCEDURES,
  REMOTE_ONLY_TOPICS,
  REMOTE_PHONE_CONTROL_PROCEDURES,
  REMOTE_PHONE_CONTROL_TOPICS,
} from './remote-surface';

type Surface = { procedures: Set<string>; topics: Set<string> };

const ENDPOINT_KINDS = new Set([
  'procedure',
  'downloadFile',
  'uploadFile',
  'liveJob',
  'liveLog',
  'eventStream',
  'liveModel',
]);

/** Gerçek masaüstü sözleşmesindeki tüm yordam yolları ve canlı konular. */
function enumerateSurface(): Surface {
  const surface: Surface = { procedures: new Set(), topics: new Set() };
  const walk = (node: unknown, prefix: string[]): void => {
    if (typeof node !== 'object' || node === null) return;
    for (const [name, def] of Object.entries(node as Record<string, unknown>)) {
      const path = [...prefix, name];
      const joined = path.join('.');
      const kind = (def as { kind?: string } | null)?.kind;
      if (kind && ENDPOINT_KINDS.has(kind)) {
        const endpoint = def as {
          states?: Record<string, unknown>;
          mutations?: Record<string, unknown>;
        };
        switch (kind) {
          case 'procedure':
          case 'downloadFile':
          case 'uploadFile':
            surface.procedures.add(joined);
            break;
          case 'liveJob':
            surface.topics.add(joined);
            surface.procedures.add(`${joined}.start`);
            surface.procedures.add(`${joined}.cancel`);
            break;
          case 'liveLog':
          case 'eventStream':
            surface.topics.add(joined);
            break;
          case 'liveModel':
            for (const state of Object.keys(endpoint.states ?? {})) {
              surface.topics.add(`${joined}.${state}`);
            }
            for (const mutation of Object.keys(endpoint.mutations ?? {})) {
              surface.procedures.add(`${joined}.${mutation}`);
            }
            break;
        }
      } else {
        walk(def, path);
      }
    }
  };
  walk(desktopDomainContracts, []);
  return surface;
}

function spyController(): Controller {
  return {
    call: vi.fn(async () => 'called'),
    resolveLive: vi.fn(() => ({ snapshot: vi.fn(), subscribe: vi.fn() })),
    acquireLive: vi.fn(() => ({ ready: vi.fn(), release: vi.fn() })),
  } as unknown as Controller;
}

function allDomainSpies(): Record<string, Controller> {
  return Object.fromEntries(Object.keys(desktopDomainContracts).map((k) => [k, spyController()]));
}

const FORBIDDEN_DOMAINS = [
  'account',
  'appSettings',
  'devPerf',
  'editor',
  'files',
  'github',
  'host',
  'hostMaintenance',
  'hosts',
  'integrations',
  'issues',
  'legacyPort',
  'logging',
  'logHealth',
  'machines',
  'mcp',
  'outsideAgents',
  'previewServers',
  'projectSettings',
  'projectWorkspaces',
  'promptLibrary',
  'pullRequests',
  'remoteAccess',
  'repository',
  'secrets',
  'ssh',
  'telemetry',
  'terminals',
  'updates',
  'workspaceRegistry',
  'workspaces',
  'lifecycleScripts',
  'automations',
  'browser',
  'catalog',
];
const ALLOWED_DOMAINS = new Set([
  'agents',
  'conversations',
  'heySovra',
  'mementos',
  'notifications',
  // Yalnızca salt okunur proje hafızası (`getState`, `read`); yazma/silme kapalıdır.
  'projectMemory',
  'projects',
  // Yalnızca genel sohbet mesajı araması (`searchMessages`); dosya içeriği araması kapalıdır.
  'search',
  // Yalnızca temizlenmiş kurulu yetenek özeti (`listRemoteInstalled`); kurulum/silme/yol kapalıdır.
  'skills',
  'sourceControl',
  // Yalnızca temizlenmiş yönlendirme önizlemesi (`preview`, `snapshotFile` boşaltılır).
  'subagentRouting',
  'tasks',
  'textGeneration',
  'usageLimits',
  // Yalnızca güvenli TTS sentezi ve temizlenmiş sesli okuma tercihleri açıktır (anahtar/yol/mikrofon/STT yok).
  'voice',
]);

describe('remote surface allowlist', () => {
  const real = enumerateSurface();

  it('restricts remote PR review writes to workspace, file revision and account', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);
    const path = 'sourceControl.review.setViewed';
    const input = {
      workspaceId: 'workspace',
      url: 'https://github.com/org/repo/pull/1',
      path: 'src/index.ts',
      revision: 'revision',
      viewed: true,
      account: 'a'.repeat(64),
    };
    await expect(surface.call(path, input)).resolves.toBe('called');
    await expect(surface.call(path, { ...input, headRefOid: 'untrusted' })).rejects.toMatchObject({
      code: 'CONTRACT_MISMATCH',
    });
    await expect(surface.call(path, { ...input, account: 'wrong' })).rejects.toMatchObject({
      code: 'CONTRACT_MISMATCH',
    });
    await expect(
      createRemoteNotificationsSurfaceController(controllers).call(path, input)
    ).rejects.toMatchObject({ code: 'UNKNOWN_PROCEDURE' });
  });

  it('only lists endpoints that exist in the desktop contract (renames break loudly)', () => {
    for (const path of Object.keys(REMOTE_ALLOWED_PROCEDURES)) {
      expect(real.procedures.has(path), `procedure ${path}`).toBe(true);
    }
    for (const topic of REMOTE_ALLOWED_TOPICS) {
      expect(real.topics.has(topic), `topic ${topic}`).toBe(true);
    }
  });

  it('never exposes a sensitive domain', () => {
    const entries = [...Object.keys(REMOTE_ALLOWED_PROCEDURES), ...REMOTE_ALLOWED_TOPICS];
    for (const entry of entries) {
      const domain = entry.split('.')[0]!;
      expect(ALLOWED_DOMAINS.has(domain), `${entry} is in an unlisted domain`).toBe(true);
      expect(FORBIDDEN_DOMAINS).not.toContain(domain);
    }
  });

  it('exposes only the two narrowly scoped snooze memento procedures', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);
    const patch = { projectId: 'p1', taskId: 't1', durationMs: 1_800_000 };
    vi.mocked(controllers.conversations!.call).mockResolvedValueOnce([{ id: 'c1' }]);
    await expect(surface.call('mementos.patchSidebarSnooze', patch)).resolves.toBe('called');
    await expect(surface.call('mementos.getSidebarSnoozes', undefined)).resolves.toBe('called');
    await expect(
      surface.call('mementos.patchSidebarSnooze', { ...patch, durationMs: 1 })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    await expect(surface.call('mementos.deleteAll', undefined)).rejects.toMatchObject({
      code: 'UNKNOWN_PROCEDURE',
    });
    expect(surface.resolveLive('mementos.memento.value')).toBeNull();
  });

  it('keeps risky members of allowed domains out', () => {
    const entries = [...Object.keys(REMOTE_ALLOWED_PROCEDURES), ...REMOTE_ALLOWED_TOPICS];
    const risky = [
      /terminals?/i,
      /mcp/i,
      /\.tui\./,
      /attachments/,
      /startLogin|sendLoginInput|loginOutput|cancelLogin|markUrlHandled/,
      // deleteQueuedPrompt yalnızca henüz gönderilmemiş sıradaki bir mesajı kaldırır.
      // tasks.deleteTask: tek sohbet silme; uzak yüzey seçenekleri zorlar (worktree ve dal korunur).
      /\.(delete(?!QueuedPrompt$|Task$)|install|update|uninstall|rename|setStatus|archive)/,
      /exportRawAcpLog|exportAcpTranscript|terminate|switchView/,
      /getSettings|updateSettings|resolveInstallation/,
      /commit|push|pull|publish|stage|unstage|revert|applyHunk|mergeLocalBranch|renameCurrentBranch/i,
    ];
    for (const entry of entries) {
      for (const pattern of risky)
        expect(entry, `${entry} matches ${pattern}`).not.toMatch(pattern);
    }
  });

  it('rejects every endpoint of the real contract that is not allowlisted, without touching it', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);

    let deniedProcedures = 0;
    for (const path of real.procedures) {
      if (isRemoteProcedureAllowed(path)) continue;
      deniedProcedures += 1;
      await expect(surface.call(path, {}), path).rejects.toMatchObject({
        code: 'UNKNOWN_PROCEDURE',
      });
    }
    let deniedTopics = 0;
    for (const topic of real.topics) {
      if (REMOTE_ALLOWED_TOPICS.has(topic)) continue;
      deniedTopics += 1;
      expect(surface.resolveLive(topic), topic).toBeNull();
      expect(surface.acquireLive(topic), topic).toBeNull();
    }
    // Savunma: izin listesi dışında ÇOK daha fazla uç nokta var ve hiçbiri alta ulaşmadı.
    expect(deniedProcedures).toBeGreaterThan(200);
    expect(deniedTopics).toBeGreaterThan(20);
    for (const controller of Object.values(controllers)) {
      expect(controller.call).not.toHaveBeenCalled();
      expect(controller.resolveLive).not.toHaveBeenCalled();
      expect(controller.acquireLive).not.toHaveBeenCalled();
    }
  });

  it('denies unknown paths, prototype keys, upload attempts and malformed topics by default', async () => {
    const surface = createRemoteSurfaceController(allDomainSpies());
    for (const path of [
      '',
      'ssh',
      'constructor',
      '__proto__',
      'toString',
      'conversations.',
      'a.b',
    ]) {
      await expect(surface.call(path, {})).rejects.toBeInstanceOf(WireError);
    }
    await expect(
      surface.call('conversations.getConversations', undefined, {
        uploadFile: {} as never,
      })
    ).rejects.toMatchObject({ code: 'UNKNOWN_PROCEDURE' });
    for (const topic of ['', '|', 'projects', 'projects.projectList.list2', 'ssh.state|{}']) {
      expect(surface.resolveLive(topic)).toBeNull();
    }
    // Anahtar kısmı, konu kimliğini taklit edemez.
    expect(isRemoteTopicAllowed('ssh.connections|projects.projectList.list')).toBe(false);
    expect(isRemoteTopicAllowed('projects.projectList.list|{"x":1}')).toBe(true);
  });

  it('routes allowed calls and topics to the owning domain controller', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);
    await expect(surface.call('usageLimits.get', { x: 1 })).resolves.toBe('called');
    expect(controllers.usageLimits!.call).toHaveBeenCalledWith('get', { x: 1 }, undefined);
    surface.resolveLive('conversations.acp.session.state|{"conversationId":"c"}');
    expect(controllers.conversations!.resolveLive).toHaveBeenCalledWith(
      'acp.session.state|{"conversationId":"c"}'
    );
    surface.acquireLive('tasks.taskList.list|{"projectId":"p"}');
    expect(controllers.tasks!.acquireLive).toHaveBeenCalledWith('taskList.list|{"projectId":"p"}');
    // Eksik alan denetleyicisi: reddedilir, çökmez.
    const partial = createRemoteSurfaceController({});
    await expect(partial.call('usageLimits.get', {})).rejects.toMatchObject({
      code: 'UNKNOWN_PROCEDURE',
    });
    expect(partial.resolveLive('projects.projectList.list')).toBeNull();
  });

  it('restricts prompts: no hidden context, attachments or oversized text', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);
    const base = {
      conversationId: 'c1',
      promptId: '3b241101-e2bb-4255-8caf-4136c566a962',
      prompt: { text: 'merhaba' },
    };
    await expect(surface.call('conversations.acp.sendPrompt', base)).resolves.toBe('called');
    // Telefon çalışan tura her zaman canlı yönlendirme (steer) ile yazar.
    await expect(
      surface.call('conversations.acp.sendPrompt', { ...base, placement: 'steer' })
    ).resolves.toBe('called');
    for (const bad of [
      { ...base, prompt: { text: 'x', hiddenContext: 'gizli' } },
      { ...base, prompt: { text: 'x', attachments: [{ path: '/etc/passwd' }] } },
      { ...base, prompt: { text: 'x'.repeat(100_001) } },
      { ...base, prompt: { text: '' } },
      { ...base, prompt: { text: 'x', extra: true } },
      { ...base, promptId: 'not-a-uuid' },
      { ...base, placement: 'interrupt' },
      null,
    ]) {
      await expect(surface.call('conversations.acp.sendPrompt', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }
    await expect(
      surface.call('conversations.acp.loadHistory', { conversationId: 'c', limit: 500 })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    await expect(
      surface.call('conversations.acp.loadHistory', { conversationId: 'c', limit: 50 })
    ).resolves.toBe('called');
    await expect(
      surface.call('conversations.acp.resolvePermission', { conversationId: 'c' })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
  });

  it('validates and uploads mobile images once when a prompt is retried', async () => {
    const controllers = allDomainSpies();
    const call = vi.fn(async (path: string) =>
      path === 'attachments.upload'
        ? { success: true, data: { id: 'stored-image' } }
        : { success: true, data: { queued: false } }
    );
    controllers.conversations!.call = call;
    const surface = createRemoteSurfaceController(controllers);
    const input = {
      conversationId: 'c1',
      promptId: '3b241101-e2bb-4255-8caf-4136c566a962',
      prompt: {
        text: '',
        mobileDelivery: true,
        mobileImages: [{ name: 'shot.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      },
    };

    await expect(
      surface.call('conversations.acp.sendPrompt', {
        ...input,
        prompt: {
          ...input.prompt,
          mobileImages: [{ ...input.prompt.mobileImages[0], data: 'aW1hZ2U=' }],
        },
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    expect(call).not.toHaveBeenCalled();
    const delivery = surface.call('conversations.acp.sendPrompt', input);
    const retry = surface.call('conversations.acp.sendPrompt', input);
    await expect(Promise.all([delivery, retry])).resolves.toEqual([
      { success: true, data: { queued: false } },
      { success: true, data: { queued: false } },
    ]);
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenNthCalledWith(
      1,
      'attachments.upload',
      { conversationId: 'c1' },
      { uploadFile: expect.objectContaining({ name: 'shot.png', mimeType: 'image/png', size: 8 }) }
    );
    expect(call).toHaveBeenNthCalledWith(2, 'acp.sendPrompt', {
      ...input,
      prompt: {
        text: '',
        attachments: [
          { type: 'attachment', id: 'stored-image', name: 'shot.png', mimeType: 'image/png' },
        ],
      },
    });
  });

  it('lets the phone remove or reorder a queued message', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);
    await expect(
      surface.call('conversations.acp.deleteQueuedPrompt', { conversationId: 'c', id: 'q1' })
    ).resolves.toBe('called');
    await expect(
      surface.call('conversations.acp.changeQueuePromptOrder', {
        conversationId: 'c',
        ids: ['q2', 'q1'],
      })
    ).resolves.toBe('called');
    for (const bad of [
      { conversationId: 'c' },
      { conversationId: 'c', id: '' },
      { conversationId: 'c', id: 'q1', extra: true },
    ]) {
      await expect(surface.call('conversations.acp.deleteQueuedPrompt', bad)).rejects.toMatchObject(
        { code: 'CONTRACT_MISMATCH' }
      );
    }
  });

  it('lets the phone read media ranges anywhere in multi-GB files within the frame budget', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);
    const base = { conversationId: 'c1', uri: '/tmp/render.mp4' };
    // 5 GB'tan sonraki bir konum ve 8 MiB'lık parça kabul edilir (eski sınırlar: 40 MB / 1.6 MB).
    await expect(
      surface.call('conversations.readMediaPreview', {
        ...base,
        offset: 5 * 1024 * 1024 * 1024,
        maxBytes: 8 * 1024 * 1024,
      })
    ).resolves.toBe('called');
    for (const bad of [
      { ...base, maxBytes: 8 * 1024 * 1024 + 1 },
      { ...base, maxBytes: 100 },
      { ...base, offset: -1 },
      { ...base, offset: 1.5 },
      { ...base, extra: true },
    ]) {
      await expect(surface.call('conversations.readMediaPreview', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }
  });

  it('guards setOption, cancelSubagent and handoff mutations strictly', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);
    const runId = '3b241101-e2bb-4255-8caf-4136c566a962';

    await expect(
      surface.call('conversations.acp.setOption', {
        conversationId: 'c1',
        key: 'effort',
        value: 'high',
      })
    ).resolves.toBe('called');
    for (const bad of [
      { conversationId: '', key: 'model', value: 'gpt-5' },
      { conversationId: 'c1', key: 'secret', value: 'x' },
      { conversationId: 'c1', key: 'mode', value: '' },
      { conversationId: 'c1', key: 'model', value: 'm'.repeat(257) },
      { conversationId: 'c1', key: 'effort', value: 'high', extra: 1 },
      null,
    ]) {
      await expect(surface.call('conversations.acp.setOption', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }

    await expect(
      surface.call('conversations.acp.cancelSubagent', { conversationId: 'c1', runId })
    ).resolves.toBe('called');
    for (const bad of [
      { conversationId: 'c1', runId: 'not-a-uuid' },
      { conversationId: '', runId },
      { conversationId: 'c1', runId, force: true },
      {},
    ]) {
      await expect(surface.call('conversations.acp.cancelSubagent', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }

    await expect(surface.call('conversations.handoff.listAll', undefined)).resolves.toBe('called');
    expect(controllers.conversations!.call).toHaveBeenCalledWith(
      'handoff.listAll',
      undefined,
      undefined
    );

    const validHandoff = {
      conversationId: 'c2',
      record: {
        version: 1,
        mode: 'handoff',
        sourceConversationId: 'c1',
        sourceTitle: 'Önceki sohbet',
        context: 'Özet metni',
        contextDelivered: false,
        createdAt: 1700000000000,
        targetEffort: 'high',
        chain: [
          {
            conversationId: 'c1',
            fromProviderId: 'claude',
            fromModelLabel: 'Sonnet',
            toProviderId: 'codex',
            toModelLabel: 'GPT',
            createdAt: 1700000000000,
          },
        ],
      },
    };
    await expect(surface.call('conversations.handoff.put', validHandoff)).resolves.toBe('called');
    await expect(
      surface.call('conversations.handoff.put', {
        ...validHandoff,
        record: { ...validHandoff.record, mode: 'context-handoff' },
      })
    ).resolves.toBe('called');
    for (const bad of [
      { ...validHandoff, extra: 'x' },
      { ...validHandoff, conversationId: '' },
      { ...validHandoff, record: { ...validHandoff.record, version: 2 } },
      { ...validHandoff, record: { ...validHandoff.record, mode: 'unknown' } },
      { ...validHandoff, record: { ...validHandoff.record, secretPath: '/etc/passwd' } },
      { ...validHandoff, record: { ...validHandoff.record, context: 'x'.repeat(50_001) } },
      {
        ...validHandoff,
        record: {
          ...validHandoff.record,
          chain: Array.from({ length: 33 }, () => validHandoff.record.chain[0]),
        },
      },
    ]) {
      await expect(surface.call('conversations.handoff.put', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }

    await expect(
      surface.call('conversations.handoff.markSuperseded', {
        oldConversationId: 'c1',
        newConversationId: 'c2',
      })
    ).resolves.toBe('called');
    for (const bad of [
      { oldConversationId: '', newConversationId: 'c2' },
      { oldConversationId: 'c1', newConversationId: '' },
      { oldConversationId: 'c1', newConversationId: 'c2', extra: true },
      null,
    ]) {
      await expect(surface.call('conversations.handoff.markSuperseded', bad)).rejects.toMatchObject(
        { code: 'CONTRACT_MISMATCH' }
      );
    }
  });

  it('guards textGeneration.generatePromptSuggestions strictly and blocks other textGeneration endpoints', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);
    const valid = {
      lastUserText: 'Testleri çalıştır',
      lastAssistantText: 'Tüm testler geçti.',
      projectName: 'Orkestra',
      taskName: 'Mobil eşitleme',
      activity: {
        outcome: 'done',
        editedFiles: ['src/index.ts'],
        readFilesCount: 3,
        executedCommands: [{ command: 'pnpm test', failed: false }],
        createdPlan: false,
        failedToolsCount: 0,
      },
    };
    await expect(surface.call('textGeneration.generatePromptSuggestions', valid)).resolves.toBe(
      'called'
    );
    await expect(
      surface.call('textGeneration.generatePromptSuggestions', { lastAssistantText: 'Tamam.' })
    ).resolves.toBe('called');

    for (const bad of [
      {},
      { lastAssistantText: 'x'.repeat(8001) },
      { lastAssistantText: 'ok', lastUserText: 'u'.repeat(2001) },
      { lastAssistantText: 'ok', extra: true },
      { lastAssistantText: 'ok', activity: { outcome: 'unknown' } },
      { lastAssistantText: 'ok', activity: { editedFiles: Array.from({ length: 31 }, () => 'a') } },
      null,
    ]) {
      await expect(
        surface.call('textGeneration.generatePromptSuggestions', bad)
      ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    }

    for (const blocked of [
      'textGeneration.setApiKey',
      'textGeneration.clearApiKey',
      'textGeneration.generateText',
      'textGeneration.getStatus',
    ]) {
      await expect(surface.call(blocked, {})).rejects.toMatchObject({
        code: 'UNKNOWN_PROCEDURE',
      });
    }
  });

  it('guards voice remote TTS endpoints strictly and blocks sensitive voice endpoints', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);

    await expect(surface.call('voice.getRemoteStatus', undefined)).resolves.toBe('called');
    await expect(surface.call('voice.getRemoteStatus', {})).rejects.toMatchObject({
      code: 'CONTRACT_MISMATCH',
    });

    await expect(
      surface.call('voice.synthesizeRemote', {
        text: 'Merhaba dünya',
        voiceId: 'female_2',
        emotion: 'sakin',
      })
    ).resolves.toBe('called');
    await expect(surface.call('voice.synthesizeRemote', { text: 'Kısa yanıt' })).resolves.toBe(
      'called'
    );
    for (const bad of [
      { text: '' },
      { text: '   ' },
      { text: 'a'.repeat(2001) },
      { text: 'ok', emotion: 'sinirli' },
      { text: 'ok', voiceId: '' },
      { text: 'ok', extra: true },
      {},
      null,
    ]) {
      await expect(surface.call('voice.synthesizeRemote', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }

    await expect(
      surface.call('voice.setPreferences', {
        localTtsVoice: 'male_1',
        localTtsEmotion: 'mutlu',
        ttsPlaybackRate: 1.25,
        autoSpeakReplies: true,
      })
    ).resolves.toBe('called');

    // Gerçek denetleyici tam VoicePreferences döndürse bile uzak yüzey yalnızca güvenli TTS alanlarını bırakır.
    vi.mocked(controllers.voice!.call).mockResolvedValueOnce({
      success: true,
      data: {
        localTtsVoice: 'male_1',
        localTtsEmotion: 'mutlu',
        ttsPlaybackRate: 1.25,
        autoSpeakReplies: true,
        ttsVoiceId: 'JBFqnCBsd6RMkjVDRZzb',
        ttsVoiceName: 'George',
        localSttPythonPath: '/Users/secret/venv/bin/python',
        localTtsPythonPath: '/Users/secret/pocket/bin/python',
        openAiSttBaseUrl: 'https://private.internal/v1',
        preferredMicrophoneIds: ['mic-1'],
      },
    });
    const sanitizedPrefs = await surface.call('voice.setPreferences', { localTtsVoice: 'male_1' });
    expect(sanitizedPrefs).toEqual({
      success: true,
      data: {
        localTtsVoice: 'male_1',
        localTtsEmotion: 'mutlu',
        ttsPlaybackRate: 1.25,
        autoSpeakReplies: true,
        ttsVoiceId: 'JBFqnCBsd6RMkjVDRZzb',
        ttsVoiceName: 'George',
      },
    });
    expect(JSON.stringify(sanitizedPrefs)).not.toContain('python');
    expect(JSON.stringify(sanitizedPrefs)).not.toContain('private.internal');

    for (const bad of [
      { sttProvider: 'local' },
      { openaiSttBaseUrl: 'http://127.0.0.1:8080/v1' },
      { openAiSttBaseUrl: 'http://127.0.0.1:8080/v1' },
      { ttsProvider: 'elevenlabs' },
      { ttsModelId: 'eleven_flash_v2_5' },
      { localTtsPythonPath: '/usr/bin/python3' },
      { localSttPythonPath: '/usr/bin/python3' },
      { ttsPlaybackRate: 0.5 },
      { ttsPlaybackRate: 2.5 },
      { localTtsEmotion: 'invalid' },
      null,
    ]) {
      await expect(surface.call('voice.setPreferences', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }

    for (const blocked of [
      'voice.getStatus',
      'voice.setApiKey',
      'voice.clearApiKey',
      'voice.setOpenAiSttApiKey',
      'voice.clearOpenAiSttApiKey',
      'voice.transcribe',
      'voice.synthesize',
      'voice.installLocalTts',
      'voice.installStreamingStt',
      'voice.startDictationStream',
      'voice.openMicrophoneSettings',
      'voice.getMicrophoneAccess',
      'voice.requestMicrophoneAccess',
    ]) {
      await expect(surface.call(blocked, {})).rejects.toMatchObject({
        code: 'UNKNOWN_PROCEDURE',
      });
    }
  });

  it('guards Agent Team (orchestra), strips worktreePath, and forbids allowOffLimits bypass', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);

    const validSettings = {
      conductorProviderId: 'antigravity',
      conductorModel: 'gemini-4-neon-high',
      workers: [
        {
          providerId: 'antigravity',
          name: 'Antigravity',
          models: [
            {
              id: 'gemini-4-hydrogen-high',
              name: 'Gemini 4 Hydrogen',
              description: 'Fast worker',
              intelligence: 8,
              speed: 9,
            },
          ],
        },
      ],
      maxParallel: 3,
      autoApproveWorkers: true,
      isolateWorktrees: true,
      routingNotes: 'Keep diffs focused.',
      teamBlueprint: {
        enabled: true,
        presetId: 'gemini-4-trinity',
        presetName: 'Gemini 4 Üçlü Takım',
        lead: { providerId: 'antigravity', modelId: 'gemini-4-neon-high', effort: 'high' },
        worker: { providerId: 'antigravity', modelId: 'gemini-4-hydrogen-high', effort: 'high' },
        verifier: { providerId: 'antigravity', modelId: 'gemini-4-carbon-high', effort: 'high' },
        scribe: { providerId: 'antigravity', modelId: 'gemini-4-hydrogen-low', effort: 'low' },
        offLimitsWall: true,
        requireUserMergeApproval: true,
      },
    };

    await expect(
      surface.call('conversations.orchestra.register', {
        conversationId: 'c1',
        projectId: 'p1',
        taskId: 't1',
        settings: validSettings,
      })
    ).resolves.toBe('called');

    for (const bad of [
      {
        conversationId: 'c1',
        projectId: 'p1',
        taskId: 't1',
        settings: { ...validSettings, maxParallel: 7 },
      },
      {
        conversationId: 'c1',
        projectId: 'p1',
        taskId: 't1',
        settings: { ...validSettings, workers: [] },
      },
      {
        conversationId: 'c1',
        projectId: 'p1',
        taskId: 't1',
        settings: { ...validSettings, extraField: true },
      },
    ]) {
      await expect(surface.call('conversations.orchestra.register', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }

    // conversations.orchestra.get işçi özetlerinden worktreePath yerel yolunu temizler.
    vi.mocked(controllers.conversations!.call).mockResolvedValueOnce({
      conversationId: 'c1',
      settings: validSettings,
      workers: [
        {
          workerId: 'w1',
          providerId: 'antigravity',
          agentName: 'Antigravity',
          model: 'gemini-4-hydrogen-high',
          title: 'Worker 1',
          role: 'implementer',
          createdAt: 1700000000000,
          worktreePath: '/Users/secret/.orkestra-worktrees/w1',
          branchName: 'orkestra/worker-1',
          status: 'running',
        },
      ],
    });
    const session = (await surface.call('conversations.orchestra.get', {
      conversationId: 'c1',
    })) as { workers: Array<Record<string, unknown>> };
    expect(session.workers).toHaveLength(1);
    expect(session.workers[0]).not.toHaveProperty('worktreePath');
    expect(session.workers[0]?.branchName).toBe('orkestra/worker-1');
    expect(JSON.stringify(session)).not.toContain('/Users/secret');

    await expect(
      surface.call('conversations.orchestra.board', { conversationId: 'c1' })
    ).resolves.toBe('called');
    await expect(
      surface.call('conversations.orchestra.postBoard', {
        conversationId: 'c1',
        author: 'Selim',
        to: 'worker-1',
        kind: 'update',
        text: 'Durum nasıl?',
      })
    ).resolves.toBe('called');
    await expect(
      surface.call('conversations.orchestra.postBoard', {
        conversationId: 'c1',
        text: '   ',
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    await expect(
      surface.call('conversations.orchestra.cancelWorker', {
        conversationId: 'c1',
        workerId: 'w1',
      })
    ).resolves.toBe('called');

    // mergeWorker & mergeAllWorkers allowOffLimits parametresini KESİNLİKLE reddeder.
    await expect(
      surface.call('conversations.orchestra.mergeWorker', {
        conversationId: 'c1',
        workerId: 'w1',
        cleanup: true,
      })
    ).resolves.toBe('called');
    await expect(
      surface.call('conversations.orchestra.mergeWorker', {
        conversationId: 'c1',
        workerId: 'w1',
        allowOffLimits: true,
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    await expect(
      surface.call('conversations.orchestra.mergeAllWorkers', {
        conversationId: 'c1',
        cleanup: false,
      })
    ).resolves.toBe('called');
    await expect(
      surface.call('conversations.orchestra.mergeAllWorkers', {
        conversationId: 'c1',
        allowOffLimits: true,
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    // İç bağlam üreten conductorContext uzak yüzeye kapalı kalır.
    await expect(
      surface.call('conversations.orchestra.conductorContext', { conversationId: 'c1' })
    ).rejects.toMatchObject({ code: 'UNKNOWN_PROCEDURE' });
  });

  it('guards checkpoints, conversation loops, and read/run/cancel workflows strictly', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);

    // Checkpoints
    await expect(
      surface.call('conversations.checkpoints.list', { conversationId: 'c1' })
    ).resolves.toBe('called');
    await expect(
      surface.call('conversations.checkpoints.preview', { conversationId: 'c1', seq: 2 })
    ).resolves.toBe('called');
    await expect(
      surface.call('conversations.checkpoints.restore', { conversationId: 'c1', seq: 2 })
    ).resolves.toBe('called');
    for (const bad of [
      { conversationId: 'c1', seq: 0 },
      { conversationId: 'c1', seq: -1 },
      { conversationId: 'c1', seq: 1.5 },
      { conversationId: 'c1', seq: 1, extra: true },
    ]) {
      await expect(surface.call('conversations.checkpoints.restore', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }

    // Loops
    await expect(surface.call('conversations.loops.list', { conversationId: 'c1' })).resolves.toBe(
      'called'
    );
    await expect(
      surface.call('conversations.loops.create', {
        conversationId: 'c1',
        kind: 'recurring',
        intervalMs: 60_000,
        prompt: 'Durumu kontrol et',
        maxRuns: 5,
      })
    ).resolves.toBe('called');
    for (const bad of [
      { conversationId: 'c1', kind: 'recurring', intervalMs: 1_000, prompt: 'Çok sık' },
      { conversationId: 'c1', kind: 'recurring', intervalMs: 60_000, prompt: 'x'.repeat(4001) },
      { conversationId: 'c1', kind: 'recurring', intervalMs: 60_000, prompt: 'ok', maxRuns: 101 },
      { conversationId: 'c1', kind: 'once', intervalMs: 60_000, prompt: '   ' },
    ]) {
      await expect(surface.call('conversations.loops.create', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }
    for (const op of ['pause', 'resume', 'cancel', 'triggerNow']) {
      await expect(surface.call(`conversations.loops.${op}`, { id: 'loop-1' })).resolves.toBe(
        'called'
      );
      await expect(
        surface.call(`conversations.loops.${op}`, { id: 'loop-1', extra: true })
      ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    }

    // Workflows (save & delete kapalı)
    await expect(surface.call('conversations.workflows.list', undefined)).resolves.toBe('called');
    await expect(surface.call('conversations.workflows.listRuns', undefined)).resolves.toBe(
      'called'
    );
    expect(controllers.conversations!.call).toHaveBeenLastCalledWith(
      'workflows.listRuns',
      {},
      undefined
    );
    await expect(surface.call('conversations.workflows.listRuns', { taskId: 't1' })).resolves.toBe(
      'called'
    );
    await expect(
      surface.call('conversations.workflows.startRun', {
        projectId: 'p1',
        taskId: 't1',
        workflowId: 'wf-1',
        input: 'Başlat',
        autoApprove: false,
        maxConcurrency: 2,
        isolateWorktrees: true,
      })
    ).resolves.toBe('called');
    await expect(
      surface.call('conversations.workflows.startRun', {
        projectId: 'p1',
        taskId: 't1',
        workflowId: 'wf-1',
        input: 'x'.repeat(10_001),
        autoApprove: false,
        maxConcurrency: 2,
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    await expect(
      surface.call('conversations.workflows.startRun', {
        projectId: 'p1',
        taskId: 't1',
        workflowId: 'wf-1',
        input: 'ok',
        autoApprove: false,
        maxConcurrency: 5,
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    await expect(
      surface.call('conversations.workflows.cancelRun', { runId: 'run-1' })
    ).resolves.toBe('called');

    for (const blocked of ['conversations.workflows.save', 'conversations.workflows.delete']) {
      await expect(surface.call(blocked, {})).rejects.toMatchObject({
        code: 'UNKNOWN_PROCEDURE',
      });
    }
  });

  it('guards catalog, skills, search, projectMemory, and subagentRouting, stripping snapshotFile and blocking mutations', async () => {
    const controllers = allDomainSpies();
    const surface = createRemoteSurfaceController(controllers);

    await expect(surface.call('agents.listRemoteCatalog', undefined)).resolves.toBe('called');
    await expect(surface.call('agents.listRemoteCatalog', { host: 'local' })).rejects.toMatchObject(
      { code: 'CONTRACT_MISMATCH' }
    );

    await expect(surface.call('skills.listRemoteInstalled', undefined)).resolves.toBe('called');
    await expect(surface.call('skills.listRemoteInstalled', {})).rejects.toMatchObject({
      code: 'CONTRACT_MISMATCH',
    });

    await expect(
      surface.call('search.searchMessages', {
        query: 'checkpoint',
        projectId: 'p1',
        limit: 20,
      })
    ).resolves.toBe('called');
    for (const bad of [
      { query: '' },
      { query: 'a'.repeat(201) },
      { query: 'ok', limit: 31 },
      { query: 'ok', extra: true },
    ]) {
      await expect(surface.call('search.searchMessages', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }

    await expect(surface.call('projectMemory.getState', { projectId: 'p1' })).resolves.toBe(
      'called'
    );
    await expect(
      surface.call('projectMemory.read', { projectId: 'p1', name: 'architecture.md' })
    ).resolves.toBe('called');
    await expect(
      surface.call('projectMemory.read', { projectId: 'p1', name: '' })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    // subagentRouting.preview yerel snapshotFile yolunu boşaltır.
    vi.mocked(controllers.subagentRouting!.call).mockResolvedValueOnce({
      enabled: true,
      rows: [],
      snapshotFile: '/Users/secret/.local/state/orkestra/routing-snapshot.json',
      writtenAt: 1700000000000,
      lastError: null,
    });
    const preview = await surface.call('subagentRouting.preview', { refresh: true });
    expect(preview).toEqual({
      enabled: true,
      rows: [],
      snapshotFile: '',
      writtenAt: 1700000000000,
      lastError: null,
    });
    expect(JSON.stringify(preview)).not.toContain('/Users/secret');

    await expect(surface.call('subagentRouting.preview', undefined)).resolves.toBe('called');
    expect(controllers.subagentRouting!.call).toHaveBeenLastCalledWith('preview', {}, undefined);
    await expect(
      surface.call('subagentRouting.preview', { refresh: true, extra: 1 })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    for (const blocked of [
      'projectMemory.write',
      'projectMemory.remove',
      'projectMemory.setEnabled',
      'projectMemory.promptContext',
      'skills.install',
      'skills.installBatch',
      'skills.remove',
      'skills.create',
      'skills.syncAgents',
      'skills.listProject',
      'search.searchWorkspaceContent.start',
      'search.searchWorkspaceFiles',
      'search.searchPaletteEntities',
    ]) {
      await expect(surface.call(blocked, {})).rejects.toMatchObject({
        code: 'UNKNOWN_PROCEDURE',
      });
    }
  });

  it('telefondan sohbet silmede kod klasörünü ve dalı her zaman korur', async () => {
    const controllers: Record<string, Controller> = { ...allDomainSpies() };
    const surface = createRemoteSurfaceController(controllers);
    await expect(
      surface.call('tasks.deleteTask', { projectId: 'p1', taskId: 't1' })
    ).resolves.toBe('called');
    expect(controllers.tasks!.call).toHaveBeenLastCalledWith(
      'deleteTask',
      {
        projectId: 'p1',
        taskId: 't1',
        options: { deleteConversations: true, deleteWorktree: false, deleteBranch: false },
      },
      undefined
    );
    // Telefon seçenek gönderemez (ör. worktree/dal silme).
    await expect(
      surface.call('tasks.deleteTask', {
        projectId: 'p1',
        taskId: 't1',
        options: { deleteWorktree: true },
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    // Toplu silme telefona açık değil.
    await expect(
      surface.call('tasks.deleteTasks', { projectId: 'p1', taskIds: ['t1'] })
    ).rejects.toMatchObject({ code: 'UNKNOWN_PROCEDURE' });
  });

  it('guards heySovra endpoints strictly across main, heySovra and notifications channels', async () => {
    const controllers: Record<string, Controller> = {
      ...allDomainSpies(),
      agentActivity: spyController(),
      phoneControl: spyController(),
    };
    const surface = createRemoteSurfaceController(controllers);
    const notifSurface = createRemoteNotificationsSurfaceController(controllers);
    const heySovraSurface = createRemoteHeySovraSurfaceController(controllers);

    const validClip = {
      pcm16Base64: 'A'.repeat(64),
      sampleRate: 16000,
      mode: 'wake-check' as const,
      source: 'wake-mobile' as const,
      includeAudio: true,
    };

    await expect(surface.call('heySovra.getState', undefined)).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'getState',
      { channel: 'mobile' },
      undefined
    );
    await expect(surface.call('heySovra.getState', { channel: 'mobile' })).resolves.toBe('called');
    await expect(surface.call('heySovra.getState', { channel: 'desktop' })).rejects.toMatchObject({
      code: 'CONTRACT_MISMATCH',
    });

    await expect(surface.call('heySovra.clearHistory', undefined)).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'clearHistory',
      { channel: 'mobile' },
      undefined
    );
    await expect(surface.call('heySovra.clearHistory', { channel: 'desktop' })).rejects.toMatchObject(
      { code: 'CONTRACT_MISMATCH' }
    );

    await expect(surface.call('heySovra.newConversation', undefined)).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'newConversation',
      { channel: 'mobile' },
      undefined
    );
    await expect(surface.call('heySovra.newConversation', { channel: 'mobile' })).resolves.toBe(
      'called'
    );
    await expect(
      surface.call('heySovra.newConversation', { channel: 'desktop' })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    await expect(
      surface.call('heySovra.selectConversation', { conversationId: 'conv-123' })
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'selectConversation',
      { conversationId: 'conv-123', channel: 'mobile' },
      undefined
    );
    await expect(
      surface.call('heySovra.selectConversation', {
        conversationId: 'conv-123',
        channel: 'mobile',
      })
    ).resolves.toBe('called');
    for (const badSelect of [
      { conversationId: 'conv-123', channel: 'desktop' },
      { conversationId: '' },
      { conversationId: 'a'.repeat(129) },
      { conversationId: 'conv-123', extra: true },
      {},
      null,
    ]) {
      await expect(
        surface.call('heySovra.selectConversation', badSelect)
      ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    }

    await expect(surface.call('heySovra.cancelListen', undefined)).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'cancelListen',
      { channel: 'mobile' },
      undefined
    );
    await expect(surface.call('heySovra.cancelListen', { channel: 'mobile' })).resolves.toBe(
      'called'
    );
    await expect(surface.call('heySovra.cancelListen', { channel: 'desktop' })).rejects.toMatchObject(
      { code: 'CONTRACT_MISMATCH' }
    );

    await expect(
      surface.call('heySovra.sendMessage', {
        text: 'Selam Sovra',
        source: 'mobile',
        includeAudio: true,
      })
    ).resolves.toBe('called');
    // Kaynak alanı belirtilmeyen uzak mesaj çağrısı otomatik olarak `mobile` kanalına yönlenir.
    await expect(
      surface.call('heySovra.sendMessage', {
        text: 'Kaynak boş mesaj',
      })
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'sendMessage',
      { text: 'Kaynak boş mesaj', source: 'mobile' },
      undefined
    );
    // Uzak oturum masaüstü kaynaklarını (`desktop` / `wake-mac`) gönderemez.
    for (const forbiddenSource of ['desktop', 'wake-mac'] as const) {
      await expect(
        surface.call('heySovra.sendMessage', {
          text: 'Sızma denemesi',
          source: forbiddenSource,
        })
      ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    }
    await expect(surface.call('heySovra.processVoiceClip', validClip)).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'processVoiceClip',
      { ...validClip, source: 'wake-mobile' },
      undefined
    );
    await expect(
      surface.call('heySovra.setSettings', { autoSpeakReplies: false })
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'setSettings',
      { autoSpeakReplies: false, channel: 'mobile' },
      undefined
    );
    await expect(
      surface.call('heySovra.setSettings', { autoSpeakReplies: true, channel: 'mobile' })
    ).resolves.toBe('called');
    await expect(
      surface.call('heySovra.setSettings', { announceTaskCompletions: false })
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'setSettings',
      { announceTaskCompletions: false, channel: 'mobile' },
      undefined
    );
    await expect(
      surface.call('heySovra.setSettings', {
        autoSpeakReplies: true,
        announceTaskCompletions: true,
        taskAnnouncementMode: 'notification',
        channel: 'mobile',
      })
    ).resolves.toBe('called');
    await expect(
      surface.call('heySovra.setSettings', {
        atlasAccessEnabled: false,
        autoRelistenOnClarify: false,
        streamingTtsEnabled: false,
        dispatchProvider: 'antigravity',
        dispatchModel: 'gemini-4-neon-high',
        dispatchEffort: 'high',
        dispatchPermissionMode: 'bypass',
      })
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'setSettings',
      {
        atlasAccessEnabled: false,
        autoRelistenOnClarify: false,
        streamingTtsEnabled: false,
        dispatchProvider: 'antigravity',
        dispatchModel: 'gemini-4-neon-high',
        dispatchEffort: 'high',
        dispatchPermissionMode: 'bypass',
        channel: 'mobile',
      },
      undefined
    );
    await expect(
      surface.call('heySovra.setSettings', { autoSpeakReplies: true, channel: 'desktop' })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    await expect(
      surface.call('heySovra.setSettings', { announceTaskCompletions: true, channel: 'desktop' })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    // heySovra.events canlı akışı uzak oturuma yalnızca `mobile` kanal olaylarını geçirir.
    let rawEventListener: ((update: unknown) => void) | undefined;
    vi.mocked(controllers.heySovra!.resolveLive).mockReturnValueOnce({
      snapshot: vi.fn(async () => ({ data: null })),
      subscribe: vi.fn((cb: (update: unknown) => void) => {
        rawEventListener = cb;
        return () => {};
      }),
    } as never);
    const liveHeySovra = surface.resolveLive('heySovra.events');
    expect(liveHeySovra).not.toBeNull();
    const receivedRemoteEvents: unknown[] = [];
    void liveHeySovra!.subscribe((update) => receivedRemoteEvents.push(update));
    rawEventListener?.({ delta: { event: { type: 'reply', channel: 'desktop' } } });
    rawEventListener?.({ delta: { event: { type: 'reply', channel: 'mobile' } } });
    expect(receivedRemoteEvents).toEqual([
      { delta: { event: { type: 'reply', channel: 'mobile' } } },
    ]);

    // triggerWake yalnızca yerel masaüstü içindir; uzak yüzeyde kapalıdır.
    await expect(surface.call('heySovra.triggerWake', { source: 'desktop' })).rejects.toMatchObject(
      { code: 'UNKNOWN_PROCEDURE' }
    );

    // Uzak taraftan arka plan daemon kurulumu, uyandırma ayarı, görev kapsamı veya model değişimi reddedilir.
    for (const badSettings of [
      { installBackgroundDaemon: true },
      { autoSpeakReplies: true, installBackgroundDaemon: true },
      { wakeWordEnabled: true },
      { modelId: 'gemini-4-hydrogen-high' },
      { taskAnnouncementScope: 'all' },
      { announceTaskCompletions: true, taskAnnouncementScope: 'all' },
      { channel: 'mobile' },
      {},
      null,
    ]) {
      await expect(surface.call('heySovra.setSettings', badSettings)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }

    // Aşırı büyük ses yükü, kısa/boş ses, geçersiz örnekleme hızı, masaüstü kaynakları ve bilinmeyen alanlar
    // hem ana yüzeyde hem de dar heySovra yardımcı kanalında sıkı şema korumasıyla reddedilir.
    for (const badClip of [
      { ...validClip, pcm16Base64: 'A'.repeat(2_400_001) },
      { ...validClip, pcm16Base64: 'short' },
      { ...validClip, sampleRate: 96000 },
      { ...validClip, sampleRate: 4000 },
      { ...validClip, mode: 'raw' },
      { ...validClip, source: 'desktop' },
      { ...validClip, source: 'wake-mac' },
      { ...validClip, extra: true },
      null,
    ]) {
      await expect(surface.call('heySovra.processVoiceClip', badClip)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
      await expect(
        heySovraSurface.call('heySovra.processVoiceClip', badClip)
      ).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }

    // Dar heySovra kanalı yalnız izinli Tek Beyin, ses ve onay uçlarını kabul eder; diğer tüm prosedür ve konuları reddeder.
    expect([...REMOTE_HEY_SOVRA_PROCEDURES]).toEqual([
      'heySovra.processVoiceClip',
      'heySovra.transcribePartial',
      'heySovra.sendMessage',
      'heySovra.claimWake',
      'heySovra.cancelListen',
      'heySovra.getSyncSnapshot',
      'heySovra.mergeSyncSnapshot',
      'heySovra.resolveConfirmation',
      'heySovra.resolveAgentPermission',
    ]);
    // Telefonun arka plan servisi akan yanıt / ilk cümle sesi / anonslar için yalnız `heySovra.events` dinler.
    expect([...REMOTE_HEY_SOVRA_TOPICS]).toEqual(['heySovra.events']);
    await expect(heySovraSurface.call('heySovra.processVoiceClip', validClip)).resolves.toBe(
      'called'
    );
    const clipWithAttachment = {
      ...validClip,
      attachments: [
        {
          kind: 'screenshot' as const,
          mimeType: 'image/jpeg',
          dataBase64: 'AAAA',
          label: 'Mobil ekran',
        },
      ],
    };
    await expect(
      surface.call('heySovra.processVoiceClip', clipWithAttachment)
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'processVoiceClip',
      { ...clipWithAttachment, source: 'wake-mobile' },
      undefined
    );
    await expect(
      heySovraSurface.call('heySovra.processVoiceClip', clipWithAttachment)
    ).resolves.toBe('called');
    for (const badAttachmentClip of [
      {
        ...validClip,
        attachments: [
          { kind: 'clipboard', mimeType: 'text/plain', text: '1' },
          { kind: 'clipboard', mimeType: 'text/plain', text: '2' },
          { kind: 'clipboard', mimeType: 'text/plain', text: '3' },
          { kind: 'clipboard', mimeType: 'text/plain', text: '4' },
        ],
      },
      {
        ...validClip,
        attachments: [{ kind: 'clipboard', mimeType: 'text/plain', text: 'x', extra: true }],
      },
      {
        ...validClip,
        attachments: [{ kind: 'screenshot', mimeType: 'image/png', dataBase64: 'A'.repeat(2_097_153) }],
      },
    ]) {
      await expect(
        surface.call('heySovra.processVoiceClip', badAttachmentClip)
      ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
      await expect(
        heySovraSurface.call('heySovra.processVoiceClip', badAttachmentClip)
      ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    }
    await expect(
      heySovraSurface.call('heySovra.transcribePartial', {
        pcmBase64: 'A'.repeat(64),
        sampleRate: 16000,
      })
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'transcribePartial',
      { pcmBase64: 'A'.repeat(64), sampleRate: 16000, channel: 'mobile' },
      undefined
    );
    for (const badPartial of [
      { pcmBase64: 'short' },
      { pcmBase64: 'A'.repeat(64), sampleRate: 4000 },
      { pcmBase64: 'A'.repeat(64), channel: 'desktop' },
      { pcmBase64: 'A'.repeat(64), extra: true },
      null,
    ]) {
      await expect(surface.call('heySovra.transcribePartial', badPartial)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }
    await expect(
      heySovraSurface.call('heySovra.sendMessage', {
        text: 'ekranıma bak',
        source: 'wake-mobile',
        attachments: [
          {
            kind: 'screenshot',
            mimeType: 'image/jpeg',
            dataBase64: 'AAAA',
            label: 'Telefon ekranı',
          },
        ],
      })
    ).resolves.toBe('called');
    await expect(
      heySovraSurface.call('heySovra.sendMessage', {
        text: 'fazla ek',
        source: 'mobile',
        attachments: [
          { kind: 'clipboard', mimeType: 'text/plain', text: '1' },
          { kind: 'clipboard', mimeType: 'text/plain', text: '2' },
          { kind: 'clipboard', mimeType: 'text/plain', text: '3' },
          { kind: 'clipboard', mimeType: 'text/plain', text: '4' },
        ],
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });
    await expect(
      heySovraSurface.call('heySovra.sendMessage', { text: 'merhaba', source: 'wake-mobile' })
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'sendMessage',
      { text: 'merhaba', source: 'wake-mobile', device: 'phone', includeInlineAudio: true },
      undefined
    );

    // Dalga 2A güvenlik onayı, ajan izni ve ekran/pano yakalama uçları (mobil kanal zorlamalı)
    await expect(
      heySovraSurface.call('heySovra.resolveConfirmation', { id: 'conf-1', approved: true })
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'resolveConfirmation',
      { id: 'conf-1', approved: true, channel: 'mobile' },
      undefined
    );
    await expect(
      surface.call('heySovra.resolveConfirmation', {
        id: 'conf-1',
        approved: false,
        channel: 'desktop',
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    await expect(
      heySovraSurface.call('heySovra.resolveAgentPermission', {
        requestId: 'req-1',
        conversationId: 'conv-1',
        approved: true,
      })
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'resolveAgentPermission',
      { requestId: 'req-1', conversationId: 'conv-1', approved: true, channel: 'mobile' },
      undefined
    );
    await expect(
      surface.call('heySovra.resolveAgentPermission', {
        requestId: 'req-1',
        conversationId: 'conv-1',
        approved: true,
        channel: 'desktop',
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    await expect(surface.call('heySovra.captureScreenContext', undefined)).resolves.toBe('called');
    await expect(surface.call('heySovra.readClipboardContext', undefined)).resolves.toBe('called');
    await expect(surface.call('heySovra.captureScreenContext', { extra: true })).rejects.toMatchObject(
      { code: 'CONTRACT_MISMATCH' }
    );

    // Yeni Tek Beyin uzak uçları (clearError, claimWake, suppressDaemon, getSyncSnapshot, mergeSyncSnapshot)
    await expect(surface.call('heySovra.clearError', undefined)).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'clearError',
      { channel: 'mobile' },
      undefined
    );
    await expect(
      surface.call('heySovra.clearError', { channel: 'desktop' })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    await expect(
      heySovraSurface.call('heySovra.claimWake', { source: 'wake-mobile', leaseMs: 10_000 })
    ).resolves.toBe('called');
    expect(controllers.heySovra!.call).toHaveBeenLastCalledWith(
      'claimWake',
      { channel: 'mobile', source: 'wake-mobile', leaseMs: 10_000 },
      undefined
    );
    await expect(
      surface.call('heySovra.claimWake', { channel: 'desktop', source: 'mobile' })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    await expect(surface.call('heySovra.suppressDaemon', { ms: 5_000 })).resolves.toBe('called');
    await expect(surface.call('heySovra.suppressDaemon', { ms: 100 })).rejects.toMatchObject({
      code: 'CONTRACT_MISMATCH',
    });

    await expect(heySovraSurface.call('heySovra.getSyncSnapshot', undefined)).resolves.toBe(
      'called'
    );
    const validSyncSnapshot = {
      version: 1 as const,
      hostName: 'Huawei',
      updatedAt: 1_700_000_010_000,
      activeConversationIds: { desktop: 'c1', mobile: 'c2' },
      conversations: { desktop: [], mobile: [] },
      trackedTasks: [],
    };
    await expect(
      heySovraSurface.call('heySovra.mergeSyncSnapshot', validSyncSnapshot)
    ).resolves.toBe('called');
    await expect(
      heySovraSurface.call('heySovra.mergeSyncSnapshot', { ...validSyncSnapshot, extra: true })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    for (const path of [
      ...Object.keys(REMOTE_ALLOWED_PROCEDURES).filter(
        (p) => !REMOTE_HEY_SOVRA_PROCEDURES.has(p)
      ),
      ...Object.keys(REMOTE_ONLY_PROCEDURES),
      ...Object.keys(REMOTE_PHONE_CONTROL_PROCEDURES),
    ]) {
      await expect(heySovraSurface.call(path, {})).rejects.toMatchObject({
        code: 'UNKNOWN_PROCEDURE',
      });
    }
    for (const topic of [
      ...REMOTE_ALLOWED_TOPICS,
      ...REMOTE_ONLY_TOPICS,
      ...REMOTE_PHONE_CONTROL_TOPICS,
    ].filter((t) => !REMOTE_HEY_SOVRA_TOPICS.has(t))) {
      expect(heySovraSurface.resolveLive(topic), topic).toBeNull();
      expect(heySovraSurface.acquireLive(topic), topic).toBeNull();
    }

    // Notifications kanalı saf ajan etkinliği + telefon kontrolüdür: heySovra.processVoiceClip dahil tüm heySovra uçları reddedilir.
    await expect(notifSurface.call('heySovra.processVoiceClip', validClip)).rejects.toMatchObject({
      code: 'UNKNOWN_PROCEDURE',
    });
    await expect(
      notifSurface.call('heySovra.setSettings', { autoSpeakReplies: true })
    ).rejects.toMatchObject({ code: 'UNKNOWN_PROCEDURE' });
    await expect(
      notifSurface.call('heySovra.sendMessage', { text: 'merhaba' })
    ).rejects.toMatchObject({ code: 'UNKNOWN_PROCEDURE' });
  });
  it('is documented: every allowlisted entry appears in the protocol document', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const doc = readFileSync(
      resolve(here, '../../../../../../..', 'agents/architecture/remote-access.md'),
      'utf8'
    );
    for (const entry of [...Object.keys(REMOTE_ALLOWED_PROCEDURES), ...REMOTE_ALLOWED_TOPICS]) {
      expect(doc, `${entry} missing from remote-access.md`).toContain(`\`${entry}\``);
    }
  });
});

describe('remote-only agent activity surface', () => {
  it('lists only endpoints of the agentActivity contract and documents them', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const doc = readFileSync(
      resolve(here, '../../../../../../..', 'agents/architecture/remote-access.md'),
      'utf8'
    );
    const contract = agentActivityContract as unknown as Record<string, { kind?: string }>;
    for (const path of Object.keys(REMOTE_ONLY_PROCEDURES)) {
      const [domain, name] = path.split('.');
      expect(domain).toBe('agentActivity');
      expect(contract[name!]?.kind).toBe('procedure');
      expect(doc).toContain(`\`${path}\``);
    }
    for (const topic of REMOTE_ONLY_TOPICS) {
      const [domain, name] = topic.split('.');
      expect(domain).toBe('agentActivity');
      expect(contract[name!]?.kind).toBe('eventStream');
      expect(doc).toContain(`\`${topic}\``);
    }
    expect(isRemoteProcedureAllowed('agentActivity.getSnapshot')).toBe(true);
    expect(isRemoteTopicAllowed('agentActivity.events')).toBe(true);
  });

  it('gives the background notifications channel only the activity feed', async () => {
    const controllers = {
      ...allDomainSpies(),
      agentActivity: spyController(),
    };
    const surface = createRemoteNotificationsSurfaceController(controllers);
    expect([...REMOTE_NOTIFICATIONS_PROCEDURES]).toEqual(['agentActivity.getSnapshot']);
    expect([...REMOTE_NOTIFICATIONS_TOPICS]).toEqual(['agentActivity.events']);
    await expect(surface.call('agentActivity.getSnapshot', undefined)).resolves.toBe('called');
    expect(surface.resolveLive('agentActivity.events')).not.toBeNull();
    for (const path of Object.keys(REMOTE_ALLOWED_PROCEDURES)) {
      await expect(surface.call(path, {})).rejects.toBeInstanceOf(WireError);
    }
    for (const topic of REMOTE_ALLOWED_TOPICS) {
      expect(surface.resolveLive(topic)).toBeNull();
      expect(surface.acquireLive(topic)).toBeNull();
    }
  });
});

describe('phone control surface (notifications channel only)', () => {
  const hello = {
    enabled: true,
    accessibility: true,
    device: { model: 'Pixel', android: '16', width: 720, height: 1600, scale: 0.59 },
  };

  it('lists only endpoints of the phoneControl contract and documents them', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const doc = readFileSync(
      resolve(here, '../../../../../../..', 'agents/architecture/remote-access.md'),
      'utf8'
    );
    const contract = phoneControlContract as unknown as Record<string, { kind?: string }>;
    expect(Object.keys(REMOTE_PHONE_CONTROL_PROCEDURES)).toEqual([
      'phoneControl.hello',
      'phoneControl.respond',
    ]);
    expect([...REMOTE_PHONE_CONTROL_TOPICS]).toEqual(['phoneControl.commands']);
    for (const path of Object.keys(REMOTE_PHONE_CONTROL_PROCEDURES)) {
      expect(contract[path.split('.')[1]!]?.kind).toBe('procedure');
      expect(doc).toContain(`\`${path}\``);
    }
    for (const topic of REMOTE_PHONE_CONTROL_TOPICS) {
      expect(contract[topic.split('.')[1]!]?.kind).toBe('eventStream');
      expect(doc).toContain(`\`${topic}\``);
    }
    expect(doc).toContain('phone-control.md');
  });

  it('is never reachable on the main remote surface', async () => {
    const surface = createRemoteSurfaceController({
      ...allDomainSpies(),
      phoneControl: spyController(),
    });
    expect(isRemoteProcedureAllowed('phoneControl.hello')).toBe(false);
    expect(isRemoteTopicAllowed('phoneControl.commands')).toBe(false);
    await expect(surface.call('phoneControl.hello', hello)).rejects.toMatchObject({
      code: 'UNKNOWN_PROCEDURE',
    });
    expect(surface.resolveLive('phoneControl.commands')).toBeNull();
  });

  it('routes the notifications channel to the per-session phone controller with payload limits', async () => {
    const phone = spyController();
    const surface = createRemoteNotificationsSurfaceController({
      agentActivity: spyController(),
      phoneControl: phone,
    });
    await expect(surface.call('phoneControl.hello', hello)).resolves.toBe('called');
    expect(phone.call).toHaveBeenCalledWith('hello', hello, undefined);
    expect(surface.resolveLive('phoneControl.commands')).not.toBeNull();
    // 4 MiB base64 görsel geçer; fazlası ve bozuk girdi reddedilir.
    const image = { data: 'A'.repeat(4 * 1024 * 1024), mimeType: 'image/jpeg' };
    await expect(surface.call('phoneControl.respond', { id: 'c1', ok: true, image })).resolves.toBe(
      'called'
    );
    for (const bad of [
      { id: 'c1', ok: true, image: { ...image, data: `${image.data}AAAA` } },
      { id: 'c1', ok: true, image: { ...image, mimeType: 'image/gif' } },
      { id: 'c1', ok: true, text: 't'.repeat(64 * 1024 + 1) },
      { id: 'c1', ok: false, error: 'e'.repeat(2 * 1024 + 1) },
      { id: 'c1', ok: false },
      { ok: true },
    ]) {
      await expect(surface.call('phoneControl.respond', bad)).rejects.toMatchObject({
        code: 'CONTRACT_MISMATCH',
      });
    }
    await expect(surface.call('phoneControl.hello', { enabled: 'yes' })).rejects.toMatchObject({
      code: 'CONTRACT_MISMATCH',
    });
    // Telefon denetleyicisi verilmeyen oturumda alan yoktur.
    const withoutPhone = createRemoteNotificationsSurfaceController({
      agentActivity: spyController(),
    });
    await expect(withoutPhone.call('phoneControl.hello', hello)).rejects.toMatchObject({
      code: 'UNKNOWN_PROCEDURE',
    });
  });
});

describe('smartwatch heySovraWatch channel surface', () => {
  it('exposes only voice/task watch procedures and heySovra.events with cross-channel task announcements', async () => {
    const callbacks: Array<
      (u: {
        generation: number;
        baseSequence: number;
        sequence: number;
        timestamp: number;
        delta: unknown;
      }) => void
    > = [];
    const heySovraController: Controller = {
      call: vi.fn(async (_path, input) => ({ ok: true, input })),
      resolveLive: vi.fn(() => ({
        snapshot: vi.fn(async () => ({
          generation: 1,
          sequence: 1,
          timestamp: 1_000,
          data: null,
        })),
        subscribe: vi.fn(
          (
            cb: (u: {
              generation: number;
              baseSequence: number;
              sequence: number;
              timestamp: number;
              delta: unknown;
            }) => void
          ) => {
            callbacks.push(cb);
            return () => {};
          }
        ),
      })),
      acquireLive: vi.fn(() => null),
    };
    const watchSurface = createRemoteHeySovraWatchSurfaceController({
      ...allDomainSpies(),
      heySovra: heySovraController,
    });

    expect([...REMOTE_HEY_SOVRA_WATCH_PROCEDURES]).toEqual([
      'heySovra.processVoiceClip',
      'heySovra.sendMessage',
      'heySovra.claimWake',
      'heySovra.cancelListen',
      'heySovra.getState',
      'heySovra.newConversation',
      'heySovra.setSettings',
    ]);
    expect([...REMOTE_HEY_SOVRA_WATCH_TOPICS]).toEqual(['heySovra.events']);

    await expect(
      watchSurface.call('heySovra.processVoiceClip', {
        pcm16Base64: 'AAAAAAAAAAAAAAAAAAAA',
        sampleRate: 16000,
        mode: 'command',
        source: 'wake-mobile',
        includeAudio: true,
        targetConversationId: 'conv-123',
      })
    ).resolves.toMatchObject({ ok: true });

    await expect(watchSurface.call('heySovra.getState', undefined)).resolves.toMatchObject({
      ok: true,
      input: { channel: 'mobile' },
    });

    // İzin dışı ana yüzey çağrıları saat kanalında reddedilir.
    await expect(watchSurface.call('conversations.getConversations', undefined)).rejects.toMatchObject({
      code: 'UNKNOWN_PROCEDURE',
    });

    // Canlı heySovra.events: normal masaüstü uyanma olayı gizlenir, ancak masaüstü biten görev anonsu saate ulaşır.
    const live = watchSurface.resolveLive('heySovra.events');
    expect(live).not.toBeNull();
    const received: unknown[] = [];
    await live!.subscribe((u) => received.push(u.delta));
    expect(callbacks).toHaveLength(1);

    const makeUpdate = (delta: unknown) => ({
      generation: 1,
      baseSequence: 1,
      sequence: 2,
      timestamp: 1_001,
      delta,
    });
    callbacks[0]!(makeUpdate({ event: { type: 'wake', channel: 'desktop' } }));
    callbacks[0]!(
      makeUpdate({
        event: {
          type: 'audio',
          channel: 'desktop',
          announcement: true,
          announcementText: 'Görev bitti.',
        },
      })
    );
    callbacks[0]!(
      makeUpdate({
        event: {
          type: 'reply',
          channel: 'mobile',
          announcement: false,
        },
      })
    );

    expect(received).toHaveLength(2);
  });
});
