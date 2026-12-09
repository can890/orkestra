import { assertValidColabSessionName, type ColabGpuTier } from './ssh';

/** Colab'ın açabildiği tüm makine türleri (`colab new --help`, CLI 0.8.x). */
export const COLAB_MACHINE_IDS: readonly ColabGpuTier[] = [
  'CPU',
  'CPU_HM',
  'T4',
  'T4_HM',
  'L4',
  'A100',
  'A100_HM',
  'H100',
  'G4',
  'V5E1',
  'V6E1',
];

/**
 * Qwen 4 35B modelinin (Q5 ≥ ~25 GB, Q8 ~37 GB) ekran kartı belleğine sığdığı makineler.
 * T4 (16 GB) ve L4 (24 GB) yetmez; CPU ve TPU'da CUDA motoru çalışmaz.
 */
const AI_CAPABLE_MACHINES: ReadonlySet<ColabGpuTier> = new Set(['G4', 'H100', 'A100', 'A100_HM']);

export function isColabMachineId(value: unknown): value is ColabGpuTier {
  return typeof value === 'string' && (COLAB_MACHINE_IDS as readonly string[]).includes(value);
}

export function isAiCapableColabMachine(machine: ColabGpuTier | null | undefined): boolean {
  // Makine bilinmiyorsa (eski oturum) engelleme; kurulum adımı zaten donanımı denetler.
  return machine === null || machine === undefined || AI_CAPABLE_MACHINES.has(machine);
}

export function colabMachineDisplayName(machine: ColabGpuTier): string {
  switch (machine) {
    case 'CPU':
      return 'CPU';
    case 'CPU_HM':
      return 'CPU (Yüksek RAM)';
    case 'T4_HM':
      return 'T4 (Yüksek RAM)';
    case 'A100_HM':
      return 'A100 (Yüksek RAM)';
    case 'V5E1':
      return 'TPU v5e';
    case 'V6E1':
      return 'TPU v6e';
    default:
      return machine;
  }
}

/** `colab new` argümanları: GPU/TPU türü ve gerekiyorsa yüksek RAM şekli. */
export function buildColabNewArgs(session: string, machine: ColabGpuTier): string[] {
  const args = ['new', '-s', assertValidColabSessionName(session)];
  switch (machine) {
    case 'CPU':
      return args;
    case 'CPU_HM':
      return [...args, '--high-mem'];
    case 'T4_HM':
      return [...args, '--gpu', 'T4', '--high-mem'];
    case 'A100_HM':
      return [...args, '--gpu', 'A100', '--high-mem'];
    case 'V5E1':
    case 'V6E1':
      return [...args, '--tpu', machine];
    default:
      return [...args, '--gpu', machine];
  }
}

/**
 * `colab sessions` çıktısından oturumun makine türünü çıkarır.
 * Örnek satır: `[qwen4] gpu-g4-... | Hardware: G4 | Shape: Standard | Variant: GPU`
 */
export function parseColabSessionMachine(stdout: string, session: string): ColabGpuTier | null {
  const validSession = assertValidColabSessionName(session);
  const line = stdout
    .split(/\r?\n/)
    .find((candidate) => candidate.trim().startsWith(`[${validSession}]`));
  if (!line) return null;
  const hardware = /Hardware:\s*([A-Za-z0-9_]+)/i.exec(line)?.[1]?.toUpperCase() ?? null;
  if (!hardware) return null;
  const highRam = /Shape:\s*High[-_ ]?RAM/i.test(line);
  const base: ColabGpuTier | null =
    hardware === 'CPU' || hardware === 'NONE'
      ? 'CPU'
      : isColabMachineId(hardware)
        ? hardware
        : null;
  if (!base) return null;
  if (highRam) {
    const highRamId = `${base}_HM`;
    if (isColabMachineId(highRamId)) return highRamId;
  }
  return base;
}
