import {
  colabAccountLabel,
  DEFAULT_COLAB_ACCOUNT_ID,
  isKnownColabAccount,
  listColabAccountIds,
  pickColabAccount,
  readAllColabAccounts,
  resolveColabAccountBinary,
} from './accounts';
import {
  COLAB_NEW_TIMEOUT_MS,
  colabMachineDisplayName,
  createColabSessionWhenAvailable,
} from './machines';
import { sendColabTelegram } from './notify';
import {
  getColabComputeConfig,
  getColabQwenStatus,
  getMainColabAccount,
  getMainColabSession,
  isMainAiInUse,
  mainColabBinary,
  parseColabUsage,
  recordColabMachineRates,
  releaseMainMachineForWork,
  resolveColabBinary,
  stopMainAiForWork,
  takeOverMachineAsMain,
} from './runtime';
import {
  closeColabSshMaster,
  deployColabVmGuardianViaSsh,
  execFileAsync,
  inspectColabHardwareViaSsh,
  pushColabVmGuardianConfigViaSsh,
  type ColabGpuTier,
  type ColabHardwareInfo,
} from './ssh';
import { ensureColabToolbox, startColabToolbox } from './toolbox';
import {
  AUTO_SCALE_IDLE_TIMEOUT_MINUTES,
  COLAB_MAIN_WORKSPACE_ID,
  COLAB_WORK_SESSION,
  MAX_COLAB_WORK_SLOTS,
  nextColabWorkSlotId,
  pickDefaultWorkSlot,
  readColabWorkSlots,
  readColabWorkSlotStatus,
  setDefaultColabWorkSlotId,
  writeColabWorkSlots,
  writeColabWorkSlotStatus,
  type ColabWorkSlotsState,
  type ColabWorkSlotStatus,
} from './work-slot-state';

/**
 * Ayrı çalışma alanı makineleri: yapay zekâ makinesinden bağımsız, her biri ayrı bir Colab
 * oturumu (aynı ya da farklı hesapta). Aynı anda birden fazlası açık olabilir. Komutlar
 * (colab_project_run, colab_exec, işler) varsayılan alana gider; istenirse belirli bir alan
 * seçilebilir. Hiç alan açık değilken ana makine kullanılır.
 */

export {
  COLAB_MAIN_WORKSPACE_ID,
  COLAB_WORK_SESSION,
  MAX_COLAB_WORK_SLOTS,
  type ColabWorkSlotStatus,
};

const inFlightWorkStarts = new Map<string, Promise<ColabWorkSlotStatus>>();
/** Sırada bekleyen açılışları durdurmak için (kapat tuşu). */
const workStartAborts = new Map<string, AbortController>();

/**
 * `colab new` en fazla 4 dakika bekler; makine bilgisi ve koruma kurulumu da eklenince bir
 * açılış 6 dakikayı geçmez. Bu süreyi aşan ve bu süreçte sürmeyen bir "açılıyor" durumu
 * (ör. uygulama açılış sırasında yeniden başladıysa) sonsuza dek asılı kalmasın.
 */
export const STALE_WORK_START_MS = COLAB_NEW_TIMEOUT_MS + 120_000;

export function settleStaleWorkStart(
  status: ColabWorkSlotStatus,
  now: number = Date.now(),
  startInFlight: boolean = inFlightWorkStarts.has(status.id)
): ColabWorkSlotStatus {
  if (status.phase !== 'starting' || startInFlight) return status;
  if (now - status.updatedAt < STALE_WORK_START_MS) return status;
  const machine = status.machine ? colabMachineDisplayName(status.machine) : 'Makine';
  const who = colabAccountLabel(status.account ?? DEFAULT_COLAB_ACCOUNT_ID);
  return writeColabWorkSlotStatus(
    {
      active: false,
      phase: 'error',
      stageLabel: 'Çalışma makinesi açılamadı',
      error: `${machine} bulunamadı: ${who} için açılış zamanında tamamlanmadı. Tekrar deneyebilir ya da başka makine seçebilirsin.`,
      hardware: null,
      guardActive: false,
      startedAt: null,
      startBalance: null,
    },
    status.id
  );
}

