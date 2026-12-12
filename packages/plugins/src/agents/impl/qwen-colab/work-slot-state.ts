import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ColabGpuTier, ColabHardwareInfo } from './ssh';

/**
 * Ayrı "çalışma alanı" makinelerinin durumu. Yapay zekâ makinesinden bağımsızdırlar; her biri
 * ayrı bir Colab oturumunda (aynı ya da farklı hesapta) açılır ve aynı anda birden fazlası
 * açık olabilir. Dosya diğer Sovra süreçleri ve Colab kuralını ekleyen çekirdek tarafından da
 * okunur.
 *
 * Dosya biçimi (v2): `{ version: 2, defaultId, slots: [...] }`. Eski okuyucular bozulmasın
 * diye varsayılan alanın alanları üst seviyeye de yazılır (`active`, `machine`, ...).
 */

/** İlk çalışma alanının oturum adı; sonrakiler sovra-is-2, sovra-is-3 ... olur. */
export const COLAB_WORK_SESSION = 'sovra-is';
/** Darboğazda otomatik açılan geçici yedek makinelerin oturum adı öneki. */
export const COLAB_AUTOSCALE_PREFIX = 'sovra-yedek';
/** Otomatik açılan yedek Colab makinelerinin iş bitiminden sonraki boşta kapanma süresi (dk). */
export const AUTO_SCALE_IDLE_TIMEOUT_MINUTES = 10;
export const MAX_COLAB_WORK_SLOTS = 6;
/** Yapay zekâ makinesinin çalışma alanı kimliği (ortak kullanımda birincil seçilebilir). */
export const COLAB_MAIN_WORKSPACE_ID = 'main';

export type ColabWorkSlotPhase = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';

export interface ColabWorkSlotStatus {
  /** Alanın kimliği; Colab oturum adıyla aynıdır. */
  id: string;
  active: boolean;
  phase: ColabWorkSlotPhase;
  account: string | null;
  /** Çalışma makinesinin Colab oturum adı (yeni açılırsa sovra-is…; devralındıysa eski adı). */
  session: string;
  machine: ColabGpuTier | null;
  stageLabel: string;
  error: string | null;
  hardware: ColabHardwareInfo | null;
  guardActive: boolean;
  startedAt: number | null;
  startBalance: number | null;
  /** Darboğazda otomatik açılan geçici yedek makine mi (işi bitince kendiliğinden kapanır). */
  autoScaled?: boolean;
  updatedAt: number;
}

export interface ColabWorkSlotsState {
  /**
   * Komutların kendiliğinden gittiği alan; null ise ilk açık alan. Yapay zekâ makinesi ortak
   * kullanılıyorsa `main` de olabilir.
   */
  defaultId: string | null;
  slots: ColabWorkSlotStatus[];
  /** Yapay zekâ makinesi aynı zamanda çalışma alanı olarak da kullanılıyor (ortak kullanım). */
  mainShared?: boolean;
}

/** Varsayılan alan geçerli mi: açık listede olmalı ya da ortak kullanılan yapay zekâ makinesi. */
function validDefaultId(
  id: unknown,
  slots: readonly ColabWorkSlotStatus[],
  mainShared: boolean
): string | null {
  if (typeof id !== 'string') return null;
  if (id === COLAB_MAIN_WORKSPACE_ID) return mainShared ? id : null;
  return slots.some((s) => s.id === id) ? id : null;
}

const VALID_SESSION_RE = /^[A-Za-z0-9._-]+$/;

export function resolveColabWorkSlotPath(
  env: Record<string, string | undefined> = process.env
): string {
  const override = env.SOVRA_COLAB_WORK_STATE_FILE?.trim();
  if (override) return override;
  const home = env.HOME || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'work-slot.json');
}

