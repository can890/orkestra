import { join } from 'node:path';
import { app, BrowserWindow, ipcMain, nativeTheme } from 'electron';
import devIcon from '@/assets/images/orkestra/orkestra-dev.png?asset';
import { desktopHostEvents } from '@core/features/workbench/node';
import { PRODUCT_NAME } from '@core/primitives/app-identity/api/app-identity';
import type { Theme } from '@core/primitives/app-settings/api';
import { recordWindowVisible } from '@main/bootstrap/core/boot-report';
import { reportBootSuccessSignal } from '@main/bootstrap/core/boot-status';
import {
  isShutdownInProgress,
  shouldAllowWindowClose,
  watchWindow,
} from '@main/bootstrap/shutdown';
import { browserWebContentsRegistry } from '@main/host/browser/browser-webcontents-registry';
import {
  hardenBrowserWebviewPreferences,
  stripBrowserWebviewParams,
  validateBrowserWebviewAttach,
} from '@main/host/browser/webview-security';
import { registerExternalLinkHandlers } from '@main/host/externalLinks';
import { registerImageContextMenu } from '@main/host/image-context-menu';
import { log } from '@main/lib/logger';
import { telemetryService } from '@main/lib/telemetry';
import { APP_ORIGIN } from './protocol';

let mainWindow: BrowserWindow | null = null;
const trustedHostWebContentsIds = new Set<number>();

export function registerTrustedHostWebContents(contents: Electron.WebContents): () => void {
  const id = contents.id;
  trustedHostWebContentsIds.add(id);
  const cleanup = () => {
    trustedHostWebContentsIds.delete(id);
  };
  contents.once('destroyed', cleanup);
  return cleanup;
}

export function applyNativeTheme(theme: Theme): void {
  if (process.platform !== 'win32') return;
  nativeTheme.themeSource = theme === 'emdark' ? 'dark' : theme === 'emlight' ? 'light' : 'system';
}

export function createMainWindow(): BrowserWindow {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 700,
    minHeight: 500,
    title: PRODUCT_NAME,
    // sRGB approximation of the theme --background tokens, so the window that
    // appears before the splash paints is not a white flash. System-theme
    // heuristic: the DB-backed app theme is not readable this early; the
    // splash corrects to the persisted theme as soon as index.html parses.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#111111' : '#fcfcfc',
    // In production, electron-builder injects the icon from the app bundle.
    ...(import.meta.env.DEV && { icon: devIcon }),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // Required for ESM preload scripts (.mjs)
      sandbox: false,
      // Allow using <webview> in renderer for in‑app browser pane.
      // The webview runs in a separate process; nodeIntegration remains disabled.
      webviewTag: true,
      // app.getAppPath() is stable regardless of which output chunk this module
      // lands in after code splitting. Preload is built to out/preload/index.mjs.
      preload: join(app.getAppPath(), 'out', 'preload', 'index.mjs'),
    },
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 10, y: 10 },
          acceptFirstMouse: true,
        }
      : {}),
    // Linux: go fully frameless and draw our own window controls in the
    // renderer (see WindowControls). Electron's native titleBarOverlay is
    // experimental/inconsistent across desktop environments, so we avoid it —
    // this mirrors how VSCode handles its custom title bar on Linux.
    ...(process.platform === 'linux' ? { frame: false } : {}),
    show: false,
  });
  watchWindow(mainWindow);
  registerImageContextMenu(mainWindow);
  mainWindow.webContents.once('did-finish-load', () => {
    log.info('boot-timeline', {
      mark: 'window-did-finish-load',
      sinceProcessStartMs: Date.now() - (process.getCreationTime() ?? Date.now()),
    });
    // One of the two boot success signals; the crash-loop marker clears only
    // when the backend chain has also finished (see boot-status).
    reportBootSuccessSignal('window-load');
  });

  if (process.platform !== 'darwin') {
    mainWindow.setMenuBarVisibility(false);
  }

  const rendererUrl = getRendererUrl();

  // Mikrofon ve pano izinlerini yalnızca ana pencere renderer kaynağına sınırla; webview sekmelerine açma.
  const allowedRendererPermissions = new Set([
    'media',
    'audioCapture',
    'mediaKeySystem',
    'clipboard-read',
    'clipboard-sanitized-write',
    'notifications',
    'fullscreen',
    'pointerLock',
  ]);
  const expectedRendererOrigin = new URL(rendererUrl);
  const isRendererOrigin = (rawUrl: string): boolean => {
    try {
      const parsed = new URL(rawUrl);
      return (
        parsed.protocol === expectedRendererOrigin.protocol &&
        parsed.host === expectedRendererOrigin.host
      );
    } catch {
      return false;
    }
  };
  const hostWebContents = mainWindow.webContents;
  registerTrustedHostWebContents(hostWebContents);
  hostWebContents.session.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      const requestingUrl = details?.requestingUrl || webContents.getURL();
      callback(
        trustedHostWebContentsIds.has(webContents.id) &&
          allowedRendererPermissions.has(permission) &&
          isRendererOrigin(requestingUrl)
      );
    }
  );
  hostWebContents.session.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin) => {
      const origin = requestingOrigin || webContents?.getURL() || '';
      return (
        Boolean(webContents && trustedHostWebContentsIds.has(webContents.id)) &&
        allowedRendererPermissions.has(permission) &&
        isRendererOrigin(origin)
      );
    }
  );

  void mainWindow.loadURL(rendererUrl);

  // Route anything outside the renderer origin through the external-link flow
  registerExternalLinkHandlers(mainWindow, rendererUrl);
  registerBrowserWebviewHandlers(mainWindow);

  // Window-first: show immediately with the theme-matching background instead
  // of waiting for ready-to-show. For a module-script page, ready-to-show only
  // fires once the whole renderer bundle has evaluated (DOMContentLoaded waits
  // on deferred scripts), which would hide the window — and the splash — for
  // the full renderer load. Electron's own guidance for complex apps is to
  // show immediately with a backgroundColor; the static splash in index.html
  // paints on top as soon as the HTML parses.
  mainWindow.show();
  const windowVisibleMs = Date.now() - (process.getCreationTime() ?? Date.now());
  log.info('boot-timeline', { mark: 'window-visible', sinceProcessStartMs: windowVisibleMs });
  recordWindowVisible(windowVisibleMs);

  // Diagnostic only (the window is already visible): marks when the renderer
  // produced its first full frame.
  mainWindow.once('ready-to-show', () => {
    log.info('boot-timeline', {
      mark: 'window-ready-to-show',
      sinceProcessStartMs: Date.now() - (process.getCreationTime() ?? Date.now()),
    });
  });

  // Track window focus for telemetry
  mainWindow.on('focus', () => {
    telemetryService.capture('app_window_focused');
    if (typeof mainWindow?.setWindowButtonVisibility === 'function') {
      mainWindow.setWindowButtonVisibility(true);
    }
    void telemetryService.checkAndReportDailyActiveUser();
  });

  mainWindow.on('blur', () => {
    telemetryService.capture('app_window_unfocused');
  });

  mainWindow.on('close', (event) => {
    if (shouldAllowWindowClose()) return;
    event.preventDefault();
    if (isShutdownInProgress()) return;
    mainWindow?.hide();
  });

  // Keep the renderer's custom window controls (Linux) in sync with the
  // actual maximize state so the maximize/restore icon stays correct.
  mainWindow.on('maximize', () => {
    desktopHostEvents.emit(undefined, { type: 'window-maximize-changed', maximized: true });
  });
  mainWindow.on('unmaximize', () => {
    desktopHostEvents.emit(undefined, { type: 'window-maximize-changed', maximized: false });
  });

  // Cleanup reference on close
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  return mainWindow;
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

