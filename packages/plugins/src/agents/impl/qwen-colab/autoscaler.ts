import {
  DEFAULT_COLAB_ACCOUNT_ID,
  listColabAccountIds,
  readAllColabAccounts,
  resolveColabAccountBinary,
  type ColabAccountInfo,
} from './accounts';
import { classifyColabCommand } from './compute-routing';
import {
  burstOrder,
  chooseExecution,
  commandWorkload,
  CPU_BURST_ORDER,
  isCompatibleWorker,
  machineSpeed,
  type MacWorker,
  type ProjectHostProfile,
  type RouteTiming,
  type WorkRoute,
  type Workload,
} from './compute-speed';
import { isColabMachineId } from './machines';
import {
  getColabComputeConfig,
  getColabQwenStatus,
  getMainColabAccount,
  getMainColabSession,
  refreshColabQwenStatus,
  resolveColabBinary,
} from './runtime';
import {
  assertValidColabSessionName,
  getColabMuxPressureAt,
  inspectRemoteComputeActivityViaSsh,
  runColabSshCommand,
  shellQuote,
  type ColabGpuTier,
  type ColabHardwareInfo,
  type RemoteComputeActivity,
} from './ssh';
import { COLAB_TOOLBOX_DIR } from './toolbox';
import {
  dismissColabWorkSlot,
  isMainSharedAsWork,
  refreshColabWorkSlots,
  resolveColabComputeTarget,
  startColabWorkSlot,
  stopColabWorkSlot,
  type StartColabWorkSlotOptions,
} from './work-slot';
import {
  AUTO_SCALE_IDLE_TIMEOUT_MINUTES,
  MAX_COLAB_WORK_SLOTS,
  nextColabAutoScaleSlotId,
  readColabWorkSlots,
  type ColabWorkSlotsState,
  type ColabWorkSlotStatus,
} from './work-slot-state';

/**
 * Darboğaz algılama ve otomatik yedek Colab makine ölçekleyicisi:
 * - Mevcut çalışma alanında yoğun eşzamanlı iş, yüksek RAM/VRAM/GPU baskısı veya SSH mux
 *   tıkanması algılandığında arka planda işe uygun makineleri arar. CPU işlerinde önce G4 ve v6e denenir.
 * - Açılan yedek makineye temel araç kutusunu (ve proje komutlarında gerekiyorsa proje
 *   bağımlılıklarını) otomatik kurar, ardından gelen işleri en boş makineye dengeler.
 * - Yedek makinede hem yerel hem uzak tüm işler bittiğinde ve boşta bekleme süresi (10 dk)
 *   dolduğunda makineyi otomatik kapatıp bakiye/fiyat durumunu tazeler.
 */

export const AUTO_SCALE_MACHINE_CANDIDATES: readonly ColabGpuTier[] = CPU_BURST_ORDER;
export const AUTO_SCALE_MAX_WORKERS = 2;
export const AUTO_SCALE_VM_GUARD_IDLE_MINUTES = AUTO_SCALE_IDLE_TIMEOUT_MINUTES;
export const AUTO_SCALE_IDLE_GRACE_MS = AUTO_SCALE_VM_GUARD_IDLE_MINUTES * 60_000;
export const AUTO_SCALE_FAILURE_COOLDOWN_MS = 5 * 60_000;
export const AUTO_SCALE_SEARCH_MAX_WAIT_MS = 8 * 60_000;
export const AUTO_SCALE_REAPER_INTERVAL_MS = 20_000;
export const AUTO_SCALE_MUX_PRESSURE_WINDOW_MS = 60_000;
export const AUTO_SCALE_MIN_ACCOUNT_BALANCE = 2;
export const AUTO_SCALE_PREFERRED_ACCOUNT_BALANCE = 5;

const RAM_PRESSURE_RATIO = 0.78;
const RAM_SEVERE_RATIO = 0.85;
const VRAM_PRESSURE_RATIO = 0.85;
const VRAM_SEVERE_RATIO = 0.9;
const GPU_PRESSURE_PCT = 85;

const NODE_PROJECT_RUNNER_RE =
  /\b(?:pnpm|npm|npx|yarn|nx|vitest|jest|tsc|tsgo|oxlint|eslint|oxfmt|vite|tsx|tsdown|electron-builder)\b/i;

const NODE_INSTALL_COMMAND_RE =
  /(?:^|[;&|]\s*)(?:pnpm|npm|yarn)\s+(?:install|i|ci|add|update|up)\b/i;

export interface ColabBottleneckSignals {
  /** Hedef makinede o an süren toplam ön plan komut sayısı (gelen iş hariç). */
  inFlight: number;
  /** Hedef makinede o an süren ağır komut sayısı (gelen iş hariç). */
  inFlightHeavy: number;
  /** Yeni gelen komut ağır mı? */
  incomingHeavy: boolean;
  /** Yeni gelen bir komut var mı (varsayılan: true; reaper kontrolünde false). */
  hasIncoming?: boolean;
  /** Hedef makinenin bilinen son donanım bilgisi. */
  hardware: ColabHardwareInfo | null | undefined;
  /** Son SSH mux kanal doluluğu zamanı (ms). */
  lastMuxPressureAt: number | null;
  now: number;
}

export interface ColabBottleneckDecision {
  bottleneck: boolean;
  reason: string | null;
}

export function isHeavyColabCommand(command?: string): boolean {
  return classifyColabCommand(command).heavy;
}

