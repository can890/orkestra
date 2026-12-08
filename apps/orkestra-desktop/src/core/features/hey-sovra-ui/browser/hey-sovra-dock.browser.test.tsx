import '@orkestra/ui/style.css';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { HeySovraDock } from './hey-sovra-dock';
import {
  HeySovraAudioPlayer,
  type AudioElementLike,
  type HeySovraVoiceRecorder,
} from './hey-sovra-voice';
import {
  DEFAULT_HEY_SOVRA_STATE,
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

const getStateSpy = vi.fn(async () => currentState);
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

const clearHistorySpy = vi.fn(async () => {
  currentState = { ...currentState, messages: [] };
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
});
