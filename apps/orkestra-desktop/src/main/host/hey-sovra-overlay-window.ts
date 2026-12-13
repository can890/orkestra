import { join } from 'node:path';
import { app, BrowserWindow, ipcMain, screen, type IpcMainEvent } from 'electron';
import { DEEP_LINK_SCHEME } from '@core/primitives/app-identity/api/app-identity';
import { isValidDeepLinkId } from '@core/primitives/deep-links/api/deep-link';
import { isShutdownInProgress, shouldAllowWindowClose, watchWindow } from '@main/bootstrap/shutdown';
import { deepLinkCoordinator } from '@main/host/deep-link/deep-link-main';
import { registerExternalLinkHandlers } from '@main/host/externalLinks';
import {
  getRendererUrl,
  registerTrustedHostWebContents,
  showMainWindow,
} from '@main/host/window';
import { log } from '@main/lib/logger';

export const OVERLAY_WIDTH = 360;
export const OVERLAY_HEIGHT = 440;
export const OVERLAY_RIGHT_MARGIN = 18;
export const OVERLAY_TOP_MARGIN = 14;
const OVERLAY_WORKAREA_EDGE_PADDING = 8;
const OVERLAY_HIDE_DELAY_MS = 180;
export const OVERLAY_IDLE_DESTROY_MS = 60_000;

export const HEY_SOVRA_OVERLAY_SURFACE = 'hey-sovra-overlay';
export const HEY_SOVRA_OVERLAY_IPC_HIDE = 'orkestra:hey-sovra-overlay:hide';
export const HEY_SOVRA_OVERLAY_IPC_FOCUS = 'orkestra:hey-sovra-overlay:focus';
export const HEY_SOVRA_OVERLAY_IPC_OPEN_MAIN = 'orkestra:hey-sovra-overlay:open-main';
export const HEY_SOVRA_OVERLAY_IPC_YIELD = 'orkestra:hey-sovra-overlay:yield';
export const HEY_SOVRA_OVERLAY_IPC_OPEN_TASK = 'orkestra:hey-sovra-overlay:open-task';
export const HEY_SOVRA_OVERLAY_IPC_VISIBILITY = 'orkestra:hey-sovra-overlay:visibility';
export const HEY_SOVRA_OVERLAY_IPC_SET_IGNORE_MOUSE =
  'orkestra:hey-sovra-overlay:set-ignore-mouse';
export const HEY_SOVRA_OVERLAY_IPC_MOVE_BY = 'orkestra:hey-sovra-overlay:move-by';

type OverlayBounds = { x: number; y: number; width: number; height: number };

let overlayWindow: BrowserWindow | null = null;
let overlayVisible = false;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
let idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
let allowDestroy = false;
let ipcRegistered = false;
/** Kullanıcının sürükleyerek bıraktığı özel konum oturum boyunca hatırlanır. */
let customPosition: { x: number; y: number } | null = null;
let lastKnownBounds: OverlayBounds | null = null;

function clearHideTimer(): void {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
}

function clearIdleDestroyTimer(): void {
  if (idleDestroyTimer) {
    clearTimeout(idleDestroyTimer);
    idleDestroyTimer = null;
  }
}

function scheduleIdleDestroyTimer(): void {
  clearIdleDestroyTimer();
  idleDestroyTimer = setTimeout(() => {
    idleDestroyTimer = null;
    if (overlayVisible) return;
    destroyHeySovraOverlayWindow();
  }, OVERLAY_IDLE_DESTROY_MS);
  idleDestroyTimer.unref?.();
}

export function resetHeySovraOverlayCustomPosition(): void {
  customPosition = null;
  lastKnownBounds = null;
}

export function destroyHeySovraOverlayWindow(): void {
  clearHideTimer();
  clearIdleDestroyTimer();
  overlayVisible = false;
  const win = overlayWindow;
  overlayWindow = null;
  if (!win || win.isDestroyed()) return;
  allowDestroy = true;
  try {
    win.destroy();
  } catch (error) {
    log.debug('Hey Sovra overlay destroy failed', { error: String(error) });
  } finally {
    allowDestroy = false;
  }
}

