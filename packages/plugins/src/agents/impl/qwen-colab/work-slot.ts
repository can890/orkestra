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
  buildColabNewArgs,
  COLAB_NEW_TIMEOUT_MS,
  colabMachineDisplayName,
  describeColabNewFailure,
} from './machines';
import {
  getColabComputeConfig,
  getColabQwenStatus,
  getMainColabAccount,
  getMainColabSession,
  mainColabBinary,
  parseColabUsage,
  releaseMainMachineForWork,
  resolveColabBinary,
  takeOverMachineAsMain,
} from './runtime';
import {
  closeColabSshMaster,
  deployColabVmGuardianViaSsh,
  execFileAsync,
  inspectColabHardwareViaSsh,
  type ColabGpuTier,
} from './ssh';
import {
  COLAB_WORK_SESSION,
  readColabWorkSlotStatus,
  writeColabWorkSlotStatus,
  type ColabWorkSlotStatus,
} from './work-slot-state';

/**
 * Ayrı çalışma alanı makinesi: yapay zekâ makinesinden bağımsız, ayrı bir Colab oturumu
 * (aynı ya da farklı hesapta). Açıkken yapay zekâların komutları (colab_project_run,
 * colab_exec, işler) buraya gider; kapalıyken ana makine kullanılır.
 */

export { COLAB_WORK_SESSION, type ColabWorkSlotStatus };

let inFlightWorkStart: Promise<ColabWorkSlotStatus> | null = null;

/**
 * `colab new` en fazla 4 dakika bekler; makine bilgisi ve koruma kurulumu da eklenince bir
 * açılış 6 dakikayı geçmez. Bu süreyi aşan ve bu süreçte sürmeyen bir "açılıyor" durumu
 * (ör. uygulama açılış sırasında yeniden başladıysa) sonsuza dek asılı kalmasın.
 */
export const STALE_WORK_START_MS = COLAB_NEW_TIMEOUT_MS + 120_000;

export function settleStaleWorkStart(
  status: ColabWorkSlotStatus,
  now: number = Date.now(),
  startInFlight: boolean = inFlightWorkStart !== null
): ColabWorkSlotStatus {
  if (status.phase !== 'starting' || startInFlight) return status;
  if (now - status.updatedAt < STALE_WORK_START_MS) return status;
  const machine = status.machine ? colabMachineDisplayName(status.machine) : 'Makine';
  const who = colabAccountLabel(status.account ?? DEFAULT_COLAB_ACCOUNT_ID);
  return writeColabWorkSlotStatus({
    active: false,
    phase: 'error',
    stageLabel: 'Çalışma makinesi açılamadı',
    error: `${machine} bulunamadı: ${who} için açılış zamanında tamamlanmadı. Tekrar deneyebilir ya da başka makine seçebilirsin.`,
    hardware: null,
    guardActive: false,
    startedAt: null,
    startBalance: null,
  });
}

/** Arayüz ve araçlar için çalışma makinesi durumu (asılı kalmış açılışı düzelterek). */
export function getColabWorkSlotStatus(): ColabWorkSlotStatus {
  return settleStaleWorkStart(readColabWorkSlotStatus());
}

function workBinary(account: string | null): string {
  return resolveColabAccountBinary(account, resolveColabBinary());
}

/** Komutların gideceği makine: çalışma makinesi açıksa o, değilse ana makine. */
export function resolveColabComputeTarget(session?: string): { colabBin: string; session: string } {
  const explicit = session?.trim();
  const mainSession = getMainColabSession();
  const work = readColabWorkSlotStatus();
  if (explicit && explicit !== work.session && explicit !== mainSession) {
    return { colabBin: mainColabBinary(), session: explicit };
  }
  if (work.active && explicit !== mainSession) {
    return { colabBin: workBinary(work.account), session: work.session };
  }
  return { colabBin: mainColabBinary(), session: mainSession };
}

async function stopWorkVm(account: string | null, session: string): Promise<void> {
  const bin = workBinary(account);
  await closeColabSshMaster(bin, session).catch(() => undefined);
  await execFileAsync(bin, ['stop', '-s', session], { timeoutMs: 45_000 }).catch(() => undefined);
}

/**
 * Açık ana makineyi (yapay zekâ çalışmıyorsa) kapatmadan çalışma alanı yapar. Makine aynen
 * açık kalır; yapay zekâ için sonra ayrı bir makine açılabilir.
 */
export function adoptMainMachineAsWorkSlot(): ColabWorkSlotStatus | null {
  const current = readColabWorkSlotStatus();
  if (current.active || current.phase === 'starting') return null;
  const released = releaseMainMachineForWork();
  if (!released) return null;
  const machineName = released.machine ? colabMachineDisplayName(released.machine) : 'Colab';
  return writeColabWorkSlotStatus({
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
  });
}

