import { Button, Popover } from '@orkestra/ui/react/primitives';
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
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
  ColabAiFamilyDto,
  ColabGpuTierDto,
  ColabHardwareInfoDto,
  ColabQwenStatusDto,
  ColabQwenVariantDto,
} from '@core/features/agents/api/contract';

type PendingColabAction =
  | 'start'
  | 'compute_start'
  | 'stop'
  | 'ai_stop'
  | 'ai_start'
  | 'config'
  | 'work';

const COLAB_LAYOUT_STORAGE_KEY = 'sovra.colab.layout';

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
  // Yapay zekâ modeli ailesi: Qwen 4 ya da DeepSeek V4.1 (yalnız G4).
  const [selectedFamily, setSelectedFamily] = useState<ColabAiFamilyDto | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingColabAction | null>(null);
  // Açık makineden farklı birine geçmek iki tık ister: ilk tık onay sorar.
  const [confirmMachine, setConfirmMachine] = useState<string | null>(null);
  // Düzen: tek makine (AI + çalışma aynı yerde) ya da ayrı makineler.
  const [layout, setLayout] = useState<'shared' | 'split'>(() => {
    try {
      return window.localStorage.getItem(COLAB_LAYOUT_STORAGE_KEY) === 'split' ? 'split' : 'shared';
    } catch {
      return 'shared';
    }
  });
  const [mainAccountPick, setMainAccountPick] = useState<string | null>(null);
  const [expandedRole, setExpandedRole] = useState<'work' | 'main' | null>(null);
  // Makine kapatma iki adımlı: ilk basış onay sorar.
  const [confirmStopRole, setConfirmStopRole] = useState<'work' | 'main' | null>(null);
  // İki makine açıkken "Tek makine"ye geçiş onayı.
  const [confirmShared, setConfirmShared] = useState(false);
  const [workAccountPick, setWorkAccountPick] = useState<string | null>(null);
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
      phase === 'stopping' ||
      status.workSlot?.active)
  );
  const workSlotPhase = status?.workSlot?.phase;

  useEffect(() => {
    void fetchStatus(isQwenColabChat);
  }, [fetchStatus, isQwenColabChat]);

  useEffect(() => {
    const fastPoll =
      (phase !== undefined && isBusyPhase(phase)) ||
      phase === 'stopping' ||
      aiStatus === 'starting' ||
      aiStatus === 'stopping' ||
      workSlotPhase === 'starting' ||
      workSlotPhase === 'stopping';
    const intervalMs = fastPoll ? 2000 : open || isColabActive ? 5000 : 15000;
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [aiStatus, fetchStatus, isColabActive, open, phase, workSlotPhase]);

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
    async (variant: ColabQwenVariantDto, account?: string, family?: ColabAiFamilyDto) => {
      setSelectedVariant(variant);
      setPendingAction('start');
      try {
        const client = await getAgentsClient();
        const next = await client.colabQwenStart({
          variant,
          ...(account ? { account } : {}),
          ...(family ? { family } : {}),
          // DeepSeek yalnız G4'e sığar.
          ...(family === 'deepseek' || family === 'deepseek41' ? { gpu: 'G4' as const } : {}),
        });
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
    async (machine?: ColabGpuTierDto, account?: string) => {
      setPendingAction('compute_start');
      setConfirmMachine(null);
      try {
        const client = await getAgentsClient();
        const next = await client.colabComputeStart(
          machine || account
            ? { ...(machine ? { gpu: machine } : {}), ...(account ? { account } : {}) }
            : undefined
        );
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

  const handleWorkStart = useCallback(
    async (machine: ColabGpuTierDto, account?: string) => {
      setPendingAction('work');
      setConfirmMachine(null);
      try {
        const client = await getAgentsClient();
        const next = await client.colabWorkStart({ gpu: machine, ...(account ? { account } : {}) });
        applyServerStatus(next);
      } catch (error) {
        console.warn('[ColabQwenControlBar] colabWorkStart failed:', error);
        void fetchStatus(true);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus, fetchStatus]
  );

  const handleWorkStop = useCallback(async () => {
    setPendingAction('work');
    try {
      const client = await getAgentsClient();
      applyServerStatus(await client.colabWorkStop());
    } catch (error) {
      console.warn('[ColabQwenControlBar] colabWorkStop failed:', error);
      void fetchStatus(true);
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus, fetchStatus]);

  const handleWorkAdopt = useCallback(async () => {
    setPendingAction('work');
    try {
      const client = await getAgentsClient();
      applyServerStatus(await client.colabWorkAdopt());
    } catch (error) {
      console.warn('[ColabQwenControlBar] colabWorkAdopt failed:', error);
      void fetchStatus(true);
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus, fetchStatus]);

  const persistLayout = useCallback((next: 'shared' | 'split') => {
    setLayout(next);
    try {
      window.localStorage.setItem(COLAB_LAYOUT_STORAGE_KEY, next);
    } catch {
      // Tarayıcı depolaması kapalıysa yalnız bu oturumda geçerli.
    }
  }, []);

  const handleSharedFromSplit = useCallback(
    async (closeWork: boolean) => {
      setConfirmShared(false);
      setPendingAction('work');
      try {
        const client = await getAgentsClient();
        // Yapay zekâ makinesi açıksa çalışma makinesi kapanır; değilse çalışma makinesi
        // kapanmadan tek makine olur.
        const next = closeWork ? await client.colabWorkStop() : await client.colabWorkToMain();
        applyServerStatus(next);
        persistLayout('shared');
      } catch (error) {
        console.warn('[ColabQwenControlBar] shared layout switch failed:', error);
        void fetchStatus(true);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus, fetchStatus, persistLayout]
  );

  const handleLayoutChange = useCallback(
    (next: 'shared' | 'split') => {
      setConfirmShared(false);
      if (next === 'shared' && status?.workSlot?.active) {
        if (status.activeSession) {
          // İki makine açık: hangisinin kapanacağını söyleyip onay iste.
          setConfirmShared(true);
        } else {
          void handleSharedFromSplit(false);
        }
        return;
      }
      setLayout(next);
      setConfirmMachine(null);
      try {
        window.localStorage.setItem(COLAB_LAYOUT_STORAGE_KEY, next);
      } catch {
        // Tarayıcı depolaması kapalıysa yalnız bu oturumda geçerli.
      }
      // Ayrı düzene geçerken AI çalışmayan açık makine çalışma alanı olur (kapanmaz).
      const aiOn =
        status?.aiStatus === 'running' ||
        status?.aiStatus === 'starting' ||
        Boolean(status?.serverHealthy);
      if (next === 'split' && status?.activeSession && !aiOn && !status.workSlot?.active) {
        void handleWorkAdopt();
      }
    },
    [handleSharedFromSplit, handleWorkAdopt, status]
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
    async (variant: ColabQwenVariantDto, family?: ColabAiFamilyDto) => {
      setSelectedVariant(variant);
      setPendingAction('ai_start');
      try {
        const client = await getAgentsClient();
        const next = await client.colabAiStart({ variant, ...(family ? { family } : {}) });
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

  const accounts =
    status?.accounts && status.accounts.length > 0
      ? status.accounts
      : [
          {
            id: 'ana',
            label: 'Ana hesap',
            balanceUnits: status?.balanceUnits ?? null,
            usageRatePerHour: status?.usageRatePerHour ?? null,
            activeAssignments: null,
            error: null,
          },
        ];
  const multiAccount = accounts.length > 1;
  const workSlot = status?.workSlot ?? null;
  const workActive = Boolean(workSlot?.active);
  const workBusy = workSlot?.phase === 'starting' || workSlot?.phase === 'stopping';
  const effectiveLayout: 'shared' | 'split' = workActive || workBusy ? 'split' : layout;
  const mainAccount = mainAccountPick ?? status?.account ?? 'ana';
  const workAccount = workAccountPick ?? workSlot?.account ?? 'ana';
  const workMachine = workActive ? (workSlot?.machine ?? null) : null;
  const totalRate = accounts.reduce((sum, a) => sum + (a.usageRatePerHour ?? 0), 0);

  const handleMachineClick = (machine: ColabMachineOption, scope: 'main' | 'work') => {
    if (pendingAction !== null) return;
    if (scope === 'work') {
      if (workBusy) return;
      if (
        workActive &&
        workMachine === machine.id &&
        (workSlot?.account ?? 'ana') === workAccount
      ) {
        return;
      }
      const key = `work:${machine.id}`;
      if (workActive && confirmMachine !== key) {
        setConfirmMachine(key);
        return;
      }
      setExpandedRole(null);
      void handleWorkStart(machine.id, workAccount);
      return;
    }
    if (busy || stopping) return;
    if (vmActive && currentMachine === machine.id && (status?.account ?? 'ana') === mainAccount) {
      return;
    }
    const key = `main:${machine.id}`;
    if (vmActive && confirmMachine !== key) {
      setConfirmMachine(key);
      return;
    }
    setExpandedRole(null);
    void handleComputeStart(machine.id, mainAccount);
  };
  const currentVariant: ColabQwenVariantDto =
    status?.variant === 'uncensored' ? 'uncensored' : 'original';
  const currentFamily: ColabAiFamilyDto =
    status?.family === 'deepseek' || status?.family === 'deepseek41' ? status.family : 'qwen';
  const chosenFamily: ColabAiFamilyDto = selectedFamily ?? currentFamily;
  const familyName = (family: ColabAiFamilyDto) =>
    family === 'deepseek41' ? 'DeepSeek V4.1' : family === 'deepseek' ? 'DeepSeek V4' : 'Qwen 4';
  // DeepSeek modelleri ancak G4'ün belleğine sığar.
  const deepseekFits = !vmActive || currentMachine === null || currentMachine === 'G4';
  const otherVariant: ColabQwenVariantDto =
    currentVariant === 'uncensored' ? 'original' : 'uncensored';
  const variantLabel = currentVariant === 'uncensored' ? 'Sansürsüz' : 'Orijinal';

  const balanceLabel = multiAccount
    ? accounts
        .map((a) =>
          a.balanceUnits !== null
            ? `${a.label.replace(' hesap', '')} ${formatUnits(a.balanceUnits)}`
            : null
        )
        .filter(Boolean)
        .join(' · ') || null
    : status && status.balanceUnits !== null
      ? `Bakiye ${formatUnits(status.balanceUnits)}`
      : null;
  const rateLabel =
    (vmActive || workActive) && totalRate > 0 ? `${formatUnits(totalRate)} birim/sa` : null;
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

  const mainTriggerPart = vmActive ? `${gpuShort ?? 'Colab'}${aiRunning ? ' · AI' : ''}` : null;
  const workTriggerPart = workActive ? machineShortName(workMachine) : null;
  const triggerLabel =
    isTransitioning || workBusy
      ? 'Colab…'
      : workTriggerPart && mainTriggerPart
        ? `${workTriggerPart} + ${mainTriggerPart}`
        : (workTriggerPart ?? mainTriggerPart ?? 'Colab');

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

  const hasVariantDiff =
    aiRunning && (selectedVariant !== currentVariant || chosenFamily !== currentFamily);

  const accountLabelOf = (id: string | null | undefined) =>
    accounts.find((a) => a.id === (id ?? 'ana'))?.label ?? (id ? id : 'Ana hesap');
  const machineNameOf = (id: ColabGpuTierDto | null | undefined) =>
    (id ? COLAB_MACHINES.find((m) => m.id === id)?.name : null) ?? null;
  const rateOf = (id: ColabGpuTierDto | null | undefined) => {
    if (!id) return null;
    const measured = measuredRates[id];
    if (measured !== undefined) return `${formatUnits(measured)}/sa`;
    const option = COLAB_MACHINES.find((m) => m.id === id);
    return option ? `≈${formatUnits(option.approxRate)}/sa` : null;
  };

  const renderRoleRow = (role: 'work' | 'main') => {
    const isWork = role === 'work';
    const active = isWork ? workActive : vmActive;
    const working = isWork ? workBusy : busy || stopping;
    const machineId = isWork ? workMachine : currentMachine;
    const account = isWork ? workSlot?.account : status?.account;
    const detail = working
      ? (isWork ? workSlot?.stageLabel : status?.stageLabel) || 'Hazırlanıyor…'
      : active
        ? `${multiAccount ? `${accountLabelOf(account)} · ` : ''}${machineNameOf(machineId) ?? 'Açık'}${
            !isWork && aiRunning ? ' · AI açık' : ''
          }`
        : isWork && workSlot?.error
          ? workSlot.error
          : 'Kapalı · seçmek için tıkla';
    const expanded = expandedRole === role;
    return (
      <div className="flex items-center gap-2 px-2.5 py-2">
        <button
          type="button"
          onClick={() => {
            setExpandedRole(expanded ? null : role);
            setConfirmMachine(null);
          }}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
        >
          <span
            className={`size-1.5 shrink-0 rounded-full ${active ? 'bg-foreground/70' : 'bg-foreground/25'}`}
            aria-hidden="true"
          />
          <span className="flex min-w-0 flex-col">
            <span className="text-[11.5px] font-medium text-foreground">
              {isWork ? 'Çalışma alanı' : 'Yapay zekâ'}
            </span>
            <span className="truncate text-[10.5px] text-foreground-muted">{detail}</span>
          </span>
        </button>
        {working ? (
          <Loader2
            className="size-3.5 shrink-0 animate-spin text-foreground-muted"
            aria-hidden="true"
          />
        ) : active ? (
          <span className="shrink-0 text-[10.5px] text-foreground-muted tabular-nums">
            {rateOf(machineId)}
          </span>
        ) : null}
        {!isWork && active && !working && !aiRunning && !workActive && (
          <button
            type="button"
            disabled={pendingAction !== null}
            onClick={() => void handleWorkAdopt()}
            title="Bu makineyi kapatmadan çalışma alanı yap; yapay zekâ için sonra ayrı makine açarsın"
            className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[10.5px] text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50"
          >
            Çalışma alanı yap
          </button>
        )}
        {active && !working && (
          <button
            type="button"
            disabled={pendingAction !== null}
            onClick={() => setConfirmStopRole(confirmStopRole === role ? null : role)}
            title={isWork ? 'Çalışma makinesini kapat' : 'Yapay zekâ makinesini kapat'}
            className={`shrink-0 cursor-pointer rounded p-0.5 hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50 ${
              confirmStopRole === role ? 'text-rose-400' : 'text-foreground-muted'
            }`}
          >
            <Power className="size-3" aria-hidden="true" />
          </button>
        )}
        <ChevronDown
          className={`size-3.5 shrink-0 text-foreground-muted transition-transform ${expanded ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </div>
    );
  };

  const renderStopConfirm = (role: 'work' | 'main') => {
    if (confirmStopRole !== role) return null;
    const isWork = role === 'work';
    const account = isWork ? workSlot?.account : status?.account;
    const machineId = isWork ? workMachine : currentMachine;
    const what = `${multiAccount ? `${accountLabelOf(account)} · ` : ''}${machineNameOf(machineId) ?? 'makine'}`;
    return (
      <div className="flex items-center gap-2 border-t border-foreground/10 bg-rose-500/[0.06] px-2.5 py-1.5">
        <span className="min-w-0 flex-1 text-[10.5px] text-foreground">
          {what} kapatılsın mı?{!isWork && aiRunning ? ' Yapay zekâ da kapanır.' : ''}
        </span>
        <button
          type="button"
          disabled={pendingAction !== null}
          onClick={() => setConfirmStopRole(null)}
          className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[10.5px] text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground"
        >
          Vazgeç
        </button>
        <button
          type="button"
          disabled={pendingAction !== null}
          onClick={() => {
            setConfirmStopRole(null);
            void (isWork ? handleWorkStop() : handleStop());
          }}
          className="shrink-0 cursor-pointer rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-rose-600 hover:bg-rose-500/20 emdark:text-rose-300"
        >
          Eminim, kapat
        </button>
      </div>
    );
  };

  const renderRolePicker = (role: 'work' | 'main') => (
    <div className="flex flex-col gap-1.5 bg-foreground/[0.02] pt-0.5">
      {multiAccount && (
        <div className="px-2">
          {renderAccountPicker(role === 'work' ? workAccount : mainAccount, (id) => {
            if (role === 'work') setWorkAccountPick(id);
            else setMainAccountPick(id);
            setConfirmMachine(null);
          })}
        </div>
      )}
      {renderMachineList(
        role,
        role === 'work' ? COLAB_MACHINES : COLAB_MACHINES.filter((m) => m.aiCapable),
        role === 'work' ? workMachine : currentMachine
      )}
    </div>
  );

  const renderFamilyPicker = () => (
    <div className="grid grid-cols-3 rounded-md border border-foreground/10 bg-foreground/[0.05] p-0.5 text-[11px]">
      {(['qwen', 'deepseek', 'deepseek41'] as const).map((family) => {
        const blocked = family !== 'qwen' && !deepseekFits;
        return (
          <button
            key={family}
            type="button"
            disabled={aiStarting || aiStopping || pendingAction !== null || blocked}
            onClick={() => setSelectedFamily(family)}
            title={
              blocked
                ? `${familyName(family)} yalnız G4 makinesinde çalışır`
                : family === 'deepseek41'
                  ? 'DeepSeek V4.1 Coder: kodlamada en güçlü, görsel okur, Türkçesi zayıf; ilk açılışı ~15 dk (yalnız G4). Seçince önceki modelin dosyaları silinir.'
                  : family === 'deepseek'
                    ? 'DeepSeek V4 Flash: Türkçesi iyi, kodlamada güçlü; ilk açılışı ~18 dk (yalnız G4). Seçince önceki modelin dosyaları silinir.'
                    : 'Qwen 4 35B: hızlı açılır (~3 dk), G4/H100/A100. Seçince önceki modelin dosyaları silinir.'
            }
            className={`cursor-pointer rounded py-1 text-center transition disabled:cursor-default disabled:opacity-50 ${
              chosenFamily === family
                ? 'bg-background font-medium text-foreground shadow-xs emdark:bg-foreground/15'
                : 'text-foreground-muted hover:text-foreground'
            }`}
          >
            {familyName(family)}
          </button>
        );
      })}
    </div>
  );

  const renderAccountPicker = (value: string, onChange: (id: string) => void) => (
    <div className="flex rounded-md border border-foreground/10 bg-foreground/[0.05] p-0.5 text-[10.5px]">
      {accounts.map((account) => (
        <button
          key={account.id}
          type="button"
          disabled={pendingAction !== null}
          onClick={() => onChange(account.id)}
          title={account.error ?? undefined}
          className={`flex flex-1 cursor-pointer items-center justify-center gap-1 rounded px-1.5 py-0.5 transition disabled:cursor-default disabled:opacity-50 ${
            value === account.id
              ? 'bg-background font-medium text-foreground shadow-xs emdark:bg-foreground/15'
              : 'text-foreground-muted hover:text-foreground'
          }`}
        >
          <span className="truncate">{account.label}</span>
          {account.balanceUnits !== null && (
            <span className="text-foreground-muted tabular-nums">
              {formatUnits(account.balanceUnits)}
            </span>
          )}
        </button>
      ))}
    </div>
  );

  const renderMachineList = (
    scope: 'main' | 'work',
    machines: readonly ColabMachineOption[],
    currentId: ColabGpuTierDto | null
  ) => {
    const currentOption = currentId
      ? (COLAB_MACHINES.find((m) => m.id === currentId) ?? null)
      : null;
    const scopeAccount = scope === 'work' ? workAccount : mainAccount;
    const openAccount =
      scope === 'work' ? (workSlot?.account ?? 'ana') : (status?.account ?? 'ana');
    const sameAccount = scopeAccount === openAccount;
    const groups = (['gpu', 'tpu', 'cpu'] as const).filter((group) =>
      machines.some((m) => m.group === group)
    );
    return (
      <div
        className={`flex flex-col overflow-y-auto ${
          effectiveLayout === 'split'
            ? 'max-h-[150px] border-t border-foreground/10'
            : 'max-h-[200px] rounded-lg border border-foreground/10'
        }`}
      >
        {groups.map((group) => (
          <div key={group} className="flex flex-col">
            <div className="bg-foreground/[0.03] px-2.5 py-1 text-[10px] tracking-wide text-foreground-muted uppercase">
              {MACHINE_GROUP_LABELS[group]}
            </div>
            {machines
              .filter((m) => m.group === group)
              .map((machine) => {
                const isCurrent = sameAccount && currentId === machine.id;
                const isConfirming = confirmMachine === `${scope}:${machine.id}`;
                const measured = measuredRates[machine.id];
                const rateText =
                  measured !== undefined
                    ? formatUnits(measured)
                    : `≈${formatUnits(machine.approxRate)}`;
                const pendingHere =
                  isConfirming &&
                  (scope === 'work' ? pendingAction === 'work' : pendingAction === 'compute_start');
                return (
                  <button
                    key={machine.id}
                    type="button"
                    disabled={pendingAction !== null}
                    onClick={() => handleMachineClick(machine, scope)}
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
                      {pendingHere ? (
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
                          ? sameAccount
                            ? `${currentOption?.name ?? 'Açık makine'} kapanacak, bu açılacak · onaylamak için tekrar tıkla`
                            : `${accountLabelOf(openAccount)} · ${currentOption?.name ?? 'açık makine'} kapanacak, ${accountLabelOf(scopeAccount)} · ${machine.name} açılacak · onay için tekrar tıkla`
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
    );
  };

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

        {/* Düzen: tek makine ya da ayrı çalışma / yapay zekâ makineleri */}
        <div className="grid grid-cols-2 rounded-md border border-foreground/10 bg-foreground/[0.05] p-0.5 text-[11px]">
          {(['shared', 'split'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              disabled={pendingAction !== null || (mode === 'shared' && workBusy)}
              onClick={() => handleLayoutChange(mode)}
              title={
                mode === 'shared'
                  ? 'Çalışma alanı ve yapay zekâ aynı makinede'
                  : 'Çalışma alanı ve yapay zekâ ayrı makinelerde (aynı ya da farklı hesapta)'
              }
              className={`cursor-pointer rounded py-1 text-center transition disabled:cursor-default disabled:opacity-50 ${
                effectiveLayout === mode
                  ? 'bg-background font-medium text-foreground shadow-xs emdark:bg-foreground/15'
                  : 'text-foreground-muted hover:text-foreground'
              }`}
            >
              {mode === 'shared' ? 'Tek makine' : 'Ayrı makineler'}
            </button>
          ))}
        </div>

        {confirmShared && (
          <div className="flex flex-col gap-1.5 rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-2.5 py-2 text-[10.5px] text-foreground">
            <span>
              Tek makineye geçmek için çalışma alanı (
              {`${multiAccount ? `${accountLabelOf(workSlot?.account)} · ` : ''}${machineNameOf(workMachine) ?? 'makine'}`}
              ) kapanacak; bundan sonra her iş yapay zekâ makinesinde (
              {`${multiAccount ? `${accountLabelOf(status?.account)} · ` : ''}${machineNameOf(currentMachine) ?? 'makine'}`}
              ) yapılacak.
            </span>
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setConfirmShared(false)}
                className="cursor-pointer rounded px-1.5 py-0.5 text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground"
              >
                Vazgeç
              </button>
              <button
                type="button"
                disabled={pendingAction !== null}
                onClick={() => void handleSharedFromSplit(true)}
                className="cursor-pointer rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 font-medium text-rose-600 hover:bg-rose-500/20 emdark:text-rose-300"
              >
                Eminim, geç
              </button>
            </div>
          </div>
        )}

        {/* Ayrı düzen: iki kısa satır; tıklanan satırın seçimi açılır */}
        {effectiveLayout === 'split' ? (
          <div className="flex flex-col overflow-hidden rounded-lg border border-foreground/10">
            {renderRoleRow('work')}
            {renderStopConfirm('work')}
            {expandedRole === 'work' && renderRolePicker('work')}
            <div className="border-t border-foreground/10" />
            {renderRoleRow('main')}
            {renderStopConfirm('main')}
            {expandedRole === 'main' && renderRolePicker('main')}
          </div>
        ) : (
          !busy &&
          !stopping && (
            <div className="flex flex-col gap-1.5">
              {multiAccount &&
                renderAccountPicker(mainAccount, (id) => {
                  setMainAccountPick(id);
                  setConfirmMachine(null);
                })}
              {renderMachineList('main', COLAB_MACHINES, currentMachine)}
            </div>
          )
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
            {renderFamilyPicker()}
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
                onClick={() => void handleStart(selectedVariant, mainAccount, chosenFamily)}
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
                  <span>Yapay Zekâ ({familyName(aiRunning ? currentFamily : chosenFamily)})</span>
                </div>
                <span
                  className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${aiBadge.className}`}
                >
                  {aiBadge.label}
                </span>
              </div>

              {/* Qwen 4 / DeepSeek V4.1 seçici */}
              {renderFamilyPicker()}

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
                  <span>
                    {aiStarting
                      ? `${familyName(currentFamily)} başlatılıyor…`
                      : `${familyName(currentFamily)} durduruluyor…`}
                  </span>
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
                      void (hasVariantDiff
                        ? handleAiStart(selectedVariant, chosenFamily)
                        : handleAiStart(otherVariant, currentFamily))
                    }
                    title="Makineyi kapatmadan seçili modele / sürüme geç"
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
                  onClick={() => void handleAiStart(selectedVariant, chosenFamily)}
                  title={`Açık Colab makinesinde ${familyName(chosenFamily)} yapay zekâsını başlat`}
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
