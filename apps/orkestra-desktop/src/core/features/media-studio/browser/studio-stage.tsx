import { Badge, Button, toast } from '@orkestra/ui/react/primitives';
import {
  Copy,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Images,
  Loader2,
  Maximize2,
  Package,
  Play,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  Wand2,
  X,
  Zap,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  MediaStudioCatalogDto,
  MediaStudioGalleryItemDto,
  MediaStudioPresetIdDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';
import { cn } from '@core/primitives/styling/browser/cn';
import {
  formatBytes,
  formatDuration,
  isDownloadActive,
  isGenerationActive,
  modeDisplayLabel,
} from './studio-helpers';
import { StudioModelsPanel } from './studio-models-panel';
import { useMediaStreamUrl } from './use-media-stream-url';

export type StudioStageTab = 'stage' | 'models';
type GalleryFilter = 'all' | 'image' | 'video';

export interface StudioStageProps {
  activeTab: StudioStageTab;
  onChangeTab: (tab: StudioStageTab) => void;
  catalog: MediaStudioCatalogDto | null;
  status: MediaStudioStatusDto | null;
  gallery: MediaStudioGalleryItemDto[];
  selectedItemId: string | null;
  busyAction: string | null;
  onSelectItem: (id: string) => void;
  onImageToVideo: (item: MediaStudioGalleryItemDto) => void;
  onImageToEdit: (item: MediaStudioGalleryItemDto) => void;
  onRestoreSettings: (item: MediaStudioGalleryItemDto) => void;
  onRevealOutput: (filePath: string) => void;
  onDeleteGalleryItem: (id: string) => void;
  onCancelGeneration: (jobId?: string) => void;
  onBootstrap: () => void;
  onDownloadPreset: (presetId: MediaStudioPresetIdDto, includeFastLora: boolean) => void;
  onDeletePreset: (presetId: MediaStudioPresetIdDto) => void;
  onDownloadCustomLora: (url: string, fileName?: string) => void;
}

function GalleryThumbCard({
  item,
  selected,
  onSelect,
}: {
  item: MediaStudioGalleryItemDto;
  selected: boolean;
  onSelect: () => void;
}) {
  const { url, loading } = useMediaStreamUrl(item.filePath);

  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'group relative aspect-square overflow-hidden rounded-lg border bg-background-secondary text-left transition-all',
        selected
          ? 'border-foreground ring-2 ring-foreground/25'
          : 'border-border/80 hover:border-foreground/35'
      )}
    >
      {url ? (
        item.kind === 'video' ? (
          <video
            src={url}
            muted
            playsInline
            preload="metadata"
            className="size-full object-cover"
          />
        ) : (
          <img
            src={url}
            alt={item.prompt}
            loading="lazy"
            className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          />
        )
      ) : (
        <div className="flex size-full items-center justify-center text-foreground-muted">
          {loading ? (
            <Loader2 className="size-4 animate-spin" />
          ) : item.kind === 'video' ? (
            <Film className="size-5" />
          ) : (
            <ImageIcon className="size-5" />
          )}
        </div>
      )}

      {/* Tür etiketi */}
      <div className="absolute top-1.5 left-1.5 flex items-center gap-1 rounded-md bg-black/65 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-xs">
        {item.kind === 'video' ? (
          <>
            <Film className="size-2.5" />
            <span>{item.durationSec ? `${item.durationSec.toFixed(1)} sn` : 'Video'}</span>
          </>
        ) : (
          <ImageIcon className="size-2.5" />
        )}
      </div>

      {/* Alt istem önizlemesi */}
      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/40 to-transparent p-2 opacity-0 transition-opacity group-hover:opacity-100">
        <p className="line-clamp-2 text-[10px] leading-snug text-white">{item.prompt}</p>
      </div>
    </button>
  );
}