export function needsNodeProjectDeps(command?: string): boolean {
  if (!command) return false;
  if (NODE_INSTALL_COMMAND_RE.test(command)) return false;
  return NODE_PROJECT_RUNNER_RE.test(command);
}

function ratioOf(used: number | null | undefined, total: number | null | undefined): number | null {
  if (
    typeof used !== 'number' ||
    typeof total !== 'number' ||
    !Number.isFinite(used) ||
    !Number.isFinite(total) ||
    total <= 0 ||
    used < 0
  ) {
    return null;
  }
  return used / total;
}

/** Tek bir Colab makinesinde darboğaz olup olmadığını belirler (saf fonksiyon). */
export function detectColabBottleneck(signals: ColabBottleneckSignals): ColabBottleneckDecision {
  const incomingDelta = signals.hasIncoming === false ? 0 : 1;
  const totalWithIncoming = signals.inFlight + incomingDelta;
  const heavyWithIncoming =
    signals.inFlightHeavy + (signals.hasIncoming !== false && signals.incomingHeavy ? 1 : 0);
  const ramRatio = ratioOf(signals.hardware?.ramUsedGb, signals.hardware?.ramGb);
  const vramRatio = ratioOf(signals.hardware?.vramUsedMb, signals.hardware?.vramTotalMb);
  const gpuUtil =
    typeof signals.hardware?.gpuUtilPct === 'number' && Number.isFinite(signals.hardware.gpuUtilPct)
      ? signals.hardware.gpuUtilPct
      : null;
  const recentMuxPressure =
    signals.lastMuxPressureAt !== null &&
    signals.now - signals.lastMuxPressureAt <= AUTO_SCALE_MUX_PRESSURE_WINDOW_MS;

  if (totalWithIncoming >= 3) {
    return {
      bottleneck: true,
      reason: `eşzamanlı komut yoğunluğu (${totalWithIncoming} aktif iş)`,
    };
  }
  if (heavyWithIncoming >= 2) {
    return {
      bottleneck: true,
      reason: `eşzamanlı ağır iş yükü (${heavyWithIncoming} ağır komut)`,
    };
  }
  if (
    totalWithIncoming >= 2 &&
    ((ramRatio !== null && ramRatio >= RAM_PRESSURE_RATIO) ||
      (vramRatio !== null && vramRatio >= VRAM_PRESSURE_RATIO) ||
      (gpuUtil !== null && gpuUtil >= GPU_PRESSURE_PCT))
  ) {
    return {
      bottleneck: true,
      reason: 'çoklu komut altında yüksek RAM/GPU kullanımı',
    };
  }
  if (
    (signals.inFlight >= 1 || signals.incomingHeavy) &&
    ((ramRatio !== null && ramRatio >= RAM_SEVERE_RATIO) ||
      (vramRatio !== null && vramRatio >= VRAM_SEVERE_RATIO) ||
      recentMuxPressure)
  ) {
    return {
      bottleneck: true,
      reason: recentMuxPressure ? 'SSH mux kanal doluluğu' : 'kritik RAM/VRAM baskısı',
    };
  }
  return { bottleneck: false, reason: null };
}

/**
 * Yedek makine için en uygun hesabı seçer:
 * - Bakiyesi yeterli olan ve şu an en az açık makinesi bulunan hesabı (boş ikinci hesap gibi)
 *   önceliklendirir.
 * - Tüm hesapların bakiyesi tükenmişse null döner (boşuna açılış denenmez).
 */
export function pickAutoScaleAccount(
  accounts: readonly ColabAccountInfo[],
  openSlots: readonly ColabWorkSlotStatus[],
  mainAccount: string,
  mainActive: boolean
): string | null {
  if (accounts.length === 0) return DEFAULT_COLAB_ACCOUNT_ID;

  const activePerAccount = new Map<string, number>();
  if (mainActive) {
    activePerAccount.set(mainAccount, (activePerAccount.get(mainAccount) ?? 0) + 1);
  }
  for (const slot of openSlots) {
    if (!slot.active && slot.phase !== 'starting') continue;
    const acc = slot.account ?? DEFAULT_COLAB_ACCOUNT_ID;
    activePerAccount.set(acc, (activePerAccount.get(acc) ?? 0) + 1);
  }

  const eligible = accounts.filter(
    (acc) =>
      acc.balanceUnits === null ||
      (Number.isFinite(acc.balanceUnits) && acc.balanceUnits >= AUTO_SCALE_MIN_ACCOUNT_BALANCE)
  );
  if (eligible.length === 0) return null;

  const scored = eligible.map((acc) => {
    const knownOpen = activePerAccount.get(acc.id) ?? 0;
    const reportedOpen = typeof acc.activeAssignments === 'number' ? acc.activeAssignments : 0;
    const load = Math.max(knownOpen, reportedOpen);
    const hasHealthyBalance =
      acc.balanceUnits === null || acc.balanceUnits >= AUTO_SCALE_PREFERRED_ACCOUNT_BALANCE;
    return {
      id: acc.id,
      load,
      hasHealthyBalance,
      balance: acc.balanceUnits ?? 0,
    };
  });

  scored.sort((a, b) => {
    if (a.hasHealthyBalance !== b.hasHealthyBalance) return a.hasHealthyBalance ? -1 : 1;
    if (a.load !== b.load) return a.load - b.load;
    return b.balance - a.balance;
  });

  return scored[0]?.id ?? DEFAULT_COLAB_ACCOUNT_ID;
}

