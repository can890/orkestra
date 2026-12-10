import type {
  MediaStudioDownloadJobDto,
  MediaStudioGalleryItemDto,
  MediaStudioGenerationJobDto,
  MediaStudioLoraSelectionDto,
  MediaStudioModeDto,
  MediaStudioPresetIdDto,
  MediaStudioPresetSpecDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';

// ── Taslak modeli ───────────────────────────────────────────────────────────
// Stüdyo kullanıcıya yalnızca "Görsel / Video" seçimi gösterir. Asıl ComfyUI
// modu (metinden görsel, düzenleme, metinden video, görselden video, ilk–son
// kare) eklenen görsellere ve seçilen modele göre otomatik çıkarılır.

export type StudioKind = 'image' | 'video';
export type VideoTier = 'full' | 'balanced' | 'fast';
export type VideoQuality = '720p' | '480p';

export interface StudioDraft {
  kind: StudioKind;
  imagePresetId: MediaStudioPresetIdDto;
  videoTier: VideoTier;
  prompt: string;
  negativePrompt: string;
  imageAspect: string;
  videoAspect: string;
  videoQuality: VideoQuality;
  durationSec: number;
  fps: number;
  useFastLora: boolean;
  /** Kullanıcı elle değiştirmediyse modelin varsayılanı kullanılır. */
  stepsOverride: number | null;
  cfgOverride: number | null;
  seed: number | null;
  referenceImagePaths: string[];
  startImagePath: string | null;
  endImagePath: string | null;
  loras: MediaStudioLoraSelectionDto[];
}

export const MAX_REFERENCE_IMAGES = 4;
export const MAX_LORAS = 4;

export function createInitialDraft(kind: StudioKind = 'image'): StudioDraft {
  return {
    kind,
    imagePresetId: 'flux2-dev-fp8',
    videoTier: 'full',
    prompt: '',
    negativePrompt: '',
    imageAspect: '1:1',
    videoAspect: '16:9',
    videoQuality: '720p',
    durationSec: 5,
    fps: 16,
    useFastLora: false,
    stepsOverride: null,
    cfgOverride: null,
    seed: null,
    referenceImagePaths: [],
    startImagePath: null,
    endImagePath: null,
    loras: [],
  };
}

// ── En-boy oranları ─────────────────────────────────────────────────────────

export interface AspectOption {
  id: string;
  label: string;
  hint: string;
  ratioW: number;
  ratioH: number;
}

export interface ResolutionPreset {
  id: string;
  width: number;
  height: number;
}

export const IMAGE_ASPECTS: readonly AspectOption[] = [
  { id: '1:1', label: 'Kare', hint: '1:1', ratioW: 1, ratioH: 1 },
  { id: '16:9', label: 'Yatay', hint: '16:9', ratioW: 16, ratioH: 9 },
  { id: '9:16', label: 'Dikey', hint: '9:16', ratioW: 9, ratioH: 16 },
  { id: '4:3', label: 'Klasik', hint: '4:3', ratioW: 4, ratioH: 3 },
  { id: '3:4', label: 'Portre', hint: '3:4', ratioW: 3, ratioH: 4 },
];

export const VIDEO_ASPECTS: readonly AspectOption[] = [
  { id: '16:9', label: 'Yatay', hint: '16:9', ratioW: 16, ratioH: 9 },
  { id: '9:16', label: 'Dikey', hint: '9:16', ratioW: 9, ratioH: 16 },
  { id: '1:1', label: 'Kare', hint: '1:1', ratioW: 1, ratioH: 1 },
];

export const FLUX2_RESOLUTION_PRESETS: readonly ResolutionPreset[] = [
  { id: '1:1', width: 1024, height: 1024 },
  { id: '16:9', width: 1344, height: 768 },
  { id: '9:16', width: 768, height: 1344 },
  { id: '4:3', width: 1152, height: 896 },
  { id: '3:4', width: 896, height: 1152 },
];

export const WAN22_RESOLUTION_PRESETS: Readonly<Record<VideoQuality, readonly ResolutionPreset[]>> =
  {
    '720p': [
      { id: '16:9', width: 1280, height: 720 },
      { id: '9:16', width: 720, height: 1280 },
      { id: '1:1', width: 960, height: 960 },
    ],
    '480p': [
      { id: '16:9', width: 832, height: 480 },
      { id: '9:16', width: 480, height: 832 },
      { id: '1:1', width: 640, height: 640 },
    ],
  };

export function resolveDimensions(draft: StudioDraft): { width: number; height: number } {
  if (draft.kind === 'image') {
    const match =
      FLUX2_RESOLUTION_PRESETS.find((item) => item.id === draft.imageAspect) ??
      FLUX2_RESOLUTION_PRESETS[0]!;
    return { width: match.width, height: match.height };
  }
  const list = WAN22_RESOLUTION_PRESETS[draft.videoQuality];
  const match = list.find((item) => item.id === draft.videoAspect) ?? list[0]!;
  return { width: match.width, height: match.height };
}

/** Bir galeri çıktısının boyutuna en yakın en-boy oranını bulur. */
export function closestAspectId(
  width: number | null,
  height: number | null,
  options: readonly AspectOption[]
): string {
  const fallback = options[0]?.id ?? '1:1';
  if (!width || !height) return fallback;
  const ratio = width / height;
  let best = fallback;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const option of options) {
    const diff = Math.abs(Math.log(ratio / (option.ratioW / option.ratioH)));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = option.id;
    }
  }
  return best;
}

