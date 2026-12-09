import { useCallback, useEffect, useState } from 'react';
import { Loader2, Power, Play, RefreshCw, ArrowLeftRight } from 'lucide-react';
import { Button } from '@orkestra/ui/react/primitives';
import { getAgentsClient } from '@core/features/agents/api/browser/client';
import type {
  ColabQwenStatusDto,
  ColabQwenVariantDto,
} from '@core/features/agents/api/contract';

function isBusyPhase(phase: ColabQwenStatusDto['phase']): boolean {
  return (
    phase === 'starting_vm' ||
    phase === 'uploading_engine' ||
    phase === 'downloading_model' ||
    phase === 'starting_server' ||
    phase === 'opening_tunnel'
  );
}

export function ColabQwenControlBar({ providerId }: { providerId: string | null | undefined }) {
  const [status, setStatus] = useState<ColabQwenStatusDto | null>(null);
  const [selectedVariant, setSelectedVariant] = useState<ColabQwenVariantDto>('original');
  const [pendingAction, setPendingAction] = useState<'start' | 'stop' | null>(null);

  const isQwenColabChat = providerId === 'qwen-colab';

  const fetchStatus = useCallback(async (refresh = false) => {
    try {
      const client = await getAgentsClient();
      const next = await client.colabQwenStatus(refresh ? { refresh: true } : undefined);
      setStatus(next);
      if (next.phase === 'running' || isBusyPhase(next.phase)) {
        setSelectedVariant(next.variant);
      }
    } catch {
      // Ağ/bağlantı hatasında sessizce mevcut durumu koru.
    }
  }, []);

  const phase = status?.phase;

  useEffect(() => {
    if (!isQwenColabChat) return;
    void fetchStatus(true);
    const intervalMs = phase && isBusyPhase(phase) ? 2000 : 5000;
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [fetchStatus, isQwenColabChat, phase]);

  const handleStart = useCallback(async (variant: ColabQwenVariantDto) => {
    setSelectedVariant(variant);
    setPendingAction('start');
    try {
      const client = await getAgentsClient();
      const next = await client.colabQwenStart({ variant });
      setStatus(next);
    } finally {
      setPendingAction(null);
    }
  }, []);

  const handleStop = useCallback(async () => {
    setPendingAction('stop');
    try {
      const client = await getAgentsClient();
      const next = await client.colabQwenStop();
      setStatus(next);
    } finally {
      setPendingAction(null);
    }
  }, []);

  // Yalnızca Qwen 4 (Colab) sohbetinde göster; diğer sağlayıcı sohbetlerinde görünmez.
  if (!isQwenColabChat || !status) return null;

  const busy = isBusyPhase(status.phase);
  const running = status.phase === 'running' || status.activeSession;
  const stopping = status.phase === 'stopping';
  const hasError = status.phase === 'error';
  const otherVariant: ColabQwenVariantDto =
    status.variant === 'uncensored' ? 'original' : 'uncensored';

  const balanceLabel =
    status.balanceUnits !== null ? `${Math.round(status.balanceUnits)} birim` : null;
  const rateLabel =
    running && status.usageRatePerHour !== null && status.usageRatePerHour > 0
      ? `${status.usageRatePerHour.toFixed(1)}/sa`
      : null;

  return (
    <div className="mx-3 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.09] bg-white/[0.03] px-3 py-1.5 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        {busy || stopping || pendingAction !== null ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-sky-400" />
        ) : running ? (
          <span className="size-2 shrink-0 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.65)]" />
        ) : hasError ? (
          <span className="size-2 shrink-0 rounded-full bg-rose-400" />
        ) : (
          <span className="size-2 shrink-0 rounded-full bg-white/30" />
        )}

        <span className="truncate text-foreground/90">
          {running
            ? status.stageLabel || 'Colab Aktif'
            : busy || stopping
              ? status.stageLabel
              : hasError
                ? status.error || status.stageLabel
                : 'Colab kapalı · Sürüm seçip başlat'}
        </span>

        {(balanceLabel || rateLabel) && (
          <span className="hidden shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-foreground-muted sm:inline-block">
            {[balanceLabel, rateLabel].filter(Boolean).join(' · ')}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {!running && !busy && !stopping && (
          <div className="flex items-center rounded-lg border border-white/10 bg-white/[0.04] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setSelectedVariant('original')}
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
              onClick={() => setSelectedVariant('uncensored')}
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

        {running && !busy && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={stopping || pendingAction !== null}
            onClick={() => void handleStart(otherVariant)}
            title="Makineyi kapatmadan ~10 saniyede diğer Qwen 4 sürümüne geç"
            className="h-6 gap-1 rounded-lg border border-white/15 bg-white/[0.05] px-2 text-[11px] text-foreground hover:bg-white/[0.12]"
          >
            <ArrowLeftRight className="size-3" />
            {otherVariant === 'uncensored' ? 'Sansürsüze Geç' : 'Orijinale Geç'}
          </Button>
        )}

        {running || busy ? (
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
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={stopping || pendingAction === 'start'}
            onClick={() => void handleStart(selectedVariant)}
            className="h-6 gap-1 rounded-lg border border-white/15 bg-white/[0.06] px-2 text-[11px] text-foreground hover:bg-white/[0.12]"
          >
            {hasError ? <RefreshCw className="size-3" /> : <Play className="size-3" />}
            {hasError ? 'Tekrar Dene' : 'Başlat'}
          </Button>
        )}
      </div>
    </div>
  );
}
