import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hostRef, LOCAL_HOST_REF } from '@orkestra/core/primitives/host/api';
import {
  absoluteDirname,
  joinAbsolute,
  type HostAbsolutePath,
} from '@orkestra/core/primitives/path/api';
import type { HostRuntimesClient } from '@orkestra/core/services/runtime-broker/api';
import { err, ok, type Result } from '@orkestra/shared';
import {
  fileKeyForAbsolutePath,
  hostPathFromNative,
  nativePathFromHost,
} from '@core/primitives/desktop-runtime/api';
import {
  FREE_CHAT_PROJECT_ID,
  freeChatProjectIdForHost,
  type CreateProjectError,
  type CreateProjectResult,
  type FreeChatHostTarget,
} from '@core/primitives/projects/api';
import { fsErrorMessage } from '@core/services/runtime-broker/node/files';
import { createProject, type CreateProjectDependencies } from './create-project';
import { getProjectById, getProjectByPath } from './getProjects';

const FREE_CHAT_RELATIVE_SEGMENTS = ['.local', 'share', 'orkestra', 'free-chats'] as const;

export function freeChatWorkspaceDirectory(): string {
  return join(homedir(), ...FREE_CHAT_RELATIVE_SEGMENTS);
}

/**
 * Herhangi bir proje veya git deposu seçilmeden açılan serbest sohbetler için
 * tekil, kalıcı yerel veya uzak SSH çalışma dizinini ve dahili projeyi garantiler.
 */
export async function ensureFreeChatProject(
  dependencies: CreateProjectDependencies,
  hostOrDir?: FreeChatHostTarget | string,
  dirOverride?: string
): Promise<CreateProjectResult> {
  const host: FreeChatHostTarget =
    typeof hostOrDir === 'string' || !hostOrDir ? { type: 'local' } : hostOrDir;
  const resolvedDirOverride = typeof hostOrDir === 'string' ? hostOrDir : dirOverride;

  if (host.type === 'ssh') {
    return ensureRemoteFreeChatProject(dependencies, host.connectionId, resolvedDirOverride);
  }

  const dir = resolvedDirOverride ?? freeChatWorkspaceDirectory();
  await mkdir(dir, { recursive: true });

  const existingById = await getProjectById(dependencies.db, FREE_CHAT_PROJECT_ID);
  if (existingById) return ok(existingById);

  const existingByPath = await getProjectByPath(dependencies.db, LOCAL_HOST_REF, dir);
  if (existingByPath) return ok(existingByPath);

  return createProject(dependencies, {
    id: FREE_CHAT_PROJECT_ID,
    type: 'local',
    name: 'Sohbetler',
    path: dir,
    initGitRepository: false,
  });
}

async function ensureRemoteFreeChatProject(
  dependencies: CreateProjectDependencies,
  connectionId: string,
  dirOverride?: string
): Promise<CreateProjectResult> {
  const projectId = freeChatProjectIdForHost({ type: 'ssh', connectionId });
  const existingById = await getProjectById(dependencies.db, projectId);
  if (existingById) return ok(existingById);

  const remoteHost = hostRef('remote', connectionId);
  const runtime = await dependencies.runtimes.client(remoteHost);
  if (!runtime.success) return err(runtime.error);

  let targetPath: HostAbsolutePath;
  if (dirOverride) {
    try {
      targetPath = hostPathFromNative(dirOverride);
    } catch (error) {
      return err({
        type: 'invalid-directory',
        path: dirOverride,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } else {
    try {
      const home = await runtime.data.files.getHomeDir();
      const joined = joinAbsolute(home.path, ...FREE_CHAT_RELATIVE_SEGMENTS);
      if (!joined.success) {
        return err({
          type: 'invalid-directory',
          path: nativePathFromHost(home.path),
          message: joined.error.message,
        });
      }
      targetPath = joined.data;
    } catch (error) {
      return err({
        type: 'inspect-failed',
        path: '~',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const ensuredDir = await ensureRemoteDirectory(runtime.data.files, targetPath);
  if (!ensuredDir.success) return ensuredDir;

  const dir = nativePathFromHost(targetPath);
  const existingByPath = await getProjectByPath(dependencies.db, remoteHost, dir);
  if (existingByPath) return ok(existingByPath);

  return createProject(dependencies, {
    id: projectId,
    type: 'ssh',
    connectionId,
    name: 'Sohbetler',
    path: dir,
    initGitRepository: false,
  });
}

async function ensureRemoteDirectory(
  files: HostRuntimesClient['files'],
  target: HostAbsolutePath
): Promise<Result<void, CreateProjectError>> {
  const missingDirectories: HostAbsolutePath[] = [];
  let candidate = target;

  for (;;) {
    const exists = await files.fs.exists(fileKeyForAbsolutePath(candidate));
    if (exists.success && exists.data.exists) break;
    if (!exists.success && exists.error.type !== 'not-found') {
      return err({
        type: 'inspect-failed',
        path: nativePathFromHost(candidate),
        message: fsErrorMessage(exists.error),
      });
    }

    missingDirectories.push(candidate);
    const parent = absoluteDirname(candidate);
    if (!parent) {
      return err({
        type: 'invalid-directory',
        path: nativePathFromHost(candidate),
        message: 'Uzak makinede serbest sohbet dizini için üst klasör bulunamadı.',
      });
    }
    candidate = parent;
  }

  for (let index = missingDirectories.length - 1; index >= 0; index -= 1) {
    const directory = missingDirectories[index];
    if (!directory) continue;
    const created = await files.fs.createDirectory(fileKeyForAbsolutePath(directory));
    if (!created.success && created.error.type !== 'already-exists') {
      return err({
        type: 'invalid-directory',
        path: nativePathFromHost(directory),
        message: fsErrorMessage(created.error),
      });
    }
  }

  return ok();
}