// ── Süre ve kare hızı ───────────────────────────────────────────────────────

export const VIDEO_DURATIONS: readonly number[] = [3, 5, 7];
export const VIDEO_FPS_OPTIONS: ReadonlyArray<{ fps: number; label: string }> = [
  { fps: 16, label: 'Normal' },
  { fps: 24, label: 'Akıcı' },
];

/** Wan 2.2 kare sayısı 4n+1 olmalı ve 17–161 aralığında kalmalı. */
export function framesFor(durationSec: number, fps: number): number {
  const raw = Math.round(durationSec * fps);
  const aligned = Math.round(raw / 4) * 4 + 1;
  return Math.min(161, Math.max(17, aligned));
}

export function actualDurationSec(durationSec: number, fps: number): number {
  return (framesFor(durationSec, fps) - 1) / fps;
}

// ── Modeller ────────────────────────────────────────────────────────────────

export interface ModelDisplay {
  title: string;
  subtitle: string;
}

const PRESET_DISPLAY: Record<MediaStudioPresetIdDto, ModelDisplay> = {
  'flux2-dev-fp8': { title: 'FLUX.2 Dev', subtitle: 'En iyi denge · önerilen' },
  'flux2-dev-bf16': {
    title: 'FLUX.2 Dev Tam Kalite',
    subtitle: 'En yüksek kalite, çok bellek ister',
  },
  'flux2-klein-9b-uncensored': { title: 'FLUX.2 Klein 9B', subtitle: 'Sansürsüz ve hafif' },
  'flux2-klein-4b': { title: 'FLUX.2 Klein 4B', subtitle: 'Çok hızlı, küçük makinede çalışır' },
  'wan22-t2v-14b-fp16': { title: 'Wan 2.2 Tam Kalite', subtitle: 'Yazıdan video' },
  'wan22-t2v-14b-fp8': { title: 'Wan 2.2 Dengeli', subtitle: 'Yazıdan video' },
  'wan22-i2v-14b-fp16': { title: 'Wan 2.2 Tam Kalite', subtitle: 'Görselden video' },
  'wan22-i2v-14b-fp8': { title: 'Wan 2.2 Dengeli', subtitle: 'Görselden video' },
  'wan22-ti2v-5b-fp16': { title: 'Wan 2.2 Hızlı', subtitle: 'Yazıdan ve görselden video' },
};

