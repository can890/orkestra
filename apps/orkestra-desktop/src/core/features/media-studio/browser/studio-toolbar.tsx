import { Button, Popover } from '@orkestra/ui/react/primitives';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ExternalLink,
  Loader2,
  Package,
  Pause,
  Play,
  Plus,
  Power,
  RefreshCw,
} from 'lucide-react';
import { useState } from 'react';
import type {
  MediaStudioStatusDto,
  MediaStudioWorkspaceOptionDto,
} from '@core/features/media-studio/api/model';
import { cn } from '@core/primitives/styling/browser/cn';
import { clampPct, formatGb, isDownloadActive, isEngineReady } from './studio-helpers';

export type GalleryFilter = 'all' | 'image' | 'video';

export interface StudioToolbarProps {
  status: MediaStudioStatusDto | null;
  selectedWorkspace: string | undefined;
  busyAction: string | null;
  filter: GalleryFilter;
  counts: { all: number; image: number; video: number };
  onChangeFilter: (filter: GalleryFilter) => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onSpawnDedicatedG4: () => void;
  onBootstrap: () => void;
  onStopServer: () => void;
  onToggleAi: (action: 'pause' | 'resume') => void;
  onRefresh: () => void;
  onOpenComfyUi: (url: string) => void;
  onOpenModels: () => void;
}

function gbFromMb(mb: number | null | undefined): number | null {
  return mb !== null && mb !== undefined && mb >= 0 ? mb / 1024 : null;
}

function machineLabel(ws: MediaStudioWorkspaceOptionDto | null): string {
  if (!ws) return 'Makine yok';
  const gpu = ws.gpuShort || ws.gpuName || ws.label;
  const total = gbFromMb(ws.vramTotalMb);
  return total ? `${gpu} · ${Math.round(total)} GB` : gpu;
}

function Meter({
  label,
  value,
  pct,
  tone,
}: {
  label: string;
  value: string;
  pct: number | null;
  tone: 'ok' | 'warn' | 'bad';
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-foreground-muted">{label}</span>
        <span className="text-foreground tabular-nums">{value}</span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-foreground/[0.08]">
        <div
          className={cn(
            'h-full rounded-full transition-[width] duration-500',
            tone === 'bad'
              ? 'bg-foreground-destructive'
              : tone === 'warn'
                ? 'bg-foreground-warning'
                : 'bg-foreground'
          )}
          style={{ width: `${pct ?? 0}%` }}
        />
      </div>
    </div>
  );
}

