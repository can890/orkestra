import { Badge, Button, Popover, type BadgeTone } from '@orkestra/ui/react/primitives';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Cpu,
  ExternalLink,
  HardDrive,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Square,
} from 'lucide-react';
import { useState } from 'react';
import type {
  MediaStudioCatalogDto,
  MediaStudioStatusDto,
  MediaStudioWorkspaceOptionDto,
} from '@core/features/media-studio/api/model';
import { cn } from '@core/primitives/styling/browser/cn';
import { formatGb } from './studio-helpers';

export interface StudioHeaderProps {
  status: MediaStudioStatusDto | null;
  catalog: MediaStudioCatalogDto | null;
  selectedWorkspace: string | undefined;
  busyAction: string | null;
  onSelectWorkspace: (workspaceId: string) => void;
  onSpawnDedicatedG4: () => void;
  onBootstrap: () => void;
  onStopServer: () => void;
  onToggleAi: (action: 'pause' | 'resume') => void;
  onRefresh: () => void;
  onOpenComfyUi: (url: string) => void;
}

function phaseBadge(
  status: MediaStudioStatusDto | null,
  catalog: MediaStudioCatalogDto | null
): { tone: BadgeTone; label: string; spinning: boolean; dotColor: string } {
  if (!status) {
    return { tone: 'neutral', label: 'Bağlanıyor…', spinning: true, dotColor: 'bg-foreground-muted' };
  }
  switch (status.phase) {
    case 'ready':
      return {
        tone: 'success',
        label: `Hazır · ComfyUI ${status.comfyVersion ?? catalog?.comfyVersion ?? 'v0.48.0'}`,
        spinning: false,
        dotColor: 'bg-emerald-500',
      };
    case 'bootstrapping':
      return {
        tone: 'info',
        label: status.stageLabel || 'Kuruluyor…',
        spinning: true,
        dotColor: 'bg-sky-500',
      };
    case 'error':
      return {
        tone: 'error',
        label: 'Hata',
        spinning: false,
        dotColor: 'bg-red-500',
      };
    case 'stopped':
    default:
      return {
        tone: 'neutral',
        label: 'Kapalı',
        spinning: false,
        dotColor: 'bg-foreground-muted/60',
      };
  }
}

function workspaceSummary(ws: MediaStudioWorkspaceOptionDto): string {
  const gpu = ws.gpuShort || ws.gpuName || 'GPU';
  if (ws.vramTotalMb && ws.vramTotalMb > 0) {
    const used = ws.vramUsedMb ? Math.round(ws.vramUsedMb / 1024) : 0;
    const total = Math.round(ws.vramTotalMb / 1024);
    return `${gpu} · ${used}/${total} GB`;
  }
  return gpu;
}

