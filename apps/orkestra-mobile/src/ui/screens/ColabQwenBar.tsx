import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { triggerHaptic } from '@/core/native-bridge';
import {
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import {
  AlertCircleIcon,
  ChevronDownIcon,
  PlusIcon,
  RefreshIcon,
  ServerIcon,
  SparklesIcon,
  SquareStopIcon,
  XIcon,
} from '../icons';
import { Button, Chip, Sheet } from '../kit';

type ColabQwenVariant = 'original' | 'uncensored';
type ColabAiFamily = 'qwen' | 'deepseek' | 'deepseek41' | 'deepseek41_1214';
type ColabAiStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
type ColabOffloadMode = 'hybrid' | 'colab_all' | 'off';
type ColabGpuTier =
  | 'T4'
  | 'T4_HM'
  | 'L4'
  | 'A100'
  | 'A100_HM'
  | 'G4'
  | 'H100'
  | 'V5E1'
  | 'V6E1'
  | 'CPU'
  | 'CPU_HM';

interface ColabHardwareInfo {
  gpuName: string | null;
  gpuShort: string | null;
  vramTotalMb: number | null;
  vramUsedMb: number | null;
  gpuUtilPct: number | null;
  cpuCores: number | null;
  ramGb: number | null;
  ramUsedGb?: number | null;
  ramFreeGb?: number | null;
  diskTotalGb?: number | null;
  diskUsedGb?: number | null;
  diskFreeGb?: number | null;
}

interface ColabAccountInfo {
  id: string;
  label: string;
  balanceUnits: number | null;
  usageRatePerHour?: number | null;
  activeAssignments?: number | null;
  error?: string | null;
}

interface ColabWorkSlot {
  id?: string;
  active: boolean;
  phase: 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
  account: string | null;
  session?: string;
  machine: ColabGpuTier | null;
  stageLabel: string;
  error: string | null;
  hardware: ColabHardwareInfo | null;
  guardActive?: boolean;
  startedAt?: number | null;
  startBalance?: number | null;
  updatedAt?: number;
}

interface ColabWorkspaceJobItem {
  jobId: string;
  name: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  movedFrom: string | null;
  movable: boolean;
}

interface ColabWorkspaceJobsEntry {
  workspaceId: string;
  label: string;
  isDefault: boolean;
  isMain: boolean;
  error: string | null;
  jobs: ColabWorkspaceJobItem[];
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
  variant: ColabQwenVariant;
  stageLabel: string;
  balanceUnits: number | null;
  usageRatePerHour: number | null;
  activeSession: boolean;
  tunnelOpen: boolean;
  serverHealthy: boolean;
  error: string | null;
  updatedAt: number;
  aiStatus?: ColabAiStatus;
  autoOffloadEnabled?: boolean;
  offloadMode?: ColabOffloadMode;
  computeIdleTimeoutMinutes?: number;
  aiIdleTimeoutMinutes?: number;
  lastComputeActivityAt?: number | null;
  lastAiActivityAt?: number | null;
  computeIdleRemainingSec?: number | null;
  aiIdleRemainingSec?: number | null;
  activeComputeJobs?: number;
  hardware?: ColabHardwareInfo | null;
  vmGuardActive?: boolean;
  autoStopNotice?: string | null;
  machine?: ColabGpuTier | null;
  measuredRatesPerHour?: Record<string, number>;
  account?: string | null;
  family?: ColabAiFamily;
  mainRole?: 'ai' | 'media';
  accounts?: ColabAccountInfo[];
  workSlot?: ColabWorkSlot | null;
  workSlots?: ColabWorkSlot[];
  defaultWorkSlotId?: string | null;
  mainSharedAsWork?: boolean;
}

interface ResourceMetric {
  key: 'vram' | 'ram' | 'disk';
  label: string;
  usedGb: number | null;
  totalGb: number | null;
  percent: number | null;
}

interface ColabMachineChip {
  id: ColabGpuTier;
  short: string;
  name: string;
  spec: string;
  approxRate: number;
}

const COLAB_MACHINE_CHIPS: readonly ColabMachineChip[] = [
  { id: 'T4', short: 'T4', name: 'T4', spec: '16 GB VRAM', approxRate: 1.2 },
  {
    id: 'T4_HM',
    short: 'T4+',
    name: 'T4 · Yüksek RAM',
    spec: '16 GB VRAM · Yüksek RAM',
    approxRate: 1.3,
  },
  { id: 'L4', short: 'L4', name: 'L4', spec: '24 GB VRAM', approxRate: 1.7 },
  { id: 'A100', short: 'A100', name: 'A100', spec: '40 GB VRAM', approxRate: 5.4 },
  {
    id: 'A100_HM',
    short: 'A100+',
    name: 'A100 · Yüksek RAM',
    spec: '40 GB VRAM · Yüksek RAM',
    approxRate: 5.6,
  },
  { id: 'G4', short: 'G4', name: 'G4 · RTX PRO 6000', spec: '96 GB VRAM', approxRate: 12.35 },
  { id: 'H100', short: 'H100', name: 'H100', spec: '80 GB VRAM', approxRate: 18 },
  { id: 'V5E1', short: 'TPU v5e', name: 'TPU v5e', spec: 'Google TPU', approxRate: 2.9 },
  { id: 'V6E1', short: 'TPU v6e', name: 'TPU v6e', spec: 'Google TPU', approxRate: 4.1 },
  { id: 'CPU', short: 'CPU', name: 'CPU', spec: 'Ekran kartsız', approxRate: 0.08 },
  {
    id: 'CPU_HM',
    short: 'CPU+',
    name: 'CPU · Yüksek RAM',
    spec: 'Ekran kartsız · Yüksek RAM',
    approxRate: 0.14,
  },
];

const AI_FAMILIES: ReadonlyArray<{ id: ColabAiFamily; label: string }> = [
  { id: 'qwen', label: 'Qwen 4' },
  { id: 'deepseek', label: 'DeepSeek V4' },
  { id: 'deepseek41', label: 'DeepSeek V4.1' },
  { id: 'deepseek41_1214', label: 'DeepSeek V4.1 1214' },
];

const IDLE_TIMEOUT_OPTIONS: readonly number[] = [30, 60, 120, 240, 480, 720];

const MAIN_WORKSPACE_ID = 'main';

function isBusyPhase(phase: MobileColabQwenStatus['phase'] | undefined): boolean {
  return (
    phase === 'starting_vm' ||
    phase === 'uploading_engine' ||
    phase === 'downloading_model' ||
    phase === 'starting_server' ||
    phase === 'opening_tunnel'
  );
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatGbNum(value: number): string {
  return round1(value).toLocaleString('tr-TR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 1,
  });
}

function formatUnits(value: number): string {
  return value.toLocaleString('tr-TR', {
    minimumFractionDigits: value < 1 ? 2 : 1,
    maximumFractionDigits: 2,
  });
}

function formatIdleMinutes(mins: number): string {
  return `${mins} dk`;
}

function formatCountdown(seconds: number | null | undefined, prefix: string): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return null;
  const mins = Math.max(0, Math.ceil(seconds / 60));
  return `${prefix}: ${mins} dk`;
}

