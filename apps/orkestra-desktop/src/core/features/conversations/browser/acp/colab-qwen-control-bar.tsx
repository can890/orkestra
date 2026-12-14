import { Button, Popover } from '@orkestra/ui/react/primitives';
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  Cpu,
  ExternalLink,
  Image as ImageIcon,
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
  ColabOffloadModeDto,
  ColabQwenStatusDto,
  ColabQwenVariantDto,
} from '@core/features/agents/api/contract';
import { mediaStudioViewDef } from '@core/features/media-studio/contributions/views';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { ColabDeviceResources, type ColabDeviceResourceItem } from './colab-device-resources';
import {
  COLAB_MACHINES,
  formatUnits,
  MACHINE_GROUP_LABELS,
  machineShortName,
  type ColabMachineOption,
} from './colab-machines';
import { ColabIdleSettings, ColabWorkspaceList, workSlotsOf } from './colab-workspaces';

type PendingColabAction =
  | 'start'
  | 'compute_start'
  | 'stop'
  | 'ai_stop'
  | 'ai_start'
  | 'media_assign'
  | 'config'
  | 'work'
  | 'share';

/** Makine Medya Stüdyosu'na atanınca kurulan varsayılan sansürsüz görsel modeli. */
const MEDIA_DEFAULT_PRESET = 'flux2-klein-9b-uncensored';

