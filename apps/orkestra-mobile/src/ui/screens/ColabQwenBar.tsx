import { useCallback, useEffect, useRef, useState } from 'react';
import type { RemoteApi } from '@/core/wire-client';

type MobileColabQwenVariant = 'original' | 'uncensored';
type MobileColabAiStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
type PendingMobileColabAction =
  | 'start'
  | 'compute_start'
  | 'stop'
  | 'ai_stop'
  | 'ai_start'
  | 'config';

interface MobileColabHardwareInfo {
  gpuName: string | null;
  gpuShort: string | null;
  vramTotalMb: number | null;
  vramUsedMb: number | null;
  gpuUtilPct: number | null;
  cpuCores: number | null;
  ramGb: number | null;
}

interface MobileColabQwenStatus {
  phase:
    | 'stopped'
    | 'starting_vm'
    | 'uploading_engine'
    | 'downloading_model'
    | 'starting_server'
    | 'opening_tunnel'
    | 'running'
    | 'compute_only'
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
  aiStatus?: MobileColabAiStatus;
  autoOffloadEnabled?: boolean;
  computeIdleTimeoutMinutes?: number;
  aiIdleTimeoutMinutes?: number;
  lastComputeActivityAt?: number | null;
  lastAiActivityAt?: number | null;
  computeIdleRemainingSec?: number | null;
  aiIdleRemainingSec?: number | null;
  activeComputeJobs?: number;
  hardware?: MobileColabHardwareInfo | null;
  vmGuardActive?: boolean;
  autoStopNotice?: string | null;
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

function formatVramText(hardware: MobileColabHardwareInfo | null | undefined): string | null {
  if (!hardware || hardware.vramTotalMb === null || hardware.vramTotalMb <= 0) return null;
  const totalGb = Math.round(hardware.vramTotalMb / 1024);
  const usedGb = hardware.vramUsedMb !== null ? Math.round(hardware.vramUsedMb / 1024) : 0;
  return `${usedGb}/${totalGb} GB`;
}

function formatCountdownText(seconds: number | null | undefined, prefix: string): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return null;
  const mins = Math.max(0, Math.ceil(seconds / 60));
  return `${prefix}: ${mins} dk`;
}

