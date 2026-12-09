import { Button, Popover } from '@orkestra/ui/react/primitives';
import {
  ArrowLeftRight,
  Cpu,
  Loader2,
  Pause,
  Play,
  Power,
  RefreshCw,
  Sparkles,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getAgentsClient } from '@core/features/agents/api/browser/client';
import type {
  ColabHardwareInfoDto,
  ColabQwenStatusDto,
  ColabQwenVariantDto,
} from '@core/features/agents/api/contract';

type PendingColabAction = 'start' | 'compute_start' | 'stop' | 'ai_stop' | 'ai_start' | 'config';

function isBusyPhase(phase: ColabQwenStatusDto['phase']): boolean {
  return (
    phase === 'starting_vm' ||
    phase === 'uploading_engine' ||
    phase === 'downloading_model' ||
    phase === 'starting_server' ||
    phase === 'opening_tunnel'
  );
}

function formatGpuVramLine(hardware: ColabHardwareInfoDto | null | undefined): string | null {
  if (!hardware) return null;
  const gpuLabel = hardware.gpuName || hardware.gpuShort;
  let vramPart: string | null = null;
  if (hardware.vramTotalMb !== null && hardware.vramTotalMb > 0) {
    const totalGb = Math.round(hardware.vramTotalMb / 1024);
    const usedGb = hardware.vramUsedMb !== null ? Math.round(hardware.vramUsedMb / 1024) : 0;
    vramPart = `${usedGb}/${totalGb} GB`;
  }
  const combined = [gpuLabel, vramPart].filter(Boolean).join(' · ');
  return combined || null;
}

function formatCpuRamLine(hardware: ColabHardwareInfoDto | null | undefined): string | null {
  if (!hardware) return null;
  const cpuPart = hardware.cpuCores !== null ? `${hardware.cpuCores} çekirdek` : null;
  const ramPart = hardware.ramGb !== null ? `${Math.round(hardware.ramGb)} GB` : null;
  const combined = [cpuPart, ramPart].filter(Boolean).join(' · ');
  return combined || null;
}

function formatCountdownLabel(seconds: number | null | undefined, prefix: string): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return null;
  const mins = Math.max(0, Math.ceil(seconds / 60));
  return `${prefix}: ${mins} dk`;
}

