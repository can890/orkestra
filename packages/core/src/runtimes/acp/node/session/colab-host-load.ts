import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus as osCpus, freemem as osFreemem, loadavg as osLoadavg, totalmem as osTotalmem } from 'node:os';

const BYTES_PER_GB = 1024 ** 3;
const DEFAULT_HOST_LOAD_TTL_MS = 10_000;
const VM_STAT_TIMEOUT_MS = 250;

// 16 GB Apple M5 Mac ve 15 GB Huawei Core Ultra 5 için kalibre edilmiş koruma eşikleri.
const STRESSED_FREE_MEM_RATIO = 0.20;
const STRESSED_AVAILABLE_MEM_GB = 3.0;
const STRESSED_LOAD_PER_CORE = 0.85;

const ELEVATED_FREE_MEM_RATIO = 0.30;
const ELEVATED_AVAILABLE_MEM_GB = 4.5;
const ELEVATED_LOAD_PER_CORE = 0.60;

export type HostLoadLevel = 'healthy' | 'elevated' | 'stressed';

export interface HostLoadSnapshot {
  level: HostLoadLevel;
  cpuModel?: string;
  cpuCores: number;
  load1m: number;
  loadPerCore: number;
  totalMemGb: number;
  availableMemGb: number;
  freeMemRatio: number;
  summary: string;
  measuredAt: number;
}

export interface HostLoadReaderDeps {
  cpus?: () => number;
  loadavg?: () => [number, number, number];
  totalmem?: () => number;
  freemem?: () => number;
  readAvailableMemBytes?: () => number | null;
  now?: () => number;
  platform?: NodeJS.Platform;
}

export interface HostLoadEvaluationInput {
  cpuCores: number;
  load1m: number;
  totalMemBytes: number;
  availableMemBytes: number;
  measuredAt: number;
}

let cachedSnapshot: HostLoadSnapshot | null = null;

/** Linux `/proc/meminfo` çıktısından `MemAvailable` değerini bayt cinsinden ayrıştırır. */
export function parseLinuxMemAvailableBytes(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
  if (!match) return null;
  const kb = Number.parseInt(match[1] ?? '', 10);
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
}

