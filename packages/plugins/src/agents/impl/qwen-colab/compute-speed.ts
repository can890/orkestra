import { classifyColabCommand } from './compute-routing';
import type { ColabGpuTier, ColabHardwareInfo, ColabOffloadMode } from './ssh';

export type Workload = 'device' | 'single' | 'parallel' | 'build' | 'ray' | 'gpu' | 'tpu';
export interface ProjectHostProfile {
  cpuModel?: string;
  cpuCores: number;
  availableMemGb: number;
  level: 'healthy' | 'elevated' | 'stressed';
  loadPerCore: number;
}

// M5 = 100. Sırasıyla tek çekirdek, genel çok çekirdek, derleme ve CPU ile ışın izleme.
// Geekbench 6 örnekleri ilk tahmindir. H100 için Google A3, v6e için EPYC 9B14
// 30/60 vCPU ara tahmini kullanılır. Bu puanlar GPU veya TPU hızını temsil etmez.
type CpuScores = readonly [number, number, number, number];
const machines: Record<ColabGpuTier, CpuScores> = {
  G4: [65, 151, 204, 336],
  V6E1: [45, 93, 142, 249],
  H100: [49, 87, 100, 168],
  V5E1: [36, 68, 68, 120],
  A100_HM: [25, 31, 31, 35],
  A100: [25, 31, 29, 35],
  L4: [25, 31, 30, 35],
  T4_HM: [22, 19, 16, 24],
  T4: [22, 6, 5, 6],
  CPU_HM: [22, 19, 16, 24],
  CPU: [18, 5, 4, 5],
};
const apple: Record<string, CpuScores> = {
  'm4 max': [91, 152, 153, 168],
  m5: [100, 100, 100, 100],
  m6: [111, 121, 123, 130],
  'm5 pro': [102, 170, 194, 224],
  'm5 max': [102, 172, 188, 231],
  'm5 ultra': [103, 222, 310, 439],
};

export const CPU_BURST_ORDER: readonly ColabGpuTier[] = [
  'G4',
  'V6E1',
  'H100',
  'V5E1',
  'A100_HM',
  'A100',
  'L4',
];
const GPU_ORDER: readonly ColabGpuTier[] = ['G4', 'H100', 'A100_HM', 'A100', 'L4', 'T4_HM', 'T4'];
const TPU_ORDER: readonly ColabGpuTier[] = ['V6E1', 'V5E1'];

export function burstOrder(kind: Workload): readonly ColabGpuTier[] {
  if (kind === 'gpu') return GPU_ORDER;
  if (kind === 'tpu') return TPU_ORDER;
  return CPU_BURST_ORDER;
}

export function commandWorkload(command = ''): Workload {
  const c = classifyColabCommand(command);
  if (c.category === 'device_local') return 'device';
  if (c.category === 'local_fast') return 'single';
  // Açık bir hızlandırıcı şartı, genel bir "train" veya "render" ipucundan önce gelir.
  if (
    /\b(?:cuda\w*|nvidia-smi|nvidia_visible_devices|optix|nvenc|nvdec|cuvid)\b|_(?:nvenc|cuvid)\b|--cycles-device[=\s]+(?:cuda|optix)|--device[=\s]+gpu/i.test(
      command
    )
  )
    return 'gpu';
  if (/\b(?:tpu|libtpu|torch_xla|TPU_NAME|TPU_WORKER_ID|XRT_TPU_CONFIG)\b/i.test(command))
    return 'tpu';
  if (/--device[=\s]+cpu\b/i.test(command)) return 'parallel';
  if (c.category === 'colab_gpu') return 'gpu';
  if (
    /(?:^|\s)(?:-j\s*1|--(?:jobs|threads|maxWorkers|workers)(?:=|\s+)1|--runInBand|--single-thread|--no-parallel)(?=\s|$)/i.test(
      command
    )
  )
    return 'single';
  if (/\b(?:rpict|rtrace)\b/i.test(command) && !/(?:^|\s)-n\s*(?:[2-9]|\d{2,})\b/.test(command))
    return 'single';
  if (/\b(?:blender|rtrace|rpict|rtpict|rcontrib|radiance|raytrac\w*)\b/i.test(command))
    return 'ray';
  if (/\b(?:build|compile|rustc|make|cmake|ninja|gcc|clang|g\+\+|assemble\w*)\b/i.test(command))
    return 'build';
  if (
    /\b(?:pytest|tsc|pyright|mypy|eslint|prettier|ruff|ffprobe)\b/i.test(command) &&
    !/(?:^|\s)(?:-n\s*\w+|--parallel|--concurrency)\b/.test(command)
  )
    return 'single';
  if (c.heavy || /\b(?:test|bench|tsgo)\b/i.test(command)) return 'parallel';
  return 'single';
}

export function isCompatibleWorker(kind: Workload, machine: ColabGpuTier | null): boolean {
  if (kind === 'device') return false;
  if (kind !== 'gpu' && kind !== 'tpu') return true;
  return machine !== null && burstOrder(kind).includes(machine);
}

function cpuIndex(kind: Workload): number {
  return kind === 'single' ? 0 : kind === 'build' ? 2 : kind === 'ray' ? 3 : 1;
}