export function showMainWindow(): BrowserWindow {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createMainWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  } else {
    app.focus();
  }
  win.focus();
  return win;
}

export function isAppFocused(): boolean {
  const windows = BrowserWindow.getAllWindows();
  return windows.some((window) => !window.isDestroyed() && window.isFocused());
}

export function focusAppFromNotification(): BrowserWindow | null {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return null;
  return showMainWindow();
}

/** URL the main window's renderer is loaded from (dev server in development, `app://` otherwise). */
export function getRendererUrl(): string {
  return import.meta.env.DEV ? process.env.ELECTRON_RENDERER_URL! : `${APP_ORIGIN}/index.html`;
}

let browserHumanInputRegistered = false;
let foreignWebviewGuardRegistered = false;

/**
 * Only the main window may host `<webview>` tags (its own `will-attach-webview` handler validates
 * and hardens each one). Any other web contents (a child window, a guest page, a preview) trying to
 * attach one is refused: an unvalidated webview could load `file:` URLs, borrow the browser
 * profile's signed-in session or name its own preload script.
 */
function registerForeignWebviewGuard(): void {
  if (foreignWebviewGuardRegistered || typeof app?.on !== 'function') return;
  foreignWebviewGuardRegistered = true;
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => {
      const main = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
      if (main && contents.id === main.id) return;
      event.preventDefault();
      log.warn('Denied webview attachment outside the main window');
    });
  });
}

function registerBrowserWebviewHandlers(win: BrowserWindow): void {
  registerForeignWebviewGuard();
  if (!browserHumanInputRegistered && typeof ipcMain?.on === 'function') {
    browserHumanInputRegistered = true;
    ipcMain.on('browser:human-input', (event) => {
      browserWebContentsRegistry.markHumanInputByWebContentsId(event.sender.id);
    });
  }

  win.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    const validation = validateBrowserWebviewAttach(
      params,
      browserWebContentsRegistry.registeredPartitions
    );
    if (!validation.ok) {
      event.preventDefault();
      log.warn('Denied browser webview attachment', { reason: validation.reason });
      return;
    }

    hardenBrowserWebviewPreferences(
      webPreferences,
      join(app.getAppPath(), 'out', 'preload', 'browser-guest-preload.cjs')
    );
    stripBrowserWebviewParams(params);
  });

  win.webContents.on('did-attach-webview', (_event, webContents) => {
    if (!browserWebContentsRegistry.handleWebviewAttached(webContents)) {
      log.warn('Closed webview without a registered browser session');
    }
  });
}