/** Tüm çalışma alanları (asılı kalmış açılışlar düzeltilmiş) ve varsayılan alan. */
export function getColabWorkSlotsState(): ColabWorkSlotsState {
  const state = readColabWorkSlots();
  return { ...state, slots: state.slots.map((slot) => settleStaleWorkStart(slot)) };
}

/** Açık, açılan ya da hata veren çalışma alanları (arayüz ve araçlar için). */
export function listColabWorkSlots(): ColabWorkSlotStatus[] {
  return getColabWorkSlotsState().slots.filter(
    (s) => s.active || s.phase === 'starting' || s.phase === 'stopping' || s.phase === 'error'
  );
}

/** Varsayılan alanın durumu (tek alanlı eski arayüz ve mobil uygulama için). */
export function getColabWorkSlotStatus(): ColabWorkSlotStatus {
  const state = getColabWorkSlotsState();
  return pickDefaultWorkSlot(state) ?? readColabWorkSlotStatus();
}

export function getDefaultColabWorkSlotId(): string | null {
  const state = readColabWorkSlots();
  const slot = pickDefaultWorkSlot(state);
  return slot?.active ? slot.id : null;
}

/** Yapay zekâ makinesi açık ve aynı zamanda çalışma alanı olarak da kullanılıyor mu (ortak). */
export function isMainSharedAsWork(state: ColabWorkSlotsState = readColabWorkSlots()): boolean {
  return state.mainShared === true && getColabQwenStatus().activeSession;
}

/** Ortak kullanılan yapay zekâ makinesi birincil seçilmiş mi (komutlar ona gider). */
function isMainPrimary(state: ColabWorkSlotsState): boolean {
  return state.defaultId === COLAB_MAIN_WORKSPACE_ID && isMainSharedAsWork(state);
}

/**
 * Komutların kendiliğinden gittiği yerin kimliği (birincil alan): bir çalışma alanı, ortak
 * kullanılan yapay zekâ makinesi (`main`), ya da hiç çalışma alanı yokken açık ana makine.
 */
export function getPrimaryColabWorkspaceId(): string | null {
  const state = readColabWorkSlots();
  const mainActive = getColabQwenStatus().activeSession;
  if (isMainPrimary(state)) return COLAB_MAIN_WORKSPACE_ID;
  const slot = pickDefaultWorkSlot(state);
  if (slot?.active) return slot.id;
  return mainActive ? COLAB_MAIN_WORKSPACE_ID : null;
}

/**
 * Birincil alanı seçer. `main` verilirse yapay zekâ makinesi ortak kullanıma alınır ve birincil
 * olur. Alan açık değilse false.
 */
export function setDefaultColabWorkSlot(id: string): boolean {
  if (id === COLAB_MAIN_WORKSPACE_ID) {
    if (!setMainSharedAsWork(true)) return false;
    setDefaultColabWorkSlotId(COLAB_MAIN_WORKSPACE_ID);
    return true;
  }
  const state = readColabWorkSlots();
  const slot = state.slots.find((s) => s.id === id && s.active);
  if (!slot) return false;
  setDefaultColabWorkSlotId(id);
  return true;
}

/**
 * Yapay zekâ makinesini aynı zamanda çalışma alanı olarak kullan (ortak) ya da ortaklığı kaldır.
 * Ortak kullanım açılınca makineye araç kutusu kurulur; yapay zekâ çalışmaya devam eder.
 */
export function setMainSharedAsWork(shared: boolean): boolean {
  const state = readColabWorkSlots();
  if (!shared) {
    writeColabWorkSlots({
      ...state,
      mainShared: false,
      defaultId: state.defaultId === COLAB_MAIN_WORKSPACE_ID ? null : state.defaultId,
    });
    return true;
  }
  if (!getColabQwenStatus().activeSession) return false;
  if (state.mainShared !== true) writeColabWorkSlots({ ...state, mainShared: true });
  startColabToolbox(mainColabBinary(), getMainColabSession());
  return true;
}

