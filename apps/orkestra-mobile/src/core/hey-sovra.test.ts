import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelHeySovraListen,
  cancelHeySovraNativeInAppListen,
  clearHeySovraHistory,
  consumeHeySovraPendingOpen,
  describeHeySovraNativeState,
  downsampleToPcm16,
  fetchHeySovraState,
  HEY_SOVRA_EVENTS_TOPIC,
  HEY_SOVRA_MAX_PCM_BASE64,
  isHeySovraNativeInAppListenAvailable,
  normalizeHeySovraEvent,
  normalizeHeySovraState,
  parseHeySovraNativeStatus,
  pcm16ToBase64,
  selectHeySovraConversation,
  sendHeySovraMessage,
  sendHeySovraVoiceClip,
  setHeySovraNativeEnabled,
  startHeySovraNativeInAppListen,
  startNewHeySovraConversation,
  stopHeySovraNativeInAppListen,
  subscribeHeySovraEvents,
  subscribeHeySovraNativeEvents,
  subscribeHeySovraNativeInAppEvents,
  subscribeHeySovraOpenIntents,
  updateHeySovraSettings,
  type HeySovraConnection,
  type HeySovraEvent,
  type HeySovraNativeInAppEvent,
} from './hey-sovra';

afterEach(() => {
  if (typeof window !== 'undefined') {
    delete window.SovraHeySovra;
  }
});

function createMockConnection() {
  const calls: Array<{ path: string; input: unknown; options?: { timeoutMs?: number } }> = [];
  let attachedPush: ((update: { delta?: unknown }) => void) | null = null;
  let detached = false;
  const responses = new Map<string, unknown>();

  const connection: HeySovraConnection = {
    async call(path, input, options) {
      calls.push({ path, input, ...(options ? { options } : {}) });
      return responses.get(path);
    },
    async attach(topic, push) {
      expect(topic).toBe(HEY_SOVRA_EVENTS_TOPIC);
      attachedPush = push;
      return () => {
        detached = true;
      };
    },
  };

  return {
    connection,
    calls,
    responses,
    pushUpdate(update: { delta?: unknown }) {
      attachedPush?.(update);
    },
    isDetached: () => detached,
  };
}

