import { useCallback, useEffect, useState } from 'react';
import type { RemoteApi } from '@/core/wire-client';

type MobileColabQwenVariant = 'original' | 'uncensored';

interface MobileColabQwenStatus {
  phase:
    | 'stopped'
    | 'starting_vm'
    | 'uploading_engine'
    | 'downloading_model'
    | 'starting_server'
    | 'opening_tunnel'
    | 'running'
    | 'stopping'
    | 'error';
  variant: MobileColabQwenVariant;
  stageLabel: string;
  balanceUnits: number | null;
  usageRatePerHour: number | null;
  activeSession: boolean;
  tunnelOpen: boolean;
  serverHealthy: boolean;
  error: string | null;
  updatedAt: number;
}

function isBusyPhase(phase: MobileColabQwenStatus['phase']): boolean {
  return (
    phase === 'starting_vm' ||
    phase === 'uploading_engine' ||
    phase === 'downloading_model' ||
    phase === 'starting_server' ||
    phase === 'opening_tunnel'
  );
}

export function MobileColabQwenBar(props: {
  api: RemoteApi;
  providerId: string | null | undefined;
}) {
  const { api, providerId } = props;
  const isQwenColab = providerId === 'qwen-colab';
  const [status, setStatus] = useState<MobileColabQwenStatus | null>(null);
  const [selectedVariant, setSelectedVariant] = useState<MobileColabQwenVariant>('original');
  const [pendingAction, setPendingAction] = useState<'start' | 'stop' | null>(null);

  const fetchStatus = useCallback(
    async (refresh = false) => {
      try {
        const next = (await api.call(
          'agents.colabQwenStatus',
          refresh ? { refresh: true } : undefined
        )) as MobileColabQwenStatus | null;
        if (next && typeof next === 'object' && 'phase' in next) {
          setStatus(next);
          if (next.phase === 'running' || isBusyPhase(next.phase)) {
            setSelectedVariant(next.variant === 'uncensored' ? 'uncensored' : 'original');
          }
        }
      } catch {
        // Uzak Mac eski sürümdeyse veya bağlantı kesikse sessizce bekle.
      }
    },
    [api]
  );

  const phase = status?.phase;

  useEffect(() => {
    if (!isQwenColab) return;
    void fetchStatus(true);
    const intervalMs = phase && isBusyPhase(phase) ? 2500 : 6000;
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [fetchStatus, isQwenColab, phase]);

  const handleStart = useCallback(
    async (variant: MobileColabQwenVariant) => {
      setSelectedVariant(variant);
      setPendingAction('start');
      try {
        const next = (await api.call('agents.colabQwenStart', {
          variant,
        })) as MobileColabQwenStatus;
        if (next && typeof next === 'object' && 'phase' in next) setStatus(next);
      } catch {
        // Hata sonraki poll ile yenilenir.
      } finally {
        setPendingAction(null);
      }
    },
    [api]
  );

  const handleStop = useCallback(async () => {
    setPendingAction('stop');
    try {
      const next = (await api.call('agents.colabQwenStop', undefined)) as MobileColabQwenStatus;
      if (next && typeof next === 'object' && 'phase' in next) setStatus(next);
    } catch {
      // Hata sonraki poll ile yenilenir.
    } finally {
      setPendingAction(null);
    }
  }, [api]);

  if (!isQwenColab || !status) return null;

  const busy = isBusyPhase(status.phase);
  const running = status.phase === 'running' || status.activeSession;
  const stopping = status.phase === 'stopping';
  const hasError = status.phase === 'error';
  const otherVariant: MobileColabQwenVariant =
    status.variant === 'uncensored' ? 'original' : 'uncensored';

  const balanceText =
    status.balanceUnits !== null ? `${Math.round(status.balanceUnits)} birim` : null;
  const rateText =
    running && status.usageRatePerHour !== null && status.usageRatePerHour > 0
      ? `${status.usageRatePerHour.toFixed(1)}/sa`
      : null;

  return (
    <div className="sv-colab-bar" role="status">
      <div className="sv-colab-bar-left">
        <span
          className={`sv-colab-dot ${
            busy || stopping || pendingAction !== null
              ? 'is-busy'
              : running
                ? 'is-running'
                : hasError
                  ? 'is-error'
                  : ''
          }`}
          aria-hidden="true"
        />
        <span className="sv-colab-label">
          {running
            ? status.stageLabel || 'Colab Aktif'
            : busy || stopping
              ? status.stageLabel
              : hasError
                ? status.error || status.stageLabel
                : 'Colab kapalı'}
        </span>
        {(balanceText || rateText) && (
          <span className="sv-colab-meta">
            {[balanceText, rateText].filter(Boolean).join(' · ')}
          </span>
        )}
      </div>

      <div className="sv-colab-actions">
        {!running && !busy && !stopping && (
          <div className="sv-colab-seg">
            <button
              type="button"
              className={`sv-colab-seg-btn${selectedVariant === 'original' ? ' is-active' : ''}`}
              onClick={() => setSelectedVariant('original')}
            >
              Orijinal
            </button>
            <button
              type="button"
              className={`sv-colab-seg-btn${selectedVariant === 'uncensored' ? ' is-active' : ''}`}
              onClick={() => setSelectedVariant('uncensored')}
            >
              Sansürsüz
            </button>
          </div>
        )}

        {running && !busy && (
          <button
            type="button"
            className="sv-colab-btn"
            disabled={stopping || pendingAction !== null}
            onClick={() => void handleStart(otherVariant)}
          >
            {otherVariant === 'uncensored' ? 'Sansürsüz' : 'Orijinal'}
          </button>
        )}

        {running || busy ? (
          <button
            type="button"
            className="sv-colab-btn is-danger"
            disabled={stopping || pendingAction === 'stop'}
            onClick={() => void handleStop()}
          >
            {busy ? 'İptal' : 'Kapat'}
          </button>
        ) : (
          <button
            type="button"
            className="sv-colab-btn"
            disabled={stopping || pendingAction === 'start'}
            onClick={() => void handleStart(selectedVariant)}
          >
            {hasError ? 'Tekrar' : 'Başlat'}
          </button>
        )}
      </div>
    </div>
  );
}
