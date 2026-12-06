import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { findOffLimitsMatches } from '@core/features/orchestra/api/orchestra-team-blueprint';

const execFileAsync = promisify(execFile);

export interface IsolatedWorkerWorktree {
  worktreePath: string;
  branchName: string;
  baseHead: string;
}

export interface MergeWorkerWorktreeResult {
  ok: boolean;
  merged: boolean;
  conflicted?: boolean;
  commitsMerged?: number;
  offLimitsBlocked?: string[];
  message: string;
}

async function runGit(cwd: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', [...args], {
    cwd,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function isGitWorktree(dirPath: string): Promise<boolean> {
  if (!dirPath || !existsSync(dirPath)) return false;
  try {
    const { stdout } = await runGit(dirPath, ['rev-parse', '--is-inside-work-tree']);
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Paralel çalışan bir Orkestra işçisi için görev deposunun mevcut HEAD'inden bağımsız bir
 * Git worktree ve dalı oluşturur. Depo git değilse null döndürür (paylaşımlı klasöre düşer).
 */
export async function createIsolatedWorkerWorktree(
  baseWorkspacePath: string,
  workerId: string
): Promise<IsolatedWorkerWorktree | null> {
  if (!(await isGitWorktree(baseWorkspacePath))) return null;

  let baseHead: string;
  try {
    const { stdout } = await runGit(baseWorkspacePath, ['rev-parse', 'HEAD']);
    baseHead = stdout.trim();
    if (!baseHead) return null;
  } catch {
    // Henüz ilk commit atılmamış depo: worktree açılamaz.
    return null;
  }

  const shortId = workerId.replace(/[^A-Za-z0-9]/g, '').slice(0, 10) || String(Date.now());
  const branchName = `orkestra/worker-${shortId}`;
  const containerDir = join(dirname(baseWorkspacePath), '.orkestra-workers');
  mkdirSync(containerDir, { recursive: true });
  const worktreePath = join(containerDir, shortId);

  if (existsSync(worktreePath)) {
    rmSync(worktreePath, { recursive: true, force: true });
  }

  await runGit(baseWorkspacePath, ['worktree', 'add', '-b', branchName, worktreePath, baseHead]);
  return { worktreePath, branchName, baseHead };
}

/**
 * İşçinin izole worktree'sindeki değişiklikleri (varsa otomatik commit ile) ana görev çalışma
 * kopyasına güvenle birleştirir. Çakışma çıkarsa ana ağacı bozmadan birleştirmeyi geri alır.
 */
export async function mergeWorkerWorktree(input: {
  baseWorkspacePath: string;
  worktreePath: string;
  branchName: string;
  commitMessage?: string;
  /** Koruma duvarı etkinse bu kalıplara uyan dosyalar açık onay olmadan birleştirilmez. */
  offLimitsPatterns?: readonly string[];
  allowOffLimits?: boolean;
}): Promise<MergeWorkerWorktreeResult> {
  const { baseWorkspacePath, worktreePath, branchName } = input;
  if (!(await isGitWorktree(baseWorkspacePath))) {
    return { ok: false, merged: false, message: 'Ana çalışma klasörü geçerli bir Git deposu değil.' };
  }
  if (!existsSync(worktreePath)) {
    return { ok: false, merged: false, message: 'İşçinin izole çalışma klasörü bulunamadı.' };
  }

  // 1. İşçi klasöründe commit edilmemiş değişiklik varsa işçi dalına güvenle commit'le.
  const statusRes = await runGit(worktreePath, ['status', '--porcelain']);
  if (statusRes.stdout.trim().length > 0) {
    await runGit(worktreePath, ['add', '-A']);
    const msg = input.commitMessage?.trim() || `chore(orkestra): işçi değişiklikleri (${branchName})`;
    await runGit(worktreePath, [
      '-c',
      'user.name=Sovra Orkestra',
      '-c',
      'user.email=orkestra@local',
      'commit',
      '-m',
      msg,
      '--no-verify',
    ]);
  }

  // 2. Birleştirilecek yeni commit var mı kontrol et.
  let commitsAhead = 0;
  try {
    const revRes = await runGit(baseWorkspacePath, ['rev-list', '--count', `HEAD..${branchName}`]);
    commitsAhead = Number.parseInt(revRes.stdout.trim(), 10) || 0;
  } catch {
    return { ok: false, merged: false, message: `İşçi dalı bulunamadı: ${branchName}` };
  }

  if (commitsAhead === 0) {
    return {
      ok: true,
      merged: true,
      commitsMerged: 0,
      message: 'İşçide birleştirilecek yeni değişiklik yok.',
    };
  }

  // 2.5. Koruma duvarı (Off-Limits Wall): korunan dosyalara dokunulduysa açık onay olmadan birleştirme.
  if (input.offLimitsPatterns && input.offLimitsPatterns.length > 0 && !input.allowOffLimits) {
    try {
      const diffRes = await runGit(baseWorkspacePath, [
        'diff',
        '--name-only',
        `HEAD...${branchName}`,
      ]);
      const changedFiles = diffRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const blocked = findOffLimitsMatches(changedFiles, input.offLimitsPatterns);
      if (blocked.length > 0) {
        return {
          ok: false,
          merged: false,
          offLimitsBlocked: blocked,
          message: `Koruma duvarı devreye girdi: ${blocked.join(', ')} dosyalarına dokunulmuş. Kullanıcı açık onay vermeden birleştirilmedi.`,
        };
      }
    } catch {
      // Diff okunamadıysa birleştirme adımına geçilir.
    }
  }

  // 3. Ana görev çalışma kopyasına güvenle birleştir; çakışma olursa temiz geri al.
  try {
    await runGit(baseWorkspacePath, [
      '-c',
      'user.name=Sovra Orkestra',
      '-c',
      'user.email=orkestra@local',
      'merge',
      '--no-edit',
      branchName,
    ]);
    return {
      ok: true,
      merged: true,
      commitsMerged: commitsAhead,
      message: `${commitsAhead} commit ana çalışma alanına başarıyla birleştirildi.`,
    };
  } catch (error) {
    await runGit(baseWorkspacePath, ['merge', '--abort']).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      merged: false,
      conflicted: true,
      message: `Birleştirme çakışması nedeniyle işlem geri alındı (${branchName}): ${detail.slice(0, 200)}`,
    };
  }
}

/** İzole işçi worktree'sini ve geçici dalını temizler. */
export async function cleanupWorkerWorktree(input: {
  baseWorkspacePath: string;
  worktreePath: string;
  branchName: string;
}): Promise<void> {
  if (existsSync(input.worktreePath)) {
    await runGit(input.baseWorkspacePath, ['worktree', 'remove', '--force', input.worktreePath]).catch(
      () => {
        rmSync(input.worktreePath, { recursive: true, force: true });
      }
    );
  }
  await runGit(input.baseWorkspacePath, ['worktree', 'prune']).catch(() => undefined);
  await runGit(input.baseWorkspacePath, ['branch', '-D', input.branchName]).catch(() => undefined);
}