export function ColabQwenControlBar({ providerId }: { providerId: string | null | undefined }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ColabQwenStatusDto | null>(null);
  const [selectedVariant, setSelectedVariant] = useState<ColabQwenVariantDto>('original');
  const [pendingAction, setPendingAction] = useState<PendingColabAction | null>(null);
  const lastServerVariantRef = useRef<ColabQwenVariantDto | null>(null);
  const userPinnedVariantRef = useRef(false);

  const isQwenColabChat = providerId === 'qwen-colab';

  const applyServerStatus = useCallback((next: ColabQwenStatusDto) => {
    setStatus(next);
    const nextVariant: ColabQwenVariantDto =
      next.variant === 'uncensored' ? 'uncensored' : 'original';
    const shouldSyncVariant =
      next.phase === 'running' ||
      next.phase === 'compute_only' ||
      next.activeSession ||
      isBusyPhase(next.phase);

    if (!shouldSyncVariant) {
      return;
    }

    const prevServerVariant = lastServerVariantRef.current;
    lastServerVariantRef.current = nextVariant;

    const aiIsRunning =
      next.aiStatus === 'running' || (next.phase === 'running' && next.aiStatus !== 'stopped');
    const serverVariantChanged = prevServerVariant !== null && prevServerVariant !== nextVariant;

    if (
      serverVariantChanged ||
      (!userPinnedVariantRef.current && (aiIsRunning || prevServerVariant === null))
    ) {
      userPinnedVariantRef.current = false;
      setSelectedVariant(nextVariant);
    }
  }, []);

  const handleSelectVariant = useCallback((variant: ColabQwenVariantDto) => {
    userPinnedVariantRef.current = true;
    setSelectedVariant(variant);
  }, []);

  const fetchStatus = useCallback(
    async (refresh = false) => {
      try {
        const client = await getAgentsClient();
        const next = await client.colabQwenStatus(refresh ? { refresh: true } : undefined);
        applyServerStatus(next);
      } catch {
        // Ağ/bağlantı hatasında sessizce mevcut durumu koru.
      }
    },
    [applyServerStatus]
  );

  const phase = status?.phase;
  const aiStatus = status?.aiStatus;
  const activeSession = status?.activeSession ?? false;
  const isColabActive = Boolean(
    status &&
    (activeSession ||
      phase === 'running' ||
      phase === 'compute_only' ||
      (phase !== undefined && isBusyPhase(phase)) ||
      phase === 'stopping')
  );

  useEffect(() => {
    void fetchStatus(isQwenColabChat);
  }, [fetchStatus, isQwenColabChat]);

  useEffect(() => {
    const fastPoll =
      (phase !== undefined && isBusyPhase(phase)) ||
      phase === 'stopping' ||
      aiStatus === 'starting' ||
      aiStatus === 'stopping';
    const intervalMs = fastPoll ? 2000 : open || isColabActive ? 5000 : 15000;
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [aiStatus, fetchStatus, isColabActive, open, phase]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen);
      if (nextOpen) {
        void fetchStatus(true);
      }
    },
    [fetchStatus]
  );

  const handleStart = useCallback(
    async (variant: ColabQwenVariantDto) => {
      setSelectedVariant(variant);
      setPendingAction('start');
      try {
        const client = await getAgentsClient();
        const next = await client.colabQwenStart({ variant });
        userPinnedVariantRef.current = false;
        applyServerStatus(next);
      } catch (error) {
        console.warn('[ColabQwenControlBar] colabQwenStart failed:', error);
        void fetchStatus(true);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus, fetchStatus]
  );

  const handleComputeStart = useCallback(async () => {
    setPendingAction('compute_start');
    try {
      const client = await getAgentsClient();
      const next = await client.colabComputeStart(undefined);
      applyServerStatus(next);
    } catch (error) {
      console.warn('[ColabQwenControlBar] colabComputeStart failed:', error);
      void fetchStatus(true);
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus, fetchStatus]);

  const handleStop = useCallback(async () => {
    setPendingAction('stop');
    try {
      const client = await getAgentsClient();
      const next = await client.colabQwenStop();
      applyServerStatus(next);
    } catch (error) {
      console.warn('[ColabQwenControlBar] colabQwenStop failed:', error);
      void fetchStatus(true);
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus, fetchStatus]);

  const handleAiStop = useCallback(async () => {
    setPendingAction('ai_stop');
    try {
      const client = await getAgentsClient();
      const next = await client.colabAiStop();
      applyServerStatus(next);
    } catch (error) {
      console.warn('[ColabQwenControlBar] colabAiStop failed:', error);
      void fetchStatus(true);
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus, fetchStatus]);

  const handleAiStart = useCallback(
    async (variant: ColabQwenVariantDto) => {
      setSelectedVariant(variant);
      setPendingAction('ai_start');
      try {
        const client = await getAgentsClient();
        const next = await client.colabAiStart({ variant });
        userPinnedVariantRef.current = false;
        applyServerStatus(next);
      } catch (error) {
        console.warn('[ColabQwenControlBar] colabAiStart failed:', error);
        void fetchStatus(true);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus, fetchStatus]
  );

  const handleToggleAutoOffload = useCallback(async () => {
    if (!status) return;
    setPendingAction('config');
    try {
      const client = await getAgentsClient();
      const next = await client.colabComputeConfig({
        autoOffloadEnabled: !status.autoOffloadEnabled,
      });
      applyServerStatus(next);
    } catch (error) {
      console.warn('[ColabQwenControlBar] colabComputeConfig failed:', error);
      void fetchStatus(true);
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus, fetchStatus, status]);

  const busy = status ? isBusyPhase(status.phase) : false;
  const stopping = status?.phase === 'stopping';
  const aiStarting = status?.aiStatus === 'starting';
  const aiStopping = status?.aiStatus === 'stopping';
  const vmActive = Boolean(
    status &&
    (status.activeSession || status.phase === 'running' || status.phase === 'compute_only')
  );
  const computeOnly = Boolean(
    status && (status.phase === 'compute_only' || (vmActive && status.aiStatus === 'stopped'))
  );
  const aiRunning = Boolean(
    status &&
    (status.aiStatus === 'running' || (status.phase === 'running' && status.aiStatus !== 'stopped'))
  );
  const hasError = status?.phase === 'error';
  const isTransitioning = busy || stopping || aiStarting || aiStopping || pendingAction !== null;

  const gpuShort = status?.hardware?.gpuShort || null;
  const currentVariant: ColabQwenVariantDto =
    status?.variant === 'uncensored' ? 'uncensored' : 'original';
  const otherVariant: ColabQwenVariantDto =
    currentVariant === 'uncensored' ? 'original' : 'uncensored';
  const variantLabel = currentVariant === 'uncensored' ? 'Sansürsüz' : 'Orijinal';

  const balanceLabel =
    status && status.balanceUnits !== null ? `${Math.round(status.balanceUnits)} birim` : null;
  const rateLabel =
    vmActive && status && status.usageRatePerHour !== null && status.usageRatePerHour > 0
      ? `${status.usageRatePerHour.toFixed(1)}/sa`
      : null;
  const balanceAndRate = [balanceLabel, rateLabel].filter(Boolean).join(' · ');

  const gpuVramLine = vmActive ? formatGpuVramLine(status?.hardware) : null;
  const cpuRamLine = vmActive ? formatCpuRamLine(status?.hardware) : null;
  const countdownLabel = vmActive
    ? computeOnly
      ? formatCountdownLabel(status?.computeIdleRemainingSec, 'Kapanışa')
      : aiRunning
        ? formatCountdownLabel(status?.aiIdleRemainingSec, 'AI')
        : null
    : null;
  const activeJobsCount = vmActive && status ? status.activeComputeJobs : 0;
  const computeTimeoutMins = status?.computeIdleTimeoutMinutes ?? 30;
  const aiTimeoutMins = status?.aiIdleTimeoutMinutes ?? 60;

  const triggerLabel = isTransitioning
    ? 'Colab…'
    : vmActive
      ? `Colab${gpuShort ? ` ${gpuShort}` : ''}${aiRunning ? ' · AI' : ''}`
      : 'Colab';

  const headerTitle = isTransitioning
    ? status?.stageLabel ||
      (aiStarting
        ? 'AI başlatılıyor…'
        : aiStopping
          ? 'AI durduruluyor…'
          : stopping
            ? 'Colab kapatılıyor…'
            : 'Colab hazırlanıyor…')
    : vmActive && computeOnly
      ? `Colab${gpuShort ? ` ${gpuShort}` : ''} · Saf İşlem Gücü`
      : vmActive && aiRunning
        ? `Colab${gpuShort ? ` ${gpuShort}` : ''} · AI Aktif`
        : vmActive
          ? `Colab${gpuShort ? ` ${gpuShort}` : ''} · Aktif`
          : hasError
            ? 'Colab Hatası'
            : 'Colab Kapalı';

  const tooltipSummary = [
    headerTitle,
    gpuVramLine,
    vmActive ? (aiRunning ? `Qwen 4: ${variantLabel}` : 'AI kapalı · VRAM boş') : null,
    countdownLabel,
    balanceAndRate || null,
  ]
    .filter(Boolean)
    .join(' · ');

  const triggerClassName = isTransitioning
    ? 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md border border-sky-500/35 bg-sky-500/12 px-2 text-[11px] font-medium whitespace-nowrap text-sky-700 transition-colors hover:bg-sky-500/20 emdark:border-sky-400/25 emdark:text-sky-300'
    : vmActive
      ? 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/12 px-2 text-[11px] font-medium whitespace-nowrap text-emerald-700 transition-colors hover:bg-emerald-500/20 emdark:border-emerald-400/30 emdark:text-emerald-200'
      : hasError
        ? 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[11px] font-medium whitespace-nowrap text-rose-700 transition-colors hover:bg-rose-500/12 emdark:text-rose-300'
        : 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[11px] font-medium whitespace-nowrap text-foreground-passive transition-colors hover:bg-foreground/[0.08] hover:text-foreground';

  const aiBadge = aiStarting
    ? {
        label: 'Başlatılıyor…',
        className: 'border-sky-500/35 bg-sky-500/15 text-sky-700 emdark:border-sky-400/30 emdark:text-sky-200',
      }
    : aiStopping
      ? {
          label: 'Durduruluyor…',
          className:
            'border-amber-500/35 bg-amber-500/15 text-amber-800 emdark:border-amber-400/30 emdark:text-amber-200',
        }
      : aiRunning
        ? {
            label: `Aktif · ${variantLabel}`,
            className:
              'border-emerald-500/35 bg-emerald-500/15 text-emerald-700 emdark:border-emerald-400/30 emdark:text-emerald-200',
          }
        : status?.aiStatus === 'error'
          ? {
              label: 'Hata',
              className:
                'border-rose-500/35 bg-rose-500/15 text-rose-700 emdark:border-rose-400/30 emdark:text-rose-200',
            }
          : {
              label: 'Kapalı · VRAM boş',
              className: 'border-foreground/10 bg-foreground/[0.05] text-foreground-muted',
            };

  const hasVariantDiff = aiRunning && selectedVariant !== currentVariant;

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger
        render={
          <button
            type="button"
            className={triggerClassName}
            aria-label={`Google Colab durumu: ${headerTitle}`}
            title={tooltipSummary || 'Google Colab kontrolü'}
          >
            {isTransitioning ? (
              <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
            ) : vmActive ? (
              <span
                className="size-1.5 shrink-0 rounded-full bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.7)] emdark:bg-emerald-400"
                aria-hidden="true"
              />
            ) : hasError ? (
              <span
                className="size-1.5 shrink-0 rounded-full bg-rose-500 emdark:bg-rose-400"
                aria-hidden="true"
              />
            ) : (
              <Cpu className="size-3.5 shrink-0" aria-hidden="true" />
            )}
            <span>{triggerLabel}</span>
          </button>
        }
      />

      <Popover.Content
        side="top"
        align="end"
        className="flex w-[330px] max-w-[90vw] flex-col gap-2.5 p-3 text-xs"
      >
        {/* Başlık ve bakiye/hız rozeti */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 font-semibold text-foreground">
            {isTransitioning ? (
              <Loader2
                className="size-3.5 shrink-0 animate-spin text-sky-600 emdark:text-sky-400"
                aria-hidden="true"
              />
            ) : vmActive ? (
              <span
                className="size-2 shrink-0 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.65)] emdark:bg-emerald-400"
                aria-hidden="true"
              />
            ) : hasError ? (
              <span
                className="size-2 shrink-0 rounded-full bg-rose-500 emdark:bg-rose-400"
                aria-hidden="true"
              />
            ) : (
              <span
                className="size-2 shrink-0 rounded-full bg-foreground/30"
                aria-hidden="true"
              />
            )}
            <span className="truncate">{headerTitle}</span>
          </div>

          {balanceAndRate && (
            <span className="shrink-0 rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-[10.5px] text-foreground-muted tabular-nums">
              {balanceAndRate}
            </span>
          )}
        </div>

        {/* Hata mesajı */}
        {hasError && (status?.error || status?.stageLabel) && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-700 emdark:border-rose-400/25 emdark:text-rose-200">
            {status?.error || status?.stageLabel}
          </div>
        )}

        {/* Otomatik kapanma bildirimi */}
        {!vmActive && !busy && !stopping && status?.autoStopNotice && (
          <div className="rounded-lg border border-sky-500/25 bg-sky-500/10 px-2.5 py-1.5 text-[11px] text-sky-700 emdark:border-sky-400/20 emdark:text-sky-200">
            {status.autoStopNotice}
          </div>
        )}

        {/* Canlı telemetri (makine açıkken) */}
        {vmActive && (gpuVramLine || cpuRamLine || countdownLabel || activeJobsCount > 0) && (
          <div className="flex flex-col gap-1.5 rounded-lg border border-foreground/10 bg-foreground/[0.04] px-2.5 py-2">
            {(gpuVramLine || cpuRamLine) && (
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px]">
                {gpuVramLine && (
                  <span className="font-medium text-foreground/90 tabular-nums">{gpuVramLine}</span>
                )}
                {cpuRamLine && (
                  <span className="text-foreground-muted tabular-nums">{cpuRamLine}</span>
                )}
              </div>
            )}
            {(countdownLabel || activeJobsCount > 0) && (
              <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                {countdownLabel ? (
                  <span className="text-foreground-muted tabular-nums">{countdownLabel}</span>
                ) : (
                  <span />
                )}
                {activeJobsCount > 0 && (
                  <span className="rounded-md border border-sky-500/30 bg-sky-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-sky-700 tabular-nums emdark:border-sky-400/25 emdark:text-sky-200">
                    {activeJobsCount} aktif iş
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {/* MEŞGUL / GEÇİŞ DURUMU */}
        {busy || stopping ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2 rounded-lg border border-sky-500/25 bg-sky-500/10 px-2.5 py-2 text-[11px] text-sky-700 emdark:border-sky-400/20 emdark:text-sky-200">
              <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
              <span className="truncate">
                {status?.stageLabel ||
                  (stopping ? 'Makine kapatılıyor…' : 'Colab makinesi hazırlanıyor…')}
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={stopping || pendingAction === 'stop'}
              onClick={() => void handleStop()}
              className="h-7 w-full justify-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-[11px] font-medium text-rose-700 hover:bg-rose-500/20 hover:text-rose-800 emdark:border-rose-400/25 emdark:text-rose-200 emdark:hover:text-rose-100"
            >
              <Power className="size-3.5" aria-hidden="true" />
              İptal Et / Kapat
            </Button>
          </div>
        ) : !vmActive ? (
          /* KAPALI DURUM */
          <div className="flex flex-col gap-2">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={pendingAction !== null}
              onClick={() => void handleComputeStart()}
              className="h-8 w-full justify-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/15 text-[11.5px] font-semibold text-emerald-700 hover:bg-emerald-500/25 hover:text-emerald-800 emdark:border-emerald-400/30 emdark:text-emerald-200 emdark:hover:text-emerald-100"
            >
              {pendingAction === 'compute_start' ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Cpu className="size-3.5" aria-hidden="true" />
              )}
              Colab Aç (İşlem Gücü)
            </Button>

            <div className="flex items-center justify-between gap-2 rounded-lg border border-foreground/10 bg-foreground/[0.04] p-1.5">
              <div className="flex items-center rounded-md border border-foreground/10 bg-foreground/[0.05] p-0.5 text-[11px]">
                <button
                  type="button"
                  disabled={pendingAction !== null}
                  onClick={() => handleSelectVariant('original')}
                  className={`cursor-pointer rounded px-2 py-0.5 transition ${
                    selectedVariant === 'original'
                      ? 'bg-background font-medium text-foreground shadow-xs emdark:bg-foreground/15'
                      : 'text-foreground-muted hover:text-foreground'
                  }`}
                >
                  Orijinal
                </button>
                <button
                  type="button"
                  disabled={pendingAction !== null}
                  onClick={() => handleSelectVariant('uncensored')}
                  className={`cursor-pointer rounded px-2 py-0.5 transition ${
                    selectedVariant === 'uncensored'
                      ? 'bg-emerald-500/15 font-medium text-emerald-700 shadow-xs emdark:bg-emerald-500/25 emdark:text-emerald-200'
                      : 'text-foreground-muted hover:text-foreground'
                  }`}
                >
                  Sansürsüz
                </button>
              </div>

              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={pendingAction !== null}
                onClick={() => void handleStart(selectedVariant)}
                className="h-6.5 shrink-0 gap-1 rounded-md border border-foreground/15 bg-foreground/[0.06] px-2 text-[11px] font-medium text-foreground hover:bg-foreground/[0.12]"
              >
                {pendingAction === 'start' ? (
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                ) : hasError ? (
                  <RefreshCw className="size-3" aria-hidden="true" />
                ) : (
                  <Play className="size-3" aria-hidden="true" />
                )}
                {hasError ? 'Tekrar Dene' : 'Colab + AI Aç'}
              </Button>
            </div>

            <div className="text-center text-[10.5px] text-foreground-muted">
              Otomatik kapanma: {computeTimeoutMins} dk işlem · {aiTimeoutMins} dk AI
            </div>
          </div>
        ) : (
          /* AKTİF DURUM */
          <div className="flex flex-col gap-2">
            {/* Yapay Zekâ (Qwen 4) kartı */}
            <div className="flex flex-col gap-2 rounded-lg border border-foreground/10 bg-foreground/[0.04] p-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <Sparkles
                    className="size-3.5 text-emerald-600 emdark:text-emerald-300"
                    aria-hidden="true"
                  />
                  <span>Yapay Zekâ (Qwen 4)</span>
                </div>
                <span
                  className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${aiBadge.className}`}
                >
                  {aiBadge.label}
                </span>
              </div>

              {/* Orijinal / Sansürsüz seçici */}
              <div className="grid grid-cols-2 rounded-md border border-foreground/10 bg-foreground/[0.05] p-0.5 text-[11px]">
                <button
                  type="button"
                  disabled={aiStarting || aiStopping || pendingAction !== null}
                  onClick={() => handleSelectVariant('original')}
                  className={`cursor-pointer rounded py-1 text-center transition disabled:cursor-default disabled:opacity-50 ${
                    selectedVariant === 'original'
                      ? 'bg-background font-medium text-foreground shadow-xs emdark:bg-foreground/15'
                      : 'text-foreground-muted hover:text-foreground'
                  }`}
                >
                  Orijinal
                </button>
                <button
                  type="button"
                  disabled={aiStarting || aiStopping || pendingAction !== null}
                  onClick={() => handleSelectVariant('uncensored')}
                  className={`cursor-pointer rounded py-1 text-center transition disabled:cursor-default disabled:opacity-50 ${
                    selectedVariant === 'uncensored'
                      ? 'bg-emerald-500/15 font-medium text-emerald-700 shadow-xs emdark:bg-emerald-500/25 emdark:text-emerald-200'
                      : 'text-foreground-muted hover:text-foreground'
                  }`}
                >
                  Sansürsüz
                </button>
              </div>

              {/* AI eylem düğmeleri */}
              {aiStarting || aiStopping ? (
                <div className="flex items-center justify-center gap-1.5 rounded-md border border-sky-500/25 bg-sky-500/10 py-1.5 text-[11px] text-sky-700 emdark:border-sky-400/20 emdark:text-sky-200">
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  <span>{aiStarting ? 'Qwen 4 başlatılıyor…' : 'Qwen 4 durduruluyor…'}</span>
                </div>
              ) : aiRunning ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={pendingAction !== null}
                    onClick={() => void handleAiStop()}
                    title="Makineyi kapatmadan Qwen 4 sunucusunu durdur ve VRAM'i serbest bırak"
                    className="h-7 flex-1 justify-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/12 text-[11px] font-medium text-amber-800 hover:bg-amber-500/20 hover:text-amber-900 emdark:border-amber-400/25 emdark:text-amber-200 emdark:hover:text-amber-100"
                  >
                    <Pause className="size-3" aria-hidden="true" />
                    AI&apos;ı Durdur
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={pendingAction !== null}
                    onClick={() =>
                      void handleAiStart(hasVariantDiff ? selectedVariant : otherVariant)
                    }
                    title="Makineyi kapatmadan diğer Qwen 4 sürümüne geç"
                    className="h-7 flex-1 justify-center gap-1 rounded-md border border-foreground/15 bg-foreground/[0.06] text-[11px] font-medium text-foreground hover:bg-foreground/[0.12]"
                  >
                    <ArrowLeftRight className="size-3" aria-hidden="true" />
                    {hasVariantDiff
                      ? 'Sürüme Geç'
                      : otherVariant === 'uncensored'
                        ? 'Sansürsüze Geç'
                        : 'Orijinale Geç'}
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={pendingAction !== null}
                  onClick={() => void handleAiStart(selectedVariant)}
                  title="Açık Colab makinesinde Qwen 4 yapay zekâ motorunu başlat"
                  className="h-7 w-full justify-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/15 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-500/25 hover:text-emerald-800 emdark:border-emerald-400/30 emdark:text-emerald-200 emdark:hover:text-emerald-100"
                >
                  <Play className="size-3" aria-hidden="true" />
                  AI&apos;ı Aktif Et
                </Button>
              )}
            </div>

            {/* Oto yönlendirme satırı */}
            <button
              type="button"
              disabled={pendingAction !== null}
              onClick={() => void handleToggleAutoOffload()}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-foreground/10 bg-foreground/[0.04] px-2.5 py-2 text-left transition-colors hover:bg-foreground/[0.08] disabled:cursor-default disabled:opacity-50"
            >
              <span className="flex items-center gap-1.5 text-[11px] text-foreground/90">
                <Zap
                  className={`size-3.5 shrink-0 ${
                    status?.autoOffloadEnabled
                      ? 'text-emerald-600 emdark:text-emerald-400'
                      : 'text-foreground-muted'
                  }`}
                  aria-hidden="true"
                />
                <span>Ağır işleri Colab&apos;a yönlendir</span>
              </span>
              <span
                className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                  status?.autoOffloadEnabled
                    ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-700 emdark:border-emerald-400/30 emdark:text-emerald-200'
                    : 'border-foreground/10 bg-foreground/[0.05] text-foreground-muted'
                }`}
              >
                {status?.autoOffloadEnabled ? 'Açık' : 'Kapalı'}
              </span>
            </button>

            {/* Makineyi Kapat */}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={pendingAction !== null}
              onClick={() => void handleStop()}
              className="h-7 w-full justify-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-[11px] font-medium text-rose-700 hover:bg-rose-500/20 hover:text-rose-800 emdark:border-rose-400/25 emdark:text-rose-200 emdark:hover:text-rose-100"
            >
              <Power className="size-3.5" aria-hidden="true" />
              Makineyi Kapat
            </Button>
          </div>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