const COLAB_LAYOUT_STORAGE_KEY = 'sovra.colab.layout';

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
  const [expandedRole, setExpandedRole] = useState<'main' | null>(null);
  // Makine kapatma iki adımlı: ilk basış onay sorar.
  const [confirmStopRole, setConfirmStopRole] = useState<'main' | null>(null);
  // İki makine açıkken "Tek makine"ye geçiş onayı.
  const [confirmShared, setConfirmShared] = useState(false);
  // Yapay zekâ makinesini çalışma alanına çevirme sorusu (yapay zekâ kapatılsın mı / ortak mı).
  const [convertOpen, setConvertOpen] = useState(false);
  const [adoptError, setAdoptError] = useState<string | null>(null);
  // Otomatik yönlendirme ve boşta kapanma ayarları katlanır; panel kısa kalsın.
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Panel açıkken düğme yazısı sabit kalır: düğmenin boyu değişip panel kaymasın.
  const [openTriggerLabel, setOpenTriggerLabel] = useState<string | null>(null);
  // Ana makinenin görevi: sohbet yapay zekâsı ya da görsel + video (Medya Stüdyosu).
  const [selectedRole, setSelectedRole] = useState<'ai' | 'media' | null>(null);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [hardwareRefreshing, setHardwareRefreshing] = useState(false);
  const { navigate } = useNavigate();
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
      if (refresh) setHardwareRefreshing(true);
      try {
        const client = await getAgentsClient();
        const next = await client.colabQwenStatus(refresh ? { refresh: true } : undefined);
        applyServerStatus(next);
      } catch {
        // Ağ/bağlantı hatasında sessizce mevcut durumu koru.
      } finally {
        if (refresh) setHardwareRefreshing(false);
      }
    },
    [applyServerStatus]
  );

  const fetchLiveHardware = useCallback(async () => {
    setHardwareRefreshing(true);
    try {
      const client = await getAgentsClient();
      const next = await client.colabQwenStatus({ refreshHardware: true });
      applyServerStatus(next);
    } catch {
      // Ağ/bağlantı hatasında son kaynak bilgisini koru.
    } finally {
      setHardwareRefreshing(false);
    }
  }, [applyServerStatus]);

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
      workSlotsOf(status).some((slot) => slot.active))
  );
  const anyWorkSlotBusy = workSlotsOf(status).some(
    (slot) => slot.phase === 'starting' || slot.phase === 'stopping'
  );

  useEffect(() => {
    void fetchStatus(isQwenColabChat);
  }, [fetchStatus, isQwenColabChat]);

  useEffect(() => {
    const fastPoll =
      (phase !== undefined && isBusyPhase(phase)) ||
      phase === 'stopping' ||
      aiStatus === 'starting' ||
      aiStatus === 'stopping' ||
      anyWorkSlotBusy;
    const intervalMs = fastPoll ? 2000 : open || isColabActive ? 5000 : 15000;
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [aiStatus, anyWorkSlotBusy, fetchStatus, isColabActive, open, phase]);

  // Panel açıkken çalışan makinelerin RAM, VRAM ve SSD değerlerini canlı yenile.
  const anyDeviceRunning = Boolean(
    status &&
    (status.activeSession ||
      status.phase === 'running' ||
      status.phase === 'compute_only' ||
      workSlotsOf(status).some((slot) => slot.active))
  );
  useEffect(() => {
    if (!open || !anyDeviceRunning) return;
    const timer = window.setInterval(() => {
      void fetchLiveHardware();
    }, 6000);
    return () => window.clearInterval(timer);
  }, [anyDeviceRunning, fetchLiveHardware, open]);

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
          ...(family && family !== 'qwen' ? { gpu: 'G4' as const } : {}),
        });
        userPinnedVariantRef.current = false;
        setSelectedFamily(null);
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

  /**
   * Yapay zekâ makinesini çalışma alanına çevirir. `stopAi`: üzerindeki yapay zekâ önce durur
   * (VRAM boşalır); kullanıcı bunu çevirme sorusunda onaylar.
   */
  const handleWorkAdopt = useCallback(
    async (stopAi = false) => {
      setPendingAction('work');
      setAdoptError(null);
      try {
        const client = await getAgentsClient();
        applyServerStatus(await client.colabWorkAdopt(stopAi ? { stopAi: true } : undefined));
        setConvertOpen(false);
        setExpandedRole(null);
      } catch (error) {
        setAdoptError(error instanceof Error ? error.message : String(error));
        setConvertOpen(true);
        void fetchStatus(true);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus, fetchStatus]
  );

  /** Yapay zekâ makinesini aynı zamanda çalışma alanı olarak kullan (ortak) ya da bırak. */
  const handleShareMain = useCallback(
    async (shared: boolean) => {
      setPendingAction('share');
      setAdoptError(null);
      try {
        const client = await getAgentsClient();
        applyServerStatus(await client.colabWorkShareMain({ shared }));
        setConvertOpen(false);
      } catch (error) {
        setAdoptError(error instanceof Error ? error.message : String(error));
        void fetchStatus(true);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus, fetchStatus]
  );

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
        // Yapay zekâ makinesi açıksa çalışma makineleri kapanır; değilse (tek alan varken)
        // çalışma makinesi kapanmadan tek makine olur.
        if (closeWork) {
          let next: ColabQwenStatusDto | null = null;
          for (const slot of workSlotsOf(status).filter((s) => s.active)) {
            next = (await client.colabWorkClose({ slotId: slot.id ?? slot.session ?? 'sovra-is' }))
              .status;
          }
          applyServerStatus(next ?? (await client.colabQwenStatus({ refresh: true })));
        } else {
          applyServerStatus(await client.colabWorkToMain());
        }
        persistLayout('shared');
      } catch (error) {
        console.warn('[ColabQwenControlBar] shared layout switch failed:', error);
        void fetchStatus(true);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus, fetchStatus, persistLayout, status]
  );

  const handleLayoutChange = useCallback(
    (next: 'shared' | 'split') => {
      setConfirmShared(false);
      if (next === 'shared' && workSlotsOf(status).some((slot) => slot.active)) {
        if (status?.activeSession) {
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
      if (
        next === 'split' &&
        status?.activeSession &&
        !aiOn &&
        !workSlotsOf(status).some((slot) => slot.active)
      ) {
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
        setSelectedFamily(null);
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

  const handleAssignMedia = useCallback(async () => {
    setPendingAction('media_assign');
    setRoleError(null);
    try {
      const client = await getAgentsClient();
      const next = await client.colabAssignMedia({ presetId: MEDIA_DEFAULT_PRESET });
      applyServerStatus(next);
    } catch (error) {
      setRoleError(error instanceof Error ? error.message : String(error));
      void fetchStatus(true);
    } finally {
      setPendingAction(null);
    }
  }, [applyServerStatus, fetchStatus]);

  const offloadMode: ColabOffloadModeDto =
    status?.offloadMode ?? (status?.autoOffloadEnabled === false ? 'off' : 'hybrid');

  const handleSetOffloadMode = useCallback(
    async (mode: ColabOffloadModeDto) => {
      if (!status || offloadMode === mode) return;
      setPendingAction('config');
      try {
        const client = await getAgentsClient();
        const next = await client.colabComputeConfig({
          offloadMode: mode,
          autoOffloadEnabled: mode !== 'off',
        });
        applyServerStatus(next);
      } catch (error) {
        console.warn('[ColabQwenControlBar] colabComputeConfig failed:', error);
        void fetchStatus(true);
      } finally {
        setPendingAction(null);
      }
    },
    [applyServerStatus, fetchStatus, offloadMode, status]
  );

  const handleToggleAutoScale = useCallback(async () => {
    if (!status) return;
    setPendingAction('config');
    try {
      const client = await getAgentsClient();
      const next = await client.colabComputeConfig({
        autoScaleEnabled: status.autoScaleEnabled === false,
      });
      applyServerStatus(next);
    } catch (error) {
      console.warn('[ColabQwenControlBar] colabComputeConfig autoScale failed:', error);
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
  const currentRole: 'ai' | 'media' = vmActive && status?.mainRole === 'media' ? 'media' : 'ai';
  const chosenRole: 'ai' | 'media' = selectedRole ?? currentRole;
  // Makinede VRAM kullanan bir yapay zekâ var mı (sohbet modeli ya da Medya Stüdyosu).
  const aiInUse = vmActive && (aiRunning || aiStarting || currentRole === 'media');
  const mainShared = vmActive && status?.mainSharedAsWork === true;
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
  const workSlots = workSlotsOf(status);
  const activeWorkSlots = workSlots.filter((slot) => slot.active);
  const workActive = activeWorkSlots.length > 0;
  const workBusy = anyWorkSlotBusy;
  const effectiveLayout: 'shared' | 'split' =
    workActive || workBusy || workSlots.length > 0 ? 'split' : layout;
  const mainAccount = mainAccountPick ?? status?.account ?? 'ana';
  const totalRate = accounts.reduce((sum, a) => sum + (a.usageRatePerHour ?? 0), 0);

  const handleMachineClick = (machine: ColabMachineOption) => {
    if (pendingAction !== null) return;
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
    status?.family === 'deepseek' ||
    status?.family === 'deepseek41' ||
    status?.family === 'deepseek41_1214'
      ? status.family
      : 'qwen';
  const chosenFamily: ColabAiFamilyDto = selectedFamily ?? currentFamily;
  const familyName = (family: ColabAiFamilyDto) =>
    family === 'deepseek41_1214'
      ? 'DeepSeek V4.1 1214'
      : family === 'deepseek41'
        ? 'DeepSeek V4.1'
        : family === 'deepseek'
          ? 'DeepSeek V4'
          : 'Qwen 4';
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
  const countdownLabel = vmActive
    ? computeOnly
      ? formatCountdownLabel(status?.computeIdleRemainingSec, 'Kapanışa')
      : aiRunning
        ? formatCountdownLabel(status?.aiIdleRemainingSec, 'AI')
        : null
    : null;
  const activeJobsCount = vmActive && status ? status.activeComputeJobs : 0;

  const mainTriggerPart = vmActive
    ? `${gpuShort ?? 'Colab'}${aiRunning ? ' · AI' : currentRole === 'media' ? ' · Stüdyo' : ''}`
    : null;
  const workTriggerPart = workActive
    ? activeWorkSlots.map((slot) => machineShortName(slot.machine) ?? 'Colab').join('+')
    : null;
  const triggerLabel =
    isTransitioning || workBusy
      ? 'Colab…'
      : workTriggerPart && mainTriggerPart
        ? `${workTriggerPart} + ${mainTriggerPart}`
        : (workTriggerPart ?? mainTriggerPart ?? 'Colab');
  const shownTriggerLabel = open && openTriggerLabel !== null ? openTriggerLabel : triggerLabel;

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen);
      setConfirmMachine(null);
      setOpenTriggerLabel(nextOpen ? triggerLabel : null);
      if (nextOpen) {
        void fetchStatus(true);
      } else {
        setConvertOpen(false);
        setAdoptError(null);
      }
    },
    [fetchStatus, triggerLabel]
  );

  const headerTitle = isTransitioning
    ? status?.stageLabel ||
      (aiStarting
        ? 'AI başlatılıyor…'
        : aiStopping
          ? 'AI durduruluyor…'
          : stopping
            ? 'Colab kapatılıyor…'
            : 'Colab hazırlanıyor…')
    : vmActive && currentRole === 'media'
      ? `Colab${gpuShort ? ` ${gpuShort}` : ''} · Medya Stüdyosu`
      : vmActive && computeOnly
        ? `Colab${gpuShort ? ` ${gpuShort}` : ''} · Saf İşlem Gücü`
        : vmActive && aiRunning
          ? `Colab${gpuShort ? ` ${gpuShort}` : ''} · AI Aktif`
          : vmActive
            ? `Colab${gpuShort ? ` ${gpuShort}` : ''} · Aktif`
            : workActive
              ? // Yapay zekâ makinesi kapalı ama çalışma alanları açık: Colab kapalı değildir.
                `Colab Açık · ${workTriggerPart} ${activeWorkSlots.length > 1 ? 'çalışma alanları' : 'çalışma alanı'}`
              : hasError
                ? 'Colab Hatası'
                : 'Colab Kapalı';

  const tooltipSummary = [
    headerTitle,
    gpuVramLine,
    vmActive
      ? aiRunning
        ? `${familyName(currentFamily)}: ${variantLabel}`
        : currentRole === 'media'
          ? 'Görsel ve video (Medya Stüdyosu)'
          : 'AI kapalı · VRAM boş'
      : null,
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

  const renderRoleRow = (role: 'main') => {
    const active = vmActive;
    const working = busy || stopping;
    const machineId = currentMachine;
    const account = status?.account;
    const detail = working
      ? status?.stageLabel || 'Hazırlanıyor…'
      : active
        ? `${multiAccount ? `${accountLabelOf(account)} · ` : ''}${machineNameOf(machineId) ?? 'Açık'}${
            aiRunning ? ' · AI açık' : currentRole === 'media' ? ' · Stüdyo' : ' · AI kapalı'
          }${rateOf(machineId) ? ` · ${rateOf(machineId)}` : ''}`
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
            <span className="flex items-center gap-1.5 text-[11.5px] font-medium text-foreground">
              Yapay zekâ
              {mainShared && (
                <span
                  title="Bu makine aynı zamanda çalışma alanı olarak da kullanılıyor"
                  className="rounded-full border border-foreground/15 px-1.5 py-px text-[9.5px] font-normal text-foreground-muted"
                >
                  ortak
                </span>
              )}
            </span>
            <span className="truncate text-[10.5px] text-foreground-muted">{detail}</span>
          </span>
        </button>
        {working ? (
          <Loader2
            className="size-3.5 shrink-0 animate-spin text-foreground-muted"
            aria-hidden="true"
          />
        ) : null}
        {active && !working && (
          <button
            type="button"
            disabled={pendingAction !== null || aiStopping}
            onClick={() => {
              setConvertOpen(!convertOpen);
              setAdoptError(null);
              setConfirmStopRole(null);
            }}
            title="Bu makineyi çalışma alanına çevir ya da yapay zekâyla ortak kullan"
            className={`shrink-0 cursor-pointer rounded-full border px-1.5 py-px text-[9.5px] hover:bg-foreground/[0.08] hover:text-foreground disabled:cursor-default disabled:opacity-50 ${
              convertOpen
                ? 'border-amber-500/40 text-foreground'
                : 'border-foreground/15 text-foreground-muted'
            }`}
          >
            {pendingAction === 'work' || pendingAction === 'share' ? (
              <Loader2 className="size-2.5 animate-spin" aria-hidden="true" />
            ) : (
              'Çalışma alanı yap'
            )}
          </button>
        )}
        {active && !working && (
          <button
            type="button"
            disabled={pendingAction !== null}
            onClick={() => {
              setConfirmStopRole(confirmStopRole === role ? null : role);
              setConvertOpen(false);
            }}
            title="Yapay zekâ makinesini kapat"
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

  /**
   * Yapay zekâ makinesini çalışma alanına çevirme sorusu. Üzerinde yapay zekâ çalışıyorsa
   * kapatılsın mı diye sorar; istenirse kapatmadan ortak kullanılır.
   */
  const renderConvertPanel = () => {
    if (!convertOpen || !vmActive) return null;
    const what = currentRole === 'media' ? 'Medya Stüdyosu' : familyName(currentFamily);
    const vramGb =
      status?.hardware?.vramUsedMb !== null && status?.hardware?.vramUsedMb !== undefined
        ? Math.round(status.hardware.vramUsedMb / 1024)
        : null;
    const working = pendingAction === 'work' || pendingAction === 'share';
    return (
      <div className="flex flex-col gap-1.5 border-t border-foreground/10 bg-amber-500/[0.06] px-2.5 py-2 text-[10.5px] text-foreground">
        <span className="font-medium">
          {aiInUse
            ? `Bu makinede ${what} çalışıyor${vramGb ? ` (${vramGb} GB VRAM)` : ''}. Yapay zekâyı kapatayım mı?`
            : 'Bu makine çalışma alanı olsun mu?'}
        </span>
        <span className="leading-snug text-foreground-muted">
          {aiInUse
            ? 'Kapatırsam VRAM boşalır ve makine kapanmadan çalışma alanı olur (dosyalar silinmez). Kapatmazsam yapay zekâ çalışmaya devam eder, makine ortak kullanılır.'
            : 'Makine kapanmadan çalışma alanı olur; yapay zekâ için sonra yeni makine açarsın. Ortak kullanımda aynı makine ikisine birden hizmet eder.'}
        </span>
        {adoptError && (
          <span className="leading-snug text-rose-600 emdark:text-rose-300">{adoptError}</span>
        )}
        <div className="flex flex-wrap justify-end gap-1.5">
          <button
            type="button"
            disabled={working}
            onClick={() => {
              setConvertOpen(false);
              setAdoptError(null);
            }}
            className="cursor-pointer rounded px-1.5 py-0.5 text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50"
          >
            Vazgeç
          </button>
          {!mainShared && (
            <button
              type="button"
              disabled={pendingAction !== null}
              onClick={() => void handleShareMain(true)}
              title="Yapay zekâ açık kalır; komutlar da bu makineye gönderilebilir"
              className="cursor-pointer rounded border border-foreground/20 bg-foreground/[0.06] px-1.5 py-0.5 font-medium text-foreground hover:bg-foreground/[0.12] disabled:opacity-50"
            >
              {pendingAction === 'share' ? (
                <Loader2 className="size-3 animate-spin" aria-hidden="true" />
              ) : aiInUse ? (
                'Kapatma, ortak kullan'
              ) : (
                'Ortak kullan'
              )}
            </button>
          )}
          <button
            type="button"
            disabled={pendingAction !== null || aiStarting}
            onClick={() => void handleWorkAdopt(aiInUse)}
            title={
              aiStarting
                ? 'Yapay zekâ açılıyor; bitince çevirebilirsin'
                : 'Makine kapanmadan çalışma alanları listesine geçer'
            }
            className="cursor-pointer rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-800 hover:bg-amber-500/25 disabled:opacity-50 emdark:text-amber-200"
          >
            {pendingAction === 'work' ? (
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            ) : aiInUse ? (
              'Kapat ve çalışma alanı yap'
            ) : (
              'Çalışma alanı yap'
            )}
          </button>
        </div>
      </div>
    );
  };

  const renderStopConfirm = (role: 'main') => {
    if (confirmStopRole !== role) return null;
    const account = status?.account;
    const machineId = currentMachine;
    const what = `${multiAccount ? `${accountLabelOf(account)} · ` : ''}${machineNameOf(machineId) ?? 'makine'}`;
    return (
      <div className="flex items-center gap-2 border-t border-foreground/10 bg-rose-500/[0.06] px-2.5 py-1.5">
        <span className="min-w-0 flex-1 text-[10.5px] text-foreground">
          {what} kapatılsın mı?{aiRunning ? ' Yapay zekâ da kapanır.' : ''}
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
            void handleStop();
          }}
          className="shrink-0 cursor-pointer rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-rose-600 hover:bg-rose-500/20 emdark:text-rose-300"
        >
          Eminim, kapat
        </button>
      </div>
    );
  };

  const renderRolePicker = () => (
    <div className="flex flex-col gap-1.5 bg-foreground/[0.02] pt-0.5">
      {multiAccount && (
        <div className="px-2">
          {renderAccountPicker(mainAccount, (id) => {
            setMainAccountPick(id);
            setConfirmMachine(null);
          })}
        </div>
      )}
      {renderMachineList(
        COLAB_MACHINES.filter((m) => m.aiCapable),
        currentMachine
      )}
    </div>
  );

  const renderFamilyPicker = () => (
    <div className="grid grid-cols-2 gap-0.5 rounded-md border border-foreground/10 bg-foreground/[0.05] p-0.5 text-[11px]">
      {(['qwen', 'deepseek', 'deepseek41', 'deepseek41_1214'] as const).map((family) => {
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
                : family === 'deepseek41_1214'
                  ? 'DeepSeek V4.1 1214 (AtomicChat): bilgisayar kullanımı ve paralel araç çağrısı, görsel okur; ilk açılışı ~15 dk (217 GB, yalnız G4). Orijinal ve Sansürsüz geçişi gövdeyi (~113 GB) değiştirir.'
                  : family === 'deepseek41'
                    ? 'DeepSeek V4.1 Coder (1017): kodlamada en güçlü, görsel okur, Türkçesi zayıf; ilk açılışı ~15 dk (yalnız G4). Seçince önceki modelin dosyaları silinir.'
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
    machines: readonly ColabMachineOption[],
    currentId: ColabGpuTierDto | null
  ) => {
    const scope = 'main';
    const currentOption = currentId
      ? (COLAB_MACHINES.find((m) => m.id === currentId) ?? null)
      : null;
    const scopeAccount = mainAccount;
    const openAccount = status?.account ?? 'ana';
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
                const pendingHere = isConfirming && pendingAction === 'compute_start';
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

  /** Otomatik yönlendirme ve boşta kapanma ayarları: katlanır, panel kısa kalsın. */
  const renderSettings = () => (
    <div className="flex shrink-0 flex-col overflow-hidden rounded-lg border border-foreground/10">
      <button
        type="button"
        onClick={() => setSettingsOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] text-foreground-muted hover:bg-foreground/[0.05] hover:text-foreground"
      >
        <span>Ayarlar</span>
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[10px]">
            {`Yönlendirme: ${offloadMode === 'hybrid' ? 'Hibrit' : offloadMode === 'colab_all' ? 'Tümü Colab' : 'Kapalı'} · boşta kapanma`}
          </span>
          <ChevronDown
            className={`size-3.5 shrink-0 transition-transform ${settingsOpen ? 'rotate-180' : ''}`}
            aria-hidden="true"
          />
        </span>
      </button>
      {settingsOpen && (
        <div className="flex flex-col gap-2 border-t border-foreground/10 p-2">
          <div className="flex flex-col gap-1.5 rounded-lg border border-foreground/10 bg-foreground/[0.04] p-2">
            <span className="flex items-center gap-1.5 text-[11px] font-medium text-foreground/90">
              <Zap
                className={`size-3.5 shrink-0 ${
                  offloadMode !== 'off' ? 'text-foreground' : 'text-foreground-muted'
                }`}
                aria-hidden="true"
              />
              <span>İş yönlendirme modu</span>
            </span>
            <div
              role="radiogroup"
              aria-label="İş yönlendirme modu"
              className="grid grid-cols-3 rounded-md border border-foreground/10 bg-foreground/[0.05] p-0.5 text-[10.5px]"
            >
              {(
                [
                  { id: 'hybrid', label: 'Hibrit' },
                  { id: 'colab_all', label: 'Tümü Colab' },
                  { id: 'off', label: 'Kapalı' },
                ] as const
              ).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={offloadMode === option.id}
                  disabled={pendingAction !== null}
                  onClick={() => void handleSetOffloadMode(option.id)}
                  className={`cursor-pointer rounded py-1 text-center transition disabled:cursor-default disabled:opacity-50 ${
                    offloadMode === option.id
                      ? 'bg-background font-medium text-foreground shadow-xs emdark:bg-foreground/15'
                      : 'text-foreground-muted hover:text-foreground'
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <span className="text-[10px] leading-snug text-foreground-muted">
              {offloadMode === 'hybrid'
                ? 'İzin verdiğin uzak projelerde Mac de çalışabilir. Sovra cihaz yüküne ve işin türüne göre en hızlı hazır makineyi seçer.'
                : offloadMode === 'colab_all'
                  ? "Tüm kabuk komutları doğrudan Colab'da çalışır"
                  : 'Otomatik Colab yönlendirmesi kapalı'}
            </span>
          </div>
          <button
            type="button"
            disabled={pendingAction !== null}
            onClick={() => void handleToggleAutoScale()}
            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-foreground/10 bg-foreground/[0.04] px-2.5 py-2 text-left transition-colors hover:bg-foreground/[0.08] disabled:cursor-default disabled:opacity-50"
          >
            <span className="flex flex-col text-left">
              <span className="text-[11px] text-foreground/90">
                İşe uygun yedek makineyi otomatik aç
              </span>
              <span className="text-[10px] text-foreground-muted">
                Paralel işlem için önce G4, sonra TPU v6e denenir. Yedek 10 dk boşta kalınca
                kapanır.
              </span>
            </span>
            <span
              className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                status?.autoScaleEnabled !== false
                  ? 'border-foreground/15 bg-foreground/[0.08] text-foreground'
                  : 'border-foreground/10 bg-foreground/[0.05] text-foreground-muted'
              }`}
            >
              {status?.autoScaleEnabled !== false ? 'Açık' : 'Kapalı'}
            </span>
          </button>
          {status && (
            <ColabIdleSettings
              status={status}
              locked={pendingAction !== null}
              onStatus={applyServerStatus}
            />
          )}
        </div>
      )}
    </div>
  );

  const activeDeviceResources: ColabDeviceResourceItem[] = [];
  workSlots.forEach((slot, index) => {
    if (!slot.active) return;
    activeDeviceResources.push({
      id: slot.id ?? slot.session ?? `work-${index}`,
      label: `Çalışma alanı ${index + 1} · ${machineNameOf(slot.machine) ?? 'Colab'}`,
      hardware: slot.hardware ?? null,
    });
  });
  if (vmActive) {
    const mainName = machineNameOf(currentMachine) ?? gpuShort ?? 'Colab';
    activeDeviceResources.push({
      id: 'main',
      label:
        effectiveLayout === 'split'
          ? `${currentRole === 'media' ? 'Medya Stüdyosu' : 'Yapay zekâ'} · ${mainName}`
          : `Colab · ${mainName}`,
      badge: mainShared ? 'ortak' : null,
      hardware: status?.hardware ?? null,
    });
  }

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
              {shownTriggerLabel}
            </span>
          </Button>
        }
      />

      <Popover.Content
        side="top"
        align="end"
        // Pencere büyüyüp küçülmez, yer değiştirmez ve köşeye kaymaz: boyu sabit, sığmayan
        // içerik pencerenin içinde kayar.
        collisionAvoidance={{ side: 'none', align: 'shift', fallbackAxisSide: 'none' }}
        className="flex h-[min(500px,calc(var(--available-height)_-_8px))] w-[340px] max-w-[90vw] flex-col gap-0 overflow-hidden p-0 text-xs"
      >
        <div className="flex shrink-0 flex-col gap-2 border-b border-foreground/10 px-3 pt-3 pb-2.5">
          {/* Başlık ve bakiye/hız rozeti */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 font-semibold text-foreground">
              {isTransitioning ? (
                <Loader2
                  className="size-3.5 shrink-0 animate-spin text-sky-600 emdark:text-sky-400"
                  aria-hidden="true"
                />
              ) : vmActive || workActive ? (
                <span
                  className="size-2 shrink-0 rounded-full bg-foreground/70"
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

          {/* Kalan süre ve aktif iş özeti (makine açıkken) */}
          {vmActive && (countdownLabel || activeJobsCount > 0) && (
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

        <div className="flex min-h-0 flex-1 [scrollbar-gutter:stable] flex-col gap-2.5 overflow-y-auto px-3 py-2.5 [&>*]:shrink-0">
          {/* Düzen: tek makine ya da ayrı çalışma / yapay zekâ makineleri */}
          <div className="grid grid-cols-2 rounded-md border border-foreground/10 bg-foreground/[0.05] p-0.5 text-[11px]">
            {(['shared', 'split'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                disabled={
                  pendingAction !== null ||
                  (mode === 'shared' && (workBusy || (activeWorkSlots.length > 1 && !vmActive)))
                }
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
                {activeWorkSlots
                  .map(
                    (slot) =>
                      `${multiAccount ? `${accountLabelOf(slot.account)} · ` : ''}${machineNameOf(slot.machine) ?? 'makine'}`
                  )
                  .join(', ')}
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

          {/* Kullanılan cihazların anlık RAM, VRAM ve SSD verileri */}
          <ColabDeviceResources
            devices={activeDeviceResources}
            refreshing={hardwareRefreshing}
            onRefresh={() => void fetchLiveHardware()}
          />

          {/* Ayrı düzen: iki kısa satır; tıklanan satırın seçimi açılır */}
          {effectiveLayout === 'split' ? (
            <div className="flex flex-col gap-1.5">
              {status && (
                <ColabWorkspaceList
                  status={status}
                  accounts={accounts}
                  locked={pendingAction !== null}
                  onStatus={applyServerStatus}
                  onRefresh={() => void fetchStatus(true)}
                  mainAvailable={vmActive && !busy && !stopping}
                  mainLabel={`Yapay zekâ makinesi${currentMachine ? ` · ${machineNameOf(currentMachine) ?? currentMachine}` : ''}`}
                  mainShared={mainShared}
                />
              )}
              <div className="px-0.5 pt-1 text-[10px] tracking-wide text-foreground-muted uppercase">
                Yapay zekâ makinesi
              </div>
              <div className="flex flex-col overflow-hidden rounded-lg border border-foreground/10">
                {renderRoleRow('main')}
                {renderConvertPanel()}
                {renderStopConfirm('main')}
                {expandedRole === 'main' && renderRolePicker()}
              </div>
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
                {renderMachineList(COLAB_MACHINES, currentMachine)}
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
              {renderSettings()}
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

              {renderSettings()}
            </div>
          ) : (
            /* AKTİF DURUM */
            <div className="flex flex-col gap-2">
              {/* Makine görevi kartı: sohbet yapay zekâsı ya da görsel + video */}
              <div className="flex flex-col gap-2 rounded-lg border border-foreground/10 bg-foreground/[0.04] p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                    {chosenRole === 'media' ? (
                      <ImageIcon className="size-3.5 text-foreground-muted" aria-hidden="true" />
                    ) : (
                      <Sparkles className="size-3.5 text-foreground-muted" aria-hidden="true" />
                    )}
                    <span>
                      {chosenRole === 'media'
                        ? 'Görsel ve Video'
                        : `Yapay Zekâ (${familyName(aiRunning ? currentFamily : chosenFamily)})`}
                    </span>
                  </div>
                  <span
                    className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
                      chosenRole === 'media'
                        ? currentRole === 'media'
                          ? 'border-foreground/15 bg-foreground/[0.08] text-foreground'
                          : 'border-foreground/10 bg-foreground/[0.05] text-foreground-muted'
                        : aiBadge.className
                    }`}
                  >
                    {chosenRole === 'media'
                      ? currentRole === 'media'
                        ? 'Bu makinede'
                        : 'Atanmadı'
                      : aiBadge.label}
                  </span>
                </div>

                {/* Makine görevi: bir görev seçilince öbürünün dosyaları silinir */}
                <div className="grid grid-cols-2 rounded-md border border-foreground/10 bg-foreground/[0.05] p-0.5 text-[11px]">
                  {(
                    [
                      { id: 'ai', label: 'Sohbet' },
                      { id: 'media', label: 'Görsel ve video' },
                    ] as const
                  ).map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      disabled={aiStarting || aiStopping || pendingAction !== null}
                      onClick={() => {
                        setSelectedRole(option.id);
                        setRoleError(null);
                      }}
                      title={
                        option.id === 'media'
                          ? 'Makineyi görsel ve video üretimine ayır. Sohbet modelinin dosyaları silinir.'
                          : 'Makineyi sohbet yapay zekâsına ayır. Görsel/video dosyaları silinir.'
                      }
                      className={`cursor-pointer rounded py-1 text-center transition disabled:cursor-default disabled:opacity-50 ${
                        chosenRole === option.id
                          ? 'bg-background font-medium text-foreground shadow-xs emdark:bg-foreground/15'
                          : 'text-foreground-muted hover:text-foreground'
                      }`}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>

                {chosenRole === 'media' ? (
                  <div className="flex flex-col gap-2">
                    <p className="text-[11px] leading-snug text-foreground-muted">
                      {currentRole === 'media'
                        ? 'Bu makine görsel ve video üretiyor (FLUX.2 ve Wan 2.2). Sohbet yapay zekâsı kapalı; ikisi aynı makinede birlikte çalışmaz.'
                        : `${familyName(currentFamily)} sohbet modeli silinir, yerine Medya Stüdyosu ve sansürsüz FLUX.2 Klein 9B kurulur. Görsel ve video üretimi aynı anda çalışır.`}
                    </p>
                    {roleError ? (
                      <p className="text-[11px] leading-snug text-rose-700 emdark:text-rose-300">
                        {roleError}
                      </p>
                    ) : null}
                    {currentRole === 'media' ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          setOpen(false);
                          navigate(mediaStudioViewDef());
                        }}
                        className="h-7 w-full justify-center gap-1.5 rounded-md border border-foreground/15 bg-foreground/[0.06] text-[11px] font-medium text-foreground hover:bg-foreground/[0.12]"
                      >
                        <ExternalLink className="size-3" aria-hidden="true" />
                        Stüdyoyu Aç
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={pendingAction !== null || aiStarting || aiStopping}
                        onClick={() => void handleAssignMedia()}
                        className="h-7 w-full justify-center gap-1.5 rounded-md border border-foreground/15 bg-foreground/[0.06] text-[11px] font-medium text-foreground hover:bg-foreground/[0.12] disabled:opacity-60"
                      >
                        {pendingAction === 'media_assign' ? (
                          <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                        ) : (
                          <ImageIcon className="size-3" aria-hidden="true" />
                        )}
                        {pendingAction === 'media_assign'
                          ? 'Stüdyoya geçiliyor…'
                          : 'Sil ve Stüdyoya Ata'}
                      </Button>
                    )}
                  </div>
                ) : (
                  <>
                    {currentRole === 'media' ? (
                      <p className="text-[11px] leading-snug text-foreground-muted">
                        Sohbete geçince Medya Stüdyosu&apos;nun görsel ve video dosyaları silinir,
                        seçtiğin model kurulur.
                      </p>
                    ) : null}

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
                        <span className="min-w-0 truncate" title={status?.stageLabel ?? undefined}>
                          {aiStarting
                            ? status?.phase === 'starting_vm' && status.stageLabel
                              ? status.stageLabel
                              : `${familyName(currentFamily)} başlatılıyor…`
                            : `${familyName(currentFamily)} durduruluyor…`}
                        </span>
                        {aiStarting &&
                          status?.phase === 'starting_vm' && (
                            // Google kart vermeyince makine sırada beklenir; buradan durdurulur.
                            <button
                              type="button"
                              disabled={pendingAction !== null}
                              onClick={() => void handleStop()}
                              title="Beklemeyi durdur"
                              className="shrink-0 cursor-pointer rounded px-1 text-[10.5px] underline-offset-2 hover:underline disabled:opacity-50"
                            >
                              Durdur
                            </button>
                          )}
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
                        {!machineAiCapable
                          ? 'Bu makinede AI çalışmaz'
                          : currentRole === 'media'
                            ? 'Sohbete Geç (stüdyo silinir)'
                            : "AI'ı Aktif Et"}
                      </Button>
                    )}
                  </>
                )}
              </div>

              {renderSettings()}

              {/* Makineyi Kapat */}
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={pendingAction !== null}
                onClick={() => void handleStop()}
                className="h-7 w-full shrink-0 justify-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-[11px] font-medium text-rose-700 hover:bg-rose-500/20 hover:text-rose-800 emdark:border-rose-400/25 emdark:text-rose-200 emdark:hover:text-rose-100"
              >
                <Power className="size-3.5" aria-hidden="true" />
                Makineyi Kapat
              </Button>
            </div>
          )}
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}
