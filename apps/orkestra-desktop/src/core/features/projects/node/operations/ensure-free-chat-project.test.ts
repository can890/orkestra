import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostRef } from '@orkestra/core/primitives/host/api';
import { POSIX_PATH_PROFILE } from '@orkestra/core/primitives/path/api';
import { err, ok } from '@orkestra/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostPathFromNative, nativePathFromHost } from '@core/primitives/desktop-runtime/api';
import {
  FREE_CHAT_PROJECT_ID,
  freeChatProjectIdForHost,
  type LocalProject,
  type SshProject,
} from '@core/primitives/projects/api';

const mocks = vi.hoisted(() => ({
  createProject: vi.fn(),
  getProjectById: vi.fn(),
  getProjectByPath: vi.fn(),
}));

vi.mock('./create-project', () => ({
  createProject: mocks.createProject,
}));

vi.mock('./getProjects', () => ({
  getProjectById: mocks.getProjectById,
  getProjectByPath: mocks.getProjectByPath,
}));

import { ensureFreeChatProject } from './ensure-free-chat-project';

function sampleProject(path: string): LocalProject {
  return {
    type: 'local',
    id: FREE_CHAT_PROJECT_ID,
    name: 'Sohbetler',
    path,
    baseRef: null,
    repositoryWorkspaceId: 'ws-free-chat',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function sampleSshProject(connectionId: string, path: string): SshProject {
  return {
    type: 'ssh',
    id: freeChatProjectIdForHost({ type: 'ssh', connectionId }),
    connectionId,
    name: 'Sohbetler',
    path,
    baseRef: null,
    repositoryWorkspaceId: 'ws-ssh-free-chat',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('ensureFreeChatProject', () => {
  let tempRoot: string;
  const fakeDeps = { db: {} as never, runtimes: {} as never };

  beforeEach(async () => {
    vi.clearAllMocks();
    tempRoot = await mkdtemp(join(tmpdir(), 'orkestra-free-chat-'));
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('klası oluşturur ve git deposu olmadan dahili serbest sohbet projesini yaratır', async () => {
    const targetDir = join(tempRoot, 'free-chats');
    const created = sampleProject(targetDir);
    mocks.getProjectById.mockResolvedValueOnce(undefined);
    mocks.getProjectByPath.mockResolvedValueOnce(undefined);
    mocks.createProject.mockResolvedValueOnce(ok(created));

    const res = await ensureFreeChatProject(fakeDeps, targetDir);

    expect(res).toEqual(ok(created));
    expect((await stat(targetDir)).isDirectory()).toBe(true);
    expect(mocks.createProject).toHaveBeenCalledWith(fakeDeps, {
      id: FREE_CHAT_PROJECT_ID,
      type: 'local',
      name: 'Sohbetler',
      path: targetDir,
      initGitRepository: false,
    });
  });

  it('tekrar çağrıda mevcut dahili projeyi yeniden kullanır', async () => {
    const targetDir = join(tempRoot, 'free-chats');
    const existing = sampleProject(targetDir);
    mocks.getProjectById.mockResolvedValueOnce(existing);

    const res = await ensureFreeChatProject(fakeDeps, targetDir);

    expect(res).toEqual(ok(existing));
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it('kimlik bulunmazsa aynı dizindeki projeyi döndürür', async () => {
    const targetDir = join(tempRoot, 'free-chats');
    const existing = sampleProject(targetDir);
    mocks.getProjectById.mockResolvedValueOnce(undefined);
    mocks.getProjectByPath.mockResolvedValueOnce(existing);

    const res = await ensureFreeChatProject(fakeDeps, targetDir);

    expect(res).toEqual(ok(existing));
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it('uzak SSH makinesinde dizin zincirini oluşturup SSH serbest sohbet projesini yaratır', async () => {
    const existingDirs = new Set(['/home/selim']);
    const createdDirs: string[] = [];
    const runtimeClient = vi.fn().mockResolvedValueOnce(
      ok({
        files: {
          getHomeDir: vi.fn().mockResolvedValueOnce({
            path: hostPathFromNative('/home/selim'),
            profile: POSIX_PATH_PROFILE,
          }),
          fs: {
            exists: vi.fn().mockImplementation(async ({ path }) => {
              const native = nativePathFromHost(path);
              return ok({ exists: existingDirs.has(native) });
            }),
            createDirectory: vi.fn().mockImplementation(async ({ path }) => {
              const native = nativePathFromHost(path);
              createdDirs.push(native);
              existingDirs.add(native);
              return ok(undefined);
            }),
          },
        },
      })
    );

    const expectedPath = '/home/selim/.local/share/orkestra/free-chats';
    const created = sampleSshProject('huawei-1', expectedPath);
    mocks.getProjectById.mockResolvedValueOnce(undefined);
    mocks.getProjectByPath.mockResolvedValueOnce(undefined);
    mocks.createProject.mockResolvedValueOnce(ok(created));

    const sshDeps = { db: {} as never, runtimes: { client: runtimeClient } as never };
    const res = await ensureFreeChatProject(sshDeps, { type: 'ssh', connectionId: 'huawei-1' });

    expect(res).toEqual(ok(created));
    expect(runtimeClient).toHaveBeenCalledWith(hostRef('remote', 'huawei-1'));
    expect(createdDirs).toEqual([
      '/home/selim/.local',
      '/home/selim/.local/share',
      '/home/selim/.local/share/orkestra',
      '/home/selim/.local/share/orkestra/free-chats',
    ]);
    expect(mocks.createProject).toHaveBeenCalledWith(sshDeps, {
      id: freeChatProjectIdForHost({ type: 'ssh', connectionId: 'huawei-1' }),
      type: 'ssh',
      connectionId: 'huawei-1',
      name: 'Sohbetler',
      path: expectedPath,
      initGitRepository: false,
    });
  });

  it('SSH serbest sohbet projesi zaten varsa uzak dosya sistemine gitmeden onu döndürür', async () => {
    const existing = sampleSshProject('huawei-1', '/home/selim/.local/share/orkestra/free-chats');
    const runtimeClient = vi.fn();
    mocks.getProjectById.mockResolvedValueOnce(existing);

    const res = await ensureFreeChatProject(
      { db: {} as never, runtimes: { client: runtimeClient } as never },
      { type: 'ssh', connectionId: 'huawei-1' }
    );

    expect(res).toEqual(ok(existing));
    expect(runtimeClient).not.toHaveBeenCalled();
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it('SSH makinesi erişilemiyorsa çalışma zamanı hatasını döndürür', async () => {
    const host = hostRef('remote', 'huawei-offline');
    const runtimeError = {
      type: 'host-unavailable' as const,
      host,
      message: 'SSH bağlantısı kapalı',
    };
    const runtimeClient = vi.fn().mockResolvedValueOnce(err(runtimeError));
    mocks.getProjectById.mockResolvedValueOnce(undefined);

    const res = await ensureFreeChatProject(
      { db: {} as never, runtimes: { client: runtimeClient } as never },
      { type: 'ssh', connectionId: 'huawei-offline' }
    );

    expect(res).toEqual(err(runtimeError));
    expect(mocks.createProject).not.toHaveBeenCalled();
  });
});
