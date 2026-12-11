import { describe, expect, it } from 'vitest';
import { buildDeviceResourceMetrics, formatResourceGb } from './colab-device-resources';

describe('buildDeviceResourceMetrics', () => {
  it('computes VRAM, RAM, and SSD used/total/free metrics for GPU devices', () => {
    const metrics = buildDeviceResourceMetrics({
      gpuName: 'NVIDIA L4',
      gpuShort: 'L4',
      vramTotalMb: 23034,
      vramUsedMb: 4096,
      gpuUtilPct: 22,
      cpuCores: 12,
      ramGb: 53,
      ramUsedGb: 5.9,
      ramFreeGb: 47.1,
      diskTotalGb: 235.7,
      diskUsedGb: 32.6,
      diskFreeGb: 203.1,
    });

    expect(metrics).toEqual([
      {
        key: 'vram',
        label: 'VRAM',
        totalGb: 22.5,
        usedGb: 4,
        freeGb: 18.5,
        percent: 18,
      },
      {
        key: 'ram',
        label: 'RAM',
        totalGb: 53,
        usedGb: 5.9,
        freeGb: 47.1,
        percent: 11,
      },
      {
        key: 'disk',
        label: 'SSD',
        totalGb: 235.7,
        usedGb: 32.6,
        freeGb: 203.1,
        percent: 14,
      },
    ]);
  });

  it('omits VRAM for CPU-only machines and keeps RAM + SSD', () => {
    const metrics = buildDeviceResourceMetrics({
      gpuName: null,
      gpuShort: 'CPU',
      vramTotalMb: null,
      vramUsedMb: null,
      gpuUtilPct: null,
      cpuCores: 8,
      ramGb: 51,
      ramUsedGb: 10.2,
      ramFreeGb: 40.8,
      diskTotalGb: 107.7,
      diskUsedGb: 25.1,
      diskFreeGb: 82.6,
    });

    expect(metrics.map((m) => m.key)).toEqual(['ram', 'disk']);
    expect(metrics[0]).toMatchObject({ totalGb: 51, usedGb: 10.2, freeGb: 40.8, percent: 20 });
    expect(metrics[1]).toMatchObject({ totalGb: 107.7, usedGb: 25.1, freeGb: 82.6, percent: 23 });
  });

  it('handles legacy hardware snapshots without used RAM or disk details', () => {
    const metrics = buildDeviceResourceMetrics({
      gpuName: 'NVIDIA RTX PRO 6000',
      gpuShort: 'G4',
      vramTotalMb: 97887,
      vramUsedMb: 12450,
      gpuUtilPct: 18,
      cpuCores: 12,
      ramGb: 176,
    });

    expect(metrics).toEqual([
      { key: 'vram', label: 'VRAM', totalGb: 95.6, usedGb: 12.2, freeGb: 83.4, percent: 13 },
      { key: 'ram', label: 'RAM', totalGb: 176, usedGb: null, freeGb: null, percent: null },
      { key: 'disk', label: 'SSD', totalGb: null, usedGb: null, freeGb: null, percent: null },
    ]);
    expect(buildDeviceResourceMetrics(null)).toEqual([]);
  });

  it('formats gigabyte figures cleanly in Turkish locale', () => {
    expect(formatResourceGb(0)).toBe('0');
    expect(formatResourceGb(22.5)).toBe('22,5');
    expect(formatResourceGb(235.74)).toBe('235,7');
  });
});
