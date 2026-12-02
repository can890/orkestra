import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const makeSession = () => {
    const handlers = new Map<string, (request: Request) => Promise<Response>>();
    return {
      protocol: {
        isProtocolHandled: vi.fn((scheme: string) => handlers.has(scheme)),
        handle: vi.fn((scheme: string, fn: (request: Request) => Promise<Response>) => {
          handlers.set(scheme, fn);
        }),
      },
      handlers,
    };
  };
  const defaultSession = makeSession();
  const partitionSessions = new Map<string, ReturnType<typeof makeSession>>();
  const loadUrlMock = vi.fn(async () => undefined);
  const showMock = vi.fn();
  const focusMock = vi.fn();
  const destroyMock = vi.fn();
  const appFocusMock = vi.fn();
  const createdWindows: Array<{ options: Record<string, unknown>; destroy: typeof destroyMock }> =
    [];

  class FakeBrowserWindow {
    webContents = {
      id: 101 + createdWindows.length,
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      send: vi.fn(),
      capturePage: vi.fn(),
    };
    private destroyed = false;
    private visible = false;
    constructor(public readonly options: Record<string, unknown>) {
      createdWindows.push({ options, destroy: destroyMock });
    }
    isDestroyed() {
      return this.destroyed;
    }
    isMinimized() {
      return false;
    }
    isVisible() {
      return this.visible;
    }
    restore() {}
    show() {
      this.visible = true;
      showMock();
    }
    focus() {
      focusMock();
    }
    hide() {
      this.visible = false;
    }
    close() {
      this.destroyed = true;
    }
    destroy() {
      this.destroyed = true;
      destroyMock();
    }
    on() {}
    once() {}
    setAlwaysOnTop() {}
    getTitle() {
      return String(this.options.title ?? '');
    }
    loadURL = loadUrlMock;
  }

  return {
    makeSession,
    defaultSession,
    partitionSessions,
    loadUrlMock,
    showMock,
    focusMock,
    destroyMock,
    appFocusMock,
    createdWindows,
    FakeBrowserWindow,
  };
});

vi.mock('electron', () => ({
  app: {
    getAppPath: () => '/tmp/app',
    isReady: () => true,
    focus: mocks.appFocusMock,
  },
  BrowserWindow: mocks.FakeBrowserWindow,
  clipboard: { readText: () => '', writeText: vi.fn() },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
  ipcMain: { handle: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(() => ({})) },
  nativeImage: { createEmpty: vi.fn(), createFromPath: vi.fn(() => ({ isEmpty: () => true })) },
  Notification: Object.assign(vi.fn(), { isSupported: () => false }),
  session: {
    defaultSession: mocks.defaultSession,
    fromPartition: vi.fn((partition: string) => {
      let s = mocks.partitionSessions.get(partition);
      if (!s) {
        s = mocks.makeSession();
        mocks.partitionSessions.set(partition, s);
      }
      return s;
    }),
  },
  shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
  Tray: vi.fn(),
}));

const { ElectronDesktopAppsHost, DESKTOP_APP_SCHEME } = await import('./desktop-app-host');

describe('ElectronDesktopAppsHost', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.partitionSessions.clear();
    mocks.createdWindows.length = 0;
    mocks.loadUrlMock.mockResolvedValue(undefined);
  });

  it('registers desktop-app:// protocol on the app isolated partition session before loading URL', async () => {
    const host = new ElectronDesktopAppsHost();
    const fakeService = {
      renderAppDocument: vi.fn(async (id: string) => ({
        html: `<html><body>App ${id}</body></html>`,
        title: 'Sipariş Takibi',
      })),
    };
    host.attachService(fakeService as never);

    await host.openWindow({
      app: {
        id: 'app-123',
        name: 'Sipariş Takibi',
        permissions: { alwaysOnTop: false },
        window: { width: 520, height: 640, alwaysOnTop: false },
      },
      iconPngPath: '/tmp/missing-icon.png',
      onClosed: vi.fn(),
    });

    const appSession = mocks.partitionSessions.get('persist:desktop-app-app-123');
    expect(appSession).toBeDefined();
    expect(appSession?.protocol.handle).toHaveBeenCalledWith(
      DESKTOP_APP_SCHEME,
      expect.any(Function)
    );
    expect(mocks.loadUrlMock).toHaveBeenCalledWith('desktop-app://app-123/index.html');
    expect(mocks.showMock).toHaveBeenCalled();

    // Protokol işleyicisinin gerçek HTML döndürdüğünü doğrula
    const handler = appSession?.handlers.get(DESKTOP_APP_SCHEME);
    const response = await handler?.(new Request('desktop-app://app-123/index.html'));
    expect(response?.status).toBe(200);
    expect(await response?.text()).toContain('App app-123');
  });

  it('cleans up window registry if loadURL fails instead of leaving an invisible dead window', async () => {
    mocks.loadUrlMock.mockRejectedValueOnce(new Error('ERR_FAILED'));
    const host = new ElectronDesktopAppsHost();
    host.attachService({ renderAppDocument: vi.fn() } as never);

    await expect(
      host.openWindow({
        app: {
          id: 'broken-app',
          name: 'Bozuk',
          permissions: { alwaysOnTop: false },
          window: { width: 400, height: 400, alwaysOnTop: false },
        },
        iconPngPath: '/tmp/missing.png',
        onClosed: vi.fn(),
      })
    ).rejects.toThrow('ERR_FAILED');

    expect(host.isWindowOpen('broken-app')).toBe(false);
    expect(mocks.destroyMock).toHaveBeenCalledTimes(1);
  });
});