/** Alanın kısa adı: "İkinci hesap · A100". */
export function colabWorkSlotLabel(slot: ColabWorkSlotStatus): string {
  const machine = slot.machine ? colabMachineDisplayName(slot.machine) : 'Colab';
  return listColabAccountIds().length > 1
    ? `${colabAccountLabel(slot.account ?? DEFAULT_COLAB_ACCOUNT_ID)} · ${machine}`
    : machine;
}

function workBinary(account: string | null): string {
  return resolveColabAccountBinary(account, resolveColabBinary());
}

export type ColabWorkspaceRef =
  | { kind: 'work'; slot: ColabWorkSlotStatus }
  | { kind: 'main'; session: string }
  | null;

/**
 * Araçların verdiği alan adını çözer: alan kimliği (sovra-is-2), makine adı ("A100", "L4"),
 * ya da yapay zekâ makinesi ("main", "ai"). Bulunamazsa null.
 */
export function resolveColabWorkspaceRef(ref: string | null | undefined): ColabWorkspaceRef {
  const wanted = ref?.trim();
  if (!wanted) return null;
  const lower = wanted.toLowerCase();
  const mainSession = getMainColabSession();
  const mainActive = getColabQwenStatus().activeSession;
  if (lower === 'main' || lower === 'ai' || lower === 'ana') {
    return mainActive ? { kind: 'main', session: mainSession } : null;
  }
  if (mainActive && wanted === mainSession) {
    return { kind: 'main', session: mainSession };
  }
  const active = readColabWorkSlots().slots.filter((s) => s.active);
  const byId = active.find((s) => s.id === wanted);
  if (byId) return { kind: 'work', slot: byId };
  const byMachine = active.filter((s) => (s.machine ?? '').toLowerCase() === lower);
  if (byMachine.length > 0) {
    const preferred = getDefaultColabWorkSlotId();
    return { kind: 'work', slot: byMachine.find((s) => s.id === preferred) ?? byMachine[0]! };
  }
  return null;
}

/**
 * Komutların gideceği makine: belirli bir alan istendiyse o, değilse varsayılan çalışma alanı,
 * hiç alan açık değilse ana makine.
 */
export function resolveColabComputeTarget(session?: string): { colabBin: string; session: string } {
  const explicit = session?.trim();
  const mainSession = getMainColabSession();
  const mainActive = getColabQwenStatus().activeSession;
  const state = readColabWorkSlots();
  if (explicit) {
    if (mainActive && explicit === mainSession) {
      return { colabBin: mainColabBinary(), session: mainSession };
    }
    const activeSlot = state.slots.find(
      (s) => s.active && (s.session === explicit || s.id === explicit)
    );
    if (activeSlot)
      return { colabBin: workBinary(activeSlot.account), session: activeSlot.session };
    const slot = state.slots.find((s) => s.session === explicit || s.id === explicit);
    if (slot) return { colabBin: workBinary(slot.account), session: slot.session };
    return { colabBin: mainColabBinary(), session: explicit };
  }
  if (isMainPrimary(state)) return { colabBin: mainColabBinary(), session: mainSession };
  const work = pickDefaultWorkSlot(state);
  if (work?.active) return { colabBin: workBinary(work.account), session: work.session };
  return { colabBin: mainColabBinary(), session: mainSession };
}

async function stopWorkVm(account: string | null, session: string): Promise<void> {
  const bin = workBinary(account);
  await closeColabSshMaster(bin, session).catch(() => undefined);
  await execFileAsync(bin, ['stop', '-s', session], { timeoutMs: 45_000 }).catch(() => undefined);
}

export interface AdoptMainMachineOptions {
  /**
   * Makinede yapay zekâ (sohbet modeli ya da Medya Stüdyosu) çalışıyorsa önce durdur; VRAM
   * boşalır. Verilmezse ve yapay zekâ çalışıyorsa çevrilmez (kullanıcıya sorulmalı).
   */
  stopAi?: boolean;
}

/**
 * Açık yapay zekâ makinesini kapatmadan çalışma alanına çevirir. Makine aynen açık kalır;
 * yapay zekâ için sonra ayrı bir makine açılabilir. Başka çalışma alanları açıkken de olur.
 * Çevrilemezse açıklamalı bir hata fırlatır.
 */