export function defaultColabWorkSlotStatus(id: string = COLAB_WORK_SESSION): ColabWorkSlotStatus {
  return {
    id,
    active: false,
    phase: 'stopped',
    account: null,
    session: id,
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

function normalizeSlot(raw: unknown): ColabWorkSlotStatus | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Partial<ColabWorkSlotStatus>;
  const session =
    typeof r.session === 'string' && VALID_SESSION_RE.test(r.session) ? r.session : null;
  const id = typeof r.id === 'string' && VALID_SESSION_RE.test(r.id) ? r.id : session;
  if (!id) return null;
  return {
    ...defaultColabWorkSlotStatus(id),
    ...r,
    id,
    session: session ?? id,
    active: r.active === true,
    ...(r.autoScaled === true ? { autoScaled: true } : {}),
  };
}

/** Kayıttaki tüm alanlar (kapalı olanlar dahil) ve varsayılan alan. */
export function readColabWorkSlots(): ColabWorkSlotsState {
  try {
    const file = resolveColabWorkSlotPath();
    if (!existsSync(file)) return { defaultId: null, slots: [] };
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (Array.isArray(raw.slots)) {
      const slots = raw.slots
        .map(normalizeSlot)
        .filter((s): s is ColabWorkSlotStatus => s !== null);
      const mainShared = raw.mainShared === true;
      const defaultId = validDefaultId(raw.defaultId, slots, mainShared);
      return { defaultId, slots, mainShared };
    }
    // v1: tek çalışma makinesi.
    const legacy = normalizeSlot({ ...raw, id: raw.session ?? COLAB_WORK_SESSION });
    return { defaultId: legacy ? legacy.id : null, slots: legacy ? [legacy] : [] };
  } catch {
    return { defaultId: null, slots: [] };
  }
}

/** Komutların gittiği alan: seçili varsayılan açıksa o, değilse ilk açık (ya da açılan) alan. */
export function pickDefaultWorkSlot(state: ColabWorkSlotsState): ColabWorkSlotStatus | null {
  const chosen = state.defaultId ? state.slots.find((s) => s.id === state.defaultId) : undefined;
  if (chosen && (chosen.active || chosen.phase === 'starting' || chosen.phase === 'stopping')) {
    return chosen;
  }
  return (
    state.slots.find((s) => s.active) ??
    state.slots.find((s) => s.phase === 'starting' || s.phase === 'stopping') ??
    chosen ??
    state.slots[0] ??
    null
  );
}

/**
 * Varsayılan alanın durumu (tek alanlı eski arayüz, mobil uygulama ve yapay zekâ makinesiyle
 * ilgili kontroller için). Hiç alan yoksa kapalı bir kayıt döner.
 */
export function readColabWorkSlotStatus(id?: string): ColabWorkSlotStatus {
  const state = readColabWorkSlots();
  if (id) return state.slots.find((s) => s.id === id) ?? defaultColabWorkSlotStatus(id);
  return pickDefaultWorkSlot(state) ?? defaultColabWorkSlotStatus();
}

export function writeColabWorkSlots(state: ColabWorkSlotsState): ColabWorkSlotsState {
  // Kapalı ve hatasız alanlar listede tutulmaz; ilk alan (sovra-is) eski okuyucular için kalır.
  const slots = state.slots.filter(
    (s) => s.active || s.phase !== 'stopped' || s.id === COLAB_WORK_SESSION
  );
  const mainShared = state.mainShared === true;
  const defaultId = validDefaultId(state.defaultId, slots, mainShared);
  const next: ColabWorkSlotsState = { defaultId, slots, mainShared };
  const primary = pickDefaultWorkSlot(next) ?? defaultColabWorkSlotStatus();
  try {
    const file = resolveColabWorkSlotPath();
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ ...primary, version: 2, defaultId, mainShared, slots }, null, 2)}\n`,
      'utf8'
    );
    renameSync(tmp, file);
  } catch {
    // Yazılamazsa yalnız dönüş değeriyle devam et.
  }
  return next;
}

/** Tek bir alanı günceller (yoksa ekler). `id` verilmezse varsayılan alan güncellenir. */
export function writeColabWorkSlotStatus(
  patch: Partial<ColabWorkSlotStatus>,
  id?: string
): ColabWorkSlotStatus {
  const state = readColabWorkSlots();
  const targetId = id ?? patch.id ?? pickDefaultWorkSlot(state)?.id ?? COLAB_WORK_SESSION;
  const prev = state.slots.find((s) => s.id === targetId) ?? defaultColabWorkSlotStatus(targetId);
  const next: ColabWorkSlotStatus = {
    ...prev,
    ...patch,
    id: targetId,
    updatedAt: Date.now(),
  };
  const slots = state.slots.some((s) => s.id === targetId)
    ? state.slots.map((s) => (s.id === targetId ? next : s))
    : [...state.slots, next];
  writeColabWorkSlots({ ...state, slots });
  return next;
}

/**
 * Yapay zekâ makinesi kapanınca ortak kullanım biter: yeniden açılan makine yalnız yapay zekâ
 * için açılır, komutlar sessizce ona dönmez. (Testler gerçek kaydı değiştirmesin diye Vitest
 * altında yalnız kayıt yolu açıkça verilmişse çalışır.)
 */
export function clearMainSharedWork(env: Record<string, string | undefined> = process.env): void {
  if (env.VITEST && !env.SOVRA_COLAB_WORK_STATE_FILE?.trim()) return;
  const state = readColabWorkSlots();
  if (state.mainShared !== true && state.defaultId !== COLAB_MAIN_WORKSPACE_ID) return;
  writeColabWorkSlots({
    ...state,
    mainShared: false,
    defaultId: state.defaultId === COLAB_MAIN_WORKSPACE_ID ? null : state.defaultId,
  });
}

export function setDefaultColabWorkSlotId(id: string | null): ColabWorkSlotsState {
  const state = readColabWorkSlots();
  return writeColabWorkSlots({ ...state, defaultId: id });
}

/** Yeni bir alan için kullanılmayan oturum adı (sovra-is, sovra-is-2, ...). */
export function nextColabWorkSlotId(state: ColabWorkSlotsState = readColabWorkSlots()): string {
  const used = new Set(
    state.slots
      .filter((s) => s.active || s.phase === 'starting' || s.phase === 'stopping')
      .map((s) => s.id)
  );
  if (!used.has(COLAB_WORK_SESSION)) return COLAB_WORK_SESSION;
  for (let n = 2; n < 100; n += 1) {
    const id = `${COLAB_WORK_SESSION}-${n}`;
    if (!used.has(id)) return id;
  }
  return `${COLAB_WORK_SESSION}-${Date.now()}`;
}

/** Darboğazda açılan yedek makine için kullanılmayan oturum adı (sovra-yedek-1, sovra-yedek-2...). */
export function nextColabAutoScaleSlotId(
  state: ColabWorkSlotsState = readColabWorkSlots()
): string {
  const used = new Set(
    state.slots
      .filter((s) => s.active || s.phase === 'starting' || s.phase === 'stopping')
      .map((s) => s.id)
  );
  for (let n = 1; n < 100; n += 1) {
    const id = `${COLAB_AUTOSCALE_PREFIX}-${n}`;
    if (!used.has(id)) return id;
  }
  return `${COLAB_AUTOSCALE_PREFIX}-${Date.now()}`;
}
