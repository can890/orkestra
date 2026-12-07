import { encodeResourceUri } from '@orkestra/core/primitives/path/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import {
  clearResolvedArtifactCache,
  createTranscriptArtifactExists,
  createTranscriptArtifactMediaUrl,
  createTranscriptArtifactResolver,
  createTranscriptArtifactSaver,
} from './transcript-artifact-commands';

const mocks = vi.hoisted(() => ({
  readBytes: vi.fn(),
  exists: vi.fn(),
  mediaOpen: vi.fn(),
  mediaRelease: vi.fn(),
  mediaSaveCopy: vi.fn(),
  workspace: { path: '/home/dev/project', sshConnectionId: 'ssh-1' as string | undefined },
  project: undefined as
    | { type: 'local'; path: string }
    | { type: 'ssh'; path: string; connectionId: string }
    | undefined,
  machines: [] as Array<{ id: string; username?: string; state: string }>,
}));
vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => ({
    fs: { readBytes: mocks.readBytes, exists: mocks.exists },
    media: { open: mocks.mediaOpen, release: mocks.mediaRelease, saveCopy: mocks.mediaSaveCopy },
  }),
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: () => ({ workspaceId: 'workspace-1' }),
  asProvisioned: (value: unknown) => value,
}));
vi.mock('@core/features/workspaces/api/browser/stores/workspace-registry', () => ({
  workspaceRegistry: { get: () => mocks.workspace },
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectStore: () => (mocks.project ? { data: mocks.project } : undefined),
}));
vi.mock('@core/features/machines/contributions/app-stores', () => ({
  getMachinesStore: () => ({
    connections: mocks.machines,
    stateFor: (id: string) => mocks.machines.find((m) => m.id === id)?.state ?? 'disconnected',
  }),
}));
afterEach(() => {
  vi.restoreAllMocks();
  clearResolvedArtifactCache();
  mocks.workspace = { path: '/home/dev/project', sshConnectionId: 'ssh-1' };
  mocks.project = undefined;
  mocks.machines = [];
  mocks.readBytes.mockReset();
  mocks.exists.mockReset();
  mocks.mediaOpen.mockReset();
  mocks.mediaRelease.mockReset();
  mocks.mediaSaveCopy.mockReset();
});

const resolve = createTranscriptArtifactResolver({ projectId: 'project', taskId: 'task' });
const exists = createTranscriptArtifactExists({ projectId: 'project', taskId: 'task' });

function download(totalSize = 3, truncated = false) {
  return {
    success: true,
    data: {
      meta: { totalSize, truncated, mimeType: 'image/png' },
      chunks: async function* () {
        yield new Uint8Array([1, 2, 3]);
      },
      cancel: vi.fn(),
    },
  };
}