export function presetDisplay(id: MediaStudioPresetIdDto): ModelDisplay {
  return PRESET_DISPLAY[id];
}

export interface VideoTierInfo {
  tier: VideoTier;
  title: string;
  subtitle: string;
  textPreset: MediaStudioPresetIdDto;
  imagePreset: MediaStudioPresetIdDto;
}

export const VIDEO_TIERS: readonly VideoTierInfo[] = [
  {
    tier: 'full',
    title: 'Wan 2.2 Tam Kalite',
    subtitle: 'En iyi hareket ve ayrıntı · önerilen',
    textPreset: 'wan22-t2v-14b-fp16',
    imagePreset: 'wan22-i2v-14b-fp16',
  },
  {
    tier: 'balanced',
    title: 'Wan 2.2 Dengeli',
    subtitle: 'Daha az bellek, çok yakın kalite',
    textPreset: 'wan22-t2v-14b-fp8',
    imagePreset: 'wan22-i2v-14b-fp8',
  },
  {
    tier: 'fast',
    title: 'Wan 2.2 Hızlı',
    subtitle: 'Küçük model, hızlı deneme',
    textPreset: 'wan22-ti2v-5b-fp16',
    imagePreset: 'wan22-ti2v-5b-fp16',
  },
];

export function videoTierInfo(tier: VideoTier): VideoTierInfo {
  return VIDEO_TIERS.find((item) => item.tier === tier) ?? VIDEO_TIERS[0]!;
}

export function videoTierOfPreset(presetId: MediaStudioPresetIdDto): VideoTier | null {
  const match = VIDEO_TIERS.find(
    (item) => item.textPreset === presetId || item.imagePreset === presetId
  );
  return match?.tier ?? null;
}

/** Eklenen görsellere ve seçilen modele göre ComfyUI modunu çıkarır. */
export function resolveMode(draft: StudioDraft): MediaStudioModeDto {
  if (draft.kind === 'image') {
    return draft.referenceImagePaths.length > 0 ? 'flux2_edit' : 'flux2_txt2img';
  }
  if (draft.videoTier === 'fast') return 'wan22_ti2v_5b';
  if (draft.startImagePath && draft.endImagePath) return 'wan22_flf2v';
  if (draft.startImagePath || draft.endImagePath) return 'wan22_i2v';
  return 'wan22_t2v';
}

export function resolvePresetId(draft: StudioDraft): MediaStudioPresetIdDto {
  if (draft.kind === 'image') return draft.imagePresetId;
  const info = videoTierInfo(draft.videoTier);
  const mode = resolveMode(draft);
  return mode === 'wan22_t2v' ? info.textPreset : info.imagePreset;
}

export function findPreset(
  catalog: { presets: readonly MediaStudioPresetSpecDto[] } | null,
  presetId: MediaStudioPresetIdDto
): MediaStudioPresetSpecDto | null {
  return catalog?.presets.find((preset) => preset.id === presetId) ?? null;
}

export function effectiveSteps(
  draft: StudioDraft,
  preset: MediaStudioPresetSpecDto | null
): number {
  if (draft.stepsOverride !== null) return draft.stepsOverride;
  if (!preset) return draft.kind === 'video' ? 20 : 28;
  if (draft.useFastLora && preset.supportsFastLora) {
    return preset.fastLoraSteps ?? preset.defaultSteps;
  }
  return preset.defaultSteps;
}

export function effectiveCfg(draft: StudioDraft, preset: MediaStudioPresetSpecDto | null): number {
  if (draft.cfgOverride !== null) return draft.cfgOverride;
  if (!preset) return 3.5;
  if (draft.useFastLora && preset.supportsFastLora) {
    return preset.fastLoraCfg ?? preset.defaultCfg;
  }
  return preset.defaultCfg;
}

