import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { BrowserWindow, dialog, type OpenDialogOptions, type OpenDialogReturnValue, type SaveDialogOptions, type SaveDialogReturnValue } from 'electron';
import { getMainWindow } from '@main/host/window';
import { log } from '@main/lib/logger';

/**
 * macOS'ta çalışan `.app` paketi diskte yer değiştirdiğinde veya silindiğinde
 * `com.apple.appkit.xpc.openAndSavePanelService` imza doğrulamasından (SecCode 100002)
 * geçemez ve `dialog.showOpenDialog` birkaç milisaniye içinde sessizce `canceled: true` döner.
 * Ayrıca bundle değişmemiş olsa bile XPC servisi yeniden başlarken veya pencere sheet kilidindeyken
 * panel <300 ms içinde kullanıcıya hiç görünmeden `canceled: true` dönebilir.
 */
export const MAC_INSTANT_CANCEL_FALLBACK_MS = 500;
export const MAC_HEALTHY_INSTANT_CANCEL_MS = 300;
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

function defaultGetWindow(): BrowserWindow | null {
  try {
    const focused = typeof BrowserWindow?.getFocusedWindow === 'function'
      ? BrowserWindow.getFocusedWindow()
      : null;
    if (focused && (typeof focused.isDestroyed !== 'function' || !focused.isDestroyed())) {
      return focused;
    }
  } catch {
    // Test veya başlangıç anında odak penceresi okunamazsa ana pencereye düş.
  }
  return getMainWindow();
}

function resolveLiveWindow(getWindow: () => BrowserWindow | null): BrowserWindow | undefined {
  const win = getWindow();
  if (!win) return undefined;
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return undefined;
  return win;
}

let dialogSerialQueue: Promise<unknown> = Promise.resolve();

function runSerializedDialog<T>(task: () => Promise<T>): Promise<T> {
  const next = dialogSerialQueue.then(task, task);
  dialogSerialQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export async function showResilientOpenDialog(
  options: OpenDialogOptions,
  deps: NativeDialogDeps = {}
): Promise<OpenDialogReturnValue> {
  return runSerializedDialog(async () => {
    const platform = deps.platform ?? process.platform;
    const getWindow = deps.getWindow ?? defaultGetWindow;
    const showOpen = deps.showOpenDialog ?? defaultShowOpenDialog;
    const now = deps.now ?? Date.now;
    const isReplaced = deps.isBundleReplaced ?? (() => isMacBundleReplacedOnDisk());
    const runFallback = deps.runMacOpenFallback ?? runMacOsascriptOpenDialog;

    const win = resolveLiveWindow(getWindow);
    const bundleReplaced = platform === 'darwin' && isReplaced();
    const cancelThresholdMs = bundleReplaced
      ? MAC_INSTANT_CANCEL_FALLBACK_MS
      : MAC_HEALTHY_INSTANT_CANCEL_MS;

    const tryElectron = async (targetWin: BrowserWindow | undefined) => {
      const startedAt = now();
      try {
        const result = await showOpen(targetWin, options);
        return { result, error: null as unknown, elapsedMs: now() - startedAt };
      } catch (error) {
        return { result: null as OpenDialogReturnValue | null, error, elapsedMs: now() - startedAt };
      }
    };

    let attempt = await tryElectron(win);
    let instantSilentFailure =
      platform === 'darwin' &&
      attempt.result !== null &&
      attempt.result.canceled &&
      attempt.result.filePaths.length === 0 &&
      attempt.elapsedMs < cancelThresholdMs;

    // macOS'ta pencereye bağlı sheet bazen XPC/odak çakışmasıyla anında iptal döner;
    // önce penceresiz bağımsız NSOpenPanel olarak bir kez daha dene.
    if (platform === 'darwin' && win && !bundleReplaced && (attempt.error !== null || instantSilentFailure)) {
      log.warn('Electron sheet open dialog failed on macOS; retrying detached dialog', {
        elapsedMs: attempt.elapsedMs,
        error: attempt.error instanceof Error ? attempt.error.message : attempt.error ?? undefined,
      });
      attempt = await tryElectron(undefined);
      instantSilentFailure =
        attempt.result !== null &&
        attempt.result.canceled &&
        attempt.result.filePaths.length === 0 &&
        attempt.elapsedMs < cancelThresholdMs;
    }

    if (platform === 'darwin' && (attempt.error !== null || instantSilentFailure)) {
      log.warn('Electron open dialog failed on macOS; falling back to osascript picker', {
        bundleReplaced,
        elapsedMs: attempt.elapsedMs,
        error: attempt.error instanceof Error ? attempt.error.message : attempt.error ?? undefined,
      });
      return await runFallback(options);
    }

    if (attempt.error !== null) {
      throw attempt.error;
    }
    return attempt.result!;
  });
}

export async function showResilientSaveDialog(
  options: SaveDialogOptions,
  deps: NativeDialogDeps = {}
): Promise<SaveDialogReturnValue> {
  return runSerializedDialog(async () => {
    const platform = deps.platform ?? process.platform;
    const getWindow = deps.getWindow ?? defaultGetWindow;
    const showSave = deps.showSaveDialog ?? defaultShowSaveDialog;
    const now = deps.now ?? Date.now;
    const isReplaced = deps.isBundleReplaced ?? (() => isMacBundleReplacedOnDisk());
    const runFallback = deps.runMacSaveFallback ?? runMacOsascriptSaveDialog;

    const win = resolveLiveWindow(getWindow);
    const bundleReplaced = platform === 'darwin' && isReplaced();
    const cancelThresholdMs = bundleReplaced
      ? MAC_INSTANT_CANCEL_FALLBACK_MS
      : MAC_HEALTHY_INSTANT_CANCEL_MS;

    const tryElectron = async (targetWin: BrowserWindow | undefined) => {
      const startedAt = now();
      try {
        const result = await showSave(targetWin, options);
        return { result, error: null as unknown, elapsedMs: now() - startedAt };
      } catch (error) {
        return { result: null as SaveDialogReturnValue | null, error, elapsedMs: now() - startedAt };
      }
    };

    let attempt = await tryElectron(win);
    let instantSilentFailure =
      platform === 'darwin' &&
      attempt.result !== null &&
      attempt.result.canceled &&
      !attempt.result.filePath &&
      attempt.elapsedMs < cancelThresholdMs;

    if (platform === 'darwin' && win && !bundleReplaced && (attempt.error !== null || instantSilentFailure)) {
      log.warn('Electron sheet save dialog failed on macOS; retrying detached dialog', {
        elapsedMs: attempt.elapsedMs,
        error: attempt.error instanceof Error ? attempt.error.message : attempt.error ?? undefined,
      });
      attempt = await tryElectron(undefined);
      instantSilentFailure =
        attempt.result !== null &&
        attempt.result.canceled &&
        !attempt.result.filePath &&
        attempt.elapsedMs < cancelThresholdMs;
    }

    if (platform === 'darwin' && (attempt.error !== null || instantSilentFailure)) {
      log.warn('Electron save dialog failed on macOS; falling back to osascript picker', {
        bundleReplaced,
        elapsedMs: attempt.elapsedMs,
        error: attempt.error instanceof Error ? attempt.error.message : attempt.error ?? undefined,
      });
      return await runFallback(options);
    }

    if (attempt.error !== null) {
      throw attempt.error;
    }
    return attempt.result!;
  });
}
