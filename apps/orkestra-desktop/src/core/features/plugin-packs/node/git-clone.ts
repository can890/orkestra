import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { err, ok, type Result } from '@orkestra/shared';
import { parseMarketplaceSource } from '../api/marketplace-source';

export type CloneOptions = Readonly<{
  ref?: string;
}>;

export type CloneFn = (
  url: string,
  destination: string,
  options?: CloneOptions
) => Promise<void>;

const GIT_REF_PATTERN = /^[A-Za-z0-9._/-]+$/;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;

const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'SystemRoot',
  'TMPDIR',
  'TEMP',
  'TMP',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'NO_PROXY',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

const SAFE_GIT_CONFIG_ARGS = [
  '-c',
  'protocol.allow=never',
  '-c',
  'protocol.https.allow=always',
  '-c',
  'credential.helper=',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.clean=',
  '-c',
  'filter.lfs.required=false',
] as const;

/** Git ref değerini argüman enjeksiyonu ve yol geçişine karşı doğrular. */
export function isValidGitRef(ref: string): boolean {
  if (!ref || ref.length > 200) return false;
  if (!GIT_REF_PATTERN.test(ref)) return false;
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/')) return false;
  if (ref.includes('..') || ref.includes('//')) return false;
  return true;
}

/**
 * `owner/repo` kısaltmasını `https://github.com/owner/repo.git` adresine çevirir veya
 * `https://` git URL'sini doğrular. `ssh://`, `file://`, `git://` ve güvensiz girdileri reddeder.
 */
export function normalizeGitSourceUrl(repoOrUrl: string): Result<string, string> {
  const parsed = parseMarketplaceSource(repoOrUrl);
  if (!parsed.success) return err(parsed.error);
  return ok(parsed.data.url);
}

/** Clone için argv dizisi. `--` URL'den önce gelir; `url` ve `ref` önceden doğrulanmalıdır. */
export function buildCloneArgs(
  url: string,
  destination: string,
  options?: CloneOptions
): string[] {
  const branchArgs: string[] = [];
  if (options?.ref !== undefined) {
    if (!isValidGitRef(options.ref)) {
      throw new Error(`Geçersiz git ref: ${options.ref}`);
    }
    branchArgs.push('--branch', options.ref);
  }
  return [
    ...SAFE_GIT_CONFIG_ARGS,
    'clone',
    '--depth',
    '1',
    '--single-branch',
    '--no-tags',
    '--no-recurse-submodules',
    '--template=',
    ...branchArgs,
    '--',
    url,
    destination,
  ];
}

function buildGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'https',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function runGit(args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, env: buildGitEnv(), timeout: 120_000, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, _stdout, stderr) => {
        if (error) {
          const detail = stderr.trim().split('\n').slice(-2).join(' ');
          reject(new Error(`git clone başarısız: ${detail || error.message}`));
        } else {
          resolve();
        }
      }
    );
  });
}

function buildFallbackRefCandidates(ref: string): string[] {
  const candidates = [ref];
  if (!FULL_SHA_PATTERN.test(ref) && !ref.includes('/')) {
    const alt = ref.startsWith('v') ? ref.slice(1) : `v${ref}`;
    if (alt && isValidGitRef(alt)) candidates.push(alt);
  }
  return candidates;
}

/**
 * Sığ, `https`-yalnız git clone. Klonlanan depodan hiçbir script/hook/ikili çalıştırılmaz:
 * şablon hook'ları kapalı, LFS filtreleri boş, alt modüller çekilmez.
 * `options.ref` verilirse önce `--branch <ref> --depth 1` dener; eşleşmezse (commit SHA veya
 * `v` öneki farkı gibi) `git init` + `git fetch --depth 1 origin <ref>` + `git checkout FETCH_HEAD`
 * yedeğine geçer.
 */
export const shallowClone: CloneFn = async (url, destination, options) => {
  const ref = options?.ref;
  if (ref !== undefined && !isValidGitRef(ref)) {
    throw new Error(`Geçersiz git ref: ${ref}`);
  }
  try {
    await runGit(buildCloneArgs(url, destination, options));
    return;
  } catch (primaryError) {
    if (!ref) throw primaryError;
    await rm(destination, { recursive: true, force: true });
    await mkdir(destination, { recursive: true });
    await runGit([...SAFE_GIT_CONFIG_ARGS, 'init', '--template='], destination);
    await runGit([...SAFE_GIT_CONFIG_ARGS, 'remote', 'add', '--', 'origin', url], destination);

    let lastError: unknown = primaryError;
    let fetched = false;
    for (const candidate of buildFallbackRefCandidates(ref)) {
      try {
        await runGit(
          [...SAFE_GIT_CONFIG_ARGS, 'fetch', '--depth', '1', '--no-tags', '--', 'origin', candidate],
          destination
        );
        fetched = true;
        break;
      } catch (fetchError) {
        lastError = fetchError;
      }
    }
    if (!fetched) {
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    }
    await runGit([...SAFE_GIT_CONFIG_ARGS, 'checkout', '--detach', 'FETCH_HEAD'], destination);
  }
};

export const gitClone: CloneFn = shallowClone;