export interface WorkspaceLoadCandidate {
  machine?: ColabGpuTier | null;
  preparing?: number;
  session: string;
  isPrimary: boolean;
  autoScaled: boolean;
  hardware: ColabHardwareInfo | null;
}

/** Açık hazır makineler içinden yükü en düşük olanı seçer (boştaysa birincili korur). */
export function pickLeastLoadedWorkspace(
  candidates: readonly WorkspaceLoadCandidate[],
  inFlightCounts: ReadonlyMap<string, number>,
  heavyCounts: ReadonlyMap<string, number>,
  kind?: Workload
): WorkspaceLoadCandidate | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  const scored = candidates.map((candidate) => {
    const inFlight = inFlightCounts.get(candidate.session) ?? 0;
    const heavy = heavyCounts.get(candidate.session) ?? 0;
    const ramRatio = ratioOf(candidate.hardware?.ramUsedGb, candidate.hardware?.ramGb) ?? 0;
    const score = kind
      ? -availableSpeed(candidate, kind, inFlight, heavy)
      : inFlight * 10 + heavy * 15 + ramRatio * 5;
    return { candidate, inFlight, score };
  });

  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    // Eşitlikte kullanıcı birincilini tercih et (boş yedek makineye gereksiz iş kaymasın ki kapanabilsin).
    if (a.candidate.isPrimary !== b.candidate.isPrimary) return a.candidate.isPrimary ? -1 : 1;
    return 0;
  });

  return scored[0]?.candidate ?? candidates[0]!;
}

function availableSpeed(
  candidate: WorkspaceLoadCandidate,
  kind: Workload,
  count: number,
  heavy: number
): number {
  const hw = candidate.hardware;
  const ram = ratioOf(hw?.ramUsedGb, hw?.ramGb) ?? 0;
  const busyGpu =
    kind === 'gpu' &&
    ((hw?.gpuUtilPct ?? 0) >= GPU_PRESSURE_PCT ||
      (ratioOf(hw?.vramUsedMb, hw?.vramTotalMb) ?? 0) >= VRAM_SEVERE_RATIO);
  const pressure = busyGpu || ram >= RAM_SEVERE_RATIO ? 4 : ram >= RAM_PRESSURE_RATIO ? 2 : 1;
  const load =
    1 +
    Math.max(heavy, candidate.preparing ?? 0) +
    Math.max(0, count - heavy) * 0.15 +
    recentJobs(candidate.session);
  return machineSpeed(kind, candidate.machine ?? null, hw) / (pressure * load);
}

// İş durumunu sorgulayan mevcut akıştan beslenir. Ek yoklama makineyi uyanık tutmaz.
const jobCounts = new Map<string, { count: number; updated: number }>();
function recentJobs(session: string) {
  const sample = jobCounts.get(session);
  return sample && Date.now() - sample.updated < 90_000 ? sample.count : 0;
}
export function recordColabJobCount(session: string, count: number) {
  if (count > 0) jobCounts.set(session, { count, updated: Date.now() });
  else jobCounts.delete(session);
}

const inFlightOpsBySession = new Map<string, number>();
const inFlightHeavyBySession = new Map<string, number>();
const lastActivityBySession = new Map<string, number>();
const idleSinceBySession = new Map<string, number>();
const bootstrappedProjectDirs = new Set<string>();
const inFlightProjectBootstraps = new Map<string, Promise<void>>();

let inFlightBurstStart: Promise<ColabWorkSlotStatus | null> | null = null;
let lastBurstFailureAt = 0;
let reaperTimer: ReturnType<typeof setInterval> | null = null;
let reaperRunning = false;

export function getSessionInFlightCount(session: string): number {
  return inFlightOpsBySession.get(session) ?? 0;
}

export function getSessionHeavyInFlightCount(session: string): number {
  return inFlightHeavyBySession.get(session) ?? 0;
}

export function isAutoScaledSession(
  session: string,
  state: ColabWorkSlotsState = readColabWorkSlots()
): boolean {
  return state.slots.some((s) => s.autoScaled === true && (s.session === session || s.id === session));
}

export function trackColabSessionOpStart(
  session: string,
  command?: string,
  now: number = Date.now()
): void {
  inFlightOpsBySession.set(session, (inFlightOpsBySession.get(session) ?? 0) + 1);
  if (isHeavyColabCommand(command)) {
    inFlightHeavyBySession.set(session, (inFlightHeavyBySession.get(session) ?? 0) + 1);
  }
  lastActivityBySession.set(session, now);
  idleSinceBySession.delete(session);
  if (isAutoScaledSession(session)) {
    ensureColabAutoScaleReaperRunning();
  }
}

export function trackColabSessionOpEnd(
  session: string,
  command?: string,
  now: number = Date.now()
): void {
  const next = Math.max(0, (inFlightOpsBySession.get(session) ?? 0) - 1);
  if (next === 0) inFlightOpsBySession.delete(session);
  else inFlightOpsBySession.set(session, next);

  if (isHeavyColabCommand(command)) {
    const nextHeavy = Math.max(0, (inFlightHeavyBySession.get(session) ?? 0) - 1);
    if (nextHeavy === 0) inFlightHeavyBySession.delete(session);
    else inFlightHeavyBySession.set(session, nextHeavy);
  }
  lastActivityBySession.set(session, now);
  if (next === 0 && isAutoScaledSession(session)) {
    ensureColabAutoScaleReaperRunning();
  }
}

