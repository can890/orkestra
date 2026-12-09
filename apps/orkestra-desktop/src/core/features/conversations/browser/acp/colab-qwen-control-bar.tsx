import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Cpu,
  Loader2,
  Pause,
  Play,
  Power,
  RefreshCw,
  Zap,
} from 'lucide-react';
import { Button } from '@orkestra/ui/react/primitives';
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

function formatVramLabel(hardware: ColabHardwareInfoDto | null | undefined): string | null {
  if (!hardware || hardware.vramTotalMb === null || hardware.vramTotalMb <= 0) return null;
  const totalGb = Math.round(hardware.vramTotalMb / 1024);
  const usedGb = hardware.vramUsedMb !== null ? Math.round(hardware.vramUsedMb / 1024) : 0;
  return `${usedGb}/${totalGb} GB VRAM`;
}

function formatCountdownLabel(seconds: number | null | undefined, prefix: string): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return null;
  const mins = Math.max(0, Math.ceil(seconds / 60));
  return `${prefix}: ${mins} dk`;
}

export function ColabQwenControlBar({ providerId }: { providerId: string | null | undefined }) {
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
      aiIsRunning ||
      serverVariantChanged ||
      (!userPinnedVariantRef.current && prevServerVariant === null)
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
    const fastPoll =
      (phase !== undefined && isBusyPhase(phase)) ||
      aiStatus === 'starting' ||
      aiStatus === 'stopping';
    const intervalMs = fastPoll ? 2000 : isQwenColabChat || isColabActive ? 5000 : 12000;
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [aiStatus, fetchStatus, isColabActive, isQwenColabChat, phase]);

  const handleStart = useCallback(
    async (variant: ColabQwenVariantDto) => {
      setSelectedVariant(variant);
      setPendingAction('start');
      try {
        const client = await getAgentsClient();
        const next = await client.colabQwenStart({ variant });
        userPinnedVariantRef.current = false;
        applyServerStatus(next);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus]
  );

  const handleComputeStart = useCallback(async () => {
    setPendingAction('compute_start');
    try {
      const client = await getAgentsClient();
      const next = await client.colabComputeStart(undefined);
      applyServerStatus(next);
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus]);

  const handleStop = useCallback(async () => {
    setPendingAction('stop');
    try {
      const client = await getAgentsClient();
      const next = await client.colabQwenStop();
      applyServerStatus(next);
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus]);

  const handleAiStop = useCallback(async () => {
    setPendingAction('ai_stop');
    try {
      const client = await getAgentsClient();
      const next = await client.colabAiStop();
      applyServerStatus(next);
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus]);

  const handleAiStart = useCallback(
    async (variant: ColabQwenVariantDto) => {
      setSelectedVariant(variant);
      setPendingAction('ai_start');
      try {
        const client = await getAgentsClient();
        const next = await client.colabAiStart({ variant });
        userPinnedVariantRef.current = false;
        applyServerStatus(next);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus]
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
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus, status]);

  if (!status) return null;
  // Qwen 4 sohbetinde her zaman görünür; diğer sohbetlerde yalnızca Colab aktifken görünür.
  if (!isQwenColabChat && !isColabActive) return null;

  const busy = isBusyPhase(status.phase);
  const stopping = status.phase === 'stopping';
  const aiStarting = status.aiStatus === 'starting';
  const aiStopping = status.aiStatus === 'stopping';
  const vmActive =
    status.activeSession || status.phase === 'running' || status.phase === 'compute_only';
  const computeOnly =
    status.phase === 'compute_only' || (vmActive && status.aiStatus === 'stopped');
  const aiRunning =
    status.aiStatus === 'running' || (status.phase === 'running' && status.aiStatus !== 'stopped');
  const hasError = status.phase === 'error';
  const otherVariant: ColabQwenVariantDto =
    status.variant === 'uncensored' ? 'original' : 'uncensored';

  const gpuShort = status.hardware?.gpuShort || 'G4';
  const variantLabel = status.variant === 'uncensored' ? 'Sansürsüz' : 'Orijinal';

  const statusText =
    busy || stopping || aiStarting || aiStopping
      ? status.stageLabel ||
        (aiStarting
          ? 'Yapay zekâ başlatılıyor...'
          : aiStopping
            ? 'Yapay zekâ durduruluyor...'
            : 'Colab hazırlanıyor...')
      : vmActive && computeOnly
        ? `Colab ${gpuShort} · Saf İşlem Gücü (AI Durduruldu)`
        : vmActive
          ? status.stageLabel || `Colab ${gpuShort} · ${variantLabel}`
          : hasError
            ? status.error || status.stageLabel
            : status.autoStopNotice || 'Colab kapalı · Sürüm seçip başlat';

  const balanceLabel =
    status.balanceUnits !== null ? `${Math.round(status.balanceUnits)} birim` : null;
  const rateLabel =
    vmActive && status.usageRatePerHour !== null && status.usageRatePerHour > 0
      ? `${status.usageRatePerHour.toFixed(1)}/sa`
      : null;
  const balanceAndRate = [balanceLabel, rateLabel].filter(Boolean).join(' · ');
  const vramLabel = vmActive ? formatVramLabel(status.hardware) : null;
  const countdownLabel = vmActive
    ? computeOnly
      ? formatCountdownLabel(status.computeIdleRemainingSec, 'Kapanışa')
      : aiRunning
        ? formatCountdownLabel(status.aiIdleRemainingSec, 'AI')
        : null
    : null;
  const activeJobsLabel =
    vmActive && status.activeComputeJobs > 0 ? `${status.activeComputeJobs} aktif iş` : null;

  const isTransitioning = busy || stopping || aiStarting || aiStopping || pendingAction !== null;
  const showVariantSelector =
    !busy && !stopping && (!vmActive || (!aiRunning && !aiStarting && !aiStopping));

  return (
    <div className="mx-3 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.09] bg-white/[0.03] px-3 py-1.5 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {isTransitioning ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-sky-400" />
        ) : vmActive && computeOnly ? (
          <span className="size-2 shrink-0 rounded-full bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.65)]" />
        ) : vmActive ? (
          <span className="size-2 shrink-0 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.65)]" />
        ) : hasError ? (
          <span className="size-2 shrink-0 rounded-full bg-rose-400" />
        ) : (
          <span className="size-2 shrink-0 rounded-full bg-white/30" />
        )}

        <span className="truncate text-foreground/90">{statusText}</span>

        {balanceAndRate && (
          <span className="hidden shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-foreground-muted sm:inline-block">
            {balanceAndRate}
          </span>
        )}

        {vramLabel && (
          <span className="hidden shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-foreground-muted md:inline-block">
            {vramLabel}
          </span>
        )}

        {countdownLabel && (
          <span className="shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-foreground-muted">
            {countdownLabel}
          </span>
        )}

        {activeJobsLabel && (
          <span className="shrink-0 rounded-md border border-sky-400/25 bg-sky-500/15 px-1.5 py-0.5 text-[11px] font-medium text-sky-200">
            {activeJobsLabel}
          </span>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {showVariantSelector && (
          <div className="flex items-center rounded-lg border border-white/10 bg-white/[0.04] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => handleSelectVariant('original')}
              className={`cursor-pointer rounded-md px-2 py-0.5 transition ${
                selectedVariant === 'original'
                  ? 'bg-white/15 font-medium text-white'
                  : 'text-foreground-muted hover:text-foreground'
              }`}
            >
              Orijinal
            </button>
            <button
              type="button"
              onClick={() => handleSelectVariant('uncensored')}
              className={`cursor-pointer rounded-md px-2 py-0.5 transition ${
                selectedVariant === 'uncensored'
                  ? 'bg-emerald-500/25 font-medium text-emerald-100'
                  : 'text-foreground-muted hover:text-foreground'
              }`}
            >
              Sansürsüz
            </button>
          </div>
        )}

        {vmActive && !busy && !stopping && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={pendingAction !== null}
            onClick={() => void handleToggleAutoOffload()}
            title="Ağır işlem gücü görevlerini aktif Colab makinesine otomatik yönlendir"
            className={`h-6 gap-1 rounded-lg border px-2 text-[11px] ${
              status.autoOffloadEnabled
                ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20'
                : 'border-white/15 bg-white/[0.04] text-foreground-muted hover:bg-white/[0.1] hover:text-foreground'
            }`}
          >
            <Zap className="size-3" />
            {status.autoOffloadEnabled ? 'Oto Yönlendir: Açık' : 'Oto Yönlendir: Kapalı'}
          </Button>
        )}

        {vmActive && !busy && !stopping && aiRunning && (
          <>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={aiStopping || pendingAction !== null}
              onClick={() => void handleAiStop()}
              title="Makineyi kapatmadan Qwen 4 sunucusunu durdur ve tüm ekran kartı belleğini işlem gücüne aç"
              className="h-6 gap-1 rounded-lg border border-amber-400/25 bg-amber-500/10 px-2 text-[11px] text-amber-200 hover:bg-amber-500/20 hover:text-white"
            >
              <Pause className="size-3" />
              AI Durdur
            </Button>

            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={aiStopping || pendingAction !== null}
              onClick={() => void handleStart(otherVariant)}
              title="Makineyi kapatmadan ~10 saniyede diğer Qwen 4 sürümüne geç"
              className="h-6 gap-1 rounded-lg border border-white/15 bg-white/[0.05] px-2 text-[11px] text-foreground hover:bg-white/[0.12]"
            >
              <ArrowLeftRight className="size-3" />
              {otherVariant === 'uncensored' ? 'Sansürsüze Geç' : 'Orijinale Geç'}
            </Button>
          </>
        )}

        {vmActive && !busy && !stopping && !aiRunning && !aiStarting && !aiStopping && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={pendingAction !== null}
            onClick={() => void handleAiStart(selectedVariant)}
            title="Açık Colab makinesinde Qwen 4 yapay zekâ motorunu yeniden başlat"
            className="h-6 gap-1 rounded-lg border border-emerald-400/25 bg-emerald-500/15 px-2 text-[11px] text-emerald-100 hover:bg-emerald-500/25 hover:text-white"
          >
            <Play className="size-3" />
            AI Başlat
          </Button>
        )}

        {vmActive || busy ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={stopping || pendingAction === 'stop'}
            onClick={() => void handleStop()}
            className="h-6 gap-1 rounded-lg border border-rose-400/25 bg-rose-500/10 px-2 text-[11px] text-rose-200 hover:bg-rose-500/20 hover:text-white"
          >
            <Power className="size-3" />
            {busy ? 'İptal Et / Kapat' : 'Makineyi Kapat'}
          </Button>
        ) : (
          <>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={stopping || pendingAction !== null}
              onClick={() => void handleComputeStart()}
              title="Yapay zekâ modelini yüklemeden yalnızca GPU işlem gücü için Colab makinesini aç"
              className="h-6 gap-1 rounded-lg border border-sky-400/25 bg-sky-500/10 px-2 text-[11px] text-sky-200 hover:bg-sky-500/20 hover:text-white"
            >
              <Cpu className="size-3" />
              Sadece İşlem Gücü
            </Button>

            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={stopping || pendingAction !== null}
              onClick={() => void handleStart(selectedVariant)}
              className="h-6 gap-1 rounded-lg border border-white/15 bg-white/[0.06] px-2 text-[11px] text-foreground hover:bg-white/[0.12]"
            >
              {hasError ? <RefreshCw className="size-3" /> : <Play className="size-3" />}
              {hasError ? 'Tekrar Dene' : 'Başlat'}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
