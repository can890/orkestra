import { createHash } from 'node:crypto';
import type {
  ColabRemoteProjectHost,
  ProjectHostProfile,
  RouteTiming,
} from '@orkestra/plugins/agents';

export type ReadColabHostLoad = (remote?: {
  cpuCores: number;
  load1m: number;
  availableMemBytes: number;
  totalMemBytes: number;
  measuredAt: number;
}) => ProjectHostProfile | null;

// Sabit sorgu. Proje yolunu ve kullanıcının çalıştıracağı komutu kabuğa eklemeyiz.
const LINUX_PROFILE = `set -e
test -r /proc/meminfo
getconf _NPROCESSORS_ONLN
awk 'NR==1 {print $1}' /proc/loadavg
awk '/^MemTotal:/{print $2} /^MemAvailable:/{print $2}' /proc/meminfo
awk -F': ' '/^model name[[:space:]]*:/{print $2; exit}' /proc/cpuinfo`;

export async function readProjectHostLoad(
  host: ColabRemoteProjectHost | null,
  read?: ReadColabHostLoad
): Promise<ProjectHostProfile | null> {
  try {
    if (!read) return null;
    if (!host) return read();
    const res = await host.exec(LINUX_PROFILE, { timeoutMs: 2500, maxStdoutBytes: 1024 });
    if (res.code !== 0) return null;
    const lines = res.stdout.trim().split(/\r?\n/);
    const cpuCores = Number(lines[0]);
    const load1m = Number(lines[1]);
    const total = Number(lines[2]);
    const available = Number(lines[3]);
    if (
      ![cpuCores, load1m, total, available].every(Number.isFinite) ||
      cpuCores < 1 ||
      load1m < 0 ||
      total <= 0 ||
      available < 0 ||
      available > total
    )
      return null;
    const load = read({
      cpuCores,
      load1m,
      totalMemBytes: total * 1024,
      availableMemBytes: available * 1024,
      measuredAt: Date.now(),
    });
    return load ? { ...load, cpuModel: lines[4]?.slice(0, 128) ?? '' } : null;
  } catch {
    // SSH ölçümü alınamadığında masaüstünün yükü ile karar verilmez.
    return null;
  }
}

export function readRouteTiming(args: Record<string, unknown>): RouteTiming {
  const result: RouteTiming = {};
  for (const [key, field] of [
    ['local_seconds', 'localSeconds'],
    ['remaining_seconds', 'remainingSeconds'],
    ['overhead_seconds', 'overheadSeconds'],
    ['memory_gb', 'memoryGb'],
  ] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < 0 ||
      (value === 0 && key !== 'overhead_seconds' && key !== 'remaining_seconds')
    ) {
      throw new Error('Geçersiz yönlendirme değeri: ' + key);
    }
    result[field] = value;
  }
  return result;
}

// Sadece sayısal süreler ve tek yönlü özet tutulur. Komutları, yolları ve ortamı kaydetmeyiz.
export class ColabRunHistory {
  private readonly samples = new Map<string, { seconds: number; updated: number }>();

  key(host: ColabRemoteProjectHost | null, dir: string, command: string): string {
    return createHash('sha256')
      .update(JSON.stringify([host?.id ?? 'local', dir, command]))
      .digest('hex');
  }

  read(key: string, target: string) {
    const sample = this.samples.get(key + ':' + target);
    if (!sample || Date.now() - sample.updated > 60 * 60_000) return undefined;
    return sample.seconds;
  }

  record(key: string, target: string, seconds: number) {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const previous = this.read(key, target);
    const id = key + ':' + target;
    this.samples.delete(id);
    if (this.samples.size >= 256) this.samples.delete(this.samples.keys().next().value!);
    this.samples.set(id, {
      seconds: previous === undefined ? seconds : previous * 0.6 + seconds * 0.4,
      updated: Date.now(),
    });
  }
}