function machineShortOf(tier: ColabGpuTier | null | undefined): string | null {
  if (!tier) return null;
  return COLAB_MACHINE_CHIPS.find((m) => m.id === tier)?.short ?? tier;
}

function machineNameOf(tier: ColabGpuTier | null | undefined): string {
  if (!tier) return 'Colab';
  return COLAB_MACHINE_CHIPS.find((m) => m.id === tier)?.name ?? tier;
}

function slotIdOf(slot: ColabWorkSlot, fallbackIndex: number): string {
  return slot.id ?? slot.session ?? `sovra-is-${fallbackIndex + 1}`;
}

function workSlotsOf(status: MobileColabQwenStatus | null): ColabWorkSlot[] {
  if (!status) return [];
  if (Array.isArray(status.workSlots)) return status.workSlots;
  const single = status.workSlot;
  return single && (single.active || single.phase !== 'stopped') ? [single] : [];
}

function buildResourceMetrics(hardware: ColabHardwareInfo | null | undefined): ResourceMetric[] {
  if (!hardware) return [];
  const rows: ResourceMetric[] = [];

  if (hardware.vramTotalMb !== null && hardware.vramTotalMb > 0) {
    const totalGb = round1(hardware.vramTotalMb / 1024);
    const usedGb =
      hardware.vramUsedMb !== null && hardware.vramUsedMb >= 0
        ? Math.min(totalGb, round1(hardware.vramUsedMb / 1024))
        : null;
    const percent =
      usedGb !== null && totalGb > 0
        ? Math.min(100, Math.max(0, Math.round((usedGb / totalGb) * 100)))
        : null;
    rows.push({ key: 'vram', label: 'VRAM', usedGb, totalGb, percent });
  }

  if (hardware.ramGb !== null && hardware.ramGb > 0) {
    const totalGb = round1(hardware.ramGb);
    const hasUsed =
      hardware.ramUsedGb !== null && hardware.ramUsedGb !== undefined && hardware.ramUsedGb >= 0;
    const hasFree =
      hardware.ramFreeGb !== null && hardware.ramFreeGb !== undefined && hardware.ramFreeGb >= 0;
    const usedGb = hasUsed
      ? Math.min(totalGb, round1(hardware.ramUsedGb!))
      : hasFree
        ? Math.max(0, round1(totalGb - Math.min(totalGb, round1(hardware.ramFreeGb!))))
        : null;
    const percent =
      usedGb !== null && totalGb > 0
        ? Math.min(100, Math.max(0, Math.round((usedGb / totalGb) * 100)))
        : null;
    rows.push({ key: 'ram', label: 'RAM', usedGb, totalGb, percent });
  }

  if (
    hardware.diskTotalGb !== null &&
    hardware.diskTotalGb !== undefined &&
    hardware.diskTotalGb > 0
  ) {
    const totalGb = round1(hardware.diskTotalGb);
    const hasUsed =
      hardware.diskUsedGb !== null && hardware.diskUsedGb !== undefined && hardware.diskUsedGb >= 0;
    const hasFree =
      hardware.diskFreeGb !== null && hardware.diskFreeGb !== undefined && hardware.diskFreeGb >= 0;
    const usedGb = hasUsed
      ? Math.min(totalGb, round1(hardware.diskUsedGb!))
      : hasFree
        ? Math.max(0, round1(totalGb - Math.min(totalGb, round1(hardware.diskFreeGb!))))
        : null;
    const percent =
      usedGb !== null && totalGb > 0
        ? Math.min(100, Math.max(0, Math.round((usedGb / totalGb) * 100)))
        : null;
    rows.push({ key: 'disk', label: 'SSD', usedGb, totalGb, percent });
  }

  return rows;
}

function resourceTone(percent: number | null): string {
  if (percent === null) return '';
  if (percent >= 90) return 'is-danger';
  if (percent >= 72) return 'is-warn';
  return 'is-ok';
}

function isColabStatusPayload(value: unknown): value is MobileColabQwenStatus {
  return Boolean(value && typeof value === 'object' && 'phase' in value);
}

function familyLabel(family: ColabAiFamily): string {
  return AI_FAMILIES.find((item) => item.id === family)?.label ?? 'Qwen 4';
}