export async function adoptMainMachineAsWorkSlot(
  options: AdoptMainMachineOptions = {}
): Promise<ColabWorkSlotStatus> {
  const before = readColabWorkSlots();
  const open = before.slots.filter((s) => s.active || s.phase === 'starting');
  if (open.length >= MAX_COLAB_WORK_SLOTS) {
    throw new Error(
      `En fazla ${MAX_COLAB_WORK_SLOTS} çalışma alanı aynı anda açık olabilir; önce birini kapat.`
    );
  }
  if (!getColabQwenStatus().activeSession) {
    throw new Error('Yapay zekâ makinesi kapalı; çalışma alanına çevrilecek makine yok.');
  }
  if (isMainAiInUse()) {
    if (!options.stopAi) {
      throw new Error(
        'Bu makinede yapay zekâ çalışıyor. Çalışma alanına çevirmek için önce yapay zekâ kapatılmalı.'
      );
    }
    await stopMainAiForWork();
  }
  const released = releaseMainMachineForWork({ avoidSessions: open.map((s) => s.session) });
  if (!released) {
    throw new Error(
      getColabQwenStatus().activeSession
        ? 'Yapay zekâ makinesi şu an hazırlanıyor ya da yapay zekâ kapanmadı; biraz sonra yeniden dene.'
        : 'Yapay zekâ makinesi kapandı; çalışma alanına çevrilemedi.'
    );
  }
  const machineName = released.machine ? colabMachineDisplayName(released.machine) : 'Colab';
  // Yapay zekâ makinesine araç kurulmaz; çalışma alanına çevrildiği an kurulum başlar.
  startColabToolbox(workBinary(released.account), released.session);
  const slot = writeColabWorkSlotStatus(
    {
      active: true,
      phase: 'running',
      account: released.account,
      session: released.session,
      machine: released.machine,
      stageLabel: `${colabAccountLabel(released.account ?? DEFAULT_COLAB_ACCOUNT_ID)} · ${machineName}`,
      error: null,
      hardware: released.hardware,
      guardActive: released.guardActive,
      startedAt: Date.now(),
      startBalance: released.startBalance ?? getColabQwenStatus().balanceUnits,
    },
    released.session
  );
  // Ortak kullanım bu makine için bitti; birincil oysa çalışma alanı olarak da birincil kalır.
  const after = readColabWorkSlots();
  writeColabWorkSlots({
    ...after,
    mainShared: false,
    defaultId: before.defaultId === COLAB_MAIN_WORKSPACE_ID ? slot.id : after.defaultId,
  });
  return slot;
}

export interface StartColabWorkSlotOptions {
  machine: ColabGpuTier;
  /** İlk makine bulunamazsa sırayla denenecek alternatif makineler (ör. L4 -> T4_HM -> T4). */
  fallbackMachines?: readonly ColabGpuTier[];
  account?: string;
  /** Bu alanı (yeniden) aç; makine ya da hesap farklıysa önceki makine kapanır. */
  slotId?: string;
  /** Açık alanlara dokunmadan yeni bir alan ekle. */
  add?: boolean;
  /** Darboğazda otomatik açılan geçici yedek makine (işi bitince kendiliğinden kapanır). */
  autoScaled?: boolean;
  /** Makine arama süresi üst sınırı (ms); verilmezse varsayılan uzun bekleme kullanılır. */
  maxWaitMs?: number;
  /** Makine tarafındaki boşta kapanma koruma süresi (dk); verilmezse kullanıcı ayarı kullanılır. */
  computeIdleTimeoutMinutes?: number;
  /** True ise temel araç kutusu kurulmadan alan "çalışıyor" olarak işaretlenmez. */
  awaitToolbox?: boolean;
}