export function recordColabSessionBackgroundActivity(
  session: string,
  now: number = Date.now()
): void {
  recordColabJobCount(session, recentJobs(session) + 1);
  lastActivityBySession.set(session, now);
  idleSinceBySession.delete(session);
  if (isAutoScaledSession(session)) {
    ensureColabAutoScaleReaperRunning();
  }
}

function clearSessionTracking(session: string): void {
  inFlightOpsBySession.delete(session);
  inFlightHeavyBySession.delete(session);
  jobCounts.delete(session);
  lastActivityBySession.delete(session);
  idleSinceBySession.delete(session);
  const prefix = `${session}\u0000`;
  for (const key of bootstrappedProjectDirs) {
    if (key.startsWith(prefix)) bootstrappedProjectDirs.delete(key);
  }
  for (const key of inFlightProjectBootstraps.keys()) {
    if (key.startsWith(prefix)) inFlightProjectBootstraps.delete(key);
  }
}

export interface AutoScaleBurstDeps {
  readWorkSlots: () => ColabWorkSlotsState;
  getComputeConfig: typeof getColabComputeConfig;
  getMainStatus: typeof getColabQwenStatus;
  getMainAccount: typeof getMainColabAccount;
  listAccountIds: typeof listColabAccountIds;
  readAccounts: (bin: string) => Promise<ColabAccountInfo[]>;
  resolveBinary: typeof resolveColabBinary;
  startWorkSlot: (opts: StartColabWorkSlotOptions) => Promise<ColabWorkSlotStatus>;
  dismissSlot: (slotId: string) => void;
  now: () => number;
}

function defaultBurstDeps(): AutoScaleBurstDeps {
  return {
    readWorkSlots: readColabWorkSlots,
    getComputeConfig: getColabComputeConfig,
    getMainStatus: getColabQwenStatus,
    getMainAccount: getMainColabAccount,
    listAccountIds: listColabAccountIds,
    readAccounts: readAllColabAccounts,
    resolveBinary: resolveColabBinary,
    startWorkSlot: startColabWorkSlot,
    dismissSlot: dismissColabWorkSlot,
    now: Date.now,
  };
}

/**
 * Darboğaz algılandığında arka planda L4 -> T4 (Yüksek RAM) -> T4 sırasıyla bir yedek makine
 * açar, temel araç kutusunu kurar ve boşta kalınca kapatacak izleyicisini başlatır.
 */
export function triggerColabAutoScaleBurst(
  _reason?: string,
  overrides: Partial<AutoScaleBurstDeps> = {},
  machines: readonly ColabGpuTier[] = AUTO_SCALE_MACHINE_CANDIDATES
): Promise<ColabWorkSlotStatus | null> {
  if (inFlightBurstStart) return inFlightBurstStart;

  const deps = { ...defaultBurstDeps(), ...overrides };
  const config = deps.getComputeConfig();
  if (
    config.autoScaleEnabled === false ||
    config.autoOffloadEnabled === false ||
    config.offloadMode === 'off'
  ) {
    return Promise.resolve(null);
  }
  const now = deps.now();
  if (lastBurstFailureAt > 0 && now - lastBurstFailureAt < AUTO_SCALE_FAILURE_COOLDOWN_MS) {
    return Promise.resolve(null);
  }

  const state = deps.readWorkSlots();
  const openSlots = state.slots.filter((s) => s.active || s.phase === 'starting');
  const eligibleMachines = machines.filter(
    (machine) => !openSlots.some((slot) => slot.phase === 'starting' && slot.machine === machine)
  );
  if (!eligibleMachines.length) return Promise.resolve(null);
  const autoScaledOpen = openSlots.filter((s) => s.autoScaled === true);
  if (
    autoScaledOpen.length >= AUTO_SCALE_MAX_WORKERS ||
    openSlots.length >= MAX_COLAB_WORK_SLOTS
  ) {
    return Promise.resolve(null);
  }

  const slotId = nextColabAutoScaleSlotId(state);

  const task = (async (): Promise<ColabWorkSlotStatus | null> => {
    try {
      const mainStatus = deps.getMainStatus();
      const mainAccount = deps.getMainAccount();
      const accountIds = deps.listAccountIds();
      const accounts =
        accountIds.length > 0 ? await deps.readAccounts(deps.resolveBinary()).catch(() => []) : [];
      const chosenAccount =
        accounts.length > 0
          ? pickAutoScaleAccount(accounts, openSlots, mainAccount, mainStatus.activeSession)
          : DEFAULT_COLAB_ACCOUNT_ID;
      if (!chosenAccount) {
        lastBurstFailureAt = deps.now();
        return null;
      }

      const started = await deps.startWorkSlot({
        slotId,
        machine: eligibleMachines[0]!,
        fallbackMachines: eligibleMachines,
        account: chosenAccount,
        autoScaled: true,
        maxWaitMs: AUTO_SCALE_SEARCH_MAX_WAIT_MS,
        computeIdleTimeoutMinutes: AUTO_SCALE_VM_GUARD_IDLE_MINUTES,
        awaitToolbox: true,
      });

      if (!started.active || started.phase !== 'running') {
        lastBurstFailureAt = deps.now();
        // Otomatik yedek bulunamadıysa arayüzü hata kartıyla kirletme.
        if (started.phase === 'error') {
          deps.dismissSlot(slotId);
        }
        return null;
      }

      lastActivityBySession.set(started.session, deps.now());
      idleSinceBySession.delete(started.session);
      ensureColabAutoScaleReaperRunning();
      return started;
    } catch {
      lastBurstFailureAt = deps.now();
      return null;
    }
  })().finally(() => {
    if (inFlightBurstStart === task) {
      inFlightBurstStart = null;
    }
  });

  inFlightBurstStart = task;
  return task;
}