export function buildOverlayUrl(baseUrl = getRendererUrl()): string {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.pathname.endsWith('/index.html')) {
      parsed.pathname = `${parsed.pathname.slice(0, -'/index.html'.length)}/hey-sovra-overlay.html`;
    } else if (!parsed.pathname.endsWith('/hey-sovra-overlay.html')) {
      const prefix = parsed.pathname.endsWith('/') ? parsed.pathname.slice(0, -1) : parsed.pathname;
      parsed.pathname = `${prefix}/hey-sovra-overlay.html`;
    }
    parsed.searchParams.set('surface', HEY_SOVRA_OVERLAY_SURFACE);
    return parsed.toString();
  } catch {
    const [withoutQuery, query] = baseUrl.split('?');
    const cleanPath = (withoutQuery ?? baseUrl).replace(/\/index\.html$/, '').replace(/\/+$/, '');
    const suffix = query
      ? `${query}&surface=${HEY_SOVRA_OVERLAY_SURFACE}`
      : `surface=${HEY_SOVRA_OVERLAY_SURFACE}`;
    return `${cleanPath}/hey-sovra-overlay.html?${suffix}`;
  }
}

function clampPositionToWorkArea(
  x: number,
  y: number,
  width: number,
  height: number,
  workArea: { x: number; y: number; width: number; height: number }
): { x: number; y: number } {
  const minX = workArea.x + OVERLAY_WORKAREA_EDGE_PADDING;
  const maxX = workArea.x + workArea.width - width - OVERLAY_WORKAREA_EDGE_PADDING;
  const minY = workArea.y + OVERLAY_WORKAREA_EDGE_PADDING;
  const maxY = workArea.y + workArea.height - height - OVERLAY_WORKAREA_EDGE_PADDING;

  const clampedX = maxX < minX ? workArea.x : Math.round(Math.min(maxX, Math.max(minX, x)));
  const clampedY = maxY < minY ? workArea.y : Math.round(Math.min(maxY, Math.max(minY, y)));
  return { x: clampedX, y: clampedY };
}

function positionOverlayWindow(win: BrowserWindow): void {
  try {
    const anchorPoint = customPosition ?? screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(anchorPoint);
    const workArea = display?.workArea ?? screen.getPrimaryDisplay().workArea;
    const width = Math.min(OVERLAY_WIDTH, Math.max(300, workArea.width - 24));
    const height = Math.min(OVERLAY_HEIGHT, Math.max(260, workArea.height - 24));

    if (customPosition) {
      const clamped = clampPositionToWorkArea(
        customPosition.x,
        customPosition.y,
        width,
        height,
        workArea
      );
      customPosition = clamped;
      lastKnownBounds = { x: clamped.x, y: clamped.y, width, height };
      win.setBounds(lastKnownBounds, false);
      return;
    }

    // Varsayılan konum: macOS Siri'nin gerçek yeri olan aktif ekranın sağ üst köşesi.
    const x = Math.round(workArea.x + workArea.width - width - OVERLAY_RIGHT_MARGIN);
    const y = Math.round(workArea.y + OVERLAY_TOP_MARGIN);
    lastKnownBounds = { x, y, width, height };
    win.setBounds(lastKnownBounds, false);
  } catch (error) {
    log.debug('Hey Sovra overlay positioning failed', { error: String(error) });
  }
}

export function moveHeySovraOverlayWindowBy(dx: number, dy: number): void {
  const win = overlayWindow;
  if (!win || win.isDestroyed()) return;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return;

  try {
    const current: OverlayBounds =
      typeof win.getBounds === 'function'
        ? win.getBounds()
        : (lastKnownBounds ?? { x: 0, y: 0, width: OVERLAY_WIDTH, height: OVERLAY_HEIGHT });
    const targetX = current.x + dx;
    const targetY = current.y + dy;
    const targetCenter = {
      x: Math.round(targetX + current.width / 2),
      y: Math.round(targetY + current.height / 2),
    };
    const display = screen.getDisplayNearestPoint(targetCenter);
    const workArea = display?.workArea ?? screen.getPrimaryDisplay().workArea;
    const clamped = clampPositionToWorkArea(
      targetX,
      targetY,
      current.width,
      current.height,
      workArea
    );
    customPosition = clamped;
    lastKnownBounds = {
      x: clamped.x,
      y: clamped.y,
      width: current.width,
      height: current.height,
    };

    if (typeof win.setPosition === 'function') {
      win.setPosition(clamped.x, clamped.y, false);
    } else {
      win.setBounds(lastKnownBounds, false);
    }
  } catch (error) {
    log.debug('Hey Sovra overlay moveBy failed', { error: String(error) });
  }
}