export function startColabWorkSlot(
  options: StartColabWorkSlotOptions
): Promise<ColabWorkSlotStatus> {
  const state = readColabWorkSlots();
  const openCount = state.slots.filter((s) => s.active || s.phase === 'starting').length;
  const slotId =
    options.slotId?.trim() ||
    (options.add
      ? nextColabWorkSlotId(state)
      : (pickDefaultWorkSlot(state)?.id ?? COLAB_WORK_SESSION));
  const existing = inFlightWorkStarts.get(slotId);
  if (existing) return existing;
  const isNewSlot = !state.slots.some(
    (s) => s.id === slotId && (s.active || s.phase === 'starting')
  );
  if (isNewSlot && openCount >= MAX_COLAB_WORK_SLOTS) {
    return Promise.resolve(
      writeColabWorkSlotStatus(
        {
          active: false,
          phase: 'error',
          stageLabel: 'Çalışma alanı açılamadı',
          error: `En fazla ${MAX_COLAB_WORK_SLOTS} çalışma alanı aynı anda açık olabilir; önce birini kapat.`,
        },
        slotId
      )
    );
  }

  const run = (async (): Promise<ColabWorkSlotStatus> => {
    const prev = readColabWorkSlotStatus(slotId);
    const autoScaled = options.autoScaled === true;
    const candidateMachines: ColabGpuTier[] =
      options.fallbackMachines && options.fallbackMachines.length > 0
        ? [...new Set(options.fallbackMachines)]
        : [options.machine];
    const requested =
      options.account && isKnownColabAccount(options.account)
        ? options.account
        : (prev.account ?? DEFAULT_COLAB_ACCOUNT_ID);
    writeColabWorkSlotStatus(
      {
        phase: 'starting',
        machine: options.machine,
        autoScaled,
        stageLabel: autoScaled
          ? `Yedek makine (${candidateMachines.map(colabMachineDisplayName).join(' / ')}) aranıyor...`
          : `Çalışma makinesi (${colabMachineDisplayName(options.machine)}) açılıyor...`,
        error: null,
      },
      slotId
    );

    try {
      const accounts =
        listColabAccountIds().length > 1 ? await readAllColabAccounts(resolveColabBinary()) : [];
      const pick =
        accounts.length > 0
          ? pickColabAccount(requested, accounts)
          : { id: requested, switchedFrom: null };
      const accountId = pick.id === DEFAULT_COLAB_ACCOUNT_ID ? null : pick.id;

      // Bu alanda farklı hesap ya da makine seçildiyse açık olanı kapat.
      if (prev.active && (prev.account !== accountId || prev.machine !== options.machine)) {
        writeColabWorkSlotStatus({ stageLabel: 'Önceki çalışma makinesi kapatılıyor...' }, slotId);
        await stopWorkVm(prev.account, prev.session);
      }

      const bin = workBinary(accountId);
      const sessions = await execFileAsync(bin, ['sessions'], { timeoutMs: 25_000 });
      const alreadyOpen =
        prev.active &&
        prev.account === accountId &&
        prev.machine === options.machine &&
        sessions.code === 0 &&
        new RegExp(`\\[${prev.session}\\]`).test(sessions.stdout);
      // Devralınan ana makine kapandıysa yeni açılış alanın kendi adıyla yapılır.
      const session = alreadyOpen ? prev.session : slotId;
      let actualMachine: ColabGpuTier = options.machine;

      if (!alreadyOpen) {
        writeColabWorkSlotStatus(
          {
            account: accountId,
            machine: options.machine,
            session,
            autoScaled,
            stageLabel: `${colabAccountLabel(pick.id)} · ${
              autoScaled
                ? `Otomatik yedek (${candidateMachines.map(colabMachineDisplayName).join(' / ')}) açılıyor...`
                : `${colabMachineDisplayName(options.machine)} açılıyor...`
            }`,
          },
          slotId
        );
        // Google büyük kartlar için sıra tutmaz; kart çıkana (ya da kullanıcı durdurana)
        // kadar biz tekrar isteriz. Reddedilen istekler bakiyeden düşmez.
        const abort = new AbortController();
        workStartAborts.set(slotId, abort);
        const who = colabAccountLabel(pick.id);
        const created = await createColabSessionWhenAvailable({
          bin,
          session,
          machines: candidateMachines,
          accountLabel: who,
          purpose: autoScaled ? 'Otomatik yedek çalışma alanı' : 'Çalışma alanı',
          notify: (text) => void sendColabTelegram(text),
          signal: abort.signal,
          ...(options.maxWaitMs !== undefined ? { maxWaitMs: options.maxWaitMs } : {}),
          onAttempt: ({ label }) => {
            writeColabWorkSlotStatus({ stageLabel: `${who} · ${label}` }, slotId);
          },
        }).finally(() => workStartAborts.delete(slotId));
        if (!created.ok) {
          if (created.cancelled) {
            // İptal anında Google makineyi vermiş olabilir: açık kalmasın.
            await execFileAsync(bin, ['stop', '-s', session], { timeoutMs: 45_000 }).catch(
              () => undefined
            );
            return markSlotStopped(slotId, 'Çalışma makinesi bekleme sırası durduruldu');
          }
          throw new Error(created.error);
        }
        actualMachine = created.machine;
      }

      const config = getColabComputeConfig();
      const idleTimeoutMinutes =
        options.computeIdleTimeoutMinutes ?? config.computeIdleTimeoutMinutes;
      const [hardware, guardOk, usage] = await Promise.all([
        inspectColabHardwareViaSsh(bin, session).catch(() => null),
        deployColabVmGuardianViaSsh(bin, session, {
          computeIdleTimeoutMinutes: idleTimeoutMinutes,
          aiIdleTimeoutMinutes: config.aiIdleTimeoutMinutes,
          touchComputeActivity: true,
          touchAiActivity: false,
        }).catch(() => false),
        execFileAsync(bin, ['usage'], { timeoutMs: 15_000 }).catch(() => null),
      ]);
      // Çalışma alanı açılınca ajanların işleri için gereken araçlar kurulur.
      // Otomatik yedek makinede temel araç kutusu kurulana kadar "hazır" ilan edilmez.
      if (options.awaitToolbox) {
        writeColabWorkSlotStatus(
          {
            machine: actualMachine,
            stageLabel: `${colabAccountLabel(pick.id)} · ${colabMachineDisplayName(actualMachine)} hazırlanıyor...`,
          },
          slotId
        );
        await ensureColabToolbox(bin, session, { reset: true }).catch(() => false);
      } else {
        startColabToolbox(bin, session);
      }
      const parsedUsage = usage && usage.code === 0 ? parseColabUsage(usage.stdout) : null;
      const balance = parsedUsage?.balanceUnits ?? null;
      const slot = writeColabWorkSlotStatus(
        {
          active: true,
          phase: 'running',
          account: accountId,
          session,
          machine: actualMachine,
          autoScaled,
          stageLabel: autoScaled
            ? `${colabAccountLabel(pick.id)} · Otomatik yedek · ${colabMachineDisplayName(actualMachine)}`
            : `${colabAccountLabel(pick.id)} · ${colabMachineDisplayName(actualMachine)}`,
          error: pick.switchedFrom
            ? `${colabAccountLabel(pick.switchedFrom)} bakiyesi bitti; ${colabAccountLabel(pick.id)} kullanılıyor.`
            : null,
          hardware,
          guardActive: guardOk,
          startedAt: alreadyOpen ? prev.startedAt : Date.now(),
          startBalance: alreadyOpen ? prev.startBalance : balance,
        },
        slotId
      );
      if (parsedUsage) {
        const mainStatus = getColabQwenStatus();
        const activeOnAccount: ColabGpuTier[] = [];
        if (mainStatus.activeSession && mainStatus.machine && getMainColabAccount() === pick.id) {
          activeOnAccount.push(mainStatus.machine);
        }
        for (const s of readColabWorkSlots().slots) {
          if (s.active && s.machine && (s.account ?? DEFAULT_COLAB_ACCOUNT_ID) === pick.id) {
            activeOnAccount.push(s.machine);
          }
        }
        if (activeOnAccount.length > 0) {
          recordColabMachineRates([
            {
              activeAssignments: parsedUsage.activeAssignments,
              usageRatePerHour: parsedUsage.usageRatePerHour,
              machines: activeOnAccount,
            },
          ]);
        }
      }
      return slot;
    } catch (error) {
      return writeColabWorkSlotStatus(
        {
          active: false,
          phase: 'error',
          stageLabel: 'Çalışma makinesi açılamadı',
          error: error instanceof Error ? error.message : String(error),
        },
        slotId
      );
    }
  })().finally(() => {
    inFlightWorkStarts.delete(slotId);
  });
  inFlightWorkStarts.set(slotId, run);
  return run;
}