export interface ResolveAutoScaledTargetOptions {
  explicitSession?: string;
  command?: string;
  triggerScale?: boolean;
  /** Yalnızca hibrit planlamada kullanılır. Açıkça istenen uzak komut yerelde yürütülmez. */
  projectHost?: ProjectHostProfile | null;
  /** Bağlantı izni ve yük ölçümü doğrulanmış ikinci bilgisayar. */
  mac?: MacWorker;
  sourceOnly?: boolean;
  timing?: RouteTiming;
  measured?: (session: string) => number | undefined;
  preparing?: ReadonlyMap<string, number>;
  deps?: {
    readWorkSlots?: () => ColabWorkSlotsState;
    getMainStatus?: typeof getColabQwenStatus;
    getMainSession?: typeof getMainColabSession;
    isMainShared?: (state: ColabWorkSlotsState) => boolean;
    resolveDefaultTarget?: (session?: string) => { colabBin: string; session: string };
    getMuxPressureAt?: (session: string) => number | null;
    getComputeConfig?: typeof getColabComputeConfig;
    triggerBurst?: (
      reason?: string,
      machines?: readonly ColabGpuTier[]
    ) => Promise<ColabWorkSlotStatus | null>;
    now?: () => number;
  };
}

export interface AutoScaledTargetResolution {
  session: string;
  autoRouted: boolean;
  autoScaledSlot: boolean;
  triggeredScale: boolean;
  bottleneckReason: string | null;
  route?: WorkRoute;
}

/**
 * Bir komut için hedef Colab oturumunu seçer:
 * - Açıktan oturum/çalışma alanı verilmişse ona dokunmaz.
 * - Ağır işlerde uyum, anlık yük ve iş türüne göre en hızlı hazır alanı seçer.
 * - Seçilen makinede darboğaz varsa ve otomatik ölçekleme açıksa arka planda uygun yedek aramasını
 *   başlatır (mevcut komutu bloklamaz).
 */
