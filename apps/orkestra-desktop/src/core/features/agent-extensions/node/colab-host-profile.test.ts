import { describe, expect, it, vi } from 'vitest';
import { ColabRunHistory, readProjectHostLoad, readRouteTiming } from './colab-host-profile';

describe('project profiles', () => {
  it('does not fall back to desktop telemetry if a remote sensor fails', async () => {
    const local = vi.fn(() => null);
    const host = {
      id: 'ssh:test',
      label: 'test',
      spawn: vi.fn(),
      exec: vi.fn(async () => ({ code: 0, stdout: 'unavailable', stderr: '' })),
    };
    expect(await readProjectHostLoad(host, local)).toBeNull();
    expect(local).not.toHaveBeenCalled();
  });

  it('separates observed durations by project host, command and worker', () => {
    const history = new ColabRunHistory();
    const key = history.key(null, '/repo', 'build');
    const other = history.key(
      { id: 'ssh:test', label: 'test', exec: vi.fn(), spawn: vi.fn() },
      '/repo',
      'build'
    );
    history.record(key, 'g', 30);
    history.record(key, 'g', 10);
    expect(history.read(key, 'g')).toBe(22);
    expect(history.read(other, 'g')).toBeUndefined();
    expect(history.read(key, 'v')).toBeUndefined();
    expect(history.read(history.key(null, '/repo', 'test'), 'g')).toBeUndefined();
    expect(key).not.toContain('/repo');
    expect(readRouteTiming({ overhead_seconds: 0 })).toEqual({ overheadSeconds: 0 });
    expect(() => readRouteTiming({ local_seconds: Infinity })).toThrow();
  });
});
