import type {
  MediaStudioDownloadJobDto,
  MediaStudioGenerationJobDto,
  MediaStudioModeDto,
  MediaStudioPresetIdDto,
  MediaStudioPresetSpecDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';

export interface ResolutionPreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

export interface DurationPreset {
  id: string;
  label: string;
  sublabel: string;
  seconds: number;
  frames: number;
}

export const FLUX2_RESOLUTION_PRESETS: readonly ResolutionPreset[] = [
  { id: '1:1', label: '1:1', width: 1024, height: 1024 },
  { id: '16:9', label: '16:9', width: 1344, height: 768 },
  { id: '9:16', label: '9:16', width: 768, height: 1344 },
  { id: '4:3', label: '4:3', width: 1152, height: 896 },
  { id: '3:4', label: '3:4', width: 896, height: 1152 },
];

export const WAN22_RESOLUTION_PRESETS: readonly ResolutionPreset[] = [
  { id: '720p-yatay', label: '720p Yatay', width: 1280, height: 720 },
  { id: '720p-dikey', label: '720p Dikey', width: 720, height: 1280 },
  { id: '480p-yatay', label: '480p Yatay', width: 832, height: 480 },
  { id: '480p-dikey', label: '480p Dikey', width: 480, height: 832 },
  { id: 'kare', label: 'Kare', width: 640, height: 640 },
];

export const WAN22_DURATION_PRESETS: readonly DurationPreset[] = [
  { id: '3s', label: '3 sn', sublabel: '49 kare', seconds: 3, frames: 49 },
  { id: '5s', label: '5 sn', sublabel: '81 kare', seconds: 5, frames: 81 },
  { id: '7s', label: '7 sn', sublabel: '113 kare', seconds: 7, frames: 113 },
];

export const WAN22_FPS_PRESETS: readonly number[] = [16, 24];

export const WAN22_SUBMODES: ReadonlyArray<{
  mode: MediaStudioModeDto;
  label: string;
  shortLabel: string;
}> = [
  { mode: 'wan22_t2v', label: 'Metinden Video (T2V)', shortLabel: 'T2V' },
  { mode: 'wan22_i2v', label: 'Görselden Video (I2V)', shortLabel: 'I2V' },
  { mode: 'wan22_flf2v', label: 'İlk–Son Kare (FLF2V)', shortLabel: 'FLF2V' },
  { mode: 'wan22_ti2v_5b', label: 'Hızlı 5B', shortLabel: '5B' },
];

export function isVideoMode(mode: MediaStudioModeDto): boolean {
  return (
    mode === 'wan22_t2v' ||
    mode === 'wan22_i2v' ||
    mode === 'wan22_flf2v' ||
    mode === 'wan22_ti2v_5b'
  );
}

export function resolutionPresetsForMode(mode: MediaStudioModeDto): readonly ResolutionPreset[] {
  return isVideoMode(mode) ? WAN22_RESOLUTION_PRESETS : FLUX2_RESOLUTION_PRESETS;
}

export function modeDisplayLabel(mode: MediaStudioModeDto): string {
  switch (mode) {
    case 'flux2_txt2img':
      return 'FLUX.2 Görsel';
    case 'flux2_edit':
      return 'FLUX.2 Düzenle';
    case 'wan22_t2v':
      return 'Metinden Video (T2V)';
    case 'wan22_i2v':
      return 'Görselden Video (I2V)';
    case 'wan22_flf2v':
      return 'İlk–Son Kare (FLF2V)';
    case 'wan22_ti2v_5b':
      return 'Wan 2.2 Hızlı 5B';
  }
}

export function presetsForMode(
  presets: readonly MediaStudioPresetSpecDto[],
  mode: MediaStudioModeDto
): MediaStudioPresetSpecDto[] {
  return presets.filter((preset) => preset.modes.includes(mode));
}

export function pickDefaultPreset(
  presets: readonly MediaStudioPresetSpecDto[],
  mode: MediaStudioModeDto,
  installedPresetIds: readonly MediaStudioPresetIdDto[]
): MediaStudioPresetSpecDto | null {
  const matching = presetsForMode(presets, mode);
  if (matching.length === 0) return null;

  const installedSet = new Set(installedPresetIds);
  const installedMatches = matching.filter((preset) => installedSet.has(preset.id));
  if (installedMatches.length > 0) {
    return installedMatches.find((preset) => preset.recommended) ?? installedMatches[0] ?? null;
  }

  return matching.find((preset) => preset.recommended) ?? matching[0] ?? null;
}

export interface PresetReadiness {
  installed: boolean;
  fastLoraInstalled: boolean;
  vramWarning: string | null;
  diskWarning: string | null;
  needsAiPause: boolean;
  freeVramGb: number | null;
  totalVramGb: number | null;
}

export function assessPresetReadiness(
  preset: MediaStudioPresetSpecDto | null,
  status: MediaStudioStatusDto | null
): PresetReadiness {
  const installed = Boolean(preset && status?.installedPresets.includes(preset.id));
  const fastLoraInstalled = Boolean(preset && status?.installedFastLoras.includes(preset.id));

  const totalVramGb =
    status?.vramTotalMb !== null && status?.vramTotalMb !== undefined && status.vramTotalMb > 0
      ? status.vramTotalMb / 1024
      : null;
  const usedVramGb =
    status?.vramUsedMb !== null && status?.vramUsedMb !== undefined && status.vramUsedMb >= 0
      ? status.vramUsedMb / 1024
      : null;
  const freeVramGb =
    totalVramGb !== null && usedVramGb !== null ? Math.max(0, totalVramGb - usedVramGb) : null;

  if (!preset || !status) {
    return {
      installed,
      fastLoraInstalled,
      vramWarning: null,
      diskWarning: null,
      needsAiPause: false,
      freeVramGb,
      totalVramGb,
    };
  }

  let vramWarning: string | null = null;
  let needsAiPause = false;

  if (freeVramGb !== null && freeVramGb < preset.minVramGb) {
    const fitsIfPaused = totalVramGb === null || totalVramGb >= preset.minVramGb;
    if (status.aiRunningOnTarget && fitsIfPaused) {
      needsAiPause = true;
      vramWarning = `Sohbet modeli ekran kartı belleğini kullanıyor (${formatGb(freeVramGb)} boş, ~${formatGb(preset.minVramGb)} gerekli). Belleği açmak için sohbet AI'yi duraklatın.`;
    } else if (totalVramGb !== null && totalVramGb < preset.minVramGb) {
      vramWarning = `Bu ekran kartında toplam ${formatGb(totalVramGb)} bellek var; seçili model en az ${formatGb(preset.minVramGb)} öneriyor. FP8 veya 5B sürümünü seçin.`;
    } else {
      vramWarning = `Kullanılabilir bellek düşük (${formatGb(freeVramGb)} boş, ~${formatGb(preset.minVramGb)} önerilen).`;
    }
  } else if (status.aiRunningOnTarget && freeVramGb === null && preset.minVramGb >= 24) {
    needsAiPause = true;
    vramWarning = `Hedef makinede sohbet modeli açık. Bu model (~${formatGb(preset.minVramGb)}) için önce sohbet AI'yi duraklatmanız önerilir.`;
  }

  let diskWarning: string | null = null;
  if (
    !installed &&
    status.diskFreeGb !== null &&
    Number.isFinite(status.diskFreeGb) &&
    status.diskFreeGb < preset.totalSizeGb
  ) {
    diskWarning = `Yetersiz disk alanı: ${formatGb(status.diskFreeGb)} boş, bu model için ~${formatGb(preset.totalSizeGb)} gerekiyor.`;
  }

  return {
    installed,
    fastLoraInstalled,
    vramWarning,
    diskWarning,
    needsAiPause,
    freeVramGb,
    totalVramGb,
  };
}

export function extractSourceRepoLabel(preset: MediaStudioPresetSpecDto): string | null {
  const firstUrl = preset.files[0]?.url;
  if (!firstUrl) return null;
  const hfMatch = /huggingface\.co\/([^/]+\/[^/]+)/i.exec(firstUrl);
  if (hfMatch?.[1]) return hfMatch[1];
  const ghMatch = /github\.com\/([^/]+\/[^/]+)/i.exec(firstUrl);
  if (ghMatch?.[1]) return ghMatch[1];
  return null;
}

export function formatGb(gb: number | null | undefined): string {
  if (gb === null || gb === undefined || !Number.isFinite(gb)) return '—';
  if (gb >= 100) return `${Math.round(gb)} GB`;
  if (Number.isInteger(gb)) return `${gb} GB`;
  return `${gb.toFixed(1)} GB`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec} sn`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes} dk ${seconds} sn` : `${minutes} dk`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours} sa ${remMinutes} dk` : `${hours} sa`;
}

export function isGenerationActive(
  job: MediaStudioGenerationJobDto | null | undefined
): boolean {
  if (!job) return false;
  return (
    job.status === 'queued' ||
    job.status === 'uploading' ||
    job.status === 'running' ||
    job.status === 'downloading'
  );
}

export function isDownloadActive(
  job: MediaStudioDownloadJobDto | null | undefined
): boolean {
  if (!job) return false;
  return job.status === 'queued' || job.status === 'running';
}

export function randomSeed(): number {
  return Math.floor(Math.random() * 2_147_483_646) + 1;
}

export function fileBaseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}
