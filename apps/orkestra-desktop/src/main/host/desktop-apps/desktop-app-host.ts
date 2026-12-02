import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  session,
  shell,
  Tray,
} from 'electron';
import type { DesktopAppPermissionKey } from '@core/features/desktop-apps/api';
import type {
  DesktopAppMenuItemInput,
  DesktopAppPermissionPromptOutcome,
  DesktopAppsHostAdapter,
  DesktopAppsService,
} from '@core/features/desktop-apps/node/desktop-apps-service';
import { log } from '@main/lib/logger';

export const DESKTOP_APP_SCHEME = 'desktop-app';
const INVOKE_CHANNEL = 'sovra:desktop-app:invoke';
const EVENT_CHANNEL = 'sovra:desktop-app:event';

const PERMISSION_LABELS: Record<
  DesktopAppPermissionKey,
  { title: string; detail: string; dangerous?: boolean }
> = {
  notifications: {
    title: 'Masaüstü bildirimi göndermek istiyor',
    detail: 'Uygulama arka plandayken bile size sistem bildirimi gösterebilir.',
  },
  menuBar: {
    title: 'Menü çubuğuna öğe eklemek istiyor',
    detail: 'Uygulama menü çubuğunda / sistem tepsisinde simge ve durum metni gösterebilir.',
  },
  globalShortcuts: {
    title: 'Global klavye kısayolu kaydetmek istiyor',
    detail: 'Başka uygulamalarda çalışırken bile belirli tuş bileşimlerine yanıt verebilir.',
  },
  alwaysOnTop: {
    title: 'Diğer pencerelerin üstünde kalmak istiyor',
    detail: 'Uygulama penceresini her zaman en üstte sabitleyebilir.',
  },
  aiAndConnectors: {
    title: 'Sovra AI ve bağlayıcılarını kullanmak istiyor',
    detail:
      'Mevcut Sovra oturumunuz üzerinden yapay zekâ ve bağlı MCP servislerini çağırabilir. İstekler mevcut paket kullanım limitinizden düşer.',
  },
  fullComputerAccess: {
    title: 'Bilgisayarınıza erişsin mi?',
    detail:
      'Bu uygulama yerel dosyalarınızı okuyabilir, değiştirebilir, silebilir ve bilgisayarınızda komut çalıştırabilir. Yalnızca kendi oluşturduğunuz veya güvendiğiniz uygulamalara izin verin.',
    dangerous: true,
  },
};

