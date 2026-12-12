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
import { HeySovraSettingsSection, resolveHeySovraStatusBadge } from './HeySovraSettingsSection';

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
  it('renders the real Sovra logo fully visible by default and keeps it visible with active ring', () => {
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
    expect(idleHtml).toContain('data-peek-state="visible"');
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

  it('keeps the orb fully visible inside both edges without clipping into screen borders', () => {
    const viewport = { width: 390, height: 844 };

    const rightIdle = resolveMobileOrbCoords({
      position: { edge: 'right', ratioY: 0.72 },
      viewport,
      inChat: false,
      revealed: false,
    });
    expect(rightIdle.x).toBe(390 - HEY_SOVRA_MOBILE_ORB_SIZE - HEY_SOVRA_MOBILE_REVEAL_GAP);

    const rightExpanded = resolveMobileOrbCoords({
      position: { edge: 'right', ratioY: 0.72 },
      viewport,
      inChat: false,
      revealed: true,
    });
    expect(rightExpanded.x).toBe(390 - HEY_SOVRA_MOBILE_ORB_SIZE - HEY_SOVRA_MOBILE_REVEAL_GAP);

    const leftIdle = resolveMobileOrbCoords({
      position: { edge: 'left', ratioY: 0.5 },
      viewport,
      inChat: false,
      revealed: false,
    });
    expect(leftIdle.x).toBe(HEY_SOVRA_MOBILE_REVEAL_GAP);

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
    expect(button.style.transform).toBe('translate3d(224.5px, 394.25px, 0) scale(1.05)');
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
    expect(button.style.transform).toBe('translate3d(64.5px, 294.5px, 0) scale(1.05)');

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
    expect(button.style.transform).toBe('translate3d(48.5px, 294.5px, 0) scale(1.05)');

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

    // Çekmeceyi aç: ayarlar varsayılan olarak gizli, üst çubuktaki Ayarlar düğmesiyle açılır.
    const orb = activeHost.querySelector('button.hey-sovra-orb');
    expect(orb).not.toBeNull();
    await act(async () => {
      orb?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(activeHost.querySelector('.hey-sovra-settings-drawer')).toBeNull();
    expect(activeHost.querySelector('.hey-sovra-live-orb')).not.toBeNull();
    const settingsBtn = activeHost.querySelector(
      'button[aria-label="Ayarlar"]'
    ) as HTMLButtonElement | null;
    expect(settingsBtn).not.toBeNull();
    await act(async () => {
      settingsBtn?.click();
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

    // Ayarlar çekmecesini aç
    const settingsToggle = host.querySelector(
      'button[aria-label="Ayarlar"]'
    ) as HTMLButtonElement | null;
    expect(settingsToggle).not.toBeNull();
    await act(async () => {
      settingsToggle?.click();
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

    // Üstte göster izni eksikse Ayarlar düğmesinde uyarı noktası görünür, açılınca izin düğmesi çıkar.
    expect(activeHost.querySelector('.hey-sovra-icon-alert-dot')).not.toBeNull();
    const settingsToggle = activeHost.querySelector(
      'button[aria-label="Ayarlar"]'
    ) as HTMLButtonElement | null;
    expect(settingsToggle).not.toBeNull();
    await act(async () => {
      settingsToggle?.click();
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

  it('syncs empty hosts on unpair, forwards preferred host & hostId on open, shows host badge, and deduplicates native-spoken messageId', async () => {
    const syncHosts = vi.fn(() => true);
    const setPreferredHostId = vi.fn();
    const onOpenConversation = vi.fn();
    let pushedEvent: ((update: { delta?: unknown }) => void) | null = null;
    const playedUrls: string[] = [];
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => `blob:dedup-${playedUrls.length + 1}`);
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
      pause() {}
    }
    vi.stubGlobal('Audio', FakeAudio);

    (window as unknown as { SovraHeySovra?: Record<string, unknown> }).SovraHeySovra = {
      getStatusJson: () =>
        JSON.stringify({
          supported: true,
          enabled: true,
          running: true,
          hasMicPermission: true,
          hasOverlayPermission: true,
          ignoringBatteryOptimizations: true,
          speakWhenLocked: true,
          state: 'listening',
          activeHostId: 'huawei-1',
          activeHostName: 'Huawei',
        }),
      syncHosts,
      setPreferredHostId,
      consumePendingOpen: () => '',
    };

    const connection: HeySovraConnection = {
      call: vi.fn(async () => ({
        messages: [],
        settings: {
          wakeWordEnabled: false,
          autoSpeakReplies: true,
          announceTaskCompletions: true,
          modelId: 'gemini-4-hydrogen-low',
        },
        busy: false,
        conversations: [],
      })),
      attach: vi.fn(async (_topic, push) => {
        pushedEvent = push;
        return () => undefined;
      }),
    };

    activeHost = document.createElement('div');
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    // 1) Boş host listesi (unpair) erken return etmeden native syncHosts('[]') çağırmalı.
    await act(async () => {
      activeRoot?.render(
        <HeySovraAssistant
          connection={connection}
          hosts={[]}
          activeHostId="huawei-1"
          activeHostName="Huawei"
          connected={true}
          inChat={false}
          onOpenConversation={onOpenConversation}
        />
      );
      await Promise.resolve();
    });
    expect(syncHosts).toHaveBeenCalledWith('[]');
    expect(setPreferredHostId).toHaveBeenCalledWith('huawei-1');

    // 2) Çekmece başlığında aktif bilgisayar rozeti ("Huawei") görünmeli.
    const orb = activeHost.querySelector('button.hey-sovra-orb') as HTMLButtonElement | null;
    await act(async () => {
      orb?.click();
      await Promise.resolve();
    });
    const hostBadge = activeHost.querySelector('.hey-sovra-host-badge');
    expect(hostBadge?.textContent).toBe('Huawei');

    // 3) "Sovra'da Aç" açılış niyeti detail.hostId'yi onOpenConversation'a iletmeli.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('sovra:open-hey-sovra', {
          detail: {
            open: true,
            autoStart: false,
            conversationId: 'conv-huawei-9',
            hostId: 'huawei-1',
            token: 99,
          },
        })
      );
      await Promise.resolve();
    });
    expect(onOpenConversation).toHaveBeenCalledWith('conv-huawei-9', undefined, 'huawei-1');

    // 4) Native reply messageId='m-native-7' okuduğunda WebView aynı messageId sesini çift çalmamalı.
    await act(async () => {
      window.__sovraHeySovraEvent?.({
        type: 'reply',
        supported: true,
        enabled: true,
        running: true,
        state: 'listening',
        messageId: 'm-native-7',
        spokenByNative: true,
        deviceLocked: false,
      });
      pushedEvent?.({
        delta: {
          event: {
            type: 'audio',
            channel: 'mobile',
            announcement: false,
            messageId: 'm-native-7',
            audioBase64: 'UklGRg==',
            audioMimeType: 'audio/wav',
          },
        },
      });
      await Promise.resolve();
    });
    expect(playedUrls).toHaveLength(0);

    createObjectUrlSpy.mockRestore();
    revokeObjectUrlSpy.mockRestore();
    delete (window as unknown as { SovraHeySovra?: unknown }).SovraHeySovra;
  });

  it('renders HeySovraSettingsSection status tones, overlay permission row, and Xiaomi HyperOS hints', async () => {
    expect(
      resolveHeySovraStatusBadge({
        supported: true,
        enabled: true,
        running: false,
        hasMicPermission: true,
        ignoringBatteryOptimizations: true,
        speakWhenLocked: true,
        state: 'error',
        lastTranscript: '',
        lastReply: '',
        lastError: 'Mikrofon hatası',
        lastConversationId: '',
        lastHostId: '',
      })
    ).toEqual({ label: 'Hata', toneClass: ' is-danger' });

    expect(
      resolveHeySovraStatusBadge({
        supported: true,
        enabled: true,
        running: true,
        hasMicPermission: true,
        ignoringBatteryOptimizations: true,
        speakWhenLocked: true,
        state: 'offline',
        lastTranscript: '',
        lastReply: '',
        lastError: '',
        lastConversationId: '',
        lastHostId: '',
      })
    ).toEqual({ label: 'Çevrimdışı', toneClass: ' is-warn' });

    expect(
      resolveHeySovraStatusBadge({
        supported: true,
        enabled: true,
        running: true,
        hasMicPermission: true,
        ignoringBatteryOptimizations: true,
        speakWhenLocked: true,
        state: 'unsupported',
        lastTranscript: '',
        lastReply: '',
        lastError: '',
        lastConversationId: '',
        lastHostId: '',
      })
    ).toEqual({ label: 'Güncelleme', toneClass: ' is-warn' });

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
          state: 'offline',
        }),
      requestOverlayPermission: reqOverlaySpy,
    };

    activeHost = document.createElement('div');
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    await act(async () => {
      activeRoot?.render(<HeySovraSettingsSection hosts={[]} />);
      await Promise.resolve();
    });

    const text = activeHost.textContent ?? '';
    expect(text).toContain('Diğer uygulamaların üstünde göster');
    expect(text).toContain('Çevrimdışı');
    expect(text).toContain('Xiaomi / HyperOS');
    expect(text).toContain('Otomatik başlatma');

    const grantBtn = Array.from(activeHost.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('İzin ver')
    ) as HTMLButtonElement | undefined;
    expect(grantBtn).toBeDefined();
    await act(async () => {
      grantBtn?.click();
    });
    expect(reqOverlaySpy).toHaveBeenCalledTimes(1);

    delete (window as unknown as { SovraHeySovra?: unknown }).SovraHeySovra;
  });

  it('renders inline monochrome confirmation/permission cards, attaches screen/clipboard context, and executes clientAction', async () => {
    const calls: Array<{ path: string; input: unknown }> = [];
    const executeClientAction = vi.fn(() =>
      JSON.stringify({ ok: true, actionType: 'set_timer', message: '5 dakika için zamanlayıcı başlatıldı.' })
    );
    const readClipboardJson = vi.fn(() =>
      JSON.stringify({
        ok: true,
        attachment: {
          kind: 'clipboard',
          mimeType: 'text/plain',
          text: 'Hata: ECONNREFUSED',
          label: 'Pano metni',
        },
      })
    );
    (window as unknown as { SovraHeySovra?: Record<string, unknown> }).SovraHeySovra = {
      getStatusJson: () =>
        JSON.stringify({
          supported: true,
          enabled: false,
          running: false,
          hasMicPermission: true,
          hasOverlayPermission: true,
          ignoringBatteryOptimizations: true,
          speakWhenLocked: true,
          state: 'off',
        }),
      executeClientAction,
      readClipboardJson,
      captureScreenAsync: (requestId: string) => {
        window.dispatchEvent(
          new CustomEvent('sovra:hey-sovra', {
            detail: {
              type: 'inapp-screen-captured',
              requestId,
              ok: true,
              attachment: {
                kind: 'screenshot',
                mimeType: 'image/jpeg',
                dataBase64: 'U0NS',
                label: 'Ekran görüntüsü',
              },
            },
          })
        );
      },
    };

    const connection: HeySovraConnection = {
      async call(path, input) {
        calls.push({ path, input });
        if (path === 'heySovra.getState') {
          return {
            messages: [],
            conversations: [],
            settings: { wakeWordEnabled: false, autoSpeakReplies: false, announceTaskCompletions: true },
            busy: false,
            pendingConfirmation: {
              id: 'conf-99',
              actionType: 'deploy',
              summary: 'Üretim sunucusuna gönderilsin mi?',
              createdAt: 100,
              expiresAt: 200,
            },
            pendingPermissions: [
              {
                requestId: 'perm-55',
                conversationId: 'conv-55',
                projectName: 'Orkestra',
                title: 'Komut çalıştırma izni',
                detail: 'git status',
                createdAt: 110,
              },
            ],
          };
        }
        if (path === 'heySovra.resolveConfirmation') {
          return {
            messages: [],
            conversations: [],
            settings: { wakeWordEnabled: false, autoSpeakReplies: false, announceTaskCompletions: true },
            busy: false,
            pendingConfirmation: null,
            pendingPermissions: [
              {
                requestId: 'perm-55',
                conversationId: 'conv-55',
                projectName: 'Orkestra',
                title: 'Komut çalıştırma izni',
                detail: 'git status',
                createdAt: 110,
              },
            ],
          };
        }
        if (path === 'heySovra.resolveAgentPermission') {
          return {
            messages: [],
            conversations: [],
            settings: { wakeWordEnabled: false, autoSpeakReplies: false, announceTaskCompletions: true },
            busy: false,
            pendingConfirmation: null,
            pendingPermissions: [],
          };
        }
        if (path === 'heySovra.sendMessage') {
          return {
            success: true,
            data: {
              message: {
                id: 'm-timer-1',
                role: 'assistant',
                text: 'Zamanlayıcıyı kuruyorum.',
                createdAt: Date.now(),
              },
              clientAction: {
                type: 'set_timer',
                params: { minutes: 5 },
              },
              state: {
                messages: [
                  {
                    id: 'm-timer-1',
                    role: 'assistant',
                    text: 'Zamanlayıcıyı kuruyorum.',
                    createdAt: Date.now(),
                  },
                ],
                conversations: [],
                settings: { wakeWordEnabled: false, autoSpeakReplies: false, announceTaskCompletions: true },
                busy: false,
                pendingConfirmation: null,
                pendingPermissions: [],
              },
            },
          };
        }
        return {};
      },
      async attach() {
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
      await Promise.resolve();
    });

    const orb = activeHost.querySelector('button.hey-sovra-orb') as HTMLButtonElement | null;
    await act(async () => {
      orb?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1) Güvenlik onayı & ajan izin kartları görünmeli ve RPC ile çözülmeli.
    expect(activeHost.textContent).toContain('Üretim sunucusuna gönderilsin mi?');
    expect(activeHost.textContent).toContain('Komut çalıştırma izni');

    const approveBtn = Array.from(activeHost.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Onayla'
    ) as HTMLButtonElement | undefined;
    expect(approveBtn).toBeDefined();
    await act(async () => {
      approveBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toContainEqual({
      path: 'heySovra.resolveConfirmation',
      input: { id: 'conf-99', approved: true, channel: 'mobile' },
    });

    const allowBtn = Array.from(activeHost.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'İzin Ver'
    ) as HTMLButtonElement | undefined;
    expect(allowBtn).toBeDefined();
    await act(async () => {
      allowBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toContainEqual({
      path: 'heySovra.resolveAgentPermission',
      input: {
        requestId: 'perm-55',
        conversationId: 'conv-55',
        approved: true,
        channel: 'mobile',
      },
    });

    // 2) Fotoğraf input + Ekran + Pano ekleme butonları çalışmalı ve sendMessage'a attachments göndermeli.
    const fileInput = activeHost.querySelector('input[type="file"]') as HTMLInputElement | null;
    expect(fileInput).not.toBeNull();
    expect(fileInput?.getAttribute('accept')).toBe('image/*');
    expect(fileInput?.getAttribute('capture')).toBe('environment');

    const screenBtn = Array.from(activeHost.querySelectorAll('button.hey-sovra-context-btn')).find(
      (b) => b.textContent?.trim() === 'Ekran'
    ) as HTMLButtonElement | undefined;
    const clipBtn = Array.from(activeHost.querySelectorAll('button.hey-sovra-context-btn')).find(
      (b) => b.textContent?.trim() === 'Pano'
    ) as HTMLButtonElement | undefined;
    expect(screenBtn).toBeDefined();
    expect(clipBtn).toBeDefined();

    await act(async () => {
      screenBtn?.click();
      await Promise.resolve();
    });
    await act(async () => {
      clipBtn?.click();
      await Promise.resolve();
    });
    expect(activeHost.textContent).toContain('Ekran eklendi');
    expect(activeHost.textContent).toContain('Pano eklendi');

    // Ekler varken metin yazmadan bile gönderilebilmeli ve clientAction otomatik yürütülmeli.
    const form = activeHost.querySelector('form.hey-sovra-composer') as HTMLFormElement | null;
    await act(async () => {
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const sendCall = calls.find((c) => c.path === 'heySovra.sendMessage');
    expect(sendCall).toBeDefined();
    const sendInput = sendCall?.input as { attachments?: unknown[] } | undefined;
    expect(sendInput?.attachments).toHaveLength(2);
    expect(executeClientAction).toHaveBeenCalledTimes(1);
    expect(activeHost.textContent).toContain('5 dakika için zamanlayıcı başlatıldı.');

    delete (window as unknown as { SovraHeySovra?: unknown }).SovraHeySovra;
  });

  it('exposes Default Assistant, Quick Settings tile, headset trigger, and notification access in Settings', async () => {
    const openAssistSpy = vi.fn(() => true);
    const openNotifSpy = vi.fn(() => true);
    const setHeadsetSpy = vi.fn((enabled: boolean) =>
      JSON.stringify({
        supported: true,
        enabled: true,
        running: true,
        hasMicPermission: true,
        hasOverlayPermission: true,
        hasNotificationListenerAccess: false,
        headsetTriggerEnabled: enabled,
        quickSettingsTileSupported: true,
        ignoringBatteryOptimizations: true,
        speakWhenLocked: true,
        state: 'listening',
      })
    );
    (window as unknown as { SovraHeySovra?: Record<string, unknown> }).SovraHeySovra = {
      getStatusJson: () =>
        JSON.stringify({
          supported: true,
          enabled: true,
          running: true,
          hasMicPermission: true,
          hasOverlayPermission: true,
          hasNotificationListenerAccess: false,
          headsetTriggerEnabled: false,
          quickSettingsTileSupported: true,
          ignoringBatteryOptimizations: true,
          speakWhenLocked: true,
          state: 'listening',
        }),
      openDefaultAssistantSettings: openAssistSpy,
      openNotificationListenerSettings: openNotifSpy,
      setHeadsetTriggerEnabled: setHeadsetSpy,
    };

    activeHost = document.createElement('div');
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    await act(async () => {
      activeRoot?.render(<HeySovraSettingsSection hosts={[]} />);
      await Promise.resolve();
    });

    const text = activeHost.textContent ?? '';
    expect(text).toContain('Varsayılan Asistan olarak ayarla');
    expect(text).toContain('Hızlı Ayarlar kutucuğu hazır');
    expect(text).toContain('Kulaklık sesli komut tuşu');
    expect(text).toContain('Bildirim okuma erişimi');
    expect(text).toContain('Cihaz içi düşük veri uyanma');

    const assistBtn = Array.from(activeHost.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Ayarla'
    ) as HTMLButtonElement | undefined;
    await act(async () => {
      assistBtn?.click();
    });
    expect(openAssistSpy).toHaveBeenCalledTimes(1);

    const notifBtn = Array.from(activeHost.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'İzin ver'
    ) as HTMLButtonElement | undefined;
    await act(async () => {
      notifBtn?.click();
    });
    expect(openNotifSpy).toHaveBeenCalledTimes(1);

    delete (window as unknown as { SovraHeySovra?: unknown }).SovraHeySovra;
  });

  it('supports Wave 3 streaming TTS, auto-relisten, barge-in on mic tap, live audio pulse ring, and local wake toggle', async () => {
    vi.useFakeTimers();
    const createdAudios: Array<{
      paused: boolean;
      onended: (() => void) | null;
      onerror: (() => void) | null;
      play: () => Promise<void>;
      pause: () => void;
      src: string;
    }> = [];
    class FakeAudio {
      src: string;
      paused = false;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.src = url;
        createdAudios.push(this);
      }
      play() {
        return Promise.resolve();
      }
      pause() {
        this.paused = true;
      }
    }
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:stream-test'),
      revokeObjectURL: vi.fn(),
    });

    const startInAppListen = vi.fn(() => JSON.stringify({ ok: true }));
    const stopInAppListen = vi.fn();
    const cancelInAppListen = vi.fn();
    const stopSpeaking = vi.fn();
    const setLocalWakeOnlyEnabled = vi.fn((enabled: boolean) =>
      JSON.stringify({
        supported: true,
        enabled: true,
        running: true,
        hasMicPermission: true,
        hasOverlayPermission: true,
        ignoringBatteryOptimizations: true,
        speakWhenLocked: true,
        localWakeOnlyEnabled: enabled,
        onDeviceWakeAvailable: true,
        state: 'listening',
      })
    );

    (window as unknown as { SovraHeySovra?: Record<string, unknown> }).SovraHeySovra = {
      getStatusJson: () =>
        JSON.stringify({
          supported: true,
          enabled: true,
          running: true,
          hasMicPermission: true,
          hasOverlayPermission: true,
          ignoringBatteryOptimizations: true,
          speakWhenLocked: true,
          localWakeOnlyEnabled: false,
          onDeviceWakeAvailable: true,
          state: 'listening',
        }),
      startInAppListen,
      stopInAppListen,
      cancelInAppListen,
      stopSpeaking,
      setLocalWakeOnlyEnabled,
    };

    let pushEvent: ((update: { delta?: unknown }) => void) | null = null;
    const connection: HeySovraConnection = {
      async call(path) {
        if (path === 'heySovra.getState') {
          return {
            messages: [],
            conversations: [],
            settings: {
              wakeWordEnabled: true,
              autoSpeakReplies: true,
              announceTaskCompletions: true,
              autoRelistenOnClarify: true,
              streamingTtsEnabled: true,
            },
            busy: false,
          };
        }
        return {};
      },
      async attach(_topic, push) {
        pushEvent = push;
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
      await Promise.resolve();
    });

    const orb = activeHost.querySelector('button.hey-sovra-orb') as HTMLButtonElement | null;
    await act(async () => {
      orb?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1) Akışlı 2 parçalı TTS: parça 0 hemen başlar, parça 1 bitince autoRelisten otomatik mikrofonu açar.
    await act(async () => {
      pushEvent?.({
        delta: {
          event: {
            type: 'audio',
            channel: 'mobile',
            messageId: 'm-auto-1',
            turnId: 'turn-auto-1',
            chunkIndex: 0,
            chunkCount: 2,
            isFinalChunk: false,
            audioBase64: 'QUFBQQ==',
          },
        },
      });
      pushEvent?.({
        delta: {
          event: {
            type: 'audio',
            channel: 'mobile',
            messageId: 'm-auto-1',
            turnId: 'turn-auto-1',
            chunkIndex: 1,
            chunkCount: 2,
            isFinalChunk: true,
            autoRelisten: true,
            audioBase64: 'QkJCQg==',
          },
        },
      });
    });
    expect(createdAudios).toHaveLength(1);

    await act(async () => {
      createdAudios[0]?.onended?.();
    });
    expect(createdAudios).toHaveLength(2);

    await act(async () => {
      createdAudios[1]?.onended?.();
      vi.advanceTimersByTime(220);
      await Promise.resolve();
    });
    expect(startInAppListen).toHaveBeenCalledTimes(1);

    // 2) Canlı ses düzeyi nabız halkası (`inapp-started` + `inapp-level`).
    await act(async () => {
      window.__sovraHeySovraEvent?.({ type: 'inapp-started' });
      window.__sovraHeySovraEvent?.({ type: 'inapp-level', level: 0.72 });
    });
    const micBtnWhileRecording = activeHost.querySelector(
      'button.hey-sovra-mic-btn'
    ) as HTMLButtonElement | null;
    expect(micBtnWhileRecording?.classList.contains('is-recording')).toBe(true);
    expect(micBtnWhileRecording?.style.getPropertyValue('--mic-level')).toBe('0.720');
    expect(activeHost.querySelector('.hey-sovra-mic-pulse-ring')).not.toBeNull();

    // Kaydı iptal edip ikinci bir konuşma sırasında Barge-In (Söz Kesme) testi yap.
    await act(async () => {
      window.__sovraHeySovraEvent?.({ type: 'inapp-cancelled' });
    });

    await act(async () => {
      pushEvent?.({
        delta: {
          event: {
            type: 'audio',
            channel: 'mobile',
            messageId: 'm-barge-2',
            turnId: 'turn-barge-2',
            chunkIndex: 0,
            chunkCount: 2,
            isFinalChunk: false,
            audioBase64: 'QUFBQQ==',
          },
        },
      });
    });
    expect(createdAudios).toHaveLength(3);
    const micBtnSpeaking = activeHost.querySelector(
      'button.hey-sovra-mic-btn'
    ) as HTMLButtonElement | null;
    expect(micBtnSpeaking?.getAttribute('aria-label')).toBe('Sözünü kes ve konuş');

    // Konuşma sürerken mikrofona dokununca anında sesi keser ve yeni kayıt başlatır.
    await act(async () => {
      micBtnSpeaking?.click();
      await Promise.resolve();
    });
    expect(createdAudios[2]?.paused).toBe(true);
    expect(stopSpeaking).toHaveBeenCalled();
    expect(startInAppListen).toHaveBeenCalledTimes(2);

    // 3) Ayarlar kartında "Cihaz içi düşük veri uyanma" anahtarının tıklanması köprüyü çağırır.
    await act(async () => {
      activeRoot?.render(<HeySovraSettingsSection hosts={[]} />);
      await Promise.resolve();
    });
    const localWakeRow = Array.from(activeHost.querySelectorAll('button[role="switch"]')).find(
      (btn) => btn.textContent?.includes('Cihaz içi düşük veri uyanma')
    ) as HTMLButtonElement | undefined;
    expect(localWakeRow).toBeDefined();
    await act(async () => {
      localWakeRow?.click();
    });
    expect(setLocalWakeOnlyEnabled).toHaveBeenCalledWith(true);

    vi.useRealTimers();
    delete (window as unknown as { SovraHeySovra?: unknown }).SovraHeySovra;
  });

  it('forwards pending attachments when submitting a voice clip and clears them after successful send', async () => {
    const calls: Array<{ path: string; input: unknown }> = [];
    let voiceAttempt = 0;

    (window as unknown as { SovraHeySovra?: Record<string, unknown> }).SovraHeySovra = {
      getStatusJson: () =>
        JSON.stringify({
          supported: true,
          enabled: true,
          running: true,
          hasMicPermission: true,
          hasOverlayPermission: true,
          ignoringBatteryOptimizations: true,
          speakWhenLocked: true,
          state: 'listening',
        }),
      readClipboardJson: () =>
        JSON.stringify({
          ok: true,
          attachment: {
            kind: 'clipboard',
            mimeType: 'text/plain',
            text: 'Stack trace line 12',
            label: 'Pano metni',
          },
        }),
      captureScreenAsync: (requestId: string) => {
        window.__sovraHeySovraEvent?.({
          type: 'inapp-screen-captured',
          requestId,
          ok: true,
          attachment: {
            kind: 'screenshot',
            mimeType: 'image/jpeg',
            dataBase64: 'U0NSRUU=',
            label: 'Ekran görüntüsü',
          },
        });
      },
    };

    const connection: HeySovraConnection = {
      async call(path, input) {
        calls.push({ path, input });
        if (path === 'heySovra.getState') {
          return {
            messages: [],
            conversations: [],
            settings: {
              wakeWordEnabled: true,
              autoSpeakReplies: false,
              announceTaskCompletions: true,
            },
            busy: false,
          };
        }
        if (path === 'heySovra.processVoiceClip') {
          voiceAttempt += 1;
          if (voiceAttempt === 1) {
            return {
              transcript: '',
              wakeDetected: false,
              commandText: '',
              state: { messages: [], conversations: [], settings: { autoSpeakReplies: false } },
            };
          }
          return {
            transcript: 'Bu ekrandaki hatayı açıkla',
            wakeDetected: false,
            commandText: 'Bu ekrandaki hatayı açıkla',
            reply: {
              id: 'm-voice-att-1',
              role: 'assistant',
              text: 'Ekrandaki hatayı inceledim.',
              createdAt: 100,
            },
            state: {
              messages: [
                {
                  id: 'm-voice-att-1',
                  role: 'assistant',
                  text: 'Ekrandaki hatayı inceledim.',
                  createdAt: 100,
                },
              ],
              conversations: [],
              settings: { autoSpeakReplies: false },
            },
          };
        }
        return {};
      },
      async attach() {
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
      await Promise.resolve();
    });

    const orb = activeHost.querySelector('button.hey-sovra-orb') as HTMLButtonElement | null;
    await act(async () => {
      orb?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const screenBtn = Array.from(activeHost.querySelectorAll('button.hey-sovra-context-btn')).find(
      (b) => b.textContent?.trim() === 'Ekran'
    ) as HTMLButtonElement | undefined;
    const clipBtn = Array.from(activeHost.querySelectorAll('button.hey-sovra-context-btn')).find(
      (b) => b.textContent?.trim() === 'Pano'
    ) as HTMLButtonElement | undefined;
    expect(screenBtn).toBeDefined();
    expect(clipBtn).toBeDefined();

    await act(async () => {
      screenBtn?.click();
      await Promise.resolve();
    });
    await act(async () => {
      clipBtn?.click();
      await Promise.resolve();
    });
    expect(activeHost.textContent).toContain('Ekran eklendi');
    expect(activeHost.textContent).toContain('Pano eklendi');

    // 1) Anlaşılamayan boş ses dönüşünde bekleyen ekler korunur.
    await act(async () => {
      window.__sovraHeySovraEvent?.({
        type: 'inapp-captured',
        pcm16Base64: 'QUFBQUFBQUFBQUFBQUFBQQ==',
        sampleRate: 16_000,
        durationMs: 900,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const firstVoiceCall = calls.filter((c) => c.path === 'heySovra.processVoiceClip')[0];
    expect((firstVoiceCall?.input as { attachments?: unknown[] } | undefined)?.attachments).toHaveLength(2);
    expect(activeHost.textContent).toContain('Ekran eklendi');
    expect(activeHost.textContent).toContain('Pano eklendi');

    // 2) Başarılı ses gönderiminde ekler iletilir ve gönderim sonrası temizlenir.
    await act(async () => {
      window.__sovraHeySovraEvent?.({
        type: 'inapp-captured',
        pcm16Base64: 'QkJCQkJCQkJCQkJCQkJCQg==',
        sampleRate: 16_000,
        durationMs: 1_200,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const voiceCalls = calls.filter((c) => c.path === 'heySovra.processVoiceClip');
    expect(voiceCalls).toHaveLength(2);
    expect((voiceCalls[1]?.input as { attachments?: unknown[] } | undefined)?.attachments).toHaveLength(2);
    expect(activeHost.textContent).not.toContain('Ekran eklendi');
    expect(activeHost.textContent).not.toContain('Pano eklendi');

    // 3) Sonraki ses gönderiminde eski ekler tekrar gönderilmez.
    await act(async () => {
      window.__sovraHeySovraEvent?.({
        type: 'inapp-captured',
        pcm16Base64: 'Q0NDQ0NDQ0NDQ0NDQ0NDQw==',
        sampleRate: 16_000,
        durationMs: 1_000,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const thirdVoiceCall = calls.filter((c) => c.path === 'heySovra.processVoiceClip')[2];
    expect((thirdVoiceCall?.input as Record<string, unknown> | undefined)?.['attachments']).toBeUndefined();

    delete (window as unknown as { SovraHeySovra?: unknown }).SovraHeySovra;
  });

  it('executes confirmed clientAction once after resolveConfirmation(approved=true) without double-firing on matching reply event', async () => {
    let pushUpdate: ((update: { delta?: unknown }) => void) | null = null;
    const executeClientAction = vi.fn(() =>
      JSON.stringify({ ok: true, actionType: 'dial_contact', message: 'Annem aranıyor.' })
    );
    (window as unknown as { SovraHeySovra?: Record<string, unknown> }).SovraHeySovra = {
      getStatusJson: () =>
        JSON.stringify({
          supported: true,
          enabled: false,
          running: false,
          hasMicPermission: true,
          hasOverlayPermission: true,
          ignoringBatteryOptimizations: true,
          speakWhenLocked: true,
          state: 'off',
        }),
      executeClientAction,
    };

    const confirmedMessage = {
      id: 'm-dial-confirmed-99',
      role: 'assistant' as const,
      text: 'Annemi arıyorum.',
      createdAt: Date.now(),
      source: 'mobile',
      clientAction: {
        type: 'dial_contact' as const,
        params: { target: 'Annem' },
      },
    };

    const connection: HeySovraConnection = {
      async call(path) {
        if (path === 'heySovra.getState') {
          return {
            messages: [
              {
                id: 'm-ask-99',
                role: 'assistant',
                text: 'Annemi aramamı onaylıyor musun?',
                createdAt: Date.now() - 1_000,
              },
            ],
            conversations: [],
            settings: { wakeWordEnabled: false, autoSpeakReplies: false, announceTaskCompletions: true },
            busy: false,
            pendingConfirmation: {
              id: 'conf-dial-99',
              actionType: 'dial_contact',
              summary: 'Annem aransın mı?',
              createdAt: 100,
              expiresAt: 60_000,
            },
            pendingPermissions: [],
          };
        }
        if (path === 'heySovra.resolveConfirmation') {
          return {
            messages: [
              {
                id: 'm-ask-99',
                role: 'assistant',
                text: 'Annemi aramamı onaylıyor musun?',
                createdAt: Date.now() - 1_000,
              },
              confirmedMessage,
            ],
            conversations: [],
            settings: { wakeWordEnabled: false, autoSpeakReplies: false, announceTaskCompletions: true },
            busy: false,
            pendingConfirmation: null,
            pendingPermissions: [],
          };
        }
        return {};
      },
      async attach(_topic, push) {
        pushUpdate = push;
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
      await Promise.resolve();
    });

    const orb = activeHost.querySelector('button.hey-sovra-orb') as HTMLButtonElement | null;
    await act(async () => {
      orb?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(activeHost.textContent).toContain('Annem aransın mı?');
    const approveBtn = Array.from(activeHost.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Onayla'
    ) as HTMLButtonElement | undefined;
    expect(approveBtn).toBeDefined();

    await act(async () => {
      approveBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Onay cevabındaki son assistant mesajının clientAction'ı anında 1 kez yürütülmeli.
    expect(executeClientAction).toHaveBeenCalledTimes(1);
    expect(executeClientAction).toHaveBeenCalledWith(
      JSON.stringify({ type: 'dial_contact', params: { target: 'Annem' } })
    );
    expect(activeHost.textContent).toContain('Annem aranıyor.');

    // Sunucudan aynı message.id ile eşzamanlı reply olayı gelse bile ikinci kez yürütülmemeli.
    await act(async () => {
      pushUpdate?.({
        delta: {
          event: {
            type: 'reply',
            channel: 'mobile',
            messageId: confirmedMessage.id,
            message: confirmedMessage,
            clientAction: confirmedMessage.clientAction,
          },
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(executeClientAction).toHaveBeenCalledTimes(1);

    delete (window as unknown as { SovraHeySovra?: unknown }).SovraHeySovra;
  });

  it('streams live partial transcript, sends direct sendMessage without processVoiceClip, and renders reply-delta live before final reply', async () => {
    const calls: Array<{ path: string; input: unknown }> = [];
    let pushUpdate: ((update: { delta?: unknown }) => void) | null = null;
    let resolveSendMessage: ((value: unknown) => void) | null = null;

    const startInAppListen = vi.fn(() => JSON.stringify({ ok: true }));
    const stopInAppListen = vi.fn();
    const cancelInAppListen = vi.fn();
    const readClipboardJson = vi.fn(() =>
      JSON.stringify({
        ok: true,
        attachment: {
          kind: 'clipboard',
          mimeType: 'text/plain',
          text: 'Hata satırı 42',
          label: 'Pano metni',
        },
      })
    );

    (window as unknown as { SovraHeySovra?: Record<string, unknown> }).SovraHeySovra = {
      getStatusJson: () =>
        JSON.stringify({
          supported: true,
          enabled: true,
          running: true,
          hasMicPermission: true,
          hasOverlayPermission: true,
          ignoringBatteryOptimizations: true,
          speakWhenLocked: true,
          state: 'listening',
        }),
      startInAppListen,
      stopInAppListen,
      cancelInAppListen,
      readClipboardJson,
    };

    const connection: HeySovraConnection = {
      async call(path, input) {
        calls.push({ path, input });
        if (path === 'heySovra.getState') {
          return {
            messages: [],
            conversations: [],
            settings: {
              wakeWordEnabled: true,
              autoSpeakReplies: false,
              announceTaskCompletions: true,
            },
            busy: false,
          };
        }
        if (path === 'heySovra.sendMessage') {
          return new Promise((resolve) => {
            resolveSendMessage = resolve;
          });
        }
        return {};
      },
      async attach(_topic, push) {
        pushUpdate = push;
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
      await Promise.resolve();
    });

    const orb = activeHost.querySelector('button.hey-sovra-orb') as HTMLButtonElement | null;
    await act(async () => {
      orb?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Pano eki ekle ki canlı dikte sonunda doğrudan sendMessage'a eklendiği de doğrulansın.
    const clipBtn = Array.from(activeHost.querySelectorAll('button.hey-sovra-context-btn')).find(
      (b) => b.textContent?.trim() === 'Pano'
    ) as HTMLButtonElement | undefined;
    await act(async () => {
      clipBtn?.click();
      await Promise.resolve();
    });
    expect(activeHost.textContent).toContain('Pano eklendi');

    // Mikrofon butonuna bas -> Android yerel canlı dikte başlasın.
    const micBtn = activeHost.querySelector('button.hey-sovra-mic-btn') as HTMLButtonElement | null;
    expect(micBtn).not.toBeNull();
    await act(async () => {
      micBtn?.click();
      await Promise.resolve();
    });
    expect(startInAppListen).toHaveBeenCalledTimes(1);

    // 1) Canlı kelime kelime ara metin olayları ekranda anlık balonda görünmeli.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('sovra:hey-sovra', {
          detail: { type: 'inapp-started', mode: 'live-dictation' },
        })
      );
      window.dispatchEvent(
        new CustomEvent('sovra:hey-sovra', {
          detail: { type: 'inapp-partial', text: 'Bu hatayı' },
        })
      );
    });
    let livePartialEl = activeHost.querySelector('[data-live-partial="true"]');
    expect(livePartialEl?.textContent).toBe('Bu hatayı');

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('sovra:hey-sovra', {
          detail: { type: 'inapp-partial', text: 'Bu hatayı incele' },
        })
      );
    });
    livePartialEl = activeHost.querySelector('[data-live-partial="true"]');
    expect(livePartialEl?.textContent).toBe('Bu hatayı incele');

    // 2) Konuşma bitince `inapp-final` gelir -> sıfır ses yükleme, doğrudan `heySovra.sendMessage`!
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('sovra:hey-sovra', {
          detail: { type: 'inapp-final', text: 'Bu hatayı incele' },
        })
      );
      await Promise.resolve();
    });
    expect(activeHost.querySelector('[data-live-partial="true"]')).toBeNull();
    expect(calls.filter((c) => c.path === 'heySovra.processVoiceClip')).toHaveLength(0);
    const sendCall = calls.find((c) => c.path === 'heySovra.sendMessage');
    expect(sendCall).toBeDefined();
    expect(sendCall?.input).toMatchObject({
      text: 'Bu hatayı incele',
      source: 'mobile',
      attachments: [
        {
          kind: 'clipboard',
          mimeType: 'text/plain',
          text: 'Hata satırı 42',
        },
      ],
    });

    // 3) Hydrogen canlı `reply-delta` akışı geldiğinde canlı yanıt balonu anında görünmeli; desktop kanalı yoksayılmalı.
    await act(async () => {
      pushUpdate?.({
        delta: {
          event: {
            type: 'reply-delta',
            channel: 'desktop',
            turnId: 'turn-mac-ignored',
            text: 'Masaüstü mesajı görünmemeli',
          },
        },
      });
      pushUpdate?.({
        delta: {
          event: {
            type: 'reply-delta',
            channel: 'mobile',
            turnId: 'turn-live-1',
            text: 'Satır 42 incelemesi',
          },
        },
      });
    });
    let deltaBubble = activeHost.querySelector('[data-reply-delta="true"]');
    expect(deltaBubble?.textContent).toBe('Satır 42 incelemesi');
    expect(activeHost.textContent).not.toContain('Masaüstü mesajı görünmemeli');

    await act(async () => {
      pushUpdate?.({
        delta: {
          event: {
            type: 'reply-delta',
            channel: 'mobile',
            turnId: 'turn-live-1',
            text: 'Satır 42 incelemesi tamamlandı, eksik null kontrolü var.',
          },
        },
      });
    });
    deltaBubble = activeHost.querySelector('[data-reply-delta="true"]');
    expect(deltaBubble?.textContent).toBe(
      'Satır 42 incelemesi tamamlandı, eksik null kontrolü var.'
    );

    // 4) Kesin yanıt gelince canlı akış balonu kaldırılıp tek kesin asistan mesajıyla değişmeli.
    const finalText = 'Satır 42 incelemesi tamamlandı, eksik null kontrolü var.';
    await act(async () => {
      resolveSendMessage?.({
        success: true,
        data: {
          message: {
            id: 'm-final-42',
            role: 'assistant',
            text: finalText,
            createdAt: Date.now(),
          },
          state: {
            messages: [
              {
                id: 'u-42',
                role: 'user',
                text: 'Bu hatayı incele',
                createdAt: Date.now() - 500,
              },
              {
                id: 'm-final-42',
                role: 'assistant',
                text: finalText,
                createdAt: Date.now(),
              },
            ],
            conversations: [],
            settings: {
              wakeWordEnabled: true,
              autoSpeakReplies: false,
              announceTaskCompletions: true,
            },
            busy: false,
          },
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(activeHost.querySelector('[data-reply-delta="true"]')).toBeNull();
    const assistantBubbles = activeHost.querySelectorAll('.hey-sovra-bubble.is-assistant');
    expect(assistantBubbles).toHaveLength(1);
    expect(assistantBubbles[0]?.textContent).toContain(finalText);

    delete (window as unknown as { SovraHeySovra?: unknown }).SovraHeySovra;
  });

  it('keeps settings collapsed behind header toggle by default and renders interactive Siri live orb', async () => {
    const startInAppListen = vi.fn(() => JSON.stringify({ ok: true }));
    (window as unknown as { SovraHeySovra?: Record<string, unknown> }).SovraHeySovra = {
      getStatusJson: () =>
        JSON.stringify({
          supported: true,
          enabled: true,
          running: true,
          hasMicPermission: true,
          hasOverlayPermission: true,
          ignoringBatteryOptimizations: true,
          speakWhenLocked: true,
          state: 'listening',
        }),
      startInAppListen,
    };

    const connection: HeySovraConnection = {
      async call(path) {
        if (path === 'heySovra.getState') {
          return {
            messages: [],
            conversations: [],
            settings: {
              wakeWordEnabled: true,
              autoSpeakReplies: true,
              announceTaskCompletions: true,
              atlasAccessEnabled: true,
            },
            busy: false,
          };
        }
        return {};
      },
      async attach() {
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
      await Promise.resolve();
    });

    const orb = activeHost.querySelector('button.hey-sovra-orb') as HTMLButtonElement | null;
    await act(async () => {
      orb?.click();
      await Promise.resolve();
    });

    // Varsayılan açılışta 3 ayar çubuğu gizli, üst Siri şeridi ve yaşayan küre görünür olmalı.
    expect(activeHost.querySelector('.hey-sovra-siri-strip')).not.toBeNull();
    expect(activeHost.querySelector('.hey-sovra-settings-drawer')).toBeNull();
    expect(activeHost.querySelector('.hey-sovra-wake-bar')).toBeNull();
    expect(activeHost.querySelector('.hey-sovra-announce-bar')).toBeNull();
    expect(activeHost.querySelector('.hey-sovra-config-card')).toBeNull();

    const liveOrb = activeHost.querySelector('button.hey-sovra-live-orb') as HTMLButtonElement | null;
    expect(liveOrb).not.toBeNull();
    await act(async () => {
      liveOrb?.click();
      await Promise.resolve();
    });
    expect(startInAppListen).toHaveBeenCalledTimes(1);

    // Ayarlar düğmesi ayar çekmecesini açıp kapatmalı.
    const settingsBtn = activeHost.querySelector(
      'button[aria-label="Ayarlar"]'
    ) as HTMLButtonElement | null;
    expect(settingsBtn?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      settingsBtn?.click();
      await Promise.resolve();
    });
    expect(settingsBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(activeHost.querySelector('.hey-sovra-settings-drawer')).not.toBeNull();
    expect(activeHost.querySelector('.hey-sovra-wake-bar')).not.toBeNull();
    expect(activeHost.querySelector('.hey-sovra-announce-bar')).not.toBeNull();
    expect(activeHost.querySelector('.hey-sovra-config-card')).not.toBeNull();

    await act(async () => {
      settingsBtn?.click();
      await Promise.resolve();
    });
    expect(activeHost.querySelector('.hey-sovra-settings-drawer')).toBeNull();

    delete (window as unknown as { SovraHeySovra?: unknown }).SovraHeySovra;
  });
});