/** Görsel modelinde kurulu ve önerilen olanı, yoksa önerileni seçer. */
export function pickDefaultImagePreset(
  presets: readonly MediaStudioPresetSpecDto[],
  installed: readonly MediaStudioPresetIdDto[]
): MediaStudioPresetIdDto {
  const images = presets.filter((preset) => preset.family === 'flux2');
  const installedSet = new Set(installed);
  const installedImages = images.filter((preset) => installedSet.has(preset.id));
  const pick =
    installedImages.find((preset) => preset.recommended) ??
    installedImages[0] ??
    images.find((preset) => preset.recommended) ??
    images[0];
  return pick?.id ?? 'flux2-dev-fp8';
}

/** Video kademesinde kurulu olan en kaliteli kademeyi, yoksa tam kaliteyi seçer. */
export function pickDefaultVideoTier(installed: readonly MediaStudioPresetIdDto[]): VideoTier {
  const installedSet = new Set(installed);
  const ready = VIDEO_TIERS.find(
    (item) => installedSet.has(item.textPreset) || installedSet.has(item.imagePreset)
  );
  return ready?.tier ?? 'full';
}

// ── Model değiştirme ────────────────────────────────────────────────────────

export interface ModelSwapPlan {
  /** İndirilecek model; zaten kuruluysa null (yalnızca seçim değişir). */
  download: MediaStudioPresetIdDto | null;
  /** İndirmeden önce silinecek, aynı türdeki (görsel/video) kurulu modeller. */
  remove: MediaStudioPresetIdDto[];
}

/**
 * Model menüsünde başka bir model seçildiğinde yapılacakları planlar: yeni model
 * kurulu değilse önce aynı türdeki eski modeller silinir, sonra yenisi indirilir.
 * `keep` içindeki modeller (ör. aynı video kademesinin diğer sürümü) korunur.
 */
export function planModelSwap(
  presets: readonly MediaStudioPresetSpecDto[],
  installed: readonly MediaStudioPresetIdDto[],
  target: MediaStudioPresetIdDto,
  keep: readonly MediaStudioPresetIdDto[] = []
): ModelSwapPlan {
  const installedSet = new Set(installed);
  if (installedSet.has(target)) return { download: null, remove: [] };
  const family = presets.find((preset) => preset.id === target)?.family;
  const keepSet = new Set<MediaStudioPresetIdDto>([target, ...keep]);
  const remove = presets
    .filter(
      (preset) => preset.family === family && installedSet.has(preset.id) && !keepSet.has(preset.id)
    )
    .map((preset) => preset.id);
  return { download: target, remove };
}

export function presetTitles(ids: readonly MediaStudioPresetIdDto[]): string {
  return [...new Set(ids.map((id) => presetDisplay(id).title))].join(', ');
}

