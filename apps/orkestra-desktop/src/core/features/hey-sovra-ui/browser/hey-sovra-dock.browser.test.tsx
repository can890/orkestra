import '@orkestra/ui/style.css';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { HeySovraDock } from './hey-sovra-dock';
import {
  createFreeDockPosition,
  HEY_SOVRA_ORB_SIZE,
  HEY_SOVRA_SNAP_TRANSITION,
  HEY_SOVRA_TOP_SAFE_MARGIN,
  resolveDockAnchorCenter,
} from './hey-sovra-orb';
import {
  HeySovraAudioPlayer,
  type AudioElementLike,
  type HeySovraVoiceRecorder,
  type VoiceRecorderOptions,
} from './hey-sovra-voice';
import {
  DEFAULT_HEY_SOVRA_STATE,
  type HeySovraAttachment,
  type HeySovraChannel,
  type HeySovraContextCaptureOutput,
  type HeySovraConversationSummary,
  type HeySovraEvent,
  type HeySovraMessage,
  type HeySovraProcessVoiceClipInput,
  type HeySovraResolveAgentPermissionInput,
  type HeySovraResolveConfirmationInput,
  type HeySovraSendMessageInput,
  type HeySovraSetSettingsInput,
  type HeySovraState,
} from './types';

const navigateSpy = vi.fn();

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: navigateSpy }),
}));

let currentState: HeySovraState = { ...DEFAULT_HEY_SOVRA_STATE };
let eventListeners: Array<(event: HeySovraEvent) => void> = [];

const getStateSpy = vi.fn(async (_input?: { channel?: HeySovraChannel }) => currentState);
const sendMessageSpy = vi.fn(async (input: HeySovraSendMessageInput) => {
  const userMessage: HeySovraMessage = {
    id: `u-${Date.now()}`,
    role: 'user',
    text: input.text,
    createdAt: Date.now(),
    source: input.source,
  };
  const assistantMessage: HeySovraMessage = {
    id: `a-${Date.now()}`,
    role: 'assistant',
    text: `Hazırım! "${input.text}" için yanıt veriyorum.`,
    createdAt: Date.now() + 1,
    source: 'desktop',
    intent: 'chat',
  };
  currentState = {
    ...currentState,
    busy: false,
    listeningState: 'idle',
    messages: [...currentState.messages, userMessage, assistantMessage],
  };
  return { message: assistantMessage, state: currentState };
});

const processVoiceClipSpy = vi.fn(async (_input?: HeySovraProcessVoiceClipInput) => ({
  transcript: 'Selam Sovra',
  wakeDetected: false,
  commandText: 'Selam Sovra',
  state: currentState,
}));

const clearHistorySpy = vi.fn(async (_input?: { channel?: HeySovraChannel }) => {
  currentState = {
    ...currentState,
    activeConversationId: undefined,
    conversations: [],
    messages: [],
  };
  return currentState;
});

const newConversationSpy = vi.fn(async (_input?: { channel?: HeySovraChannel }) => {
  currentState = {
    ...currentState,
    activeConversationId: 'conv-fresh',
    messages: [],
  };
  return currentState;
});

const selectConversationSpy = vi.fn(
  async (input: { conversationId: string; channel?: HeySovraChannel }) => {
    currentState = {
      ...currentState,
      activeConversationId: input.conversationId,
      messages: [
        {
          id: `restored-${input.conversationId}`,
          role: 'assistant',
          text: `Seçilen konuşma yüklendi: ${input.conversationId}`,
          createdAt: Date.now(),
          source: 'desktop',
        },
      ],
    };
    return currentState;
  }
);

const cancelListenSpy = vi.fn(async (_input?: { channel?: HeySovraChannel }) => {
  currentState = { ...currentState, listeningState: 'idle' };
  return currentState;
});

const suppressDaemonSpy = vi.fn(async () => ({ ok: true }));

const setSettingsSpy = vi.fn(async (patch: HeySovraSetSettingsInput) => {
  currentState = {
    ...currentState,
    wakeWordEnabled: patch.wakeWordEnabled ?? currentState.wakeWordEnabled,
    autoSpeakReplies: patch.autoSpeakReplies ?? currentState.autoSpeakReplies,
    announceTaskCompletions: patch.announceTaskCompletions ?? currentState.announceTaskCompletions,
    taskAnnouncementMode: patch.taskAnnouncementMode ?? currentState.taskAnnouncementMode,
    taskAnnouncementScope: patch.taskAnnouncementScope ?? currentState.taskAnnouncementScope,
    atlasAccessEnabled: patch.atlasAccessEnabled ?? currentState.atlasAccessEnabled,
    dispatchProvider:
      patch.dispatchProvider !== undefined ? patch.dispatchProvider : currentState.dispatchProvider,
    dispatchModel:
      patch.dispatchModel !== undefined ? patch.dispatchModel : currentState.dispatchModel,
    dispatchEffort:
      patch.dispatchEffort !== undefined ? patch.dispatchEffort : currentState.dispatchEffort,
    dispatchPermissionMode:
      patch.dispatchPermissionMode !== undefined
        ? patch.dispatchPermissionMode
        : currentState.dispatchPermissionMode,
    backgroundDaemonInstalled:
      patch.installBackgroundDaemon ?? currentState.backgroundDaemonInstalled,
    backgroundDaemonRunning: patch.installBackgroundDaemon ?? currentState.backgroundDaemonRunning,
    mediaDuckOnWake:
      patch.mediaDuckOnWake !== undefined ? patch.mediaDuckOnWake : currentState.mediaDuckOnWake,
    autoRelistenOnClarify:
      patch.autoRelistenOnClarify !== undefined
        ? patch.autoRelistenOnClarify
        : currentState.autoRelistenOnClarify,
    streamingTtsEnabled:
      patch.streamingTtsEnabled !== undefined
        ? patch.streamingTtsEnabled
        : currentState.streamingTtsEnabled,
    modelId: patch.modelId ?? currentState.modelId,
  };
  return currentState;
});

const triggerWakeSpy = vi.fn(async () => currentState);
const resolveConfirmationSpy = vi.fn(async (_input: HeySovraResolveConfirmationInput) => {
  currentState = { ...currentState, pendingConfirmation: null, busy: false };
  return currentState;
});
const resolveAgentPermissionSpy = vi.fn(async (input: HeySovraResolveAgentPermissionInput) => {
  currentState = {
    ...currentState,
    pendingPermissions: (currentState.pendingPermissions ?? []).filter(
      (item) => item.requestId !== input.requestId
    ),
  };
  return currentState;
});
const captureScreenContextSpy = vi.fn(
  async (): Promise<HeySovraContextCaptureOutput> => ({
    ok: true,
    attachment: {
      kind: 'screenshot',
      mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgo=',
      label: 'Ekran görüntüsü',
    },
  })
);
const readClipboardContextSpy = vi.fn(
  async (): Promise<HeySovraContextCaptureOutput> => ({
    ok: true,
    attachment: {
      kind: 'clipboard',
      mimeType: 'text/plain',
      text: 'git status -sb',
    },
  })
);

const transcribePartialSpy = vi.fn(async () => ({ text: 'Atlas açık konulara bak' }));

const subscribeSpy = vi.fn(
  async (_key: undefined, observer: { onEvent: (event: HeySovraEvent) => void }) => {
    eventListeners.push(observer.onEvent);
    return () => {
      eventListeners = eventListeners.filter((listener) => listener !== observer.onEvent);
    };
  }
);

