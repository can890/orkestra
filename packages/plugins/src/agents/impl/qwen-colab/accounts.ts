import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileAsync, shellQuote } from './ssh';

/**
 * Birden fazla Google Colab hesabı. "ana" hesap Colab CLI'nin kendi girişini (anahtar
 * zinciri) kullanır. Ek hesaplar `accounts/<id>/gcloud/application_default_credentials.json`
 * giriş dosyasıyla eklenir ve her biri için `--auth adc --config <ayrı oturum dosyası>`
 * ile çalışan küçük bir sarmalayıcı betik üretilir. Sarmalayıcı, Colab CLI ikili dosyasının
 * yerine geçtiği için SSH köprüsü dahil bütün çağrılar doğru hesaba gider.
 */

export const DEFAULT_COLAB_ACCOUNT_ID = 'ana';
const VALID_ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Bundan az bakiyesi kalan hesaba yeni makine açılmaz; yedek hesaba geçilir. */
export const MIN_ACCOUNT_BALANCE_UNITS = 1;

export interface ColabAccountInfo {
  id: string;
  label: string;
  balanceUnits: number | null;
  usageRatePerHour: number | null;
  activeAssignments: number | null;
  error: string | null;
}

export function assertValidColabAccountId(id: string): string {
  if (typeof id !== 'string' || !VALID_ACCOUNT_ID_RE.test(id)) {
    throw new Error(`Geçersiz Colab hesap adı: ${JSON.stringify(id)}`);
  }
  return id;
}

export function resolveColabAccountsDir(
  env: Record<string, string | undefined> = process.env
): string {
  const home = env.HOME || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'accounts');
}

function accountCredentialsPath(id: string): string {
  return join(resolveColabAccountsDir(), id, 'gcloud', 'application_default_credentials.json');
}

export function colabAccountLabel(id: string): string {
  if (id === DEFAULT_COLAB_ACCOUNT_ID) return 'Ana hesap';
  if (id === 'ikinci') return 'İkinci hesap';
  return id.charAt(0).toLocaleUpperCase('tr-TR') + id.slice(1);
}

/** Giriş yapılmış hesap kimlikleri; ana hesap her zaman ilk sıradadır. */
export function listColabAccountIds(): string[] {
  const ids = [DEFAULT_COLAB_ACCOUNT_ID];
  try {
    const dir = resolveColabAccountsDir();
    if (existsSync(dir)) {
      for (const entry of readdirSync(dir).sort()) {
        if (entry === DEFAULT_COLAB_ACCOUNT_ID || !VALID_ACCOUNT_ID_RE.test(entry)) continue;
        if (existsSync(accountCredentialsPath(entry))) ids.push(entry);
      }
    }
  } catch {
    // Klasör okunamazsa yalnız ana hesapla devam et.
  }
  return ids;
}

export function isKnownColabAccount(id: unknown): id is string {
  return typeof id === 'string' && listColabAccountIds().includes(id);
}

/**
 * Hesabın Colab CLI komutu. Ana hesap için gerçek CLI, diğerleri için ayrı giriş ve ayrı
 * oturum dosyası kullanan sarmalayıcı döner.
 */
export function resolveColabAccountBinary(
  id: string | null | undefined,
  realBinary: string
): string {
  const accountId = id ?? DEFAULT_COLAB_ACCOUNT_ID;
  if (accountId === DEFAULT_COLAB_ACCOUNT_ID) return realBinary;
  assertValidColabAccountId(accountId);
  const credentials = accountCredentialsPath(accountId);
  if (!existsSync(credentials)) {
    throw new Error(`${colabAccountLabel(accountId)} için Colab girişi bulunamadı.`);
  }
  const dir = join(resolveColabAccountsDir(), accountId);
  const wrapper = join(dir, 'colab');
  const content = [
    '#!/bin/sh',
    '# Sovra tarafından üretildi: bu hesabın ayrı girişiyle Colab CLI çalıştırır.',
    `export GOOGLE_APPLICATION_CREDENTIALS=${shellQuote(credentials)}`,
    `exec ${shellQuote(realBinary)} --auth adc --config ${shellQuote(join(dir, 'sessions.json'))} "$@"`,
    '',
  ].join('\n');
  try {
    const current = existsSync(wrapper) ? readFileSync(wrapper, 'utf8') : '';
    if (current !== content) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(wrapper, content, { encoding: 'utf8', mode: 0o700 });
      chmodSync(wrapper, 0o700);
    }
  } catch (error) {
    throw new Error(
      `Colab hesap sarmalayıcısı yazılamadı: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  return wrapper;
}

export function parseColabUsageOutput(output: string): {
  balanceUnits: number | null;
  usageRatePerHour: number | null;
  activeAssignments: number | null;
} {
  const balance = /Current balance:\s*([\d.,]+)/i.exec(output)?.[1];
  const rate = /Usage rate:\s*([\d.,]+)/i.exec(output)?.[1];
  const active = /Active assignments:\s*(\d+)/i.exec(output)?.[1];
  const toNumber = (raw: string | undefined) => {
    if (!raw) return null;
    const value = Number(raw.replace(/,/g, ''));
    return Number.isFinite(value) ? value : null;
  };
  return {
    balanceUnits: toNumber(balance),
    usageRatePerHour: toNumber(rate),
    activeAssignments: active ? Number(active) : null,
  };
}

export async function readColabAccountInfo(
  id: string,
  realBinary: string
): Promise<ColabAccountInfo> {
  const label = colabAccountLabel(id);
  try {
    const bin = resolveColabAccountBinary(id, realBinary);
    const res = await execFileAsync(bin, ['usage'], { timeoutMs: 15_000 });
    if (res.code !== 0) {
      return {
        id,
        label,
        balanceUnits: null,
        usageRatePerHour: null,
        activeAssignments: null,
        error: (res.stderr || res.stdout).trim().split('\n').slice(-1)[0] || 'Bakiye okunamadı',
      };
    }
    return { id, label, ...parseColabUsageOutput(res.stdout), error: null };
  } catch (error) {
    return {
      id,
      label,
      balanceUnits: null,
      usageRatePerHour: null,
      activeAssignments: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function readAllColabAccounts(realBinary: string): Promise<ColabAccountInfo[]> {
  return await Promise.all(listColabAccountIds().map((id) => readColabAccountInfo(id, realBinary)));
}

/**
 * Yeni makine açılacak hesabı seçer: istenen hesapta yeterli bakiye varsa o, yoksa bakiyesi
 * yeten ilk diğer hesap. Bakiye okunamıyorsa istenen hesapla denenir.
 */
export function pickColabAccount(
  preferred: string | null | undefined,
  accounts: ColabAccountInfo[]
): { id: string; switchedFrom: string | null } {
  const want =
    preferred && accounts.some((a) => a.id === preferred) ? preferred : DEFAULT_COLAB_ACCOUNT_ID;
  const wanted = accounts.find((a) => a.id === want);
  const enough = (a: ColabAccountInfo | undefined) =>
    !a || a.balanceUnits === null || a.balanceUnits >= MIN_ACCOUNT_BALANCE_UNITS;
  if (enough(wanted)) return { id: want, switchedFrom: null };
  const fallback = accounts.find(
    (a) => a.id !== want && a.balanceUnits !== null && a.balanceUnits >= MIN_ACCOUNT_BALANCE_UNITS
  );
  return fallback ? { id: fallback.id, switchedFrom: want } : { id: want, switchedFrom: null };
}
