import { Badge, Button, Checkbox, Input } from '@orkestra/ui/react/primitives';
import {
  CheckCircle2,
  Download,
  Film,
  HardDrive,
  Image as ImageIcon,
  Layers,
  Loader2,
  Package,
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
  extractSourceRepoLabel,
  formatGb,
  isDownloadActive,
} from './studio-helpers';

export interface StudioModelsPanelProps {
  catalog: MediaStudioCatalogDto | null;
  status: MediaStudioStatusDto | null;
  busyAction: string | null;
  onDownloadPreset: (presetId: MediaStudioPresetIdDto, includeFastLora: boolean) => void;
  onDeletePreset: (presetId: MediaStudioPresetIdDto) => void;
  onDownloadCustomLora: (url: string, fileName?: string) => void;
}

function ModelPresetCard({
  preset,
  status,
  busyAction,
  onDownload,
  onDelete,
}: {
  preset: MediaStudioPresetSpecDto;
  status: MediaStudioStatusDto | null;
  busyAction: string | null;
  onDownload: (presetId: MediaStudioPresetIdDto, includeFastLora: boolean) => void;
  onDelete: (presetId: MediaStudioPresetIdDto) => void;
}) {
  const [includeFastLora, setIncludeFastLora] = useState(preset.supportsFastLora);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const installed = Boolean(status?.installedPresets.includes(preset.id));
  const fastLoraInstalled = Boolean(status?.installedFastLoras.includes(preset.id));
  const activeDownload = status?.activeDownload ?? null;
  const anyDownloading = isDownloadActive(activeDownload);
  const downloadingThis = anyDownloading && activeDownload?.presetId === preset.id;
  const repoLabel = extractSourceRepoLabel(preset);
  const pct =
    downloadingThis && activeDownload?.progressPct !== null && activeDownload?.progressPct !== undefined
      ? Math.min(100, Math.max(0, Math.round(activeDownload.progressPct)))
      : null;

  const extraFastSizeGb =
    preset.fastLoraFiles?.reduce((sum, file) => sum + file.sizeGb, 0) ?? 0;

  return (
    <div
      className={cn(
        'flex flex-col justify-between gap-3 rounded-xl border p-3.5 transition-colors',
        installed
          ? 'border-emerald-500/25 bg-surface/70'
          : 'border-border bg-surface/40 hover:bg-surface/65'
      )}
    >
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h4 className="text-sm font-medium text-foreground">{preset.name}</h4>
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
            <p className="text-xs leading-relaxed text-foreground-muted">{preset.description}</p>
          </div>

          <div className="shrink-0">
            {installed ? (
              <Badge tone="success" variant="soft" className="gap-1 px-2 py-0.5 text-[11px]">
                <CheckCircle2 className="size-3" />
                <span>Kurulu</span>
              </Badge>
            ) : downloadingThis ? (
              <Badge tone="info" variant="soft" className="gap-1 px-2 py-0.5 text-[11px]">
                <Loader2 className="size-3 animate-spin" />
                <span>{pct !== null ? `%${pct}` : 'İniyor…'}</span>
              </Badge>
            ) : (
              <Badge tone="neutral" variant="soft" className="px-2 py-0.5 text-[11px]">
                İndirilmeli
              </Badge>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-foreground-muted">
          <span className="inline-flex items-center gap-1">
            <HardDrive className="size-3" />
            <span>
              ~{formatGb(preset.totalSizeGb)} disk
              {includeFastLora && extraFastSizeGb > 0 && !installed
                ? ` (+${formatGb(extraFastSizeGb)} hızlı LoRA)`
                : ''}
            </span>
          </span>
          <span>Min {formatGb(preset.minVramGb)} VRAM</span>
          {repoLabel ? (
            <span className="inline-flex items-center gap-1 truncate text-foreground-muted/85">
              <Package className="size-3 shrink-0" />
              <span className="truncate">{repoLabel}</span>
            </span>
          ) : null}
        </div>

        {installed && preset.supportsFastLora ? (
          <div className="flex items-center gap-1.5 text-[11px]">
            <Zap className="size-3 text-amber-400" />
            <span className="text-foreground-muted">
              {fastLoraInstalled
                ? 'Hızlandırıcı LoRA (Turbo / Lightning) kurulu'
                : 'Hızlandırıcı LoRA henüz indirilmedi'}
            </span>
          </div>
        ) : null}

        {/* Canlı indirme ilerleme çubuğu */}
        {downloadingThis && activeDownload ? (
          <div className="space-y-1.5 rounded-lg border border-sky-500/25 bg-sky-500/5 p-2.5">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="truncate font-medium text-foreground">
                {activeDownload.currentFile || activeDownload.label}
              </span>
              <span className="shrink-0 tabular-nums text-foreground-muted">
                {activeDownload.completedFiles !== undefined &&
                activeDownload.totalFiles !== undefined
                  ? `${activeDownload.completedFiles}/${activeDownload.totalFiles} dosya · `
                  : ''}
                {pct !== null ? `%${pct}` : 'İndiriliyor…'}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-background-secondary">
              <div
                className={cn(
                  'h-full rounded-full bg-sky-500 transition-all duration-300',
                  pct === null && 'w-1/2 animate-pulse'
                )}
                style={pct !== null ? { width: `${pct}%` } : undefined}
              />
            </div>
            {activeDownload.logTail ? (
              <p className="truncate text-[10px] text-foreground-muted">
                {activeDownload.logTail}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Alt eylem çubuğu */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
        {preset.supportsFastLora && (!installed || !fastLoraInstalled) ? (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground-muted select-none">
            <Checkbox
              checked={includeFastLora}
              onCheckedChange={(checked) => setIncludeFastLora(Boolean(checked))}
              disabled={anyDownloading}
            />
            <span>Turbo / Lightning LoRA dahil et</span>
          </label>
        ) : (
          <span className="text-[11px] text-foreground-muted">
            {preset.files.length} ağırlık dosyası
          </span>
        )}

        <div className="flex items-center gap-1.5">
          {installed ? (
            <>
              {preset.supportsFastLora && !fastLoraInstalled ? (
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={anyDownloading || busyAction === 'download'}
                  onClick={() => onDownload(preset.id, true)}
                >
                  <Zap className="size-3" />
                  <span>Hızlı LoRA İndir</span>
                </Button>
              ) : null}

              {confirmDelete ? (
                <div className="flex items-center gap-1">
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={busyAction === 'deletePreset'}
                    onClick={() => {
                      setConfirmDelete(false);
                      onDelete(preset.id);
                    }}
                  >
                    Onayla ve Sil
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setConfirmDelete(false)}>
                    Vazgeç
                  </Button>
                </div>
              ) : (
                <Button
                  size="xs"
                  variant="ghost"
                  tone="destructive"
                  disabled={anyDownloading || busyAction === 'deletePreset'}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className="size-3" />
                  <span>Sil</span>
                </Button>
              )}
            </>
          ) : (
            <Button
              size="xs"
              variant="primary"
              disabled={anyDownloading || busyAction === 'download'}
              onClick={() => onDownload(preset.id, includeFastLora)}
            >
              {downloadingThis ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Download className="size-3" />
              )}
              <span>{downloadingThis ? 'İndiriliyor…' : 'İndir'}</span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export function StudioModelsPanel({
  catalog,
  status,
  busyAction,
  onDownloadPreset,
  onDeletePreset,
  onDownloadCustomLora,
}: StudioModelsPanelProps) {
  const [loraUrl, setLoraUrl] = useState('');
  const [loraName, setLoraName] = useState('');

  const presets = catalog?.presets ?? [];
  const fluxPresets = presets.filter((preset) => preset.family === 'flux2');
  const wanPresets = presets.filter((preset) => preset.family === 'wan22');

  const activeDownload = status?.activeDownload ?? null;
  const anyDownloading = isDownloadActive(activeDownload);
  const customDownloadRunning = anyDownloading && activeDownload?.presetId === null;
  const installedCustomLoras = status?.installedCustomLoras ?? [];

  const handleSubmitLora = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedUrl = loraUrl.trim();
    if (!trimmedUrl) return;
    onDownloadCustomLora(trimmedUrl, loraName.trim() || undefined);
    setLoraUrl('');
    setLoraName('');
  };

  return (
    <div className="space-y-6 p-5">
      {/* Özel LoRA indiriliyorsa üstte göster */}
      {customDownloadRunning && activeDownload ? (
        <div className="space-y-1.5 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="flex items-center gap-2 font-medium text-foreground">
              <Loader2 className="size-3.5 animate-spin text-sky-400" />
              <span>{activeDownload.label}</span>
            </span>
            <span className="tabular-nums text-foreground-muted">
              {activeDownload.progressPct !== null && activeDownload.progressPct !== undefined
                ? `%${Math.round(activeDownload.progressPct)}`
                : 'İndiriliyor…'}
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-background-secondary">
            <div
              className="h-full rounded-full bg-sky-500 transition-all duration-300"
              style={{ width: `${activeDownload.progressPct ?? 45}%` }}
            />
          </div>
        </div>
      ) : null}

      {/* Görsel Modelleri (FLUX.2) */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ImageIcon className="size-4 text-foreground-muted" />
            <h3 className="text-sm font-semibold text-foreground">Görsel Modelleri (FLUX.2)</h3>
          </div>
          <span className="text-xs text-foreground-muted">
            {fluxPresets.filter((p) => status?.installedPresets.includes(p.id)).length} /{' '}
            {fluxPresets.length} kurulu
          </span>
        </div>
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          {fluxPresets.map((preset) => (
            <ModelPresetCard
              key={preset.id}
              preset={preset}
              status={status}
              busyAction={busyAction}
              onDownload={onDownloadPreset}
              onDelete={onDeletePreset}
            />
          ))}
        </div>
      </section>

      {/* Video Modelleri (Wan 2.2) */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Film className="size-4 text-foreground-muted" />
            <h3 className="text-sm font-semibold text-foreground">Video Modelleri (Wan 2.2)</h3>
          </div>
          <span className="text-xs text-foreground-muted">
            {wanPresets.filter((p) => status?.installedPresets.includes(p.id)).length} /{' '}
            {wanPresets.length} kurulu
          </span>
        </div>
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          {wanPresets.map((preset) => (
            <ModelPresetCard
              key={preset.id}
              preset={preset}
              status={status}
              busyAction={busyAction}
              onDownload={onDownloadPreset}
              onDelete={onDeletePreset}
            />
          ))}
        </div>
      </section>

      {/* Özel LoRA İndir (Sansürsüz / Stil / Karakter) */}
      <section className="space-y-3 rounded-xl border border-border bg-surface/50 p-4">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Layers className="size-4 text-foreground-muted" />
            <h3 className="text-sm font-semibold text-foreground">
              Özel LoRA İndir (Sansürsüz / Stil / Karakter)
            </h3>
          </div>
          <p className="text-xs text-foreground-muted">
            HuggingFace veya Civitai üzerinden doğrudan .safetensors bağlantısı yapıştırıp Colab
            ComfyUI LoRA klasörüne indirin.
          </p>
        </div>

        <form onSubmit={handleSubmitLora} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_200px_auto]">
          <Input
            size="sm"
            type="url"
            required
            placeholder="https://huggingface.co/.../model.safetensors"
            value={loraUrl}
            onChange={(event) => setLoraUrl(event.target.value)}
          />
          <Input
            size="sm"
            placeholder="Dosya adı (isteğe bağlı)"
            value={loraName}
            onChange={(event) => setLoraName(event.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            variant="secondary"
            disabled={!loraUrl.trim() || anyDownloading || busyAction === 'downloadLora'}
          >
            {busyAction === 'downloadLora' ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Download className="size-3.5" />
            )}
            <span>LoRA İndir</span>
          </Button>
        </form>

        <div className="space-y-1.5 border-t border-border/60 pt-3">
          <div className="text-xs font-medium text-foreground">
            Kurulu Özel LoRA'lar ({installedCustomLoras.length})
          </div>
          {installedCustomLoras.length === 0 ? (
            <p className="text-xs text-foreground-muted">
              Henüz kurulu özel LoRA bulunmuyor.
            </p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {installedCustomLoras.map((lora) => (
                <Badge key={lora} variant="outline" tone="neutral" className="px-2 py-0.5 text-xs">
                  {lora}
                </Badge>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
