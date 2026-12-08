import '@orkestra/ui/style.css';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { HeySovraDock } from './hey-sovra-dock';
import {
  HeySovraAudioPlayer,
  type AudioElementLike,
  type HeySovraVoiceRecorder,
  type VoiceRecorderOptions,
} from './hey-sovra-voice';
import {
  DEFAULT_HEY_SOVRA_STATE,
  type HeySovraChannel,
  type HeySovraEvent,
  type HeySovraMessage,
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

const processVoiceClipSpy = vi.fn(async () => ({
  transcript: 'Selam Sovra',
  wakeDetected: false,
  commandText: 'Selam Sovra',
  state: currentState,
}));

const clearHistorySpy = vi.fn(async (_input?: { channel?: HeySovraChannel }) => {
  currentState = { ...currentState, messages: [] };
  return currentState;
});

const cancelListenSpy = vi.fn(async (_input?: { channel?: HeySovraChannel }) => {
  currentState = { ...currentState, listeningState: 'idle' };
  return currentState;
});

const setSettingsSpy = vi.fn(async (patch: HeySovraSetSettingsInput) => {
  currentState = {
    ...currentState,
    wakeWordEnabled: patch.wakeWordEnabled ?? currentState.wakeWordEnabled,
    autoSpeakReplies: patch.autoSpeakReplies ?? currentState.autoSpeakReplies,
    backgroundDaemonInstalled:
      patch.installBackgroundDaemon ?? currentState.backgroundDaemonInstalled,
    backgroundDaemonRunning: patch.installBackgroundDaemon ?? currentState.backgroundDaemonRunning,
    modelId: patch.modelId ?? currentState.modelId,
  };
  return currentState;
});

const triggerWakeSpy = vi.fn(async () => currentState);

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
    clearHistory: clearHistorySpy,
    cancelListen: cancelListenSpy,
    setSettings: setSettingsSpy,
    triggerWake: triggerWakeSpy,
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
  currentState = {
    ...DEFAULT_HEY_SOVRA_STATE,
    messages: [],
  };
  eventListeners = [];
  navigateSpy.mockClear();
  getStateSpy.mockClear();
  sendMessageSpy.mockClear();
  processVoiceClipSpy.mockClear();
  clearHistorySpy.mockClear();
  cancelListenSpy.mockClear();
  setSettingsSpy.mockClear();
  triggerWakeSpy.mockClear();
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
});