function resolveDesktopAppPreloadPath(): string {
  const candidates = [
    join(app.getAppPath(), 'out', 'preload', 'desktop-app-preload.cjs'),
    join(__dirname, '..', 'preload', 'desktop-app-preload.cjs'),
    join(__dirname, '..', '..', 'preload', 'desktop-app-preload.cjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

/**
 * Electron ana süreç çalışma zamanı yöneticisi:
 * - Her kurulu masaüstü uygulaması için bağımsız `BrowserWindow`
 * - Her uygulama için bağımsız `Tray` (macOS Menü Çubuğu / Windows Sistem Tepsisi)
 * - `globalShortcut` kayıtları, native `Notification` ve güvenlik izin onay kutuları
 * - `desktop-app://<appId>/index.html` protokol servisi ve güvenli IPC köprüsü
 */
export class ElectronDesktopAppsHost implements DesktopAppsHostAdapter {
  private service: DesktopAppsService | null = null;
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly webContentsToAppId = new Map<number, string>();
  private readonly trays = new Map<string, Tray>();
  private readonly shortcuts = new Map<string, Set<string>>();
  private readonly forceClosing = new Set<string>();
  private readonly protocolSessions = new WeakSet<Electron.Session>();
  private ipcInstalled = false;

  attachService(service: DesktopAppsService): void {
    this.service = service;
    this.ensureProtocolForSession(session.defaultSession);
    this.ensureIpc();
  }

  private async handleProtocolRequest(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const appId = decodeURIComponent(url.hostname || '').trim();
      if (!appId || !this.service) {
        return new Response('Uygulama bulunamadı.', {
          status: 404,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      const rendered = await this.service.renderAppDocument(appId);
      if (!rendered) {
        return new Response('Uygulama bulunamadı.', {
          status: 404,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      return new Response(rendered.html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    } catch (error) {
      log.warn('desktop-app protocol error', {
        error: error instanceof Error ? error.message : String(error),
      });
      return new Response('Uygulama yüklenemedi.', {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
  }

  private ensureProtocolForSession(targetSession: Electron.Session): void {
    if (this.protocolSessions.has(targetSession)) return;
    this.protocolSessions.add(targetSession);
    // Electron'da özel partition oturumları `defaultSession.protocol`'ü miras almaz;
    // her kurulu uygulamanın kendi izole oturumuna `desktop-app://` protokolü kaydedilmelidir.
    if (!targetSession.protocol.isProtocolHandled(DESKTOP_APP_SCHEME)) {
      targetSession.protocol.handle(DESKTOP_APP_SCHEME, (request) =>
        this.handleProtocolRequest(request)
      );
    }
  }

  private ensureIpc(): void {
    if (this.ipcInstalled) return;
    this.ipcInstalled = true;
    ipcMain.handle(
      INVOKE_CHANNEL,
      async (event, rawPayload: { method?: unknown; args?: Record<string, unknown> }) => {
        const appId = this.webContentsToAppId.get(event.sender.id);
        if (!appId || !this.service) {
          throw new Error('Yetkisiz masaüstü uygulama çağrısı.');
        }
        const method = typeof rawPayload?.method === 'string' ? rawPayload.method : '';
        const args = rawPayload?.args && typeof rawPayload.args === 'object' ? rawPayload.args : {};
        return this.service.invokeBridge(appId, method, args);
      }
    );
  }

  async rasterizeIconSvg(svg: string, size: number): Promise<Buffer | null> {
    if (!app.isReady()) return null;
    const win = new BrowserWindow({
      width: size,
      height: size,
      show: false,
      frame: false,
      transparent: true,
      enableLargerThanScreen: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        offscreen: true,
      },
    });
    try {
      const html = `<!doctype html><html><body style="margin:0;width:${size}px;height:${size}px;overflow:hidden;background:transparent;display:grid;place-items:center">${svg}</body></html>`;
      await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      await new Promise((r) => setTimeout(r, 60));
      const image = await win.webContents.capturePage();
      const resized = image.resize({ width: size, height: size, quality: 'best' });
      return resized.toPNG();
    } catch {
      return null;
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  }

  async openWindow(input: {
    app: {
      readonly id: string;
      readonly name: string;
      readonly permissions: { readonly alwaysOnTop: boolean };
      readonly window: {
        readonly width: number;
        readonly height: number;
        readonly alwaysOnTop: boolean;
      };
    };
    iconPngPath: string;
    onClosed(): void;
  }): Promise<void> {
    const existing = this.windows.get(input.app.id);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      if (process.platform === 'darwin') app.focus({ steal: true });
      return;
    }

    const partition = `persist:desktop-app-${input.app.id}`;
    const appSession = session.fromPartition(partition);
    this.ensureProtocolForSession(appSession);

    const icon = existsSync(input.iconPngPath)
      ? nativeImage.createFromPath(input.iconPngPath)
      : undefined;

    const win = new BrowserWindow({
      width: input.app.window.width,
      height: input.app.window.height,
      minWidth: 320,
      minHeight: 240,
      title: input.app.name,
      icon,
      alwaysOnTop: input.app.permissions.alwaysOnTop && input.app.window.alwaysOnTop,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: resolveDesktopAppPreloadPath(),
        session: appSession,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
        spellcheck: true,
      },
    });

    const wcId = win.webContents.id;
    this.windows.set(input.app.id, win);
    this.webContentsToAppId.set(wcId, input.app.id);

    // Dış navigasyonları engelle, yalnızca http(s) harici tarayıcıda aç.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        void shell.openExternal(url);
      }
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, targetUrl) => {
      const expectedOrigin = `${DESKTOP_APP_SCHEME}://${input.app.id}/`;
      if (!targetUrl.startsWith(expectedOrigin)) {
        event.preventDefault();
        if (/^https?:\/\//i.test(targetUrl)) {
          void shell.openExternal(targetUrl);
        }
      }
    });

    // Menü çubuğu aktifse pencereyi kapatmak yerine gizle (uygulama arka planda yaşasın).
    win.on('close', (event) => {
      if (this.forceClosing.has(input.app.id)) return;
      if (this.isMenuBarActive(input.app.id)) {
        event.preventDefault();
        win.hide();
      }
    });

    win.on('closed', () => {
      this.forceClosing.delete(input.app.id);
      this.webContentsToAppId.delete(wcId);
      if (this.windows.get(input.app.id) === win) {
        this.windows.delete(input.app.id);
      }
      input.onClosed();
    });

    const reveal = () => {
      if (win.isDestroyed()) return;
      if (!win.isVisible()) win.show();
      win.focus();
      if (process.platform === 'darwin') app.focus({ steal: true });
    };
    win.once('ready-to-show', reveal);

    try {
      await win.loadURL(`${DESKTOP_APP_SCHEME}://${input.app.id}/index.html`);
      reveal();
    } catch (error) {
      log.error('desktop-app window failed to load', {
        appId: input.app.id,
        error: error instanceof Error ? error.message : String(error),
      });
      this.webContentsToAppId.delete(wcId);
      if (this.windows.get(input.app.id) === win) {
        this.windows.delete(input.app.id);
      }
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  }

  async reloadWindow(appId: string): Promise<void> {
    const win = this.windows.get(appId);
    if (win && !win.isDestroyed()) {
      await win.loadURL(`${DESKTOP_APP_SCHEME}://${appId}/index.html`);
    }
  }

  async closeWindow(appId: string): Promise<void> {
    const win = this.windows.get(appId);
    if (win && !win.isDestroyed()) {
      this.forceClosing.add(appId);
      win.close();
    }
  }

  async showWindow(appId: string): Promise<void> {
    const win = this.windows.get(appId);
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      if (process.platform === 'darwin') app.focus({ steal: true });
      return;
    }
    // Pencere kapalıysa yeniden başlat
    if (this.service) {
      await this.service.launch(appId);
    }
  }

  async hideWindow(appId: string): Promise<void> {
    const win = this.windows.get(appId);
    if (win && !win.isDestroyed()) {
      win.hide();
    }
  }

  async setAlwaysOnTop(appId: string, enabled: boolean): Promise<void> {
    const win = this.windows.get(appId);
    if (win && !win.isDestroyed()) {
      win.setAlwaysOnTop(enabled);
    }
  }

  async setBadge(appId: string, text: string): Promise<void> {
    const tray = this.trays.get(appId);
    if (tray && !tray.isDestroyed() && process.platform === 'darwin') {
      tray.setTitle(text);
    }
  }

  isWindowOpen(appId: string): boolean {
    const win = this.windows.get(appId);
    return Boolean(win && !win.isDestroyed());
  }

  async sendNotification(input: {
    appId: string;
    appName: string;
    title: string;
    body: string;
    silent?: boolean;
    iconPngPath?: string;
    onClick?: () => void;
  }): Promise<void> {
    if (!Notification.isSupported()) return;
    const icon =
      input.iconPngPath && existsSync(input.iconPngPath)
        ? nativeImage.createFromPath(input.iconPngPath)
        : undefined;
    const banner = new Notification({
      title: input.title || input.appName,
      subtitle: input.title && input.title !== input.appName ? input.appName : undefined,
      body: input.body,
      silent: Boolean(input.silent),
      icon,
    });
    if (input.onClick) {
      banner.on('click', () => input.onClick?.());
    }
    banner.show();
  }

  private buildTrayMenu(
    appName: string,
    items: readonly DesktopAppMenuItemInput[] | undefined,
    handlers: {
      onShowWindow(): void;
      onQuitApp(): void;
      onItemClick(itemId: string): void;
    }
  ): Electron.Menu {
    const customItems: Electron.MenuItemConstructorOptions[] = (items ?? []).map((item, idx) => {
      if (item.type === 'separator') {
        return { type: 'separator' };
      }
      const itemId = item.id ?? `item-${idx}`;
      return {
        label: item.label ?? itemId,
        enabled: item.enabled !== false,
        ...(typeof item.checked === 'boolean'
          ? { type: 'checkbox' as const, checked: item.checked }
          : {}),
        click: () => handlers.onItemClick(itemId),
      };
    });

    const template: Electron.MenuItemConstructorOptions[] = [
      ...customItems,
      ...(customItems.length > 0 ? [{ type: 'separator' as const }] : []),
      {
        label: `${appName} penceresini göster`,
        click: () => handlers.onShowWindow(),
      },
      {
        label: `${appName} uygulamasından çık`,
        click: () => handlers.onQuitApp(),
      },
    ];
    return Menu.buildFromTemplate(template);
  }

  private buildTrayIcon(iconPngPath: string): Electron.NativeImage {
    if (existsSync(iconPngPath)) {
      const img = nativeImage.createFromPath(iconPngPath);
      if (!img.isEmpty()) {
        return img.resize({ width: 18, height: 18, quality: 'best' });
      }
    }
    return nativeImage.createEmpty();
  }

  async enableMenuBar(input: {
    appId: string;
    appName: string;
    iconPngPath: string;
    title?: string;
    tooltip?: string;
    items?: readonly DesktopAppMenuItemInput[];
    onShowWindow(): void;
    onQuitApp(): void;
    onItemClick(itemId: string): void;
    onTrayClick(): void;
  }): Promise<void> {
    let tray = this.trays.get(input.appId);
    if (!tray || tray.isDestroyed()) {
      tray = new Tray(this.buildTrayIcon(input.iconPngPath));
      this.trays.set(input.appId, tray);
      tray.on('click', () => input.onTrayClick());
    }
    tray.setToolTip(input.tooltip ?? input.appName);
    if (typeof input.title === 'string' && process.platform === 'darwin') {
      tray.setTitle(input.title);
    }
    tray.setContextMenu(
      this.buildTrayMenu(input.appName, input.items, {
        onShowWindow: input.onShowWindow,
        onQuitApp: input.onQuitApp,
        onItemClick: input.onItemClick,
      })
    );
  }

  async updateMenuBarTitle(appId: string, title: string): Promise<void> {
    const tray = this.trays.get(appId);
    if (tray && !tray.isDestroyed() && process.platform === 'darwin') {
      tray.setTitle(title);
    }
  }

  async updateMenuBarTooltip(appId: string, tooltip: string): Promise<void> {
    const tray = this.trays.get(appId);
    if (tray && !tray.isDestroyed()) {
      tray.setToolTip(tooltip);
    }
  }

  async updateMenuBarItems(
    appId: string,
    items: readonly DesktopAppMenuItemInput[],
    handlers: {
      onShowWindow(): void;
      onQuitApp(): void;
      onItemClick(itemId: string): void;
    }
  ): Promise<void> {
    const tray = this.trays.get(appId);
    if (!tray || tray.isDestroyed()) return;
    const win = this.windows.get(appId);
    const appName = win && !win.isDestroyed() ? win.getTitle() : 'Uygulama';
    tray.setContextMenu(this.buildTrayMenu(appName, items, handlers));
  }

  async disableMenuBar(appId: string): Promise<void> {
    const tray = this.trays.get(appId);
    if (tray && !tray.isDestroyed()) {
      tray.destroy();
    }
    this.trays.delete(appId);
  }

  isMenuBarActive(appId: string): boolean {
    const tray = this.trays.get(appId);
    return Boolean(tray && !tray.isDestroyed());
  }

  registerShortcut(appId: string, accelerator: string, onTrigger: () => void): boolean {
    if (!app.isReady()) return false;
    try {
      const ok = globalShortcut.register(accelerator, onTrigger);
      if (ok) {
        let set = this.shortcuts.get(appId);
        if (!set) {
          set = new Set();
          this.shortcuts.set(appId, set);
        }
        set.add(accelerator);
      }
      return ok;
    } catch {
      return false;
    }
  }

  unregisterShortcut(appId: string, accelerator: string): void {
    if (app.isReady()) {
      try {
        globalShortcut.unregister(accelerator);
      } catch {
        // Kapanışta zaten serbest bırakılmış olabilir.
      }
    }
    this.shortcuts.get(appId)?.delete(accelerator);
  }

  unregisterAllShortcuts(appId: string): void {
    const set = this.shortcuts.get(appId);
    if (!set) return;
    for (const acc of set) {
      if (app.isReady()) {
        try {
          globalShortcut.unregister(acc);
        } catch {
          // yok say
        }
      }
    }
    this.shortcuts.delete(appId);
  }

  emitToApp(appId: string, event: { type: string; payload?: unknown }): void {
    const win = this.windows.get(appId);
    if (win && !win.isDestroyed()) {
      win.webContents.send(EVENT_CHANNEL, event);
    }
  }

  async promptPermission(input: {
    appId: string;
    appName: string;
    permission: DesktopAppPermissionKey;
    reason?: string;
    isCodeUpdateReapproval?: boolean;
  }): Promise<DesktopAppPermissionPromptOutcome> {
    const info = PERMISSION_LABELS[input.permission];
    const parent = this.windows.get(input.appId);
    const titlePrefix = input.isCodeUpdateReapproval
      ? `"${input.appName}" güncellendi — yeniden izin gerekiyor`
      : `"${input.appName}" — ${info.title}`;
    const detailLines = [
      ...(input.reason ? [input.reason, ''] : []),
      info.detail,
      ...(input.isCodeUpdateReapproval
        ? [
            '',
            'Uygulamanın kaynak kodu değiştiği için güvenlik gereği izin yeniden onaylanmalıdır.',
          ]
        : []),
    ];

    const opts: Electron.MessageBoxOptions = {
      type: info.dangerous ? 'warning' : 'question',
      title: input.isCodeUpdateReapproval ? 'Güncelleme İzin Onayı' : 'Uygulama İzin İsteği',
      message: titlePrefix,
      detail: detailLines.join('\n'),
      buttons: ['Verme', 'Bu oturumda izin ver', 'İzin ver'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };

    const result =
      parent && !parent.isDestroyed()
        ? await dialog.showMessageBox(parent, opts)
        : await dialog.showMessageBox(opts);

    if (result.response === 2) return 'allow-always';
    if (result.response === 1) return 'allow-session';
    return 'deny';
  }

  readClipboardText(): string {
    return clipboard.readText();
  }

  writeClipboardText(text: string): void {
    clipboard.writeText(text);
  }

  async openExternalUrl(url: string): Promise<void> {
    await shell.openExternal(url);
  }

  revealPathInFolder(targetPath: string): void {
    shell.showItemInFolder(targetPath);
  }
}
