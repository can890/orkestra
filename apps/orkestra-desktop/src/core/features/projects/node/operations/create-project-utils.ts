import { toBranchRef, type RepositorySelector } from '@orkestra/core/runtimes/git/api';
import { err, ok, type Result } from '@orkestra/shared';
import { log } from '@orkestra/shared/logger';
import { hostPathFromNative, nativePathFromHost } from '@core/primitives/desktop-runtime/api';
import {
  bareRefName,
  remoteNameFromQualifiedRef,
  resolveBaseRefFromRemoteDefault,
} from '@core/primitives/git/api';
import type { CreateProjectError } from '@core/primitives/projects/api';
import type { GitRuntimeClient } from '@core/services/runtime-broker/api/clients';
import { gitErrorMessage, repositorySelector } from '@core/services/runtime-broker/node/git';

export async function resolveProjectBaseRef(
  git: GitRuntimeClient,
  repository: RepositorySelector,
  detectedBaseRef: string
): Promise<string> {
  const remoteName = remoteNameFromQualifiedRef(detectedBaseRef);
  if (!remoteName) return detectedBaseRef;

  try {
    const [defaultBranch, refs] = await Promise.all([
      git.repository
        .getDefaultBranch({ ...repository, remote: remoteName })
        .catch(() => ({ success: false as const, error: undefined })),
      git.repository.model.state(repository, 'refs').snapshot(),
    ]);
    const branches = refs.data.branches.map(toBranchRef);
    const gitDefaultBranch =
      defaultBranch.success ? (defaultBranch.data.branch ?? undefined) : undefined;
    const candidate = resolveBaseRefFromRemoteDefault({
      detectedBaseRef,
      gitDefaultBranch,
      branches,
    });

    // Uzak dal referansı (ör. sığ etiket klonunda `origin/main`) yerelde yoksa kırık uzak ref
    // kaydetmek yerine var olan yerel dala düş.
    const candidateRemote = remoteNameFromQualifiedRef(candidate);
    if (candidateRemote && branches.length > 0) {
      const candidateBranch = bareRefName(candidate);
      const hasRemoteCandidate = branches.some(
        (b) => b.type === 'remote' && b.remote.name === candidateRemote && b.branch === candidateBranch
      );
      if (!hasRemoteCandidate) {
        const localBranches = branches.filter((b) => b.type === 'local');
        const preferredNames = [
          candidateBranch,
          bareRefName(detectedBaseRef),
          'main',
          'master',
        ];
        const fallbackLocal =
          preferredNames
            .map((name) => localBranches.find((b) => b.branch === name))
            .find((b) => b !== undefined) ?? localBranches[0];
        if (fallbackLocal) {
          return fallbackLocal.branch;
        }
      }
    }

    return candidate;
  } catch (error) {
    log.debug('Failed to resolve project base ref, using detected base ref', {
      detectedBaseRef,
      error,
    });
    return detectedBaseRef;
  }
}

export async function ensureProjectRepository(
  git: GitRuntimeClient,
  path: string,
  initGitRepository?: boolean
): Promise<Result<{ rootPath: string; baseRef: string }, CreateProjectError>> {
  const ensured = await git.ensureRepository({
    path: hostPathFromNative(path),
    options: { initIfMissing: initGitRepository ?? false },
  });
  if (!ensured.success) {
    return err({ ...ensured.error, path: nativePathFromHost(ensured.error.path) });
  }

  try {
    const rootPath = nativePathFromHost(ensured.data.rootPath);
    const repository = repositorySelector(rootPath);
    const baseRef = await resolveProjectBaseRef(git, repository, ensured.data.baseRef);
    return ok({ rootPath, baseRef });
  } catch (error) {
    return err({
      type: 'open-repository-failed',
      path: nativePathFromHost(ensured.data.rootPath),
      message: gitErrorMessage(error),
    });
  }
}