export function machineSpeed(
  kind: Workload,
  tier: ColabGpuTier | null,
  hardware?: ColabHardwareInfo | null
): number {
  if (!isCompatibleWorker(kind, tier)) return 0;
  if (kind === 'gpu' || kind === 'tpu') {
    // Yalnızca tercih sırası. Hızlandırıcı işlerini CPU süreleriyle kıyaslamayız.
    return 100 - 10 * burstOrder(kind).indexOf(tier!);
  }
  if (!tier) return Math.max(1, (hardware?.cpuCores ?? 1) * 3);
  const score = machines[tier]?.[cpuIndex(kind)] ?? 1;
  const cores = hardware?.cpuCores;
  if (!cores || cores < 1 || kind === 'single') return score;
  const reference: Record<ColabGpuTier, number> = {
    G4: 48,
    V6E1: 44,
    H100: 26,
    V5E1: 24,
    A100_HM: 12,
    A100: 12,
    L4: 12,
    T4_HM: 8,
    T4: 2,
    CPU_HM: 8,
    CPU: 2,
  };
  // Gerçek tahsis, tablodakinden küçükse aynı performansı varsayma.
  return score * Math.min(1, cores / reference[tier]);
}

function hostSpeed(kind: Workload, host: ProjectHostProfile): number {
  const model = (host.cpuModel ?? '')
    .trim()
    .toLowerCase()
    .replace(/^apple\s+/, '');
  const scores = apple[model];
  // Tanınmayan yongalar için mantıksal çekirdek sayısı yalnızca başlangıç kestirimidir.
  const estimate = scores?.[cpuIndex(kind)] ?? Math.min(300, 6 * Math.max(1, host.cpuCores));
  return estimate * Math.max(0.25, 1 - Math.max(0, host.loadPerCore - 0.4));
}

export interface RouteTiming {
  /** Mevcut makinedeki kalan süre. Yeniden başlatılacak işin tamamı localSeconds ile verilir. */
  remainingSeconds?: number;
  localSeconds?: number;
  overheadSeconds?: number;
  memoryGb?: number;
}

export interface WorkRoute {
  target: 'local' | 'colab' | 'wait';
  kind: Workload;
  reason: string;
  machine?: ColabGpuTier | null;
  session?: string;
  localSeconds?: number;
  remoteSeconds?: number;
}

export interface RouteWorker {
  session: string;
  machine: ColabGpuTier | null;
  speed: number;
  measuredSeconds?: number;
}

export function chooseExecution(
  kind: Workload,
  mode: ColabOffloadMode,
  host: ProjectHostProfile | null,
  worker: RouteWorker | undefined,
  timing: RouteTiming = {}
): WorkRoute {
  const local = (reason: string): WorkRoute => ({ target: 'local', kind, reason });
  if (timing.remainingSeconds === 0) return local('İş tamamlandı.');
  if (mode === 'off' || kind === 'device') return local('Bu iş bilgisayarda kalmalı.');
  const accelerator = kind === 'gpu' || kind === 'tpu';
  const noMemory = !!host && (timing.memoryGb ?? 0) > host.availableMemGb;
  const forced = mode === 'colab_all' || accelerator || noMemory;
  if (!forced && kind === 'single') return local('Tek çekirdekli veya kısa iş.');
  if (!worker) {
    return forced
      ? { target: 'wait', kind, reason: 'Uygun makine henüz hazır değil.' }
      : local('Uzak makineyi beklemeden bilgisayarda başla.');
  }
  const remote: WorkRoute = {
    target: 'colab',
    kind,
    session: worker.session,
    machine: worker.machine,
    reason: 'Uygun çalışma alanı hazır.',
  };
  if (forced) return remote;
  if (!host)
    return timing.remainingSeconds === undefined ? remote : local('Bilgisayarın yükü bilinmiyor.');
  const pressure = host.level === 'stressed';
  const speed = hostSpeed(kind, host);
  const remaining = timing.remainingSeconds ?? timing.localSeconds;
  if (remaining !== undefined) {
    if (
      timing.remainingSeconds !== undefined &&
      timing.localSeconds === undefined &&
      worker.measuredSeconds === undefined
    ) {
      return local('Yeniden başlatma süresi bilinmediği için mevcut işi koru.');
    }
    const seconds =
      (timing.overheadSeconds ?? 0) +
      (worker.measuredSeconds ?? ((timing.localSeconds ?? remaining) * speed) / worker.speed);
    const saving = remaining - seconds;
    const threshold = timing.remainingSeconds !== undefined ? Math.max(15, remaining * 0.2) : 0;
    const selected =
      saving > 0 && saving >= threshold
        ? remote
        : local('Aktarım veya yeniden başlatma süre kazandırmıyor.');
    return { ...selected, localSeconds: remaining, remoteSeconds: Math.ceil(seconds) };
  }
  if (worker.measuredSeconds !== undefined && worker.measuredSeconds <= 3 && !pressure) {
    return local('Kısa işlem için yeni aktarım gerekmiyor.');
  }
  if (pressure) return { ...remote, reason: 'Bilgisayarın işlemci veya bellek yükü yüksek.' };
  if (worker.speed <= speed * 1.1) return local('Bu bilgisayarın beklenen hızı yeterli.');
  return remote;
}