function ResourceBars(props: { hardware: ColabHardwareInfo | null | undefined }) {
  const metrics = buildResourceMetrics(props.hardware);
  if (metrics.length === 0) return null;
  return (
    <div className="sv-colab-bars">
      {metrics.map((metric) => {
        const valueText =
          metric.totalGb === null
            ? '—'
            : metric.usedGb !== null
              ? `${formatGbNum(metric.usedGb)} / ${formatGbNum(metric.totalGb)} GB`
              : `${formatGbNum(metric.totalGb)} GB`;
        return (
          <div key={metric.key} className="sv-colab-bar-row">
            <div className="sv-colab-bar-meta">
              <span className="sv-colab-bar-label">{metric.label}</span>
              <span className="sv-colab-bar-val">
                {valueText}
                {metric.percent !== null ? ` · %${metric.percent}` : ''}
              </span>
            </div>
            <div className="sv-colab-bar-track" aria-hidden="true">
              <span
                className={`sv-colab-bar-fill ${resourceTone(metric.percent)}`}
                style={{ width: `${metric.percent ?? 0}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function MobileColabQwenBar(props: {
  api: RemoteApi;
  providerId: string | null | undefined;
}) {
  const { api, providerId } = props;
  const isQwenColab = providerId === 'qwen-colab';

  const callRemote = useCallback(
    (path: string, input?: unknown) =>
      (api.call as (p: string, i: unknown) => Promise<unknown>)(path, input),
    [api]
  );

  const [sheetOpen, setSheetOpen] = useState(false);
  const [status, setStatus] = useState<MobileColabQwenStatus | null>(null);
  const [jobsByWorkspace, setJobsByWorkspace] = useState<ColabWorkspaceJobsEntry[]>([]);
  const [selectedFamily, setSelectedFamily] = useState<ColabAiFamily>('qwen');
  const [selectedVariant, setSelectedVariant] = useState<ColabQwenVariant>('original');
  const [selectedNewGpu, setSelectedNewGpu] = useState<ColabGpuTier>('T4');
  const [selectedNewAccount, setSelectedNewAccount] = useState<string>('ana');
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [refreshingHw, setRefreshingHw] = useState(false);
  const [closingSlotId, setClosingSlotId] = useState<string | null>(null);
  const [moveTargetId, setMoveTargetId] = useState<string>('');
  const [confirmMainStop, setConfirmMainStop] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

  const lastServerSelectionRef = useRef<{
    family: ColabAiFamily;
    variant: ColabQwenVariant;
  } | null>(null);
  const userPinnedSelectionRef = useRef(false);
  const jobsUnsupportedRef = useRef(false);

  const applyServerStatus = useCallback((next: MobileColabQwenStatus) => {
    setStatus(next);

    if (Array.isArray(next.accounts) && next.accounts.length > 0) {
      setSelectedNewAccount((prev) =>
        next.accounts!.some((a) => a.id === prev) ? prev : next.accounts![0]!.id
      );
    }

    const nextVariant: ColabQwenVariant = next.variant === 'uncensored' ? 'uncensored' : 'original';
    const nextFamily: ColabAiFamily =
      next.family === 'deepseek' ||
      next.family === 'deepseek41' ||
      next.family === 'deepseek41_1214'
        ? next.family
        : 'qwen';

    const shouldSync =
      next.phase === 'running' ||
      next.phase === 'compute_only' ||
      next.activeSession ||
      isBusyPhase(next.phase);
    if (!shouldSync) return;

    const prev = lastServerSelectionRef.current;
    lastServerSelectionRef.current = { family: nextFamily, variant: nextVariant };

    const aiIsRunning = next.aiStatus ? next.aiStatus === 'running' : next.phase === 'running';
    const changed = prev !== null && (prev.family !== nextFamily || prev.variant !== nextVariant);

    if (changed || (!userPinnedSelectionRef.current && (aiIsRunning || prev === null))) {
      userPinnedSelectionRef.current = false;
      setSelectedFamily(nextFamily);
      setSelectedVariant(nextVariant);
    }
  }, []);

  const fetchStatus = useCallback(
    async (options: { refresh?: boolean; refreshHardware?: boolean } = {}) => {
      if (options.refreshHardware) setRefreshingHw(true);
      try {
        const payload =
          options.refresh || options.refreshHardware
            ? {
                ...(options.refresh ? { refresh: true } : {}),
                ...(options.refreshHardware ? { refreshHardware: true } : {}),
              }
            : undefined;
        const raw = await callRemote('agents.colabQwenStatus', payload);
        const unwrapped = unwrapResult(raw);
        if (isColabStatusPayload(unwrapped)) {
          applyServerStatus(unwrapped);
        }
      } catch {
        // Eski sunucu veya geçici bağlantı kopması durumunda mevcut durumu koru.
      } finally {
        if (options.refreshHardware) setRefreshingHw(false);
      }
    },
    [applyServerStatus, callRemote]
  );

  const fetchWorkspaceJobs = useCallback(async () => {
    if (jobsUnsupportedRef.current) return;
    try {
      const raw = await callRemote('agents.colabWorkspaceJobs', undefined);
      const unwrapped = unwrapResult(raw);
      if (Array.isArray(unwrapped)) {
        setJobsByWorkspace(unwrapped as ColabWorkspaceJobsEntry[]);
      }
    } catch (cause) {
      if (isUnsupportedProcedureError(cause)) {
        jobsUnsupportedRef.current = true;
      }
    }
  }, [callRemote]);

  const slots = useMemo(() => workSlotsOf(status), [status]);
  const activeSlots = useMemo(() => slots.filter((s) => s.active), [slots]);
  const slotsTransitioning = useMemo(
    () => slots.some((s) => s.phase === 'starting' || s.phase === 'stopping'),
    [slots]
  );

  const phase = status?.phase;
  const aiStatus = status?.aiStatus;
  const vmActive = Boolean(
    status &&
    (status.activeSession || status.phase === 'running' || status.phase === 'compute_only')
  );
  const busy = isBusyPhase(phase);
  const stopping = phase === 'stopping';
  const aiStarting = aiStatus === 'starting';
  const aiStopping = aiStatus === 'stopping';
  const aiRunning = Boolean(
    status && (status.aiStatus ? status.aiStatus === 'running' : status.phase === 'running')
  );
  const hasAnyActiveDevice = vmActive || activeSlots.length > 0;
  const hasAnyTransitioning =
    busy || stopping || aiStarting || aiStopping || slotsTransitioning || pendingAction !== null;

  useEffect(() => {
    void fetchStatus({ refresh: isQwenColab });
  }, [fetchStatus, isQwenColab]);

  useEffect(() => {
    const fast = busy || stopping || aiStarting || aiStopping || slotsTransitioning;
    const intervalMs = sheetOpen ? 5_000 : fast ? 2_500 : hasAnyActiveDevice ? 6_000 : 15_000;
    const timer = window.setInterval(() => {
      void fetchStatus({ refreshHardware: sheetOpen });
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [
    aiStarting,
    aiStopping,
    busy,
    fetchStatus,
    hasAnyActiveDevice,
    sheetOpen,
    slotsTransitioning,
    stopping,
  ]);

  useEffect(() => {
    if (!sheetOpen || !hasAnyActiveDevice) return;
    void fetchWorkspaceJobs();
    const timer = window.setInterval(() => {
      void fetchWorkspaceJobs();
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [fetchWorkspaceJobs, hasAnyActiveDevice, sheetOpen]);

  useEffect(() => {
    if (!sheetOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSheetOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sheetOpen]);

  const runAction = useCallback(
    async (
      key: string,
      procedure: string,
      input: unknown,
      options?: { successNote?: string; resetSelectionPin?: boolean }
    ) => {
      triggerHaptic('light');
      setPendingAction(key);
      setNotice(null);
      try {
        const raw = await callRemote(procedure, input);
        const unwrapped = unwrapResult(raw);
        if (isColabStatusPayload(unwrapped)) {
          if (options?.resetSelectionPin) userPinnedSelectionRef.current = false;
          applyServerStatus(unwrapped);
        } else if (
          unwrapped &&
          typeof unwrapped === 'object' &&
          'status' in unwrapped &&
          isColabStatusPayload((unwrapped as { status?: unknown }).status)
        ) {
          const closeRes = unwrapped as {
            status: MobileColabQwenStatus;
            moved?: Array<{ jobId: string; name: string }>;
            failed?: Array<{ jobId: string; name: string; reason: string }>;
            movedTo?: string | null;
          };
          applyServerStatus(closeRes.status);
          const parts: string[] = [];
          if (closeRes.moved && closeRes.moved.length > 0) {
            parts.push(`${closeRes.moved.length} iş ${closeRes.movedTo ?? 'diğer alana'} taşındı`);
          }
          if (closeRes.failed && closeRes.failed.length > 0) {
            parts.push(`${closeRes.failed.length} iş taşınamadı`);
          }
          if (parts.length > 0) {
            setNotice({ tone: 'info', text: parts.join(' · ') });
          }
        } else if (options?.successNote) {
          setNotice({ tone: 'info', text: options.successNote });
        }
        if (sheetOpen) void fetchWorkspaceJobs();
      } catch (cause) {
        setNotice({ tone: 'error', text: describeCallError(cause) });
        void fetchStatus({ refresh: true, refreshHardware: sheetOpen });
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus, callRemote, fetchStatus, fetchWorkspaceJobs, sheetOpen]
  );

  const handleOpenSheet = useCallback(() => {
    triggerHaptic('light');
    setSheetOpen(true);
    setClosingSlotId(null);
    setConfirmMainStop(false);
    void fetchStatus({ refresh: true, refreshHardware: true });
  }, [fetchStatus]);

  const supportsComputeControls = status ? status.aiStatus !== undefined : true;
  const hasError = status?.phase === 'error' || slots.some((s) => s.phase === 'error' && !s.active);
  const currentFamily: ColabAiFamily =
    status?.family === 'deepseek' ||
    status?.family === 'deepseek41' ||
    status?.family === 'deepseek41_1214'
      ? status.family
      : 'qwen';
  const currentVariant: ColabQwenVariant =
    status?.variant === 'uncensored' ? 'uncensored' : 'original';
  const mainRole = status?.mainRole ?? 'ai';
  const mainShared = Boolean(status?.mainSharedAsWork);
  const defaultWorkSlotId = status?.defaultWorkSlotId ?? activeSlots[0]?.id ?? null;

  const accounts = status?.accounts ?? [];
  const multiAccount = accounts.length > 1;
  const accountLabelOf = (accountId: string | null | undefined): string | null => {
    if (!multiAccount) return null;
    return accounts.find((a) => a.id === (accountId ?? 'ana'))?.label ?? accountId ?? 'Ana hesap';
  };

  const runningJobsOf = (workspaceId: string): number => {
    const entry = jobsByWorkspace.find((item) => item.workspaceId === workspaceId);
    if (entry) return entry.jobs.filter((j) => j.status === 'running').length;
    if (workspaceId === MAIN_WORKSPACE_ID && typeof status?.activeComputeJobs === 'number') {
      return status.activeComputeJobs;
    }
    return 0;
  };

  // Açık makine sayısı ve kompakt üst çip metni
  const totalActiveDevices = (vmActive ? 1 : 0) + activeSlots.length;
  const mainGpuShort = machineShortOf(status?.machine) || status?.hardware?.gpuShort || null;

  const chipLabel = useMemo(() => {
    if (hasAnyTransitioning && totalActiveDevices === 0) return 'Colab…';
    if (totalActiveDevices > 1) return `Colab · ${totalActiveDevices} cihaz`;
    if (vmActive) {
      const gpuPart = mainGpuShort ? ` ${mainGpuShort}` : '';
      const rolePart = mainRole === 'media' ? ' · Medya' : aiRunning ? ' · AI' : '';
      return `Colab${gpuPart}${rolePart}`;
    }
    if (activeSlots.length === 1) {
      const s = activeSlots[0]!;
      const gpuPart = machineShortOf(s.machine) || s.hardware?.gpuShort || null;
      return `Colab${gpuPart ? ` ${gpuPart}` : ''}`;
    }
    return 'Colab';
  }, [
    activeSlots,
    aiRunning,
    hasAnyTransitioning,
    mainGpuShort,
    mainRole,
    totalActiveDevices,
    vmActive,
  ]);

  const chipStateClass = hasAnyTransitioning
    ? 'is-busy'
    : totalActiveDevices > 0
      ? 'is-active'
      : hasError
        ? 'is-error'
        : '';

  const dotStateClass = hasAnyTransitioning
    ? 'is-busy'
    : totalActiveDevices > 0
      ? 'is-running'
      : hasError
        ? 'is-error'
        : '';

  const balanceText =
    status && status.balanceUnits !== null ? `${Math.round(status.balanceUnits)} birim` : null;
  const rateText =
    vmActive && status && status.usageRatePerHour !== null && status.usageRatePerHour > 0
      ? `${status.usageRatePerHour.toFixed(1)}/sa`
      : null;
  const sheetSubtitle = [
    totalActiveDevices > 0 ? `${totalActiveDevices} açık cihaz` : 'Hazır',
    balanceText,
    rateText,
  ]
    .filter(Boolean)
    .join(' · ');

  const hasModelDiff =
    aiRunning && (selectedFamily !== currentFamily || selectedVariant !== currentVariant);

  const moveTargetsForSlot = (slot: ColabWorkSlot, index: number) => {
    const id = slotIdOf(slot, index);
    return [
      ...slots
        .map((s, i) => ({ slot: s, id: slotIdOf(s, i), index: i }))
        .filter((item) => item.slot.active && item.id !== id)
        .map((item) => ({
          id: item.id,
          label: `Çalışma Alanı ${item.index + 1} · ${machineNameOf(item.slot.machine)}`,
        })),
      ...(vmActive
        ? [{ id: MAIN_WORKSPACE_ID, label: `Ana Makine · ${mainGpuShort ?? 'Colab'}` }]
        : []),
    ];
  };

  const handleStartCloseSlot = (slot: ColabWorkSlot, index: number) => {
    const id = slotIdOf(slot, index);
    if (closingSlotId === id) {
      setClosingSlotId(null);
      return;
    }
    setClosingSlotId(id);
    const targets = moveTargetsForSlot(slot, index);
    setMoveTargetId(targets[0]?.id ?? '');
  };

  const handleConfirmCloseSlot = (slot: ColabWorkSlot, index: number, moveJobs: boolean) => {
    const id = slotIdOf(slot, index);
    setClosingSlotId(null);
    void runAction(`close:${id}`, 'agents.colabWorkClose', {
      slotId: id,
      ...(moveJobs && moveTargetId ? { moveJobsTo: moveTargetId } : {}),
    });
  };

  const handleStartOrSwitchAi = () => {
    const payload = {
      family: selectedFamily,
      variant: selectedVariant,
      ...(!vmActive && selectedFamily !== 'qwen' ? { gpu: 'G4' as const } : {}),
    };
    if (vmActive && supportsComputeControls) {
      void runAction('ai_start', 'agents.colabAiStart', payload, { resetSelectionPin: true });
    } else {
      void runAction('qwen_start', 'agents.colabQwenStart', payload, { resetSelectionPin: true });
    }
  };

  const mainCountdown = vmActive
    ? aiRunning
      ? formatCountdown(status?.aiIdleRemainingSec, 'AI kapanışa')
      : formatCountdown(status?.computeIdleRemainingSec, 'Kapanışa')
    : null;
  const mainJobsCount = vmActive ? runningJobsOf(MAIN_WORKSPACE_ID) : 0;
  const mainRoleLabel =
    mainRole === 'media' ? 'Medya' : mainShared ? 'Ortak' : aiRunning ? 'AI' : 'İş';
  const mainIsPrimary =
    vmActive && (defaultWorkSlotId === MAIN_WORKSPACE_ID || activeSlots.length === 0);

  const autoOffloadEnabled = status?.autoOffloadEnabled ?? true;
  const offloadMode: ColabOffloadMode =
    status?.offloadMode ?? (autoOffloadEnabled ? 'hybrid' : 'off');
  const computeTimeoutMins = status?.computeIdleTimeoutMinutes ?? 120;
  const aiTimeoutMins = status?.aiIdleTimeoutMinutes ?? 60;
  const selectedNewMachineInfo =
    COLAB_MACHINE_CHIPS.find((m) => m.id === selectedNewGpu) ?? COLAB_MACHINE_CHIPS[0]!;
  const measuredRate = status?.measuredRatesPerHour?.[selectedNewGpu];

  const sheetNode = (
    <Sheet
      open={sheetOpen}
      onClose={() => setSheetOpen(false)}
      title="Google Colab"
      subtitle={sheetSubtitle}
      className="sv-colab-panel-sheet"
      headerAction={
        <button
          type="button"
          className={`sv-icon-btn${refreshingHw ? ' sv-spin' : ''}`}
          aria-label="Kaynakları yenile"
          disabled={refreshingHw}
          onClick={() => void fetchStatus({ refresh: true, refreshHardware: true })}
        >
          <RefreshIcon size={18} />
        </button>
      }
    >
      <div className="sv-colab-stack">
        {notice ? (
          <div
            className={`sv-colab-notice ${notice.tone === 'error' ? 'is-error' : 'is-info'}`}
            role={notice.tone === 'error' ? 'alert' : 'status'}
          >
            <AlertCircleIcon size={15} />
            <span>{notice.text}</span>
            <button
              type="button"
              className="sv-colab-notice-x"
              aria-label="Bildirimi kapat"
              onClick={() => setNotice(null)}
            >
              <XIcon size={14} />
            </button>
          </div>
        ) : null}

        {status?.phase === 'error' && (status.error || status.stageLabel) ? (
          <div className="sv-colab-notice is-error" role="alert">
            <AlertCircleIcon size={15} />
            <span>{status.error || status.stageLabel}</span>
          </div>
        ) : null}

        {!vmActive && !busy && !stopping && status?.autoStopNotice ? (
          <div className="sv-colab-notice is-info" role="status">
            <span>{status.autoStopNotice}</span>
          </div>
        ) : null}

        {/* BÖLÜM 1 — Açık Cihazlar & Canlı Kaynak Kullanımı */}
        <section className="sv-colab-section">
          <div className="sv-colab-section-head">
            <span className="sv-colab-section-title">Açık Cihazlar & Kaynaklar</span>
            {totalActiveDevices > 0 ? (
              <span className="sv-colab-section-meta">5 sn canlı</span>
            ) : null}
          </div>

          {!vmActive && !busy && !stopping && slots.length === 0 ? (
            <div className="sv-colab-empty-card">
              <div className="sv-colab-empty-copy">
                <ServerIcon size={18} />
                <div>
                  <strong>Açık Colab cihazı yok</strong>
                  <span>İşlem gücü veya yapay zekâ için bir makine başlat.</span>
                </div>
              </div>
              {supportsComputeControls ? (
                <Button
                  variant="primary"
                  size="sm"
                  busy={pendingAction === 'compute_start'}
                  disabled={pendingAction !== null}
                  onClick={() =>
                    void runAction('compute_start', 'agents.colabComputeStart', undefined)
                  }
                >
                  Hızlı Başlat
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="sv-colab-device-list">
              {/* Ana Makine Kartı */}
              {vmActive || busy || stopping ? (
                <article className={`sv-colab-device-card${vmActive ? ' is-live' : ' is-busy'}`}>
                  <div className="sv-colab-device-head">
                    <div className="sv-colab-device-titles">
                      <div className="sv-colab-device-name-row">
                        <span
                          className={`sv-colab-dot ${busy || stopping ? 'is-busy' : 'is-running'}`}
                          aria-hidden="true"
                        />
                        <strong>Ana Makine{mainGpuShort ? ` · ${mainGpuShort}` : ''}</strong>
                      </div>
                      <div className="sv-colab-badges">
                        <span
                          className={`sv-colab-pill is-role-${mainRole === 'media' ? 'media' : aiRunning ? 'ai' : 'work'}`}
                        >
                          {mainRoleLabel}
                        </span>
                        {mainIsPrimary ? (
                          <span className="sv-colab-pill is-primary">Birincil</span>
                        ) : null}
                        {accountLabelOf(status?.account) ? (
                          <span className="sv-colab-pill">{accountLabelOf(status?.account)}</span>
                        ) : null}
                      </div>
                    </div>

                    {busy || stopping ? (
                      <Button
                        variant="danger"
                        size="sm"
                        busy={pendingAction === 'stop'}
                        disabled={stopping || pendingAction !== null}
                        onClick={() => void runAction('stop', 'agents.colabQwenStop', undefined)}
                      >
                        İptal Et
                      </Button>
                    ) : (
                      <Button
                        variant="danger"
                        size="sm"
                        disabled={pendingAction !== null}
                        onClick={() => {
                          if (mainJobsCount > 0 && !confirmMainStop) {
                            setConfirmMainStop(true);
                            return;
                          }
                          setConfirmMainStop(false);
                          void runAction('stop', 'agents.colabQwenStop', undefined);
                        }}
                      >
                        Kapat
                      </Button>
                    )}
                  </div>

                  {busy || stopping ? (
                    <p className="sv-colab-stage-line">
                      {status?.stageLabel ||
                        (stopping ? 'Makine kapatılıyor…' : 'Makine hazırlanıyor…')}
                    </p>
                  ) : (
                    <>
                      <ResourceBars hardware={status?.hardware} />
                      <div className="sv-colab-device-foot">
                        {status?.hardware?.gpuUtilPct !== null &&
                        status?.hardware?.gpuUtilPct !== undefined ? (
                          <span>GPU %{status.hardware.gpuUtilPct}</span>
                        ) : null}
                        {mainJobsCount > 0 ? (
                          <span className="is-accent">{mainJobsCount} aktif iş</span>
                        ) : null}
                        {mainCountdown ? <span>{mainCountdown}</span> : null}
                        {mainShared && defaultWorkSlotId !== MAIN_WORKSPACE_ID ? (
                          <button
                            type="button"
                            className="sv-colab-inline-link"
                            disabled={pendingAction !== null}
                            onClick={() =>
                              void runAction('default:main', 'agents.colabWorkSetDefault', {
                                slotId: MAIN_WORKSPACE_ID,
                              })
                            }
                          >
                            Birincil Yap
                          </button>
                        ) : null}
                      </div>
                    </>
                  )}

                  {confirmMainStop ? (
                    <div className="sv-colab-confirm">
                      <span>
                        Ana makinede {mainJobsCount} aktif iş çalışıyor. Yine de kapatılsın mı?
                      </span>
                      <div className="sv-colab-confirm-actions">
                        <Button variant="ghost" size="sm" onClick={() => setConfirmMainStop(false)}>
                          Vazgeç
                        </Button>
                        <Button
                          variant="danger"
                          size="sm"
                          busy={pendingAction === 'stop'}
                          onClick={() => {
                            setConfirmMainStop(false);
                            void runAction('stop', 'agents.colabQwenStop', undefined);
                          }}
                        >
                          Evet, Kapat
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </article>
              ) : null}

              {/* Çalışma Alanı Kartları */}
              {slots.map((slot, index) => {
                const id = slotIdOf(slot, index);
                const isStarting = slot.phase === 'starting' && !slot.active;
                const isStopping = slot.phase === 'stopping';
                const isFailed = slot.phase === 'error' && !slot.active;
                const isDefault = slot.active && id === defaultWorkSlotId;
                const runningJobs = runningJobsOf(id);
                const targets = moveTargetsForSlot(slot, index);
                const gpuShort = machineShortOf(slot.machine) || slot.hardware?.gpuShort;
                const isClosingThis = closingSlotId === id;

                return (
                  <article
                    key={id}
                    className={`sv-colab-device-card${
                      slot.active
                        ? ' is-live'
                        : isFailed
                          ? ' is-error'
                          : isStarting || isStopping
                            ? ' is-busy'
                            : ''
                    }`}
                  >
                    <div className="sv-colab-device-head">
                      <div className="sv-colab-device-titles">
                        <div className="sv-colab-device-name-row">
                          <span
                            className={`sv-colab-dot ${
                              isFailed
                                ? 'is-error'
                                : isStarting || isStopping
                                  ? 'is-busy'
                                  : slot.active
                                    ? 'is-running'
                                    : ''
                            }`}
                            aria-hidden="true"
                          />
                          <strong>
                            Alan {index + 1} · {gpuShort || machineNameOf(slot.machine)}
                          </strong>
                        </div>
                        <div className="sv-colab-badges">
                          <span className="sv-colab-pill is-role-work">İş</span>
                          {isDefault ? (
                            <span className="sv-colab-pill is-primary">Birincil</span>
                          ) : null}
                          {accountLabelOf(slot.account) ? (
                            <span className="sv-colab-pill">{accountLabelOf(slot.account)}</span>
                          ) : null}
                        </div>
                      </div>

                      <div className="sv-colab-device-head-actions">
                        {slot.active && !isDefault && !isStopping ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            busy={pendingAction === `default:${id}`}
                            disabled={pendingAction !== null}
                            onClick={() =>
                              void runAction(`default:${id}`, 'agents.colabWorkSetDefault', {
                                slotId: id,
                              })
                            }
                          >
                            Birincil Yap
                          </Button>
                        ) : null}

                        {isStarting ? (
                          <Button
                            variant="danger"
                            size="sm"
                            busy={pendingAction === `close:${id}`}
                            disabled={pendingAction !== null}
                            onClick={() => handleConfirmCloseSlot(slot, index, false)}
                          >
                            İptal Et
                          </Button>
                        ) : null}

                        {isFailed ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            busy={pendingAction === `dismiss:${id}`}
                            disabled={pendingAction !== null}
                            onClick={() =>
                              void runAction(`dismiss:${id}`, 'agents.colabWorkDismiss', {
                                slotId: id,
                              })
                            }
                          >
                            Kapat
                          </Button>
                        ) : null}

                        {slot.active && !isStopping ? (
                          <Button
                            variant="danger"
                            size="sm"
                            busy={pendingAction === `close:${id}`}
                            disabled={pendingAction !== null}
                            onClick={() => handleStartCloseSlot(slot, index)}
                          >
                            Kapat
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    {isStarting || isStopping ? (
                      <p className="sv-colab-stage-line">
                        {slot.stageLabel ||
                          (isStopping ? 'Alan kapatılıyor…' : 'Sırada / açılıyor…')}
                      </p>
                    ) : isFailed ? (
                      <p className="sv-colab-stage-line is-error">
                        {slot.error || 'Çalışma alanı açılamadı.'}
                      </p>
                    ) : (
                      <>
                        <ResourceBars hardware={slot.hardware} />
                        <div className="sv-colab-device-foot">
                          {slot.hardware?.gpuUtilPct !== null &&
                          slot.hardware?.gpuUtilPct !== undefined ? (
                            <span>GPU %{slot.hardware.gpuUtilPct}</span>
                          ) : null}
                          {runningJobs > 0 ? (
                            <span className="is-accent">{runningJobs} aktif iş</span>
                          ) : (
                            <span>Boşta</span>
                          )}
                          {status?.computeIdleRemainingSec !== undefined &&
                          status?.computeIdleRemainingSec !== null ? (
                            <span>
                              {formatCountdown(status.computeIdleRemainingSec, 'Kapanışa')}
                            </span>
                          ) : null}
                        </div>
                      </>
                    )}

                    {isClosingThis ? (
                      <div className="sv-colab-confirm">
                        <span>
                          Alan {index + 1} kapatılsın mı?
                          {runningJobs > 0 ? ` Üzerinde ${runningJobs} iş çalışıyor.` : ''}
                        </span>
                        {runningJobs > 0 && targets.length > 0 ? (
                          <label className="sv-colab-move-row">
                            <span>İşleri taşı:</span>
                            <select
                              className="sv-colab-select"
                              value={moveTargetId}
                              onChange={(event) => setMoveTargetId(event.target.value)}
                            >
                              {targets.map((target) => (
                                <option key={target.id} value={target.id}>
                                  {target.label}
                                </option>
                              ))}
                            </select>
                          </label>
                        ) : null}
                        <div className="sv-colab-confirm-actions">
                          <Button variant="ghost" size="sm" onClick={() => setClosingSlotId(null)}>
                            Vazgeç
                          </Button>
                          {runningJobs > 0 && targets.length > 0 ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={!moveTargetId || pendingAction !== null}
                              onClick={() => handleConfirmCloseSlot(slot, index, true)}
                            >
                              Taşı ve Kapat
                            </Button>
                          ) : null}
                          <Button
                            variant="danger"
                            size="sm"
                            disabled={pendingAction !== null}
                            onClick={() => handleConfirmCloseSlot(slot, index, false)}
                          >
                            {runningJobs > 0 ? 'İşleri Durdur, Kapat' : 'Evet, Kapat'}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {/* BÖLÜM 2 — Yapay Zekâ Motoru (Ana Makine) */}
        <section className="sv-colab-section">
          <div className="sv-colab-section-head">
            <span className="sv-colab-section-title">Yapay Zekâ Motoru</span>
            <span className={`sv-colab-pill${aiRunning ? ' is-role-ai' : ''}`}>
              {aiStarting
                ? 'Başlatılıyor…'
                : aiStopping
                  ? 'Durduruluyor…'
                  : aiRunning
                    ? `${familyLabel(currentFamily)} · ${
                        currentVariant === 'uncensored' ? 'Sansürsüz' : 'Orijinal'
                      }`
                    : 'Kapalı'}
            </span>
          </div>

          <div className="sv-colab-card">
            <div className="sv-colab-chip-grid" role="radiogroup" aria-label="Model ailesi">
              {AI_FAMILIES.map((family) => (
                <Chip
                  key={family.id}
                  selected={selectedFamily === family.id}
                  disabled={aiStarting || aiStopping || pendingAction !== null}
                  onClick={() => {
                    userPinnedSelectionRef.current = true;
                    setSelectedFamily(family.id);
                  }}
                >
                  {family.label}
                </Chip>
              ))}
            </div>

            <div className="sv-colab-seg" role="radiogroup" aria-label="Model sürümü">
              <button
                type="button"
                role="radio"
                aria-checked={selectedVariant === 'original'}
                disabled={aiStarting || aiStopping || pendingAction !== null}
                className={`sv-colab-seg-btn${selectedVariant === 'original' ? ' is-active' : ''}`}
                onClick={() => {
                  userPinnedSelectionRef.current = true;
                  setSelectedVariant('original');
                }}
              >
                Orijinal
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={selectedVariant === 'uncensored'}
                disabled={aiStarting || aiStopping || pendingAction !== null}
                className={`sv-colab-seg-btn${selectedVariant === 'uncensored' ? ' is-active' : ''}`}
                onClick={() => {
                  userPinnedSelectionRef.current = true;
                  setSelectedVariant('uncensored');
                }}
              >
                Sansürsüz
              </button>
            </div>

            <div className="sv-colab-action-row">
              {!aiRunning ? (
                <Button
                  variant="primary"
                  block
                  leading={<SparklesIcon size={16} />}
                  busy={
                    pendingAction === 'ai_start' || pendingAction === 'qwen_start' || aiStarting
                  }
                  disabled={aiStopping || busy || stopping || pendingAction !== null}
                  onClick={handleStartOrSwitchAi}
                >
                  AI Başlat
                </Button>
              ) : (
                <>
                  {supportsComputeControls ? (
                    <Button
                      variant="secondary"
                      block={!hasModelDiff}
                      leading={<SquareStopIcon size={13} />}
                      busy={pendingAction === 'ai_stop' || aiStopping}
                      disabled={aiStarting || pendingAction !== null}
                      onClick={() => void runAction('ai_stop', 'agents.colabAiStop', undefined)}
                    >
                      AI Durdur (VRAM Boşalt)
                    </Button>
                  ) : null}
                  {hasModelDiff ? (
                    <Button
                      variant="primary"
                      busy={pendingAction === 'ai_start' || pendingAction === 'qwen_start'}
                      disabled={aiStarting || aiStopping || pendingAction !== null}
                      onClick={handleStartOrSwitchAi}
                    >
                      Modele Geç
                    </Button>
                  ) : null}
                </>
              )}
            </div>

            {vmActive ? (
              <details className="sv-colab-fold">
                <summary>
                  <span>Makine Rolü</span>
                  <ChevronDownIcon size={16} className="sv-colab-fold-chev" />
                </summary>
                <div className="sv-colab-role-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    busy={pendingAction === 'adopt'}
                    disabled={pendingAction !== null}
                    onClick={() =>
                      void runAction('adopt', 'agents.colabWorkAdopt', { stopAi: aiRunning })
                    }
                  >
                    Çalışma Alanına Çevir
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    busy={pendingAction === 'share'}
                    disabled={pendingAction !== null}
                    onClick={() =>
                      void runAction('share', 'agents.colabWorkShareMain', {
                        shared: !mainShared,
                      })
                    }
                  >
                    {mainShared ? 'Ortak Kullanımı Bırak' : 'Ortak Kullan'}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    busy={pendingAction === 'assign_media'}
                    disabled={pendingAction !== null}
                    onClick={() => void runAction('assign_media', 'agents.colabAssignMedia', {})}
                  >
                    Medya Stüdyosuna Ata
                  </Button>
                </div>
              </details>
            ) : null}
          </div>
        </section>

        {/* BÖLÜM 3 — Yeni Çalışma Alanı Aç */}
        <section className="sv-colab-section">
          <details className="sv-colab-fold sv-colab-card-fold">
            <summary>
              <span className="sv-colab-fold-title">
                <PlusIcon size={16} />
                <span>Yeni Çalışma Alanı Aç</span>
              </span>
              <ChevronDownIcon size={16} className="sv-colab-fold-chev" />
            </summary>
            <div className="sv-colab-fold-body">
              {multiAccount ? (
                <div className="sv-colab-subblock">
                  <span className="sv-colab-sublabel">Google Hesabı</span>
                  <div className="sv-colab-chip-wrap">
                    {accounts.map((acc) => (
                      <Chip
                        key={acc.id}
                        selected={selectedNewAccount === acc.id}
                        disabled={pendingAction !== null}
                        onClick={() => setSelectedNewAccount(acc.id)}
                      >
                        {acc.label}
                        {acc.balanceUnits !== null ? ` · ${Math.round(acc.balanceUnits)}` : ''}
                      </Chip>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="sv-colab-subblock">
                <span className="sv-colab-sublabel">Makine / GPU</span>
                <div className="sv-colab-chip-wrap">
                  {COLAB_MACHINE_CHIPS.map((machine) => (
                    <Chip
                      key={machine.id}
                      selected={selectedNewGpu === machine.id}
                      disabled={pendingAction !== null}
                      onClick={() => setSelectedNewGpu(machine.id)}
                    >
                      {machine.short}
                    </Chip>
                  ))}
                </div>
                <p className="sv-colab-hint">
                  {selectedNewMachineInfo.name} · {selectedNewMachineInfo.spec} ·{' '}
                  {measuredRate !== undefined
                    ? `${formatUnits(measuredRate)} birim/sa`
                    : `≈${formatUnits(selectedNewMachineInfo.approxRate)} birim/sa`}
                </p>
              </div>

              <Button
                variant="primary"
                block
                leading={<PlusIcon size={16} />}
                busy={pendingAction === 'work_start'}
                disabled={pendingAction !== null}
                onClick={() =>
                  void runAction('work_start', 'agents.colabWorkStart', {
                    gpu: selectedNewGpu,
                    account: multiAccount ? selectedNewAccount : undefined,
                    add: true,
                  })
                }
              >
                Çalışma Alanı Aç ({selectedNewMachineInfo.short})
              </Button>
            </div>
          </details>
        </section>

        {/* BÖLÜM 4 — Otomatik Yönlendirme & Kapanma Süreleri */}
        {supportsComputeControls ? (
          <section className="sv-colab-section">
            <details className="sv-colab-fold sv-colab-card-fold">
              <summary>
                <span className="sv-colab-fold-title">Yönlendirme & Kapanma Süreleri</span>
                <span className="sv-colab-fold-summary-meta">
                  {offloadMode === 'hybrid'
                    ? 'Hibrit'
                    : offloadMode === 'colab_all'
                      ? 'Tümü Colab'
                      : 'Kapalı'}{' '}
                  · {computeTimeoutMins} / {aiTimeoutMins} dk
                </span>
                <ChevronDownIcon size={16} className="sv-colab-fold-chev" />
              </summary>
              <div className="sv-colab-fold-body">
                <div className="sv-colab-subblock">
                  <span className="sv-colab-sublabel">İş yönlendirme modu</span>
                  <div
                    className="sv-colab-chip-wrap"
                    role="radiogroup"
                    aria-label="İş yönlendirme modu"
                  >
                    {(
                      [
                        { id: 'hybrid', label: 'Hibrit' },
                        { id: 'colab_all', label: 'Tümü Colab' },
                        { id: 'off', label: 'Kapalı' },
                      ] as const
                    ).map((option) => (
                      <Chip
                        key={option.id}
                        selected={offloadMode === option.id}
                        disabled={pendingAction !== null}
                        onClick={() => {
                          if (offloadMode === option.id) return;
                          void runAction(`config:mode:${option.id}`, 'agents.colabComputeConfig', {
                            offloadMode: option.id,
                            autoOffloadEnabled: option.id !== 'off',
                          });
                        }}
                      >
                        {option.label}
                      </Chip>
                    ))}
                  </div>
                  <p className="sv-colab-hint">
                    {offloadMode === 'hybrid'
                      ? 'Tek çekirdekli işler cihazda kalır. Paralel işler için cihaz yükü ve hazır makinelerin hızı karşılaştırılır.'
                      : offloadMode === 'colab_all'
                        ? "Tüm kabuk komutları doğrudan Colab'da çalışır"
                        : 'Otomatik Colab yönlendirmesi kapalı'}
                  </p>
                </div>

                <div className="sv-colab-subblock">
                  <span className="sv-colab-sublabel">İşlem boşta kapanma süresi</span>
                  <div className="sv-colab-chip-wrap">
                    {IDLE_TIMEOUT_OPTIONS.map((mins) => (
                      <Chip
                        key={`c-${mins}`}
                        selected={computeTimeoutMins === mins}
                        disabled={pendingAction !== null}
                        onClick={() =>
                          void runAction(`config:c:${mins}`, 'agents.colabComputeConfig', {
                            computeIdleTimeoutMinutes: mins,
                          })
                        }
                      >
                        {formatIdleMinutes(mins)}
                      </Chip>
                    ))}
                  </div>
                </div>

                <div className="sv-colab-subblock">
                  <span className="sv-colab-sublabel">Yapay zekâ boşta kapanma süresi</span>
                  <div className="sv-colab-chip-wrap">
                    {IDLE_TIMEOUT_OPTIONS.map((mins) => (
                      <Chip
                        key={`a-${mins}`}
                        selected={aiTimeoutMins === mins}
                        disabled={pendingAction !== null}
                        onClick={() =>
                          void runAction(`config:a:${mins}`, 'agents.colabComputeConfig', {
                            aiIdleTimeoutMinutes: mins,
                          })
                        }
                      >
                        {formatIdleMinutes(mins)}
                      </Chip>
                    ))}
                  </div>
                </div>
              </div>
            </details>
          </section>
        ) : null}
      </div>
    </Sheet>
  );

  return (
    <>
      <button
        type="button"
        className={`sv-colab-chip${chipStateClass ? ` ${chipStateClass}` : ''}`}
        aria-label={`Google Colab durumu: ${chipLabel}`}
        aria-expanded={sheetOpen}
        aria-haspopup="dialog"
        onClick={handleOpenSheet}
      >
        <span className={`sv-colab-dot ${dotStateClass}`} aria-hidden="true" />
        <span className="sv-colab-chip-label">{chipLabel}</span>
      </button>
      {typeof document !== 'undefined' ? createPortal(sheetNode, document.body) : null}
    </>
  );
}
