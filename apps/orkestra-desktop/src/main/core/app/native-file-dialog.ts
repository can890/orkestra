import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { dialog, type BrowserWindow, type OpenDialogOptions, type OpenDialogReturnValue, type SaveDialogOptions, type SaveDialogReturnValue } from 'electron';
import { getMainWindow } from '@main/host/window';
import { log } from '@main/lib/logger';

/**
 * macOS'ta çalışan `.app` paketi diskte yer değiştirdiğinde veya silindiğinde
 * `com.apple.appkit.xpc.openAndSavePanelService` imza doğrulamasından (SecCode 100002)
 * geçemez ve `dialog.showOpenDialog` birkaç milisaniye içinde sessizce `canceled: true` döner.
 * Bu eşik, gerçek bir insanın paneli görüp iptal etmesi için imkânsız olacak kadar kısadır.
 */
export const MAC_INSTANT_CANCEL_FALLBACK_MS = 500;
const OSASCRIPT_BIN = '/usr/bin/osascript';
const OSASCRIPT_MAX_BUFFER = 4 * 1024 * 1024;

export interface ExecutableIdentity {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

export interface NativeDialogDeps {
  readonly platform?: NodeJS.Platform;
  readonly getWindow?: () => BrowserWindow | null;
  readonly showOpenDialog?: (
    window: BrowserWindow | undefined,
    options: OpenDialogOptions
  ) => Promise<OpenDialogReturnValue>;
  readonly showSaveDialog?: (
    window: BrowserWindow | undefined,
    options: SaveDialogOptions
  ) => Promise<SaveDialogReturnValue>;
  readonly now?: () => number;
  readonly isBundleReplaced?: () => boolean;
  readonly runMacOpenFallback?: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>;
  readonly runMacSaveFallback?: (options: SaveDialogOptions) => Promise<SaveDialogReturnValue>;
}

const JXA_NATIVE_DIALOG_SCRIPT = `
function run(argv) {
  var cfg = JSON.parse(argv[0]);
  var app = Application.currentApplication();
  app.includeStandardAdditions = true;
  try { app.activate(); } catch (_) {}
  var opts = {};
  if (cfg.prompt) opts.withPrompt = cfg.prompt;
  if (cfg.defaultLocation) opts.defaultLocation = Path(cfg.defaultLocation);
  try {
    if (cfg.mode === 'directory') {
      var dir = app.chooseFolder(opts);
      return JSON.stringify({ canceled: false, filePaths: [dir.toString()] });
    }
    if (cfg.mode === 'save') {
      if (cfg.defaultName) opts.defaultName = cfg.defaultName;
      var saveTarget = app.chooseFileName(opts);
      return JSON.stringify({ canceled: false, filePath: saveTarget.toString() });
    }
    if (cfg.multiSelections) opts.multipleSelectionsAllowed = true;
    if (Array.isArray(cfg.extensions) && cfg.extensions.length > 0) {
      opts.ofType = cfg.extensions;
    }
    var picked = app.chooseFile(opts);
    var items = Array.isArray(picked) ? picked : [picked];
    return JSON.stringify({
      canceled: false,
      filePaths: items.map(function (entry) { return entry.toString(); }),
    });
  } catch (err) {
    var message = String(err && err.message ? err.message : err);
    if (message.indexOf('-128') !== -1 || /user canceled/i.test(message)) {
      return JSON.stringify(
        cfg.mode === 'save' ? { canceled: true } : { canceled: true, filePaths: [] }
      );
    }
    throw err;
  }
}
`;

export function captureExecutableIdentity(
  execPath: string = process.execPath,
  statFn: typeof statSync = statSync
): ExecutableIdentity | null {
  try {
    const info = statFn(execPath);
    return { path: execPath, dev: info.dev, ino: info.ino };
  } catch {
    return null;
  }
}

const bootExecutableIdentity =
  process.platform === 'darwin' ? captureExecutableIdentity(process.execPath) : null;

export function isMacBundleReplacedOnDisk(
  identity: ExecutableIdentity | null = bootExecutableIdentity,
  statFn: typeof statSync = statSync,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'darwin' || !identity) return false;
  try {
    const current = statFn(identity.path);
    return current.dev !== identity.dev || current.ino !== identity.ino;
  } catch {
    return true;
  }
}

function extractOsascriptExtensions(
  filters: OpenDialogOptions['filters']
): string[] | undefined {
  if (!filters || filters.length === 0) return undefined;
  const extensions: string[] = [];
  for (const filter of filters) {
    for (const ext of filter.extensions) {
      const normalized = ext.trim().replace(/^\./, '').toLowerCase();
      if (!normalized || normalized === '*') return undefined;
      extensions.push(normalized);
    }
  }
  return extensions.length > 0 ? Array.from(new Set(extensions)) : undefined;
}

function resolveExistingDirectory(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  try {
    if (existsSync(candidate)) {
      const info = statSync(candidate);
      return info.isDirectory() ? candidate : dirname(candidate);
    }
    const parent = dirname(candidate);
    if (parent && parent !== candidate && existsSync(parent)) {
      return parent;
    }
  } catch {
    // Varsayılan konum okunamazsa macOS son kullanılan klasörü açar.
  }
  return undefined;
}

function runJxaDialog(payload: Record<string, unknown>): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      OSASCRIPT_BIN,
      ['-l', 'JavaScript', '-e', JXA_NATIVE_DIALOG_SCRIPT, '--', JSON.stringify(payload)],
      { maxBuffer: OSASCRIPT_MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || error.message || '').trim();
          rejectPromise(new Error(detail || 'macOS dosya seçici çalıştırılamadı'));
          return;
        }
        resolvePromise(stdout.trim());
      }
    );
  });
}