vi.mock('./heySovra-client', () => ({
  getHeySovraClient: async () => ({
    getState: getStateSpy,
    sendMessage: sendMessageSpy,
    processVoiceClip: processVoiceClipSpy,
    transcribePartial: transcribePartialSpy,
    clearHistory: clearHistorySpy,
    newConversation: newConversationSpy,
    selectConversation: selectConversationSpy,
    cancelListen: cancelListenSpy,
    suppressDaemon: suppressDaemonSpy,
    setSettings: setSettingsSpy,
    triggerWake: triggerWakeSpy,
    resolveConfirmation: resolveConfirmationSpy,
    resolveAgentPermission: resolveAgentPermissionSpy,
    captureScreenContext: captureScreenContextSpy,
    readClipboardContext: readClipboardContextSpy,
    events: { subscribe: subscribeSpy },
  }),
}));

class FakeAudio implements AudioElementLike {
  src = '';
  onended: ((event: Event) => void) | null = null;
  onerror: ((event: Event | string) => void) | null = null;
  play = vi.fn(async () => {});
  pause = vi.fn(() => {});
}

beforeEach(() => {
  try {
    window.localStorage.removeItem('hey-sovra-dock-position-v2');
  } catch {
    // Yoksay
  }
  currentState = {
    ...DEFAULT_HEY_SOVRA_STATE,
    activeConversationId: undefined,
    conversations: [],
    messages: [],
  };
  eventListeners = [];
  navigateSpy.mockClear();
  getStateSpy.mockClear();
  sendMessageSpy.mockClear();
  processVoiceClipSpy.mockClear();
  clearHistorySpy.mockClear();
  newConversationSpy.mockClear();
  selectConversationSpy.mockClear();
  cancelListenSpy.mockClear();
  suppressDaemonSpy.mockClear();
  setSettingsSpy.mockClear();
  triggerWakeSpy.mockClear();
  resolveConfirmationSpy.mockClear();
  resolveAgentPermissionSpy.mockClear();
  captureScreenContextSpy.mockClear();
  readClipboardContextSpy.mockClear();
  subscribeSpy.mockClear();
});