function sendVisibilityToRenderer(win: BrowserWindow | null, visible: boolean): void {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send(HEY_SOVRA_OVERLAY_IPC_VISIBILITY, visible);
  } catch {
    // Renderer hazır değilse `did-finish-load` sonrası güncel görünürlük iletilir.
  }
}

function isFromOverlayWindow(event: IpcMainEvent): boolean {
  const win = overlayWindow;
  return Boolean(win && !win.isDestroyed() && event.sender.id === win.webContents.id);
}

function applyIgnoreMouseEvents(win: BrowserWindow | null, ignore: boolean): void {
  if (!win || win.isDestroyed() || typeof win.setIgnoreMouseEvents !== 'function') return;
  try {
    win.setIgnoreMouseEvents(ignore, { forward: true });
  } catch (error) {
    log.debug('Hey Sovra overlay setIgnoreMouseEvents failed', { error: String(error) });
  }
}

function focusAppForOverlayIfMac(): void {
  if (process.platform === 'darwin' && typeof app.focus === 'function') {
    try {
      app.focus({ steal: true });
    } catch {
      // Test veya kısıtlı masaüstü ortamında odak alma yoksayılabilir.
    }
  }
}

function ensureOverlayWindow(): BrowserWindow {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    return overlayWindow;
  }

  const win = new BrowserWindow({
    width: OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    alwaysOnTop: true,
    acceptFirstMouse: true,
    // macOS: NSPanel diğer uygulamaların tam ekran alanlarında da süzülür ve uygulamayı
    // etkinleştirmez; böylece işlem türünü değiştirmeye gerek kalmaz (aşağıya bakın).
    ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webviewTag: false,
      preload: join(app.getAppPath(), 'out', 'preload', 'index.mjs'),
    },
  });

  watchWindow(win);
  registerTrustedHostWebContents(win.webContents);

  if (typeof win.setAlwaysOnTop === 'function') {
    win.setAlwaysOnTop(true, 'floating', 1);
  }
  if (typeof win.setVisibleOnAllWorkspaces === 'function') {
    // skipTransformProcessType: aksi halde Electron her çağrıda uygulamayı bir anlığına
    // UIElement'e çevirip geri alır; bu Sovra ana penceresinin tam ekrana geçmesini ve tam
    // ekrandayken macOS menü çubuğunun çalışmasını bozuyordu.
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  // Şeffaf boş alan alttaki uygulamaların tıklamalarını engellemesin.
  applyIgnoreMouseEvents(win, true);

  const overlayUrl = buildOverlayUrl();
  registerExternalLinkHandlers(win, overlayUrl);

  win.webContents.once('did-finish-load', () => {
    sendVisibilityToRenderer(win, overlayVisible);
  });

  win.on('close', (event) => {
    if (allowDestroy || shouldAllowWindowClose()) return;
    event.preventDefault();
    if (isShutdownInProgress()) return;
    hideHeySovraOverlayWindow();
  });

  win.on('closed', () => {
    clearHideTimer();
    clearIdleDestroyTimer();
    overlayVisible = false;
    if (overlayWindow === win) {
      overlayWindow = null;
    }
  });

  void win.loadURL(overlayUrl);
  overlayWindow = win;
  return win;
}

export function getHeySovraOverlayWindowId(): number | null {
  if (!overlayWindow || overlayWindow.isDestroyed()) return null;
  return overlayWindow.webContents.id;
}

export function isHeySovraOverlayVisible(): boolean {
  return overlayVisible && Boolean(overlayWindow && !overlayWindow.isDestroyed());
}

export function prewarmHeySovraOverlayWindow(): void {
  // Bellek optimizasyonu: pencere ilk kullanımda (~<80 ms) tembel oluşturulur; boşta 0 MB harcar.
}

