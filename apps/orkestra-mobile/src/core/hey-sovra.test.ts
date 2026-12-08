import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearHeySovraHistory,
  consumeHeySovraPendingOpen,
  describeHeySovraNativeState,
  downsampleToPcm16,
  fetchHeySovraState,
  HEY_SOVRA_EVENTS_TOPIC,
  HEY_SOVRA_MAX_PCM_BASE64,
  normalizeHeySovraState,
  parseHeySovraNativeStatus,
  pcm16ToBase64,
  sendHeySovraMessage,
  sendHeySovraVoiceClip,
  setHeySovraNativeEnabled,
  subscribeHeySovraEvents,
  subscribeHeySovraOpenIntents,
  updateHeySovraSettings,
  type HeySovraConnection,
  type HeySovraEvent,
} from './hey-sovra';

afterEach(() => {
  if (typeof window !== 'undefined') {
    delete window.SovraHeySovra;
  }
});

function createMockConnection() {
  const calls: Array<{ path: string; input: unknown }> = [];
  let attachedPush: ((update: { delta?: unknown }) => void) | null = null;
  let detached = false;
  const responses = new Map<string, unknown>();

  const connection: HeySovraConnection = {
    async call(path, input) {
      calls.push({ path, input });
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
    });

    mock.responses.set('heySovra.clearHistory', { messages: [], settings: {} });
    const cleared = await clearHeySovraHistory(mock.connection);
    expect(cleared.messages).toHaveLength(0);

    mock.responses.set('heySovra.setSettings', {
      messages: [],
      settings: { autoSpeakReplies: false },
    });
    const updated = await updateHeySovraSettings(mock.connection, { autoSpeakReplies: false });
    expect(updated.settings.autoSpeakReplies).toBe(false);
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
          message: { id: 'm9', role: 'assistant', text: 'Bitti.', createdAt: 123 },
          state: { messages: [{ id: 'm9', role: 'assistant', text: 'Bitti.', createdAt: 123 }] },
        },
      },
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe('reply');
    expect(received[0]?.message?.text).toBe('Bitti.');

    unsubscribe();
    expect(mock.isDetached()).toBe(true);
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
});