describe('transcript artifact host resolution', () => {
  it.each([
    ['out/cat.png', '/home/dev/project/out/cat.png'],
    ['/tmp/cat.png', '/tmp/cat.png'],
    ['file:///tmp/cat%20photo.png', '/tmp/cat photo.png'],
    ['sandbox:/mnt/data/cat.png', '/mnt/data/cat.png'],
  ])('reads %s on the task host and releases its object URL', async (uri, path) => {
    mocks.readBytes.mockResolvedValue(download());
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const result = await resolve({ uri, name: 'Cat' });
    expect(mocks.readBytes).toHaveBeenCalledWith(
      {
        uri: encodeResourceUri(hostFileRefFromNativePath(path, 'ssh-1')),
        options: { stream: true, offset: 0 },
      },
      { signal: undefined }
    );
    expect(create).toHaveBeenCalledWith(expect.any(Blob));
    result.dispose?.();
    expect(revoke).toHaveBeenCalledWith('blob:preview');
  });

  it.each([
    ['out/cat.png', '/home/dev/project/out/cat.png'],
    ['/tmp/cat.png', '/tmp/cat.png'],
    ['file:///tmp/cat%20photo.png', '/tmp/cat photo.png'],
    ['sandbox:/mnt/data/cat.png', '/mnt/data/cat.png'],
  ])('probes %s at the same host ref the resolver reads', async (uri, path) => {
    mocks.exists.mockResolvedValue({ success: true, data: { exists: true } });
    const signal = new AbortController().signal;
    await expect(exists({ uri, name: 'Cat' }, { signal })).resolves.toBe(true);
    expect(mocks.exists).toHaveBeenCalledWith(
      { uri: encodeResourceUri(hostFileRefFromNativePath(path, 'ssh-1')) },
      { signal }
    );
  });

  it('reports a web public-dir path that is not on disk as absent', async () => {
    mocks.exists.mockResolvedValue({ success: true, data: { exists: false } });
    await expect(exists({ uri: '/brand/hat-one-mark.png', name: 'mark' })).resolves.toBe(false);
    expect(mocks.exists).toHaveBeenCalledWith(
      { uri: encodeResourceUri(hostFileRefFromNativePath('/brand/hat-one-mark.png', 'ssh-1')) },
      undefined
    );
  });

  it('rejects when the exists call itself fails so the card stays visible', async () => {
    mocks.exists.mockResolvedValue({
      success: false,
      error: { type: 'host-unavailable', host: { kind: 'local' }, message: 'down' },
    });
    await expect(exists({ uri: '/tmp/cat.png', name: 'Cat' })).rejects.toThrow('doğrulanamadı');
    mocks.exists.mockResolvedValue({
      success: false,
      error: { type: 'io', path: '/x', message: 'x' },
    });
    await expect(exists({ uri: '/tmp/cat.png', name: 'Cat' })).rejects.toThrow('doğrulanamadı');
  });

  it('treats a definitive not-found answer as absent', async () => {
    mocks.exists.mockResolvedValue({
      success: false,
      error: { type: 'not-found', path: '/tmp/cat.png' },
    });
    await expect(exists({ uri: '/tmp/cat.png', name: 'Cat' })).resolves.toBe(false);
  });

  it('answers false for unsupported schemes without calling the host', async () => {
    await expect(exists({ uri: 'javascript:alert(1)', name: 'x' })).resolves.toBe(false);
    await expect(exists({ uri: 'file://other-host/tmp/a.png', name: 'x' })).resolves.toBe(false);
    expect(mocks.exists).not.toHaveBeenCalled();
  });

  it('explains a missing file separately from transport failures', async () => {
    mocks.readBytes.mockResolvedValue({
      success: false,
      error: { type: 'not-found', path: '/brand/hat-one-mark.png' },
    });
    await expect(resolve({ uri: '/brand/hat-one-mark.png', name: 'mark' })).rejects.toThrow(
      'Dosya bulunamadı.'
    );
    mocks.readBytes.mockResolvedValue({
      success: false,
      error: { type: 'host-unavailable', host: { kind: 'local' }, message: 'down' },
    });
    await expect(resolve({ uri: '/tmp/cat.png', name: 'Cat' })).rejects.toThrow(
      'makine bağlantısını'
    );
  });

  it('cancels truncated transfers and explains old remote runtime limits', async () => {
    const result = download(101 * 1024 * 1024, true);
    mocks.readBytes.mockResolvedValue(result);
    await expect(resolve({ uri: '/tmp/movie.mp4', name: 'Movie' })).rejects.toThrow(
      'Uzak makinenin'
    );
    expect(result.data.cancel).toHaveBeenCalledOnce();
  });

  it('rejects foreign file authorities and executable schemes before reading', async () => {
    await expect(resolve({ uri: 'file://other-host/tmp/cat.png', name: 'Cat' })).rejects.toThrow(
      'desteklenmiyor'
    );
    await expect(resolve({ uri: 'javascript:alert(1)', name: 'Cat' })).rejects.toThrow(
      'desteklenmiyor'
    );
    expect(mocks.readBytes).not.toHaveBeenCalled();
  });
});

describe('transcript artifact media streaming', () => {
  const mediaUrl = createTranscriptArtifactMediaUrl({ projectId: 'project', taskId: 'task' });
  const save = createTranscriptArtifactSaver({ projectId: 'project', taskId: 'task' });

  it('mints a stream URL on the task host and releases the token on dispose', async () => {
    mocks.mediaOpen.mockResolvedValue({
      success: true,
      data: {
        url: 'orkestra-media://media/token-1',
        token: 'token-1',
        name: 'final.mp4',
        mimeType: 'video/mp4',
        size: 4 * 1024 ** 3,
      },
    });
    mocks.mediaRelease.mockResolvedValue(undefined);
    const signal = new AbortController().signal;
    const result = await mediaUrl({ uri: 'renders/final.mp4', name: 'final.mp4' }, { signal });
    expect(mocks.mediaOpen).toHaveBeenCalledWith(
      {
        uri: encodeResourceUri(
          hostFileRefFromNativePath('/home/dev/project/renders/final.mp4', 'ssh-1')
        ),
      },
      { signal }
    );
    expect(mocks.readBytes).not.toHaveBeenCalled();
    expect(result).toMatchObject({ url: 'orkestra-media://media/token-1', size: 4 * 1024 ** 3 });
    result.dispose?.();
    expect(mocks.mediaRelease).toHaveBeenCalledWith({ token: 'token-1' });
  });

  it('surfaces host errors and saves through the main process', async () => {
    mocks.mediaOpen.mockResolvedValue({
      success: false,
      error: { type: 'forbidden', message: 'Bu dosya güvenlik nedeniyle açılamaz.' },
    });
    await expect(mediaUrl({ uri: '/home/dev/.ssh/a.mp4', name: 'a.mp4' })).rejects.toThrow(
      'güvenlik'
    );
    await expect(mediaUrl({ uri: 'https://example.com/a.mp4', name: 'a.mp4' })).rejects.toThrow();

    mocks.mediaSaveCopy.mockResolvedValue({ success: true, data: { path: '/Users/me/a.mp4' } });
    await expect(save({ uri: 'a.mp4', name: 'a.mp4' })).resolves.toBe('/Users/me/a.mp4');
    expect(mocks.mediaSaveCopy).toHaveBeenCalledWith(
      { uri: encodeResourceUri(hostFileRefFromNativePath('/home/dev/project/a.mp4', 'ssh-1')) },
      { timeoutMs: expect.any(Number) }
    );
  });
});