export function StudioHeader({
  status,
  catalog,
  selectedWorkspace,
  busyAction,
  onSelectWorkspace,
  onSpawnDedicatedG4,
  onBootstrap,
  onStopServer,
  onToggleAi,
  onRefresh,
  onOpenComfyUi,
}: StudioHeaderProps) {
  const [wsOpen, setWsOpen] = useState(false);

  const badge = phaseBadge(status, catalog);
  const workspaces = status?.workspaces ?? [];
  const activeWorkspace =
    workspaces.find((ws) => ws.id === (selectedWorkspace ?? status?.workspaceId)) ??
    workspaces.find((ws) => ws.active) ??
    workspaces[0] ??
    null;

  const vramTotalGb =
    status?.vramTotalMb && status.vramTotalMb > 0 ? status.vramTotalMb / 1024 : null;
  const vramUsedGb =
    status?.vramUsedMb !== null && status?.vramUsedMb !== undefined
      ? status.vramUsedMb / 1024
      : null;
  const vramPct =
    vramTotalGb && vramUsedGb !== null
      ? Math.min(100, Math.max(0, Math.round((vramUsedGb / vramTotalGb) * 100)))
      : 0;
  const vramBarTone =
    vramPct >= 88 ? 'bg-red-500' : vramPct >= 70 ? 'bg-amber-500' : 'bg-emerald-500';

  const diskFreeGb = status?.diskFreeGb ?? null;
  const diskLow = diskFreeGb !== null && diskFreeGb < 25;
  const diskCritical = diskFreeGb !== null && diskFreeGb < 12;

  const isBootstrapping = status?.phase === 'bootstrapping' || busyAction === 'bootstrap';
  const isRunning = status?.phase === 'ready' || Boolean(status?.comfyRunning);
  const isStopping = busyAction === 'stop';
  const isTogglingAi = busyAction === 'toggleAi';
  const isSpawning = busyAction === 'spawn';
  const canResumeAi = Boolean(
    status && !status.aiRunningOnTarget && activeWorkspace?.isMain && activeWorkspace.active
  );

  return (
    <header className="shrink-0 border-b border-border bg-surface/60">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
        {/* Sol grup: motor durumu + çalışma alanı seçici */}
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            tone={badge.tone}
            variant="soft"
            className="gap-1.5 px-2 py-0.5 text-xs font-medium"
            title={status?.error ?? status?.stageLabel ?? undefined}
          >
            {badge.spinning ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <span className={cn('size-1.5 rounded-full', badge.dotColor)} />
            )}
            <span>{badge.label}</span>
          </Badge>

          <Popover.Root open={wsOpen} onOpenChange={setWsOpen}>
            <Popover.Trigger
              render={
                <Button variant="secondary" size="xs" className="gap-1.5 text-foreground">
                  <Cpu className="size-3 text-foreground-muted" />
                  <span className="max-w-[180px] truncate">
                    {activeWorkspace ? activeWorkspace.label : 'Colab Makinesi Seç'}
                  </span>
                  <ChevronDown className="size-3 text-foreground-muted" />
                </Button>
              }
            />
            <Popover.Content align="start" className="w-72 p-1.5">
              <div className="px-2 py-1 text-[11px] font-medium text-foreground-muted">
                Colab GPU Çalışma Alanları
              </div>
              {workspaces.length === 0 ? (
                <div className="px-2 py-3 text-xs text-foreground-muted">
                  Aktif Colab makinesi bulunamadı. Stüdyoyu başlattığınızda otomatik açılır.
                </div>
              ) : (
                <div className="space-y-0.5">
                  {workspaces.map((ws) => {
                    const isSelected = ws.id === activeWorkspace?.id;
                    return (
                      <button
                        key={ws.id}
                        type="button"
                        onClick={() => {
                          onSelectWorkspace(ws.id);
                          setWsOpen(false);
                        }}
                        className={cn(
                          'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                          isSelected
                            ? 'bg-background-secondary text-foreground'
                            : 'text-foreground-muted hover:bg-background-secondary/70 hover:text-foreground'
                        )}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-foreground">{ws.label}</span>
                            {ws.aiRunning ? (
                              <Badge tone="warning" variant="soft" className="px-1 py-0 text-[10px]">
                                AI açık
                              </Badge>
                            ) : null}
                          </div>
                          <div className="truncate text-[11px] text-foreground-muted">
                            {workspaceSummary(ws)}
                          </div>
                        </div>
                        {isSelected ? <Check className="size-3.5 shrink-0 text-foreground" /> : null}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="my-1.5 border-t border-border" />

              <button
                type="button"
                disabled={isSpawning || isBootstrapping}
                onClick={() => {
                  setWsOpen(false);
                  onSpawnDedicatedG4();
                }}
                className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-background-secondary disabled:opacity-50"
              >
                {isSpawning ? (
                  <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-foreground-muted" />
                ) : (
                  <Plus className="mt-0.5 size-3.5 shrink-0 text-foreground-muted" />
                )}
                <div className="min-w-0">
                  <div className="font-medium">+ Temiz G4 Aç</div>
                  <div className="text-[11px] text-foreground-muted">
                    Sohbet AI'dan bağımsız 96 GB GPU makinesi
                  </div>
                </div>
              </button>
            </Popover.Content>
          </Popover.Root>
        </div>

        {/* Orta grup: canlı VRAM ve Disk göstergeleri */}
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {vramTotalGb !== null ? (
            <div className="flex items-center gap-2 rounded-md border border-border bg-background/60 px-2.5 py-1">
              <span className="text-[11px] font-medium text-foreground-muted">VRAM</span>
              <div className="h-1.5 w-16 overflow-hidden rounded-full bg-background-secondary">
                <div
                  className={cn('h-full rounded-full transition-all duration-300', vramBarTone)}
                  style={{ width: `${vramPct}%` }}
                />
              </div>
              <span className="tabular-nums text-[11px] text-foreground">
                {vramUsedGb !== null ? Math.round(vramUsedGb) : 0}/{Math.round(vramTotalGb)} GB
              </span>
            </div>
          ) : null}

          {diskFreeGb !== null ? (
            <div
              className={cn(
                'flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px]',
                diskCritical
                  ? 'border-red-500/40 bg-red-500/10 text-red-400'
                  : diskLow
                    ? 'border-amber-500/40 bg-amber-500/10 text-amber-400'
                    : 'border-border bg-background/60 text-foreground-muted'
              )}
            >
              <HardDrive className="size-3 shrink-0" />
              <span className="tabular-nums">{formatGb(diskFreeGb)} boş</span>
            </div>
          ) : null}
        </div>

        {/* Sağ grup: AI duraklatma, ComfyUI ve motor kontrolü */}
        <div className="flex flex-wrap items-center gap-1.5">
          {status?.aiRunningOnTarget ? (
            <Button
              size="xs"
              variant="secondary"
              tone="warning"
              disabled={isTogglingAi}
              onClick={() => onToggleAi('pause')}
              title="Ana makinedeki sohbet modelini geçici durdurup tam GPU belleğini açar"
            >
              {isTogglingAi ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Pause className="size-3" />
              )}
              <span>Sohbet AI'yi Duraklat (96 GB Aç)</span>
            </Button>
          ) : canResumeAi ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={isTogglingAi}
              onClick={() => onToggleAi('resume')}
              title="Ana makinedeki sohbet modelini yeniden başlatır"
            >
              {isTogglingAi ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Play className="size-3" />
              )}
              <span>Sohbet AI'yi Devam Ettir</span>
            </Button>
          ) : null}

          {status?.comfyUrl ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => onOpenComfyUi(status.comfyUrl!)}
              title="ComfyUI düğüm arayüzünü tarayıcıda aç"
            >
              <ExternalLink className="size-3" />
              <span>ComfyUI Düğüm Arayüzü</span>
            </Button>
          ) : null}

          {isRunning ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={isStopping}
              onClick={onStopServer}
            >
              {isStopping ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Square className="size-3" />
              )}
              <span>Motoru Durdur</span>
            </Button>
          ) : (
            <Button
              size="xs"
              variant="primary"
              disabled={isBootstrapping}
              onClick={onBootstrap}
            >
              {isBootstrapping ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Play className="size-3" />
              )}
              <span>{isBootstrapping ? 'Başlatılıyor…' : 'Stüdyoyu Başlat'}</span>
            </Button>
          )}

          <Button
            size="xs"
            variant="ghost"
            icon
            disabled={busyAction === 'refresh'}
            onClick={onRefresh}
            aria-label="Durumu yenile"
            title="Durumu yenile"
          >
            <RefreshCw className={cn('size-3.5', busyAction === 'refresh' && 'animate-spin')} />
          </Button>
        </div>
      </div>

      {status?.error ? (
        <div className="flex items-center gap-2 border-t border-red-500/20 bg-red-500/10 px-4 py-1.5 text-xs text-red-400">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span className="truncate">{status.error}</span>
        </div>
      ) : null}
    </header>
  );
}
