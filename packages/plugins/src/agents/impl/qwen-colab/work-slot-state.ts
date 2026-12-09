import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ColabGpuTier, ColabHardwareInfo } from './ssh';

/**
 * Ayrı "çalışma alanı" makinesinin durumu. Yapay zekâ makinesinden bağımsızdır; ayrı bir
 * Colab oturumunda (aynı ya da farklı hesapta) açılır. Dosya diğer Sovra süreçleri ve
 * Colab kuralını ekleyen çekirdek tarafından da okunur.
 */

export const COLAB_WORK_SESSION = 'sovra-is';

export type ColabWorkSlotPhase = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';

export interface ColabWorkSlotStatus {
  active: boolean;
  phase: ColabWorkSlotPhase;
  account: string | null;
  /** Çalışma makinesinin Colab oturum adı (yeni açılırsa sovra-is; devralındıysa eski adı). */
  session: string;
  machine: ColabGpuTier | null;
  stageLabel: string;
  error: string | null;
  hardware: ColabHardwareInfo | null;
  guardActive: boolean;
  startedAt: number | null;
  startBalance: number | null;
  updatedAt: number;
}

export function resolveColabWorkSlotPath(
  env: Record<string, string | undefined> = process.env
): string {
  const override = env.SOVRA_COLAB_WORK_STATE_FILE?.trim();
  if (override) return override;
  const home = env.HOME || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'work-slot.json');
}

export function defaultColabWorkSlotStatus(): ColabWorkSlotStatus {
  return {
    active: false,
    phase: 'stopped',
    account: null,
    session: COLAB_WORK_SESSION,
    machine: null,
    stageLabel: 'Çalışma makinesi kapalı',
    error: null,
    hardware: null,
    guardActive: false,
    startedAt: null,
    startBalance: null,
    updatedAt: Date.now(),
  };
}

export function readColabWorkSlotStatus(): ColabWorkSlotStatus {
  try {
    const file = resolveColabWorkSlotPath();
    if (!existsSync(file)) return defaultColabWorkSlotStatus();
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<ColabWorkSlotStatus>;
    const session =
      typeof raw.session === 'string' && /^[A-Za-z0-9._-]+$/.test(raw.session)
        ? raw.session
        : COLAB_WORK_SESSION;
    return { ...defaultColabWorkSlotStatus(), ...raw, session, active: raw.active === true };
  } catch {
    return defaultColabWorkSlotStatus();
  }
}

export function writeColabWorkSlotStatus(patch: Partial<ColabWorkSlotStatus>): ColabWorkSlotStatus {
  const next: ColabWorkSlotStatus = {
    ...readColabWorkSlotStatus(),
    ...patch,
    updatedAt: Date.now(),
  };
  try {
    const file = resolveColabWorkSlotPath();
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch {
    // Yazılamazsa yalnız dönüş değeriyle devam et.
  }
  return next;
}