// ── Hazırlık denetimi ───────────────────────────────────────────────────────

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
      vramWarning = `Sohbet modeli ekran kartını kullanıyor (${formatGb(freeVramGb)} boş, bu model ~${formatGb(preset.minVramGb)} istiyor).`;
    } else if (totalVramGb !== null && totalVramGb < preset.minVramGb) {
      vramWarning = `Bu makinenin ekran kartı (${formatGb(totalVramGb)}) bu model için küçük. Daha hafif bir model seç.`;
    } else {
      vramWarning = `Ekran kartında yer az (${formatGb(freeVramGb)} boş, ~${formatGb(preset.minVramGb)} gerekiyor).`;
    }
  } else if (status.aiRunningOnTarget && freeVramGb === null && preset.minVramGb >= 24) {
    needsAiPause = true;
    vramWarning = `Bu makinede sohbet modeli açık; bu model (~${formatGb(preset.minVramGb)}) için önce sohbeti duraklat.`;
  }

  let diskWarning: string | null = null;
  if (
    !installed &&
    status.diskFreeGb !== null &&
    Number.isFinite(status.diskFreeGb) &&
    status.diskFreeGb < preset.totalSizeGb
  ) {
    diskWarning = `Diskte yer yok: ${formatGb(status.diskFreeGb)} boş, bu model ~${formatGb(preset.totalSizeGb)} istiyor.`;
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

export function isEngineReady(status: MediaStudioStatusDto | null): boolean {
  return Boolean(status && (status.phase === 'ready' || status.comfyRunning));
}

// ── Galeri ──────────────────────────────────────────────────────────────────

export interface GalleryDayGroup {
  key: string;
  label: string;
  items: MediaStudioGalleryItemDto[];
}

function dayKey(ts: number): string {
  const date = new Date(ts);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function dayLabel(ts: number, now: number = Date.now()): string {
  const key = dayKey(ts);
  if (key === dayKey(now)) return 'Bugün';
  if (key === dayKey(now - 86_400_000)) return 'Dün';
  const date = new Date(ts);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString('tr-TR', {
    day: 'numeric',
    month: 'long',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/** Galeriyi yeniden eskiye sıralayıp gün gün gruplar. */
export function groupGalleryByDay(
  items: readonly MediaStudioGalleryItemDto[],
  now: number = Date.now()
): GalleryDayGroup[] {
  const sorted = [...items].sort((a, b) => b.createdAt - a.createdAt);
  const groups: GalleryDayGroup[] = [];
  for (const item of sorted) {
    const key = dayKey(item.createdAt);
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.items.push(item);
    } else {
      groups.push({ key, label: dayLabel(item.createdAt, now), items: [item] });
    }
  }
  return groups;
}

export function isVideoMode(mode: MediaStudioModeDto): boolean {
  return (
    mode === 'wan22_t2v' ||
    mode === 'wan22_i2v' ||
    mode === 'wan22_flf2v' ||
    mode === 'wan22_ti2v_5b'
  );
}

export function modeDisplayLabel(mode: MediaStudioModeDto): string {
  switch (mode) {
    case 'flux2_txt2img':
      return 'Yazıdan görsel';
    case 'flux2_edit':
      return 'Görsel düzenleme';
    case 'wan22_t2v':
      return 'Yazıdan video';
    case 'wan22_i2v':
      return 'Görselden video';
    case 'wan22_flf2v':
      return 'İlk ve son kareden video';
    case 'wan22_ti2v_5b':
      return 'Hızlı video';
  }
}

// ── Biçimlendirme ───────────────────────────────────────────────────────────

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

export function formatSeconds(sec: number): string {
  const rounded = Math.round(sec * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1).replace('.', ',')} sn`;
}

export function isGenerationActive(job: MediaStudioGenerationJobDto | null | undefined): boolean {
  if (!job) return false;
  return (
    job.status === 'queued' ||
    job.status === 'uploading' ||
    job.status === 'running' ||
    job.status === 'downloading'
  );
}

export function isDownloadActive(job: MediaStudioDownloadJobDto | null | undefined): boolean {
  if (!job) return false;
  return job.status === 'queued' || job.status === 'running';
}

export function clampPct(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value)));
}

export function randomSeed(): number {
  return Math.floor(Math.random() * 2_147_483_646) + 1;
}

export function fileBaseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export const PROMPT_SUGGESTIONS: ReadonlyArray<{
  kind: StudioKind;
  label: string;
  prompt: string;
}> = [
  {
    kind: 'image',
    label: 'Sisli dağ köyü',
    prompt:
      'Sabah sisi içinde taş evli bir dağ köyü, altın saat ışığı, sinematik geniş açı, ince ayrıntılı, fotogerçekçi',
  },
  {
    kind: 'image',
    label: 'Stüdyo portresi',
    prompt:
      'Yaşlı bir balıkçının yakın çekim stüdyo portresi, yumuşak yan ışık, koyu arka plan, 85mm, yüksek ayrıntı',
  },
  {
    kind: 'video',
    label: 'Yağmurlu sokak',
    prompt:
      'Gece yağmurlu bir İstanbul sokağı, neon yansımaları ıslak kaldırımda, kamera yavaşça ileri kayıyor, sinematik',
  },
];