export function resolveAutoScaledColabTarget(
  options: ResolveAutoScaledTargetOptions = {}
): AutoScaledTargetResolution {
  const readWork = options.deps?.readWorkSlots ?? readColabWorkSlots;
  const resolveDefault = options.deps?.resolveDefaultTarget ?? resolveColabComputeTarget;
  const state = readWork();

  const explicit = options.explicitSession?.trim();
  if (explicit) {
    const target = resolveDefault(explicit);
    return {
      session: target.session,
      autoRouted: false,
      autoScaledSlot: isAutoScaledSession(target.session, state),
      triggeredScale: false,
      bottleneckReason: null,
    };
  }

  const getMain = options.deps?.getMainStatus ?? getColabQwenStatus;
  const getMainSess = options.deps?.getMainSession ?? getMainColabSession;
  const checkMainShared = options.deps?.isMainShared ?? isMainSharedAsWork;
  const getMuxPressure = options.deps?.getMuxPressureAt ?? getColabMuxPressureAt;
  const getConfig = options.deps?.getComputeConfig ?? getColabComputeConfig;
  const triggerBurst =
    options.deps?.triggerBurst ??
    ((reason, machines) => triggerColabAutoScaleBurst(reason, {}, machines));
  const now = (options.deps?.now ?? Date.now)();

  const defaultTarget = resolveDefault(undefined);
  const hybridPlan = options.projectHost !== undefined;
  const config = getConfig();
  const mode = config.autoOffloadEnabled === false ? 'off' : (config.offloadMode ?? 'hybrid');
  const kind = commandWorkload(options.command);
  if (hybridPlan && options.sourceOnly && mode === 'hybrid') {
    return {
      session: defaultTarget.session,
      autoRouted: false,
      autoScaledSlot: false,
      triggeredScale: false,
      bottleneckReason: null,
      route: {
        target: 'local',
        kind,
        reason: 'Bu komut projenin kendi dosyalarını veya sistemini gerektiriyor.',
      },
    };
  }
  const adaptive = mode !== 'off' && kind !== 'device' && kind !== 'single';
  const enabled =
    mode !== 'off' && config.autoScaleEnabled !== false && options.triggerScale !== false;
  const accelerated = kind === 'gpu' || kind === 'tpu';
  const activeReadySlots = state.slots.filter((s) => s.active && s.phase === 'running');
  const mainStatus = getMain();
  const mainSess = getMainSess();
  const mainReady =
    mainStatus.activeSession &&
    (checkMainShared(state) || activeReadySlots.length === 0);

  const candidates: WorkspaceLoadCandidate[] = activeReadySlots.map((slot) => ({
    session: slot.session,
    preparing: options.preparing?.get(slot.session) ?? 0,
    machine:
      slot.machine ?? (isColabMachineId(slot.hardware?.gpuShort) ? slot.hardware.gpuShort : null),
    isPrimary: slot.session === defaultTarget.session,
    autoScaled: slot.autoScaled === true,
    hardware: slot.hardware,
  }));
  if (mainReady && !candidates.some((c) => c.session === mainSess)) {
    candidates.push({
      session: mainSess,
      preparing: options.preparing?.get(mainSess) ?? 0,
      machine:
        mainStatus.machine ??
        (isColabMachineId(mainStatus.hardware?.gpuShort) ? mainStatus.hardware.gpuShort : null),
      isPrimary: mainSess === defaultTarget.session,
      autoScaled: false,
      hardware: mainStatus.hardware,
    });
  }

  // Yalnızca hazır ve iş yüküyle uyumlu makineleri değerlendir.
  const usable = candidates.filter((c) => {
    if (accelerated && !isCompatibleWorker(kind, c.machine ?? null)) return false;
    const free = c.hardware?.ramFreeGb ?? c.hardware?.ramGb;
    return !options.timing?.memoryGb || free == null || free >= options.timing.memoryGb;
  });
  if (activeReadySlots.some((s) => s.autoScaled)) ensureColabAutoScaleReaperRunning();
  const incomingHeavy = adaptive || isHeavyColabCommand(options.command);
  const measurements = new Map(usable.map((c) => [c.session, options.measured?.(c.session)]));
  const ranked = pickLeastLoadedWorkspace(
    usable,
    inFlightOpsBySession,
    inFlightHeavyBySession,
    adaptive || (options.mac && kind === 'single') ? kind : undefined
  );
  // Aynı işi daha önce çalıştırmış iki makine arasında gözlenen toplam süre belirleyici.
  // Yeni makineyi, daha önce ölçüm yok diye hiç değerlendirmeden eleme.
  const expected = (c: WorkspaceLoadCandidate) => {
    const measured = measurements.get(c.session);
    if (measured === undefined) return Infinity;
    const speed = availableSpeed(
      c,
      kind,
      getSessionInFlightCount(c.session),
      getSessionHeavyInFlightCount(c.session)
    );
    return (measured * machineSpeed(kind, c.machine ?? null, c.hardware)) / Math.max(1, speed);
  };
  const picked =
    adaptive && ranked && measurements.get(ranked.session) !== undefined
      ? usable.reduce((best, c) => (expected(c) < expected(best) ? c : best), ranked)
      : ranked;
  const worker = picked
    ? {
        session: picked.session,
        machine: picked.machine ?? null,
        speed: availableSpeed(
          picked,
          kind,
          getSessionInFlightCount(picked.session),
          getSessionHeavyInFlightCount(picked.session)
        ),
        measuredSeconds:
          measurements.get(picked.session) === undefined ? undefined : expected(picked),
      }
    : undefined;
  const route = hybridPlan
    ? chooseExecution(kind, mode, options.projectHost ?? null, worker, options.timing, options.mac)
    : undefined;
  const order = burstOrder(kind);
  const open = state.slots.filter((s) => s.active || s.phase === 'starting');
  const mayStart =
    enabled &&
    adaptive &&
    (mainReady || open.length > 0) &&
    open.length < MAX_COLAB_WORK_SLOTS &&
    open.filter((s) => s.autoScaled).length < AUTO_SCALE_MAX_WORKERS &&
    (!lastBurstFailureAt || now - lastBurstFailureAt >= AUTO_SCALE_FAILURE_COOLDOWN_MS) &&
    !inFlightBurstStart &&
    !open.some((s) => s.autoScaled && s.phase === 'starting');
  const prepare = (reason: string, machines: readonly ColabGpuTier[]) => {
    if (!mayStart || options.timing?.remainingSeconds === 0) return false;
    const pending = open.filter((s) => s.phase === 'starting');
    const tiers = machines.filter((machine) => !pending.some((s) => s.machine === machine));
    if (!tiers.length) return false;
    void triggerBurst(reason, tiers).catch(() => null);
    return true;
  };
  if (!picked) {
    const triggeredScale = prepare('uygun makine bekleniyor', order);
    if (!hybridPlan && accelerated) {
      throw new Error(
        kind === 'gpu' ? 'Hazır bir NVIDIA çalışma alanı yok.' : 'Hazır bir TPU çalışma alanı yok.'
      );
    }
    return {
      session: defaultTarget.session,
      autoRouted: false,
      autoScaledSlot: false,
      triggeredScale,
      bottleneckReason: null,
      route,
    };
  }
  const background = recentJobs(picked.session);
  const decision = detectColabBottleneck({
    inFlight: getSessionInFlightCount(picked.session) + background,
    inFlightHeavy: getSessionHeavyInFlightCount(picked.session) + background,
    incomingHeavy,
    hardware: picked.hardware,
    lastMuxPressureAt: getMuxPressure(picked.session),
    now,
  });

  let triggeredScale = false;
  if (
    decision.bottleneck &&
    incomingHeavy &&
    (route?.target !== 'local' || options.projectHost?.level === 'stressed')
  ) {
    const idle = usable.some(
      (c) =>
        c.session !== picked.session &&
        getSessionInFlightCount(c.session) + recentJobs(c.session) + (c.preparing ?? 0) === 0
    );
    if (!idle) triggeredScale = prepare(decision.reason ?? 'yoğunluk', order);
  } else if (
    adaptive &&
    hybridPlan &&
    !accelerated &&
    mode === 'hybrid' &&
    (kind === 'build' ||
      kind === 'ray' ||
      options.projectHost?.level === 'stressed' ||
      (options.timing?.localSeconds ?? 0) > 30) &&
    !usable.some((c) => c.machine === 'G4' || c.machine === 'V6E1') &&
    (options.timing?.remainingSeconds ?? options.timing?.localSeconds ?? Infinity) > 30
  ) {
    // Yavaş birincil makine varken yerel işi bekletme. Bir sonraki parça hazır yedeği kullanır.
    const upgrades = order.filter((tier) => {
      if (tier !== 'G4' && tier !== 'V6E1') return false;
      const speed = machineSpeed(kind, tier);
      return (
        speed > (worker?.speed ?? 0) &&
        chooseExecution(
          kind,
          mode,
          options.projectHost ?? null,
          { machine: tier, session: '', speed },
          options.timing,
          options.mac
        ).target === 'colab'
      );
    });
    triggeredScale = prepare('daha hızlı paralel işlemci', upgrades);
  }

  return {
    session: picked.session,
    autoRouted: picked.session !== defaultTarget.session,
    autoScaledSlot: picked.autoScaled,
    triggeredScale,
    bottleneckReason: decision.reason,
    ...(route ? { route } : {}),
  };
}