function HeroStagePreview({
  item,
  catalog,
  onImageToVideo,
  onImageToEdit,
  onRestoreSettings,
  onRevealOutput,
  onDeleteGalleryItem,
}: {
  item: MediaStudioGalleryItemDto;
  catalog: MediaStudioCatalogDto | null;
  onImageToVideo: (item: MediaStudioGalleryItemDto) => void;
  onImageToEdit: (item: MediaStudioGalleryItemDto) => void;
  onRestoreSettings: (item: MediaStudioGalleryItemDto) => void;
  onRevealOutput: (filePath: string) => void;
  onDeleteGalleryItem: (id: string) => void;
}) {
  const { url, loading, error } = useMediaStreamUrl(item.filePath);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    if (!lightboxOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setLightboxOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxOpen]);

  const presetName =
    catalog?.presets.find((preset) => preset.id === item.presetId)?.name ?? item.presetId;

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(item.prompt);
      toast.success('İstem panoya kopyalandı');
    } catch {
      toast.error('İstem kopyalanamadı');
    }
  };

  return (
    <div className="space-y-3">
      {/* Ana sahne çerçevesi */}
      <div className="relative flex min-h-[280px] max-h-[500px] items-center justify-center overflow-hidden rounded-xl border border-border bg-background-secondary/50 p-2">
        {url ? (
          item.kind === 'video' ? (
            <video
              key={url}
              src={url}
              controls
              autoPlay
              loop
              playsInline
              className="max-h-[476px] w-full rounded-lg bg-black object-contain"
            />
          ) : (
            <div className="group relative flex max-h-[476px] w-full items-center justify-center">
              <img
                src={url}
                alt={item.prompt}
                onClick={() => setLightboxOpen(true)}
                className="max-h-[476px] max-w-full cursor-zoom-in rounded-lg object-contain"
              />
              <Button
                size="xs"
                variant="secondary"
                icon
                onClick={() => setLightboxOpen(true)}
                className="absolute right-2 top-2 opacity-0 transition-opacity group-hover:opacity-100"
                title="Tam ekran büyüt"
                aria-label="Tam ekran büyüt"
              >
                <Maximize2 className="size-3.5" />
              </Button>
            </div>
          )
        ) : (
          <div className="flex flex-col items-center gap-2 py-12 text-xs text-foreground-muted">
            {loading ? (
              <>
                <Loader2 className="size-6 animate-spin" />
                <span>Medya yükleniyor…</span>
              </>
            ) : (
              <>
                <ImageIcon className="size-6" />
                <span>{error || 'Dosya önizlenemedi.'}</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Eylem çubuğu */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {item.kind === 'image' ? (
            <>
              <Button size="xs" variant="primary" onClick={() => onImageToVideo(item)}>
                <Film className="size-3.5" />
                <span>Wan 2.2 ile Videoya Dönüştür</span>
              </Button>
              <Button size="xs" variant="secondary" onClick={() => onImageToEdit(item)}>
                <Wand2 className="size-3.5" />
                <span>FLUX.2 ile Düzenle</span>
              </Button>
            </>
          ) : null}
          <Button size="xs" variant="secondary" onClick={() => onRestoreSettings(item)}>
            <RotateCcw className="size-3.5" />
            <span>Ayarları Forma Aktar</span>
          </Button>
        </div>

        <div className="flex items-center gap-1">
          <Button size="xs" variant="ghost" onClick={() => onRevealOutput(item.filePath)}>
            <FolderOpen className="size-3.5" />
            <span>Finder'da Göster</span>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            tone="destructive"
            onClick={() => onDeleteGalleryItem(item.id)}
          >
            <Trash2 className="size-3.5" />
            <span>Sil</span>
          </Button>
        </div>
      </div>

      {/* Üst veri ve istem kartı */}
      <div className="space-y-2 rounded-xl border border-border bg-surface/50 p-3">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <Badge variant="soft" tone="neutral">
            {presetName}
          </Badge>
          <Badge variant="outline" tone="neutral">
            {modeDisplayLabel(item.mode)}
          </Badge>
          {item.width && item.height ? (
            <Badge variant="outline" tone="neutral" className="tabular-nums">
              {item.width}×{item.height}
            </Badge>
          ) : null}
          <Badge variant="outline" tone="neutral" className="tabular-nums">
            {item.steps} adım · CFG {item.cfg}
          </Badge>
          {item.useFastLora ? (
            <Badge variant="soft" tone="warning" className="gap-1">
              <Zap className="size-2.5" />
              <span>Hızlı LoRA</span>
            </Badge>
          ) : null}
          <Badge variant="outline" tone="neutral" className="tabular-nums">
            Seed {item.seed}
          </Badge>
          {item.durationSec !== null ? (
            <Badge variant="outline" tone="neutral" className="tabular-nums">
              {item.durationSec.toFixed(1)} sn{item.fps ? ` · ${item.fps} fps` : ''}
            </Badge>
          ) : null}
          <span className="ml-auto text-[11px] text-foreground-muted">
            {formatBytes(item.sizeBytes)}
          </span>
        </div>

        <div className="flex items-start justify-between gap-2">
          <p className="text-xs leading-relaxed text-foreground">{item.prompt}</p>
          <Button
            size="xs"
            variant="ghost"
            icon
            onClick={() => void copyPrompt()}
            title="İstemi kopyala"
            aria-label="İstemi kopyala"
          >
            <Copy className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Tam ekran görsel büyütme katmanı */}
      {lightboxOpen && url && item.kind === 'image'
        ? createPortal(
            <div
              role="dialog"
              aria-modal="true"
              onClick={() => setLightboxOpen(false)}
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6 backdrop-blur-sm"
            >
              <button
                type="button"
                onClick={() => setLightboxOpen(false)}
                className="absolute right-4 top-4 rounded-full bg-white/10 p-2 text-white hover:bg-white/20"
                aria-label="Kapat"
              >
                <X className="size-5" />
              </button>
              <img
                src={url}
                alt={item.prompt}
                onClick={(event) => event.stopPropagation()}
                className="max-h-full max-w-full rounded-lg object-contain shadow-2xl"
              />
            </div>,
            document.body
          )
        : null}
    </div>
  );
}

export function StudioStage({
  activeTab,
  onChangeTab,
  catalog,
  status,
  gallery,
  selectedItemId,
  busyAction,
  onSelectItem,
  onImageToVideo,
  onImageToEdit,
  onRestoreSettings,
  onRevealOutput,
  onDeleteGalleryItem,
  onCancelGeneration,
  onBootstrap,
  onDownloadPreset,
  onDeletePreset,
  onDownloadCustomLora,
}: StudioStageProps) {
  const [filter, setFilter] = useState<GalleryFilter>('all');
  const [now, setNow] = useState(() => Date.now());

  const activeGen = status?.activeGeneration ?? null;
  const genRunning = isGenerationActive(activeGen);
  const downloadRunning = isDownloadActive(status?.activeDownload);

  useEffect(() => {
    if (!genRunning) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [genRunning]);

  const filteredGallery = gallery.filter((item) =>
    filter === 'all' ? true : item.kind === filter
  );
  const imageCount = gallery.filter((item) => item.kind === 'image').length;
  const videoCount = gallery.filter((item) => item.kind === 'video').length;

  const selectedItem =
    gallery.find((item) => item.id === selectedItemId) ?? filteredGallery[0] ?? gallery[0] ?? null;

  const installedCount = status?.installedPresets.length ?? 0;
  const totalPresetsCount = catalog?.presets.length ?? 0;

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
      {/* Üst sekme çubuğu */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant={activeTab === 'stage' ? 'secondary' : 'ghost'}
            onClick={() => onChangeTab('stage')}
            className="gap-1.5"
          >
            <Images className="size-3.5" />
            <span>Sahne &amp; Galeri</span>
            {gallery.length > 0 ? (
              <Badge variant="soft" tone="neutral" className="px-1.5 py-0 text-[10px]">
                {gallery.length}
              </Badge>
            ) : null}
          </Button>
          <Button
            size="sm"
            variant={activeTab === 'models' ? 'secondary' : 'ghost'}
            onClick={() => onChangeTab('models')}
            className="gap-1.5"
          >
            <Package className="size-3.5" />
            <span>Modeller &amp; LoRA</span>
            <Badge
              variant="soft"
              tone={downloadRunning ? 'info' : 'neutral'}
              className="gap-1 px-1.5 py-0 text-[10px]"
            >
              {downloadRunning ? <Loader2 className="size-2.5 animate-spin" /> : null}
              <span>
                {totalPresetsCount > 0 ? `${installedCount}/${totalPresetsCount}` : installedCount}
              </span>
            </Badge>
          </Button>
        </div>

        {genRunning && activeGen ? (
          <Badge tone="info" variant="soft" className="gap-1.5 text-[11px]">
            <Loader2 className="size-3 animate-spin" />
            <span>{activeGen.stageLabel || 'Üretiliyor…'}</span>
          </Badge>
        ) : null}
      </div>

      {/* İçerik alanı */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {activeTab === 'models' ? (
          <StudioModelsPanel
            catalog={catalog}
            status={status}
            busyAction={busyAction}
            onDownloadPreset={onDownloadPreset}
            onDeletePreset={onDeletePreset}
            onDownloadCustomLora={onDownloadCustomLora}
          />
        ) : (
          <div className="space-y-5 p-5">
            {/* Canlı üretim ilerleme şeridi */}
            {genRunning && activeGen ? (
              <div className="space-y-2.5 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Loader2 className="size-4 animate-spin text-sky-400" />
                    <span className="text-xs font-semibold text-foreground">
                      {activeGen.stageLabel || 'Üretim sürüyor…'}
                    </span>
                    {activeGen.step !== null && activeGen.totalSteps !== null ? (
                      <Badge tone="info" variant="soft" className="tabular-nums text-[10px]">
                        Adım {activeGen.step} / {activeGen.totalSteps}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="tabular-nums text-[11px] text-foreground-muted">
                      {formatDuration(now - activeGen.startedAt)}
                    </span>
                    <Button
                      size="xs"
                      variant="secondary"
                      tone="destructive"
                      disabled={busyAction === 'cancel'}
                      onClick={() => onCancelGeneration(activeGen.jobId)}
                    >
                      <Square className="size-3" />
                      <span>İptal Et</span>
                    </Button>
                  </div>
                </div>

                <div className="h-2 w-full overflow-hidden rounded-full bg-background-secondary">
                  <div
                    className={cn(
                      'h-full rounded-full bg-sky-500 transition-all duration-300',
                      activeGen.progressPct === null && 'w-2/5 animate-pulse'
                    )}
                    style={
                      activeGen.progressPct !== null
                        ? { width: `${Math.min(100, Math.max(4, Math.round(activeGen.progressPct)))}%` }
                        : undefined
                    }
                  />
                </div>

                <p className="truncate text-[11px] text-foreground-muted">{activeGen.prompt}</p>
              </div>
            ) : null}

            {/* Sahne veya boş karşılama durumu */}
            {selectedItem ? (
              <HeroStagePreview
                item={selectedItem}
                catalog={catalog}
                onImageToVideo={onImageToVideo}
                onImageToEdit={onImageToEdit}
                onRestoreSettings={onRestoreSettings}
                onRevealOutput={onRevealOutput}
                onDeleteGalleryItem={onDeleteGalleryItem}
              />
            ) : (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-surface/35 px-6 py-14 text-center">
                <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-border bg-background">
                  <Sparkles className="size-5 text-foreground-muted" />
                </div>
                <h2 className="text-base font-semibold text-foreground">
                  Sovra Medya Stüdyosu'na Hoş Geldiniz
                </h2>
                <p className="mt-1.5 max-w-md text-xs leading-relaxed text-foreground-muted">
                  Colab GPU üzerinde FLUX.2 ile yüksek kaliteli görseller üretin ve beğendiğiniz
                  kareleri tek tıkla Wan 2.2 ile akıcı videolara dönüştürün. Başlamak için motoru
                  çalıştırıp kullanmak istediğiniz modeli indirmeniz yeterlidir.
                </p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  {status?.phase !== 'ready' && !status?.comfyRunning ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={status?.phase === 'bootstrapping' || busyAction === 'bootstrap'}
                      onClick={onBootstrap}
                    >
                      <Play className="size-3.5" />
                      <span>Stüdyoyu Başlat</span>
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onChangeTab('models')}
                  >
                    <Package className="size-3.5" />
                    <span>Modelleri Yönet</span>
                  </Button>
                </div>
              </div>
            )}

            {/* Alt Galeri Izgarası */}
            {gallery.length > 0 ? (
              <section className="space-y-3 border-t border-border pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-foreground">Üretim Galerisi</h3>
                  <div className="flex items-center gap-1">
                    {(
                      [
                        { id: 'all', label: `Tümü (${gallery.length})` },
                        { id: 'image', label: `Görseller (${imageCount})` },
                        { id: 'video', label: `Videolar (${videoCount})` },
                      ] as const
                    ).map((pill) => (
                      <Button
                        key={pill.id}
                        size="xs"
                        variant={filter === pill.id ? 'secondary' : 'ghost'}
                        onClick={() => setFilter(pill.id)}
                      >
                        {pill.label}
                      </Button>
                    ))}
                  </div>
                </div>

                {filteredGallery.length === 0 ? (
                  <p className="py-6 text-center text-xs text-foreground-muted">
                    Bu filtreye uyan çıktı yok.
                  </p>
                ) : (
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                    {filteredGallery.map((item) => (
                      <GalleryThumbCard
                        key={item.id}
                        item={item}
                        selected={selectedItem?.id === item.id}
                        onSelect={() => onSelectItem(item.id)}
                      />
                    ))}
                  </div>
                )}
              </section>
            ) : null}
          </div>
        )}
      </div>
    </main>
  );
}