export function StudioToolbar({
  status,
  selectedWorkspace,
  busyAction,
  filter,
  counts,
  onChangeFilter,
  onSelectWorkspace,
  onSpawnDedicatedG4,
  onBootstrap,
  onStopServer,
  onToggleAi,
  onRefresh,
  onOpenComfyUi,
  onOpenModels,
}: StudioToolbarProps) {
  const [machineOpen, setMachineOpen] = useState(false);

  const workspaces = status?.workspaces ?? [];
  const activeWorkspace =
    workspaces.find((ws) => ws.id === (selectedWorkspace ?? status?.workspaceId)) ??
    workspaces.find((ws) => ws.active) ??
    workspaces[0] ??
    null;

  const ready = isEngineReady(status);
  const booting = status?.phase === 'bootstrapping' || busyAction === 'bootstrap';
  const failed = status?.phase === 'error';

  const stateLabel = !status
    ? 'Bağlanıyor'
    : booting
      ? 'Hazırlanıyor'
      : ready
        ? 'Hazır'
        : failed
          ? 'Sorun var'
          : 'Kapalı';
  const dotClass = !status
    ? 'bg-foreground-passive'
    : booting
      ? 'bg-foreground-info animate-pulse'
      : ready
        ? 'bg-foreground-success'
        : failed
          ? 'bg-foreground-destructive'
          : 'bg-foreground-passive';

  const vramTotal = gbFromMb(status?.vramTotalMb);
  const vramUsed = gbFromMb(status?.vramUsedMb);
  const vramPct = vramTotal && vramUsed !== null ? clampPct((vramUsed / vramTotal) * 100) : null;
  const diskFree = status?.diskFreeGb ?? null;
  const diskTotal = status?.diskTotalGb ?? null;
  const diskPct =
    diskFree !== null && diskTotal ? clampPct(((diskTotal - diskFree) / diskTotal) * 100) : null;

  const canResumeAi = Boolean(
    status && !status.aiRunningOnTarget && activeWorkspace?.isMain && activeWorkspace.active
  );

  const download = status?.activeDownload ?? null;
  const downloading = isDownloadActive(download);
  const downloadPct = clampPct(download?.progressPct);

  const filters: Array<{ id: GalleryFilter; label: string; count: number }> = [
    { id: 'all', label: 'Tümü', count: counts.all },
    { id: 'image', label: 'Görseller', count: counts.image },
    { id: 'video', label: 'Videolar', count: counts.video },
  ];

  return (
    <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
      <div className="flex min-w-0 items-center gap-1">
        {filters.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => onChangeFilter(item.id)}
            className={cn(
              'inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs transition-colors',
              filter === item.id
                ? 'bg-foreground/[0.07] font-medium text-foreground'
                : 'text-foreground-muted hover:text-foreground'
            )}
          >
            {item.label}
            {item.count > 0 ? (
              <span className="text-foreground-passive tabular-nums">{item.count}</span>
            ) : null}
          </button>
        ))}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button size="xs" variant="ghost" onClick={onOpenModels} title="Modelleri yönet">
          {downloading ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Package className="size-3.5" />
          )}
          <span>
            Modeller
            {downloading && downloadPct !== null ? (
              <span className="ml-1 text-foreground-muted tabular-nums">%{downloadPct}</span>
            ) : null}
          </span>
        </Button>

        <Popover.Root open={machineOpen} onOpenChange={setMachineOpen}>
          <Popover.Trigger
            render={
              <button
                type="button"
                className="inline-flex h-7 items-center gap-2 rounded-lg border border-border px-2.5 text-xs text-foreground transition-colors hover:border-border-1 hover:bg-foreground/[0.04] data-[popup-open]:bg-foreground/[0.06]"
                title="Stüdyo makinesi"
              >
                <span className={cn('size-1.5 shrink-0 rounded-full', dotClass)} />
                <span className="font-medium">{stateLabel}</span>
                {activeWorkspace ? (
                  <span className="hidden text-foreground-muted sm:inline">
                    {machineLabel(activeWorkspace)}
                  </span>
                ) : null}
                <ChevronDown className="size-3 text-foreground-muted" />
              </button>
            }
          />
          <Popover.Content align="end" className="w-[340px] p-0">
            <div className="flex items-center justify-between gap-2 px-4 pt-3.5 pb-2">
              <div>
                <div className="text-[13px] font-medium text-foreground">Stüdyo makinesi</div>
                <div className="text-xs text-foreground-muted">
                  {status?.stageLabel && (booting || failed)
                    ? status.stageLabel
                    : ready
                      ? 'Üretime hazır'
                      : 'Üretim motoru kapalı'}
                </div>
              </div>
              <Button
                size="xs"
                variant="ghost"
                icon
                disabled={busyAction === 'refresh'}
                onClick={onRefresh}
                title="Yenile"
                aria-label="Yenile"
              >
                <RefreshCw className={cn('size-3.5', busyAction === 'refresh' && 'animate-spin')} />
              </Button>
            </div>

            {status?.error ? (
              <div className="mx-4 mb-2 flex items-start gap-2 rounded-lg bg-background-destructive px-2.5 py-2 text-xs text-foreground-destructive">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="leading-snug">{status.error}</span>
              </div>
            ) : null}

            {/* Makine seçimi */}
            <div className="px-2 pb-2">
              {workspaces.length === 0 ? (
                <p className="px-2 py-2 text-xs leading-snug text-foreground-muted">
                  Açık Colab makinesi yok. Stüdyoyu başlatınca otomatik açılır.
                </p>
              ) : (
                workspaces.map((ws) => {
                  const selected = ws.id === activeWorkspace?.id;
                  const used = gbFromMb(ws.vramUsedMb);
                  const total = gbFromMb(ws.vramTotalMb);
                  return (
                    <button
                      key={ws.id}
                      type="button"
                      onClick={() => onSelectWorkspace(ws.id)}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors',
                        selected ? 'bg-foreground/[0.06]' : 'hover:bg-foreground/[0.04]'
                      )}
                    >
                      <span className="flex size-3.5 shrink-0 items-center justify-center">
                        {selected ? <Check className="size-3.5" /> : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium text-foreground">
                          {ws.label}
                        </span>
                        <span className="block truncate text-[11px] text-foreground-muted">
                          {ws.gpuShort || ws.gpuName || 'GPU'}
                          {total ? ` · ${Math.round(used ?? 0)}/${Math.round(total)} GB dolu` : ''}
                          {ws.aiRunning ? ' · sohbet modeli açık' : ''}
                        </span>
                      </span>
                    </button>
                  );
                })
              )}
              <button
                type="button"
                disabled={busyAction === 'spawn' || booting}
                onClick={() => {
                  setMachineOpen(false);
                  onSpawnDedicatedG4();
                }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-xs text-foreground-muted transition-colors hover:bg-foreground/[0.04] hover:text-foreground disabled:opacity-50"
              >
                <span className="flex size-3.5 shrink-0 items-center justify-center">
                  {busyAction === 'spawn' ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Plus className="size-3.5" />
                  )}
                </span>
                <span>Ayrı bir G4 makinesi aç (sohbeti etkilemez)</span>
              </button>
            </div>

            {/* Kaynaklar */}
            {vramTotal !== null || diskFree !== null ? (
              <div className="space-y-2.5 border-t border-border px-4 py-3">
                {vramTotal !== null ? (
                  <Meter
                    label="Ekran kartı belleği"
                    value={`${Math.round(vramUsed ?? 0)} / ${Math.round(vramTotal)} GB`}
                    pct={vramPct}
                    tone={(vramPct ?? 0) >= 88 ? 'bad' : (vramPct ?? 0) >= 70 ? 'warn' : 'ok'}
                  />
                ) : null}
                {diskFree !== null ? (
                  <Meter
                    label="Disk"
                    value={`${formatGb(diskFree)} boş`}
                    pct={diskPct}
                    tone={diskFree < 12 ? 'bad' : diskFree < 25 ? 'warn' : 'ok'}
                  />
                ) : null}

                {status?.aiRunningOnTarget ? (
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <span className="text-xs leading-snug text-foreground-muted">
                      Sohbet modeli bu makinede açık
                    </span>
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={busyAction === 'toggleAi'}
                      onClick={() => onToggleAi('pause')}
                    >
                      {busyAction === 'toggleAi' ? (
                        <Loader2 className="size-3 animate-spin" />
                      ) : (
                        <Pause className="size-3" />
                      )}
                      <span>Duraklat</span>
                    </Button>
                  </div>
                ) : canResumeAi ? (
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <span className="text-xs leading-snug text-foreground-muted">
                      Sohbet modeli duraklatıldı
                    </span>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busyAction === 'toggleAi'}
                      onClick={() => onToggleAi('resume')}
                    >
                      {busyAction === 'toggleAi' ? (
                        <Loader2 className="size-3 animate-spin" />
                      ) : (
                        <Play className="size-3" />
                      )}
                      <span>Devam ettir</span>
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Motor */}
            <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2.5">
              {status?.comfyUrl ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => onOpenComfyUi(status.comfyUrl!)}
                  title="Gelişmiş: ComfyUI düğüm ekranını tarayıcıda aç"
                >
                  <ExternalLink className="size-3" />
                  <span>ComfyUI</span>
                </Button>
              ) : (
                <span />
              )}
              {ready ? (
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={busyAction === 'stop'}
                  onClick={onStopServer}
                >
                  {busyAction === 'stop' ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <Power className="size-3" />
                  )}
                  <span>Stüdyoyu kapat</span>
                </Button>
              ) : (
                <Button size="xs" variant="primary" disabled={booting} onClick={onBootstrap}>
                  {booting ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <Power className="size-3" />
                  )}
                  <span>{booting ? 'Hazırlanıyor…' : 'Stüdyoyu başlat'}</span>
                </Button>
              )}
            </div>
          </Popover.Content>
        </Popover.Root>
      </div>
    </div>
  );
}