/**
 * "Tek makine"ye dönüş: yapay zekâ tarafında makine yokken çalışma alanındaki makine kapanmadan
 * tek makine olur (komutlar ve yapay zekâ ikisi de onu kullanır).
 */
export function returnWorkMachineToMain(slotId?: string): boolean {
  const work = slotId ? readColabWorkSlotStatus(slotId) : getColabWorkSlotStatus();
  if (!work.active) return false;
  const taken = takeOverMachineAsMain({
    account: work.account,
    session: work.session,
    machine: work.machine,
    hardware: work.hardware,
    guardActive: work.guardActive,
    startBalance: work.startBalance,
  });
  if (!taken) return false;
  markSlotStopped(work.id, 'Çalışma makinesi kapalı');
  return true;
}

function markSlotStopped(id: string, stageLabel: string): ColabWorkSlotStatus {
  return writeColabWorkSlotStatus(
    {
      active: false,
      phase: 'stopped',
      session: id,
      stageLabel,
      error: null,
      hardware: null,
      guardActive: false,
      startedAt: null,
      startBalance: null,
      autoScaled: false,
    },
    id
  );
}

/** Bir çalışma alanını kapatır (verilmezse varsayılan alan). İş taşıma için bkz. workspace-jobs. */
export async function stopColabWorkSlot(slotId?: string): Promise<ColabWorkSlotStatus> {
  const prev = slotId ? readColabWorkSlotStatus(slotId) : getColabWorkSlotStatus();
  const waiting = workStartAborts.get(prev.id);
  if (waiting) {
    // Sırada bekleyen açılış: isteği kes; açılış kendi kapanışını yapar.
    waiting.abort();
    return (await inFlightWorkStarts.get(prev.id)) ?? readColabWorkSlotStatus(prev.id);
  }
  writeColabWorkSlotStatus(
    { phase: 'stopping', stageLabel: 'Çalışma makinesi kapatılıyor...' },
    prev.id
  );
  if (prev.active || prev.phase === 'starting') await stopWorkVm(prev.account, prev.session);
  return markSlotStopped(prev.id, 'Çalışma makinesi kapalı');
}