describe('hey-sovra wire client', () => {
  it('fetches, normalizes, sends messages, and parses dispatched task cards', async () => {
    const mock = createMockConnection();
    mock.responses.set('heySovra.getState', {
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          text: 'Can SellerAI projesinde görev başlattım.',
          createdAt: 1_700_000_000_000,
          dispatchedTask: {
            projectId: 'proj-1',
            projectName: 'Can SellerAI',
            taskId: 'task-9',
            taskTitle: 'Kargo kontrolünü düzelt',
            conversationId: 'conv-42',
            provider: 'claude',
            agentPrompt: 'Kargo kontrolündeki hatayı incele ve düzelt.',
          },
        },
      ],
      settings: { wakeWordEnabled: true, autoSpeakReplies: true, modelId: 'gemini-4-hydrogen-low' },
    });

    const state = await fetchHeySovraState(mock.connection);
    expect(mock.calls[0]).toEqual({
      path: 'heySovra.getState',
      input: { channel: 'mobile' },
    });
    expect(state.modelLabel).toBe('Hydrogen');
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.dispatchedTask?.conversationId).toBe('conv-42');
    expect(state.messages[0]?.dispatchedTask?.projectName).toBe('Can SellerAI');
    expect(state.messages[0]?.dispatchedTask?.promptText).toBe(
      'Kargo kontrolündeki hatayı incele ve düzelt.'
    );

    mock.responses.set('heySovra.sendMessage', {
      success: true,
      data: {
        message: { id: 'm2', role: 'assistant', text: 'Hazırım!', createdAt: 1_700_000_001_000 },
        state: {
          messages: [
            { id: 'm2', role: 'assistant', text: 'Hazırım!', createdAt: 1_700_000_001_000 },
          ],
          settings: { autoSpeakReplies: true },
        },
      },
    });

    const sent = await sendHeySovraMessage(mock.connection, { text: 'Selam', includeAudio: true });
    expect(sent.message?.text).toBe('Hazırım!');
    expect(mock.calls[1]).toEqual({
      path: 'heySovra.sendMessage',
      input: { text: 'Selam', source: 'mobile', includeAudio: true },
      options: { timeoutMs: 30_000 },
    });

    mock.responses.set('heySovra.clearHistory', { messages: [], settings: {} });
    const cleared = await clearHeySovraHistory(mock.connection);
    expect(cleared.messages).toHaveLength(0);
    expect(mock.calls[2]).toEqual({
      path: 'heySovra.clearHistory',
      input: { channel: 'mobile' },
    });

    mock.responses.set('heySovra.setSettings', {
      messages: [],
      settings: { autoSpeakReplies: false, announceTaskCompletions: false },
    });
    const updated = await updateHeySovraSettings(mock.connection, { autoSpeakReplies: false });
    expect(updated.settings.autoSpeakReplies).toBe(false);
    expect(updated.settings.announceTaskCompletions).toBe(false);
    expect(mock.calls[3]).toEqual({
      path: 'heySovra.setSettings',
      input: { autoSpeakReplies: false, channel: 'mobile' },
    });

    mock.responses.set('heySovra.setSettings', {
      messages: [],
      settings: { autoSpeakReplies: true, announceTaskCompletions: false },
    });
    const updatedAnnounce = await updateHeySovraSettings(mock.connection, {
      announceTaskCompletions: false,
    });
    expect(updatedAnnounce.settings.announceTaskCompletions).toBe(false);
    expect(mock.calls[4]).toEqual({
      path: 'heySovra.setSettings',
      input: { announceTaskCompletions: false, channel: 'mobile' },
    });

    mock.responses.set('heySovra.cancelListen', {
      messages: [],
      activeConversationId: 'conv-1',
      conversations: [],
      settings: {},
    });
    const cancelled = await cancelHeySovraListen(mock.connection);
    expect(cancelled.activeConversationId).toBe('conv-1');
    expect(cancelled.settings.announceTaskCompletions).toBe(true);
    expect(mock.calls[5]).toEqual({
      path: 'heySovra.cancelListen',
      input: { channel: 'mobile' },
    });
  });

  it('normalizes 24h conversations and supports newConversation and selectConversation RPCs', async () => {
    const mock = createMockConnection();
    const summary = {
      id: 'hs-conv-1',
      title: 'İstanbul hava durumu',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_060_000,
      messageCount: 4,
      lastMessagePreview: 'Yarın güneşli 22 derece.',
    };
    mock.responses.set('heySovra.newConversation', {
      messages: [],
      activeConversationId: 'hs-conv-2',
      conversations: [summary],
      settings: { autoSpeakReplies: true },
    });
    const fresh = await startNewHeySovraConversation(mock.connection);
    expect(mock.calls[0]).toEqual({
      path: 'heySovra.newConversation',
      input: { channel: 'mobile' },
    });
    expect(fresh.activeConversationId).toBe('hs-conv-2');
    expect(fresh.conversations).toEqual([summary]);

    mock.responses.set('heySovra.selectConversation', {
      messages: [{ id: 'm1', role: 'user', text: 'Hava nasıl?', createdAt: 1_700_000_000_000 }],
      activeConversationId: 'hs-conv-1',
      conversations: [summary],
      settings: { autoSpeakReplies: true },
    });
    const selected = await selectHeySovraConversation(mock.connection, 'hs-conv-1');
    expect(mock.calls[1]).toEqual({
      path: 'heySovra.selectConversation',
      input: { conversationId: 'hs-conv-1', channel: 'mobile' },
    });
    expect(selected.activeConversationId).toBe('hs-conv-1');
    expect(selected.messages).toHaveLength(1);
    expect(selected.conversations).toHaveLength(1);
  });

  it('sends voice clips and rejects oversized payloads before hitting wire', async () => {
    const mock = createMockConnection();
    mock.responses.set('heySovra.processVoiceClip', {
      transcript: 'Hey Sovra test',
      wakeDetected: true,
      commandText: 'test',
      reply: {
        id: 'r1',
        role: 'assistant',
        text: 'Test tamam.',
        createdAt: 1_700_000_002_000,
        source: 'mobile',
        audioBase64: 'UklGRg==',
        audioMimeType: 'audio/wav',
      },
      audioBase64: 'UklGRg==',
      audioMimeType: 'audio/wav',
      state: { messages: [] },
    });

    const res = await sendHeySovraVoiceClip(mock.connection, {
      pcm16Base64: 'AAAA',
      mode: 'command',
      source: 'mobile',
    });
    expect(res.wakeDetected).toBe(true);
    expect(res.reply).toBe('Test tamam.');
    expect(res.audioBase64).toBe('UklGRg==');
    expect(mock.calls[0]?.options).toEqual({ timeoutMs: 30_000 });

    await expect(
      sendHeySovraVoiceClip(mock.connection, {
        pcm16Base64: 'A'.repeat(HEY_SOVRA_MAX_PCM_BASE64 + 1),
        mode: 'command',
      })
    ).rejects.toThrow();
  });

  it('subscribes to heySovra.events and unwraps EventStream delta.event', async () => {
    const mock = createMockConnection();
    const received: HeySovraEvent[] = [];
    const unsubscribe = subscribeHeySovraEvents(mock.connection, (event) => received.push(event));
    await Promise.resolve();

    mock.pushUpdate({
      delta: {
        event: {
          type: 'reply',
          channel: 'mobile',
          message: { id: 'm9', role: 'assistant', text: 'Bitti.', createdAt: 123 },
          state: { messages: [{ id: 'm9', role: 'assistant', text: 'Bitti.', createdAt: 123 }] },
        },
      },
    });
    mock.pushUpdate({
      delta: {
        event: {
          type: 'audio',
          channel: 'mobile',
          messageId: 'm9',
          audioBase64: 'UklGRg==',
          audioMimeType: 'audio/wav',
        },
      },
    });
    mock.pushUpdate({
      delta: {
        event: {
          type: 'reply',
          channel: 'desktop',
          message: { id: 'm-mac', role: 'assistant', text: 'Mac yanıtı', createdAt: 124 },
        },
      },
    });

    expect(received).toHaveLength(3);
    expect(received[0]?.type).toBe('reply');
    expect(received[0]?.channel).toBe('mobile');
    expect(received[0]?.message?.text).toBe('Bitti.');

    expect(received[1]).toEqual({
      type: 'audio',
      channel: 'mobile',
      messageId: 'm9',
      audioBase64: 'UklGRg==',
      audioMimeType: 'audio/wav',
    });

    expect(received[2]?.channel).toBe('desktop');
    expect(
      normalizeHeySovraEvent({
        type: 'audio',
        channel: 'mobile',
        announcement: true,
        announcementText: 'Ajan yanıtı hazır.',
        messageId: 'msg-ann-1',
        audioBase64: 'QUJD',
        audioMimeType: 'audio/mpeg',
      })
    ).toEqual({
      type: 'audio',
      channel: 'mobile',
      announcement: true,
      announcementText: 'Ajan yanıtı hazır.',
      messageId: 'msg-ann-1',
      audioBase64: 'QUJD',
      audioMimeType: 'audio/mpeg',
    });

    unsubscribe();
    expect(mock.isDetached()).toBe(true);
  });

  it('defaults announceTaskCompletions to true and preserves explicit boolean values', () => {
    expect(normalizeHeySovraState({}).settings.announceTaskCompletions).toBe(true);
    expect(
      normalizeHeySovraState({ settings: { announceTaskCompletions: false } }).settings
        .announceTaskCompletions
    ).toBe(false);
    expect(
      normalizeHeySovraState({ settings: { announceTaskCompletions: true } }).settings
        .announceTaskCompletions
    ).toBe(true);
  });

  it('normalizes dispatchAgents, Atlas setting, and forwards agent/model/effort/permission updates via RPC', async () => {
    const mock = createMockConnection();
    const state = normalizeHeySovraState({
      atlasAccessEnabled: false,
      dispatchProvider: 'antigravity',
      dispatchModel: 'gemini-4-neon-high',
      dispatchEffort: 'high',
      dispatchPermissionMode: 'bypass',
      dispatchAgents: [
        {
          id: 'antigravity',
          name: 'Antigravity',
          models: [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (Yüksek)' }],
          efforts: [{ id: 'high', name: 'Yüksek' }],
        },
      ],
    });
    expect(state.settings.atlasAccessEnabled).toBe(false);
    expect(state.settings.dispatchProvider).toBe('antigravity');
    expect(state.settings.dispatchModel).toBe('gemini-4-neon-high');
    expect(state.settings.dispatchEffort).toBe('high');
    expect(state.settings.dispatchPermissionMode).toBe('bypass');
    expect(state.dispatchAgents).toHaveLength(1);

    mock.responses.set('heySovra.setSettings', {
      messages: [],
      atlasAccessEnabled: true,
      dispatchProvider: 'claude',
      dispatchModel: 'claude-sonnet-5-5',
      dispatchEffort: 'medium',
      dispatchPermissionMode: 'auto',
      dispatchAgents: [],
    });
    const updated = await updateHeySovraSettings(mock.connection, {
      atlasAccessEnabled: true,
      dispatchProvider: 'claude',
      dispatchModel: 'claude-sonnet-5-5',
      dispatchEffort: 'medium',
      dispatchPermissionMode: 'auto',
    });
    expect(updated.settings.dispatchProvider).toBe('claude');
    expect(updated.settings.dispatchPermissionMode).toBe('auto');
    expect(mock.calls[0]).toEqual({
      path: 'heySovra.setSettings',
      input: {
        atlasAccessEnabled: true,
        dispatchProvider: 'claude',
        dispatchModel: 'claude-sonnet-5-5',
        dispatchEffort: 'medium',
        dispatchPermissionMode: 'auto',
        channel: 'mobile',
      },
    });
  });
});

