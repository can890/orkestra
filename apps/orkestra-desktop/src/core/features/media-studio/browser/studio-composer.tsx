import { Badge, Button, Input, Switch, Textarea } from '@orkestra/ui/react/primitives';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Dices,
  Download,
  Film,
  Image as ImageIcon,
  Layers,
  Loader2,
  Pause,
  Play,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Upload,
  Wand2,
  X,
  Zap,
} from 'lucide-react';
import { useState } from 'react';
import type {
  MediaStudioCatalogDto,
  MediaStudioLoraSelectionDto,
  MediaStudioModeDto,
  MediaStudioPresetIdDto,
  MediaStudioPresetSpecDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';
import { cn } from '@core/primitives/styling/browser/cn';
import {
  assessPresetReadiness,
  fileBaseName,
  formatGb,
  isDownloadActive,
  isGenerationActive,
  isVideoMode,
  presetsForMode,
  randomSeed,
  resolutionPresetsForMode,
  WAN22_DURATION_PRESETS,
  WAN22_FPS_PRESETS,
  WAN22_SUBMODES,
} from './studio-helpers';
import { useMediaStreamUrl } from './use-media-stream-url';

export interface StudioComposerDraft {
  mode: MediaStudioModeDto;
  presetId: MediaStudioPresetIdDto | null;
  prompt: string;
  negativePrompt: string;
  width: number;
  height: number;
  steps: number;
  cfg: number;
  seed: number | null;
  useFastLora: boolean;
  frames: number;
  fps: number;
  shift: number;
  referenceImagePaths: string[];
  startImagePath: string | null;
  endImagePath: string | null;
  loras: MediaStudioLoraSelectionDto[];
}

export interface StudioComposerProps {
  catalog: MediaStudioCatalogDto | null;
  status: MediaStudioStatusDto | null;
  draft: StudioComposerDraft;
  busyAction: string | null;
  onChangeMode: (mode: MediaStudioModeDto) => void;
  onChangePreset: (preset: MediaStudioPresetSpecDto) => void;
  onUpdateDraft: (patch: Partial<StudioComposerDraft>) => void;
  onPickImage: (slot: 'reference' | 'start' | 'end') => void;
  onGenerate: () => void;
  onBootstrap: () => void;
  onDownloadPreset: (presetId: MediaStudioPresetIdDto, includeFastLora: boolean) => void;
  onPauseAi: () => void;
  onOpenModelsTab: () => void;
}

type PrimaryTab = 'flux2_txt2img' | 'flux2_edit' | 'wan22';

function primaryTabOf(mode: MediaStudioModeDto): PrimaryTab {
  if (mode === 'flux2_txt2img') return 'flux2_txt2img';
  if (mode === 'flux2_edit') return 'flux2_edit';
  return 'wan22';
}

function ImageInputCard({
  label,
  required,
  filePath,
  onPick,
  onClear,
}: {
  label: string;
  required?: boolean;
  filePath: string | null;
  onPick: () => void;
  onClear: () => void;
}) {
  const { url, loading } = useMediaStreamUrl(filePath);

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-background/60 p-2">
      <div className="flex items-center justify-between gap-1">
        <span className="text-[11px] font-medium text-foreground-muted">
          {label}
          {required ? <span className="ml-0.5 text-amber-400">*</span> : null}
        </span>
        {filePath ? (
          <button
            type="button"
            onClick={onClear}
            className="rounded p-0.5 text-foreground-muted hover:bg-background-secondary hover:text-foreground"
            title="Görseli kaldır"
          >
            <X className="size-3" />
          </button>
        ) : null}
      </div>

      {filePath ? (
        <div className="group relative flex items-center gap-2">
          <div className="relative size-14 shrink-0 overflow-hidden rounded-md border border-border bg-background-secondary">
            {url ? (
              <img
                src={url}
                alt={fileBaseName(filePath)}
                className="size-full object-cover"
              />
            ) : (
              <div className="flex size-full items-center justify-center">
                {loading ? (
                  <Loader2 className="size-4 animate-spin text-foreground-muted" />
                ) : (
                  <ImageIcon className="size-4 text-foreground-muted" />
                )}
              </div>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-medium text-foreground">
              {fileBaseName(filePath)}
            </div>
            <button
              type="button"
              onClick={onPick}
              className="mt-0.5 text-[11px] text-foreground-muted underline-offset-2 hover:text-foreground hover:underline"
            >
              Değiştir
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={onPick}
          className="flex h-16 w-full flex-col items-center justify-center gap-1 rounded-md border border-dashed border-border text-xs text-foreground-muted transition-colors hover:border-foreground/30 hover:bg-background-secondary/60 hover:text-foreground"
        >
          <Upload className="size-3.5" />
          <span>Görsel Seç</span>
        </button>
      )}
    </div>
  );
}

export function StudioComposer({
  catalog,
  status,
  draft,
  busyAction,
  onChangeMode,
  onChangePreset,
  onUpdateDraft,
  onPickImage,
  onGenerate,
  onBootstrap,
  onDownloadPreset,
  onPauseAi,
  onOpenModelsTab,
}: StudioComposerProps) {
  const [showNegative, setShowNegative] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [lastWanMode, setLastWanMode] = useState<MediaStudioModeDto>('wan22_t2v');

  const activePrimaryTab = primaryTabOf(draft.mode);
  const isVideo = isVideoMode(draft.mode);
  const matchingPresets = presetsForMode(catalog?.presets ?? [], draft.mode);
  const selectedPreset =
    matchingPresets.find((preset) => preset.id === draft.presetId) ?? matchingPresets[0] ?? null;

  const readiness = assessPresetReadiness(selectedPreset, status);
  const resolutionPresets = resolutionPresetsForMode(draft.mode);

  const generating = isGenerationActive(status?.activeGeneration) || busyAction === 'generate';
  const activeDownload = status?.activeDownload ?? null;
  const downloadingNow = isDownloadActive(activeDownload);
  const engineReady = Boolean(status?.phase === 'ready' || status?.comfyRunning);

  const missingRequiredImage =
    (draft.mode === 'flux2_edit' && draft.referenceImagePaths.length === 0) ||
    (draft.mode === 'wan22_i2v' && !draft.startImagePath) ||
    (draft.mode === 'wan22_flf2v' && (!draft.startImagePath || !draft.endImagePath));

  const canSubmit =
    engineReady &&
    readiness.installed &&
    !generating &&
    draft.prompt.trim().length > 0 &&
    !missingRequiredImage;

  const installedCustomLoras = status?.installedCustomLoras ?? [];

  const handlePrimaryTabClick = (tab: PrimaryTab) => {
    if (tab === 'wan22') {
      onChangeMode(isVideo ? draft.mode : lastWanMode);
      return;
    }
    if (isVideo) {
      setLastWanMode(draft.mode);
    }
    onChangeMode(tab);
  };

  const handleSubModeClick = (mode: MediaStudioModeDto) => {
    setLastWanMode(mode);
    onChangeMode(mode);
  };

  const toggleCustomLora = (name: string) => {
    const exists = draft.loras.some((item) => item.name === name);
    if (exists) {
      onUpdateDraft({ loras: draft.loras.filter((item) => item.name !== name) });
      return;
    }
    if (draft.loras.length >= 4) return;
    onUpdateDraft({ loras: [...draft.loras, { name, strength: 0.8 }] });
  };

  const updateLoraStrength = (name: string, strength: number) => {
    onUpdateDraft({
      loras: draft.loras.map((item) => (item.name === name ? { ...item, strength } : item)),
    });
  };

  const handlePromptKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit) {
      event.preventDefault();
      onGenerate();
    }
  };

  return (
    <aside className="flex h-full w-full shrink-0 flex-col border-r border-border bg-surface/35 md:w-[392px] lg:w-[412px]">
      {/* Üst 3 ana stüdyo sekmesi */}
      <div className="shrink-0 border-b border-border p-3">
        <div className="grid grid-cols-3 gap-1 rounded-lg bg-background-secondary/80 p-1">
          <button
            type="button"
            onClick={() => handlePrimaryTabClick('flux2_txt2img')}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors',
              activePrimaryTab === 'flux2_txt2img'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-foreground-muted hover:text-foreground'
            )}
          >
            <ImageIcon className="size-3.5 shrink-0" />
            <span className="truncate">FLUX.2 Görsel</span>
          </button>
          <button
            type="button"
            onClick={() => handlePrimaryTabClick('flux2_edit')}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors',
              activePrimaryTab === 'flux2_edit'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-foreground-muted hover:text-foreground'
            )}
          >
            <Wand2 className="size-3.5 shrink-0" />
            <span className="truncate">FLUX.2 Düzenle</span>
          </button>
          <button
            type="button"
            onClick={() => handlePrimaryTabClick('wan22')}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors',
              activePrimaryTab === 'wan22'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-foreground-muted hover:text-foreground'
            )}
          >
            <Film className="size-3.5 shrink-0" />
            <span className="truncate">Wan 2.2 Video</span>
          </button>
        </div>

        {/* Wan 2.2 alt mod seçici */}
        {isVideo ? (
          <div className="mt-2.5 grid grid-cols-2 gap-1.5">
            {WAN22_SUBMODES.map((item) => {
              const active = draft.mode === item.mode;
              return (
                <button
                  key={item.mode}
                  type="button"
                  onClick={() => handleSubModeClick(item.mode)}
                  className={cn(
                    'rounded-md border px-2.5 py-1.5 text-left text-[11px] font-medium transition-colors',
                    active
                      ? 'border-foreground/30 bg-background text-foreground'
                      : 'border-border/70 bg-background/40 text-foreground-muted hover:border-border hover:text-foreground'
                  )}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* Kaydırılabilir form gövdesi */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3.5">
        {/* Model ve Kalite Seçimi */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">Model ve Kalite</span>
            <button
              type="button"
              onClick={onOpenModelsTab}
              className="text-[11px] text-foreground-muted hover:text-foreground hover:underline"
            >
              Tüm modeller
            </button>
          </div>

          <div className="space-y-1.5">
            {matchingPresets.map((preset) => {
              const isSelected = selectedPreset?.id === preset.id;
              const isInstalled = Boolean(status?.installedPresets.includes(preset.id));
              const isDownloadingThis =
                downloadingNow && activeDownload?.presetId === preset.id;

              return (
                <div
                  key={preset.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onChangePreset(preset)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onChangePreset(preset);
                    }
                  }}
                  className={cn(
                    'flex cursor-pointer items-start justify-between gap-2 rounded-lg border p-2.5 text-left transition-colors',
                    isSelected
                      ? 'border-foreground/35 bg-background shadow-2xs'
                      : 'border-border/80 bg-background/40 hover:border-border hover:bg-background/70'
                  )}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-foreground">{preset.name}</span>
                      <Badge variant="outline" tone="neutral" className="px-1.5 py-0 text-[10px]">
                        {preset.precision}
                      </Badge>
                      {preset.uncensored ? (
                        <Badge variant="soft" tone="warning" className="px-1.5 py-0 text-[10px]">
                          Sansürsüz
                        </Badge>
                      ) : null}
                      {preset.recommended ? (
                        <Badge variant="soft" tone="info" className="px-1.5 py-0 text-[10px]">
                          Önerilen
                        </Badge>
                      ) : null}
                    </div>
                    <p className="line-clamp-2 text-[11px] leading-relaxed text-foreground-muted">
                      {preset.description}
                    </p>
                    <div className="flex items-center gap-2 text-[10px] text-foreground-muted">
                      <span>~{formatGb(preset.totalSizeGb)} disk</span>
                      <span>·</span>
                      <span>min {formatGb(preset.minVramGb)} VRAM</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-col items-end gap-1.5">
                    {isInstalled ? (
                      <Badge tone="success" variant="soft" className="px-1.5 py-0 text-[10px]">
                        Kurulu
                      </Badge>
                    ) : isDownloadingThis ? (
                      <Badge tone="info" variant="soft" className="gap-1 px-1.5 py-0 text-[10px]">
                        <Loader2 className="size-2.5 animate-spin" />
                        <span>
                          {activeDownload?.progressPct !== null &&
                          activeDownload?.progressPct !== undefined
                            ? `%${Math.round(activeDownload.progressPct)}`
                            : 'İniyor'}
                        </span>
                      </Badge>
                    ) : (
                      <>
                        <Badge tone="neutral" variant="soft" className="px-1.5 py-0 text-[10px]">
                          İndirilmeli
                        </Badge>
                        <Button
                          size="xs"
                          variant="secondary"
                          disabled={downloadingNow || busyAction === 'download'}
                          onClick={(event) => {
                            event.stopPropagation();
                            onDownloadPreset(preset.id, preset.supportsFastLora);
                          }}
                        >
                          <Download className="size-3" />
                          <span>İndir</span>
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Donanım uyarıları */}
        {readiness.needsAiPause ? (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-xs">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-400" />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="leading-relaxed text-foreground">
                Sohbet modeli ekran kartını kullanıyor — 96 GB belleği açmak için duraklatın.
              </p>
              <Button
                size="xs"
                variant="secondary"
                tone="warning"
                disabled={busyAction === 'toggleAi'}
                onClick={onPauseAi}
              >
                {busyAction === 'toggleAi' ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <Pause className="size-3" />
                )}
                <span>Sohbet AI'yi Duraklat</span>
              </Button>
            </div>
          </div>
        ) : readiness.vramWarning ? (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] leading-relaxed text-amber-300">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>{readiness.vramWarning}</span>
          </div>
        ) : null}

        {readiness.diskWarning ? (
          <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-[11px] leading-relaxed text-red-400">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>{readiness.diskWarning}</span>
          </div>
        ) : null}

        {/* Görsel girdileri (Düzenle, I2V, FLF2V, Hızlı 5B) */}
        {draft.mode === 'flux2_edit' ? (
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">
                Referans Görseller <span className="text-amber-400">*</span>
              </span>
              {draft.referenceImagePaths.length < 2 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => onPickImage('reference')}
                >
                  <Plus className="size-3" />
                  <span>Görsel Ekle</span>
                </Button>
              ) : null}
            </div>
            {draft.referenceImagePaths.length === 0 ? (
              <ImageInputCard
                label="Ana Referans Görsel"
                required
                filePath={null}
                onPick={() => onPickImage('reference')}
                onClear={() => undefined}
              />
            ) : (
              <div className="space-y-2">
                {draft.referenceImagePaths.map((imgPath, index) => (
                  <ImageInputCard
                    key={`${imgPath}-${index}`}
                    label={`Referans ${index + 1}`}
                    required={index === 0}
                    filePath={imgPath}
                    onPick={() => onPickImage('reference')}
                    onClear={() =>
                      onUpdateDraft({
                        referenceImagePaths: draft.referenceImagePaths.filter(
                          (_, idx) => idx !== index
                        ),
                      })
                    }
                  />
                ))}
              </div>
            )}
          </section>
        ) : null}

        {draft.mode === 'wan22_i2v' || draft.mode === 'wan22_ti2v_5b' ? (
          <section className="space-y-2">
            <ImageInputCard
              label={
                draft.mode === 'wan22_i2v'
                  ? 'Başlangıç Karesi (Zorunlu)'
                  : 'Başlangıç Karesi (İsteğe Bağlı)'
              }
              required={draft.mode === 'wan22_i2v'}
              filePath={draft.startImagePath}
              onPick={() => onPickImage('start')}
              onClear={() => onUpdateDraft({ startImagePath: null })}
            />
          </section>
        ) : null}

        {draft.mode === 'wan22_flf2v' ? (
          <section className="grid grid-cols-2 gap-2">
            <ImageInputCard
              label="Başlangıç Karesi"
              required
              filePath={draft.startImagePath}
              onPick={() => onPickImage('start')}
              onClear={() => onUpdateDraft({ startImagePath: null })}
            />
            <ImageInputCard
              label="Bitiş Karesi"
              required
              filePath={draft.endImagePath}
              onPick={() => onPickImage('end')}
              onClear={() => onUpdateDraft({ endImagePath: null })}
            />
          </section>
        ) : null}

        {/* İstem (Prompt) */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <label htmlFor="media-studio-prompt" className="text-xs font-medium text-foreground">
              İstem (Prompt)
            </label>
            <span className="text-[10px] text-foreground-muted">⌘/Ctrl + Enter ile üret</span>
          </div>
          <Textarea
            id="media-studio-prompt"
            rows={4}
            value={draft.prompt}
            onChange={(event) => onUpdateDraft({ prompt: event.target.value })}
            onKeyDown={handlePromptKeyDown}
            placeholder={
              isVideo
                ? 'Kamera hareketi, ışık, sahne atmosferi ve eylemi ayrıntılı anlatın…'
                : draft.mode === 'flux2_edit'
                  ? 'Referans görselde neyin nasıl değişeceğini anlatın…'
                  : 'Sahne, ışıklandırma, kompozisyon, tarz ve ayrıntıları anlatın…'
            }
            className="min-h-[96px] resize-y text-xs leading-relaxed"
          />

          {/* İsteğe bağlı Negatif İstem */}
          <div className="rounded-lg border border-border/70 bg-background/40">
            <button
              type="button"
              onClick={() => setShowNegative((prev) => !prev)}
              className="flex w-full items-center justify-between px-2.5 py-1.5 text-[11px] font-medium text-foreground-muted hover:text-foreground"
            >
              <span className="flex items-center gap-1.5">
                {showNegative ? (
                  <ChevronDown className="size-3" />
                ) : (
                  <ChevronRight className="size-3" />
                )}
                <span>Negatif İstem</span>
                {draft.negativePrompt.trim() ? (
                  <Badge variant="soft" tone="neutral" className="px-1 py-0 text-[10px]">
                    Dolu
                  </Badge>
                ) : null}
              </span>
            </button>

            {showNegative ? (
              <div className="space-y-2 border-t border-border/60 p-2.5">
                <Textarea
                  rows={2}
                  value={draft.negativePrompt}
                  onChange={(event) => onUpdateDraft({ negativePrompt: event.target.value })}
                  placeholder="İstenmeyen bozulmalar, bulanıklık, metin, filigran…"
                  className="min-h-[58px] resize-y text-xs"
                />
                {isVideo && catalog?.defaultNegativePrompt ? (
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() =>
                      onUpdateDraft({ negativePrompt: catalog.defaultNegativePrompt })
                    }
                  >
                    <Sparkles className="size-3" />
                    <span>Önerilen Kalite Negatifini Doldur</span>
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>

        {/* Hızlandırma (Turbo / Lightning) */}
        {selectedPreset?.supportsFastLora ? (
          <section className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background/60 px-3 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Zap className="size-3.5 text-amber-400" />
                <span>
                  {selectedPreset.family === 'flux2'
                    ? `FLUX.2 Turbo (${selectedPreset.fastLoraSteps ?? 8} adım — ~2.5x hızlı)`
                    : `LightX2V Lightning (${selectedPreset.fastLoraSteps ?? 4} adım — ~5x hızlı)`}
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-foreground-muted">
                {readiness.fastLoraInstalled
                  ? 'Hızlandırıcı LoRA kurulu ve kullanıma hazır.'
                  : 'Etkinleştirildiğinde eksikse indirme gerekebilir.'}
              </p>
            </div>
            <Switch
              size="sm"
              checked={draft.useFastLora}
              onCheckedChange={(checked) => {
                const nextSteps = checked
                  ? (selectedPreset.fastLoraSteps ?? (selectedPreset.family === 'flux2' ? 8 : 4))
                  : selectedPreset.defaultSteps;
                const nextCfg = checked
                  ? (selectedPreset.fastLoraCfg ?? selectedPreset.defaultCfg)
                  : selectedPreset.defaultCfg;
                onUpdateDraft({
                  useFastLora: checked,
                  steps: nextSteps,
                  cfg: nextCfg,
                });
              }}
            />
          </section>
        ) : null}

        {/* En-Boy Oranı / Çözünürlük */}
        <section className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">Çözünürlük</span>
            <span className="tabular-nums text-[11px] text-foreground-muted">
              {draft.width} × {draft.height}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {resolutionPresets.map((preset) => {
              const active = draft.width === preset.width && draft.height === preset.height;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() =>
                    onUpdateDraft({ width: preset.width, height: preset.height })
                  }
                  className={cn(
                    'flex flex-col items-center rounded-md border px-2 py-1.5 text-center transition-colors',
                    active
                      ? 'border-foreground/35 bg-background text-foreground'
                      : 'border-border/75 bg-background/40 text-foreground-muted hover:border-border hover:text-foreground'
                  )}
                >
                  <span className="text-[11px] font-medium">{preset.label}</span>
                  <span className="tabular-nums text-[10px] opacity-75">
                    {preset.width}×{preset.height}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Wan 2.2 Süre ve FPS */}
        {isVideo ? (
          <section className="space-y-2.5">
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground">Video Süresi</span>
              <div className="grid grid-cols-3 gap-1.5">
                {WAN22_DURATION_PRESETS.map((dur) => {
                  const active = draft.frames === dur.frames;
                  return (
                    <button
                      key={dur.id}
                      type="button"
                      onClick={() => onUpdateDraft({ frames: dur.frames })}
                      className={cn(
                        'flex flex-col items-center rounded-md border px-2 py-1.5 text-center transition-colors',
                        active
                          ? 'border-foreground/35 bg-background text-foreground'
                          : 'border-border/75 bg-background/40 text-foreground-muted hover:border-border hover:text-foreground'
                      )}
                    >
                      <span className="text-xs font-medium">{dur.label}</span>
                      <span className="text-[10px] opacity-75">{dur.sublabel}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">Kare Hızı (FPS)</span>
              <div className="flex items-center gap-1.5">
                {WAN22_FPS_PRESETS.map((fpsValue) => (
                  <button
                    key={fpsValue}
                    type="button"
                    onClick={() => onUpdateDraft({ fps: fpsValue })}
                    className={cn(
                      'rounded-md border px-3 py-1 text-xs font-medium transition-colors',
                      draft.fps === fpsValue
                        ? 'border-foreground/35 bg-background text-foreground'
                        : 'border-border/75 bg-background/40 text-foreground-muted hover:border-border hover:text-foreground'
                    )}
                  >
                    {fpsValue} fps
                  </button>
                ))}
              </div>
            </div>
          </section>
        ) : null}

        {/* Gelişmiş Ayarlar */}
        <section className="rounded-lg border border-border/80 bg-background/40">
          <button
            type="button"
            onClick={() => setShowAdvanced((prev) => !prev)}
            className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-foreground-muted hover:text-foreground"
          >
            <span className="flex items-center gap-1.5">
              <SlidersHorizontal className="size-3.5" />
              <span>Gelişmiş Ayarlar</span>
              {draft.loras.length > 0 ? (
                <Badge tone="info" variant="soft" className="px-1.5 py-0 text-[10px]">
                  {draft.loras.length} LoRA
                </Badge>
              ) : null}
            </span>
            {showAdvanced ? (
              <ChevronDown className="size-3.5" />
            ) : (
              <ChevronRight className="size-3.5" />
            )}
          </button>

          {showAdvanced ? (
            <div className="space-y-3 border-t border-border/60 p-3">
              <div className="grid grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="text-[11px] text-foreground-muted" htmlFor="ms-steps">
                    Adım Sayısı
                  </label>
                  <Input
                    id="ms-steps"
                    size="sm"
                    type="number"
                    min={1}
                    max={100}
                    value={draft.steps}
                    onChange={(event) => {
                      const val = Number(event.target.value);
                      if (Number.isFinite(val)) {
                        onUpdateDraft({ steps: Math.min(100, Math.max(1, Math.round(val))) });
                      }
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-foreground-muted" htmlFor="ms-cfg">
                    Rehberlik (CFG)
                  </label>
                  <Input
                    id="ms-cfg"
                    size="sm"
                    type="number"
                    step={0.1}
                    min={0.5}
                    max={20}
                    value={draft.cfg}
                    onChange={(event) => {
                      const val = Number(event.target.value);
                      if (Number.isFinite(val)) {
                        onUpdateDraft({ cfg: Math.min(20, Math.max(0.5, val)) });
                      }
                    }}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] text-foreground-muted" htmlFor="ms-seed">
                    Tohum (Seed)
                  </label>
                  {draft.seed !== null ? (
                    <button
                      type="button"
                      onClick={() => onUpdateDraft({ seed: null })}
                      className="text-[10px] text-foreground-muted hover:text-foreground"
                    >
                      Rastgele yap
                    </button>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5">
                  <Input
                    id="ms-seed"
                    size="sm"
                    type="number"
                    placeholder="Otomatik rastgele"
                    value={draft.seed ?? ''}
                    onChange={(event) => {
                      const raw = event.target.value.trim();
                      if (!raw) {
                        onUpdateDraft({ seed: null });
                        return;
                      }
                      const parsed = Number(raw);
                      if (Number.isFinite(parsed)) {
                        onUpdateDraft({ seed: Math.max(0, Math.round(parsed)) });
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    icon
                    onClick={() => onUpdateDraft({ seed: randomSeed() })}
                    title="Rastgele seed üret"
                    aria-label="Rastgele seed üret"
                  >
                    <Dices className="size-3.5" />
                  </Button>
                </div>
              </div>

              {/* Özel LoRA seçici */}
              <div className="space-y-2 border-t border-border/60 pt-2.5">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-[11px] font-medium text-foreground">
                    <Layers className="size-3 text-foreground-muted" />
                    <span>Özel LoRA Seçimi</span>
                  </span>
                  <button
                    type="button"
                    onClick={onOpenModelsTab}
                    className="text-[10px] text-foreground-muted hover:text-foreground hover:underline"
                  >
                    LoRA indir
                  </button>
                </div>

                {installedCustomLoras.length === 0 ? (
                  <p className="text-[11px] text-foreground-muted">
                    Kurulu özel LoRA yok. Modeller &amp; LoRA sekmesinden stil veya karakter
                    LoRA'sı ekleyebilirsiniz.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {installedCustomLoras.map((loraName) => {
                      const activeItem = draft.loras.find((item) => item.name === loraName);
                      return (
                        <div
                          key={loraName}
                          className={cn(
                            'rounded-md border p-2 text-xs',
                            activeItem
                              ? 'border-foreground/30 bg-background'
                              : 'border-border/70 bg-background/40'
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => toggleCustomLora(loraName)}
                              className="min-w-0 flex-1 truncate text-left font-medium text-foreground"
                            >
                              {loraName}
                            </button>
                            <Switch
                              size="sm"
                              checked={Boolean(activeItem)}
                              onCheckedChange={() => toggleCustomLora(loraName)}
                            />
                          </div>
                          {activeItem ? (
                            <div className="mt-2 flex items-center gap-2">
                              <span className="text-[10px] text-foreground-muted">Ağırlık</span>
                              <input
                                type="range"
                                min={0.1}
                                max={1.5}
                                step={0.05}
                                value={activeItem.strength}
                                onChange={(event) =>
                                  updateLoraStrength(loraName, Number(event.target.value))
                                }
                                className="h-1.5 flex-1 accent-foreground"
                              />
                              <span className="w-8 text-right tabular-nums text-[11px] text-foreground">
                                {activeItem.strength.toFixed(2)}
                              </span>
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </section>
      </div>

      {/* Sabit alt üretim çubuğu */}
      <div className="shrink-0 border-t border-border bg-surface/80 p-3">
        {!engineReady ? (
          <Button
            variant="primary"
            size="lg"
            className="w-full"
            disabled={status?.phase === 'bootstrapping' || busyAction === 'bootstrap'}
            onClick={onBootstrap}
          >
            {status?.phase === 'bootstrapping' || busyAction === 'bootstrap' ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Play className="size-4" />
            )}
            <span>
              {status?.phase === 'bootstrapping' ? 'Stüdyo Başlatılıyor…' : 'Önce Stüdyoyu Başlat'}
            </span>
          </Button>
        ) : !readiness.installed && selectedPreset ? (
          <Button
            variant="primary"
            size="lg"
            className="w-full"
            disabled={downloadingNow || busyAction === 'download'}
            onClick={() => onDownloadPreset(selectedPreset.id, selectedPreset.supportsFastLora)}
          >
            {downloadingNow ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Download className="size-4" />
            )}
            <span>
              {downloadingNow
                ? 'Model İndiriliyor…'
                : `${selectedPreset.shortLabel ?? selectedPreset.name} İndir`}
            </span>
          </Button>
        ) : (
          <Button
            variant="primary"
            size="lg"
            className="w-full"
            disabled={!canSubmit}
            onClick={onGenerate}
          >
            {generating ? (
              <Loader2 className="size-4 animate-spin" />
            ) : isVideo ? (
              <Film className="size-4" />
            ) : (
              <Sparkles className="size-4" />
            )}
            <span>
              {generating
                ? 'Üretiliyor…'
                : missingRequiredImage
                  ? 'Gerekli Görseli Seçin'
                  : isVideo
                    ? 'Video Üret'
                    : draft.mode === 'flux2_edit'
                      ? 'Görseli Düzenle'
                      : 'Görsel Üret'}
            </span>
          </Button>
        )}
      </div>
    </aside>
  );
}