/**
 * Yeni açılan otomatik yedek makinede proje ilk kez eşitlendiğinde, JS/TS proje komutunun
 * bağımlılık (node_modules) eksikliğinden düşmemesi için tek seferlik hızlı kurulum yapar.
 */
export async function bootstrapBurstProjectDepsIfNeeded(options: {
  session: string;
  remoteDir: string;
  command: string;
  colabBin: string;
  runCommand?: typeof runColabSshCommand;
}): Promise<boolean> {
  if (!isAutoScaledSession(options.session)) return false;
  if (!needsNodeProjectDeps(options.command)) return false;

  const validSession = assertValidColabSessionName(options.session);
  const key = `${validSession}\u0000${options.remoteDir}`;
  if (bootstrappedProjectDirs.has(key)) return false;

  const existing = inFlightProjectBootstraps.get(key);
  if (existing) {
    await existing;
    return false;
  }

  const run = options.runCommand ?? runColabSshCommand;
  let installed = false;
  const task = (async () => {
    const script = `set -e
cd ${shellQuote(options.remoteDir)}
if [ -d node_modules ]; then
  echo "SOVRA_DEPS_OK"
  exit 0
fi
[ -f ${COLAB_TOOLBOX_DIR}/env.sh ] && . ${COLAB_TOOLBOX_DIR}/env.sh
export SOVRA_COLAB=1
if [ -f pnpm-lock.yaml ] && command -v pnpm >/dev/null 2>&1; then
  pnpm install --frozen-lockfile || pnpm install
  echo "SOVRA_DEPS_INSTALLED"
elif [ -f package-lock.json ] && command -v npm >/dev/null 2>&1; then
  npm ci || npm install
  echo "SOVRA_DEPS_INSTALLED"
elif [ -f yarn.lock ] && command -v yarn >/dev/null 2>&1; then
  yarn install --frozen-lockfile || yarn install
  echo "SOVRA_DEPS_INSTALLED"
fi
`;
    const res = await run(options.colabBin, validSession, ['bash'], {
      timeoutMs: 240_000,
      input: script,
    });
    if (res.code === 0) {
      bootstrappedProjectDirs.add(key);
      installed = res.stdout.includes('SOVRA_DEPS_INSTALLED');
    }
  })()
    .catch(() => undefined)
    .finally(() => {
      if (inFlightProjectBootstraps.get(key) === task) {
        inFlightProjectBootstraps.delete(key);
      }
    });

  inFlightProjectBootstraps.set(key, task);
  await task;
  return installed;
}

export interface ReapAutoScaleDeps {
  readWorkSlots: () => ColabWorkSlotsState;
  resolveAccountBinary: (account: string | null) => string;
  inspectRemoteActivity: (
    colabBin: string,
    session: string,
    timeoutMs?: number
  ) => Promise<RemoteComputeActivity | null>;
  stopWorkSlot: (slotId: string) => Promise<ColabWorkSlotStatus>;
  refreshWorkSlots?: () => Promise<ColabWorkSlotStatus[]>;
  refreshStatus: () => Promise<unknown>;
  getMuxPressureAt: (session: string) => number | null;
  now: () => number;
  idleGraceMs: number;
}

function defaultReapDeps(): ReapAutoScaleDeps {
  return {
    readWorkSlots: readColabWorkSlots,
    resolveAccountBinary: (account) => resolveColabAccountBinary(account, resolveColabBinary()),
    inspectRemoteActivity: inspectRemoteComputeActivityViaSsh,
    stopWorkSlot: stopColabWorkSlot,
    refreshWorkSlots: refreshColabWorkSlots,
    refreshStatus: () => refreshColabQwenStatus({ skipRemoteActivityProbe: true }),
    getMuxPressureAt: getColabMuxPressureAt,
    now: Date.now,
    idleGraceMs: AUTO_SCALE_IDLE_GRACE_MS,
  };
}

/**
 * Otomatik açılmış yedek makineleri denetler; yerel + uzak tüm işleri bitmiş ve 10 dakikalık
 * bekleme süresi dolmuş olanları otomatik kapatır.
 */
