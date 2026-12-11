import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockHost = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;

  class MiniEmitter {
    private readonly listeners = new Map<string, Set<Listener>>();

    on(event: string, fn: Listener): this {
      const set = this.listeners.get(event) ?? new Set<Listener>();
      set.add(fn);
      this.listeners.set(event, set);
      return this;
    }

    once(event: string, fn: Listener): this {
      const wrapped: Listener = (...args) => {
        this.listeners.get(event)?.delete(wrapped);
        fn(...args);
      };
      return this.on(event, wrapped);
    }

    emit(event: string, ...args: unknown[]): boolean {
      const set = this.listeners.get(event);
      if (!set || set.size === 0) return false;
      for (const fn of [...set]) fn(...args);
      return true;
    }
  }

  const createdWindows: FakeBrowserWindow[] = [];
  let rendererUrl = 'http://localhost:3000';
  let nextId = 100;

  class FakeWebContents extends MiniEmitter {
    id: number;
    send = vi.fn();

    constructor(id: number) {
      super();
      this.id = id;
    }
  }

  class FakeBrowserWindow extends MiniEmitter {
    webContents: FakeWebContents;
    destroyed = false;
    show = vi.fn();
    showInactive = vi.fn();
    hide = vi.fn();
    focus = vi.fn();
    moveTop = vi.fn();
    setBounds = vi.fn();
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    loadURL = vi.fn(async () => {});

    constructor(public readonly options: Record<string, unknown>) {
      super();
      this.webContents = new FakeWebContents(nextId++);
      createdWindows.push(this);
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
  }

  return {
    createdWindows,
    FakeBrowserWindow,
    getRendererUrl: () => rendererUrl,
    setRendererUrl: (url: string) => {
      rendererUrl = url;
    },
  };
});

vi.mock('electron', () => ({
  app: {
    getAppPath: () => '/mock/app',
    focus: vi.fn(),
  },
  BrowserWindow: mockHost.FakeBrowserWindow,
  ipcMain: {
    on: vi.fn(),
  },
  screen: {
    getCursorScreenPoint: () => ({ x: 400, y: 400 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
}));

vi.mock('@main/bootstrap/shutdown', () => ({
  isShutdownInProgress: () => false,
  shouldAllowWindowClose: () => false,
  watchWindow: vi.fn(),
}));

vi.mock('@main/host/deep-link/deep-link-main', () => ({
  deepLinkCoordinator: { handleUrl: vi.fn() },
}));

vi.mock('@main/host/externalLinks', () => ({
  registerExternalLinkHandlers: vi.fn(),
}));

vi.mock('@main/host/window', () => ({
  getRendererUrl: () => mockHost.getRendererUrl(),
  registerTrustedHostWebContents: vi.fn(),
  showMainWindow: vi.fn(),
}));

vi.mock('@main/lib/logger', () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  HEY_SOVRA_OVERLAY_SURFACE,
  OVERLAY_IDLE_DESTROY_MS,
  buildOverlayUrl,
  destroyHeySovraOverlayWindow,
  getHeySovraOverlayWindowId,
  hideHeySovraOverlayWindow,
  isHeySovraOverlayVisible,
  prewarmHeySovraOverlayWindow,
  showHeySovraOverlayWindow,
} from './hey-sovra-overlay-window';

describe('hey-sovra-overlay-window', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockHost.createdWindows.length = 0;
    mockHost.setRendererUrl('http://localhost:3000');
    destroyHeySovraOverlayWindow();
  });

  afterEach(() => {
    destroyHeySovraOverlayWindow();
    vi.useRealTimers();
  });

  it('builds dedicated hey-sovra-overlay.html URL cleanly for dev server and packaged app://', () => {
    expect(buildOverlayUrl('http://localhost:3000')).toBe(
      `http://localhost:3000/hey-sovra-overlay.html?surface=${HEY_SOVRA_OVERLAY_SURFACE}`
    );
    expect(buildOverlayUrl('http://localhost:3000/')).toBe(
      `http://localhost:3000/hey-sovra-overlay.html?surface=${HEY_SOVRA_OVERLAY_SURFACE}`
    );
    expect(buildOverlayUrl('http://localhost:3000/index.html')).toBe(
      `http://localhost:3000/hey-sovra-overlay.html?surface=${HEY_SOVRA_OVERLAY_SURFACE}`
    );
    expect(buildOverlayUrl('app://sovra/index.html')).toBe(
      `app://sovra/hey-sovra-overlay.html?surface=${HEY_SOVRA_OVERLAY_SURFACE}`
    );
  });

  it('keeps prewarm as a lazy no-op and creates the thin overlay only on first show', () => {
    prewarmHeySovraOverlayWindow();
    expect(mockHost.createdWindows).toHaveLength(0);
    expect(getHeySovraOverlayWindowId()).toBeNull();

    showHeySovraOverlayWindow();
    expect(mockHost.createdWindows).toHaveLength(1);
    expect(mockHost.createdWindows[0]!.loadURL).toHaveBeenCalledWith(
      `http://localhost:3000/hey-sovra-overlay.html?surface=${HEY_SOVRA_OVERLAY_SURFACE}`
    );
    expect(isHeySovraOverlayVisible()).toBe(true);
    expect(getHeySovraOverlayWindowId()).toBe(mockHost.createdWindows[0]!.webContents.id);
  });

  it('destroys hidden overlay after OVERLAY_IDLE_DESTROY_MS (60s) and cancels destroy when reshown in time', () => {
    expect(OVERLAY_IDLE_DESTROY_MS).toBe(60_000);

    showHeySovraOverlayWindow();
    const firstWin = mockHost.createdWindows[0]!;

    // Gizle -> 50 sn sonra tekrar göster -> pencere yok edilmemeli ve yeniden kullanılmalı.
    hideHeySovraOverlayWindow();
    vi.advanceTimersByTime(OVERLAY_IDLE_DESTROY_MS - 10_000);
    expect(firstWin.isDestroyed()).toBe(false);
    expect(firstWin.hide).toHaveBeenCalledTimes(1);

    showHeySovraOverlayWindow();
    vi.advanceTimersByTime(OVERLAY_IDLE_DESTROY_MS + 10_000);
    expect(firstWin.isDestroyed()).toBe(false);
    expect(mockHost.createdWindows).toHaveLength(1);

    // Şimdi gizle ve 60 sn bekle -> pencere bellek iadesi için yok edilmeli.
    hideHeySovraOverlayWindow();
    vi.advanceTimersByTime(OVERLAY_IDLE_DESTROY_MS);
    expect(firstWin.isDestroyed()).toBe(true);
    expect(getHeySovraOverlayWindowId()).toBeNull();
    expect(isHeySovraOverlayVisible()).toBe(false);

    // Sonraki açılışta taze pencere sorunsuz oluşmalı.
    showHeySovraOverlayWindow({ focus: true });
    expect(mockHost.createdWindows).toHaveLength(2);
    expect(mockHost.createdWindows[1]!.isDestroyed()).toBe(false);
    expect(mockHost.createdWindows[1]!.show).toHaveBeenCalled();
  });

  it('prevents accidental user close by hiding instead of destroying prematurely', () => {
    showHeySovraOverlayWindow();
    const win = mockHost.createdWindows[0]!;
    const preventDefault = vi.fn();

    win.emit('close', { preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(win.isDestroyed()).toBe(false);
    expect(isHeySovraOverlayVisible()).toBe(false);
  });
});