/** Hata veren (açılamamış) bir alanı listeden kaldırır. */
export function dismissColabWorkSlot(slotId: string): void {
  const slot = readColabWorkSlotStatus(slotId);
  if (slot.active || slot.phase === 'starting' || slot.phase === 'stopping') return;
  markSlotStopped(slotId, 'Çalışma makinesi kapalı');
}

const SLOT_HARDWARE_PROBE_COOLDOWN_MS = 2_500;
const lastSlotHardwareProbeAt = new Map<string, number>();
const inFlightSlotHardwareProbes = new Map<string, Promise<void>>();

/**
 * Açık çalışma alanlarının anlık RAM, VRAM ve SSD verilerini mevcut SSH bağlantıları
 * üzerinden okur. Boşta kapanma süresini sıfırlamaz ve zorla SSH yeniden başlatmaz.
 */
export async function refreshColabWorkSlotsHardware(options?: {
  force?: boolean;
  deps?: {
    inspectHardware?: (colabBin: string, session: string) => Promise<ColabHardwareInfo | null>;
    now?: () => number;
  };
}): Promise<ColabWorkSlotStatus[]> {
  const active = listColabWorkSlots().filter((s) => s.active && s.phase === 'running');
  if (active.length === 0) return listColabWorkSlots();
  const now = options?.deps?.now ?? Date.now;
  const inspect =
    options?.deps?.inspectHardware ??
    ((b: string, s: string) =>
      inspectColabHardwareViaSsh(b, s, { timeoutMs: 8_000, allowForceFallback: false }));

  await Promise.all(
    active.map((slot) => {
      const existing = inFlightSlotHardwareProbes.get(slot.id);
      if (existing) return existing;
      const lastAt = lastSlotHardwareProbeAt.get(slot.id) ?? 0;
      if (
        !options?.force &&
        slot.hardware?.diskTotalGb !== undefined &&
        slot.hardware?.diskTotalGb !== null &&
        now() - lastAt < SLOT_HARDWARE_PROBE_COOLDOWN_MS
      ) {
        return Promise.resolve();
      }
      const task = (async () => {
        const hw = await inspect(workBinary(slot.account), slot.session).catch(() => null);
        lastSlotHardwareProbeAt.set(slot.id, now());
        if (!hw) return;
        const latest = readColabWorkSlotStatus(slot.id);
        if (!latest.active || latest.session !== slot.session) return;
        writeColabWorkSlotStatus({ hardware: hw }, slot.id);
      })().finally(() => {
        if (inFlightSlotHardwareProbes.get(slot.id) === task) {
          inFlightSlotHardwareProbes.delete(slot.id);
        }
      });
      inFlightSlotHardwareProbes.set(slot.id, task);
      return task;
    })
  );
  return listColabWorkSlots();
}

