import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateHostLoad,
  parseDarwinVmStatAvailableBytes,
  parseLinuxMemAvailableBytes,
  readHostLoadSnapshot,
  resetHostLoadCache,
} from './colab-host-load';

const GB = 1024 ** 3;

afterEach(() => {
  resetHostLoadCache();
});

describe('colabHostLoad', () => {
  it('classifies healthy hosts with concise telemetry summary', () => {
    const snap = evaluateHostLoad({
      cpuCores: 10,
      load1m: 3.0,
      totalMemBytes: 16 * GB,
      availableMemBytes: 6.8 * GB,
      measuredAt: 1_760_000_000_000,
    });

    expect(snap.level).toBe('healthy');
    expect(snap.cpuCores).toBe(10);
    expect(snap.load1m).toBe(3.0);
    expect(snap.loadPerCore).toBeCloseTo(0.3, 4);
    expect(snap.totalMemGb).toBeCloseTo(16.0, 4);
    expect(snap.availableMemGb).toBeCloseTo(6.8, 4);
    expect(snap.freeMemRatio).toBeCloseTo(6.8 / 16, 4);
    expect(snap.summary).toBe('healthy (6.8/16.0 GB free, load 0.30/core)');
    expect(snap.measuredAt).toBe(1_760_000_000_000);
  });

  it('classifies elevated hosts by free memory ratio, absolute GB, or CPU load per core', () => {
    const byRatio = evaluateHostLoad({
      cpuCores: 10,
      load1m: 2.0,
      totalMemBytes: 20 * GB,
      availableMemBytes: 5.2 * GB, // 26% (< 30%), > 4.5 GB
      measuredAt: 1000,
    });
    expect(byRatio.level).toBe('elevated');
    expect(byRatio.summary).toBe('elevated (5.2/20.0 GB free, load 0.20/core)');

    const byAbsoluteGb = evaluateHostLoad({
      cpuCores: 8,
      load1m: 1.6,
      totalMemBytes: 12 * GB,
      availableMemBytes: 4.2 * GB, // 35% (>= 30%), < 4.5 GB
      measuredAt: 1000,
    });
    expect(byAbsoluteGb.level).toBe('elevated');

    const byCpuLoad = evaluateHostLoad({
      cpuCores: 10,
      load1m: 6.5, // 0.65/core (>= 0.60)
      totalMemBytes: 16 * GB,
      availableMemBytes: 9.0 * GB,
      measuredAt: 1000,
    });
    expect(byCpuLoad.level).toBe('elevated');
    expect(byCpuLoad.summary).toBe('elevated (9.0/16.0 GB free, load 0.65/core)');
  });

  it('classifies stressed hosts by low RAM ratio, low absolute GB, or high CPU load per core', () => {
    const byRatio = evaluateHostLoad({
      cpuCores: 12,
      load1m: 2.4,
      totalMemBytes: 32 * GB,
      availableMemBytes: 5.5 * GB, // 17.2% (< 20%), >= 3.0 GB
      measuredAt: 2000,
    });
    expect(byRatio.level).toBe('stressed');
    expect(byRatio.summary).toContain('STRESSED');

    const byAbsoluteGb = evaluateHostLoad({
      cpuCores: 8,
      load1m: 1.6,
      totalMemBytes: 12 * GB,
      availableMemBytes: 2.8 * GB, // 23.3% (>= 20%), < 3.0 GB
      measuredAt: 2000,
    });
    expect(byAbsoluteGb.level).toBe('stressed');

    const byCpuLoad = evaluateHostLoad({
      cpuCores: 10,
      load1m: 9.2, // 0.92/core (>= 0.85)
      totalMemBytes: 16 * GB,
      availableMemBytes: 2.1 * GB,
      measuredAt: 2000,
    });
    expect(byCpuLoad.level).toBe('stressed');
    expect(byCpuLoad.summary).toBe('STRESSED (2.1/16.0 GB free, load 0.92/core)');
  });

  it('parses Linux /proc/meminfo and macOS vm_stat outputs accurately', () => {
    const meminfo = [
      'MemTotal:       16384000 kB',
      'MemFree:         1024000 kB',
      'MemAvailable:    7340032 kB',
      'Buffers:          512000 kB',
    ].join('\n');
    expect(parseLinuxMemAvailableBytes(meminfo)).toBe(7340032 * 1024);
    expect(parseLinuxMemAvailableBytes('MemTotal: 16384000 kB\n')).toBeNull();

    const vmStat = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                              100000.',
      'Pages active:                            300000.',
      'Pages inactive:                          200000.',
      'Pages speculative:                        10000.',
      'Pages throttled:                              0.',
      'Pages wired down:                        250000.',
      'Pages purgeable:                          40000.',
    ].join('\n');
    const expectedBytes = (100000 + 200000 + 10000 + 40000) * 16384;
    expect(parseDarwinVmStatAvailableBytes(vmStat, 16 * GB)).toBe(expectedBytes);
    // Caps at total memory if vm_stat sums higher than totalMemBytes.
    expect(parseDarwinVmStatAvailableBytes(vmStat, 2 * GB)).toBe(2 * GB);
    expect(parseDarwinVmStatAvailableBytes('unexpected output')).toBeNull();
  });

  it('caches host load snapshots for the configured TTL and supports reset/skipCache', () => {
    let now = 10_000;
    let availGb = 8.0;
    const readAvailableMemBytes = vi.fn(() => availGb * GB);
    const deps = {
      cpus: () => 10,
      loadavg: (): [number, number, number] => [2.0, 2.0, 2.0],
      totalmem: () => 16 * GB,
      freemem: () => 1.0 * GB,
      readAvailableMemBytes,
      now: () => now,
      platform: 'darwin' as const,
    };

    const first = readHostLoadSnapshot({ deps });
    expect(first.level).toBe('healthy');
    expect(first.availableMemGb).toBeCloseTo(8.0, 4);
    expect(readAvailableMemBytes).toHaveBeenCalledTimes(1);

    // Within default 10s TTL -> returns cached snapshot without re-reading.
    now = 19_500;
    availGb = 2.0;
    const cached = readHostLoadSnapshot({ deps });
    expect(cached).toBe(first);
    expect(readAvailableMemBytes).toHaveBeenCalledTimes(1);

    // Past 10s TTL -> refreshes automatically.
    now = 20_000;
    const refreshed = readHostLoadSnapshot({ deps });
    expect(refreshed.level).toBe('stressed');
    expect(refreshed.availableMemGb).toBeCloseTo(2.0, 4);
    expect(readAvailableMemBytes).toHaveBeenCalledTimes(2);

    // skipCache forces immediate re-read within TTL.
    now = 21_000;
    availGb = 7.0;
    const skipped = readHostLoadSnapshot({ deps, skipCache: true });
    expect(skipped.level).toBe('healthy');
    expect(readAvailableMemBytes).toHaveBeenCalledTimes(3);

    // resetHostLoadCache clears cache so next call re-reads.
    resetHostLoadCache();
    availGb = 4.0;
    const afterReset = readHostLoadSnapshot({ deps });
    expect(afterReset.level).toBe('elevated');
    expect(readAvailableMemBytes).toHaveBeenCalledTimes(4);
  });

  it('falls back safely without throwing when OS readers fail', () => {
    const fallbackToFreemem = readHostLoadSnapshot({
      skipCache: true,
      deps: {
        cpus: () => 8,
        loadavg: (): [number, number, number] => [1.6, 1.5, 1.4],
        totalmem: () => 16 * GB,
        freemem: () => 6.0 * GB,
        readAvailableMemBytes: () => {
          throw new Error('vm_stat failed');
        },
        now: () => 50_000,
      },
    });
    expect(fallbackToFreemem.level).toBe('healthy');
    expect(fallbackToFreemem.availableMemGb).toBeCloseTo(6.0, 4);

    const allThrowing = readHostLoadSnapshot({
      skipCache: true,
      deps: {
        cpus: () => {
          throw new Error('cpus failed');
        },
        loadavg: () => {
          throw new Error('loadavg failed');
        },
        totalmem: () => {
          throw new Error('totalmem failed');
        },
        freemem: () => {
          throw new Error('freemem failed');
        },
        readAvailableMemBytes: () => {
          throw new Error('meminfo failed');
        },
        now: () => {
          throw new Error('clock failed');
        },
      },
    });
    expect(allThrowing.level).toBe('healthy');
    expect(allThrowing.cpuCores).toBe(1);
    expect(Number.isFinite(allThrowing.measuredAt)).toBe(true);
  });
});
