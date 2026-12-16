import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import {
  HeySovraOverlayApp,
  type HeySovraOverlayHostBridge,
} from './hey-sovra-overlay';
import {
  HeySovraAudioPlayer,
  type AudioElementLike,
  type HeySovraVoiceRecorder,
  type VoiceRecorderOptions,
} from './hey-sovra-voice';
import {
  DEFAULT_HEY_SOVRA_STATE,
  type HeySovraAttachment,
  type HeySovraContextCaptureOutput,
  type HeySovraEvent,
  type HeySovraMessage,
  type HeySovraProcessVoiceClipInput,
  type HeySovraResolveAgentPermissionInput,
  type HeySovraResolveConfirmationInput,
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

const processVoiceClipSpy = vi.fn(async (_input: HeySovraProcessVoiceClipInput) => ({
  transcript: 'Ekranı incele',
  wakeDetected: false,
  commandText: 'Ekranı incele',
  state: currentState,
}));
const cancelListenSpy = vi.fn(async () => currentState);
const clearErrorSpy = vi.fn(async () => {
  currentState = { ...currentState, lastError: null };
  return currentState;
});
const suppressDaemonSpy = vi.fn(async (input: { ms: number }) => ({
  suppressedUntilMs: Date.now() + input.ms,
}));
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
      text: 'pnpm --dir apps/orkestra-desktop run typecheck',
    },
  })
);
const transcribePartialSpy = vi.fn(async () => ({ text: 'Orkestra testlerini çalıştır' }));

