import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import {
  HeySovraOverlayApp,
  type HeySovraOverlayHostBridge,
} from './hey-sovra-overlay';
import type { HeySovraAudioPlayer } from './hey-sovra-voice';
import {
  DEFAULT_HEY_SOVRA_STATE,
  type HeySovraEvent,
  type HeySovraMessage,
  type HeySovraSendMessageInput,
  type HeySovraState,
} from './types';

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
    text: `"${input.text}" için hazırım.`,
    createdAt: Date.now() + 1,
    source: 'desktop',
    intent: input.text.includes('kapat') ? 'end_conversation' : 'chat',
  };
  currentState = {
    ...currentState,
    busy: false,
    listeningState: 'idle',
    messages: [...currentState.messages, userMessage, assistantMessage],
  };
  return {
    message: assistantMessage,
    state: currentState,
    ...(input.text.includes('kapat') ? { sessionEnded: true } : {}),
  };
});

const cancelListenSpy = vi.fn(async () => currentState);

vi.mock('./heySovra-client', () => ({
  getHeySovraClient: async () => ({
    getState: getStateSpy,
    sendMessage: sendMessageSpy,
    processVoiceClip: vi.fn(),
    clearHistory: vi.fn(),
    newConversation: vi.fn(),
    selectConversation: vi.fn(),
    cancelListen: cancelListenSpy,
    setSettings: vi.fn(),
    triggerWake: vi.fn(),
    events: {
      subscribe: async (_key: undefined, observer: { onEvent: (event: HeySovraEvent) => void }) => {
        eventListeners.push(observer.onEvent);
        return () => {
          eventListeners = eventListeners.filter((fn) => fn !== observer.onEvent);
        };
      },
    },
  }),
}));

describe('HeySovraOverlayApp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    eventListeners = [];
    currentState = {
      ...DEFAULT_HEY_SOVRA_STATE,
      messages: [],
      autoSpeakReplies: true,
    };
  });

  it('uyandırmada ortaya çıkar, yazılı sohbeti gösterir ve görev kartıyla ana pencereye geçer', async () => {
    const hideSpy = vi.fn();
    const focusSpy = vi.fn();
    const openMainSpy = vi.fn();
    const openTaskSpy = vi.fn();
    const bridge: HeySovraOverlayHostBridge = {
      hide: hideSpy,
      focus: focusSpy,
      openMainWindow: openMainSpy,
      openTask: openTaskSpy,
    };
    const fakePlayer = {
      play: vi.fn(async () => {}),
      stop: vi.fn(),
      subscribe: () => () => {},
    } as unknown as HeySovraAudioPlayer;

    const screen = await render(
      <HeySovraOverlayApp hostBridge={bridge} audioPlayer={fakePlayer} />
    );

    const card = screen.container.querySelector('[data-testid="hey-sovra-overlay-card"]');
    expect(card?.getAttribute('data-visible')).toBe('false');

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    eventListeners[0]?.({
      type: 'wake',
      channel: 'desktop',
      targetSurface: 'overlay',
      overlayActive: true,
      autoListen: false,
      daemonCapturing: true,
      state: {
        ...currentState,
        listeningState: 'listening',
      },
    });

    await vi.waitFor(() => {
      expect(card?.getAttribute('data-visible')).toBe('true');
      expect(screen.container.textContent).toContain('Dinliyorum…');
    });

    const inputEl = screen.getByLabelText("Sovra'ya mesaj yaz");
    await inputEl.fill('Orkestra durumunu özetle');
    expect(focusSpy).toHaveBeenCalled();

    await screen.getByTestId('hey-sovra-overlay-send').click();

    await vi.waitFor(() => {
      expect(sendMessageSpy).toHaveBeenCalledWith({
        text: 'Orkestra durumunu özetle',
        source: 'desktop',
        includeAudio: true,
      });
      expect(screen.container.textContent).toContain('Orkestra durumunu özetle');
      expect(screen.container.textContent).toContain('"Orkestra durumunu özetle" için hazırım.');
    });

    eventListeners[0]?.({
      type: 'task-dispatched',
      channel: 'desktop',
      overlayActive: true,
      message: {
        id: 'a-task-1',
        role: 'assistant',
        text: 'Görev başlatıldı.',
        createdAt: Date.now(),
        source: 'desktop',
        intent: 'dispatch_project_task',
        dispatchedTask: {
          projectId: 'proj-1',
          projectName: 'Orkestra',
          taskId: 'task-99',
          conversationId: 'conv-777',
          taskTitle: 'Arayüz testi',
          agentPrompt: 'Testleri kontrol et',
          provider: 'antigravity',
        },
      },
      state: {
        ...currentState,
        messages: [
          ...currentState.messages,
          {
            id: 'a-task-1',
            role: 'assistant',
            text: 'Görev başlatıldı.',
            createdAt: Date.now(),
            source: 'desktop',
            intent: 'dispatch_project_task',
            dispatchedTask: {
              projectId: 'proj-1',
              projectName: 'Orkestra',
              taskId: 'task-99',
              conversationId: 'conv-777',
              taskTitle: 'Arayüz testi',
              agentPrompt: 'Testleri kontrol et',
              provider: 'antigravity',
            },
          },
        ],
      },
    });

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-overlay-task-card"]')).not.toBeNull();
    });

    await screen.getByRole('button', { name: 'Sohbete Git' }).click();
    expect(openTaskSpy).toHaveBeenCalledWith({
      projectId: 'proj-1',
      taskId: 'task-99',
      conversationId: 'conv-777',
    });
  });

  it('konuşma sonlandığında (sessionEnded) otomatik kapanır', async () => {
    const hideSpy = vi.fn();
    const bridge: HeySovraOverlayHostBridge = {
      hide: hideSpy,
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };
    const fakePlayer = {
      play: vi.fn(async () => {}),
      stop: vi.fn(),
      subscribe: () => () => {},
    } as unknown as HeySovraAudioPlayer;

    const screen = await render(
      <HeySovraOverlayApp defaultVisible hostBridge={bridge} audioPlayer={fakePlayer} />
    );

    const inputEl = screen.getByLabelText("Sovra'ya mesaj yaz");
    await inputEl.fill('tamam kapat');
    await screen.getByTestId('hey-sovra-overlay-send').click();

    await vi.waitFor(
      () => {
        expect(hideSpy).toHaveBeenCalled();
      },
      { timeout: 3000 }
    );
  });
});