export function startColabWorkSlot(options: {
  machine: ColabGpuTier;
  account?: string;
}): Promise<ColabWorkSlotStatus> {
  if (inFlightWorkStart) return inFlightWorkStart;
  const run = (async (): Promise<ColabWorkSlotStatus> => {
    const prev = readColabWorkSlotStatus();
    const requested =
      options.account && isKnownColabAccount(options.account)
        ? options.account
        : (prev.account ?? DEFAULT_COLAB_ACCOUNT_ID);
    writeColabWorkSlotStatus({
      phase: 'starting',
      stageLabel: `Çalışma makinesi (${colabMachineDisplayName(options.machine)}) açılıyor...`,
      error: null,
    });

    try {
      const accounts =
        listColabAccountIds().length > 1 ? await readAllColabAccounts(resolveColabBinary()) : [];
      const pick =
        accounts.length > 0
          ? pickColabAccount(requested, accounts)
          : { id: requested, switchedFrom: null };
      const accountId = pick.id === DEFAULT_COLAB_ACCOUNT_ID ? null : pick.id;

      // Farklı hesap ya da makine seçildiyse açık olanı kapat.
      if (prev.active && (prev.account !== accountId || prev.machine !== options.machine)) {
        writeColabWorkSlotStatus({ stageLabel: 'Önceki çalışma makinesi kapatılıyor...' });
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
      const session = alreadyOpen ? prev.session : COLAB_WORK_SESSION;

      if (!alreadyOpen) {
        writeColabWorkSlotStatus({
          account: accountId,
          machine: options.machine,
          stageLabel: `${colabAccountLabel(pick.id)} · ${colabMachineDisplayName(options.machine)} açılıyor...`,
        });
        const created = await execFileAsync(bin, buildColabNewArgs(session, options.machine), {
          timeoutMs: COLAB_NEW_TIMEOUT_MS,
        });
        if (created.code !== 0) {
          throw new Error(
            describeColabNewFailure(created, options.machine, colabAccountLabel(pick.id))
          );
        }
      }

      const config = getColabComputeConfig();
      const [hardware, guardOk, usage] = await Promise.all([
        inspectColabHardwareViaSsh(bin, session).catch(() => null),
        deployColabVmGuardianViaSsh(bin, session, {
          computeIdleTimeoutMinutes: config.computeIdleTimeoutMinutes,
          aiIdleTimeoutMinutes: config.aiIdleTimeoutMinutes,
          touchComputeActivity: true,
          touchAiActivity: false,
        }).catch(() => false),
        execFileAsync(bin, ['usage'], { timeoutMs: 15_000 }).catch(() => null),
      ]);
      const balance = usage && usage.code === 0 ? parseColabUsage(usage.stdout).balanceUnits : null;
      return writeColabWorkSlotStatus({
        active: true,
        phase: 'running',
        account: accountId,
        session,
        machine: options.machine,
        stageLabel: `${colabAccountLabel(pick.id)} · ${colabMachineDisplayName(options.machine)}`,
        error: pick.switchedFrom
          ? `${colabAccountLabel(pick.switchedFrom)} bakiyesi bitti; ${colabAccountLabel(pick.id)} kullanılıyor.`
          : null,
        hardware,
        guardActive: guardOk,
        startedAt: alreadyOpen ? prev.startedAt : Date.now(),
        startBalance: alreadyOpen ? prev.startBalance : balance,
      });
    } catch (error) {
      return writeColabWorkSlotStatus({
        active: false,
        phase: 'error',
        stageLabel: 'Çalışma makinesi açılamadı',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })().finally(() => {
    inFlightWorkStart = null;
  });
  inFlightWorkStart = run;
  return run;
}

/**
 * "Tek makine"ye dönüş: yapay zekâ tarafında makine yokken çalışma alanındaki makine kapanmadan
 * tek makine olur (komutlar ve yapay zekâ ikisi de onu kullanır).
 */
export function returnWorkMachineToMain(): boolean {
  const work = readColabWorkSlotStatus();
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
  writeColabWorkSlotStatus({
    active: false,
    phase: 'stopped',
    session: COLAB_WORK_SESSION,
    stageLabel: 'Çalışma makinesi kapalı',
    error: null,
    hardware: null,
    guardActive: false,
    startedAt: null,
    startBalance: null,
  });
  return true;
}

export async function stopColabWorkSlot(): Promise<ColabWorkSlotStatus> {
  const prev = readColabWorkSlotStatus();
  writeColabWorkSlotStatus({ phase: 'stopping', stageLabel: 'Çalışma makinesi kapatılıyor...' });
  await stopWorkVm(prev.account, prev.session);
  return writeColabWorkSlotStatus({
    active: false,
    phase: 'stopped',
    session: COLAB_WORK_SESSION,
    stageLabel: 'Çalışma makinesi kapalı',
    error: null,
    hardware: null,
    guardActive: false,
    startedAt: null,
    startBalance: null,
  });
}

/** Makine Colab tarafında (boşta kalma koruması, süre sınırı) kapandıysa durumu düzeltir. */
export async function refreshColabWorkSlot(): Promise<ColabWorkSlotStatus> {
  const prev = getColabWorkSlotStatus();
  if (!prev.active) return prev;
  const res = await execFileAsync(workBinary(prev.account), ['sessions'], {
    timeoutMs: 15_000,
  }).catch(() => null);
  if (!res || res.code !== 0) return prev;
  if (new RegExp(`\\[${prev.session}\\]`).test(res.stdout)) return prev;
  return writeColabWorkSlotStatus({
    active: false,
    phase: 'stopped',
    session: COLAB_WORK_SESSION,
    stageLabel: 'Çalışma makinesi boşta kaldığı için kapandı',
    hardware: null,
    guardActive: false,
    startedAt: null,
    startBalance: null,
  });
}

/** Ana makinenin hesabı ile çalışma makinesinin hesabı aynı mı (arayüz için). */
export function isWorkSlotOnMainAccount(): boolean {
  const work = readColabWorkSlotStatus();
  return work.active && (work.account ?? DEFAULT_COLAB_ACCOUNT_ID) === getMainColabAccount();
}
