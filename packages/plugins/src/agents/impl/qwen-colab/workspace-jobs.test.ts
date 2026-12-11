import './test-home';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SshModule from './ssh';

const remote = vi.hoisted(() => ({
  jobs: new Map<string, Array<{ jobId: string; name: string; status: string }>>(),
  started: [] as Array<Record<string, unknown>>,
  synced: [] as Array<{ localDir: string; session?: string }>,
  stopped: [] as string[],
}));

vi.mock('./compute', () => ({
  getColabJobStatus: vi.fn(async ({ session }: { session: string }) => ({
    job: null,
    jobs: (remote.jobs.get(session) ?? []).map((j) => ({
      ...j,
      pid: 1,
      exitCode: null,
      startedAt: Date.now(),
      finishedAt: null,
      cwd: '/content',
      logPath: '/x.log',
    })),
    activeCount: 0,
  })),
  startColabJob: vi.fn(async (opts: Record<string, unknown>) => {
    remote.started.push(opts);
    return { jobId: opts.jobId, session: opts.session };
  }),
}));

vi.mock('./project-sync', () => ({
  syncProjectToColab: vi.fn(async (opts: { localDir: string; session?: string }) => {
    remote.synced.push(opts);
    return { localDir: opts.localDir, remoteDir: '/content/projects/app' };
  }),
}));

vi.mock('./ssh', async (importOriginal) => {
  const actual = await importOriginal<typeof SshModule>();
  return {
    ...actual,
    closeColabSshMaster: vi.fn(async () => undefined),
    execFileAsync: vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'stop') remote.stopped.push(args[2] ?? '');
      return { stdout: '', stderr: '', code: 0 };
    }),
  };
});

import { findColabJobRecord, recordColabJob } from './job-registry';
import { listColabWorkSlots } from './work-slot';
import { writeColabWorkSlotStatus } from './work-slot-state';
import { closeColabWorkspace, listColabWorkspaceJobs } from './workspace-jobs';

const saved = {
  state: process.env.SOVRA_COLAB_STATE_FILE,
  work: process.env.SOVRA_COLAB_WORK_STATE_FILE,
};
let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sovra-ws-jobs-'));
  const statePath = join(dir, 'runtime-state.json');
  writeFileSync(
    statePath,
    JSON.stringify({ ownerPid: process.pid, status: { updatedAt: Date.now(), phase: 'stopped' } })
  );
  process.env.SOVRA_COLAB_STATE_FILE = statePath;
  process.env.SOVRA_COLAB_WORK_STATE_FILE = join(dir, 'work-slot.json');
  remote.jobs.clear();
  remote.started.length = 0;
  remote.synced.length = 0;
  remote.stopped.length = 0;
  for (const [id, machine] of [
    ['sovra-is', 'L4'],
    ['sovra-is-2', 'A100'],
  ] as const) {
    writeColabWorkSlotStatus(
      { active: true, phase: 'running', session: id, machine, stageLabel: machine },
      id
    );
  }
});

afterEach(() => {
  for (const [key, value] of [
    ['SOVRA_COLAB_STATE_FILE', saved.state],
    ['SOVRA_COLAB_WORK_STATE_FILE', saved.work],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('workspace jobs', () => {
  it('shows which job runs on which workspace', async () => {
    remote.jobs.set('sovra-is', [{ jobId: 'job-a', name: 'test', status: 'running' }]);
    remote.jobs.set('sovra-is-2', [{ jobId: 'job-b', name: 'egitim', status: 'running' }]);
    const list = await listColabWorkspaceJobs();
    expect(list.map((w) => [w.workspaceId, w.jobs.map((j) => j.name)])).toEqual([
      ['sovra-is', ['test']],
      ['sovra-is-2', ['egitim']],
    ]);
    expect(list[0]?.isDefault).toBe(true);
  });

  it('moves running jobs to another workspace before closing', async () => {
    recordColabJob({
      jobId: 'job-a',
      name: 'render',
      session: 'sovra-is',
      startedAt: Date.now(),
      spec: { cwd: '/content/projects/app', command: 'python render.py', localDir: '/tmp/app' },
    });
    remote.jobs.set('sovra-is', [
      { jobId: 'job-a', name: 'render', status: 'running' },
      { jobId: 'job-old', name: 'eski', status: 'running' },
      { jobId: 'job-done', name: 'bitti', status: 'completed' },
    ]);

    const res = await closeColabWorkspace('sovra-is', { moveJobsTo: 'A100' });

    expect(res.moved).toEqual([{ jobId: 'job-a', name: 'render' }]);
    expect(res.failed.map((f) => f.jobId)).toEqual(['job-old']);
    expect(remote.synced).toEqual([{ localDir: '/tmp/app', session: 'sovra-is-2' }]);
    expect(remote.started[0]).toMatchObject({
      jobId: 'job-a',
      session: 'sovra-is-2',
      command: 'python render.py',
      cwd: '/content/projects/app',
    });
    expect(findColabJobRecord('job-a')).toMatchObject({
      session: 'sovra-is-2',
      movedFrom: 'sovra-is',
    });
    expect(remote.stopped).toEqual(['sovra-is']);
    expect(listColabWorkSlots().map((s) => s.id)).toEqual(['sovra-is-2']);
  });

  it('deduplicates shared project syncs and moves multiple running jobs in parallel', async () => {
    recordColabJob({
      jobId: 'job-1',
      name: 'tests',
      session: 'sovra-is',
      startedAt: Date.now(),
      spec: { cwd: '/content/projects/app', command: 'pnpm test', localDir: '/tmp/app' },
    });
    recordColabJob({
      jobId: 'job-2',
      name: 'typecheck',
      session: 'sovra-is',
      startedAt: Date.now(),
      spec: { cwd: '/content/projects/app', command: 'pnpm typecheck', localDir: '/tmp/app' },
    });
    remote.jobs.set('sovra-is', [
      { jobId: 'job-1', name: 'tests', status: 'running' },
      { jobId: 'job-2', name: 'typecheck', status: 'running' },
    ]);

    const res = await closeColabWorkspace('sovra-is', { moveJobsTo: 'A100' });
    expect(res.moved.map((j) => j.jobId).sort()).toEqual(['job-1', 'job-2']);
    expect(res.failed).toEqual([]);
    // Aynı proje klasörü iki iş için yalnız bir kez eşitlenir.
    expect(remote.synced).toEqual([{ localDir: '/tmp/app', session: 'sovra-is-2' }]);
    expect(remote.started).toHaveLength(2);
  });

  it('refuses to move jobs to a workspace that is not open', async () => {
    await expect(closeColabWorkspace('sovra-is', { moveJobsTo: 'H100' })).rejects.toThrow(
      'açık bir çalışma alanı bulunamadı'
    );
    expect(remote.stopped).toEqual([]);
  });
});