/** macOS `vm_stat` çıktısından geri kazanılabilir boş bellek miktarını bayt cinsinden hesaplar. */
export function parseDarwinVmStatAvailableBytes(
  output: string,
  totalMemBytes?: number
): number | null {
  const pageSizeMatch = /page size of (\d+) bytes/i.exec(output);
  const pageSize = pageSizeMatch ? Number.parseInt(pageSizeMatch[1] ?? '', 10) : 4096;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  const extractPages = (label: string): number | null => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.?`, 'm').exec(output);
    if (!match) return null;
    const value = Number.parseInt(match[1] ?? '', 10);
    return Number.isFinite(value) && value >= 0 ? value : null;
  };

  const freePages = extractPages('Pages free');
  const inactivePages = extractPages('Pages inactive');
  const speculativePages = extractPages('Pages speculative');
  const purgeablePages = extractPages('Pages purgeable');

  if (
    freePages === null &&
    inactivePages === null &&
    speculativePages === null &&
    purgeablePages === null
  ) {
    return null;
  }

  const totalPages =
    (freePages ?? 0) + (inactivePages ?? 0) + (speculativePages ?? 0) + (purgeablePages ?? 0);
  const bytes = totalPages * pageSize;
  if (typeof totalMemBytes === 'number' && Number.isFinite(totalMemBytes) && totalMemBytes > 0) {
    return Math.min(bytes, totalMemBytes);
  }
  return bytes;
}

function readDefaultAvailableMemBytes(
  platform: NodeJS.Platform,
  totalMemBytes: number
): number | null {
  if (platform === 'linux') {
    try {
      const meminfo = readFileSync('/proc/meminfo', 'utf8');
      return parseLinuxMemAvailableBytes(meminfo);
    } catch {
      return null;
    }
  }

  if (platform === 'darwin') {
    // Vitest altında harici vm_stat süreci asla başlatılmaz (deterministik ve sıfır maliyetli testler).
    if (process.env.VITEST) return null;
    try {
      const output = execFileSync('vm_stat', [], {
        encoding: 'utf8',
        timeout: VM_STAT_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return parseDarwinVmStatAvailableBytes(output, totalMemBytes);
    } catch {
      return null;
    }
  }

  return null;
}

/** Ham CPU ve bellek ölçümlerinden deterministik olarak makine yük düzeyini ve özetini hesaplar. */
export function evaluateHostLoad(input: HostLoadEvaluationInput): HostLoadSnapshot {
  const cpuCores =
    Number.isFinite(input.cpuCores) && input.cpuCores >= 1 ? Math.floor(input.cpuCores) : 1;
  const load1m = Number.isFinite(input.load1m) && input.load1m >= 0 ? input.load1m : 0;
  const loadPerCore = load1m / cpuCores;

  const totalMemBytes =
    Number.isFinite(input.totalMemBytes) && input.totalMemBytes > 0 ? input.totalMemBytes : 0;
  const rawAvailableBytes =
    Number.isFinite(input.availableMemBytes) && input.availableMemBytes >= 0
      ? input.availableMemBytes
      : 0;
  const availableMemBytes =
    totalMemBytes > 0 ? Math.min(rawAvailableBytes, totalMemBytes) : rawAvailableBytes;

  const totalMemGb = totalMemBytes / BYTES_PER_GB;
  const availableMemGb = availableMemBytes / BYTES_PER_GB;
  const freeMemRatio = totalMemBytes > 0 ? availableMemBytes / totalMemBytes : 1;

  let level: HostLoadLevel;
  if (
    freeMemRatio < STRESSED_FREE_MEM_RATIO ||
    (totalMemBytes > 0 && availableMemGb < STRESSED_AVAILABLE_MEM_GB) ||
    loadPerCore >= STRESSED_LOAD_PER_CORE
  ) {
    level = 'stressed';
  } else if (
    freeMemRatio < ELEVATED_FREE_MEM_RATIO ||
    (totalMemBytes > 0 && availableMemGb < ELEVATED_AVAILABLE_MEM_GB) ||
    loadPerCore >= ELEVATED_LOAD_PER_CORE
  ) {
    level = 'elevated';
  } else {
    level = 'healthy';
  }

  const label = level === 'stressed' ? 'STRESSED' : level;
  const summary = `${label} (${availableMemGb.toFixed(1)}/${totalMemGb.toFixed(1)} GB free, load ${loadPerCore.toFixed(2)}/core)`;

  return {
    level,
    cpuCores,
    load1m,
    loadPerCore,
    totalMemGb,
    availableMemGb,
    freeMemRatio,
    summary,
    measuredAt: Number.isFinite(input.measuredAt) ? input.measuredAt : Date.now(),
  };
}

/** Önbellekteki makine yükü ölçümünü temizler (özellikle birim testleri için). */
export function resetHostLoadCache(): void {
  cachedSnapshot = null;
}

/**
 * Makinenin güncel bellek ve CPU yükünü 10 saniyelik TTL önbelleğiyle okur.
 * Hiçbir hata durumunda fırlatmaz; güvenli yedek değerlere düşer.
 */
export function readHostLoadSnapshot(options?: {
  ttlMs?: number;
  skipCache?: boolean;
  deps?: HostLoadReaderDeps;
}): HostLoadSnapshot {
  const deps = options?.deps;
  const ttlMs =
    typeof options?.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : DEFAULT_HOST_LOAD_TTL_MS;

  let measuredAt: number;
  try {
    measuredAt = deps?.now ? deps.now() : Date.now();
  } catch {
    measuredAt = Date.now();
  }

  if (
    !options?.skipCache &&
    cachedSnapshot &&
    measuredAt >= cachedSnapshot.measuredAt &&
    measuredAt - cachedSnapshot.measuredAt < ttlMs
  ) {
    return cachedSnapshot;
  }

  const platform = deps?.platform ?? process.platform;

  let cpuCores = 1;
  let cpuModel: string | undefined;
  try {
    const processors = deps?.cpus ? [] : osCpus();
    cpuCores = deps?.cpus ? deps.cpus() : processors.length;
    cpuModel = processors[0]?.model;
  } catch {
    cpuCores = 1;
  }

  let load1m = 0;
  try {
    const loads = deps?.loadavg ? deps.loadavg() : osLoadavg();
    load1m = Array.isArray(loads) && typeof loads[0] === 'number' ? loads[0] : 0;
  } catch {
    load1m = 0;
  }

  let totalMemBytes = 0;
  try {
    totalMemBytes = deps?.totalmem ? deps.totalmem() : osTotalmem();
  } catch {
    totalMemBytes = 0;
  }

  let availableMemBytes: number | null = null;
  try {
    availableMemBytes = deps?.readAvailableMemBytes
      ? deps.readAvailableMemBytes()
      : readDefaultAvailableMemBytes(platform, totalMemBytes);
  } catch {
    availableMemBytes = null;
  }

  if (
    availableMemBytes === null ||
    !Number.isFinite(availableMemBytes) ||
    availableMemBytes < 0
  ) {
    try {
      availableMemBytes = deps?.freemem ? deps.freemem() : osFreemem();
    } catch {
      availableMemBytes = totalMemBytes > 0 ? totalMemBytes : 0;
    }
  }

  const snapshot = evaluateHostLoad({
    cpuCores,
    load1m,
    totalMemBytes,
    availableMemBytes,
    measuredAt,
  });
  if (cpuModel) snapshot.cpuModel = cpuModel;
  cachedSnapshot = snapshot;
  return snapshot;
}