describe('PCM16 downsampling and encoding', () => {
  it('downsamples 48kHz float audio to 16kHz Int16 and encodes little-endian base64', () => {
    const input = new Float32Array(480);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((2 * Math.PI * i) / 48);
    }
    const pcm = downsampleToPcm16(input, 48_000, 16_000);
    expect(pcm.length).toBe(160);
    const b64 = pcm16ToBase64(pcm);
    expect(b64.length).toBeGreaterThan(200);
    expect(normalizeHeySovraState(null).messages).toEqual([]);
  });
});

describe('Android native Hey Sovra bridge helpers', () => {
  it('parses native status JSON and produces readable Turkish status labels', () => {
    const status = parseHeySovraNativeStatus(
      JSON.stringify({
        supported: true,
        enabled: true,
        running: true,
        hasMicPermission: true,
        ignoringBatteryOptimizations: false,
        speakWhenLocked: true,
        state: 'listening',
        lastTranscript: 'Hey Sovra',
        lastReply: 'Dinliyorum',
        lastError: '',
      })
    );
    expect(status.supported).toBe(true);
    expect(status.running).toBe(true);
    expect(status.ignoringBatteryOptimizations).toBe(false);
    expect(describeHeySovraNativeState(status)).toContain('Dinliyor');
  });

  it('syncs paired hosts before enabling native wake service', () => {
    const syncHosts = vi.fn(() => true);
    const setEnabled = vi.fn(() =>
      JSON.stringify({
        supported: true,
        enabled: true,
        running: true,
        hasMicPermission: true,
        ignoringBatteryOptimizations: true,
        state: 'listening',
      })
    );
    vi.stubGlobal('window', {
      SovraHeySovra: {
        syncHosts,
        setEnabled,
      },
    });

    const result = setHeySovraNativeEnabled(true, [
      {
        hostId: 'mac-1',
        hostName: 'MacBook',
        addresses: ['192.168.1.50'],
        port: 4721,
        deviceId: 'dev_12345678',
        secret: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        pairedAt: 1,
      },
    ]);
    expect(syncHosts).toHaveBeenCalledTimes(1);
    expect(setEnabled).toHaveBeenCalledWith(true);
    expect(result.enabled).toBe(true);
    vi.unstubAllGlobals();
  });

  it('parses unsupported native state with a readable Turkish hint', () => {
    const status = parseHeySovraNativeStatus(
      JSON.stringify({
        supported: true,
        enabled: true,
        running: true,
        hasMicPermission: true,
        ignoringBatteryOptimizations: true,
        state: 'unsupported',
        lastError: 'Masaüstü Hey Sovra kanalını desteklemiyor',
      })
    );
    expect(status.state).toBe('unsupported');
    expect(describeHeySovraNativeState(status)).toContain('desteklemiyor');
  });

  it('consumes native pending open on live notification tap so a conversation is never opened twice', () => {
    const listeners = new Map<string, Set<(event: Event) => void>>();
    let nativePending: string | null = null;
    const consumePendingOpen = vi.fn(() => {
      const value = nativePending ?? '';
      nativePending = null;
      return value;
    });

    vi.stubGlobal('window', {
      SovraHeySovra: {
        consumePendingOpen,
      },
      addEventListener: (type: string, fn: (event: Event) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    });

    const opened: string[] = [];
    const unsub1 = subscribeHeySovraOpenIntents((intent) => {
      if (intent.conversationId) opened.push(intent.conversationId);
    });

    // Uygulama açıkken yanıt bildirimine dokunuldu: native hem pendingOpenJson yazar hem olay yayar.
    const payload = { open: true, autoStart: false, conversationId: 'conv-77', hostId: 'mac-1', token: 1 };
    nativePending = JSON.stringify(payload);
    for (const fn of listeners.get('sovra:open-hey-sovra') ?? []) {
      fn({ detail: payload } as unknown as Event);
    }

    expect(opened).toEqual(['conv-77']);
    expect(consumePendingOpen).toHaveBeenCalledTimes(2); // 1 ilk kurulumda, 1 canlı olayda
    expect(consumeHeySovraPendingOpen()).toBeNull();

    // Sohbet listesi yenilense veya bileşen yeniden kurulsa bile aynı sohbet ikinci kez açılmaz.
    unsub1();
    const unsub2 = subscribeHeySovraOpenIntents((intent) => {
      if (intent.conversationId) opened.push(intent.conversationId);
    });
    expect(opened).toEqual(['conv-77']);

    // Yeni bir bildirim (yeni token) normal şekilde tek kez açılır ve bekleyen kaydı yine tüketir.
    const nextPayload = { open: true, autoStart: false, conversationId: 'conv-88', hostId: 'mac-1', token: 2 };
    nativePending = JSON.stringify(nextPayload);
    for (const fn of listeners.get('sovra:open-hey-sovra') ?? []) {
      fn({ detail: nextPayload } as unknown as Event);
    }
    expect(opened).toEqual(['conv-77', 'conv-88']);
    expect(consumeHeySovraPendingOpen()).toBeNull();

    unsub2();
    vi.unstubAllGlobals();
  });

  it('deduplicates cold-start pending open when the queued open event arrives right after mount', () => {
    const listeners = new Map<string, Set<(event: Event) => void>>();
    const payload = { open: true, autoStart: false, conversationId: 'conv-cold', hostId: 'mac-1', token: 5 };
    let nativePending: string | null = JSON.stringify(payload);

    vi.stubGlobal('window', {
      SovraHeySovra: {
        consumePendingOpen: () => {
          const value = nativePending ?? '';
          nativePending = null;
          return value;
        },
      },
      addEventListener: (type: string, fn: (event: Event) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    });

    const opened: string[] = [];
    const unsub = subscribeHeySovraOpenIntents((intent) => {
      if (intent.conversationId) opened.push(intent.conversationId);
    });
    expect(opened).toEqual(['conv-cold']);

    // Soğuk başlangıçta kuyruğa alınmış CustomEvent sonradan ulaşsa bile çift açılış olmaz.
    for (const fn of listeners.get('sovra:open-hey-sovra') ?? []) {
      fn({ detail: payload } as unknown as Event);
    }
    expect(opened).toEqual(['conv-cold']);

    unsub();
    vi.unstubAllGlobals();
  });

  it('invokes native in-app listen controls and deduplicates dual bridge/DOM events while keeping status intact', () => {
    const listeners = new Map<string, Set<(event: Event) => void>>();
    const startInAppListen = vi.fn(() => JSON.stringify({ ok: true }));
    const stopInAppListen = vi.fn();
    const cancelInAppListen = vi.fn();

    const win: Record<string, unknown> = {
      SovraHeySovra: {
        getStatusJson: () => JSON.stringify({ supported: true, enabled: true, running: true, state: 'listening' }),
        startInAppListen,
        stopInAppListen,
        cancelInAppListen,
      },
      addEventListener: (type: string, fn: (event: Event) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    vi.stubGlobal('window', win);

    expect(isHeySovraNativeInAppListenAvailable()).toBe(true);
    expect(startHeySovraNativeInAppListen()).toEqual({ ok: true });
    stopHeySovraNativeInAppListen();
    cancelHeySovraNativeInAppListen();
    expect(startInAppListen).toHaveBeenCalledTimes(1);
    expect(stopInAppListen).toHaveBeenCalledTimes(1);
    expect(cancelInAppListen).toHaveBeenCalledTimes(1);

    const statusUpdates: unknown[] = [];
    const inAppEvents: HeySovraNativeInAppEvent[] = [];
    const unsubStatus = subscribeHeySovraNativeEvents((s) => statusUpdates.push(s));
    const unsubInApp = subscribeHeySovraNativeInAppEvents((e) => inAppEvents.push(e));

    // Native postJsEvent hem __sovraHeySovraEvent(d) hem sovra:hey-sovra(d) yayınlar.
    const emitDual = (detail: Record<string, unknown>) => {
      const cb = win['__sovraHeySovraEvent'] as ((p: unknown) => void) | undefined;
      cb?.(detail);
      for (const fn of listeners.get('sovra:hey-sovra') ?? []) {
        fn({ detail } as unknown as Event);
      }
    };

    emitDual({ type: 'inapp-started' });
    emitDual({ type: 'inapp-level', level: 0.65 });
    emitDual({ type: 'inapp-captured', pcm16Base64: 'AAAA', sampleRate: 16_000, durationMs: 1_200 });
    emitDual({ type: 'inapp-empty', message: 'Konuşma algılanamadı, tekrar dene.' });
    emitDual({ type: 'inapp-cancelled' });
    emitDual({ type: 'inapp-error', error: 'Mikrofon izni verilmedi.' });

    // inapp-* olayları status dinleyicisini tetiklememeli ve her biri tam 1 kez gelmeli.
    expect(statusUpdates).toHaveLength(0);
    expect(inAppEvents).toEqual([
      { type: 'inapp-started' },
      { type: 'inapp-level', level: 0.65 },
      { type: 'inapp-captured', pcm16Base64: 'AAAA', sampleRate: 16_000, durationMs: 1_200 },
      { type: 'inapp-empty', message: 'Konuşma algılanamadı, tekrar dene.' },
      { type: 'inapp-cancelled' },
      { type: 'inapp-error', error: 'Mikrofon izni verilmedi.' },
    ]);

    // Normal status olayı yine tek kez gelir.
    emitDual({ supported: true, enabled: true, running: true, state: 'listening' });
    expect(statusUpdates).toHaveLength(1);

    unsubInApp();
    unsubStatus();
    vi.unstubAllGlobals();
  });

  it('normalizes sessionEnded from explicit flag or end_conversation intent across RPC and events', async () => {
    const mock = createMockConnection();

    mock.responses.set('heySovra.sendMessage', {
      success: true,
      data: {
        message: {
          id: 'm-end-1',
          role: 'assistant',
          text: 'Tamamdır, konuşmayı kapattım.',
          createdAt: 1_700_000_002_000,
          intent: 'end_conversation',
        },
        state: {
          messages: [],
          conversations: [
            {
              id: 'c-1',
              title: 'kapat',
              createdAt: 1_700_000_001_000,
              updatedAt: 1_700_000_002_000,
              messageCount: 2,
              lastMessagePreview: 'Tamamdır, konuşmayı kapattım.',
            },
          ],
        },
      },
    });

    const msgRes = await sendHeySovraMessage(mock.connection, { text: 'kapat' });
    expect(msgRes.sessionEnded).toBe(true);
    expect(msgRes.message?.intent).toBe('end_conversation');

    mock.responses.set('heySovra.processVoiceClip', {
      success: true,
      data: {
        transcript: 'konuşmayı bitireyim',
        wakeDetected: false,
        commandText: 'konuşmayı bitireyim',
        sessionEnded: true,
        reply: {
          id: 'm-end-2',
          role: 'assistant',
          text: 'Tamamdır, konuşmayı kapattım.',
          createdAt: 1_700_000_003_000,
          intent: 'end_conversation',
        },
        state: { messages: [] },
      },
    });

    const voiceRes = await sendHeySovraVoiceClip(mock.connection, {
      pcm16Base64: 'A'.repeat(24),
      mode: 'command',
    });
    expect(voiceRes.sessionEnded).toBe(true);
    expect(voiceRes.reply).toBe('Tamamdır, konuşmayı kapattım.');

    const fromFlag = normalizeHeySovraEvent({
      type: 'reply',
      channel: 'mobile',
      sessionEnded: true,
      message: { id: 'm-end-3', role: 'assistant', text: 'Görüşürüz.', createdAt: 1_700_000_004_000 },
    });
    expect(fromFlag?.sessionEnded).toBe(true);

    const fromIntent = normalizeHeySovraEvent({
      type: 'reply',
      channel: 'mobile',
      message: {
        id: 'm-end-4',
        role: 'assistant',
        text: 'Tamamdır.',
        createdAt: 1_700_000_005_000,
        intent: 'end_conversation',
      },
    });
    expect(fromIntent?.sessionEnded).toBe(true);

    const normal = normalizeHeySovraEvent({
      type: 'reply',
      channel: 'mobile',
      message: {
        id: 'm-chat',
        role: 'assistant',
        text: 'Devam edelim.',
        createdAt: 1_700_000_006_000,
        intent: 'chat',
      },
    });
    expect(normal?.sessionEnded).toBeUndefined();
  });
});