export async function reapIdleColabAutoScaledSlots(
  overrides: Partial<ReapAutoScaleDeps> = {}
): Promise<string[]> {
  const deps = { ...defaultReapDeps(), ...overrides };
  const state = deps.readWorkSlots();
  const autoSlots = state.slots.filter((s) => s.autoScaled === true && s.active && s.phase === 'running');
  if (autoSlots.length === 0) {
    const anyStarting = state.slots.some((s) => s.autoScaled === true && s.phase === 'starting');
    if (!anyStarting) stopColabAutoScaleReaper();
    return [];
  }

  const now = deps.now();
  // Birincil makine hâlâ darboğazdaysa yedek makineyi erken kapatma.
  const primarySlots = state.slots.filter((s) => s.autoScaled !== true && s.active && s.phase === 'running');
  const primaryStillUnderPressure = primarySlots.some((slot) =>
    detectColabBottleneck({
      inFlight: getSessionInFlightCount(slot.session),
      inFlightHeavy: getSessionHeavyInFlightCount(slot.session),
      incomingHeavy: false,
      hasIncoming: false,
      hardware: slot.hardware,
      lastMuxPressureAt: deps.getMuxPressureAt(slot.session),
      now,
    }).bottleneck
  );

  const stoppedIds: string[] = [];
  let refreshedWorkSlots = false;

  for (const slot of autoSlots) {
    if (getSessionInFlightCount(slot.session) > 0) {
      idleSinceBySession.delete(slot.session);
      continue;
    }
    if (primaryStillUnderPressure) {
      // Birincil darboğaz geçiciyse yedek makinenin birikmiş boşta süresini sıfırlama.
      continue;
    }

    const lastLocal = Math.max(
      slot.startedAt ?? 0,
      lastActivityBySession.get(slot.session) ?? 0
    );
    if (lastLocal > 0 && now - lastLocal < deps.idleGraceMs) {
      continue;
    }

    const bin = deps.resolveAccountBinary(slot.account);
    const remote = await deps.inspectRemoteActivity(bin, slot.session, 10_000).catch(() => null);
    if (remote === null) {
      // VM içi 10 dk bekçisi makineyi zaten kapattıysa SSH ulaşılamaz olur; yerel boşta süresi
      // dolduysa colab sessions ile durumu bir kez eşitle (canlı işi zorla öldürmeden).
      const firstIdle = idleSinceBySession.get(slot.session);
      const localIdleExpired =
        (lastLocal > 0 && now - lastLocal >= deps.idleGraceMs) ||
        (firstIdle !== undefined && now - firstIdle >= deps.idleGraceMs);
      if (localIdleExpired && !refreshedWorkSlots) {
        refreshedWorkSlots = true;
        await deps.refreshWorkSlots?.().catch(() => undefined);
      }
      continue;
    }
    if (remote.activeJobs > 0) {
      lastActivityBySession.set(slot.session, now);
      idleSinceBySession.delete(slot.session);
      continue;
    }
    if (remote.lastActivityAt !== null && now - remote.lastActivityAt < deps.idleGraceMs) {
      lastActivityBySession.set(slot.session, Math.max(lastLocal, remote.lastActivityAt));
      idleSinceBySession.delete(slot.session);
      continue;
    }

    const firstIdleAt = idleSinceBySession.get(slot.session);
    const effectiveIdleSince =
      remote.lastActivityAt !== null
        ? Math.max(lastLocal, remote.lastActivityAt)
        : (firstIdleAt ?? now);
    if (firstIdleAt === undefined) {
      idleSinceBySession.set(slot.session, effectiveIdleSince);
    }
    if (now - effectiveIdleSince < deps.idleGraceMs) {
      continue;
    }

    await deps.stopWorkSlot(slot.id).catch(() => undefined);
    clearSessionTracking(slot.session);
    stoppedIds.push(slot.id);
  }

  if (stoppedIds.length > 0 || refreshedWorkSlots) {
    if (stoppedIds.length > 0) {
      await deps.refreshStatus().catch(() => undefined);
    }
    const remaining = deps
      .readWorkSlots()
      .slots.some((s) => s.autoScaled === true && (s.active || s.phase === 'starting'));
    if (!remaining) {
      stopColabAutoScaleReaper();
    }
  }

  return stoppedIds;
}

/** Otomatik yedek makine varken boşta kapanma izleyicisini başlatır (yoksa kendi durur). */
export function ensureColabAutoScaleReaperRunning(): void {
  if (reaperTimer) return;
  reaperTimer = setInterval(() => {
    if (reaperRunning) return;
    reaperRunning = true;
    void reapIdleColabAutoScaledSlots()
      .catch(() => undefined)
      .finally(() => {
        reaperRunning = false;
      });
  }, AUTO_SCALE_REAPER_INTERVAL_MS);
  reaperTimer.unref?.();
}

export function stopColabAutoScaleReaper(): void {
  if (!reaperTimer) return;
  clearInterval(reaperTimer);
  reaperTimer = null;
}

/** Testler için tüm otomatik ölçekleme durumunu sıfırlar. */
export function resetColabAutoScalerForTests(): void {
  stopColabAutoScaleReaper();
  inFlightOpsBySession.clear();
  inFlightHeavyBySession.clear();
  jobCounts.clear();
  lastActivityBySession.clear();
  idleSinceBySession.clear();
  bootstrappedProjectDirs.clear();
  inFlightProjectBootstraps.clear();
  inFlightBurstStart = null;
  lastBurstFailureAt = 0;
  reaperRunning = false;
}