export function MobileColabQwenBar(props: {
  api: RemoteApi;
  providerId: string | null | undefined;
}) {
  const { api, providerId } = props;
  const isQwenColab = providerId === 'qwen-colab';
  const [status, setStatus] = useState<MobileColabQwenStatus | null>(null);
  const [selectedVariant, setSelectedVariant] = useState<MobileColabQwenVariant>('original');
  const [pendingAction, setPendingAction] = useState<PendingMobileColabAction | null>(null);
  const lastServerVariantRef = useRef<MobileColabQwenVariant | null>(null);
  const userPinnedVariantRef = useRef(false);

  const applyServerStatus = useCallback((next: MobileColabQwenStatus) => {
    setStatus(next);
    const nextVariant: MobileColabQwenVariant =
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

    const aiIsRunning = next.aiStatus ? next.aiStatus === 'running' : next.phase === 'running';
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

  const handleSelectVariant = useCallback((variant: MobileColabQwenVariant) => {
    userPinnedVariantRef.current = true;
    setSelectedVariant(variant);
  }, []);

  const fetchStatus = useCallback(
    async (refresh = false) => {
      try {
        const next = (await api.call(
          'agents.colabQwenStatus',
          refresh ? { refresh: true } : undefined
        )) as MobileColabQwenStatus | null;
        if (next && typeof next === 'object' && 'phase' in next) {
          applyServerStatus(next);
        }
      } catch {
        // Uzak Mac eski sürümdeyse veya bağlantı kesikse sessizce bekle.
      }
    },
    [api, applyServerStatus]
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
    void fetchStatus(isQwenColab);
    const fastPoll =
      (phase !== undefined && isBusyPhase(phase)) ||
      aiStatus === 'starting' ||
      aiStatus === 'stopping';
    const intervalMs = fastPoll ? 2500 : isQwenColab || isColabActive ? 6000 : 12000;
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [aiStatus, fetchStatus, isColabActive, isQwenColab, phase]);

  const handleStart = useCallback(
    async (variant: MobileColabQwenVariant) => {
      setSelectedVariant(variant);
      setPendingAction('start');
      try {
        const next = (await api.call('agents.colabQwenStart', {
          variant,
        })) as MobileColabQwenStatus;
        if (next && typeof next === 'object' && 'phase' in next) {
          userPinnedVariantRef.current = false;
          applyServerStatus(next);
        }
      } catch {
        // Hata sonraki poll ile yenilenir.
      } finally {
        setPendingAction(null);
      }
    },
    [api, applyServerStatus]
  );

  const handleComputeStart = useCallback(async () => {
    setPendingAction('compute_start');
    try {
      const next = (await api.call(
        'agents.colabComputeStart',
        undefined
      )) as MobileColabQwenStatus;
      if (next && typeof next === 'object' && 'phase' in next) applyServerStatus(next);
    } catch {
      // Hata sonraki poll ile yenilenir.
    } finally {
      setPendingAction(null);
    }
  }, [api, applyServerStatus]);

  const handleStop = useCallback(async () => {
    setPendingAction('stop');
    try {
      const next = (await api.call(
        'agents.colabQwenStop',
        undefined
      )) as MobileColabQwenStatus;
      if (next && typeof next === 'object' && 'phase' in next) applyServerStatus(next);
    } catch {
      // Hata sonraki poll ile yenilenir.
    } finally {
      setPendingAction(null);
    }
  }, [api, applyServerStatus]);

  const handleAiStop = useCallback(async () => {
    setPendingAction('ai_stop');
    try {
      const next = (await api.call('agents.colabAiStop', undefined)) as MobileColabQwenStatus;
      if (next && typeof next === 'object' && 'phase' in next) applyServerStatus(next);
    } catch {
      // Hata sonraki poll ile yenilenir.
    } finally {
      setPendingAction(null);
    }
  }, [api, applyServerStatus]);

  const handleAiStart = useCallback(
    async (variant: MobileColabQwenVariant) => {
      setSelectedVariant(variant);
      setPendingAction('ai_start');
      try {
        const next = (await api.call('agents.colabAiStart', {
          variant,
        })) as MobileColabQwenStatus;
        if (next && typeof next === 'object' && 'phase' in next) {
          userPinnedVariantRef.current = false;
          applyServerStatus(next);
        }
      } catch {
        // Hata sonraki poll ile yenilenir.
      } finally {
        setPendingAction(null);
      }
    },
    [api, applyServerStatus]
  );

  const handleToggleAutoOffload = useCallback(async () => {
    if (!status) return;
    setPendingAction('config');
    try {
      const next = (await api.call('agents.colabComputeConfig', {
        autoOffloadEnabled: !(status.autoOffloadEnabled ?? true),
      })) as MobileColabQwenStatus;
      if (next && typeof next === 'object' && 'phase' in next) applyServerStatus(next);
    } catch {
      // Hata sonraki poll ile yenilenir.
    } finally {
      setPendingAction(null);
    }
  }, [api, applyServerStatus, status]);

  if (!status) return null;
  if (!isQwenColab && !isColabActive) return null;

  const supportsComputeControls = status.aiStatus !== undefined;
  const busy = isBusyPhase(status.phase);
  const stopping = status.phase === 'stopping';
  const aiStarting = status.aiStatus === 'starting';
  const aiStopping = status.aiStatus === 'stopping';
  const vmActive =
    status.activeSession || status.phase === 'running' || status.phase === 'compute_only';
  const computeOnly =
    status.phase === 'compute_only' || (vmActive && status.aiStatus === 'stopped');
  const aiRunning = status.aiStatus
    ? status.aiStatus === 'running'
    : status.phase === 'running';
  const hasError = status.phase === 'error';
  const otherVariant: MobileColabQwenVariant =
    status.variant === 'uncensored' ? 'original' : 'uncensored';

  const gpuShort = status.hardware?.gpuShort || 'G4';
  const variantLabel = status.variant === 'uncensored' ? 'Sansürsüz' : 'Orijinal';

  const statusText =
    busy || stopping || aiStarting || aiStopping
      ? status.stageLabel ||
        (aiStarting
          ? 'AI başlatılıyor...'
          : aiStopping
            ? 'AI durduruluyor...'
            : 'Colab hazırlanıyor...')
      : vmActive && computeOnly
        ? `Colab ${gpuShort} · Saf İşlem Gücü`
        : vmActive
          ? status.stageLabel || `Colab ${gpuShort} · ${variantLabel}`
          : hasError
            ? status.error || status.stageLabel
            : status.autoStopNotice || 'Colab kapalı';

  const balanceText =
    status.balanceUnits !== null ? `${Math.round(status.balanceUnits)} birim` : null;
  const rateText =
    vmActive && status.usageRatePerHour !== null && status.usageRatePerHour > 0
      ? `${status.usageRatePerHour.toFixed(1)}/sa`
      : null;
  const balanceAndRate = [balanceText, rateText].filter(Boolean).join(' · ');
  const vramText = vmActive ? formatVramText(status.hardware) : null;
  const countdownText = vmActive
    ? computeOnly
      ? formatCountdownText(status.computeIdleRemainingSec, 'Kapanışa')
      : aiRunning
        ? formatCountdownText(status.aiIdleRemainingSec, 'AI')
        : null
    : null;
  const activeJobsText =
    vmActive && typeof status.activeComputeJobs === 'number' && status.activeComputeJobs > 0
      ? `${status.activeComputeJobs} iş`
      : null;

  const autoOffloadEnabled = status.autoOffloadEnabled ?? true;
  const isTransitioning = busy || stopping || aiStarting || aiStopping || pendingAction !== null;
  const showVariantSelector =
    !busy &&
    !stopping &&
    (!vmActive || (supportsComputeControls && !aiRunning && !aiStarting && !aiStopping));

  return (
    <div className="sv-colab-bar" role="status">
      <div className="sv-colab-bar-left">
        <span
          className={`sv-colab-dot ${
            isTransitioning
              ? 'is-busy'
              : vmActive && computeOnly
                ? 'is-compute'
                : vmActive
                  ? 'is-running'
                  : hasError
                    ? 'is-error'
                    : ''
          }`}
          aria-hidden="true"
        />
        <span className="sv-colab-label">{statusText}</span>
        {balanceAndRate && <span className="sv-colab-meta">{balanceAndRate}</span>}
        {vramText && <span className="sv-colab-meta">{vramText}</span>}
        {countdownText && <span className="sv-colab-meta">{countdownText}</span>}
        {activeJobsText && <span className="sv-colab-meta is-jobs">{activeJobsText}</span>}
      </div>

      <div className="sv-colab-actions">
        {showVariantSelector && (
          <div className="sv-colab-seg">
            <button
              type="button"
              className={`sv-colab-seg-btn${selectedVariant === 'original' ? ' is-active' : ''}`}
              onClick={() => handleSelectVariant('original')}
            >
              Orijinal
            </button>
            <button
              type="button"
              className={`sv-colab-seg-btn${selectedVariant === 'uncensored' ? ' is-active' : ''}`}
              onClick={() => handleSelectVariant('uncensored')}
            >
              Sansürsüz
            </button>
          </div>
        )}

        {supportsComputeControls && vmActive && !busy && !stopping && (
          <button
            type="button"
            className={`sv-colab-btn${autoOffloadEnabled ? ' is-active' : ''}`}
            disabled={pendingAction !== null}
            onClick={() => void handleToggleAutoOffload()}
          >
            {autoOffloadEnabled ? 'Oto: Açık' : 'Oto: Kapalı'}
          </button>
        )}

        {supportsComputeControls && vmActive && !busy && !stopping && aiRunning && (
          <button
            type="button"
            className="sv-colab-btn is-warn"
            disabled={aiStopping || pendingAction !== null}
            onClick={() => void handleAiStop()}
          >
            AI Durdur
          </button>
        )}

        {supportsComputeControls &&
          vmActive &&
          !busy &&
          !stopping &&
          !aiRunning &&
          !aiStarting &&
          !aiStopping && (
            <button
              type="button"
              className="sv-colab-btn is-active"
              disabled={pendingAction !== null}
              onClick={() => void handleAiStart(selectedVariant)}
            >
              AI Başlat
            </button>
          )}

        {vmActive && !busy && !stopping && aiRunning && (
          <button
            type="button"
            className="sv-colab-btn"
            disabled={aiStopping || pendingAction !== null}
            onClick={() => void handleStart(otherVariant)}
          >
            {otherVariant === 'uncensored' ? 'Sansürsüz' : 'Orijinal'}
          </button>
        )}

        {vmActive || busy ? (
          <button
            type="button"
            className="sv-colab-btn is-danger"
            disabled={stopping || pendingAction === 'stop'}
            onClick={() => void handleStop()}
          >
            {busy ? 'İptal' : 'Kapat'}
          </button>
        ) : (
          <>
            {supportsComputeControls && (
              <button
                type="button"
                className="sv-colab-btn is-compute"
                disabled={stopping || pendingAction !== null}
                onClick={() => void handleComputeStart()}
              >
                İşlem Gücü
              </button>
            )}
            <button
              type="button"
              className="sv-colab-btn"
              disabled={stopping || pendingAction !== null}
              onClick={() => void handleStart(selectedVariant)}
            >
              {hasError ? 'Tekrar' : 'Başlat'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
