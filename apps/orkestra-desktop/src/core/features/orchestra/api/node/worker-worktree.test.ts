import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@orkestra/shared';
import { describe, expect, it, vi } from 'vitest';
import type { CreateConversationParams } from '@core/primitives/conversations/api';
import {
  cleanupWorkerWorktree,
  createIsolatedWorkerWorktree,
  mergeWorkerWorktree,
} from './worker-worktree';
import { createWorkflowWorkerPort } from './workflow-worker-port';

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

  it('runs parallel workflow steps in isolated worktrees and merges them sequentially on completion', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orkestra-wf-port-'));
    const repo = join(root, 'repo');
    const created: CreateConversationParams[] = [];
    const promptByWorker = new Map<string, string>();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    try {
      git(root, ['init', repo]);
      writeFileSync(join(repo, 'base.txt'), 'base\n', 'utf8');
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', 'init']);

      const port = createWorkflowWorkerPort(
        {
          logger: logger as never,
          resolveTaskWorkspacePath: async () => repo,
          createConversation: async (params) => {
            created.push(params);
            return {} as never;
          },
          deleteConversation: async () => undefined,
          attach: async () => ok(undefined),
          sendPrompt: async ({ conversationId, promptId }) => {
            promptByWorker.set(conversationId, promptId);
            return ok(undefined);
          },
          cancelTurn: async () => ok(undefined),
          deleteQueuedPrompt: async () => ok(undefined),
          terminate: async () => ok(undefined),
          loadHistory: async (conversationId) => {
            const promptId = promptByWorker.get(conversationId);
            if (!promptId) return ok({ turns: [] });
            return ok({
              turns: [
                {
                  id: 't1',
                  outcome: { kind: 'done' },
                  items: [
                    { kind: 'message', role: 'user', promptId, text: 'do work' },
                    { kind: 'message', role: 'assistant', text: 'done' },
                  ],
                },
              ],
            });
          },
          sessionState: async () => ({
            lifecycle: 'ready',
            isGenerating: false,
            suspended: false,
            queuedPromptIds: [],
          }),
          sessionModel: async () => null,
          setModel: async () => true,
          pendingPermissions: async () => [],
          resolvePermission: async () => ok(undefined),
        },
        { projectId: 'p1', taskId: 't1' },
        { pollMs: 5 }
      );

      const [w1, w2] = await Promise.all([
        port.startWorker({
          runId: 'run1',
          stepId: 'step-a',
          agent: 'claude',
          model: null,
          title: 'A',
          autoApprove: true,
          isolateWorktree: true,
        }),
        port.startWorker({
          runId: 'run1',
          stepId: 'step-b',
          agent: 'codex',
          model: null,
          title: 'B',
          autoApprove: true,
          isolateWorktree: true,
        }),
      ]);
      expect(w1.branchName).toContain('orkestra/worker-');
      expect(w2.branchName).toContain('orkestra/worker-');
      expect(created[0]!.sessionCwd).toBeTruthy();
      expect(created[1]!.sessionCwd).toBeTruthy();
      expect(created[0]!.sessionCwd).not.toBe(created[1]!.sessionCwd);

      writeFileSync(join(created[0]!.sessionCwd!, 'step-a.txt'), 'from-a\n', 'utf8');
      writeFileSync(join(created[1]!.sessionCwd!, 'step-b.txt'), 'from-b\n', 'utf8');

      const [p1, p2] = await Promise.all([
        port.sendPrompt({ workerId: w1.workerId, text: 'do a' }),
        port.sendPrompt({ workerId: w2.workerId, text: 'do b' }),
      ]);
      const [out1, out2] = await Promise.all([
        port.waitForReport({
          workerId: w1.workerId,
          promptId: p1.promptId,
          autoApprove: true,
          signal: new AbortController().signal,
          onPhase: () => undefined,
        }),
        port.waitForReport({
          workerId: w2.workerId,
          promptId: p2.promptId,
          autoApprove: true,
          signal: new AbortController().signal,
          onPhase: () => undefined,
        }),
      ]);

      expect(out1.status).toBe('done');
      expect(out1.mergeStatus).toBe('cleaned');
      expect(out2.status).toBe('done');
      expect(out2.mergeStatus).toBe('cleaned');
      expect(readFileSync(join(repo, 'step-a.txt'), 'utf8')).toBe('from-a\n');
      expect(readFileSync(join(repo, 'step-b.txt'), 'utf8')).toBe('from-b\n');
      expect(existsSync(created[0]!.sessionCwd!)).toBe(false);
      expect(existsSync(created[1]!.sessionCwd!)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
