import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { openWithOS, revealDirectoryInOS, revealInOS } from './open-with-os';

const mocks = vi.hoisted(() => ({
  openPath: vi.fn(),
  showPathInFolder: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  getHostClient: async () => ({
    openPath: mocks.openPath,
    showPathInFolder: mocks.showPathInFolder,
  }),
}));

vi.mock('@orkestra/ui/react/primitives', () => ({
  toast: { error: mocks.toastError },
}));

describe('openWithOS', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openPath.mockResolvedValue({ success: true });
  });

  it('opens a local HostFileRef without discarding its host identity', async () => {
    const ref = hostFileRefFromNativePath('/tmp/photo.png');
    await openWithOS(ref);

    expect(mocks.openPath).toHaveBeenCalledWith({ ref });
  });

  it('surfaces an OS-open failure as a toast', async () => {
    mocks.openPath.mockResolvedValue({ success: false, error: 'no handler' });

    await openWithOS(hostFileRefFromNativePath('/tmp/strange.bin'));

    expect(mocks.toastError).toHaveBeenCalledWith('Could not open /tmp/strange.bin: no handler');
  });

  it('never passes a remote file to the desktop OS opener', async () => {
    await openWithOS(hostFileRefFromNativePath('/tmp/remote.pdf', 'ssh-1'));

    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith(
      'Could not open /tmp/remote.pdf: default applications are only available for local files'
    );
  });

  it.each([
    String.raw`C:\Users\Jane Doe\report #100%.pdf`,
    String.raw`C:\資料\résumé.pdf`,
    String.raw`\\server\share\Team Files\report #100%.pdf`,
  ])('preserves Windows path spelling at the local-host boundary: %s', async (path) => {
    const ref = hostFileRefFromNativePath(path);
    await openWithOS(ref);

    expect(mocks.openPath).toHaveBeenCalledWith({ ref });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});

describe('revealInOS & revealDirectoryInOS', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.showPathInFolder.mockResolvedValue({ success: true, revealed: true });
  });

  it('reveals a local file via showPathInFolder', async () => {
    const ref = hostFileRefFromNativePath('/Users/selim/Developer/Kombina/Kombina.apk');
    const revealed = await revealInOS(ref);

    expect(revealed).toBe(true);
    expect(mocks.showPathInFolder).toHaveBeenCalledWith({ ref });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('never sends a remote file to local Finder', async () => {
    const revealed = await revealInOS(hostFileRefFromNativePath('/home/dev/Kombina.apk', 'ssh-1'));

    expect(revealed).toBe(false);
    expect(mocks.showPathInFolder).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it('checks local directories silently without toasting for non-directories', async () => {
    const ref = hostFileRefFromNativePath('/Users/selim/Developer/Kombina/README');
    mocks.showPathInFolder.mockResolvedValueOnce({ success: true, revealed: false });

    const revealed = await revealDirectoryInOS(ref);

    expect(revealed).toBe(false);
    expect(mocks.showPathInFolder).toHaveBeenCalledWith({ ref, onlyIfDirectory: true });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});