describe('transcript artifact smart fallback resolution', () => {
  it('resolves web-root paths like /covers/hero.jpg from workspace public directory and reuses cached target', async () => {
    const publicUri = encodeResourceUri(
      hostFileRefFromNativePath('/home/dev/project/public/covers/hero.jpg', 'ssh-1')
    );
    mocks.exists.mockImplementation(async ({ uri }: { uri: string }) => ({
      success: true,
      data: { exists: uri === publicUri },
    }));
    mocks.readBytes.mockResolvedValue(download());
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:hero');

    await expect(exists({ uri: '/covers/hero.jpg', name: 'hero.jpg' })).resolves.toBe(true);
    const resolved = await resolve({ uri: '/covers/hero.jpg', name: 'hero.jpg' });
    expect(resolved.url).toBe('blob:hero');
    expect(mocks.readBytes).toHaveBeenCalledWith(
      { uri: publicUri, options: { stream: true, offset: 0 } },
      { signal: undefined }
    );
  });

  it('expands tilde paths, strips query/hash, and decodes percent-encoded paths', async () => {
    const tildeUri = encodeResourceUri(
      hostFileRefFromNativePath('/home/dev/Desktop/shot.png', 'ssh-1')
    );
    const decodedUri = encodeResourceUri(
      hostFileRefFromNativePath('/tmp/my photo.png', 'ssh-1')
    );
    mocks.exists.mockImplementation(async ({ uri }: { uri: string }) => ({
      success: true,
      data: { exists: uri === tildeUri || uri === decodedUri },
    }));

    await expect(exists({ uri: '~/Desktop/shot.png?v=2#top', name: 'shot.png' })).resolves.toBe(
      true
    );
    await expect(exists({ uri: '/tmp/my%20photo.png?t=9', name: 'my photo.png' })).resolves.toBe(
      true
    );
  });

  it('falls back from worktree path to main project repository when missing in worktree', async () => {
    mocks.workspace = {
      path: '/Users/selim/.orkestra-worktrees/app/orkestra-wt-1',
      sshConnectionId: undefined,
    };
    mocks.project = { type: 'local', path: '/Users/selim/Developer/app' };
    const repoUri = encodeResourceUri(
      hostFileRefFromNativePath('/Users/selim/Developer/app/public/logo.png', undefined)
    );
    mocks.exists.mockImplementation(async ({ uri }: { uri: string }) => ({
      success: true,
      data: { exists: uri === repoUri },
    }));

    await expect(
      exists({
        uri: '/Users/selim/.orkestra-worktrees/app/orkestra-wt-1/public/logo.png',
        name: 'logo.png',
      })
    ).resolves.toBe(true);
  });

  it('falls back across local Mac and connected SSH hosts for Linux/macOS absolute paths', async () => {
    mocks.workspace = {
      path: '/Users/selim/.local/share/orkestra/free-chats',
      sshConnectionId: undefined,
    };
    mocks.machines = [
      { id: 'huawei-ssh', username: 'selim', state: 'connected' },
      { id: 'offline-ssh', username: 'other', state: 'disconnected' },
    ];
    const remoteUri = encodeResourceUri(
      hostFileRefFromNativePath('/home/selim/projects/film/kapak.png', 'huawei-ssh')
    );
    mocks.exists.mockImplementation(async ({ uri }: { uri: string }) => ({
      success: true,
      data: { exists: uri === remoteUri },
    }));
    mocks.readBytes.mockImplementation(async ({ uri }: { uri: string }) =>
      uri === remoteUri
        ? download()
        : { success: false, error: { type: 'not-found', path: uri } }
    );
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:remote-kapak');

    const res = await resolve({
      uri: '/home/selim/projects/film/kapak.png',
      name: 'kapak.png',
    });
    expect(res.url).toBe('blob:remote-kapak');
    expect(mocks.exists).not.toHaveBeenCalledWith(
      {
        uri: encodeResourceUri(
          hostFileRefFromNativePath('/home/selim/projects/film/kapak.png', 'offline-ssh')
        ),
      },
      undefined
    );
  });

  it('rejects code template and glob paths immediately without probing the host', async () => {
    await expect(
      exists({ uri: '/seed-garments/${spec.slug}.png', name: '${spec.slug}.png' })
    ).resolves.toBe(false);
    await expect(exists({ uri: '/tmp/frame_%04d.png', name: 'frame_%04d.png' })).resolves.toBe(
      false
    );
    await expect(exists({ uri: '/tmp/scene_*.mp4', name: 'scene_*.mp4' })).resolves.toBe(false);
    expect(mocks.exists).not.toHaveBeenCalled();
  });
});