export function showHeySovraOverlayWindow(options?: { focus?: boolean }): BrowserWindow {
  clearHideTimer();
  clearIdleDestroyTimer();

  const win = ensureOverlayWindow();
  positionOverlayWindow(win);
  applyIgnoreMouseEvents(win, true);
  overlayVisible = true;

  if (options?.focus) {
    focusAppForOverlayIfMac();
    win.show();
    win.focus();
  } else if (typeof win.showInactive === 'function') {
    win.showInactive();
  } else {
    win.show();
  }

  if (typeof win.moveTop === 'function') {
    win.moveTop();
  }

  sendVisibilityToRenderer(win, true);
  return win;
}

export function hideHeySovraOverlayWindow(): void {
  const win = overlayWindow;
  overlayVisible = false;
  if (!win || win.isDestroyed()) {
    clearIdleDestroyTimer();
    return;
  }

  applyIgnoreMouseEvents(win, true);
  sendVisibilityToRenderer(win, false);
  clearHideTimer();
  hideTimer = setTimeout(() => {
    hideTimer = null;
    if (!overlayVisible && overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.hide();
    }
  }, OVERLAY_HIDE_DELAY_MS);
  hideTimer.unref?.();
  scheduleIdleDestroyTimer();
}

export function focusHeySovraOverlayWindow(): void {
  const win = overlayWindow;
  if (!win || win.isDestroyed()) return;
  if (overlayVisible) {
    focusAppForOverlayIfMac();
    win.show();
    win.focus();
  }
}

export function registerHeySovraOverlayIpc(): void {
  if (ipcRegistered || typeof ipcMain?.on !== 'function') return;
  ipcRegistered = true;

  ipcMain.on(HEY_SOVRA_OVERLAY_IPC_HIDE, (event) => {
    if (!isFromOverlayWindow(event)) return;
    hideHeySovraOverlayWindow();
  });

  ipcMain.on(HEY_SOVRA_OVERLAY_IPC_FOCUS, (event) => {
    if (!isFromOverlayWindow(event)) return;
    focusHeySovraOverlayWindow();
  });

  ipcMain.on(HEY_SOVRA_OVERLAY_IPC_SET_IGNORE_MOUSE, (event, ignore: unknown) => {
    if (!isFromOverlayWindow(event)) return;
    applyIgnoreMouseEvents(overlayWindow, Boolean(ignore));
  });

  ipcMain.on(
    HEY_SOVRA_OVERLAY_IPC_MOVE_BY,
    (event, delta: { dx?: unknown; dy?: unknown } | null) => {
      if (!isFromOverlayWindow(event)) return;
      const dx = typeof delta?.dx === 'number' && Number.isFinite(delta.dx) ? delta.dx : 0;
      const dy = typeof delta?.dy === 'number' && Number.isFinite(delta.dy) ? delta.dy : 0;
      if (dx === 0 && dy === 0) return;
      moveHeySovraOverlayWindowBy(dx, dy);
    }
  );

  // Ana penceredeki baloncuk açıldı: köşe penceresi kapanır (aynı sohbet iki yerde görünmesin).
  ipcMain.on(HEY_SOVRA_OVERLAY_IPC_YIELD, (event) => {
    if (isFromOverlayWindow(event)) return;
    if (overlayVisible) hideHeySovraOverlayWindow();
  });

  ipcMain.on(HEY_SOVRA_OVERLAY_IPC_OPEN_MAIN, (event) => {
    if (!isFromOverlayWindow(event)) return;
    hideHeySovraOverlayWindow();
    showMainWindow();
  });

  ipcMain.on(
    HEY_SOVRA_OVERLAY_IPC_OPEN_TASK,
    (event, payload: { projectId?: unknown; taskId?: unknown; conversationId?: unknown } | null) => {
      if (!isFromOverlayWindow(event)) return;
      hideHeySovraOverlayWindow();
      showMainWindow();

      const conversationId =
        typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
      const taskId = typeof payload?.taskId === 'string' ? payload.taskId.trim() : '';

      if (conversationId && isValidDeepLinkId(conversationId)) {
        deepLinkCoordinator.handleUrl(`${DEEP_LINK_SCHEME}://conversation/${conversationId}`);
        return;
      }
      if (taskId && isValidDeepLinkId(taskId)) {
        deepLinkCoordinator.handleUrl(`${DEEP_LINK_SCHEME}://task/${taskId}`);
      }
    }
  );
}
