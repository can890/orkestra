import { z } from 'zod';

/** Tek bir sohbette bağlanabilecek en fazla ek klasör sayısı. */
export const MAX_EXTRA_DIRS_PER_CONVERSATION = 10;

/** ACP/CLI ajan süreçlerine ek klasör listesini aktaran ortam değişkeni. */
export const EXTRA_DIRS_ENV_KEY = 'ORKESTRA_EXTRA_DIRS';

export const extraDirAddResultSchema = z.object({
  dirs: z.array(z.string()),
  added: z.boolean(),
  error: z.string().optional(),
});
export type ExtraDirAddResult = z.infer<typeof extraDirAddResultSchema>;

export const extraDirListResultSchema = z.object({
  dirs: z.array(z.string()),
});
export type ExtraDirListResult = z.infer<typeof extraDirListResultSchema>;

/**
 * Kullanıcı veya seçiciden gelen klasör yolunu temizler; geçersiz veya göreli yolları reddeder.
 */
export function normalizeExtraDirPath(raw: string, homeDir?: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) {
    return null;
  }

  let candidate = trimmed;
  if (candidate === '~' && homeDir) {
    candidate = homeDir;
  } else if (candidate.startsWith('~/') && homeDir) {
    candidate = `${homeDir.replace(/\/+$/, '')}/${candidate.slice(2)}`;
  }

  const isPosixAbsolute = candidate.startsWith('/');
  const isWindowsAbsolute = /^[A-Za-z]:[\\/]/.test(candidate);
  if (!isPosixAbsolute && !isWindowsAbsolute) {
    return null;
  }

  if (isPosixAbsolute) {
    const collapsed = candidate.replace(/\/+/g, '/');
    return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : '/';
  }

  // Windows sürücü kökü (`C:\`) hariç sondaki bölü işaretlerini temizle.
  const normalizedWin = candidate.replace(/[\\/]+$/, '');
  return /^[A-Za-z]:$/.test(normalizedWin) ? `${normalizedWin}\\` : normalizedWin;
}

/** Ortam değişkeninden ek klasör dizisini güvenli şekilde çözer. */
export function parseExtraDirsEnv(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      if (typeof entry !== 'string') continue;
      const normalized = normalizeExtraDirPath(entry);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      unique.push(normalized);
      if (unique.length >= MAX_EXTRA_DIRS_PER_CONVERSATION) break;
    }
    return unique;
  } catch {
    return [];
  }
}

/** Klasör yolunun arayüz etiketinde gösterilecek kısa adını döndürür. */
export function extraDirDisplayName(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, '');
  if (!cleaned) return dirPath;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? dirPath;
}

/**
 * Bağlı ek klasörleri tüm yapay zeka sağlayıcılarının anlayacağı gizli bağlam bloğuna çevirir.
 */
export function formatExtraDirsContext(
  dirs: readonly string[],
  primaryWorkspacePath?: string | null
): string | undefined {
  const normalizedPrimary = primaryWorkspacePath
    ? normalizeExtraDirPath(primaryWorkspacePath)
    : null;
  const filtered = dirs.filter((dir) => {
    const norm = normalizeExtraDirPath(dir);
    return norm !== null && norm !== normalizedPrimary;
  });
  if (filtered.length === 0) return undefined;

  const lines = filtered.map((dir) => `- ${dir}`);
  return [
    '<extra_directories>',
    'The user attached additional accessible directories to this conversation alongside the primary workspace:',
    ...lines,
    'You may inspect, search, and edit files across these directories as requested by the user.',
    '</extra_directories>',
  ].join('\n');
}

export type AddDirSlashCommand =
  | { kind: 'open-picker' }
  | { kind: 'add'; path: string };

/** `/add-dir` veya `/klasor-ekle` komutunu çözümler. */
export function parseAddDirSlashCommand(raw: string): AddDirSlashCommand | null {
  const trimmed = raw.trim();
  const match = /^\/(?:add-dir|klasor-ekle)(?:\s+(.*))?$/i.exec(trimmed);
  if (!match) return null;
  const arg = (match[1] ?? '').trim();
  if (!arg) return { kind: 'open-picker' };
  const unquoted =
    (arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))
      ? arg.slice(1, -1).trim()
      : arg;
  if (!unquoted) return { kind: 'open-picker' };
  return { kind: 'add', path: unquoted };
}
