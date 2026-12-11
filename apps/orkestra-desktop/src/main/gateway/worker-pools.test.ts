import { describe, expect, it } from 'vitest';
import { desktopWorkers } from '@core/manifests/node/workers';
import { desktopWorkerPoolFor } from './worker-pools';

const DEDICATED_WORKERS = ['acp', 'file-search'];
const PTY_WORKERS = ['terminals', 'scripts', 'tui-agents'];
const FS_WORKERS = ['git', 'files'];

describe('desktopWorkerPoolFor', () => {
  it('keeps acp and file-search in dedicated processes', () => {
    for (const worker of DEDICATED_WORKERS) {
      expect(desktopWorkerPoolFor(worker, {})).toBeUndefined();
    }
  });

  it('shares the pty pool across terminals, scripts, and tui-agents', () => {
    for (const worker of PTY_WORKERS) {
      expect(desktopWorkerPoolFor(worker, {})).toBe('pty');
    }
  });

  it('shares the fs pool across git and files and pools runtimes into fewer processes than workers', () => {
    for (const worker of FS_WORKERS) {
      expect(desktopWorkerPoolFor(worker, {})).toBe('fs');
    }

    const pooled = Object.keys(desktopWorkers).filter(
      (worker) => desktopWorkerPoolFor(worker, {}) !== undefined
    );
    const pools = new Set(pooled.map((worker) => desktopWorkerPoolFor(worker, {})));

    expect(pooled.length).toBeGreaterThan(pools.size);
  });

  it('runs every worker dedicated when pooling is switched off', () => {
    for (const worker of Object.keys(desktopWorkers)) {
      expect(desktopWorkerPoolFor(worker, { ORKESTRA_WORKER_POOLS: 'off' })).toBeUndefined();
    }
  });

  it('leaves unknown workers dedicated', () => {
    expect(desktopWorkerPoolFor('not-a-worker', {})).toBeUndefined();
    expect(desktopWorkerPoolFor(undefined, {})).toBeUndefined();
  });
});
