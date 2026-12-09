import {
  colabAccountLabel,
  DEFAULT_COLAB_ACCOUNT_ID,
  isKnownColabAccount,
  listColabAccountIds,
  pickColabAccount,
  readAllColabAccounts,
  resolveColabAccountBinary,
} from './accounts';
import { buildColabNewArgs, colabMachineDisplayName } from './machines';
import {
  COLAB_QWEN_SESSION,
  getColabComputeConfig,
  getMainColabAccount,
  mainColabBinary,
  parseColabUsage,
  resolveColabBinary,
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

export {
  COLAB_WORK_SESSION,
  readColabWorkSlotStatus as getColabWorkSlotStatus,
  type ColabWorkSlotStatus,
};

let inFlightWorkStart: Promise<ColabWorkSlotStatus> | null = null;

function workBinary(account: string | null): string {
  return resolveColabAccountBinary(account, resolveColabBinary());
}

/** Komutların gideceği makine: çalışma makinesi açıksa o, değilse ana makine. */
export function resolveColabComputeTarget(session?: string): { colabBin: string; session: string } {
  const explicit = session?.trim();
  if (explicit && explicit !== COLAB_WORK_SESSION && explicit !== COLAB_QWEN_SESSION) {
    return { colabBin: mainColabBinary(), session: explicit };
  }
  const work = readColabWorkSlotStatus();
  if (work.active && explicit !== COLAB_QWEN_SESSION) {
    return { colabBin: workBinary(work.account), session: COLAB_WORK_SESSION };
  }
  return { colabBin: mainColabBinary(), session: COLAB_QWEN_SESSION };
}

async function stopWorkVm(account: string | null): Promise<void> {
  const bin = workBinary(account);
  await closeColabSshMaster(bin, COLAB_WORK_SESSION).catch(() => undefined);
  await execFileAsync(bin, ['stop', '-s', COLAB_WORK_SESSION], { timeoutMs: 45_000 }).catch(
    () => undefined
  );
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
        await stopWorkVm(prev.account);
      }

      const bin = workBinary(accountId);
      const sessions = await execFileAsync(bin, ['sessions'], { timeoutMs: 25_000 });
      const alreadyOpen =
        prev.active &&
        prev.account === accountId &&
        prev.machine === options.machine &&
        sessions.code === 0 &&
        new RegExp(`\\[${COLAB_WORK_SESSION}\\]`).test(sessions.stdout);

      if (!alreadyOpen) {
        writeColabWorkSlotStatus({
          account: accountId,
          machine: options.machine,
          stageLabel: `${colabAccountLabel(pick.id)} · ${colabMachineDisplayName(options.machine)} açılıyor...`,
        });
        const created = await execFileAsync(
          bin,
          buildColabNewArgs(COLAB_WORK_SESSION, options.machine),
          { timeoutMs: 120_000 }
        );
        if (created.code !== 0) {
          const detail = (created.stderr || created.stdout).trim().split('\n').slice(-2).join(' ');
          throw new Error(
            /503|Service Unavailable|timed out|SIGTERM/i.test(detail) || !detail
              ? `${colabMachineDisplayName(options.machine)} şu an Google'da boşta değil; biraz sonra ya da başka bir makineyle deneyin.`
              : `Çalışma makinesi açılamadı: ${detail}`
          );
        }
      }

      const config = getColabComputeConfig();
      const [hardware, guardOk, usage] = await Promise.all([
        inspectColabHardwareViaSsh(bin, COLAB_WORK_SESSION).catch(() => null),
        deployColabVmGuardianViaSsh(bin, COLAB_WORK_SESSION, {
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

export async function stopColabWorkSlot(): Promise<ColabWorkSlotStatus> {
  const prev = readColabWorkSlotStatus();
  writeColabWorkSlotStatus({ phase: 'stopping', stageLabel: 'Çalışma makinesi kapatılıyor...' });
  await stopWorkVm(prev.account);
  return writeColabWorkSlotStatus({
    active: false,
    phase: 'stopped',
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
  const prev = readColabWorkSlotStatus();
  if (!prev.active) return prev;
  const res = await execFileAsync(workBinary(prev.account), ['sessions'], {
    timeoutMs: 15_000,
  }).catch(() => null);
  if (!res || res.code !== 0) return prev;
  if (new RegExp(`\\[${COLAB_WORK_SESSION}\\]`).test(res.stdout)) return prev;
  return writeColabWorkSlotStatus({
    active: false,
    phase: 'stopped',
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
