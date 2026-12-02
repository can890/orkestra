import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  copyProjectPath,
  getOpenProjectFolderLabel,
  openLocalProjectFolder,
} from './project-path-action';

const mocks = vi.hoisted(() => ({
  openIn: vi.fn(),
  copyTextToClipboard: vi.fn(),
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
  }),
}));

vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  getHostClient: async () => ({
    openIn: mocks.openIn,
  }),
  copyTextToClipboard: mocks.copyTextToClipboard,
}));

vi.mock('@orkestra/ui/react/primitives', () => ({
  toast: mocks.toast,
}));

describe('project-path-action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openIn.mockResolvedValue({ success: true });
    mocks.copyTextToClipboard.mockResolvedValue({ success: true });
  });

  it('returns platform-appropriate Turkish open folder labels', () => {
    expect(getOpenProjectFolderLabel('mac')).toBe("Finder'da aç");
    expect(getOpenProjectFolderLabel('windows')).toBe("Dosya Gezgini'nde aç");
    expect(getOpenProjectFolderLabel('linux')).toBe('Klasörde aç');
  });

  it('opens a local project folder directly via host openIn finder', async () => {
    const opened = await openLocalProjectFolder('/Users/selim/Kombina');

    expect(opened).toBe(true);
    expect(mocks.openIn).toHaveBeenCalledWith({
      app: 'finder',
      path: '/Users/selim/Kombina',
    });
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('shows an error toast when opening a local project folder fails', async () => {
    mocks.openIn.mockResolvedValueOnce({ success: false, error: 'Folder missing' });

    const opened = await openLocalProjectFolder('/Users/selim/missing');

    expect(opened).toBe(false);
    expect(mocks.toast.error).toHaveBeenCalledWith('Proje klasörü açılamadı', {
      description: 'Folder missing',
    });
  });

  it('copies a remote SSH project path via host clipboard and notifies the user', async () => {
    const copied = await copyProjectPath('/opt/cansellerai');

    expect(copied).toBe(true);
    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith('/opt/cansellerai');
    expect(mocks.toast).toHaveBeenCalledWith('Dosya yolu kopyalandı', {
      description: '/opt/cansellerai',
    });
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('falls back to navigator.clipboard when host clipboard fails', async () => {
    mocks.copyTextToClipboard.mockResolvedValueOnce({ success: false, error: 'IPC unavailable' });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    try {
      const copied = await copyProjectPath('/home/selim/projects/cansellerai');

      expect(copied).toBe(true);
      expect(writeText).toHaveBeenCalledWith('/home/selim/projects/cansellerai');
      expect(mocks.toast).toHaveBeenCalledWith('Dosya yolu kopyalandı', {
        description: '/home/selim/projects/cansellerai',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows an error toast when both host and browser clipboards fail', async () => {
    mocks.copyTextToClipboard.mockResolvedValueOnce({ success: false, error: 'Denied' });
    vi.stubGlobal('navigator', {});

    try {
      const copied = await copyProjectPath('/opt/cansellerai');

      expect(copied).toBe(false);
      expect(mocks.toast.error).toHaveBeenCalledWith('Dosya yolu kopyalanamadı', {
        description: 'Denied',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores empty or whitespace-only paths', async () => {
    expect(await openLocalProjectFolder('   ')).toBe(false);
    expect(await copyProjectPath('')).toBe(false);
    expect(mocks.openIn).not.toHaveBeenCalled();
    expect(mocks.copyTextToClipboard).not.toHaveBeenCalled();
  });
});
