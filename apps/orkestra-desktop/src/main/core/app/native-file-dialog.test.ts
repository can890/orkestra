import type { Stats } from 'node:fs';
import type { BrowserWindow } from 'electron';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
}));

vi.mock('@main/host/window', () => ({
  getMainWindow: vi.fn(() => null),
}));

vi.mock('@main/lib/logger', () => ({
  log: {
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const {
  isMacBundleReplacedOnDisk,
  showResilientOpenDialog,
  showResilientSaveDialog,
} = await import('./native-file-dialog');

describe('isMacBundleReplacedOnDisk', () => {
  it('returns false when dev and ino match the boot executable snapshot', () => {
    const statFn = vi.fn(() => ({ dev: 10, ino: 200 }) as Stats);
    expect(
      isMacBundleReplacedOnDisk({ path: '/Applications/Sovra.app/Contents/MacOS/Sovra', dev: 10, ino: 200 }, statFn as never, 'darwin')
    ).toBe(false);
  });

  it('returns true when the on-disk bundle inode changed after an update', () => {
    const statFn = vi.fn(() => ({ dev: 10, ino: 999 }) as Stats);
    expect(
      isMacBundleReplacedOnDisk({ path: '/Applications/Sovra.app/Contents/MacOS/Sovra', dev: 10, ino: 200 }, statFn as never, 'darwin')
    ).toBe(true);
  });

  it('returns true when the executable path no longer exists on disk', () => {
    const statFn = vi.fn(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    expect(
      isMacBundleReplacedOnDisk({ path: '/private/tmp/Sovra.app.prev/Contents/MacOS/Sovra', dev: 10, ino: 200 }, statFn as never, 'darwin')
    ).toBe(true);
  });

  it('always returns false on non-macOS platforms', () => {
    const statFn = vi.fn();
    expect(
      isMacBundleReplacedOnDisk({ path: '/usr/bin/sovra', dev: 1, ino: 2 }, statFn as never, 'linux')
    ).toBe(false);
    expect(statFn).not.toHaveBeenCalled();
  });
});

describe('showResilientOpenDialog', () => {
  it('returns the Electron dialog result directly when healthy', async () => {
    const showOpenDialog = vi.fn().mockResolvedValue({
      canceled: false,
      filePaths: ['/Users/selim/Desktop/photo.png'],
    });
    const runMacOpenFallback = vi.fn();
    const win = { isDestroyed: () => false } as unknown as BrowserWindow;

    const result = await showResilientOpenDialog(
      { title: 'Dosya seç', properties: ['openFile', 'multiSelections'] },
      {
        platform: 'darwin',
        getWindow: () => win,
        showOpenDialog,
        isBundleReplaced: () => false,
        runMacOpenFallback,
      }
    );

    expect(result).toEqual({ canceled: false, filePaths: ['/Users/selim/Desktop/photo.png'] });
    expect(showOpenDialog).toHaveBeenCalledWith(win, {
      title: 'Dosya seç',
      properties: ['openFile', 'multiSelections'],
    });
    expect(runMacOpenFallback).not.toHaveBeenCalled();
  });

  it('falls back to osascript when macOS OpenPanel silently cancels immediately after bundle replacement', async () => {
    let clock = 1000;
    const showOpenDialog = vi.fn().mockImplementation(async () => {
      clock += 12;
      return { canceled: true, filePaths: [] };
    });
    const runMacOpenFallback = vi.fn().mockResolvedValue({
      canceled: false,
      filePaths: ['/Users/selim/Desktop/a.png', '/Users/selim/Desktop/b.pdf'],
    });

    const result = await showResilientOpenDialog(
      { title: 'Dosya seç', properties: ['openFile', 'multiSelections'] },
      {
        platform: 'darwin',
        getWindow: () => null,
        showOpenDialog,
        now: () => clock,
        isBundleReplaced: () => true,
        runMacOpenFallback,
      }
    );

    expect(runMacOpenFallback).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      canceled: false,
      filePaths: ['/Users/selim/Desktop/a.png', '/Users/selim/Desktop/b.pdf'],
    });
  });

  it('does not trigger fallback when the user genuinely cancels after opening a healthy dialog', async () => {
    let clock = 1000;
    const showOpenDialog = vi.fn().mockImplementation(async () => {
      clock += 1500;
      return { canceled: true, filePaths: [] };
    });
    const runMacOpenFallback = vi.fn();

    const result = await showResilientOpenDialog(
      { title: 'Dosya seç', properties: ['openFile'] },
      {
        platform: 'darwin',
        getWindow: () => null,
        showOpenDialog,
        now: () => clock,
        isBundleReplaced: () => true,
        runMacOpenFallback,
      }
    );

    expect(result).toEqual({ canceled: true, filePaths: [] });
    expect(runMacOpenFallback).not.toHaveBeenCalled();
  });

  it('retries detached dialog and falls back to osascript when healthy macOS OpenPanel silently cancels immediately', async () => {
    let clock = 1000;
    const win = { isDestroyed: () => false } as unknown as BrowserWindow;
    const showOpenDialog = vi.fn().mockImplementation(async () => {
      clock += 20;
      return { canceled: true, filePaths: [] };
    });
    const runMacOpenFallback = vi.fn().mockResolvedValue({
      canceled: false,
      filePaths: ['/Users/selim/Desktop/picked.png'],
    });

    const result = await showResilientOpenDialog(
      { title: 'Dosya seç', properties: ['openFile', 'multiSelections'] },
      {
        platform: 'darwin',
        getWindow: () => win,
        showOpenDialog,
        now: () => clock,
        isBundleReplaced: () => false,
        runMacOpenFallback,
      }
    );

    expect(showOpenDialog).toHaveBeenCalledTimes(2);
    expect(showOpenDialog).toHaveBeenNthCalledWith(1, win, {
      title: 'Dosya seç',
      properties: ['openFile', 'multiSelections'],
    });
    expect(showOpenDialog).toHaveBeenNthCalledWith(2, undefined, {
      title: 'Dosya seç',
      properties: ['openFile', 'multiSelections'],
    });
    expect(runMacOpenFallback).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      canceled: false,
      filePaths: ['/Users/selim/Desktop/picked.png'],
    });
  });

  it('recovers via detached dialog when macOS sheet dialog fails transiently without needing osascript', async () => {
    let clock = 1000;
    const win = { isDestroyed: () => false } as unknown as BrowserWindow;
    const showOpenDialog = vi
      .fn()
      .mockImplementationOnce(async () => {
        clock += 15;
        return { canceled: true, filePaths: [] };
      })
      .mockImplementationOnce(async () => {
        clock += 800;
        return { canceled: false, filePaths: ['/Users/selim/Desktop/direct.pdf'] };
      });
    const runMacOpenFallback = vi.fn();

    const result = await showResilientOpenDialog(
      { title: 'Dosya seç', properties: ['openFile'] },
      {
        platform: 'darwin',
        getWindow: () => win,
        showOpenDialog,
        now: () => clock,
        isBundleReplaced: () => false,
        runMacOpenFallback,
      }
    );

    expect(showOpenDialog).toHaveBeenCalledTimes(2);
    expect(runMacOpenFallback).not.toHaveBeenCalled();
    expect(result).toEqual({
      canceled: false,
      filePaths: ['/Users/selim/Desktop/direct.pdf'],
    });
  });

  it('falls back to osascript when Electron open dialog throws on macOS', async () => {
    const showOpenDialog = vi.fn().mockRejectedValue(new Error('OpenPanel XPC failed'));
    const runMacOpenFallback = vi.fn().mockResolvedValue({
      canceled: false,
      filePaths: ['/Users/selim/Downloads/doc.txt'],
    });

    const result = await showResilientOpenDialog(
      { title: 'Dosya seç', properties: ['openFile'] },
      {
        platform: 'darwin',
        getWindow: () => null,
        showOpenDialog,
        isBundleReplaced: () => false,
        runMacOpenFallback,
      }
    );

    expect(runMacOpenFallback).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ canceled: false, filePaths: ['/Users/selim/Downloads/doc.txt'] });
  });

  it('omits destroyed windows when calling Electron dialog', async () => {
    const destroyedWin = { isDestroyed: () => true } as unknown as BrowserWindow;
    const showOpenDialog = vi.fn().mockResolvedValue({ canceled: true, filePaths: [] });

    await showResilientOpenDialog(
      { title: 'Dosya seç', properties: ['openFile'] },
      {
        platform: 'linux',
        getWindow: () => destroyedWin,
        showOpenDialog,
      }
    );

    expect(showOpenDialog).toHaveBeenCalledWith(undefined, {
      title: 'Dosya seç',
      properties: ['openFile'],
    });
  });
});

describe('showResilientSaveDialog', () => {
  it('falls back to osascript when macOS save panel fails immediately after bundle replacement', async () => {
    let clock = 2000;
    const showSaveDialog = vi.fn().mockImplementation(async () => {
      clock += 8;
      return { canceled: true, filePath: '' };
    });
    const runMacSaveFallback = vi.fn().mockResolvedValue({
      canceled: false,
      filePath: '/Users/selim/Desktop/export.json',
    });

    const result = await showResilientSaveDialog(
      { title: 'Kaydet', defaultPath: 'export.json' },
      {
        platform: 'darwin',
        getWindow: () => null,
        showSaveDialog,
        now: () => clock,
        isBundleReplaced: () => true,
        runMacSaveFallback,
      }
    );

    expect(runMacSaveFallback).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ canceled: false, filePath: '/Users/selim/Desktop/export.json' });
  });
});
