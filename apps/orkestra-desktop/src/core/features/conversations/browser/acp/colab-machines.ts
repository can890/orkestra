import type { ColabGpuTierDto } from '@core/features/agents/api/contract';

/** Colab makine seçenekleri ve küçük biçimlendirme yardımcıları (panel ve çalışma alanları). */

export interface ColabMachineOption {
  id: ColabGpuTierDto;
  name: string;
  spec: string;
  /** Topluluk ölçümlerinden yaklaşık saatlik birim; hesapta ölçülen değer varsa o gösterilir. */
  approxRate: number;
  aiCapable: boolean;
  group: 'gpu' | 'tpu' | 'cpu';
}

// Google saatlik fiyat yayımlamıyor; değerler yaklaşık. Makine bir kez açılınca Google'ın
// bildirdiği gerçek tüketim kaydedilir ve listede "≈" olmadan o gösterilir.
export const COLAB_MACHINES: readonly ColabMachineOption[] = [
  {
    id: 'G4',
    name: 'G4 · RTX PRO 6000',
    spec: '96 GB ekran belleği',
    approxRate: 12.35,
    aiCapable: true,
    group: 'gpu',
  },
  {
    id: 'H100',
    name: 'H100',
    spec: '80 GB ekran belleği',
    approxRate: 18,
    aiCapable: true,
    group: 'gpu',
  },
  {
    id: 'A100',
    name: 'A100',
    spec: '40 GB ekran belleği',
    approxRate: 9.59,
    aiCapable: true,
    group: 'gpu',
  },
  {
    id: 'A100_HM',
    name: 'A100 · Yüksek RAM',
    spec: '40 GB ekran belleği · fazla RAM',
    approxRate: 10.0,
    aiCapable: true,
    group: 'gpu',
  },
  {
    id: 'L4',
    name: 'L4',
    spec: '24 GB ekran belleği',
    approxRate: 2.73,
    aiCapable: false,
    group: 'gpu',
  },
  {
    id: 'T4',
    name: 'T4',
    spec: '16 GB ekran belleği',
    approxRate: 1.9,
    aiCapable: false,
    group: 'gpu',
  },
  {
    id: 'T4_HM',
    name: 'T4 · Yüksek RAM',
    spec: '16 GB ekran belleği · fazla RAM',
    approxRate: 2.17,
    aiCapable: false,
    group: 'gpu',
  },
  {
    id: 'V6E1',
    name: 'TPU v6e',
    spec: 'Google TPU',
    approxRate: 4.1,
    aiCapable: false,
    group: 'tpu',
  },
  {
    id: 'V5E1',
    name: 'TPU v5e',
    spec: 'Google TPU',
    approxRate: 2.9,
    aiCapable: false,
    group: 'tpu',
  },
  {
    id: 'CPU_HM',
    name: 'CPU · Yüksek RAM',
    spec: 'Ekran kartsız · fazla RAM',
    approxRate: 0.14,
    aiCapable: false,
    group: 'cpu',
  },
  {
    id: 'CPU',
    name: 'CPU',
    spec: 'Ekran kartsız',
    approxRate: 0.08,
    aiCapable: false,
    group: 'cpu',
  },
];

export const MACHINE_GROUP_LABELS: Record<ColabMachineOption['group'], string> = {
  gpu: 'Ekran kartlı (GPU)',
  tpu: 'TPU',
  cpu: 'İşlemci (CPU)',
};

export function machineShortName(id: ColabGpuTierDto | null | undefined): string | null {
  if (!id) return null;
  switch (id) {
    case 'A100_HM':
      return 'A100+';
    case 'T4_HM':
      return 'T4+';
    case 'CPU_HM':
      return 'CPU+';
    case 'V5E1':
      return 'TPU v5e';
    case 'V6E1':
      return 'TPU v6e';
    default:
      return id;
  }
}

export function formatUnits(value: number): string {
  return value.toLocaleString('tr-TR', {
    minimumFractionDigits: value < 1 ? 2 : 1,
    maximumFractionDigits: 2,
  });
}
