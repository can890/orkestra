import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachEcosystemActions,
  buildAgentTeamSettingsForHeySovra,
  HeySovraCommandHub,
  type CommandHubChatSummary,
  type CommandHubConfirmationPayload,
  type CommandHubPersistedReminder,
} from './command-hub';
import { HeySovraDeviceActions } from './device-actions';
import { HeySovraEcosystemActions } from './ecosystem-actions';
import { SafetyConfirmationGate } from './safety-gate';

const CHATS: CommandHubChatSummary[] = [
  {
    id: 'conv-can',
    projectId: 'p-can',
    projectName: 'cansellerai',
    title: 'Prime kargo yaması',
    provider: 'claude',
    status: 'running',
    updatedAt: 2_000,
    snippet: 'Testler koşuyor',
  },
  {
    id: 'conv-ork',
    projectId: 'p-ork',
    projectName: 'Orkestra-ana',
    title: 'Dalga 2',
    provider: 'antigravity',
    status: 'completed',
    updatedAt: 1_500,
  },
];

describe('HeySovraCommandHub', () => {
  const hubs: HeySovraCommandHub[] = [];
  afterEach(() => {
    for (const hub of hubs.splice(0)) hub.dispose();
    vi.useRealTimers();
  });

  it('lists, reads and steers existing chats without creating a new worktree', async () => {
    const steerChat = vi.fn(async () => ({ ok: true }));
    const hub = new HeySovraCommandHub({
      ports: {
        listActiveChats: async () => CHATS,
        readChatMessages: async () => [
          { role: 'user', text: 'Prime yamasını kontrol et' },
          { role: 'assistant', text: '31 test geçti, yama hazır.' },
        ],
        steerChat,
      },
      deviceActions: new HeySovraDeviceActions({ platform: 'darwin' }),
      safetyGate: new SafetyConfirmationGate<CommandHubConfirmationPayload>(),
    });
    hubs.push(hub);

    const ctx = { channel: 'desktop' as const, userText: '', projects: [{ id: 'p-can', name: 'cansellerai' }] };
    const listed = await hub.executeAction({ action: 'list_active_chats', args: {} }, ctx);
    expect(listed.ok).toBe(true);
    expect(listed.summary).toContain('cansellerai');
    expect(listed.summary).toContain('çalışıyor');

    const read = await hub.executeAction(
      { action: 'read_chat', args: { projectName: 'cansellerai' } },
      ctx
    );
    expect(read.ok).toBe(true);
    expect(read.summary).toContain('31 test geçti');

    const steered = await hub.executeAction(
      {
        action: 'steer_chat',
        args: { projectName: 'cansellerai', prompt: 'Şimdi lint de çalıştır' },
      },
      ctx
    );
    expect(steered.ok).toBe(true);
    expect(steered.stopLoop).toBe(true);
    expect(steerChat).toHaveBeenCalledWith('conv-can', 'Şimdi lint de çalıştır');
  });

  it('gates risky actions (cancel_chat, create_project, dial_contact) through safety-gate until confirmed', async () => {
    const cancelChat = vi.fn(async () => ({ ok: true }));
    const createLocalProject = vi.fn(async ({ name }: { name: string }) => ({
      ok: true as const,
      project: { id: 'p-new', name },
    }));
    const safetyGate = new SafetyConfirmationGate<CommandHubConfirmationPayload>();
    const hub = new HeySovraCommandHub({
      ports: {
        listActiveChats: async () => CHATS,
        cancelChat,
        createLocalProject,
      },
      deviceActions: new HeySovraDeviceActions({ platform: 'darwin' }),
      safetyGate,
    });
    hubs.push(hub);

    const desktopCtx = {
      channel: 'desktop' as const,
      userText: 'cansellerai sohbetini durdur',
      projects: [{ id: 'p-can', name: 'cansellerai' }],
    };

    const gatedCancel = await hub.executeAction(
      { action: 'cancel_chat', args: { projectName: 'cansellerai' } },
      desktopCtx
    );
    expect(gatedCancel.pendingConfirmation?.actionType).toBe('cancel_chat');
    expect(gatedCancel.stopLoop).toBe(true);
    expect(cancelChat).not.toHaveBeenCalled();

    const pendingRecord = safetyGate.consume('desktop', gatedCancel.pendingConfirmation!.id)!;
    const confirmedCancel = await hub.executeConfirmedRecord(pendingRecord, desktopCtx.projects);
    expect(confirmedCancel.ok).toBe(true);
    expect(cancelChat).toHaveBeenCalledWith('conv-can');

    // Yeni proje oluşturma da onay ister
    const gatedProject = await hub.executeAction(
      { action: 'create_project', args: { name: 'Yeni Demo' } },
      desktopCtx
    );
    expect(gatedProject.pendingConfirmation?.actionType).toBe('create_project');
    expect(createLocalProject).not.toHaveBeenCalled();

    const projRecord = safetyGate.consume('desktop', gatedProject.pendingConfirmation!.id)!;
    const createdProject = await hub.executeConfirmedRecord(projRecord, desktopCtx.projects);
    expect(createdProject.ok).toBe(true);
    expect(createLocalProject).toHaveBeenCalledWith({ name: 'Yeni Demo', initGitRepository: true });

    // Mobilde kişi arama da onay ister, onaylanınca clientAction döner
    const mobileCtx = { channel: 'mobile' as const, userText: 'Annemi ara', projects: [] };
    const gatedDial = await hub.executeAction(
      { action: 'phone_action', args: { phoneAction: 'dial_contact', target: 'Annem' } },
      mobileCtx
    );
    expect(gatedDial.pendingConfirmation?.actionType).toBe('dial_contact');
    expect(gatedDial.clientAction).toBeUndefined();

    const dialRecord = safetyGate.consume('mobile', gatedDial.pendingConfirmation!.id)!;
    const confirmedDial = await hub.executeConfirmedRecord(dialRecord, []);
    expect(confirmedDial.ok).toBe(true);
    expect(confirmedDial.clientAction).toEqual({
      type: 'dial_contact',
      params: { target: 'Annem', contact: 'Annem' },
    });
  });

  it('accepts operation/command/action aliases in phone_action and keeps dial_contact gated', async () => {
    const safetyGate = new SafetyConfirmationGate<CommandHubConfirmationPayload>();
    const hub = new HeySovraCommandHub({
      ports: {},
      deviceActions: new HeySovraDeviceActions({ platform: 'darwin' }),
      safetyGate,
    });
    hubs.push(hub);

    const mobileCtx = { channel: 'mobile' as const, userText: 'Telefon komutu', projects: [] };

    // action alias + dial_contact hala güvenlik kapısından geçmeli
    const gatedDialByAction = await hub.executeAction(
      { action: 'phone_action', args: { action: 'dial_contact', contact: 'Babam' } },
      mobileCtx
    );
    expect(gatedDialByAction.pendingConfirmation?.actionType).toBe('dial_contact');
    const dialRec = safetyGate.consume('mobile', gatedDialByAction.pendingConfirmation!.id)!;
    const confirmedDial = await hub.executeConfirmedRecord(dialRec, []);
    expect(confirmedDial.ok).toBe(true);
    expect(confirmedDial.clientAction).toEqual({
      type: 'dial_contact',
      params: { target: 'Babam', contact: 'Babam' },
    });

    // operation alias + device_control içindeki action parametresi korunur
    const torchRes = await hub.executeAction(
      {
        action: 'phone_action',
        args: { operation: 'device_control', control: 'flashlight', action: 'on' },
      },
      mobileCtx
    );
    expect(torchRes.ok).toBe(true);
    expect(torchRes.clientAction).toEqual({
      type: 'device_control',
      params: { setting: 'flashlight', control: 'flashlight', value: 'on', action: 'on' },
    });

    // action alias + open_app (app parametresiyle)
    const openRes = await hub.executeAction(
      { action: 'phone_action', args: { action: 'open_app', app: 'WhatsApp' } },
      mobileCtx
    );
    expect(openRes.ok).toBe(true);
    expect(openRes.clientAction).toEqual({
      type: 'open_app',
      params: { app: 'WhatsApp', appName: 'WhatsApp' },
    });

    // command alias + set_timer (minutes parametresiyle)
    const timerRes = await hub.executeAction(
      { action: 'phone_action', args: { command: 'set_timer', minutes: 5 } },
      mobileCtx
    );
    expect(timerRes.ok).toBe(true);
    expect(timerRes.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 300, minutes: 5 },
    });
  });

  it('persists and fires scheduled reminders and creates cron automations', async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    let storedReminders: CommandHubPersistedReminder[] = [];
    const onReminderTriggered = vi.fn();
    const createAutomation = vi.fn(async () => ({
      ok: true as const,
      automationId: 'auto-1',
      name: 'Sabah kontrolü',
    }));

    const hub = new HeySovraCommandHub({
      ports: {
        getReminders: async () => storedReminders,
        setReminders: async (items) => {
          storedReminders = [...items];
        },
        onReminderTriggered,
        createAutomation,
      },
      deviceActions: new HeySovraDeviceActions({ platform: 'darwin' }),
      safetyGate: new SafetyConfirmationGate<CommandHubConfirmationPayload>(),
      now: () => now,
      randomId: () => 'rem-1',
    });
    hubs.push(hub);

    const ctx = {
      channel: 'desktop' as const,
      userText: '',
      projects: [{ id: 'p-can', name: 'cansellerai' }],
    };

    const scheduled = await hub.executeAction(
      { action: 'schedule_reminder', args: { text: 'Çayı kapat', delayMinutes: 15 } },
      ctx
    );
    expect(scheduled.ok).toBe(true);
    expect(storedReminders).toHaveLength(1);
    expect(onReminderTriggered).not.toHaveBeenCalled();

    now += 15 * 60 * 1000;
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(onReminderTriggered).toHaveBeenCalledTimes(1);
    expect(onReminderTriggered).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'rem-1', text: 'Çayı kapat' })
    );
    expect(storedReminders).toHaveLength(0);

    const autoRes = await hub.executeAction(
      {
        action: 'create_automation',
        args: {
          projectName: 'cansellerai',
          name: 'Sabah kontrolü',
          cronExpr: '0 9 * * *',
          prompt: 'Günlük stok durumunu kontrol et',
        },
      },
      ctx
    );
    expect(autoRes.ok).toBe(true);
    expect(createAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p-can',
        cronExpr: '0 9 * * *',
      })
    );
  });

  it('reads usage limits, updates voice settings and builds agent team settings', async () => {
    const updateSettings = vi.fn(async () => {});
    const hub = new HeySovraCommandHub({
      ports: {
        getUsageLimits: async () => ({
          claude: {
            providerId: 'claude',
            status: 'available',
            windows: [{ label: '5 saatlik', usedPercent: 30 }],
            balances: [],
            source: 'live',
            measuredAt: new Date().toISOString(),
            fetchedAt: Date.now(),
          },
          codex: {
            providerId: 'codex',
            status: 'available',
            windows: [{ label: 'Haftalık', usedPercent: 10 }],
            balances: [],
            source: 'live',
            measuredAt: new Date().toISOString(),
            fetchedAt: Date.now(),
          },
        }),
        updateSettings,
      },
      deviceActions: new HeySovraDeviceActions({ platform: 'darwin' }),
      safetyGate: new SafetyConfirmationGate<CommandHubConfirmationPayload>(),
    });
    hubs.push(hub);

    const ctx = { channel: 'desktop' as const, userText: '', projects: [] };
    const limits = await hub.executeAction({ action: 'get_usage_limits', args: {} }, ctx);
    expect(limits.ok).toBe(true);
    expect(limits.summary).toContain('Claude: 5 saatlik yüzde 70 kalan');
    expect(limits.summary).toContain('Codex: Haftalık yüzde 90 kalan');

    const settingRes = await hub.executeAction(
      {
        action: 'update_voice_setting',
        args: { autoSpeakReplies: false, mediaDuckOnWake: true, dispatchProvider: 'claude' },
      },
      ctx
    );
    expect(settingRes.ok).toBe(true);
    expect(updateSettings).toHaveBeenCalledWith({
      channel: 'desktop',
      autoSpeakReplies: false,
      mediaDuckOnWake: true,
      dispatchProvider: 'claude',
    });

    const teamSettings = buildAgentTeamSettingsForHeySovra({
      agents: [
        {
          id: 'antigravity',
          name: 'Antigravity',
          models: [
            { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon' },
            { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen' },
            { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon' },
          ],
          efforts: [{ id: 'high', name: 'Yüksek' }],
        },
      ],
      conductorProviderId: 'antigravity',
      conductorModel: 'gemini-4-neon-high',
      presetId: 'gemini-4-trinity',
    });
    expect(teamSettings.teamBlueprint?.enabled).toBe(true);
    expect(teamSettings.teamBlueprint?.presetId).toBe('gemini-4-trinity');
    expect(teamSettings.maxParallel).toBe(3);
  });

  it('routes Wave 3A ecosystem actions and protects destructive/credit/outbound actions with safety-gate', async () => {
    const closeOpenItem = vi.fn(async () => ({
      ok: true,
      source: 'atlas konu kapat',
      summary: 'K21 numaralı açık konuyu kapattım.',
    }));
    const handoffStatus = vi.fn(async (input?: { mode?: 'status' | 'write' }) => ({
      ok: true,
      source: input?.mode === 'write' ? 'atlas devir' : 'atlas devam',
      summary:
        input?.mode === 'write'
          ? 'Huawei için iş devri notu bırakıldı.'
          : 'Bekleyen iş devri görünmüyor.',
    }));
    const writeNote = vi.fn(async () => ({
      ok: true,
      source: 'atlas kart',
      summary: 'Notunu Atlas hafızasına yeni kart olarak kaydettim.',
    }));
    const addOpenItem = vi.fn(async () => ({
      ok: true,
      source: 'atlas konu ekle',
      summary: 'Açık konu eklendi.',
    }));
    const ruyaSearch = vi.fn(async () => ({
      ok: true,
      source: 'atlas-ruya',
      summary: 'Geçmiş sohbette bulundu.',
    }));

    const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === 'gorsel') {
        return { ok: true, stdout: '{"out":"/tmp/img.png"}', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'video') {
        return { ok: true, stdout: '{"out":"/tmp/vid.mp4"}', stderr: '', exitCode: 0 };
      }
      if (args[0] === '-z') {
        return { ok: true, stdout: 'sent', stderr: '', exitCode: 0 };
      }
      return { ok: true, stdout: 'hermes-gateway=active\nhuawei-nobetci=active\n', stderr: '', exitCode: 0 };
    });

    const fetchFn = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));

    const ecosystemActions = new HeySovraEcosystemActions({
      platform: 'darwin',
      execFile,
      fetchFn,
      resolveBinary: (name) => `/usr/local/bin/${name}`,
      ensureDir: async () => {},
      atlas: {
        getContextSnapshot: async () => null,
        lookup: async () => ({ ok: true, source: 'atlas', content: '' }),
        invalidateCache: () => {},
        writeNote,
        addOpenItem,
        closeOpenItem,
        handoffStatus,
        ruyaSearch,
      },
    });

    const deviceActions = new HeySovraDeviceActions({ platform: 'darwin' });
    attachEcosystemActions(deviceActions, ecosystemActions);

    const safetyGate = new SafetyConfirmationGate<CommandHubConfirmationPayload>();
    const hub = new HeySovraCommandHub({
      ports: {},
      deviceActions,
      safetyGate,
    });
    hubs.push(hub);

    const ctx = { channel: 'desktop' as const, userText: 'Ekosistem testi', projects: [] };

    // Düşük riskli eylemler anında çalışır
    const tvRes = await hub.executeAction(
      { action: 'tv_control', args: { action: 'open_app', app: 'YouTube' } },
      ctx
    );
    expect(tvRes.ok).toBe(true);
    expect(tvRes.stopLoop).toBe(true);
    expect(tvRes.summary).toContain('YouTube');

    const imgRes = await hub.executeAction(
      { action: 'media_generate', args: { kind: 'image', prompt: 'Gün batımı' } },
      ctx
    );
    expect(imgRes.ok).toBe(true);
    expect(imgRes.pendingConfirmation).toBeUndefined();

    const handoffRead = await hub.executeAction(
      { action: 'atlas_handoff_status', args: { mode: 'status' } },
      ctx
    );
    expect(handoffRead.ok).toBe(true);
    expect(handoffRead.pendingConfirmation).toBeUndefined();

    const hermesStatus = await hub.executeAction(
      { action: 'hermes_bridge', args: { mode: 'status' } },
      ctx
    );
    expect(hermesStatus.ok).toBe(true);
    expect(hermesStatus.pendingConfirmation).toBeUndefined();

    // Riskli 1: atlas_close_open_item onay ister
    const gatedClose = await hub.executeAction(
      { action: 'atlas_close_open_item', args: { id: 'K21' } },
      ctx
    );
    expect(gatedClose.pendingConfirmation?.actionType).toBe('atlas_close_open_item');
    expect(closeOpenItem).not.toHaveBeenCalled();
    const closeRec = safetyGate.consume('desktop', gatedClose.pendingConfirmation!.id)!;
    const confirmedClose = await hub.executeConfirmedRecord(closeRec, []);
    expect(confirmedClose.ok).toBe(true);
    expect(closeOpenItem).toHaveBeenCalledWith({ id: 'K21' });

    // Riskli 2: atlas_handoff_status (write) onay ister
    const gatedHandoff = await hub.executeAction(
      { action: 'atlas_handoff_status', args: { mode: 'write', summary: 'Huawei devir' } },
      ctx
    );
    expect(gatedHandoff.pendingConfirmation?.actionType).toBe('atlas_handoff_write');
    const handoffRec = safetyGate.consume('desktop', gatedHandoff.pendingConfirmation!.id)!;
    const confirmedHandoff = await hub.executeConfirmedRecord(handoffRec, []);
    expect(confirmedHandoff.ok).toBe(true);

    // Riskli 3: media_generate (video) onay ister
    const gatedVideo = await hub.executeAction(
      { action: 'media_generate', args: { kind: 'video', prompt: 'Sinematik sahne' } },
      ctx
    );
    expect(gatedVideo.pendingConfirmation?.actionType).toBe('media_generate_video');
    const vidRec = safetyGate.consume('desktop', gatedVideo.pendingConfirmation!.id)!;
    const confirmedVideo = await hub.executeConfirmedRecord(vidRec, []);
    expect(confirmedVideo.ok).toBe(true);

    // Riskli 4: hermes_bridge (forward_note) onay ister
    const gatedForward = await hub.executeAction(
      { action: 'hermes_bridge', args: { mode: 'forward_note', text: 'Önemli not' } },
      ctx
    );
    expect(gatedForward.pendingConfirmation?.actionType).toBe('hermes_forward_note');
    const fwdRec = safetyGate.consume('desktop', gatedForward.pendingConfirmation!.id)!;
    const confirmedForward = await hub.executeConfirmedRecord(fwdRec, []);
    expect(confirmedForward.ok).toBe(true);
  });

  it('tracks steered chats via onChatSteered and updates taskAnnouncementMode via voice settings', async () => {
    const steerChat = vi.fn(async () => ({ ok: true }));
    const onChatSteered = vi.fn(async () => {});
    const updateSettings = vi.fn(async () => {});
    const hub = new HeySovraCommandHub({
      ports: {
        listActiveChats: async () => [
          {
            id: 'conv-steer-1',
            taskId: 'task-steer-1',
            projectId: 'proj-1',
            projectName: 'Orkestra',
            title: 'Bildirim görevi',
            provider: 'antigravity',
            status: 'completed',
            updatedAt: Date.now(),
          },
        ],
        steerChat,
        onChatSteered,
        updateSettings,
      },
      deviceActions: new HeySovraDeviceActions(),
      safetyGate: new SafetyConfirmationGate(),
    });

    const steerRes = await hub.executeAction(
      { action: 'steer_chat', args: { query: 'Orkestra', prompt: 'Testleri de ekle' } },
      { channel: 'desktop', userText: 'Orkestra sohbetine testleri de ekle de', projects: [] }
    );
    expect(steerRes.ok).toBe(true);
    expect(steerChat).toHaveBeenCalledWith('conv-steer-1', 'Testleri de ekle');
    expect(onChatSteered).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-steer-1',
        taskId: 'task-steer-1',
        projectId: 'proj-1',
        channel: 'desktop',
      })
    );

    const modeRes = await hub.executeAction(
      { action: 'update_voice_setting', args: { taskAnnouncementMode: 'bildirim' } },
      { channel: 'desktop', userText: 'Biten görevleri sadece bildirimle haber ver', projects: [] }
    );
    expect(modeRes.ok).toBe(true);
    expect(updateSettings).toHaveBeenCalledWith({
      channel: 'desktop',
      announceTaskCompletions: true,
      taskAnnouncementMode: 'notification',
    });
  });

  it('keeps stopLoop off for deep smart-home/vacuum queries and gates reset_filter via safety confirmation', async () => {
    const smartHomeControl = vi.fn(async () => ({
      ok: true,
      summary: 'Haustier CB001 detay: son ağırlık 4,4 kg',
      data: { lastWeightGrams: 4400 },
    }));
    const vacuumControl = vi.fn(async () => ({
      ok: true,
      summary: 'Ana fırça %75, HEPA %50',
      data: { mainBrushPercent: 75 },
    }));
    const ecosystem = {
      smartHomeControl,
      vacuumControl,
      dispose: vi.fn(),
    } as unknown as HeySovraEcosystemActions;

    const safetyGate = new SafetyConfirmationGate<CommandHubConfirmationPayload>();
    const hub = new HeySovraCommandHub({
      ports: {},
      deviceActions: new HeySovraDeviceActions(),
      ecosystemActions: ecosystem,
      safetyGate,
    });
    hubs.push(hub);

    const ctx = { channel: 'desktop' as const, userText: 'kedi kaç kiloydu', projects: [] };
    const inspectRes = await hub.executeAction(
      { action: 'smart_home_control', args: { target: 'cat_litter_box', action: 'inspect' } },
      ctx
    );
    expect(inspectRes.ok).toBe(true);
    expect(inspectRes.stopLoop).toBeUndefined();

    const consRes = await hub.executeAction(
      { action: 'vacuum_control', args: { action: 'consumables' } },
      ctx
    );
    expect(consRes.ok).toBe(true);
    expect(consRes.stopLoop).toBeUndefined();

    const controlRes = await hub.executeAction(
      { action: 'smart_home_control', args: { target: 'air_purifier', action: 'turn_on' } },
      ctx
    );
    expect(controlRes.ok).toBe(true);
    expect(controlRes.stopLoop).toBe(true);

    // reset_filter güvenlik onayından geçmeli
    const gatedReset = await hub.executeAction(
      { action: 'smart_home_control', args: { target: 'air_purifier', action: 'reset_filter' } },
      ctx
    );
    expect(gatedReset.pendingConfirmation).toBeDefined();
    expect(gatedReset.stopLoop).toBe(true);
    expect(smartHomeControl).toHaveBeenCalledTimes(2);
  });
});
