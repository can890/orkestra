import { Button, Popover } from '@orkestra/ui/react/primitives';
import {
  ArrowLeftRight,
  Check,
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
  ColabGpuTierDto,
  ColabHardwareInfoDto,
  ColabQwenStatusDto,
  ColabQwenVariantDto,
} from '@core/features/agents/api/contract';

type PendingColabAction = 'start' | 'compute_start' | 'stop' | 'ai_stop' | 'ai_start' | 'config';

interface ColabMachineOption {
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
const COLAB_MACHINES: readonly ColabMachineOption[] = [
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
    approxRate: 5.4,
    aiCapable: true,
    group: 'gpu',
  },
  {
    id: 'A100_HM',
    name: 'A100 · Yüksek RAM',
    spec: '40 GB ekran belleği · fazla RAM',
    approxRate: 5.6,
    aiCapable: true,
    group: 'gpu',
  },
  {
    id: 'L4',
    name: 'L4',
    spec: '24 GB ekran belleği',
    approxRate: 1.7,
    aiCapable: false,
    group: 'gpu',
  },
  {
    id: 'T4',
    name: 'T4',
    spec: '16 GB ekran belleği',
    approxRate: 1.2,
    aiCapable: false,
    group: 'gpu',
  },
  {
    id: 'T4_HM',
    name: 'T4 · Yüksek RAM',
    spec: '16 GB ekran belleği · fazla RAM',
    approxRate: 1.3,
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

const MACHINE_GROUP_LABELS: Record<ColabMachineOption['group'], string> = {
  gpu: 'Ekran kartlı (GPU)',
  tpu: 'TPU',
  cpu: 'İşlemci (CPU)',
};

function machineShortName(id: ColabGpuTierDto | null | undefined): string | null {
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

function formatUnits(value: number): string {
  return value.toLocaleString('tr-TR', {
    minimumFractionDigits: value < 1 ? 2 : 1,
    maximumFractionDigits: 2,
  });
}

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
  // Açık makineden farklı birine geçmek iki tık ister: ilk tık onay sorar.
  const [confirmMachine, setConfirmMachine] = useState<ColabGpuTierDto | null>(null);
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
      setConfirmMachine(null);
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

  const handleComputeStart = useCallback(
    async (machine?: ColabGpuTierDto) => {
      setPendingAction('compute_start');
      setConfirmMachine(null);
      try {
        const client = await getAgentsClient();
        const next = await client.colabComputeStart(machine ? { gpu: machine } : undefined);
        applyServerStatus(next);
      } catch (error) {
        console.warn('[ColabQwenControlBar] colabComputeStart failed:', error);
        void fetchStatus(true);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus, fetchStatus]
  );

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

  const currentMachine = vmActive ? (status?.machine ?? null) : null;
  const currentMachineOption = currentMachine
    ? (COLAB_MACHINES.find((m) => m.id === currentMachine) ?? null)
    : null;
  const machineAiCapable = currentMachineOption ? currentMachineOption.aiCapable : true;
  const gpuShort = machineShortName(currentMachine) || status?.hardware?.gpuShort || null;
  const measuredRates = status?.measuredRatesPerHour ?? {};
  const sessionSpent =
    vmActive &&
    status?.sessionStartBalance !== null &&
    status?.sessionStartBalance !== undefined &&
    status.balanceUnits !== null
      ? Math.max(0, status.sessionStartBalance - status.balanceUnits)
      : null;

  const handleMachineClick = (machine: ColabMachineOption) => {
    if (pendingAction !== null || busy || stopping) return;
    if (vmActive && currentMachine === machine.id) return;
    if (vmActive && confirmMachine !== machine.id) {
      setConfirmMachine(machine.id);
      return;
    }
    void handleComputeStart(machine.id);
  };
  const currentVariant: ColabQwenVariantDto =
    status?.variant === 'uncensored' ? 'uncensored' : 'original';
  const otherVariant: ColabQwenVariantDto =
    currentVariant === 'uncensored' ? 'original' : 'uncensored';
  const variantLabel = currentVariant === 'uncensored' ? 'Sansürsüz' : 'Orijinal';

  const balanceLabel =
    status && status.balanceUnits !== null ? `Bakiye ${formatUnits(status.balanceUnits)}` : null;
  const rateLabel =
    vmActive && status && status.usageRatePerHour !== null && status.usageRatePerHour > 0
      ? `${formatUnits(status.usageRatePerHour)} birim/sa`
      : null;
  const balanceAndRate = [rateLabel, balanceLabel].filter(Boolean).join(' · ');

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
      ? `${gpuShort ?? 'Colab'}${aiRunning ? ' · AI' : ''}`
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

  const aiBadge = aiStarting
    ? {
        label: 'Başlatılıyor…',
        className:
          'border-sky-500/35 bg-sky-500/15 text-sky-700 emdark:border-sky-400/30 emdark:text-sky-200',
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
            className: 'border-foreground/15 bg-foreground/[0.08] text-foreground',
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
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-label={`Google Colab: ${headerTitle}`}
            title={tooltipSummary || 'Google Colab'}
          >
            {isTransitioning ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Cpu className="size-3.5" aria-hidden="true" />
            )}
            <span
              className={`text-[10.5px] whitespace-nowrap ${
                hasError ? 'text-rose-400' : 'text-foreground-muted'
              }`}
            >
              {triggerLabel}
            </span>
          </Button>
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
              <span className="size-2 shrink-0 rounded-full bg-foreground/70" aria-hidden="true" />
            ) : hasError ? (
              <span
                className="size-2 shrink-0 rounded-full bg-rose-500 emdark:bg-rose-400"
                aria-hidden="true"
              />
            ) : (
              <span className="size-2 shrink-0 rounded-full bg-foreground/30" aria-hidden="true" />
            )}
            <span className="truncate">{headerTitle}</span>
          </div>

          {rateLabel && (
            <span className="shrink-0 text-[11px] font-medium text-foreground tabular-nums">
              {rateLabel}
            </span>
          )}
        </div>

        {/* Harcama satırı: bu oturumda harcanan ve kalan bakiye */}
        {(sessionSpent !== null || balanceLabel) && (
          <div className="-mt-1 flex items-center justify-between gap-2 text-[10.5px] text-foreground-muted tabular-nums">
            <span>
              {sessionSpent !== null ? `Bu oturumda ${formatUnits(sessionSpent)} birim` : ''}
            </span>
            {balanceLabel && <span>{balanceLabel}</span>}
          </div>
        )}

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

        {/* Makine seçimi: tıklayınca o makine açılır (açık makine varsa onaydan sonra değişir) */}
        {!busy && !stopping && (
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-[10.5px] text-foreground-muted">
              <span>{vmActive ? 'Makine' : 'Açmak için makine seç'}</span>
              <span>saatlik birim</span>
            </div>
            <div className="flex max-h-[232px] flex-col overflow-y-auto rounded-lg border border-foreground/10">
              {(['gpu', 'tpu', 'cpu'] as const).map((group) => (
                <div key={group} className="flex flex-col">
                  <div className="bg-foreground/[0.03] px-2.5 py-1 text-[10px] tracking-wide text-foreground-muted uppercase">
                    {MACHINE_GROUP_LABELS[group]}
                  </div>
                  {COLAB_MACHINES.filter((m) => m.group === group).map((machine) => {
                    const isCurrent = currentMachine === machine.id;
                    const isConfirming = confirmMachine === machine.id;
                    const measured = measuredRates[machine.id];
                    const rateText =
                      measured !== undefined
                        ? formatUnits(measured)
                        : `≈${formatUnits(machine.approxRate)}`;
                    return (
                      <button
                        key={machine.id}
                        type="button"
                        disabled={pendingAction !== null}
                        onClick={() => handleMachineClick(machine)}
                        title={
                          measured !== undefined
                            ? 'Bu hesapta ölçülen saatlik tüketim'
                            : 'Yaklaşık saatlik tüketim (Google resmi fiyat yayımlamıyor)'
                        }
                        className={`flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left transition-colors disabled:cursor-default disabled:opacity-60 ${
                          isCurrent
                            ? 'bg-foreground/[0.07]'
                            : isConfirming
                              ? 'bg-amber-500/10'
                              : 'hover:bg-foreground/[0.05]'
                        }`}
                      >
                        <span className="flex size-3.5 shrink-0 items-center justify-center">
                          {pendingAction === 'compute_start' && isConfirming ? (
                            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                          ) : isCurrent ? (
                            <Check className="size-3.5 text-foreground" aria-hidden="true" />
                          ) : null}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="flex items-center gap-1.5 text-[11.5px] text-foreground">
                            <span className="truncate">{machine.name}</span>
                            {machine.aiCapable && (
                              <span className="text-[9.5px] text-foreground-muted">AI</span>
                            )}
                          </span>
                          <span className="truncate text-[10px] text-foreground-muted">
                            {isConfirming
                              ? `${currentMachineOption?.name ?? 'Açık makine'} kapanıp bu açılacak · onay için tekrar tıkla`
                              : machine.spec}
                          </span>
                        </span>
                        <span className="shrink-0 text-[11px] text-foreground-muted tabular-nums">
                          {rateText}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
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
                      ? 'bg-background font-medium text-foreground shadow-xs emdark:bg-foreground/15'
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
                  <Sparkles className="size-3.5 text-foreground-muted" aria-hidden="true" />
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
                      ? 'bg-background font-medium text-foreground shadow-xs emdark:bg-foreground/15'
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
                  disabled={pendingAction !== null || !machineAiCapable}
                  onClick={() => void handleAiStart(selectedVariant)}
                  title="Açık Colab makinesinde Qwen 4 yapay zekâ motorunu başlat"
                  className="h-7 w-full justify-center gap-1.5 rounded-md border border-foreground/15 bg-foreground/[0.06] text-[11px] font-medium text-foreground hover:bg-foreground/[0.12] disabled:opacity-60"
                >
                  <Play className="size-3" aria-hidden="true" />
                  {machineAiCapable ? "AI'ı Aktif Et" : 'Bu makinede AI çalışmaz'}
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
                    status?.autoOffloadEnabled ? 'text-foreground' : 'text-foreground-muted'
                  }`}
                  aria-hidden="true"
                />
                <span>Ağır işleri Colab&apos;a yönlendir</span>
              </span>
              <span
                className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                  status?.autoOffloadEnabled
                    ? 'border-foreground/15 bg-foreground/[0.08] text-foreground'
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