vi.mock('./heySovra-client', () => ({
  getHeySovraClient: async () => ({
    getState: getStateSpy,
    sendMessage: sendMessageSpy,
    processVoiceClip: processVoiceClipSpy,
    transcribePartial: transcribePartialSpy,
    clearHistory: vi.fn(),
    newConversation: vi.fn(),
    selectConversation: vi.fn(),
    cancelListen: cancelListenSpy,
    clearError: clearErrorSpy,
    suppressDaemon: suppressDaemonSpy,
    setSettings: vi.fn(),
    triggerWake: vi.fn(),
    resolveConfirmation: resolveConfirmationSpy,
    resolveAgentPermission: resolveAgentPermissionSpy,
    captureScreenContext: captureScreenContextSpy,
    readClipboardContext: readClipboardContextSpy,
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

class FakeAudio implements AudioElementLike {
  src = '';
  onended: ((event: Event) => void) | null = null;
  onerror: ((event: Event | string) => void) | null = null;
  play = vi.fn(async () => {});
  pause = vi.fn(() => {});
}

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
    const setIgnoreMouseSpy = vi.fn();
    const openMainSpy = vi.fn();
    const openTaskSpy = vi.fn();
    const bridge: HeySovraOverlayHostBridge = {
      hide: hideSpy,
      focus: focusSpy,
      setIgnoreMouseEvents: setIgnoreMouseSpy,
      openMainWindow: openMainSpy,
      openTask: openTaskSpy,
    };
    const fakePlayer = {
      play: vi.fn(async () => true),
      stop: vi.fn(),
      subscribe: () => () => {},
    } as unknown as HeySovraAudioPlayer;

    const screen = await render(
      <HeySovraOverlayApp hostBridge={bridge} audioPlayer={fakePlayer} />
    );

    const card = screen.container.querySelector('[data-testid="hey-sovra-overlay-card"]');
    expect(card?.getAttribute('data-visible')).toBe('false');
    // Başlangıçta şeffaf arka plan tıklama geçirgendir
    expect(setIgnoreMouseSpy).toHaveBeenCalledWith(true);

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
      expect(card?.getAttribute('data-surface-mode')).toBe('compact');
      expect(screen.container.textContent).toContain('Dinliyorum…');
      // Aşama 1 kompakt Siri kapsülünde ağır başlık/sohbet kutusu görünmez
      expect(screen.container.querySelector('[data-testid="hey-sovra-overlay-send"]')).toBeNull();
    });

    // Kart üzerine gelince tıklama geçirgenliği kapanır, ayrılınca tekrar açılır
    card?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await vi.waitFor(() => {
      expect(setIgnoreMouseSpy).toHaveBeenLastCalledWith(false);
    });
    card?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
    await vi.waitFor(() => {
      expect(setIgnoreMouseSpy).toHaveBeenLastCalledWith(true);
    });

    // Klavyeyle yazma düğmesine basınca Aşama 2 Siri cevap/yazma kartına genişler
    await screen.getByTestId('hey-sovra-overlay-expand-composer').click();
    await vi.waitFor(() => {
      expect(card?.getAttribute('data-surface-mode')).toBe('expanded');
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
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-task-card"]')
      ).not.toBeNull();
    });

    await screen.getByRole('button', { name: 'Sohbete Git' }).click();
    expect(openTaskSpy).toHaveBeenCalledWith({
      projectId: 'proj-1',
      taskId: 'task-99',
      conversationId: 'conv-777',
    });
  });

  it('autoSpeak kapalıyken konuşma sonlandığında (sessionEnded) hızla otomatik kapanır', async () => {
    currentState = {
      ...currentState,
      autoSpeakReplies: false,
    };
    const hideSpy = vi.fn();
    const bridge: HeySovraOverlayHostBridge = {
      hide: hideSpy,
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };
    const fakePlayer = {
      play: vi.fn(async () => true),
      stop: vi.fn(),
      subscribe: () => () => {},
    } as unknown as HeySovraAudioPlayer;

    const screen = await render(
      <HeySovraOverlayApp defaultVisible hostBridge={bridge} audioPlayer={fakePlayer} />
    );

    await vi.waitFor(() => {
      expect(getStateSpy).toHaveBeenCalled();
    });

    await screen.getByTestId('hey-sovra-overlay-expand-composer').click();
    const inputEl = screen.getByLabelText("Sovra'ya mesaj yaz");
    await inputEl.fill('tamam kapat');
    await screen.getByTestId('hey-sovra-overlay-send').click();

    await vi.waitFor(
      () => {
        expect(hideSpy).toHaveBeenCalled();
      },
      { timeout: 2500 }
    );
  });

  it('autoSpeak açıkken veda yanıtında gecikmeli TTS sesini bekler ve ses bitince kapanır', async () => {
    const fakeAudio = new FakeAudio();
    const audioPlayer = new HeySovraAudioPlayer({
      createAudio: () => fakeAudio,
      createObjectURL: () => 'blob:farewell-wav',
      revokeObjectURL: vi.fn(),
    });
    const hideSpy = vi.fn();
    const bridge: HeySovraOverlayHostBridge = {
      hide: hideSpy,
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };

    await render(
      <HeySovraOverlayApp defaultVisible hostBridge={bridge} audioPlayer={audioPlayer} />
    );

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    const farewellMsg: HeySovraMessage = {
      id: 'a-farewell-1',
      role: 'assistant',
      text: 'Görüşürüz!',
      createdAt: Date.now(),
      source: 'desktop',
      intent: 'end_conversation',
    };

    eventListeners[0]?.({
      type: 'reply',
      channel: 'desktop',
      overlayActive: true,
      sessionEnded: true,
      turnId: 'turn-bye-1',
      message: farewellMsg,
      state: { ...currentState, messages: [farewellMsg] },
    });

    // 1.1 sn eşiğinde veda sesi henüz gelmemişken erken kapanmamalı
    await new Promise((r) => setTimeout(r, 1_250));
    expect(hideSpy).not.toHaveBeenCalled();

    // Asenkron TTS sesi geliyor -> çalmalı ve çalarken kapanmamalı
    eventListeners[0]?.({
      type: 'audio',
      channel: 'desktop',
      overlayActive: true,
      messageId: 'a-farewell-1',
      turnId: 'turn-bye-1',
      audioBase64: btoa('farewell-wav-bytes'),
      audioMimeType: 'audio/wav',
      state: { ...currentState, messages: [farewellMsg] },
    });

    await vi.waitFor(() => {
      expect(fakeAudio.play).toHaveBeenCalledTimes(1);
    });
    expect(hideSpy).not.toHaveBeenCalled();

    // Aynı messageId/turnId tekrar gelirse çift oynatmamalı
    eventListeners[0]?.({
      type: 'audio',
      channel: 'desktop',
      overlayActive: true,
      messageId: 'a-farewell-1',
      turnId: 'turn-bye-1',
      audioBase64: btoa('farewell-wav-bytes'),
      audioMimeType: 'audio/wav',
      state: { ...currentState, messages: [farewellMsg] },
    });
    expect(fakeAudio.play).toHaveBeenCalledTimes(1);

    // Ses bittiğinde yumuşakça kapanmalı
    fakeAudio.onended?.(new Event('ended'));
    await vi.waitFor(
      () => {
        expect(hideSpy).toHaveBeenCalledTimes(1);
      },
      { timeout: 1500 }
    );
  });

  it('arka uçtan gelen state.lastError uyarısını kapatma tuşuyla temizler ve clearError çağırır', async () => {
    currentState = {
      ...currentState,
      lastError: 'Sunucu geçici olarak yanıt vermedi.',
    };
    const bridge: HeySovraOverlayHostBridge = {
      hide: vi.fn(),
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };
    const screen = await render(<HeySovraOverlayApp defaultVisible hostBridge={bridge} />);

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Sunucu geçici olarak yanıt vermedi.');
    });

    await screen.getByRole('button', { name: 'Hatayı kapat' }).click();

    await vi.waitFor(() => {
      expect(screen.container.textContent).not.toContain('Sunucu geçici olarak yanıt vermedi.');
      expect(clearErrorSpy).toHaveBeenCalledWith({ channel: 'desktop' });
    });
  });

  it('dinlerken Escape veya görünürlük gizlemesinde cancelListen çağırır ve manuel mikrofonda suppressDaemon tetikler', async () => {
    const visibilityCallbacks: Array<(visible: boolean) => void> = [];
    const hideSpy = vi.fn();
    const bridge: HeySovraOverlayHostBridge = {
      hide: hideSpy,
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
      onVisibilityChange: (cb) => {
        visibilityCallbacks.push(cb);
        return () => {
          const idx = visibilityCallbacks.indexOf(cb);
          if (idx >= 0) visibilityCallbacks.splice(idx, 1);
        };
      },
    };
    const startRecorderSpy = vi.fn(async () => true);
    const cancelRecorderSpy = vi.fn();
    const fakeRecorder = {
      isRecording: false,
      start: startRecorderSpy,
      stop: vi.fn(),
      cancel: cancelRecorderSpy,
    } as unknown as HeySovraVoiceRecorder;

    const screen = await render(
      <HeySovraOverlayApp defaultVisible hostBridge={bridge} voiceRecorder={fakeRecorder} />
    );

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    // Manuel mikrofon başlatıldığında suppressDaemon çağrılır
    await screen.getByTestId('hey-sovra-overlay-mic').click();
    await vi.waitFor(() => {
      expect(startRecorderSpy).toHaveBeenCalledTimes(1);
      expect(suppressDaemonSpy).toHaveBeenCalledWith({ ms: 31_500 });
    });

    // Arka plan dinleme fazındayken ana süreç overlay'i gizlerse cancelListen çağrılmalı
    eventListeners[0]?.({
      type: 'wake',
      channel: 'desktop',
      targetSurface: 'overlay',
      overlayActive: true,
      autoListen: false,
      daemonCapturing: true,
      state: { ...currentState, listeningState: 'listening' },
    });

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Dinliyorum…');
    });

    cancelListenSpy.mockClear();
    for (const cb of visibilityCallbacks) {
      cb(false);
    }

    await vi.waitFor(() => {
      expect(cancelListenSpy).toHaveBeenCalledWith({ channel: 'desktop' });
    });
  });

  it('Tek Beyin cihaz rozetini (varsayılan Mac veya state.hostName) genişleyen kart başlığında gösterir', async () => {
    const bridge: HeySovraOverlayHostBridge = {
      hide: vi.fn(),
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };
    const screen = await render(<HeySovraOverlayApp defaultVisible hostBridge={bridge} />);

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    await screen.getByTestId('hey-sovra-overlay-expand-composer').click();

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-host-badge"]')?.textContent
      ).toBe('Mac');
    });

    eventListeners[0]?.({
      type: 'state',
      channel: 'desktop',
      state: { ...currentState, hostName: 'Huawei' },
    });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-host-badge"]')?.textContent
      ).toBe('Huawei');
    });
  });

  it('bekleyen güvenlik onay kartını gösterir, Onayla ve İptal butonlarıyla resolveConfirmation çağırır ve meşgulken devre dışı bırakır', async () => {
    currentState = {
      ...currentState,
      pendingConfirmation: {
        id: 'conf-42',
        actionType: 'delete_branch',
        summary: 'Eski çalışma dalını silmek istiyor musun?',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
    };
    const bridge: HeySovraOverlayHostBridge = {
      hide: vi.fn(),
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };
    const screen = await render(<HeySovraOverlayApp defaultVisible hostBridge={bridge} />);

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-confirmation-card"]')
      ).not.toBeNull();
      expect(screen.container.textContent).toContain('Eski çalışma dalını silmek istiyor musun?');
    });

    await screen.getByTestId('hey-sovra-overlay-confirm-approve').click();

    await vi.waitFor(() => {
      expect(resolveConfirmationSpy).toHaveBeenCalledWith({
        id: 'conf-42',
        approved: true,
        channel: 'desktop',
      });
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-confirmation-card"]')
      ).toBeNull();
    });

    // İptal akışı ve busy iken disabled durumu
    eventListeners[0]?.({
      type: 'state',
      channel: 'desktop',
      state: {
        ...currentState,
        busy: true,
        pendingConfirmation: {
          id: 'conf-99',
          actionType: 'restart_service',
          summary: 'Servisi yeniden başlatayım mı?',
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
      },
    });

    await vi.waitFor(() => {
      const approveBtn = screen.container.querySelector(
        '[data-testid="hey-sovra-overlay-confirm-approve"]'
      ) as HTMLButtonElement | null;
      const cancelBtn = screen.container.querySelector(
        '[data-testid="hey-sovra-overlay-confirm-cancel"]'
      ) as HTMLButtonElement | null;
      expect(approveBtn?.disabled).toBe(true);
      expect(cancelBtn?.disabled).toBe(true);
    });

    eventListeners[0]?.({
      type: 'state',
      channel: 'desktop',
      state: {
        ...currentState,
        busy: false,
        pendingConfirmation: {
          id: 'conf-99',
          actionType: 'restart_service',
          summary: 'Servisi yeniden başlatayım mı?',
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
      },
    });

    await vi.waitFor(() => {
      const cancelBtn = screen.container.querySelector(
        '[data-testid="hey-sovra-overlay-confirm-cancel"]'
      ) as HTMLButtonElement | null;
      expect(cancelBtn?.disabled).toBe(false);
    });

    await screen.getByTestId('hey-sovra-overlay-confirm-cancel').click();
    await vi.waitFor(() => {
      expect(resolveConfirmationSpy).toHaveBeenCalledWith({
        id: 'conf-99',
        approved: false,
        channel: 'desktop',
      });
    });
  });

  it('bekleyen ajan izinlerini şeritte listeler ve İzin Ver / Reddet ile resolveAgentPermission çağırır', async () => {
    currentState = {
      ...currentState,
      pendingPermissions: [
        {
          requestId: 'perm-1',
          conversationId: 'conv-a',
          projectName: 'Orkestra-ana',
          title: 'Komut çalıştırma izni',
          detail: 'pnpm test',
          createdAt: Date.now(),
        },
        {
          requestId: 'perm-2',
          conversationId: 'conv-b',
          projectName: 'Atlas',
          title: 'Dosya yazma izni',
          createdAt: Date.now(),
        },
      ],
    };
    const bridge: HeySovraOverlayHostBridge = {
      hide: vi.fn(),
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };
    const screen = await render(<HeySovraOverlayApp defaultVisible hostBridge={bridge} />);

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Orkestra-ana');
      expect(screen.container.textContent).toContain('Komut çalıştırma izni');
      expect(screen.container.textContent).toContain('Atlas');
      expect(screen.container.textContent).toContain('Dosya yazma izni');
    });

    await screen.getByTestId('hey-sovra-overlay-permission-allow-perm-1').click();
    await vi.waitFor(() => {
      expect(resolveAgentPermissionSpy).toHaveBeenCalledWith({
        requestId: 'perm-1',
        conversationId: 'conv-a',
        approved: true,
        channel: 'desktop',
      });
    });

    await screen.getByTestId('hey-sovra-overlay-permission-deny-perm-2').click();
    await vi.waitFor(() => {
      expect(resolveAgentPermissionSpy).toHaveBeenCalledWith({
        requestId: 'perm-2',
        conversationId: 'conv-b',
        approved: false,
        channel: 'desktop',
      });
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-permissions"]')
      ).toBeNull();
    });
  });

  it('Ekranı Göster ve Panoyu Ekle ile ek çiplerini yönetir, metin ve sesli gönderimde attachments iletir ve temizler', async () => {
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
    const bridge: HeySovraOverlayHostBridge = {
      hide: vi.fn(),
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };

    const screen = await render(
      <HeySovraOverlayApp defaultVisible hostBridge={bridge} voiceRecorder={fakeRecorder} />
    );

    await vi.waitFor(() => {
      expect(getStateSpy).toHaveBeenCalled();
    });

    await screen.getByTestId('hey-sovra-overlay-expand-composer').click();
    await screen.getByTestId('hey-sovra-overlay-capture-screen').click();
    await vi.waitFor(() => {
      expect(captureScreenContextSpy).toHaveBeenCalledTimes(1);
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-attachment-screenshot"]')
          ?.textContent
      ).toContain('Ekran görüntüsü');
    });

    await screen.getByTestId('hey-sovra-overlay-read-clipboard').click();
    await vi.waitFor(() => {
      expect(readClipboardContextSpy).toHaveBeenCalledTimes(1);
      const clipChip = screen.container.querySelector(
        '[data-testid="hey-sovra-overlay-attachment-clipboard"]'
      );
      expect(clipChip?.textContent).toContain('Pano');
      expect(clipChip?.textContent).toContain('pnpm --dir');
    });

    // Ekran görüntüsü çipini kaldır ve sadece pano ekiyle metin gönder
    await screen.getByRole('button', { name: 'Ekran görüntüsü ekini kaldır' }).click();
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-attachment-screenshot"]')
      ).toBeNull();
    });

    const inputEl = screen.getByLabelText("Sovra'ya mesaj yaz");
    await inputEl.fill('Bu komutu açıkla');
    await screen.getByTestId('hey-sovra-overlay-send').click();

    await vi.waitFor(() => {
      expect(sendMessageSpy).toHaveBeenCalledWith({
        text: 'Bu komutu açıkla',
        source: 'desktop',
        includeAudio: true,
        attachments: [
          {
            kind: 'clipboard',
            mimeType: 'text/plain',
            text: 'pnpm --dir apps/orkestra-desktop run typecheck',
          } satisfies HeySovraAttachment,
        ],
      });
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-attachments"]')
      ).toBeNull();
    });

    // Sesli gönderimde de ekli ekran görüntüsünü attachments ile gönder ve temizle
    await screen.getByTestId('hey-sovra-overlay-capture-screen').click();
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-attachment-screenshot"]')
      ).not.toBeNull();
    });

    await screen.getByTestId('hey-sovra-overlay-mic').click();
    await vi.waitFor(() => {
      expect(captured.current).not.toBeNull();
    });

    captured.current?.onComplete({
      pcm16Base64: btoa('voice-with-screen'),
      sampleRate: 16_000,
      durationMs: 1_200,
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
              kind: 'screenshot',
              mimeType: 'image/png',
              dataBase64: 'iVBORw0KGgo=',
              label: 'Ekran görüntüsü',
            },
          ],
        })
      );
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-attachments"]')
      ).toBeNull();
    });
  });

  it('parçalı (streaming) sesleri sırayla çalar, autoRelisten bitince 250ms sonra mikrofonu otomatik açar ve yazınca iptal eder', async () => {
    const createdAudios: FakeAudio[] = [];
    const audioPlayer = new HeySovraAudioPlayer({
      createAudio: () => {
        const audio = new FakeAudio();
        createdAudios.push(audio);
        return audio;
      },
      createObjectURL: () => `blob:overlay-chunk-${createdAudios.length}`,
      revokeObjectURL: vi.fn(),
    });
    const startRecorderSpy = vi.fn(async () => true);
    const fakeRecorder = {
      isRecording: false,
      start: startRecorderSpy,
      stop: vi.fn(),
      cancel: vi.fn(),
    } as unknown as HeySovraVoiceRecorder;
    const bridge: HeySovraOverlayHostBridge = {
      hide: vi.fn(),
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };

    await render(
      <HeySovraOverlayApp
        defaultVisible
        hostBridge={bridge}
        audioPlayer={audioPlayer}
        voiceRecorder={fakeRecorder}
      />
    );

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    const msg: HeySovraMessage = {
      id: 'a-clarify-1',
      role: 'assistant',
      text: 'Hangi projede çalışalım?',
      createdAt: Date.now(),
      source: 'wake-mac',
      intent: 'clarify',
    };

    // Görünürlük henüz güncellenmese bile dock'a ayrılan ses burada çalınmaz.
    eventListeners[0]?.({
      type: 'audio',
      channel: 'desktop',
      messageId: 'dock-only',
      audioBase64: btoa('dock-only'),
      audioMimeType: 'audio/wav',
    });
    expect(createdAudios).toHaveLength(0);

    eventListeners[0]?.({
      type: 'audio',
      channel: 'desktop',
      overlayActive: true,
      messageId: msg.id,
      turnId: 'turn-clarify-1',
      chunkIndex: 0,
      chunkCount: 2,
      isFinalChunk: false,
      audioBase64: btoa('part-0'),
      audioMimeType: 'audio/wav',
      state: { ...currentState, messages: [msg] },
    });
    eventListeners[0]?.({
      type: 'audio',
      channel: 'desktop',
      overlayActive: true,
      messageId: msg.id,
      turnId: 'turn-clarify-1',
      chunkIndex: 1,
      chunkCount: 2,
      isFinalChunk: true,
      autoRelisten: true,
      audioBase64: btoa('part-1'),
      audioMimeType: 'audio/wav',
      state: { ...currentState, messages: [msg] },
    });

    await vi.waitFor(() => {
      expect(createdAudios).toHaveLength(1);
    });

    // 0. parça bitince 1. parça kesintisiz başlamalı, henüz mikrofon açılmamalı.
    createdAudios[0]?.onended?.(new Event('ended'));
    await vi.waitFor(() => {
      expect(createdAudios).toHaveLength(2);
    });
    expect(startRecorderSpy).not.toHaveBeenCalled();

    // Son parça bitince 250ms echo guard sonrasında mikrofon otomatik açılmalı.
    createdAudios[1]?.onended?.(new Event('ended'));
    await vi.waitFor(
      () => {
        expect(startRecorderSpy).toHaveBeenCalledTimes(1);
      },
      { timeout: 1_000 }
    );
  });

  it('konuşurken mikrofon veya Space ile anında söz kesip (barge-in) kayda başlar, canlı 4 çubuk nabız ve ara transkript gösterir', async () => {
    const createdAudios: FakeAudio[] = [];
    const audioPlayer = new HeySovraAudioPlayer({
      createAudio: () => {
        const audio = new FakeAudio();
        createdAudios.push(audio);
        return audio;
      },
      createObjectURL: () => `blob:barge-${createdAudios.length}`,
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
    const bridge: HeySovraOverlayHostBridge = {
      hide: vi.fn(),
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };

    const screen = await render(
      <HeySovraOverlayApp
        defaultVisible
        hostBridge={bridge}
        audioPlayer={audioPlayer}
        voiceRecorder={fakeRecorder}
      />
    );

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    // Sovra konuşuyor durumuna geçsin
    eventListeners[0]?.({
      type: 'audio',
      channel: 'desktop',
      overlayActive: true,
      messageId: 'a-speak-1',
      turnId: 'turn-speak-1',
      chunkIndex: 0,
      chunkCount: 2,
      isFinalChunk: false,
      audioBase64: btoa('long-reply-0'),
      audioMimeType: 'audio/wav',
      state: { ...currentState, listeningState: 'speaking' },
    });

    await vi.waitFor(() => {
      const micBtn = screen.container.querySelector('[data-testid="hey-sovra-overlay-mic"]');
      expect(micBtn?.getAttribute('data-barge-in')).toBe('true');
      expect(micBtn?.getAttribute('aria-label')).toBe('Sözünü kes / Konuş');
    });

    // Yazı alanı dışında Space basınca anında sesi kesip kayda geçmeli
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));

    await vi.waitFor(() => {
      expect(createdAudios[0]?.pause).toHaveBeenCalledTimes(1);
      expect(cancelListenSpy).toHaveBeenCalledWith({ channel: 'desktop' });
      expect(fakeRecorder.start).toHaveBeenCalledTimes(1);
    });

    // 4 çubuklu monokrom ses nabzı ve canlı ara transkript görünmeli
    captured.current?.onLevel?.(0.75);
    captured.current?.onPartialPcm?.('A'.repeat(64));

    await vi.waitFor(() => {
      const pulse = screen.container.querySelector('[data-testid="hey-sovra-overlay-voice-pulse"]');
      expect(pulse?.querySelectorAll('span').length).toBe(4);
      expect(transcribePartialSpy).toHaveBeenCalledWith({
        pcmBase64: 'A'.repeat(64),
        sampleRate: 16_000,
        channel: 'desktop',
      });
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-interim-transcript"]')
          ?.textContent
      ).toContain('Orkestra testlerini çalıştır');
    });

    eventListeners[0]?.({ type: 'state', channel: 'desktop', daemonCapturing: true, text: 'Bugün hava' });
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="hey-sovra-overlay-interim-transcript"] strong')?.textContent).toBe('hava');
    });
  });

  it('canlı diktede onLiveTranscript gösterir, liveTranscript ile processVoiceClip atlayıp doğrudan sendMessage çağırır ve reply-delta akışını balon olarak çizer', async () => {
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
    const bridge: HeySovraOverlayHostBridge = {
      hide: vi.fn(),
      focus: vi.fn(),
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };

    const screen = await render(
      <HeySovraOverlayApp
        defaultVisible
        hostBridge={bridge}
        voiceRecorder={fakeRecorder}
        streamingDictationClient={null}
      />
    );

    await vi.waitFor(() => {
      expect(eventListeners.length).toBe(1);
    });

    await screen.getByTestId('hey-sovra-overlay-mic').click();
    await vi.waitFor(() => {
      expect(captured.current).not.toBeNull();
    });

    captured.current?.onLiveTranscript?.('Huawei ne durumda');
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-interim-transcript"]')
          ?.textContent
      ).toContain('Huawei ne durumda');
    });

    recordingActive = false;
    captured.current?.onComplete({
      pcm16Base64: '',
      sampleRate: 16_000,
      durationMs: 900,
      hadSpeech: true,
      reason: 'silence',
      liveTranscript: 'Huawei ne durumda',
    });

    await vi.waitFor(() => {
      expect(sendMessageSpy).toHaveBeenCalledWith({
        text: 'Huawei ne durumda',
        source: 'desktop',
        includeAudio: true,
      });
      expect(processVoiceClipSpy).not.toHaveBeenCalled();
    });

    // reply-delta olayı canlı akan asistan balonunu gösterir, final reply gelince temizler
    eventListeners[0]?.({
      type: 'reply-delta',
      channel: 'desktop',
      turnId: 'turn-live-1',
      text: 'Huawei sunucusu ayakta, ',
      overlayActive: true,
    });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-streaming-reply"]')
          ?.textContent
      ).toContain('Huawei sunucusu ayakta,');
    });

    eventListeners[0]?.({
      type: 'reply',
      channel: 'desktop',
      turnId: 'turn-live-1',
      overlayActive: true,
      message: {
        id: 'turn-live-1',
        role: 'assistant',
        text: 'Huawei sunucusu ayakta, tüm servisler sağlıklı.',
        createdAt: Date.now(),
        source: 'desktop',
        intent: 'chat',
      },
      state: {
        ...currentState,
        messages: [
          ...currentState.messages,
          {
            id: 'turn-live-1',
            role: 'assistant',
            text: 'Huawei sunucusu ayakta, tüm servisler sağlıklı.',
            createdAt: Date.now(),
            source: 'desktop',
            intent: 'chat',
          },
        ],
      },
    });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="hey-sovra-overlay-streaming-reply"]')
      ).toBeNull();
      expect(screen.container.textContent).toContain('tüm servisler sağlıklı.');
    });
  });

  it('kompakt Siri kapsülü boş alandan sürüklenince moveBy çağırır, buton tıklamasında sürüklemez ve manuel kayıtta ses kimliğini yeniden sınamaz', async () => {
    currentState = {
      ...currentState,
      speakerLockEnabled: true,
      speakerEnrolled: true,
    };
    const moveBySpy = vi.fn();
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
    const bridge: HeySovraOverlayHostBridge = {
      hide: vi.fn(),
      focus: vi.fn(),
      setIgnoreMouseEvents: vi.fn(),
      moveBy: moveBySpy,
      openMainWindow: vi.fn(),
      openTask: vi.fn(),
    };

    const screen = await render(
      <HeySovraOverlayApp defaultVisible hostBridge={bridge} voiceRecorder={fakeRecorder} />
    );

    await vi.waitFor(() => {
      expect(getStateSpy).toHaveBeenCalled();
    });

    const card = screen.container.querySelector(
      '[data-testid="hey-sovra-overlay-card"]'
    ) as HTMLElement | null;
    expect(card?.getAttribute('data-surface-mode')).toBe('compact');

    // Boş kapsül alanından tutup sürükleyince moveBy({ dx, dy }) gönderilmeli.
    card?.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 11,
        clientX: 100,
        clientY: 40,
      })
    );
    for (let x = 99; x > 60; x--) {
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 11,
          clientX: x,
          clientY: 65,
        })
      );
    }
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        button: 0,
        pointerId: 11,
        clientX: 60,
        clientY: 95,
      })
    );
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 11,
        clientX: 60,
        clientY: 95,
      })
    );

    await new Promise<void>((done) => requestAnimationFrame(() => done()));
    expect(moveBySpy).toHaveBeenCalledExactlyOnceWith({ dx: -40, dy: 55 });

    // Mikrofon düğmesine tıklayınca sürükleme tetiklenmemeli ve konuşmacı kilidi devrede olmalı.
    moveBySpy.mockClear();
    await screen.getByTestId('hey-sovra-overlay-mic').click();
    await vi.waitFor(() => {
      expect(captured.current).not.toBeNull();
    });
    expect(moveBySpy).not.toHaveBeenCalled();
    expect(captured.current).not.toHaveProperty('verifySpeakerChunk');
  });
});
