import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cleanupWorkerWorktree,
  createIsolatedWorkerWorktree,
  mergeWorkerWorktree,
} from './worker-worktree';

function git(cwd: string, args: string[]) {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

describe('worker-worktree isolation & merge', () => {
  it('isolates parallel worker edits in separate worktrees and merges cleanly into main workspace', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orkestra-wt-test-'));
    const repo = join(root, 'repo');
    try {
      git(root, ['init', repo]);
      writeFileSync(join(repo, 'base.txt'), 'hello\n', 'utf8');
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', 'init']);

      const wt1 = await createIsolatedWorkerWorktree(repo, 'worker-alpha-111');
      const wt2 = await createIsolatedWorkerWorktree(repo, 'worker-beta-222');
      expect(wt1).not.toBeNull();
      expect(wt2).not.toBeNull();

      // Two workers edit different files in parallel without colliding.
      writeFileSync(join(wt1!.worktreePath, 'alpha.txt'), 'from alpha\n', 'utf8');
      writeFileSync(join(wt2!.worktreePath, 'beta.txt'), 'from beta\n', 'utf8');

      const merge1 = await mergeWorkerWorktree({
        baseWorkspacePath: repo,
        worktreePath: wt1!.worktreePath,
        branchName: wt1!.branchName,
      });
      expect(merge1.ok).toBe(true);
      expect(merge1.commitsMerged).toBe(1);

      const merge2 = await mergeWorkerWorktree({
        baseWorkspacePath: repo,
        worktreePath: wt2!.worktreePath,
        branchName: wt2!.branchName,
      });
      expect(merge2.ok).toBe(true);
      expect(merge2.commitsMerged).toBe(1);

      expect(readFileSync(join(repo, 'alpha.txt'), 'utf8')).toBe('from alpha\n');
      expect(readFileSync(join(repo, 'beta.txt'), 'utf8')).toBe('from beta\n');

      await cleanupWorkerWorktree({
        baseWorkspacePath: repo,
        worktreePath: wt1!.worktreePath,
        branchName: wt1!.branchName,
      });
      await cleanupWorkerWorktree({
        baseWorkspacePath: repo,
        worktreePath: wt2!.worktreePath,
        branchName: wt2!.branchName,
      });
      expect(existsSync(wt1!.worktreePath)).toBe(false);
      expect(existsSync(wt2!.worktreePath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