export async function runMacOsascriptOpenDialog(
  options: OpenDialogOptions
): Promise<OpenDialogReturnValue> {
  const properties = options.properties ?? [];
  const isDirectory = properties.includes('openDirectory') && !properties.includes('openFile');
  const multiSelections = properties.includes('multiSelections');
  const prompt = options.message || options.title || undefined;
  const defaultLocation = resolveExistingDirectory(options.defaultPath);
  const extensions = isDirectory ? undefined : extractOsascriptExtensions(options.filters);

  const raw = await runJxaDialog({
    mode: isDirectory ? 'directory' : 'file',
    prompt,
    defaultLocation,
    multiSelections,
    extensions,
  });

  const parsed = JSON.parse(raw) as { canceled?: boolean; filePaths?: unknown };
  const filePaths = Array.isArray(parsed.filePaths)
    ? parsed.filePaths.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : [];
  return {
    canceled: Boolean(parsed.canceled) || filePaths.length === 0,
    filePaths,
  };
}

export async function runMacOsascriptSaveDialog(
  options: SaveDialogOptions
): Promise<SaveDialogReturnValue> {
  const prompt = options.message || options.title || undefined;
  const defaultLocation = resolveExistingDirectory(options.defaultPath);
  const defaultName = options.defaultPath ? basename(options.defaultPath) : undefined;

  const raw = await runJxaDialog({
    mode: 'save',
    prompt,
    defaultLocation,
    defaultName,
  });

  const parsed = JSON.parse(raw) as { canceled?: boolean; filePath?: unknown };
  const filePath = typeof parsed.filePath === 'string' && parsed.filePath.length > 0
    ? parsed.filePath
    : '';
  return {
    canceled: Boolean(parsed.canceled) || !filePath,
    filePath,
  };
}

function defaultShowOpenDialog(
  win: BrowserWindow | undefined,
  options: OpenDialogOptions
): Promise<OpenDialogReturnValue> {
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options);
}

function defaultShowSaveDialog(
  win: BrowserWindow | undefined,
  options: SaveDialogOptions
): Promise<SaveDialogReturnValue> {
  return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options);
}

function resolveLiveWindow(getWindow: () => BrowserWindow | null): BrowserWindow | undefined {
  const win = getWindow();
  if (!win) return undefined;
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return undefined;
  return win;
}

export async function showResilientOpenDialog(
  options: OpenDialogOptions,
  deps: NativeDialogDeps = {}
): Promise<OpenDialogReturnValue> {
  const platform = deps.platform ?? process.platform;
  const getWindow = deps.getWindow ?? getMainWindow;
  const showOpen = deps.showOpenDialog ?? defaultShowOpenDialog;
  const now = deps.now ?? Date.now;
  const isReplaced = deps.isBundleReplaced ?? (() => isMacBundleReplacedOnDisk());
  const runFallback = deps.runMacOpenFallback ?? runMacOsascriptOpenDialog;

  const win = resolveLiveWindow(getWindow);
  const startedAt = now();
  let electronResult: OpenDialogReturnValue | null = null;
  let electronError: unknown = null;

  try {
    electronResult = await showOpen(win, options);
  } catch (error) {
    electronError = error;
  }

  const elapsedMs = now() - startedAt;
  const bundleReplaced = platform === 'darwin' && isReplaced();
  const instantSilentFailure =
    platform === 'darwin' &&
    bundleReplaced &&
    electronResult !== null &&
    electronResult.canceled &&
    electronResult.filePaths.length === 0 &&
    elapsedMs < MAC_INSTANT_CANCEL_FALLBACK_MS;

  if (platform === 'darwin' && (electronError !== null || instantSilentFailure)) {
    log.warn('Electron open dialog failed on macOS; falling back to osascript picker', {
      bundleReplaced,
      elapsedMs,
      error: electronError instanceof Error ? electronError.message : electronError ?? undefined,
    });
    return await runFallback(options);
  }

  if (electronError !== null) {
    throw electronError;
  }
  return electronResult!;
}

export async function showResilientSaveDialog(
  options: SaveDialogOptions,
  deps: NativeDialogDeps = {}
): Promise<SaveDialogReturnValue> {
  const platform = deps.platform ?? process.platform;
  const getWindow = deps.getWindow ?? getMainWindow;
  const showSave = deps.showSaveDialog ?? defaultShowSaveDialog;
  const now = deps.now ?? Date.now;
  const isReplaced = deps.isBundleReplaced ?? (() => isMacBundleReplacedOnDisk());
  const runFallback = deps.runMacSaveFallback ?? runMacOsascriptSaveDialog;

  const win = resolveLiveWindow(getWindow);
  const startedAt = now();
  let electronResult: SaveDialogReturnValue | null = null;
  let electronError: unknown = null;

  try {
    electronResult = await showSave(win, options);
  } catch (error) {
    electronError = error;
  }

  const elapsedMs = now() - startedAt;
  const bundleReplaced = platform === 'darwin' && isReplaced();
  const instantSilentFailure =
    platform === 'darwin' &&
    bundleReplaced &&
    electronResult !== null &&
    electronResult.canceled &&
    !electronResult.filePath &&
    elapsedMs < MAC_INSTANT_CANCEL_FALLBACK_MS;

  if (platform === 'darwin' && (electronError !== null || instantSilentFailure)) {
    log.warn('Electron save dialog failed on macOS; falling back to osascript picker', {
      bundleReplaced,
      elapsedMs,
      error: electronError instanceof Error ? electronError.message : electronError ?? undefined,
    });
    return await runFallback(options);
  }

  if (electronError !== null) {
    throw electronError;
  }
  return electronResult!;
}
