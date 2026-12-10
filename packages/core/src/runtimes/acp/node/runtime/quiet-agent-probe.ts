import { execFile } from 'node:child_process';
import { recordSpawn } from '@orkestra/shared/perf';
import { collectDescendantProcesses } from '#services/pty/api/process-tree';

/**
 * Verilen ajan süreçlerinden hangilerinin "sessiz" olduğunu bulur: süreç ayakta ve altında hiçbir
 * kabuk (sh, bash, zsh, …) çalışmıyor. Turu biten bir ajanın altında kabuk kalmışsa bu, arka
 * planda süren bir komuttur (Claude `run_in_background` / `Monitor`, Antigravity arka plan
 * komutu, Codex oturumlu komutu). Ajanın MCP sunucuları kabuk değil doğrudan ikili olarak
 * başlatılır; dolayısıyla onların varlığı sessizliği bozmaz.
 *
 * Sonuç belirsizse (desteklenmeyen platform, `ps` hatası) null döner; çağıran hiçbir oturumu
 * sessiz saymaz ve uzun uyutma penceresi geçerli kalır.
 */
export type QuietAgentProbe = (pids: readonly number[]) => Promise<ReadonlySet<number> | null>;

const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'mksh', 'tcsh', 'csh']);

type ProcessRow = { pid: number; ppid: number; command: string };

/** `ps -A -o pid=,ppid=,comm=` çıktısı; komut adı boşluk içerebilir (macOS tam yol verir). */
export function parseProcessCommands(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! });
  }
  return rows;
}

export function isShellCommand(command: string): boolean {
  const base = command.split('/').pop() ?? command;
  // Giriş kabukları `-zsh` biçiminde görünür.
  return SHELL_NAMES.has(base.replace(/^-/, ''));
}

/** Ayakta olan ve altında kabuk bulunmayan kökler. */
export function quietRoots(rows: readonly ProcessRow[], roots: readonly number[]): Set<number> {
  const alive = new Set(rows.map((row) => row.pid));
  const quiet = new Set<number>();
  for (const root of roots) {
    if (!alive.has(root)) continue;
    const descendants = collectDescendantProcesses([...rows], [root]);
    if (!descendants.some((row) => isShellCommand(row.command))) quiet.add(root);
  }
  return quiet;
}

export function createLocalQuietAgentProbe(
  platform: NodeJS.Platform = process.platform
): QuietAgentProbe {
  return async (pids) => {
    if (platform === 'win32') return null;
    const roots = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
    if (roots.length === 0) return new Set();
    const output = await new Promise<string | null>((resolve) => {
      recordSpawn('other', 'ps');
      execFile(
        'ps',
        ['-A', '-o', 'pid=,ppid=,comm='],
        { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 2000 },
        (error, stdout) => resolve(error ? null : stdout)
      );
    });
    return output === null ? null : quietRoots(parseProcessCommands(output), roots);
  };
}
