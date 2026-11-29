import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Logger } from '@orkestra/shared/logger';

export type LocalCliTextGeneratorInput = {
  systemPrompt?: string;
  prompt: string;
  timeoutMs?: number;
};

export type LocalCliTextGeneratorResult = {
  text: string;
  model: string;
};

export type LocalCliTextGenerator = (
  input: LocalCliTextGeneratorInput
) => Promise<LocalCliTextGeneratorResult | null>;

type CliBackendId = 'claude' | 'gemini-api';

const DEFAULT_TIMEOUT_MS = 12_000;
const FAILURE_COOLDOWN_MS = 5 * 60_000;
const TIMEOUT_COOLDOWN_MS = 15_000;
const MAX_BUFFER_BYTES = 256 * 1024;
const CLAUDE_FAST_MODEL = 'claude-haiku-4-5';
const GEMINI_FAST_MODEL = 'gemini-3.1-flash-lite-preview';

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateSearchDirs(): string[] {
  const home = homedir();
  const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  const extraDirs = [
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ];
  return [...new Set([...pathDirs, ...extraDirs])];
}

function resolveBinary(name: string): string | null {
  for (const dir of candidateSearchDirs()) {
    const full = join(dir, name);
    if (isExecutable(full)) return full;
  }
  return null;
}

function cleanCliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const dirs = candidateSearchDirs();
  env.PATH = dirs.join(':');
  // İç içe Claude çağrılarını engelleyen ortam değişkenlerini temizle.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_SSE_PORT;
  return env;
}

function execCli(
  binary: string,
  args: string[],
  timeoutMs: number
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // stdin mutlaka 'ignore' olmalı: claude -p / gemini-api açık stdin görünce EOF bekleyip asılı kalır.
    const child = spawn(binary, args, {
      env: cleanCliEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < MAX_BUFFER_BYTES) {
        stdout += chunk.toString();
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < MAX_BUFFER_BYTES) {
        stderr += chunk.toString();
      }
    });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0 && !timedOut) {
        resolve({ stdout, stderr });
        return;
      }
      const err = new Error(
        timedOut
          ? `CLI timed out after ${timeoutMs}ms`
          : `CLI exited with code ${code ?? 'null'}${signal ? ` (${signal})` : ''}`
      ) as Error & { stderr?: string; killed?: boolean; signal?: string | null };
      err.stderr = stderr;
      err.killed = timedOut;
      err.signal = timedOut ? 'SIGTERM' : signal;
      reject(err);
    });
  });
}

/**
 * Kullanıcı ayrı bir Text Generation API anahtarı girmemişse bile, makinede zaten oturumu
 * açık olan hızlı CLI modellerini (öncelikli ücretsiz `gemini-api` Flash Lite, yedek `claude` Haiku)
 * oturum/geçmiş kirletmeden ve hook tetiklemeden çalıştırır.
 */
export function createLocalCliTextGenerator(logger?: Logger): LocalCliTextGenerator {
  const failedUntil = new Map<CliBackendId, number>();
  let cachedClaudeBin: string | null | undefined;
  let cachedGeminiBin: string | null | undefined;
  let inFlight = 0;

  const isCoolingDown = (id: CliBackendId): boolean => (failedUntil.get(id) ?? 0) > Date.now();
  const markFailed = (id: CliBackendId, error?: unknown): void => {
    const isTimeout =
      Boolean(error) &&
      typeof error === 'object' &&
      ((error as { killed?: boolean }).killed === true ||
        (error as { signal?: string }).signal === 'SIGTERM');
    failedUntil.set(id, Date.now() + (isTimeout ? TIMEOUT_COOLDOWN_MS : FAILURE_COOLDOWN_MS));
  };

  return async (input) => {
    // Eşzamanlı yığılmayı önle; tek seferde en fazla 2 hızlı öneri çağrısı çalışsın.
    if (inFlight >= 2) return null;
    inFlight += 1;
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    try {
      // 1. Ücretsiz gemini-api CLI (hızlı ~3 sn, sıfır Claude kotası, sıfır oturum kaydı)
      if (!isCoolingDown('gemini-api')) {
        if (cachedGeminiBin === undefined) cachedGeminiBin = resolveBinary('gemini-api');
        if (cachedGeminiBin) {
          try {
            const combinedPrompt = input.systemPrompt?.trim()
              ? `${input.systemPrompt.trim()}\n\n---\n\n${input.prompt}`
              : input.prompt;
            const { stdout } = await execCli(
              cachedGeminiBin,
              ['generate', '--model', GEMINI_FAST_MODEL, combinedPrompt],
              timeoutMs
            );
            const text = stdout.trim();
            if (text) return { text, model: GEMINI_FAST_MODEL };
          } catch (error) {
            markFailed('gemini-api', error);
            logger?.debug('Yerel gemini-api öneri üreticisi atlandı', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } else {
          markFailed('gemini-api');
        }
      }

      // 2. Claude Haiku yedek (sıfır oturum kaydı, sıfır hook, sıfır araç)
      if (!isCoolingDown('claude')) {
        if (cachedClaudeBin === undefined) cachedClaudeBin = resolveBinary('claude');
        if (cachedClaudeBin) {
          try {
            const args = [
              '-p',
              '--model',
              CLAUDE_FAST_MODEL,
              '--no-session-persistence',
              '--setting-sources',
              '',
              '--tools',
              '',
              '--output-format',
              'text',
            ];
            if (input.systemPrompt?.trim()) {
              args.push('--system-prompt', input.systemPrompt.trim());
            }
            args.push('--', input.prompt);
            const { stdout } = await execCli(cachedClaudeBin, args, timeoutMs);
            const text = stdout.trim();
            if (text) return { text, model: CLAUDE_FAST_MODEL };
          } catch (error) {
            markFailed('claude', error);
            logger?.debug('Yerel claude-haiku öneri üreticisi atlandı', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } else {
          markFailed('claude');
        }
      }

      return null;
    } finally {
      inFlight -= 1;
    }
  };
}
