// @vitest-environment jsdom
import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MOBILE_DOCK_POSITION,
  HEY_SOVRA_MOBILE_DOCK_STORAGE_KEY,
  HEY_SOVRA_MOBILE_ORB_SIZE,
  HEY_SOVRA_MOBILE_REVEAL_GAP,
  HeySovraAssistant,
  HeySovraOrb,
  loadMobileDockPosition,
  MOBILE_ORB_SNAP_TRANSITION,
  resolveMobileOrbCoords,
  saveMobileDockPosition,
  snapMobileOrbToNearestEdge,
} from './HeySovraAssistant';
import type { HeySovraConnection } from '@/core/hey-sovra';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function createPointerEvent(
  type: string,
  options: {
    clientX: number;
    clientY: number;
    pointerId?: number;
    pointerType?: string;
    button?: number;
  }
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: options.clientX,
    clientY: options.clientY,
    button: options.button ?? 0,
  });
  Object.defineProperty(event, 'pointerId', { value: options.pointerId ?? 1 });
  Object.defineProperty(event, 'pointerType', { value: options.pointerType ?? 'touch' });
  return event;
}

function mountOrb(
  props?: Partial<Parameters<typeof HeySovraOrb>[0]>,
  onRender?: () => void
): HTMLButtonElement {
  activeHost = document.createElement('div');
  document.body.appendChild(activeHost);
  activeRoot = createRoot(activeHost);
  const orb = (
    <HeySovraOrb
      inChat={false}
      listening={false}
      thinking={false}
      speaking={false}
      wakeArmed
      offline={false}
      onOpen={() => undefined}
      {...props}
    />
  );
  act(() => {
    activeRoot?.render(
      onRender ? (
        <Profiler id="hey-sovra-orb" onRender={() => onRender()}>
          {orb}
        </Profiler>
      ) : (
        orb
      )
    );
  });
  const button = activeHost.querySelector('button.hey-sovra-orb');
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error('HeySovraOrb button mount edilemedi');
  }
  return button;
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  if (activeHost) {
    activeHost.remove();
    activeHost = null;
  }
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('HeySovraOrb mobile edge dock and logo', () => {
  it('renders the real Sovra logo in peek state by default and keeps it visible with active ring', () => {
    const idleHtml = renderToStaticMarkup(
      <HeySovraOrb
        inChat={false}
        listening={false}
        thinking={false}
        speaking={false}
        wakeArmed
        offline={false}
        onOpen={() => undefined}
      />
    );
    expect(idleHtml).toContain('data-dock-edge="right"');
    expect(idleHtml).toContain('data-peek-state="peek"');
    expect(idleHtml).toContain('class="hey-sovra-orb-logo"');
    expect(idleHtml).toContain('<img ');
    expect(idleHtml).not.toContain('hey-sovra-orb-ring');
    expect(idleHtml).toContain('hey-sovra-orb-dot');

    const activeHtml = renderToStaticMarkup(
      <HeySovraOrb
        inChat={false}
        listening
        thinking={false}
        speaking={false}
        wakeArmed
        offline={false}
        onOpen={() => undefined}
      />
    );
    expect(activeHtml).toContain('data-peek-state="expanded"');
    expect(activeHtml).toContain('hey-sovra-orb-ring');
    expect(activeHtml).toContain('class="hey-sovra-orb-logo"');
  });

  it('tucks ~42% into the docked edge when idle and springs fully inside when revealed', () => {
    const viewport = { width: 390, height: 844 };

    const rightPeek = resolveMobileOrbCoords({
      position: { edge: 'right', ratioY: 0.72 },
      viewport,
      inChat: false,
      revealed: false,
    });
    expect(rightPeek.x).toBe(390 - HEY_SOVRA_MOBILE_ORB_SIZE + 20);

    const rightExpanded = resolveMobileOrbCoords({
      position: { edge: 'right', ratioY: 0.72 },
      viewport,
      inChat: false,
      revealed: true,
    });
    expect(rightExpanded.x).toBe(390 - HEY_SOVRA_MOBILE_ORB_SIZE - HEY_SOVRA_MOBILE_REVEAL_GAP);

    const leftPeek = resolveMobileOrbCoords({
      position: { edge: 'left', ratioY: 0.5 },
      viewport,
      inChat: false,
      revealed: false,
    });
    expect(leftPeek.x).toBe(-20);

    const leftExpanded = resolveMobileOrbCoords({
      position: { edge: 'left', ratioY: 0.5 },
      viewport,
      inChat: false,
      revealed: true,
    });
    expect(leftExpanded.x).toBe(HEY_SOVRA_MOBILE_REVEAL_GAP);

    // Aktif sohbette en alt konum klavye ve gönder alanının üstünde güvenli kalır.
    const inChatBottom = resolveMobileOrbCoords({
      position: { edge: 'right', ratioY: 0.99 },
      viewport,
      inChat: true,
      revealed: false,
    });
    expect(inChatBottom.y).toBeLessThanOrEqual(844 - 132 - HEY_SOVRA_MOBILE_ORB_SIZE);
  });

  it('snaps to the nearest horizontal edge when released after drag', () => {
    const viewport = { width: 400, height: 800 };

    const leftSnap = snapMobileOrbToNearestEdge({
      centerX: 110,
      centerY: 320,
      viewport,
      inChat: false,
    });
    expect(leftSnap.edge).toBe('left');
    expect(leftSnap.ratioY).toBeCloseTo(0.4, 2);

    const rightSnap = snapMobileOrbToNearestEdge({
      centerX: 290,
      centerY: 600,
      viewport,
      inChat: false,
    });
    expect(rightSnap.edge).toBe('right');
    expect(rightSnap.ratioY).toBeCloseTo(0.75, 2);
  });

  it('persists dock position safely in localStorage under hey-sovra-mobile-dock-v2', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
      },
    });

    expect(loadMobileDockPosition()).toEqual(DEFAULT_MOBILE_DOCK_POSITION);

    saveMobileDockPosition({ edge: 'left', ratioY: 0.35 });
    expect(store.has(HEY_SOVRA_MOBILE_DOCK_STORAGE_KEY)).toBe(true);
    expect(loadMobileDockPosition()).toEqual({ edge: 'left', ratioY: 0.35 });

    // Bozuk JSON güvenli biçimde varsayılana düşer.
    store.set(HEY_SOVRA_MOBILE_DOCK_STORAGE_KEY, '{bad-json');
    expect(loadMobileDockPosition()).toEqual(DEFAULT_MOBILE_DOCK_POSITION);
  });

  it('mutates translate3d directly during drag with subpixel precision and zero React re-renders', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    let renderCount = 0;
    const onOpen = vi.fn();
    const button = mountOrb({ onOpen }, () => {
      renderCount += 1;
    });

    const initialSnapped = resolveMobileOrbCoords({
      position: DEFAULT_MOBILE_DOCK_POSITION,
      viewport: { width: 390, height: 844 },
      inChat: false,
      revealed: false,
    });
    expect(button.style.transform).toBe(`translate3d(${initialSnapped.x}px, ${initialSnapped.y}px, 0)`);
    expect(button.style.transition).toBe(MOBILE_ORB_SNAP_TRANSITION);

    const rendersBeforeDrag = renderCount;

    act(() => {
      button.dispatchEvent(createPointerEvent('pointerdown', { clientX: 370, clientY: 600 }));
    });
    expect(renderCount).toBe(rendersBeforeDrag);

    // İlk eşiği geçişte yalnızca bir kez is-dragging state'i açılır ve DOM anında güncellenir.
    act(() => {
      button.dispatchEvent(createPointerEvent('pointermove', { clientX: 250.5, clientY: 420.25 }));
    });
    expect(button.classList.contains('is-dragging')).toBe(true);
    expect(button.style.transition).toBe('none');
    expect(button.style.transform).toBe('translate3d(226.5px, 396.25px, 0) scale(1.05)');
    const rendersAfterDragStart = renderCount;
    expect(rendersAfterDragStart).toBe(rendersBeforeDrag + 1);

    // Parmak hareketi sürerken (button + window olayları dahil) sıfır React re-render olur.
    const moves = [
      { clientX: 210.25, clientY: 380.75, target: button },
      { clientX: 180.5, clientY: 340.5, target: window },
      { clientX: 140.75, clientY: 310.25, target: button },
      { clientX: 100.25, clientY: 290.5, target: window },
    ];
    for (const step of moves) {
      act(() => {
        step.target.dispatchEvent(
          createPointerEvent('pointermove', { clientX: step.clientX, clientY: step.clientY })
        );
      });
      const expectedX = step.clientX - HEY_SOVRA_MOBILE_ORB_SIZE / 2;
      const expectedY = step.clientY - HEY_SOVRA_MOBILE_ORB_SIZE / 2;
      expect(button.style.transition).toBe('none');
      expect(button.style.transform).toBe(`translate3d(${expectedX}px, ${expectedY}px, 0) scale(1.05)`);
    }

    expect(renderCount).toBe(rendersAfterDragStart);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('snaps smoothly to the nearest edge with MOBILE_ORB_SNAP_TRANSITION on release (both opposite and same edge)', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    const onOpen = vi.fn();
    const button = mountOrb({ onOpen });

    // Sağdan sol yarıya sürükleyip window pointerup ile bırak.
    act(() => {
      button.dispatchEvent(createPointerEvent('pointerdown', { clientX: 370, clientY: 600 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 90.5, clientY: 320.5 }));
    });
    expect(button.style.transition).toBe('none');
    expect(button.style.transform).toBe('translate3d(66.5px, 296.5px, 0) scale(1.05)');

    act(() => {
      window.dispatchEvent(createPointerEvent('pointerup', { clientX: 90.5, clientY: 320.5 }));
    });

    const expectedLeftDock = snapMobileOrbToNearestEdge({
      centerX: 90.5,
      centerY: 320.5,
      viewport: { width: 390, height: 844 },
      inChat: false,
    });
    const expectedLeftCoords = resolveMobileOrbCoords({
      position: expectedLeftDock,
      viewport: { width: 390, height: 844 },
      inChat: false,
      revealed: false,
    });
    expect(button.getAttribute('data-dock-edge')).toBe('left');
    expect(button.classList.contains('is-dragging')).toBe(false);
    expect(button.style.transition).toBe(MOBILE_ORB_SNAP_TRANSITION);
    expect(button.style.transform).toBe(
      `translate3d(${expectedLeftCoords.x}px, ${expectedLeftCoords.y}px, 0)`
    );
    expect(loadMobileDockPosition()).toEqual(expectedLeftDock);
    expect(onOpen).not.toHaveBeenCalled();

    // Aynı kenara (sol kenardan biraz çekip yine sol yarıda) bırakıldığında da snap transition uygulanır.
    act(() => {
      button.dispatchEvent(
        createPointerEvent('pointerdown', { pointerId: 2, clientX: 12, clientY: 320 })
      );
      button.dispatchEvent(
        createPointerEvent('pointermove', { pointerId: 2, clientX: 74.5, clientY: 320.5 })
      );
    });
    expect(button.style.transition).toBe('none');
    expect(button.style.transform).toBe('translate3d(50.5px, 296.5px, 0) scale(1.05)');

    act(() => {
      button.dispatchEvent(
        createPointerEvent('pointerup', { pointerId: 2, clientX: 74.5, clientY: 320.5 })
      );
    });
    expect(button.getAttribute('data-dock-edge')).toBe('left');
    expect(button.style.transition).toBe(MOBILE_ORB_SNAP_TRANSITION);
    expect(button.style.transform).toBe(
      `translate3d(${expectedLeftCoords.x}px, ${expectedLeftCoords.y}px, 0)`
    );
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('opens on tap below drag threshold and cleans up window listeners on unmount', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    const onOpen = vi.fn();
    const button = mountOrb({ onOpen });

    act(() => {
      button.dispatchEvent(createPointerEvent('pointerdown', { pointerId: 3, clientX: 370, clientY: 600 }));
      button.dispatchEvent(createPointerEvent('pointermove', { pointerId: 3, clientX: 372, clientY: 601 }));
      button.dispatchEvent(createPointerEvent('pointerup', { pointerId: 3, clientX: 372, clientY: 601 }));
    });
    expect(onOpen).toHaveBeenCalledTimes(1);

    // Sürükleme ortasında unmount olunca kalan window dinleyicisi hata üretmez.
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    act(() => {
      button.dispatchEvent(createPointerEvent('pointerdown', { pointerId: 4, clientX: 370, clientY: 600 }));
    });
    act(() => {
      activeRoot?.unmount();
      activeRoot = null;
    });
    expect(removeSpy).toHaveBeenCalledWith('pointermove', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith('pointerup', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith('pointercancel', expect.any(Function));
    removeSpy.mockRestore();
  });
});

describe('HeySovraAssistant announcements and task completion toggle', () => {
  it('auto-plays announcement audio even while the drawer is closed and toggles announceTaskCompletions via RPC', async () => {
    const calls: Array<{ path: string; input: unknown }> = [];
    let pushedEvent: ((update: { delta?: unknown }) => void) | null = null;
    const connection: HeySovraConnection = {
      async call(path, input) {
        calls.push({ path, input });
        if (path === 'heySovra.getState') {
          return {
            messages: [],
            settings: {
              wakeWordEnabled: false,
              autoSpeakReplies: true,
              announceTaskCompletions: true,
              modelId: 'gemini-4-hydrogen-low',
            },
            busy: false,
            conversations: [],
          };
        }
        if (path === 'heySovra.setSettings') {
          const payload = input as { announceTaskCompletions?: boolean };
          return {
            messages: [],
            settings: {
              wakeWordEnabled: false,
              autoSpeakReplies: true,
              announceTaskCompletions: payload.announceTaskCompletions ?? true,
              modelId: 'gemini-4-hydrogen-low',
            },
            busy: false,
            conversations: [],
          };
        }
        return {};
      },
      async attach(_topic, push) {
        pushedEvent = push;
        return () => {
          pushedEvent = null;
        };
      },
    };

    const playedUrls: string[] = [];
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => `blob:ann-${playedUrls.length + 1}`);
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    class FakeAudio {
      src: string;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.src = url;
      }
      play() {
        playedUrls.push(this.src);
        return Promise.resolve();
      }
      pause() {
        // no-op
      }
    }
    vi.stubGlobal('Audio', FakeAudio);

    activeHost = document.createElement('div');
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    await act(async () => {
      activeRoot?.render(
        <HeySovraAssistant
          connection={connection}
          hosts={[]}
          connected
          inChat={false}
          onOpenConversation={() => undefined}
        />
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Çekmece kapalıyken normal audio çalınmaz, desktop anonsu çalınmaz, mobil anons otomatik çalınır.
    expect(activeHost.querySelector('.hey-sovra-sheet')).toBeNull();

    await act(async () => {
      pushedEvent?.({
        delta: {
          event: {
            type: 'audio',
            channel: 'desktop',
            announcement: true,
            messageId: 'ann-desktop',
            audioBase64: 'UklGRg==',
            audioMimeType: 'audio/wav',
          },
        },
      });
      pushedEvent?.({
        delta: {
          event: {
            type: 'audio',
            channel: 'mobile',
            announcement: false,
            messageId: 'reply-closed',
            audioBase64: 'UklGRg==',
            audioMimeType: 'audio/wav',
          },
        },
      });
      await Promise.resolve();
    });
    expect(playedUrls).toHaveLength(0);

    await act(async () => {
      pushedEvent?.({
        delta: {
          event: {
            type: 'audio',
            channel: 'mobile',
            announcement: true,
            announcementText: 'İş tamamlandı.',
            messageId: 'ann-mobile-1',
            audioBase64: 'UklGRg==',
            audioMimeType: 'audio/wav',
          },
        },
      });
      // Aynı messageId ikinci kez çalınmamalı.
      pushedEvent?.({
        delta: {
          event: {
            type: 'audio',
            channel: 'mobile',
            announcement: true,
            announcementText: 'İş tamamlandı.',
            messageId: 'ann-mobile-1',
            audioBase64: 'UklGRg==',
            audioMimeType: 'audio/wav',
          },
        },
      });
      await Promise.resolve();
    });
    expect(playedUrls).toHaveLength(1);

    // Çekmeceyi aç ve "Biten cevapları otomatik söyle" anahtarını kapat.
    const orb = activeHost.querySelector('button.hey-sovra-orb');
    expect(orb).not.toBeNull();
    await act(async () => {
      orb?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const toggle = activeHost.querySelector(
      'button[aria-label="Biten cevapları otomatik söyle"]'
    ) as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    expect(toggle?.textContent).toBe('Açık');

    await act(async () => {
      toggle?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toContainEqual({
      path: 'heySovra.setSettings',
      input: { announceTaskCompletions: false, channel: 'mobile' },
    });
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    expect(toggle?.textContent).toBe('Kapalı');

    createObjectUrlSpy.mockRestore();
    revokeObjectUrlSpy.mockRestore();
  });

  it('allows selecting task agent, model, effort, permission mode, and Atlas access in mobile drawer', async () => {
    const calls: Array<{ path: string; input: unknown }> = [];
    const baseState = {
      messages: [],
      wakeWordEnabled: false,
      autoSpeakReplies: true,
      announceTaskCompletions: true,
      atlasAccessEnabled: true,
      dispatchProvider: null as string | null,
      dispatchModel: null as string | null,
      dispatchEffort: null as string | null,
      dispatchPermissionMode: null as string | null,
      dispatchAgents: [
        {
          id: 'antigravity',
          name: 'Antigravity',
          models: [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (Yüksek)' }],
          efforts: [{ id: 'high', name: 'Yüksek' }],
        },
      ],
      modelId: 'gemini-4-hydrogen-low',
      busy: false,
      conversations: [],
    };
    const connection: HeySovraConnection = {
      async call(path, input) {
        calls.push({ path, input });
        if (path === 'heySovra.getState') {
          return { ...baseState };
        }
        if (path === 'heySovra.setSettings') {
          const patch = input as Record<string, unknown>;
          return { ...baseState, ...patch };
        }
        return {};
      },
      async attach() {
        return () => {};
      },
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    activeRoot = createRoot(host);
    activeHost = host;
    await act(async () => {
      activeRoot?.render(
        <HeySovraAssistant
          connection={connection}
          hosts={[]}
          connected={true}
          inChat={false}
          onOpenConversation={vi.fn()}
        />
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const orb = host.querySelector('button.hey-sovra-orb') as HTMLButtonElement | null;
    await act(async () => {
      orb?.click();
      await Promise.resolve();
    });

    const summaryBtn = host.querySelector('button.hey-sovra-config-summary') as HTMLButtonElement | null;
    expect(summaryBtn).not.toBeNull();
    await act(async () => {
      summaryBtn?.click();
      await Promise.resolve();
    });

    const atlasSwitch = host.querySelector(
      'button[aria-label="Atlas hafıza erişimi"]'
    ) as HTMLButtonElement | null;
    expect(atlasSwitch).not.toBeNull();
    await act(async () => {
      atlasSwitch?.click();
      await Promise.resolve();
    });
    expect(calls).toContainEqual({
      path: 'heySovra.setSettings',
      input: { atlasAccessEnabled: false, channel: 'mobile' },
    });

    const providerSelect = host.querySelector(
      'select[aria-label="Sesli görev ajanı"]'
    ) as HTMLSelectElement | null;
    expect(providerSelect).not.toBeNull();
    await act(async () => {
      if (providerSelect) {
        providerSelect.value = 'antigravity';
        providerSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await Promise.resolve();
    });
    expect(calls).toContainEqual({
      path: 'heySovra.setSettings',
      input: {
        dispatchProvider: 'antigravity',
        dispatchModel: null,
        dispatchEffort: null,
        channel: 'mobile',
      },
    });
  });

  it('closes the mobile drawer automatically when sendMessage, reply event, or native event signals sessionEnded', async () => {
    const calls: Array<{ path: string; input: unknown }> = [];
    let pushedEvent: ((update: { delta?: unknown }) => void) | null = null;
    const nativeListeners = new Set<(event: Event) => void>();
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    const addSpy = vi
      .spyOn(window, 'addEventListener')
      .mockImplementation((type, listener, options) => {
        if (type === 'sovra:hey-sovra' && typeof listener === 'function') {
          nativeListeners.add(listener as (event: Event) => void);
          return;
        }
        origAdd(type, listener as EventListenerOrEventListenerObject, options);
      });
    const removeSpy = vi
      .spyOn(window, 'removeEventListener')
      .mockImplementation((type, listener, options) => {
        if (type === 'sovra:hey-sovra' && typeof listener === 'function') {
          nativeListeners.delete(listener as (event: Event) => void);
          return;
        }
        origRemove(type, listener as EventListenerOrEventListenerObject, options);
      });

    const connection: HeySovraConnection = {
      async call(path, input) {
        calls.push({ path, input });
        if (path === 'heySovra.getState') {
          return {
            messages: [],
            conversations: [],
            settings: { wakeWordEnabled: false, autoSpeakReplies: false, announceTaskCompletions: true },
            busy: false,
          };
        }
        if (path === 'heySovra.sendMessage') {
          return {
            success: true,
            data: {
              sessionEnded: true,
              message: {
                id: 'm-close-1',
                role: 'assistant',
                text: 'Tamamdır, konuşmayı kapattım.',
                createdAt: Date.now(),
                intent: 'end_conversation',
              },
              state: {
                messages: [],
                conversations: [],
                settings: { wakeWordEnabled: false, autoSpeakReplies: false, announceTaskCompletions: true },
                busy: false,
              },
            },
          };
        }
        return {};
      },
      async attach(_topic, push) {
        pushedEvent = push;
        return () => undefined;
      },
    };

    activeHost = document.createElement('div');
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    await act(async () => {
      activeRoot?.render(
        <HeySovraAssistant
          connection={connection}
          hosts={[]}
          connected
          inChat={false}
          onOpenConversation={() => undefined}
        />
      );
      await Promise.resolve();
    });

    const openDrawer = async () => {
      const orb = activeHost?.querySelector('button.hey-sovra-orb') as HTMLButtonElement | null;
      expect(orb).not.toBeNull();
      await act(async () => {
        orb?.click();
        await Promise.resolve();
      });
      expect(activeHost?.querySelector('[role="dialog"]')).not.toBeNull();
    };

    // 1) Kullanıcı "konuşmayı bitireyim" gönderince çekmece otomatik kapanmalı.
    await openDrawer();
    const input = activeHost.querySelector('input.hey-sovra-input') as HTMLInputElement | null;
    const form = activeHost.querySelector('form.hey-sovra-composer') as HTMLFormElement | null;
    expect(input).not.toBeNull();
    expect(form).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'konuşmayı bitireyim');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(activeHost.querySelector('[role="dialog"]')).toBeNull();

    // 2) Canlı reply olayı sessionEnded: true ile geldiğinde açık çekmece kapanmalı.
    await openDrawer();
    await act(async () => {
      pushedEvent?.({
        delta: {
          event: {
            type: 'reply',
            channel: 'mobile',
            sessionEnded: true,
            message: {
              id: 'm-close-2',
              role: 'assistant',
              text: 'Görüşürüz, konuşmayı kapattım.',
              createdAt: Date.now(),
              intent: 'end_conversation',
            },
            state: { messages: [] },
          },
        },
      });
      await Promise.resolve();
    });
    expect(activeHost.querySelector('[role="dialog"]')).toBeNull();

    // 3) Native köprüden sessionEnded: true olayı geldiğinde açık çekmece kapanmalı.
    await openDrawer();
    await act(async () => {
      for (const fn of nativeListeners) {
        fn({
          detail: {
            type: 'reply',
            supported: true,
            enabled: true,
            running: true,
            state: 'listening',
            sessionEnded: true,
          },
        } as unknown as Event);
      }
      await Promise.resolve();
    });
    expect(activeHost.querySelector('[role="dialog"]')).toBeNull();
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it('shows overlay permission button when native wake is enabled without SYSTEM_ALERT_WINDOW', async () => {
    const reqOverlaySpy = vi.fn(() => true);
    (window as unknown as { SovraHeySovra?: Record<string, unknown> }).SovraHeySovra = {
      getStatusJson: () =>
        JSON.stringify({
          supported: true,
          enabled: true,
          running: true,
          hasMicPermission: true,
          hasOverlayPermission: false,
          ignoringBatteryOptimizations: true,
          speakWhenLocked: true,
          state: 'listening',
          lastTranscript: '',
          lastReply: '',
          lastError: '',
          lastConversationId: '',
          lastHostId: '',
        }),
      requestOverlayPermission: reqOverlaySpy,
    };

    const connection: HeySovraConnection = {
      call: vi.fn(async () => ({
        messages: [],
        settings: {
          wakeWordEnabled: false,
          autoSpeakReplies: true,
          announceTaskCompletions: true,
          atlasAccessEnabled: true,
          dispatchProvider: null,
          dispatchModel: null,
          dispatchEffort: null,
          dispatchPermissionMode: null,
          modelId: 'gemini-4-hydrogen-low',
        },
        busy: false,
        modelLabel: 'Hydrogen',
        conversations: [],
        dispatchAgents: [],
      })),
      attach: vi.fn(async () => () => {}),
    };

    activeHost = document.createElement('div');
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    await act(async () => {
      activeRoot?.render(
        <HeySovraAssistant
          connection={connection}
          hosts={[]}
          connected={true}
          inChat={false}
          onOpenConversation={() => {}}
        />
      );
      await Promise.resolve();
    });

    const orb = activeHost.querySelector('button.hey-sovra-orb') as HTMLButtonElement | null;
    await act(async () => {
      orb?.click();
      await Promise.resolve();
    });

    const btn = Array.from(activeHost.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Üstte göster izni')
    ) as HTMLButtonElement | undefined;
    expect(btn).toBeDefined();
    await act(async () => {
      btn?.click();
    });
    expect(reqOverlaySpy).toHaveBeenCalledTimes(1);

    delete (window as unknown as { SovraHeySovra?: unknown }).SovraHeySovra;
  });
});