describe('HeySovraDock — yüzen mini küre ve kompakt sohbet paneli', () => {
  it('mini küreye tıklayınca paneli açıp kapatır', async () => {
    const screen = await render(<HeySovraDock />);

    const orb = screen.getByTestId('hey-sovra-orb');
    await expect.element(orb).toBeVisible();
    expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();

    await orb.click();
    await expect.element(screen.getByTestId('hey-sovra-panel')).toBeVisible();

    await screen.getByRole('button', { name: 'Paneli kapat' }).click();
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();
    });
  });

  it('metin mesajı gönderir ve asistan yanıtını gösterir', async () => {
    const screen = await render(<HeySovraDock defaultOpen />);

    const input = screen.getByRole('textbox', { name: 'Hey Sovra mesaj kutusu' });
    await input.fill('Bugün hava nasıl?');
    await screen.getByTestId('hey-sovra-send-button').click();

    await vi.waitFor(() => {
      expect(sendMessageSpy).toHaveBeenCalledWith({
        text: 'Bugün hava nasıl?',
        source: 'desktop',
        includeAudio: true,
      });
      expect(screen.container.textContent).toContain('Bugün hava nasıl?');
      expect(screen.container.textContent).toContain('Hazırım! "Bugün hava nasıl?" için yanıt veriyorum.');
    });
  });

  it('dispatchedTask kartını gösterir ve Sohbete Git tıklamasında göreve geçer', async () => {
    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      messages: [
        {
          id: 'm-task-1',
          role: 'assistant',
          text: 'Sovra projesinde yeni görevi başlattım.',
          createdAt: Date.now(),
          source: 'desktop',
          intent: 'dispatch_project_task',
          dispatchedTask: {
            projectId: 'proj-orkestra',
            projectName: 'Orkestra-ana',
            taskId: 'task-42',
            conversationId: 'conv-42',
            taskTitle: 'Mini sohbet paneli ekle',
            agentPrompt: 'Sağ alt köşede yüzen Hey Sovra mini panelini kur.',
            provider: 'claude',
          },
        },
      ],
    };

    const screen = await render(<HeySovraDock defaultOpen />);

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Orkestra-ana');
      expect(screen.container.textContent).toContain('Mini sohbet paneli ekle');
    });

    await screen.getByRole('button', { name: 'Sohbete Git' }).click();

    expect(navigateSpy).toHaveBeenCalledTimes(1);
    const navArg = navigateSpy.mock.calls[0]?.[0] as {
      viewId: string;
      params: { projectId: string; taskId: string };
    };
    expect(navArg.viewId).toBe('task');
    expect(navArg.params).toEqual({
      projectId: 'proj-orkestra',
      taskId: 'task-42',
    });
  });

  it('wake olayı geldiğinde paneli otomatik açar ve autoListen açıksa mikrofonu başlatır', async () => {
    const startRecorderSpy = vi.fn(async () => true);
    const fakeRecorder = {
      isRecording: false,
      start: startRecorderSpy,
      stop: vi.fn(),
      cancel: vi.fn(),
    } as unknown as HeySovraVoiceRecorder;

    const screen = await render(<HeySovraDock voiceRecorder={fakeRecorder} />);

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();

    const wakeState: HeySovraState = {
      ...currentState,
      listeningState: 'wake-detected',
      lastWakeAt: Date.now(),
    };
    eventListeners[0]?.({
      type: 'wake',
      state: wakeState,
      wakeSource: 'wake-mac',
      autoListen: true,
    });

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).not.toBeNull();
      expect(startRecorderSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('arka planda Hey Sovra anahtarı setSettings çağırır ve aktif rozeti gösterir', async () => {
    const screen = await render(<HeySovraDock defaultOpen />);

    const wakeSwitch = screen.getByRole('switch', { name: 'Arka planda Hey Sovra' });
    await expect.element(wakeSwitch).toHaveAttribute('aria-checked', 'false');

    await wakeSwitch.click();

    await vi.waitFor(() => {
      expect(setSettingsSpy).toHaveBeenCalledWith({
        wakeWordEnabled: true,
        installBackgroundDaemon: true,
        channel: 'desktop',
      });
      expect(screen.container.textContent).toContain('Aktif');
      expect(screen.container.querySelector('[data-testid="hey-sovra-wake-dot"]')).not.toBeNull();
    });
  });

  it('sesli yanıt gelince otomatik oynatır', async () => {
    const fakeAudio = new FakeAudio();
    const audioPlayer = new HeySovraAudioPlayer({
      createAudio: () => fakeAudio,
      createObjectURL: () => 'blob:hey-sovra-test',
      revokeObjectURL: vi.fn(),
    });

    const screen = await render(<HeySovraDock defaultOpen audioPlayer={audioPlayer} />);

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    const replyMessage: HeySovraMessage = {
      id: 'reply-audio-1',
      role: 'assistant',
      text: 'Sesli yanıt hazır.',
      createdAt: Date.now(),
      source: 'desktop',
      audioBase64: btoa('fake-wav'),
      audioMimeType: 'audio/wav',
    };

    eventListeners[0]?.({
      type: 'reply',
      channel: 'desktop',
      message: replyMessage,
      state: {
        ...currentState,
        messages: [replyMessage],
      },
    });

    await vi.waitFor(() => {
      expect(fakeAudio.play).toHaveBeenCalledTimes(1);
      expect(screen.container.textContent).toContain('Sesli yanıt hazır.');
    });
  });

  it('channel: mobile olaylarını tamamen yoksayar (panel açmaz, orb değiştirmez, ses çalmaz)', async () => {
    const fakeAudio = new FakeAudio();
    const audioPlayer = new HeySovraAudioPlayer({
      createAudio: () => fakeAudio,
      createObjectURL: () => 'blob:hey-sovra-mobile-ignored',
      revokeObjectURL: vi.fn(),
    });
    const startRecorderSpy = vi.fn(async () => true);
    const fakeRecorder = {
      isRecording: false,
      start: startRecorderSpy,
      stop: vi.fn(),
      cancel: vi.fn(),
    } as unknown as HeySovraVoiceRecorder;

    const screen = await render(
      <HeySovraDock audioPlayer={audioPlayer} voiceRecorder={fakeRecorder} />
    );

    await vi.waitFor(() => {
      expect(getStateSpy).toHaveBeenCalledWith({ channel: 'desktop' });
      expect(eventListeners.length).toBe(1);
    });

    const mobileMessage: HeySovraMessage = {
      id: 'mobile-msg-1',
      role: 'assistant',
      text: 'Telefon yanıtı masaüstüne sızmamalı.',
      createdAt: Date.now(),
      source: 'mobile',
      audioBase64: btoa('mobile-wav'),
      audioMimeType: 'audio/wav',
    };

    eventListeners[0]?.({
      type: 'wake',
      channel: 'mobile',
      autoListen: true,
      wakeSource: 'wake-mobile',
      state: {
        ...currentState,
        channel: 'mobile',
        listeningState: 'listening',
      },
    });

    eventListeners[0]?.({
      type: 'reply',
      channel: 'mobile',
      message: mobileMessage,
      state: {
        ...currentState,
        channel: 'mobile',
        messages: [mobileMessage],
      },
    });

    eventListeners[0]?.({
      type: 'audio',
      channel: 'mobile',
      messageId: mobileMessage.id,
      audioBase64: btoa('mobile-wav-delayed'),
      audioMimeType: 'audio/wav',
      state: {
        ...currentState,
        channel: 'mobile',
        messages: [mobileMessage],
      },
    });

    expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();
    expect(screen.container.textContent).not.toContain('Dinliyor…');
    expect(screen.container.textContent).not.toContain('Telefon yanıtı masaüstüne sızmamalı.');
    expect(startRecorderSpy).not.toHaveBeenCalled();
    expect(fakeAudio.play).not.toHaveBeenCalled();
  });

  it('gecikmeli desktop audio olayında mesaja sesi bağlar, Tekrar Dinle gösterir ve otomatik oynatır', async () => {
    const fakeAudio = new FakeAudio();
    const audioPlayer = new HeySovraAudioPlayer({
      createAudio: () => fakeAudio,
      createObjectURL: () => 'blob:hey-sovra-delayed-audio',
      revokeObjectURL: vi.fn(),
    });

    const screen = await render(<HeySovraDock defaultOpen audioPlayer={audioPlayer} />);

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    const replyMessage: HeySovraMessage = {
      id: 'reply-delayed-1',
      role: 'assistant',
      text: 'Metin anında geldi.',
      createdAt: Date.now(),
      source: 'desktop',
    };

    eventListeners[0]?.({
      type: 'reply',
      channel: 'desktop',
      message: replyMessage,
      state: {
        ...currentState,
        messages: [replyMessage],
      },
    });

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Metin anında geldi.');
    });
    expect(fakeAudio.play).not.toHaveBeenCalled();

    eventListeners[0]?.({
      type: 'audio',
      channel: 'desktop',
      messageId: 'reply-delayed-1',
      audioBase64: btoa('pocket-tts-wav'),
      audioMimeType: 'audio/wav',
      state: {
        ...currentState,
        messages: [replyMessage],
      },
    });

    await vi.waitFor(() => {
      expect(fakeAudio.play).toHaveBeenCalledTimes(1);
      expect(screen.container.textContent).toContain('Durdur');
    });

    fakeAudio.onended?.(new Event('ended'));

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Tekrar Dinle');
    });
  });

  it('daemonCapturing: true wake olayında ikinci getUserMedia açmaz, panelde ve kürede dinleme göstergesini açar', async () => {
    const startRecorderSpy = vi.fn(async () => true);
    const fakeRecorder = {
      isRecording: false,
      start: startRecorderSpy,
      stop: vi.fn(),
      cancel: vi.fn(),
    } as unknown as HeySovraVoiceRecorder;

    const screen = await render(<HeySovraDock voiceRecorder={fakeRecorder} />);

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    eventListeners[0]?.({
      type: 'wake',
      channel: 'desktop',
      wakeSource: 'wake-mac',
      autoListen: true,
      daemonCapturing: true,
      state: {
        ...currentState,
        listeningState: 'listening',
        lastWakeAt: Date.now(),
      },
    });

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).not.toBeNull();
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-listening-banner"]')
      ).not.toBeNull();
      expect(screen.container.textContent).toContain('Dinliyorum… konuşabilirsin');
      expect(screen.container.textContent).toContain('Dinliyor…');
    });

    expect(startRecorderSpy).not.toHaveBeenCalled();

    await screen.getByTestId('hey-sovra-mic-button').click();

    await vi.waitFor(() => {
      expect(cancelListenSpy).toHaveBeenCalledWith({ channel: 'desktop' });
      expect(screen.container.textContent).not.toContain('Dinliyor…');
    });
  });

  it('kaydedici iptal veya hata verdiğinde cancelListen({ channel: desktop }) çağırır ve takılı kalmaz', async () => {
    const captured: { current: VoiceRecorderOptions | null } = { current: null };
    const startRecorderSpy = vi.fn(async (options: VoiceRecorderOptions) => {
      captured.current = options;
      return true;
    });
    const fakeRecorder = {
      isRecording: false,
      start: startRecorderSpy,
      stop: vi.fn(),
      cancel: vi.fn(),
    } as unknown as HeySovraVoiceRecorder;

    const screen = await render(<HeySovraDock defaultOpen voiceRecorder={fakeRecorder} />);

    await screen.getByTestId('hey-sovra-mic-button').click();
    await vi.waitFor(() => {
      expect(startRecorderSpy).toHaveBeenCalledTimes(1);
    });

    captured.current?.onCancel?.();

    await vi.waitFor(() => {
      expect(cancelListenSpy).toHaveBeenCalledWith({ channel: 'desktop' });
    });

    cancelListenSpy.mockClear();

    startRecorderSpy.mockImplementationOnce(async (options: VoiceRecorderOptions) => {
      options.onError?.('Mikrofon izni verilmedi.');
      return false;
    });

    await screen.getByTestId('hey-sovra-mic-button').click();

    await vi.waitFor(() => {
      expect(cancelListenSpy).toHaveBeenCalledTimes(1);
      expect(cancelListenSpy).toHaveBeenCalledWith({ channel: 'desktop' });
      expect(screen.container.textContent).toContain('Mikrofon izni verilmedi.');
    });
  });

  it('processVoiceClip boş transcript döndüğünde nazik uyarı gösterir ve idle durumuna döner', async () => {
    const captured: { current: VoiceRecorderOptions | null } = { current: null };
    const fakeRecorder = {
      isRecording: false,
      start: vi.fn(async (options: VoiceRecorderOptions) => {
        captured.current = options;
        return true;
      }),
      stop: vi.fn(),
      cancel: vi.fn(),
    } as unknown as HeySovraVoiceRecorder;

    processVoiceClipSpy.mockResolvedValueOnce({
      transcript: '   ',
      wakeDetected: false,
      commandText: '',
      state: {
        ...currentState,
        listeningState: 'listening',
        busy: false,
      },
    });

    const screen = await render(<HeySovraDock defaultOpen voiceRecorder={fakeRecorder} />);

    await screen.getByTestId('hey-sovra-mic-button').click();
    await vi.waitFor(() => {
      expect(captured.current).not.toBeNull();
    });

    captured.current?.onComplete({
      pcm16Base64: btoa('silent'),
      sampleRate: 16_000,
      durationMs: 1_000,
      hadSpeech: true,
      reason: 'manual',
    });

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Ses duyulmadı, tekrar deneyebilirsin.');
      expect(screen.container.textContent).not.toContain('Dinliyor…');
    });
  });

  it('konuşmayı yenile tuşuna basınca newConversation({ channel: desktop }) çağırır ve geçmiş görünümünü kapatır', async () => {
    const now = Date.now();
    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      activeConversationId: 'conv-1',
      conversations: [
        {
          id: 'conv-1',
          title: 'Hava durumu sohbeti',
          createdAt: now - 5 * 60_000,
          updatedAt: now - 5 * 60_000,
          messageCount: 2,
          lastMessagePreview: 'İstanbul bugün güneşli görünüyor.',
        },
      ],
      messages: [
        {
          id: 'msg-old-1',
          role: 'user',
          text: 'Eski konuşmadaki mesaj',
          createdAt: now - 5 * 60_000,
          source: 'desktop',
        },
      ],
    };

    const screen = await render(<HeySovraDock defaultOpen />);

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Eski konuşmadaki mesaj');
    });

    await screen.getByTestId('hey-sovra-history-button').click();
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-history-view"]')).not.toBeNull();
    });

    await screen.getByTestId('hey-sovra-new-chat-button').click();

    await vi.waitFor(() => {
      expect(newConversationSpy).toHaveBeenCalledWith({ channel: 'desktop' });
      expect(screen.container.querySelector('[data-testid="hey-sovra-history-view"]')).toBeNull();
      expect(screen.container.textContent).toContain('Selam! Bir şeye hemen bakalım mı?');
      expect(screen.container.textContent).not.toContain('Eski konuşmadaki mesaj');
    });
  });

  it('geçmiş paneli son 24 saat konuşmalarını, otomatik sıfırlama notunu gösterir, konuşma seçer ve tümünü temizler', async () => {
    const now = Date.now();
    const pastConversations: HeySovraConversationSummary[] = [
      {
        id: 'conv-recent',
        title: 'Proje durum özeti',
        createdAt: now - 5 * 60_000,
        updatedAt: now - 5 * 60_000,
        messageCount: 4,
        lastMessagePreview: 'Orkestra üzerinde 2 aktif görev var.',
      },
      {
        id: 'conv-earlier',
        title: 'Kısa hatırlatma',
        createdAt: now - 2 * 60 * 60_000,
        updatedAt: now - 2 * 60 * 60_000,
        messageCount: 2,
        lastMessagePreview: 'Akşam 7 toplantısını not aldım.',
      },
    ];

    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      activeConversationId: 'conv-recent',
      conversations: pastConversations,
      messages: [
        {
          id: 'm-active-1',
          role: 'assistant',
          text: 'Aktif konuşma mesajı.',
          createdAt: now - 5 * 60_000,
          source: 'desktop',
        },
      ],
    };

    const screen = await render(<HeySovraDock defaultOpen />);

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-history-badge"]')?.textContent).toBe('2');
    });

    await screen.getByTestId('hey-sovra-history-button').click();

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Son 24 saat · 24 saat sonra otomatik sıfırlanır');
      expect(screen.container.textContent).toContain('Proje durum özeti');
      expect(screen.container.textContent).toContain('5 dk önce');
      expect(screen.container.textContent).toContain('Kısa hatırlatma');
      expect(screen.container.textContent).toContain('2 sa önce');
      expect(screen.container.textContent).toContain('Akşam 7 toplantısını not aldım.');
    });

    const activeRow = screen.container.querySelector('[data-testid="hey-sovra-history-item-conv-recent"]');
    expect(activeRow?.getAttribute('aria-current')).toBe('true');

    await screen.getByTestId('hey-sovra-history-item-conv-earlier').click();

    await vi.waitFor(() => {
      expect(selectConversationSpy).toHaveBeenCalledWith({
        conversationId: 'conv-earlier',
        channel: 'desktop',
      });
      expect(screen.container.querySelector('[data-testid="hey-sovra-history-view"]')).toBeNull();
      expect(screen.container.textContent).toContain('Seçilen konuşma yüklendi: conv-earlier');
    });

    await screen.getByTestId('hey-sovra-history-button').click();
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-history-view"]')).not.toBeNull();
    });

    await screen.getByRole('button', { name: 'Tümünü temizle' }).click();

    await vi.waitFor(() => {
      expect(clearHistorySpy).toHaveBeenCalledWith({ channel: 'desktop' });
      expect(screen.container.querySelector('[data-testid="hey-sovra-history-view"]')).toBeNull();
      expect(screen.container.querySelector('[data-testid="hey-sovra-history-badge"]')).toBeNull();
    });

    await screen.getByTestId('hey-sovra-history-button').click();
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Son 24 saatte kayıtlı konuşma yok');
    });
  });

  it('gerçek Sovra logosunu render eder, boşta kenara gizlenmeden %100 görünür ve hover ile yer değiştirmeden açılır', async () => {
    const screen = await render(<HeySovraDock />);

    const dockEl = screen.container.querySelector(
      '[data-testid="hey-sovra-orb-dock"]'
    ) as HTMLDivElement | null;
    const orb = screen.getByTestId('hey-sovra-orb');
    const orbEl = orb.element() as HTMLButtonElement;
    await expect.element(orb).toBeVisible();
    await expect.element(orb).toHaveAttribute('data-dock-edge', 'right');
    await expect.element(orb).toHaveAttribute('data-peek-state', 'visible');

    // Başlık çubuğuyla çakışmaması için no-drag ve z-50 garantili olmalı.
    expect(dockEl?.className).toContain('z-50');
    expect(dockEl?.className).toContain('hey-sovra-no-drag');
    expect(orbEl.className).toContain('hey-sovra-no-drag');

    const beforeRect = orbEl.getBoundingClientRect();
    expect(beforeRect.left).toBeGreaterThanOrEqual(11);
    expect(beforeRect.right).toBeLessThanOrEqual(window.innerWidth - 11);
    expect(beforeRect.top).toBeGreaterThanOrEqual(HEY_SOVRA_TOP_SAFE_MARGIN - 1);

    const orbLogo = screen.container.querySelector(
      '[data-testid="hey-sovra-orb"] img[data-testid="hey-sovra-logo"]'
    ) as HTMLImageElement | null;
    expect(orbLogo).not.toBeNull();
    expect(orbLogo?.getAttribute('src')?.length ?? 0).toBeGreaterThan(0);

    await orb.hover();

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-orb"]')?.getAttribute('data-peek-state')
      ).toBe('expanded');
      expect(screen.container.textContent).toContain('Hey Sovra');
    });

    // Hover'da sağ kenar sabit kalmalı (fare hedefi kaçmamalı).
    const afterHoverRect = orbEl.getBoundingClientRect();
    expect(Math.abs(afterHoverRect.right - beforeRect.right)).toBeLessThanOrEqual(2);

    await orb.click();
    await vi.waitFor(() => {
      const panelLogo = screen.container.querySelector(
        '[data-testid="hey-sovra-panel"] img[data-testid="hey-sovra-logo"]'
      ) as HTMLImageElement | null;
      expect(panelLogo).not.toBeNull();
      expect(panelLogo?.getAttribute('src')?.length ?? 0).toBeGreaterThan(0);
    });
  });

  it('ekranın herhangi bir yerine sürüklenince bırakıldığı yerde kalır, üst başlık çubuğunun altına kelepçelenir ve paneli sınırlar içinde açar', async () => {
    const screen = await render(<HeySovraDock />);

    const dockEl = screen.container.querySelector(
      '[data-testid="hey-sovra-orb-dock"]'
    ) as HTMLDivElement | null;
    const orbEl = screen.container.querySelector(
      '[data-testid="hey-sovra-orb"]'
    ) as HTMLButtonElement | null;
    expect(dockEl).not.toBeNull();
    expect(orbEl).not.toBeNull();

    const rect = orbEl!.getBoundingClientRect();
    const startX = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;
    const freeX = Math.round(window.innerWidth * 0.34);
    const freeY = Math.round(window.innerHeight * 0.42);

    orbEl!.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: startX,
        clientY: startY,
      })
    );
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: freeX,
        clientY: freeY,
      })
    );
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: freeX,
        clientY: freeY,
      })
    );

    const viewport = {
      width: Math.max(320, window.innerWidth),
      height: Math.max(320, window.innerHeight),
    };
    const expectedPos = createFreeDockPosition(freeX, freeY, viewport);
    const expectedCenter = resolveDockAnchorCenter(expectedPos, viewport);
    const half = HEY_SOVRA_ORB_SIZE / 2;

    await vi.waitFor(() => {
      const match = dockEl!.style.transform.match(
        /^translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)$/
      );
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBeCloseTo(expectedCenter.x - half, 1);
      expect(Number(match![2])).toBeCloseTo(expectedCenter.y - half, 1);
    });

    const saved = window.localStorage.getItem('hey-sovra-dock-position-v2');
    expect(saved).not.toBeNull();
    const parsedSaved = JSON.parse(saved!) as {
      edge: string;
      xRatio?: number;
      yRatio?: number;
    };
    expect(parsedSaved.xRatio).toBeCloseTo(expectedPos.xRatio!, 2);
    expect(parsedSaved.yRatio).toBeCloseTo(expectedPos.yRatio!, 2);

    // Üst başlık çubuğunun içine (clientY = 4) sürüklemeye çalışınca top >= 52px altında kalmalı.
    orbEl!.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 2,
        clientX: expectedCenter.x,
        clientY: expectedCenter.y,
      })
    );
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        button: 0,
        pointerId: 2,
        clientX: Math.round(window.innerWidth * 0.5),
        clientY: 4,
      })
    );
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 2,
        clientX: Math.round(window.innerWidth * 0.5),
        clientY: 4,
      })
    );

    await vi.waitFor(() => {
      const topMatch = dockEl!.style.transform.match(
        /^translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)$/
      );
      expect(topMatch).not.toBeNull();
      expect(Number(topMatch![2])).toBeGreaterThanOrEqual(HEY_SOVRA_TOP_SAFE_MARGIN);
    });

    await screen.getByTestId('hey-sovra-orb').click();
    await vi.waitFor(() => {
      const panel = screen.container.querySelector(
        '[data-testid="hey-sovra-panel"]'
      ) as HTMLElement | null;
      expect(panel).not.toBeNull();
      const panelRect = panel!.getBoundingClientRect();
      expect(panelRect.left).toBeGreaterThanOrEqual(15);
      expect(panelRect.right).toBeLessThanOrEqual(window.innerWidth - 15);
      expect(panelRect.top).toBeGreaterThanOrEqual(HEY_SOVRA_TOP_SAFE_MARGIN - 1);
      expect(panelRect.bottom).toBeLessThanOrEqual(window.innerHeight - 15);
    });
  });

  it('hızlı hareketlerde aynı kareye fazladan konum yazmaz ve bırakma noktasını korur', async () => {
    const screen = await render(<HeySovraDock />);
    const orb = screen.container.querySelector<HTMLButtonElement>('[data-testid="hey-sovra-orb"]')!;
    const dock = screen.container.querySelector<HTMLElement>('[data-testid="hey-sovra-orb-dock"]')!;
    const send = (type: string, x: number) =>
      orb.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 24,
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: 140,
          buttons: 1,
        })
      );
    send('pointerdown', 60);
    send('pointermove', 85);
    const changes = new MutationObserver(() => {});
    changes.observe(dock, { attributes: true, attributeFilter: ['style'] });
    for (let i = 0; i < 120; i++) send('pointermove', 90 + i);
    const writes = changes.takeRecords().length;
    changes.disconnect();
    send('pointerup', 215);
    await new Promise<void>((done) => requestAnimationFrame(() => done()));
    expect(writes).toBeLessThanOrEqual(1);
    expect(dock.style.transform).toMatch(/^translate3d\(191px,\s*116px,/);
    expect(dock.dataset.dragging).toBe('false');
  });

  it('sürükleme sırasında ara pointermove adımlarında anında fare koordinatına taşınır ve bırakınca serbest konumda oturur', async () => {
    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      wakeWordEnabled: true,
      backgroundDaemonRunning: true,
    };

    const screen = await render(<HeySovraDock />);

    const dockEl = screen.container.querySelector(
      '[data-testid="hey-sovra-orb-dock"]'
    ) as HTMLDivElement | null;
    const orbEl = screen.container.querySelector(
      '[data-testid="hey-sovra-orb"]'
    ) as HTMLButtonElement | null;
    expect(dockEl).not.toBeNull();
    expect(orbEl).not.toBeNull();

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-wake-dot"]')).not.toBeNull();
    });

    const half = HEY_SOVRA_ORB_SIZE / 2;
    const rect = orbEl!.getBoundingClientRect();
    const startX = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;

    orbEl!.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 7,
        clientX: startX,
        clientY: startY,
      })
    );

    // 1. ara adım (alt piksel koordinat, kabarcıklanmayan buton olayı)
    const mid1X = Math.min(window.innerWidth - half - 20, Math.max(half + 20, 220.5));
    const mid1Y = Math.min(
      window.innerHeight - half - 20,
      Math.max(HEY_SOVRA_TOP_SAFE_MARGIN + half + 20, 180.25)
    );
    orbEl!.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: false,
        button: 0,
        pointerId: 7,
        clientX: mid1X,
        clientY: mid1Y,
      })
    );

    expect(dockEl!.style.transition).toBe('none');
    expect(dockEl!.style.transform).toMatch(
      new RegExp(`^translate3d\\(${mid1X - half}px,\\s*${mid1Y - half}px,\\s*0(?:px)?\\)$`)
    );

    // Sürükleme sırasında GPU ağır efektleri (backdrop-blur-xl, animate-ping) kapanır
    await vi.waitFor(() => {
      expect(dockEl!.getAttribute('data-dragging')).toBe('true');
      expect(orbEl!.className).toContain('backdrop-blur-none');
      expect(orbEl!.className).not.toContain('backdrop-blur-xl');
      const wakeDot = screen.container.querySelector('[data-testid="hey-sovra-wake-dot"]');
      expect(wakeDot?.querySelector('.animate-ping')).toBeNull();
    });

    // 2. ara adım (window üzerinden gelen hızlı fare hareketi)
    const mid2X = Math.min(window.innerWidth - half - 20, Math.max(half + 20, 195.5));
    const mid2Y = Math.min(
      window.innerHeight - half - 20,
      Math.max(HEY_SOVRA_TOP_SAFE_MARGIN + half + 20, 240.75)
    );
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        button: 0,
        pointerId: 7,
        clientX: mid2X,
        clientY: mid2Y,
      })
    );

    expect(dockEl!.style.transition).toBe('none');
    expect(dockEl!.style.transform).toMatch(
      new RegExp(`^translate3d\\(${mid2X - half}px,\\s*${mid2Y - half}px,\\s*0(?:px)?\\)$`)
    );

    // Bırakma: kenara yapışmaz, bırakıldığı serbest koordinatta oturur
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 7,
        clientX: mid2X,
        clientY: mid2Y,
      })
    );

    const viewport = {
      width: Math.max(320, window.innerWidth),
      height: Math.max(320, window.innerHeight),
    };
    const expectedPos = createFreeDockPosition(mid2X, mid2Y, viewport);
    const expectedCenter = resolveDockAnchorCenter(expectedPos, viewport);

    expect(dockEl!.style.transition).toBe(HEY_SOVRA_SNAP_TRANSITION);
    const dropMatch = dockEl!.style.transform.match(
      /^translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)$/
    );
    expect(dropMatch).not.toBeNull();
    expect(Number(dropMatch![1])).toBeCloseTo(expectedCenter.x - half, 2);
    expect(Number(dropMatch![2])).toBeCloseTo(expectedCenter.y - half, 2);

    await vi.waitFor(() => {
      expect(dockEl!.getAttribute('data-dragging')).toBe('false');
      expect(dockEl!.getAttribute('data-dock-edge')).toBe(expectedPos.edge);
      expect(orbEl!.className).toContain('backdrop-blur-xl');
    });
  });

  it('eski { edge: top, ratio } localStorage kaydını güvenli başlık çubuğu altı konuma otomatik yükseltir ve konuşmacı kilidini manuel kayıtta da uygular', async () => {
    window.localStorage.setItem(
      'hey-sovra-dock-position-v2',
      JSON.stringify({ edge: 'top', ratio: 0.5 })
    );
    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      speakerLockEnabled: true,
      speakerEnrolled: true,
    };
    const captured: { current: VoiceRecorderOptions | null } = { current: null };
    const fakeRecorder = {
      isRecording: false,
      start: vi.fn(async (options: VoiceRecorderOptions) => {
        captured.current = options;
        return true;
      }),
      stop: vi.fn(),
      cancel: vi.fn(),
    } as unknown as HeySovraVoiceRecorder;

    const screen = await render(<HeySovraDock defaultOpen voiceRecorder={fakeRecorder} />);

    const dockEl = screen.container.querySelector(
      '[data-testid="hey-sovra-orb-dock"]'
    ) as HTMLDivElement | null;
    expect(dockEl).not.toBeNull();
    const match = dockEl!.style.transform.match(
      /^translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)$/
    );
    expect(match).not.toBeNull();
    expect(Number(match![2])).toBeGreaterThanOrEqual(HEY_SOVRA_TOP_SAFE_MARGIN);

    await vi.waitFor(() => {
      expect(getStateSpy).toHaveBeenCalled();
    });

    await screen.getByTestId('hey-sovra-mic-button').click();
    await vi.waitFor(() => {
      expect(captured.current).not.toBeNull();
    });
    expect(typeof captured.current?.verifySpeakerChunk).toBe('function');
  });

  it('biten cevapları otomatik söyle anahtarı setSettings({ announceTaskCompletions: false, channel: desktop }) çağırır', async () => {
    const screen = await render(<HeySovraDock defaultOpen />);

    const announceSwitch = screen.getByTestId('hey-sovra-announce-toggle');
    await expect.element(announceSwitch).toHaveAttribute('role', 'switch');
    await expect.element(announceSwitch).toHaveAttribute('aria-checked', 'true');

    await announceSwitch.click();

    await vi.waitFor(() => {
      expect(setSettingsSpy).toHaveBeenCalledWith({
        announceTaskCompletions: false,
        channel: 'desktop',
      });
      expect(
        screen.container
          .querySelector('[data-testid="hey-sovra-announce-toggle"]')
          ?.getAttribute('aria-checked')
      ).toBe('false');
    });
  });

  it('panel kapalıyken announcement: true audio olayı geldiğinde sesli yanıt ayarı kapalı olsa bile sesi otomatik oynatır', async () => {
    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      autoSpeakReplies: false,
      announceTaskCompletions: true,
    };

    const fakeAudio = new FakeAudio();
    const audioPlayer = new HeySovraAudioPlayer({
      createAudio: () => fakeAudio,
      createObjectURL: () => 'blob:hey-sovra-announcement',
      revokeObjectURL: vi.fn(),
    });

    const screen = await render(<HeySovraDock audioPlayer={audioPlayer} />);

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();

    eventListeners[0]?.({
      type: 'audio',
      channel: 'desktop',
      messageId: 'announcement-msg-1',
      audioBase64: btoa('task-complete-wav'),
      audioMimeType: 'audio/wav',
      announcement: true,
      announcementText: 'Görev tamamlandı, tüm testler geçti.',
      state: {
        ...currentState,
      },
    });

    await vi.waitFor(() => {
      expect(fakeAudio.play).toHaveBeenCalledTimes(1);
    });
    expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();
  });

  it('Görev Ajanı & Atlas çekmecesinden Atlas erişimi, ajan, model, efor ve izin modu setSettings ile güncellenir', async () => {
    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      dispatchAgents: [
        {
          id: 'antigravity',
          name: 'Antigravity',
          models: [
            { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (Yüksek)' },
            { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          ],
          efforts: [
            { id: 'low', name: 'Düşük' },
            { id: 'high', name: 'Yüksek' },
          ],
        },
      ],
    };

    const screen = await render(<HeySovraDock defaultOpen />);
    await screen.getByTestId('hey-sovra-dispatch-config-toggle').click();

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-dispatch-config-drawer"]')).not.toBeNull();
    });

    await screen.getByTestId('hey-sovra-atlas-toggle').click();
    await vi.waitFor(() => {
      expect(setSettingsSpy).toHaveBeenCalledWith({
        atlasAccessEnabled: false,
        channel: 'desktop',
      });
    });

    const providerSelect = screen.container.querySelector(
      '[data-testid="hey-sovra-dispatch-provider-select"]'
    ) as HTMLSelectElement;
    providerSelect.value = 'antigravity';
    providerSelect.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(setSettingsSpy).toHaveBeenCalledWith({
        dispatchProvider: 'antigravity',
        dispatchModel: null,
        dispatchEffort: null,
        channel: 'desktop',
      });
    });

    const modelSelect = screen.container.querySelector(
      '[data-testid="hey-sovra-dispatch-model-select"]'
    ) as HTMLSelectElement;
    modelSelect.value = 'gemini-4-neon-high';
    modelSelect.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(setSettingsSpy).toHaveBeenCalledWith({
        dispatchModel: 'gemini-4-neon-high',
        channel: 'desktop',
      });
    });
  });

  it('kullanıcı konuşmayı bitireyim dediğinde sendMessage sessionEnded: true dönerse panel otomatik kapanır', async () => {
    sendMessageSpy.mockImplementationOnce(async (input: HeySovraSendMessageInput) => {
      const assistantMessage: HeySovraMessage = {
        id: 'a-close',
        role: 'assistant',
        text: 'Tamamdır, konuşmayı kapattım.',
        createdAt: Date.now() + 1,
        source: 'desktop',
        intent: 'end_conversation',
      };
      currentState = {
        ...currentState,
        activeConversationId: 'conv-next-fresh',
        conversations: [
          {
            id: 'conv-closed',
            title: input.text,
            createdAt: Date.now(),
            updatedAt: Date.now() + 1,
            messageCount: 2,
            lastMessagePreview: assistantMessage.text,
          },
        ],
        busy: false,
        listeningState: 'idle',
        messages: [],
      };
      return { message: assistantMessage, state: currentState, sessionEnded: true };
    });

    const screen = await render(<HeySovraDock defaultOpen />);
    expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).not.toBeNull();

    const inputEl = screen.getByLabelText('Hey Sovra mesaj kutusu');
    await inputEl.fill('konuşmayı bitireyim');
    await screen.getByRole('button', { name: 'Gönder' }).click();

    await vi.waitFor(() => {
      expect(sendMessageSpy).toHaveBeenCalledWith({
        text: 'konuşmayı bitireyim',
        source: 'desktop',
        includeAudio: true,
      });
      expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();
    });
  });

  it('arka plandan sessionEnded: true reply olayı geldiğinde açık panel otomatik kapanır', async () => {
    const screen = await render(<HeySovraDock defaultOpen />);

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });
    expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).not.toBeNull();

    eventListeners[0]?.({
      type: 'reply',
      channel: 'desktop',
      sessionEnded: true,
      message: {
        id: 'a-bg-close',
        role: 'assistant',
        text: 'Tamamdır, konuşmayı kapattım.',
        createdAt: Date.now(),
        source: 'wake-mac',
        intent: 'end_conversation',
      },
      state: {
        ...currentState,
        messages: [],
      },
    });

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();
    });
  });

  it('kayan overlay aktifken wake olayında paneli açmaz ve audio olayında çift ses çalmaz', async () => {
    const audioSpy = {
      play: vi.fn(async () => {}),
      stop: vi.fn(),
      subscribe: () => () => {},
    } as unknown as HeySovraAudioPlayer;

    const screen = await render(<HeySovraDock audioPlayer={audioSpy} />);

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    eventListeners[0]?.({
      type: 'wake',
      channel: 'desktop',
      targetSurface: 'overlay',
      overlayActive: true,
      autoListen: true,
      state: {
        ...currentState,
        listeningState: 'listening',
      },
    });

    eventListeners[0]?.({
      type: 'audio',
      channel: 'desktop',
      overlayActive: true,
      messageId: 'm-overlay-audio',
      audioBase64: 'UklGRg==',
      audioMimeType: 'audio/wav',
      state: currentState,
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();
    expect((audioSpy.play as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('state.busy iken hızlı öneri butonlarını devre dışı bırakır ve çift gönderimi engeller', async () => {
    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      busy: true,
      messages: [],
    };

    const screen = await render(<HeySovraDock defaultOpen />);

    await vi.waitFor(() => {
      const chip = screen.getByRole('button', { name: 'Aktif işler' });
      expect((chip.element() as HTMLButtonElement).disabled).toBe(true);
      expect(screen.container.textContent).toContain('Limitlerim');
      expect(screen.container.textContent).toContain('Ekranıma bak');
      expect(screen.container.textContent).toContain('Atlas açık konular');
    });

    expect(sendMessageSpy).not.toHaveBeenCalled();
  });

  it('mini panel başlığında Tek Beyin cihaz rozetini gösterir ve çekmeceden Uyanınca sesi/medyayı kıs ayarını günceller', async () => {
    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      hostName: 'Mac Studio',
      mediaDuckOnWake: true,
    };

    const screen = await render(<HeySovraDock defaultOpen />);

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-panel-host-badge"]')?.textContent
      ).toBe('Mac Studio');
    });

    await screen.getByTestId('hey-sovra-dispatch-config-toggle').click();
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-media-duck-toggle"]')
      ).not.toBeNull();
    });

    const duckSwitch = screen.getByTestId('hey-sovra-media-duck-toggle');
    await expect.element(duckSwitch).toHaveAttribute('aria-checked', 'true');

    await duckSwitch.click();

    await vi.waitFor(() => {
      expect(setSettingsSpy).toHaveBeenCalledWith({
        mediaDuckOnWake: false,
        channel: 'desktop',
      });
      expect(
        screen.container
          .querySelector('[data-testid="hey-sovra-media-duck-toggle"]')
          ?.getAttribute('aria-checked')
      ).toBe('false');
    });
  });

  it('mini panelde güvenlik onayı, bekleyen ajan izni ve ekran/pano eklerini destekler', async () => {
    const captured: { current: VoiceRecorderOptions | null } = { current: null };
    const fakeRecorder = {
      isRecording: false,
      start: vi.fn(async (options: VoiceRecorderOptions) => {
        captured.current = options;
        return true;
      }),
      stop: vi.fn(),
      cancel: vi.fn(),
    } as unknown as HeySovraVoiceRecorder;

    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      pendingConfirmation: {
        id: 'panel-conf-1',
        actionType: 'run_cleanup',
        summary: 'Geçici derleme dosyalarını temizleyeyim mi?',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
      pendingPermissions: [
        {
          requestId: 'panel-perm-1',
          conversationId: 'conv-panel-1',
          projectName: 'Orkestra-ana',
          title: 'Test çalıştır',
          createdAt: Date.now(),
        },
      ],
    };

    const screen = await render(<HeySovraDock defaultOpen voiceRecorder={fakeRecorder} />);

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Geçici derleme dosyalarını temizleyeyim mi?');
      expect(screen.container.textContent).toContain('Orkestra-ana');
      expect(screen.container.textContent).toContain('Test çalıştır');
    });

    await screen.getByTestId('hey-sovra-panel-confirm-approve').click();
    await vi.waitFor(() => {
      expect(resolveConfirmationSpy).toHaveBeenCalledWith({
        id: 'panel-conf-1',
        approved: true,
        channel: 'desktop',
      });
    });

    await screen.getByTestId('hey-sovra-panel-permission-allow-panel-perm-1').click();
    await vi.waitFor(() => {
      expect(resolveAgentPermissionSpy).toHaveBeenCalledWith({
        requestId: 'panel-perm-1',
        conversationId: 'conv-panel-1',
        approved: true,
        channel: 'desktop',
      });
    });

    // Ekranı Göster & Panoyu Ekle -> metin gönderiminde attachments iletir
    await screen.getByTestId('hey-sovra-panel-capture-screen').click();
    await screen.getByTestId('hey-sovra-panel-read-clipboard').click();

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-panel-attachment-screenshot"]')
      ).not.toBeNull();
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-panel-attachment-clipboard"]')
          ?.textContent
      ).toContain('git status -sb');
    });

    const input = screen.getByRole('textbox', { name: 'Hey Sovra mesaj kutusu' });
    await input.fill('İkisini kontrol et');
    await screen.getByTestId('hey-sovra-send-button').click();

    await vi.waitFor(() => {
      expect(sendMessageSpy).toHaveBeenCalledWith({
        text: 'İkisini kontrol et',
        source: 'desktop',
        includeAudio: true,
        attachments: [
          {
            kind: 'screenshot',
            mimeType: 'image/png',
            dataBase64: 'iVBORw0KGgo=',
            label: 'Ekran görüntüsü',
          },
          {
            kind: 'clipboard',
            mimeType: 'text/plain',
            text: 'git status -sb',
          },
        ] satisfies HeySovraAttachment[],
      });
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-panel-attachments"]')
      ).toBeNull();
    });

    // Sesli gönderimde de ekli pano içeriği attachments ile iletilip temizlenir
    await screen.getByTestId('hey-sovra-panel-read-clipboard').click();
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-panel-attachment-clipboard"]')
      ).not.toBeNull();
    });

    await screen.getByTestId('hey-sovra-mic-button').click();
    await vi.waitFor(() => {
      expect(captured.current).not.toBeNull();
    });

    captured.current?.onComplete({
      pcm16Base64: btoa('panel-voice'),
      sampleRate: 16_000,
      durationMs: 900,
      hadSpeech: true,
      reason: 'manual',
    });

    await vi.waitFor(() => {
      expect(processVoiceClipSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'command',
          source: 'desktop',
          attachments: [
            {
              kind: 'clipboard',
              mimeType: 'text/plain',
              text: 'git status -sb',
            },
          ],
        })
      );
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-panel-attachments"]')
      ).toBeNull();
    });
  });

  it('electronAPI.heySovraOverlay mevcutken ⌘⇧S kısayolunda dock panelini açıp çakışma yaratmaz', async () => {
    const prevElectronApi = window.electronAPI;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      ...(prevElectronApi ?? {}),
      heySovraOverlay: {
        hide: vi.fn(),
        focus: vi.fn(),
        setIgnoreMouseEvents: vi.fn(),
        openMainWindow: vi.fn(),
        openTask: vi.fn(),
        onVisibilityChange: () => () => {},
      },
    };

    try {
      const screen = await render(<HeySovraDock />);
      expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();

      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', metaKey: true, shiftKey: true, bubbles: true })
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(screen.container.querySelector('[data-testid="hey-sovra-panel"]')).toBeNull();
    } finally {
      (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
    }
  });

  it('mini panelde söz kesme, 4 çubuklu nabız, canlı ara transkript ve yeni akıcı ses ayar anahtarlarını çalıştırır', async () => {
    const createdAudios: FakeAudio[] = [];
    const audioPlayer = new HeySovraAudioPlayer({
      createAudio: () => {
        const audio = new FakeAudio();
        createdAudios.push(audio);
        return audio;
      },
      createObjectURL: () => `blob:dock-stream-${createdAudios.length}`,
      revokeObjectURL: vi.fn(),
    });
    const captured: { current: VoiceRecorderOptions | null } = { current: null };
    let recordingActive = false;
    const fakeRecorder = {
      get isRecording() {
        return recordingActive;
      },
      start: vi.fn(async (options: VoiceRecorderOptions) => {
        captured.current = options;
        recordingActive = true;
        return true;
      }),
      stop: vi.fn(),
      cancel: vi.fn(() => {
        recordingActive = false;
      }),
    } as unknown as HeySovraVoiceRecorder;

    const screen = await render(
      <HeySovraDock defaultOpen audioPlayer={audioPlayer} voiceRecorder={fakeRecorder} />
    );

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    // Çekmecede iki yeni monokrom ayar anahtarı görünmeli ve setSettings çağırmalı
    await screen.getByTestId('hey-sovra-dispatch-config-toggle').click();
    await screen.getByTestId('hey-sovra-auto-relisten-toggle').click();
    await screen.getByTestId('hey-sovra-streaming-tts-toggle').click();

    await vi.waitFor(() => {
      expect(setSettingsSpy).toHaveBeenCalledWith({
        autoRelistenOnClarify: false,
        channel: 'desktop',
      });
      expect(setSettingsSpy).toHaveBeenCalledWith({
        streamingTtsEnabled: false,
        channel: 'desktop',
      });
    });

    // Çekmeceyi kapatıp mikrofon söz kesme akışını test et
    await screen.getByTestId('hey-sovra-dispatch-config-toggle').click();

    // Sovra konuşurken mikrofon tuşu söz kesme modunda olmalı ve tıklayınca sesi kesip kayda geçmeli
    eventListeners[0]?.({
      type: 'audio',
      channel: 'desktop',
      messageId: 'dock-speak-1',
      turnId: 'dock-turn-1',
      chunkIndex: 0,
      chunkCount: 2,
      isFinalChunk: false,
      audioBase64: btoa('dock-part-0'),
      audioMimeType: 'audio/wav',
      state: { ...currentState, listeningState: 'speaking' },
    });

    await vi.waitFor(() => {
      const micBtn = screen.container.querySelector('[data-testid="hey-sovra-mic-button"]');
      expect(micBtn?.getAttribute('data-barge-in')).toBe('true');
      expect(micBtn?.getAttribute('aria-label')).toBe('Sözünü kes / Konuş');
    });

    await screen.getByTestId('hey-sovra-mic-button').click();

    await vi.waitFor(() => {
      expect(createdAudios[0]?.pause).toHaveBeenCalledTimes(1);
      expect(fakeRecorder.start).toHaveBeenCalledTimes(1);
    });

    captured.current?.onLevel?.(0.65);
    captured.current?.onPartialPcm?.('B'.repeat(64));

    await vi.waitFor(() => {
      const pulse = screen.container.querySelector('[data-testid="hey-sovra-panel-voice-pulse"]');
      expect(pulse?.querySelectorAll('span').length).toBe(4);
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-panel-interim-transcript"]')
          ?.textContent
      ).toContain('Atlas açık konulara bak');
    });
  });

  it('canlı dikte liveTranscript ile doğrudan sendMessage gönderir ve panelde reply-delta akışını gösterir', async () => {
    const captured: { current: VoiceRecorderOptions | null } = { current: null };
    let recordingActive = false;
    const fakeRecorder = {
      get isRecording() {
        return recordingActive;
      },
      start: vi.fn(async (options: VoiceRecorderOptions) => {
        captured.current = options;
        recordingActive = true;
        return true;
      }),
      stop: vi.fn(),
      cancel: vi.fn(() => {
        recordingActive = false;
      }),
    } as unknown as HeySovraVoiceRecorder;

    const screen = await render(
      <HeySovraDock
        defaultOpen
        voiceRecorder={fakeRecorder}
        streamingDictationClient={null}
      />
    );

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    await screen.getByTestId('hey-sovra-mic-button').click();
    await vi.waitFor(() => {
      expect(captured.current).not.toBeNull();
    });

    captured.current?.onLiveTranscript?.('Limitlerim ne durumda');
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-panel-interim-transcript"]')
          ?.textContent
      ).toContain('Limitlerim ne durumda');
    });

    recordingActive = false;
    captured.current?.onComplete({
      pcm16Base64: '',
      sampleRate: 16_000,
      durationMs: 850,
      hadSpeech: true,
      reason: 'silence',
      liveTranscript: 'Limitlerim ne durumda',
    });

    await vi.waitFor(() => {
      expect(sendMessageSpy).toHaveBeenCalledWith({
        text: 'Limitlerim ne durumda',
        source: 'desktop',
        includeAudio: true,
      });
      expect(processVoiceClipSpy).not.toHaveBeenCalled();
    });

    eventListeners[0]?.({
      type: 'reply-delta',
      channel: 'desktop',
      turnId: 'panel-live-1',
      text: 'Kotaların şu an ',
    });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-panel-streaming-reply"]')
          ?.textContent
      ).toContain('Kotaların şu an');
    });

    eventListeners[0]?.({
      type: 'reply',
      channel: 'desktop',
      turnId: 'panel-live-1',
      message: {
        id: 'panel-live-1',
        role: 'assistant',
        text: 'Kotaların şu an gayet rahat görünüyor.',
        createdAt: Date.now(),
        source: 'desktop',
        intent: 'chat',
      },
      state: {
        ...currentState,
        messages: [
          ...currentState.messages,
          {
            id: 'panel-live-1',
            role: 'assistant',
            text: 'Kotaların şu an gayet rahat görünüyor.',
            createdAt: Date.now(),
            source: 'desktop',
            intent: 'chat',
          },
        ],
      },
    });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-panel-streaming-reply"]')
      ).toBeNull();
      expect(screen.container.textContent).toContain('gayet rahat görünüyor.');
    });
  });

  it('panel kapalıyken biten görev anonsunda proaktif bildirim kartı ve okunmamış noktası gösterir, Görevi aç ile yönlendirir', async () => {
    const onNavigateToTask = vi.fn();
    const screen = await render(<HeySovraDock onNavigateToTask={onNavigateToTask} />);

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    eventListeners[0]?.({
      type: 'reply',
      channel: 'desktop',
      messageId: 'proactive-msg-1',
      announcement: true,
      announcementText: 'Can Seller AI sipariş testleri tamamlandı, 18 test geçti.',
      taskStatus: 'completed',
      dispatchedTask: {
        projectId: 'proj-can',
        projectName: 'Can Seller AI',
        taskId: 'task-42',
        conversationId: 'conv-42',
        taskTitle: 'Sipariş testleri',
        agentPrompt: 'Testleri çalıştır',
        provider: 'antigravity',
      },
      state: {
        ...currentState,
      },
    });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-proactive-toast"]')
      ).not.toBeNull();
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-unread-dot"]')
      ).not.toBeNull();
    });

    expect(
      screen.container.querySelector('[data-testid="hey-sovra-proactive-toast"]')?.textContent
    ).toContain('18 test geçti');

    await screen.getByTestId('hey-sovra-proactive-toast-open-task').click();

    expect(onNavigateToTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-can',
        taskId: 'task-42',
        conversationId: 'conv-42',
      })
    );
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-proactive-toast"]')
      ).toBeNull();
    });
  });

  it('paneldeki haber verme yöntemi butonları taskAnnouncementMode ayarını günceller', async () => {
    const screen = await render(<HeySovraDock defaultOpen />);
    await screen.getByTestId('hey-sovra-announce-mode-notification').click();

    await vi.waitFor(() => {
      expect(setSettingsSpy).toHaveBeenCalledWith({
        taskAnnouncementMode: 'notification',
        channel: 'desktop',
      });
    });
  });
});
