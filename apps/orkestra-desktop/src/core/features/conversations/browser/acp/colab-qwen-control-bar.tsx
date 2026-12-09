import { useCallback, useEffect, useState } from 'react';
import { Loader2, Power, Play, RefreshCw } from 'lucide-react';
import { Button } from '@orkestra/ui/react/primitives';
import { getAgentsClient } from '@core/features/agents/api/browser/client';
import type { ColabQwenStatusDto } from '@core/features/agents/api/contract';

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
  const [pendingAction, setPendingAction] = useState<'start' | 'stop' | null>(null);

  const isQwenColabChat = providerId === 'qwen-colab';

  const fetchStatus = useCallback(async (refresh = false) => {
    try {
      const client = await getAgentsClient();
      const next = await client.colabQwenStatus(refresh ? { refresh: true } : undefined);
      setStatus(next);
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

  const handleStart = useCallback(async () => {
    setPendingAction('start');
    try {
      const client = await getAgentsClient();
      const next = await client.colabQwenStart();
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

  if (!status) return null;

  const busy = isBusyPhase(status.phase);
  const running = status.phase === 'running' || status.activeSession;
  const stopping = status.phase === 'stopping';
  const hasError = status.phase === 'error';

  // Yalnızca Qwen 4 (Colab) sohbetinde göster; diğer sağlayıcı sohbetlerinde görünmez.
  if (!isQwenColabChat) {
    return null;
  }

  const balanceLabel =
    status.balanceUnits !== null ? `${Math.round(status.balanceUnits)} birim` : null;
  const rateLabel =
    running && status.usageRatePerHour !== null && status.usageRatePerHour > 0
      ? `${status.usageRatePerHour.toFixed(1)}/sa`
      : null;

  return (
    <div className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-xl border border-white/[0.09] bg-white/[0.03] px-3 py-1.5 text-xs">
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
                : 'Colab kapalı · Görev gönderdiğinde otomatik kurulur (~3 dk)'}
        </span>

        {(balanceLabel || rateLabel) && (
          <span className="hidden shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-foreground-muted sm:inline-block">
            {[balanceLabel, rateLabel].filter(Boolean).join(' · ')}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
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
            onClick={() => void handleStart()}
            className="h-6 gap-1 rounded-lg border border-white/15 bg-white/[0.06] px-2 text-[11px] text-foreground hover:bg-white/[0.12]"
          >
            {hasError ? <RefreshCw className="size-3" /> : <Play className="size-3" />}
            {hasError ? 'Tekrar Dene' : 'Şimdi Hazırla'}
          </Button>
        )}
      </div>
    </div>
  );
}
