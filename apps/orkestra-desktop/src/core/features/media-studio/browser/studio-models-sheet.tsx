import { Button, Sheet } from '@orkestra/ui/react/primitives';
import {
  Check,
  Download,
  Film,
  Image as ImageIcon,
  Layers,
  Loader2,
  Trash2,
  Zap,
} from 'lucide-react';
import { useState } from 'react';
import type {
  MediaStudioCatalogDto,
  MediaStudioPresetIdDto,
  MediaStudioPresetSpecDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';
import { cn } from '@core/primitives/styling/browser/cn';
import {
  clampPct,
  formatGb,
  isDownloadActive,
  isEngineReady,
  presetDisplay,
} from './studio-helpers';

export interface StudioModelsSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  catalog: MediaStudioCatalogDto | null;
  status: MediaStudioStatusDto | null;
  busyAction: string | null;
  onDownloadPreset: (presetId: MediaStudioPresetIdDto, includeFastLora: boolean) => void;
  onDeletePreset: (presetId: MediaStudioPresetIdDto) => void;
  onDownloadCustomLora: (url: string, fileName?: string) => void;
}

function ModelRow({
  preset,
  status,
  busyAction,
  engineReady,
  onDownload,
  onDelete,
}: {
  preset: MediaStudioPresetSpecDto;
  status: MediaStudioStatusDto | null;
  busyAction: string | null;
  engineReady: boolean;
  onDownload: (presetId: MediaStudioPresetIdDto, includeFastLora: boolean) => void;
  onDelete: (presetId: MediaStudioPresetIdDto) => void;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const display = presetDisplay(preset.id);
  const installed = Boolean(status?.installedPresets.includes(preset.id));
  const fastInstalled = Boolean(status?.installedFastLoras.includes(preset.id));
  const download = status?.activeDownload ?? null;
  const anyDownloading = isDownloadActive(download);
  const downloadingThis = anyDownloading && download?.presetId === preset.id;
  const pct = downloadingThis ? clampPct(download?.progressPct) : null;
  const fastSize = preset.fastLoraFiles?.reduce((sum, file) => sum + file.sizeGb, 0) ?? 0;
  const downloadDisabled =
    anyDownloading || busyAction === 'download' || busyAction === 'swap' || !engineReady;

  return (
    <div className="group rounded-xl px-3 py-2.5 transition-colors hover:bg-foreground/[0.03]">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-medium text-foreground">
              {display.title}
            </span>
            {preset.uncensored ? (
              <span className="shrink-0 rounded-full bg-foreground/[0.07] px-1.5 py-px text-[10px] text-foreground-muted">
                sansürsüz
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 text-xs text-foreground-muted">
            {display.subtitle} · {formatGb(preset.totalSizeGb)} · en az {formatGb(preset.minVramGb)}{' '}
            bellek
          </div>
          {installed && preset.supportsFastLora ? (
            <div className="mt-1 flex items-center gap-1.5 text-[11px] text-foreground-passive">
              <Zap className="size-3" />
              {fastInstalled ? (
                'Hızlı mod hazır'
              ) : (
                <button
                  type="button"
                  disabled={downloadDisabled}
                  onClick={() => onDownload(preset.id, true)}
                  className="text-foreground-muted underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
                >
                  Hızlı modu da indir ({formatGb(fastSize)})
                </button>
              )}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {installed ? (
            confirmDelete ? (
              <>
                <Button size="xs" variant="ghost" onClick={() => setConfirmDelete(false)}>
                  Vazgeç
                </Button>
                <Button
                  size="xs"
                  variant="destructive"
                  disabled={busyAction === 'deletePreset'}
                  onClick={() => {
                    setConfirmDelete(false);
                    onDelete(preset.id);
                  }}
                >
                  Sil
                </Button>
              </>
            ) : (
              <>
                {anyDownloading ? null : (
                  <button
                    type="button"
                    disabled={busyAction === 'deletePreset'}
                    onClick={() => setConfirmDelete(true)}
                    title="Diskten sil"
                    aria-label={`${display.title} modelini sil`}
                    className="flex size-6 items-center justify-center rounded-md text-foreground-passive opacity-0 transition-opacity group-hover:opacity-100 hover:bg-foreground/[0.06] hover:text-foreground-destructive focus-visible:opacity-100"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                )}
                <span className="inline-flex items-center gap-1 text-xs text-foreground-success">
                  <Check className="size-3.5" />
                  Hazır
                </span>
              </>
            )
          ) : downloadingThis ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-foreground-muted tabular-nums">
              <Loader2 className="size-3.5 animate-spin" />
              {pct !== null ? `%${pct}` : 'İniyor'}
            </span>
          ) : (
            <Button
              size="xs"
              variant="secondary"
              disabled={downloadDisabled}
              onClick={() => onDownload(preset.id, preset.supportsFastLora)}
              title={engineReady ? undefined : 'Önce stüdyoyu başlat'}
            >
              <Download className="size-3" />
              <span>İndir</span>
            </Button>
          )}
        </div>
      </div>

      {downloadingThis && download ? (
        <div className="mt-2 space-y-1">
          <div className="h-1 overflow-hidden rounded-full bg-foreground/[0.08]">
            <div
              className={cn(
                'h-full rounded-full bg-foreground transition-[width] duration-500',
                pct === null && 'w-1/3 animate-pulse'
              )}
              style={pct !== null ? { width: `${pct}%` } : undefined}
            />
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px] text-foreground-passive">
            <span className="truncate">{download.currentFile || download.label}</span>
            {download.completedFiles !== undefined && download.totalFiles !== undefined ? (
              <span className="shrink-0 tabular-nums">
                {download.completedFiles}/{download.totalFiles} dosya
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function SectionTitle({
  icon,
  title,
  installed,
  total,
}: {
  icon: React.ReactNode;
  title: string;
  installed: number;
  total: number;
}) {
  return (
    <div className="flex items-center justify-between px-3 pb-1">
      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground-passive">
        {icon}
        {title}
      </span>
      <span className="text-[11px] text-foreground-passive tabular-nums">
        {installed}/{total} hazır
      </span>
    </div>
  );
}

export function StudioModelsSheet({
  open,
  onOpenChange,
  catalog,
  status,
  busyAction,
  onDownloadPreset,
  onDeletePreset,
  onDownloadCustomLora,
}: StudioModelsSheetProps) {
  const [loraUrl, setLoraUrl] = useState('');
  const [loraName, setLoraName] = useState('');

  const presets = catalog?.presets ?? [];
  const imagePresets = presets.filter((preset) => preset.family === 'flux2');
  const videoPresets = presets.filter((preset) => preset.family === 'wan22');
  const installedSet = new Set(status?.installedPresets ?? []);
  // İndirme için ComfyUI'nin açık olması gerekmez; açık bir Colab makinesi yeter.
  const engineReady = Boolean(
    isEngineReady(status) || status?.workspaceId || (status?.workspaces.length ?? 0) > 0
  );
  const download = status?.activeDownload ?? null;
  const anyDownloading = isDownloadActive(download);
  const loraDownloading = anyDownloading && download?.presetId === null;
  const installedLoras = status?.installedCustomLoras ?? [];

  const submitLora = (event: React.FormEvent) => {
    event.preventDefault();
    const url = loraUrl.trim();
    if (!url) return;
    onDownloadCustomLora(url, loraName.trim() || undefined);
    setLoraUrl('');
    setLoraName('');
  };

  const rowProps = {
    status,
    busyAction,
    engineReady,
    onDownload: onDownloadPreset,
    onDelete: onDeletePreset,
  };

  return (
    <Sheet.Root open={open} onOpenChange={onOpenChange}>
      <Sheet.Content side="right">
        <Sheet.Header>
          <div className="space-y-0.5">
            <Sheet.Title>Modeller</Sheet.Title>
            <p className="text-xs text-foreground-muted">
              Modeller Colab makinesine bir kez iner, sonra hep hazır kalır.
              {status?.diskFreeGb !== null && status?.diskFreeGb !== undefined
                ? ` Diskte ${formatGb(status.diskFreeGb)} boş.`
                : ''}
            </p>
          </div>
        </Sheet.Header>
        <Sheet.Body>
          <div className="space-y-5 px-2 pb-6">
            {!engineReady ? (
              <p className="mx-3 rounded-lg bg-foreground/[0.04] px-3 py-2 text-xs leading-snug text-foreground-muted">
                Model indirmek için açık bir Colab makinesi gerekiyor; önce stüdyoyu başlat.
              </p>
            ) : null}

            <section>
              <SectionTitle
                icon={<ImageIcon className="size-3.5" />}
                title="Görsel"
                installed={imagePresets.filter((p) => installedSet.has(p.id)).length}
                total={imagePresets.length}
              />
              {imagePresets.map((preset) => (
                <ModelRow key={preset.id} preset={preset} {...rowProps} />
              ))}
            </section>

            <section>
              <SectionTitle
                icon={<Film className="size-3.5" />}
                title="Video"
                installed={videoPresets.filter((p) => installedSet.has(p.id)).length}
                total={videoPresets.length}
              />
              {videoPresets.map((preset) => (
                <ModelRow key={preset.id} preset={preset} {...rowProps} />
              ))}
            </section>

            <section className="space-y-2 px-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground-passive">
                <Layers className="size-3.5" />
                Stil eklentileri (LoRA)
              </div>
              <p className="text-xs leading-snug text-foreground-muted">
                Hugging Face veya Civitai'den bir .safetensors bağlantısı yapıştır; stil, karakter
                ya da sansürsüz eklentiler ayarlar menüsünde açılıp kapatılabilir.
              </p>
              <form onSubmit={submitLora} className="space-y-1.5">
                <input
                  type="url"
                  required
                  value={loraUrl}
                  onChange={(event) => setLoraUrl(event.target.value)}
                  placeholder="https://huggingface.co/…/eklenti.safetensors"
                  className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none placeholder:text-foreground-passive focus:border-border-1"
                />
                <div className="flex items-center gap-1.5">
                  <input
                    value={loraName}
                    onChange={(event) => setLoraName(event.target.value)}
                    placeholder="Ad (isteğe bağlı)"
                    className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none placeholder:text-foreground-passive focus:border-border-1"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    variant="secondary"
                    disabled={
                      !loraUrl.trim() ||
                      anyDownloading ||
                      busyAction === 'downloadLora' ||
                      !engineReady
                    }
                  >
                    {loraDownloading || busyAction === 'downloadLora' ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Download className="size-3.5" />
                    )}
                    <span>İndir</span>
                  </Button>
                </div>
              </form>
              {loraDownloading && download ? (
                <div className="flex items-center justify-between gap-2 text-[11px] text-foreground-muted">
                  <span className="truncate">{download.label}</span>
                  <span className="shrink-0 tabular-nums">
                    {clampPct(download.progressPct) !== null
                      ? `%${clampPct(download.progressPct)}`
                      : 'İniyor…'}
                  </span>
                </div>
              ) : null}
              {installedLoras.length > 0 ? (
                <div className="flex flex-wrap gap-1 pt-1">
                  {installedLoras.map((name) => (
                    <span
                      key={name}
                      className="max-w-full truncate rounded-md bg-foreground/[0.06] px-2 py-0.5 text-[11px] text-foreground-muted"
                    >
                      {name}
                    </span>
                  ))}
                </div>
              ) : null}
            </section>
          </div>
        </Sheet.Body>
      </Sheet.Content>
    </Sheet.Root>
  );
}
