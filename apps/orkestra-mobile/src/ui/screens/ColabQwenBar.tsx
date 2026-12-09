import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { RemoteApi } from '@/core/wire-client';
import { pushOverlayBack } from '../overlay-back';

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

function formatGpuVramText(hardware: MobileColabHardwareInfo | null | undefined): string | null {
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

function formatCpuRamText(hardware: MobileColabHardwareInfo | null | undefined): string | null {
  if (!hardware) return null;
  const cpuPart = hardware.cpuCores !== null ? `${hardware.cpuCores} çekirdek` : null;
  const ramPart = hardware.ramGb !== null ? `${Math.round(hardware.ramGb)} GB` : null;
  const combined = [cpuPart, ramPart].filter(Boolean).join(' · ');
  return combined || null;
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
  const [sheetOpen, setSheetOpen] = useState(false);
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
      serverVariantChanged ||
      (!userPinnedVariantRef.current && (aiIsRunning || prevServerVariant === null))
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
  }, [fetchStatus, isQwenColab]);

  useEffect(() => {
    const fastPoll =
      (phase !== undefined && isBusyPhase(phase)) ||
      phase === 'stopping' ||
      aiStatus === 'starting' ||
      aiStatus === 'stopping';
    const intervalMs = fastPoll ? 2000 : sheetOpen || isColabActive ? 5000 : 15000;
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [aiStatus, fetchStatus, isColabActive, phase, sheetOpen]);

  useEffect(() => {
    if (!sheetOpen) return;
    return pushOverlayBack(() => setSheetOpen(false));
  }, [sheetOpen]);

  useEffect(() => {
    if (!sheetOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSheetOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sheetOpen]);

  const handleToggleSheet = useCallback(() => {
    setSheetOpen((prev) => {
      const next = !prev;
      if (next) {
        void fetchStatus(true);
      }
      return next;
    });
  }, [fetchStatus]);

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
      const next = (await api.call('agents.colabComputeStart', undefined)) as MobileColabQwenStatus;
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
      const next = (await api.call('agents.colabQwenStop', undefined)) as MobileColabQwenStatus;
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

  const supportsComputeControls = status ? status.aiStatus !== undefined : true;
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
    status && (status.aiStatus ? status.aiStatus === 'running' : status.phase === 'running')
  );
  const hasError = status?.phase === 'error';
  const isTransitioning = busy || stopping || aiStarting || aiStopping || pendingAction !== null;

  const gpuShort = status?.hardware?.gpuShort || null;
  const currentVariant: MobileColabQwenVariant =
    status?.variant === 'uncensored' ? 'uncensored' : 'original';
  const otherVariant: MobileColabQwenVariant =
    currentVariant === 'uncensored' ? 'original' : 'uncensored';
  const variantLabel = currentVariant === 'uncensored' ? 'Sansürsüz' : 'Orijinal';

  const chipLabel = isTransitioning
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

  const balanceText =
    status && status.balanceUnits !== null ? `${Math.round(status.balanceUnits)} birim` : null;
  const rateText =
    vmActive && status && status.usageRatePerHour !== null && status.usageRatePerHour > 0
      ? `${status.usageRatePerHour.toFixed(1)}/sa`
      : null;
  const balanceAndRate = [balanceText, rateText].filter(Boolean).join(' · ');

  const gpuVramText = vmActive ? formatGpuVramText(status?.hardware) : null;
  const cpuRamText = vmActive ? formatCpuRamText(status?.hardware) : null;
  const countdownText = vmActive
    ? computeOnly
      ? formatCountdownText(status?.computeIdleRemainingSec, 'Kapanışa')
      : aiRunning
        ? formatCountdownText(status?.aiIdleRemainingSec, 'AI')
        : null
    : null;
  const activeJobsCount =
    vmActive && typeof status?.activeComputeJobs === 'number' ? status.activeComputeJobs : 0;
  const autoOffloadEnabled = status?.autoOffloadEnabled ?? true;
  const computeTimeoutMins = status?.computeIdleTimeoutMinutes ?? 30;
  const aiTimeoutMins = status?.aiIdleTimeoutMinutes ?? 60;
  const hasVariantDiff = aiRunning && selectedVariant !== currentVariant;

  const dotStateClass = isTransitioning
    ? 'is-busy'
    : vmActive
      ? 'is-running'
      : hasError
        ? 'is-error'
        : '';

  const chipStateClass = isTransitioning
    ? 'is-busy'
    : vmActive
      ? 'is-active'
      : hasError
        ? 'is-error'
        : '';

  const aiBadge = aiStarting
    ? { label: 'Başlatılıyor…', stateClass: 'is-busy' }
    : aiStopping
      ? { label: 'Durduruluyor…', stateClass: 'is-warn' }
      : aiRunning
        ? { label: `Aktif · ${variantLabel}`, stateClass: 'is-running' }
        : status?.aiStatus === 'error'
          ? { label: 'Hata', stateClass: 'is-error' }
          : { label: 'Kapalı · VRAM boş', stateClass: '' };

  const handleSwitchVariant = (targetVariant: MobileColabQwenVariant) => {
    if (supportsComputeControls) {
      void handleAiStart(targetVariant);
    } else {
      void handleStart(targetVariant);
    }
  };

  const sheetNode = sheetOpen ? (
    <div
      className="sv-colab-sheet-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          setSheetOpen(false);
        }
      }}
    >
      <div
        className="sv-colab-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Google Colab kontrol paneli"
      >
        <div className="sv-colab-sheet-handle" aria-hidden="true" />

        <div className="sv-colab-sheet-head">
          <div className="sv-colab-sheet-title-wrap">
            <span className={`sv-colab-dot ${dotStateClass}`} aria-hidden="true" />
            <div className="sv-colab-sheet-title">{headerTitle}</div>
          </div>
          <div className="sv-colab-sheet-head-right">
            {balanceAndRate && <span className="sv-colab-meta">{balanceAndRate}</span>}
            <button
              type="button"
              className="sv-colab-close"
              aria-label="Kapat"
              onClick={() => setSheetOpen(false)}
            >
              ×
            </button>
          </div>
        </div>

        <div className="sv-colab-sheet-body">
          {hasError && (status?.error || status?.stageLabel) && (
            <div className="sv-colab-notice is-error">{status?.error || status?.stageLabel}</div>
          )}

          {!vmActive && !busy && !stopping && status?.autoStopNotice && (
            <div className="sv-colab-notice is-info">{status.autoStopNotice}</div>
          )}

          {vmActive && (gpuVramText || cpuRamText || countdownText || activeJobsCount > 0) && (
            <div className="sv-colab-telemetry">
              {(gpuVramText || cpuRamText) && (
                <div className="sv-colab-telemetry-row">
                  {gpuVramText && <span className="sv-colab-telemetry-strong">{gpuVramText}</span>}
                  {cpuRamText && <span className="sv-colab-telemetry-muted">{cpuRamText}</span>}
                </div>
              )}
              {(countdownText || activeJobsCount > 0) && (
                <div className="sv-colab-telemetry-row">
                  {countdownText ? (
                    <span className="sv-colab-telemetry-muted">{countdownText}</span>
                  ) : (
                    <span />
                  )}
                  {activeJobsCount > 0 && (
                    <span className="sv-colab-meta is-jobs">{activeJobsCount} aktif iş</span>
                  )}
                </div>
              )}
            </div>
          )}

          {busy || stopping ? (
            <div className="sv-colab-stack">
              <div className="sv-colab-notice is-info">
                {status?.stageLabel ||
                  (stopping ? 'Makine kapatılıyor…' : 'Colab makinesi hazırlanıyor…')}
              </div>
              <button
                type="button"
                className="sv-colab-btn is-danger is-full"
                disabled={stopping || pendingAction === 'stop'}
                onClick={() => void handleStop()}
              >
                İptal Et / Kapat
              </button>
            </div>
          ) : !vmActive ? (
            <div className="sv-colab-stack">
              {supportsComputeControls && (
                <button
                  type="button"
                  className="sv-colab-btn is-primary is-full"
                  disabled={pendingAction !== null}
                  onClick={() => void handleComputeStart()}
                >
                  {pendingAction === 'compute_start' ? 'Colab Açılıyor…' : 'Colab Aç (İşlem Gücü)'}
                </button>
              )}

              <div className="sv-colab-card">
                <div className="sv-colab-card-row">
                  <div className="sv-colab-seg is-grow">
                    <button
                      type="button"
                      disabled={pendingAction !== null}
                      className={`sv-colab-seg-btn${selectedVariant === 'original' ? ' is-active' : ''}`}
                      onClick={() => handleSelectVariant('original')}
                    >
                      Orijinal
                    </button>
                    <button
                      type="button"
                      disabled={pendingAction !== null}
                      className={`sv-colab-seg-btn${selectedVariant === 'uncensored' ? ' is-active is-emerald' : ''}`}
                      onClick={() => handleSelectVariant('uncensored')}
                    >
                      Sansürsüz
                    </button>
                  </div>

                  <button
                    type="button"
                    className="sv-colab-btn"
                    disabled={pendingAction !== null}
                    onClick={() => void handleStart(selectedVariant)}
                  >
                    {hasError ? 'Tekrar Dene' : 'Colab + AI Aç'}
                  </button>
                </div>
              </div>

              <div className="sv-colab-footer-note">
                Otomatik kapanma: {computeTimeoutMins} dk işlem · {aiTimeoutMins} dk AI
              </div>
            </div>
          ) : (
            <div className="sv-colab-stack">
              <div className="sv-colab-card">
                <div className="sv-colab-card-head">
                  <span className="sv-colab-card-title">Yapay Zekâ (Qwen 4)</span>
                  <span className={`sv-colab-badge ${aiBadge.stateClass}`}>{aiBadge.label}</span>
                </div>

                <div className="sv-colab-seg is-grid">
                  <button
                    type="button"
                    disabled={aiStarting || aiStopping || pendingAction !== null}
                    className={`sv-colab-seg-btn${selectedVariant === 'original' ? ' is-active' : ''}`}
                    onClick={() => handleSelectVariant('original')}
                  >
                    Orijinal
                  </button>
                  <button
                    type="button"
                    disabled={aiStarting || aiStopping || pendingAction !== null}
                    className={`sv-colab-seg-btn${selectedVariant === 'uncensored' ? ' is-active is-emerald' : ''}`}
                    onClick={() => handleSelectVariant('uncensored')}
                  >
                    Sansürsüz
                  </button>
                </div>

                {aiStarting || aiStopping ? (
                  <div className="sv-colab-notice is-info">
                    {aiStarting ? 'Qwen 4 başlatılıyor…' : 'Qwen 4 durduruluyor…'}
                  </div>
                ) : aiRunning ? (
                  <div className="sv-colab-btn-row">
                    {supportsComputeControls && (
                      <button
                        type="button"
                        className="sv-colab-btn is-warn is-grow"
                        disabled={pendingAction !== null}
                        onClick={() => void handleAiStop()}
                      >
                        AI&apos;ı Durdur
                      </button>
                    )}
                    <button
                      type="button"
                      className="sv-colab-btn is-grow"
                      disabled={pendingAction !== null}
                      onClick={() =>
                        handleSwitchVariant(hasVariantDiff ? selectedVariant : otherVariant)
                      }
                    >
                      {hasVariantDiff
                        ? 'Sürüme Geç'
                        : otherVariant === 'uncensored'
                          ? 'Sansürsüze Geç'
                          : 'Orijinale Geç'}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="sv-colab-btn is-primary is-full"
                    disabled={pendingAction !== null}
                    onClick={() => handleSwitchVariant(selectedVariant)}
                  >
                    AI&apos;ı Aktif Et
                  </button>
                )}
              </div>

              {supportsComputeControls && (
                <button
                  type="button"
                  className="sv-colab-toggle"
                  disabled={pendingAction !== null}
                  onClick={() => void handleToggleAutoOffload()}
                >
                  <span className="sv-colab-toggle-label">Ağır işleri Colab&apos;a yönlendir</span>
                  <span className={`sv-colab-toggle-pill${autoOffloadEnabled ? ' is-on' : ''}`}>
                    {autoOffloadEnabled ? 'Açık' : 'Kapalı'}
                  </span>
                </button>
              )}

              <button
                type="button"
                className="sv-colab-btn is-danger is-full"
                disabled={pendingAction !== null}
                onClick={() => void handleStop()}
              >
                Makineyi Kapat
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  ) : null;

  return (
    <>
      <button
        type="button"
        className={`sv-colab-chip${chipStateClass ? ` ${chipStateClass}` : ''}`}
        aria-label={`Google Colab durumu: ${headerTitle}`}
        aria-expanded={sheetOpen}
        aria-haspopup="dialog"
        onClick={handleToggleSheet}
      >
        <span className={`sv-colab-dot ${dotStateClass}`} aria-hidden="true" />
        <span className="sv-colab-chip-label">{chipLabel}</span>
      </button>
      {sheetNode && typeof document !== 'undefined' ? createPortal(sheetNode, document.body) : null}
    </>
  );
}