/** Makineler Colab tarafında (boşta kalma koruması, süre sınırı) kapandıysa durumu düzeltir. */
export async function refreshColabWorkSlots(): Promise<ColabWorkSlotStatus[]> {
  const active = listColabWorkSlots().filter((s) => s.active);
  const byAccount = new Map<string | null, ColabWorkSlotStatus[]>();
  for (const slot of active) {
    byAccount.set(slot.account, [...(byAccount.get(slot.account) ?? []), slot]);
  }
  await Promise.all(
    [...byAccount.entries()].map(async ([account, slots]) => {
      const res = await execFileAsync(workBinary(account), ['sessions'], {
        timeoutMs: 15_000,
      }).catch(() => null);
      if (!res || res.code !== 0) return;
      for (const slot of slots) {
        if (!new RegExp(`\\[${slot.session}\\]`).test(res.stdout)) {
          markSlotStopped(slot.id, 'Çalışma makinesi boşta kaldığı için kapandı');
        }
      }
    })
  );
  return listColabWorkSlots();
}

/** Eski tek alanlı çağrılar için: tüm alanları tazeler, varsayılanı döndürür. */
export async function refreshColabWorkSlot(): Promise<ColabWorkSlotStatus> {
  await refreshColabWorkSlots();
  return getColabWorkSlotStatus();
}

/** Otomatik kapanma ayarı değişince tüm açık çalışma alanlarına yeni süreleri gönderir. */
export async function pushIdleConfigToWorkSlots(
  config: {
    computeIdleTimeoutMinutes: number;
    aiIdleTimeoutMinutes: number;
  },
  deps?: {
    pushGuardianConfig?: typeof pushColabVmGuardianConfigViaSsh;
  }
): Promise<void> {
  const pushGuardianConfig = deps?.pushGuardianConfig ?? pushColabVmGuardianConfigViaSsh;
  await Promise.all(
    listColabWorkSlots()
      .filter((s) => s.active)
      .map((s) => {
        const effectiveConfig =
          s.autoScaled === true
            ? {
                ...config,
                computeIdleTimeoutMinutes: Math.min(
                  config.computeIdleTimeoutMinutes,
                  AUTO_SCALE_IDLE_TIMEOUT_MINUTES
                ),
              }
            : config;
        return pushGuardianConfig(workBinary(s.account), s.session, effectiveConfig).catch(
          () => false
        );
      })
  );
}

/** Ana makinenin hesabı ile varsayılan çalışma makinesinin hesabı aynı mı (arayüz için). */
export function isWorkSlotOnMainAccount(): boolean {
  return listColabWorkSlots().some(
    (s) => s.active && (s.account ?? DEFAULT_COLAB_ACCOUNT_ID) === getMainColabAccount()
  );
}

export { writeColabWorkSlots };
