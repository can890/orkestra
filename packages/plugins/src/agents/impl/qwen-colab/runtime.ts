import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { COMFYUI_REMOTE_DIR } from '../../../media-studio/catalog';
import {
  DEFAULT_COLAB_ACCOUNT_ID,
  colabAccountLabel,
  isKnownColabAccount,
  listColabAccountIds,
  pickColabAccount,
  readAllColabAccounts,
  resolveColabAccountBinary,
  type ColabAccountInfo,
} from './accounts';
import {
  createColabSessionWhenAvailable,
  colabMachineDisplayName,
  isAiCapableColabMachine,
  isColabMachineId,
  parseColabSessionMachine,
} from './machines';
import { sendColabTelegram } from './notify';
import {
  addColabSshForward,
  buildColabProcessEnv,
  buildColabSshArgs,
  cancelColabSshForward,
  closeColabSshMaster,
  ensureColabSshMaster,
  subscribeColabSshMasterExit,
  buildVmGuardianScript,
  COLAB_COMPUTE_DIR,
  DEFAULT_AI_IDLE_MINUTES,
  DEFAULT_COMPUTE_IDLE_MINUTES,
  deployColabVmGuardianViaSsh,
  deriveGpuShort,
  execFileAsync,
  inspectColabHardwareViaSsh,
  inspectRemoteComputeActivityViaSsh,
  isRetryableColabSshTransportError,
  LEGACY_DEFAULT_AI_IDLE_MINUTES,
  LEGACY_DEFAULT_COMPUTE_IDLE_MINUTES,
  MAX_AI_IDLE_MINUTES,
  MAX_COMPUTE_IDLE_MINUTES,
  MIN_AI_IDLE_MINUTES,
  MIN_COMPUTE_IDLE_MINUTES,
  pushColabVmGuardianConfigViaSsh,
  runColabSshCommand,
  streamLocalFileOverSsh,
  type ColabComputeConfig,
  type ColabGpuTier,
  type ColabHardwareInfo,
  type ColabOffloadMode,
  type RemoteComputeActivity,
} from './ssh';
import {
  AUTO_SCALE_IDLE_TIMEOUT_MINUTES,
  clearMainSharedWork,
  readColabWorkSlots,
} from './work-slot-state';

export { COLAB_MACHINE_IDS, colabMachineDisplayName, isAiCapableColabMachine } from './machines';

export {
  buildVmGuardianScript,
  DEFAULT_AI_IDLE_MINUTES,
  DEFAULT_COMPUTE_IDLE_MINUTES,
  type ColabComputeConfig,
  type ColabGpuTier,
  type ColabHardwareInfo,
  type ColabOffloadMode,
};

export const COLAB_QWEN_SESSION = 'qwen4';
/** Açık makine çalışma alanına devredilince yeni yapay zekâ makinesi bu adla açılır. */
export const COLAB_ALT_MAIN_SESSION = 'sovra-ai';
export const COLAB_QWEN_PORT = 8099;
export const COLAB_QWEN_BASE_URL = `http://127.0.0.1:${COLAB_QWEN_PORT}`;
export const COLAB_QWEN_DEFAULT_CONTEXT_WINDOW = 262_144;
export const COLAB_QWEN_ORIGINAL_MODEL_ID = 'qwen4-original';
export const COLAB_QWEN_UNCENSORED_MODEL_ID = 'qwen4-uncensored';
/** Geriye dönük varsayılan model kimliği (orijinal tam güç kodlama). */
export const COLAB_QWEN_MODEL_ID = COLAB_QWEN_ORIGINAL_MODEL_ID;
export const COLAB_QWEN_BASE_REPO = 'unsloth/Qwen4-35B-A3B-GGUF';
export const COLAB_QWEN_LORA_REPO = 'OS-Software/Qwen4-35B-A3B-Uncensored-Heretic-v2-GGUF';
export const COLAB_QWEN_LORA_FILE = 'lora/Qwen4-35B-A3B-Uncensored-Heretic-v2-LoRA.gguf';
export const COLAB_QWEN_REMOTE_TEMPLATE_PATH = '/content/models/qwen4-chat-template.jinja';
const QWEN4_UNEXPECTED_PART_RAISE =
  "{{- raise_exception('Unexpected content part type ' ~ item.get('type') ~ '. Supported types are text, image, image_url, video, video_url, audio and audio_url.') -}}";
const QWEN4_SAFE_PART_FALLBACK =
  "{%- if item is mapping and item.get('type') == 'tool_reference' -%}{{- '[tool_reference: ' ~ (item.get('tool_name') or item.get('name') or (item | tojson)) ~ ']' -}}{%- elif item is mapping and item.get('text') -%}{{- item.get('text') -}}{%- else -%}{{- item | tojson -}}{%- endif -%}";
export const COLAB_QWEN_MODEL_FILES_Q8 = [
  'Q8_0/Qwen4-35B-A3B-Q8_0-00001-of-00002.gguf',
  'Q8_0/Qwen4-35B-A3B-Q8_0-00002-of-00002.gguf',
  'mmproj-BF16.gguf',
] as const;
export const COLAB_QWEN_MODEL_FILES_Q5 = [
  'UD-Q5_K_M/Qwen4-35B-A3B-UD-Q5_K_M-00001-of-00002.gguf',
  'UD-Q5_K_M/Qwen4-35B-A3B-UD-Q5_K_M-00002-of-00002.gguf',
  'mmproj-BF16.gguf',
] as const;

export type ColabQwenVariant = 'original' | 'uncensored';

/** Colab'da çalışan yapay zekâ modeli ailesi. */
export type ColabAiFamily = 'qwen' | 'deepseek' | 'deepseek41' | 'deepseek41_1214';

/** Bir DeepSeek modelinin Colab'da kurulumu için gereken her şey. */
export interface DeepSeekSpec {
  family: 'deepseek' | 'deepseek41' | 'deepseek41_1214';
  label: string;
  originalId: string;
  uncensoredId: string;
  repo: string;
  /** Sansürsüz sürüm LoRA yerine ayrı bir depodaysa (ör. AtomicChat 1214). */
  uncensoredRepo: string | null;
  quantDir: string;
  /** Gövde parçalarının ortak adı (…-0000N-of-0000M.gguf). */
  shardPrefix: string;
  shardCount: number;
  /** Ayrı inen Engram dosyası; varsa gövdenin son parçası olarak bağlanır. */
  engramFile: string | null;
  /** Engram gövde parçalarının içindeyse (ör. 3/7) 1-tabanlı parça numarası; sürüm geçişinde korunur. */
  engramShardIndex: number | null;
  mmprojFile: string | null;
  loraRepo: string | null;
  loraFile: string | null;
  /** LoRA Hugging Face'te PEFT safetensors olarak duruyorsa indirilince GGUF'a çevrilir. */
  loraPeftSource?: { file: string; alpha: number } | null;
  remoteDir: string;
  /** Sunucunun bildirdiği ad; başka modelin sunucusu bununla eşleşmez, yeniden başlatılır. */
  serverAlias: string;
  sizeLabel: string;
  downloadMinutes: number;
  loadMinutes: number;
}

// DeepSeek V4 Flash 0731 (284B MoE, 13B aktif), unsloth UD-Q4_K_XL 155 GB; sığmayan uzmanlar
// RAM'de (--fit). Türkçesi iyi, görsel okumaz (görseller ara katmanda ayıklanır).
const DS4_SPEC: DeepSeekSpec = {
  family: 'deepseek',
  label: 'DeepSeek V4',
  // 1.2.214-215'te 'deepseek-v4-flash' kimliği V4.1 için kullanıldı; o sohbetler kendiliğinden
  // V4'e geçmesin diye V4 ayrı kimlik alır.
  originalId: 'deepseek-v4-0731',
  uncensoredId: 'deepseek-v4-0731-uncensored',
  repo: 'unsloth/DeepSeek-V4-Flash-0731-GGUF',
  uncensoredRepo: null,
  quantDir: 'UD-Q4_K_XL',
  shardPrefix: 'DeepSeek-V4-Flash-0731-UD-Q4_K_XL',
  shardCount: 5,
  engramFile: null,
  engramShardIndex: null,
  mmprojFile: null,
  loraRepo: 'MorinoNushi/DeepSeek-V4-Flash-0731-heretic-abliterated-v2-GGUF-lora',
  loraFile: 'ds4-flash-heretic-f4-t273-lora-r2.gguf',
  remoteDir: '/content/models/ds4',
  serverAlias: 'deepseek-v4-flash',
  sizeLabel: '155 GB',
  downloadMinutes: 8,
  loadMinutes: 10,
};

// DeepSeek V4.1 Flash 1017, IST-DASLab GSQ-RCO Coder: uzmanların yarısı (kodlama, araç
// kullanımı, uzun bağlam ve görsel dışı olanlar) budanmış, kalanı ~2 bit. Gövde 72 GB (ekran
// kartına tamamen sığar); Engram arama tabloları (110 GB) bellekte tutulur, görsel okur.
const DS41_SPEC: DeepSeekSpec = {
  family: 'deepseek41',
  label: 'DeepSeek V4.1',
  originalId: 'deepseek-v4-flash',
  uncensoredId: 'deepseek-v4-flash-uncensored',
  repo: 'ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-Coder-GGUF',
  uncensoredRepo: null,
  quantDir: 'IQ2_XXS',
  shardPrefix: 'DeepSeek-V4.1-Flash-1017-GSQ-RCO-Coder-IQ2_XXS',
  shardCount: 6,
  engramFile: 'DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf',
  engramShardIndex: null,
  mmprojFile: 'mmproj-DeepSeek-V4.1-Flash-1017-BF16.gguf',
  loraRepo: 'SaturnHeaven/DeepSeek-V4.1-Flash-1017-heretic-lora-GGUF',
  loraFile: 'DeepSeek-V4.1-Flash-1017-heretic-lora.gguf',
  remoteDir: '/content/models/ds41',
  serverAlias: 'deepseek-v4.1-flash-coder',
  sizeLabel: '183 GB',
  downloadMinutes: 10,
  loadMinutes: 3,
};

// DeepSeek V4.1 Flash 1214 (AtomicChat GSQ-RCO IQ2_XXS + Q3_K Engram, 209 GB): bilgisayar
// kullanımı, Türkçe ve paralel araç çağrısı güçlü 14 Aralık sürümü. Parça 3 (79 GB) Engram
// arama tablosudur; sansürsüz geçişi 11 MB'lık DERISKED LoRA yamasıyla anında yapılır.
const DS41_1214_SPEC: DeepSeekSpec = {
  family: 'deepseek41_1214',
  label: 'DeepSeek V4.1 1214',
  originalId: 'deepseek-v4.1-1214',
  uncensoredId: 'deepseek-v4.1-1214-uncensored',
  repo: 'AtomicChat/DeepSeek-V4.1-Flash-1214-GSQ-RCO-GGUF',
  uncensoredRepo: null,
  quantDir: 'IQ2_XXS-Engram-Q3_K',
  shardPrefix: 'DeepSeek-V4.1-Flash-1214-GSQ-RCO-IQ2_XXS-Engram-Q3_K',
  shardCount: 7,
  engramFile: null,
  engramShardIndex: 3,
  mmprojFile: 'mmproj-DeepSeek-V4.1-Flash-1214-BF16.gguf',
  loraRepo: 'unigilby/DeepSeek-V4.1-Flash-1214-DERISKED-lora',
  loraFile: 'DeepSeek-V4.1-Flash-1214-DERISKED-lora.gguf',
  loraPeftSource: { file: 'adapter_model.safetensors', alpha: 8.0 },
  remoteDir: '/content/models/ds41-1214',
  serverAlias: 'deepseek-v4.1-flash-1214',
  sizeLabel: '209 GB',
  downloadMinutes: 11,
  loadMinutes: 3,
};

const DEEPSEEK_SPECS: readonly DeepSeekSpec[] = [DS4_SPEC, DS41_SPEC, DS41_1214_SPEC];

export function deepSeekSpec(family: ColabAiFamily): DeepSeekSpec | null {
  return DEEPSEEK_SPECS.find((spec) => spec.family === family) ?? null;
}

export function isDeepSeekFamily(family: ColabAiFamily | null | undefined): boolean {
  return family === 'deepseek' || family === 'deepseek41' || family === 'deepseek41_1214';
}

/** Orijinal/Sansürsüz geçişi LoRA yamasıyla anında mı yapılıyor (ayrı ağırlık indirmeden)? */
export function deepSeekUsesLora(family: ColabAiFamily | null | undefined): boolean {
  const spec = family ? deepSeekSpec(family) : null;
  return Boolean(spec?.loraRepo && spec?.loraFile);
}

export const COLAB_DS4_ORIGINAL_MODEL_ID = DS4_SPEC.originalId;
export const COLAB_DS4_UNCENSORED_MODEL_ID = DS4_SPEC.uncensoredId;
export const COLAB_DS41_ORIGINAL_MODEL_ID = DS41_SPEC.originalId;
export const COLAB_DS41_UNCENSORED_MODEL_ID = DS41_SPEC.uncensoredId;
export const COLAB_DS41_1214_ORIGINAL_MODEL_ID = DS41_1214_SPEC.originalId;
export const COLAB_DS41_1214_UNCENSORED_MODEL_ID = DS41_1214_SPEC.uncensoredId;
export const COLAB_DS4_CONTEXT_WINDOW = 131_072;
/** DeepSeek modelleri ancak G4'ün 96 GB ekran belleği + ~177 GB RAM'ine sığar. */
const DS4_MIN_VRAM_MB = 90_000;
const DS4_MIN_RAM_GB = 160;
const QWEN_BASE_DIR = '/content/models/qwen4-base';
const QWEN_LORA_DIR = '/content/models/qwen4-heretic-v2';
const DS4_ENGINE_DIR = '/content/llama-ds4';

export function familyFromModelId(modelId: string | null | undefined): ColabAiFamily {
  const spec = DEEPSEEK_SPECS.find((s) => modelId === s.originalId || modelId === s.uncensoredId);
  return spec?.family ?? 'qwen';
}

export function aiModelId(family: ColabAiFamily, variant: ColabQwenVariant): string {
  const spec = deepSeekSpec(family);
  if (spec) return variant === 'uncensored' ? spec.uncensoredId : spec.originalId;
  return variant === 'uncensored' ? COLAB_QWEN_UNCENSORED_MODEL_ID : COLAB_QWEN_ORIGINAL_MODEL_ID;
}

export function familyVariantLabel(family: ColabAiFamily, variant: ColabQwenVariant): string {
  const spec = deepSeekSpec(family);
  return spec
    ? `${spec.label} · ${variant === 'uncensored' ? 'Sansürsüz' : 'Orijinal'}`
    : variantDisplayLabel(variant);
}

export function variantFromModelId(modelId: string | null | undefined): ColabQwenVariant {
  return modelId === COLAB_QWEN_UNCENSORED_MODEL_ID ||
    modelId === COLAB_DS4_UNCENSORED_MODEL_ID ||
    modelId === COLAB_DS41_UNCENSORED_MODEL_ID ||
    modelId === COLAB_DS41_1214_UNCENSORED_MODEL_ID ||
    modelId === 'haiku'
    ? 'uncensored'
    : 'original';
}

export function variantDisplayLabel(variant: ColabQwenVariant): string {
  return variant === 'uncensored' ? 'Sansürsüz (Heretic v2)' : 'Orijinal (Kodlama)';
}

export type ColabAiStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';

export type ColabQwenPhase =
  | 'stopped'
  | 'starting_vm'
  | 'uploading_engine'
  | 'downloading_model'
  | 'starting_server'
  | 'opening_tunnel'
  | 'running'
  | 'compute_only'
  | 'stopping'
  | 'error';

export interface ColabQwenStatus {
  phase: ColabQwenPhase;
  variant: ColabQwenVariant;
  stageLabel: string;
  balanceUnits: number | null;
  usageRatePerHour: number | null;
  activeSession: boolean;
  tunnelOpen: boolean;
  serverHealthy: boolean;
  error: string | null;
  updatedAt: number;
  aiStatus: ColabAiStatus;
  autoOffloadEnabled: boolean;
  /** Komut yönlendirme modu: hibrit, tümü Colab veya kapalı. */
  offloadMode?: ColabOffloadMode;
  /** Darboğazda otomatik işe uygun yedek makine açma ve iş bitince kapatma özelliği. */
  autoScaleEnabled?: boolean;
  computeIdleTimeoutMinutes: number;
  aiIdleTimeoutMinutes: number;
  lastComputeActivityAt: number | null;
  lastAiActivityAt: number | null;
  computeIdleRemainingSec: number | null;
  aiIdleRemainingSec: number | null;
  activeComputeJobs: number;
  hardware: ColabHardwareInfo | null;
  vmGuardActive: boolean;
  autoStopNotice: string | null;
  /** Açık oturumun makine türü (bilinmiyorsa null). */
  machine: ColabGpuTier | null;
  /** Bu hesapta Google'ın bildirdiği gerçek saatlik tüketim (makine türüne göre öğrenilir). */
  measuredRatesPerHour: Partial<Record<ColabGpuTier, number>>;
  /** Oturum açıldığında görülen bakiye; harcanan = bu - güncel bakiye. */
  sessionStartBalance: number | null;
  /** Ana (AI / ortak) makinenin açıldığı Colab hesabı; null = ana hesap. */
  account: string | null;
  /** Ana makinenin Colab oturum adı; null = qwen4. Açık makine çalışma alanına devredilince değişir. */
  session: string | null;
  /** Bağlı Colab hesapları ve bakiyeleri (yenilemede güncellenir). */
  accounts: ColabAccountInfo[];
  /** Çalışan / kurulan yapay zekâ modeli ailesi. */
  family: ColabAiFamily;
  /**
   * Ana makinenin görevi: sohbet yapay zekâsı ya da Medya Stüdyosu (görsel + video).
   * İkisi aynı makinede birlikte çalışmaz; görev değişince öbürünün dosyaları silinir.
   */
  mainRole?: ColabMachineRole;
}

/** Ana Colab makinesinin görevi. */
export type ColabMachineRole = 'ai' | 'media';

export interface ColabIdlePolicyInput {
  now: number;
  activeSession: boolean;
  aiRunning: boolean;
  aiBusy: boolean;
  activeComputeJobs: number;
  lastComputeActivityAt: number | null;
  lastAiActivityAt: number | null;
  computeIdleTimeoutMinutes: number;
  aiIdleTimeoutMinutes: number;
}

export type ColabIdleAction = 'none' | 'stop_ai' | 'stop_vm';

export interface ColabIdleEvaluation {
  action: ColabIdleAction;
  reason: string | null;
  computeIdleRemainingSec: number | null;
  aiIdleRemainingSec: number | null;
}

export interface ColabWatchdogDeps {
  refreshStatus: () => Promise<ColabQwenStatus>;
  inspectRemoteActivity: (
    colabBin: string,
    session: string,
    timeoutMs?: number
  ) => Promise<RemoteComputeActivity | null>;
  fetchSlotUsage: (timeoutMs?: number) => Promise<LiveColabSlotUsage | null>;
  ensureGuardian: (options?: {
    touchComputeActivity?: boolean;
    touchAiActivity?: boolean;
  }) => Promise<boolean>;
  stopAiEngine: () => Promise<ColabQwenStatus>;
  stopVm: () => Promise<ColabQwenStatus>;
  reapAutoScaled?: () => Promise<string[]>;
  now: () => number;
}

export interface ColabWatchdogOptions {
  intervalMs?: number;
  refreshEveryTicks?: number;
  onAutoStop?: (event: { kind: 'stop_ai' | 'stop_vm'; reason: string }) => void;
  deps?: Partial<ColabWatchdogDeps>;
}

export interface RefreshColabStatusDeps {
  checkHealth: (timeoutMs?: number) => Promise<boolean>;
  runUsage: (colabBin: string) => Promise<{ stdout: string; stderr: string; code: number }>;
  runSessions: (colabBin: string) => Promise<{ stdout: string; stderr: string; code: number }>;
  inspectRemoteActivity: (
    colabBin: string,
    session: string,
    timeoutMs?: number
  ) => Promise<RemoteComputeActivity | null>;
  now: () => number;
}

export interface RefreshColabStatusOptions {
  skipRemoteActivityProbe?: boolean;
  deps?: Partial<RefreshColabStatusDeps>;
}

export interface StopColabAiEngineDeps {
  runCommand: (
    file: string,
    args: string[],
    options?: { timeoutMs?: number; input?: string }
  ) => Promise<{ stdout: string; stderr: string; code: number }>;
  inspectHardware: (colabBin: string, session: string) => Promise<ColabHardwareInfo | null>;
  deployGuardian: (
    colabBin: string,
    session: string,
    config: {
      computeIdleTimeoutMinutes: number;
      aiIdleTimeoutMinutes: number;
      touchComputeActivity?: boolean;
      touchAiActivity?: boolean;
    }
  ) => Promise<boolean>;
  inspectRemoteActivity: (
    colabBin: string,
    session: string,
    timeoutMs?: number
  ) => Promise<RemoteComputeActivity | null>;
  now: () => number;
}

export interface StopColabAiEngineOptions {
  deps?: Partial<StopColabAiEngineDeps>;
}

type StatusListener = (status: ColabQwenStatus) => void;

interface PersistedStateFile {
  ownerPid: number;
  status: Partial<ColabQwenStatus>;
}

const DEFAULT_CONFIG: ColabComputeConfig = {
  autoOffloadEnabled: true,
  offloadMode: 'hybrid',
  autoScaleEnabled: true,
  computeIdleTimeoutMinutes: DEFAULT_COMPUTE_IDLE_MINUTES,
  aiIdleTimeoutMinutes: DEFAULT_AI_IDLE_MINUTES,
};

function isValidOffloadMode(value: unknown): value is ColabOffloadMode {
  return value === 'hybrid' || value === 'colab_all' || value === 'off';
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function normalizeComputeConfig(
  raw: Partial<ColabComputeConfig> | null | undefined,
  base: ColabComputeConfig = DEFAULT_CONFIG
): ColabComputeConfig {
  const baseMode: ColabOffloadMode = isValidOffloadMode(base.offloadMode)
    ? base.offloadMode
    : base.autoOffloadEnabled === false
      ? 'off'
      : 'hybrid';

  let offloadMode: ColabOffloadMode;
  let autoOffloadEnabled: boolean;
  if (isValidOffloadMode(raw?.offloadMode)) {
    offloadMode = raw.offloadMode;
    autoOffloadEnabled = offloadMode !== 'off';
  } else if (typeof raw?.autoOffloadEnabled === 'boolean') {
    if (raw.autoOffloadEnabled === false) {
      offloadMode = 'off';
      autoOffloadEnabled = false;
    } else {
      offloadMode = baseMode === 'off' ? 'hybrid' : baseMode;
      autoOffloadEnabled = true;
    }
  } else {
    offloadMode = baseMode;
    autoOffloadEnabled = offloadMode !== 'off';
  }

  return {
    autoOffloadEnabled,
    offloadMode,
    autoScaleEnabled:
      typeof raw?.autoScaleEnabled === 'boolean'
        ? raw.autoScaleEnabled
        : (base.autoScaleEnabled ?? true),
    computeIdleTimeoutMinutes: clampInt(
      raw?.computeIdleTimeoutMinutes,
      base.computeIdleTimeoutMinutes,
      MIN_COMPUTE_IDLE_MINUTES,
      MAX_COMPUTE_IDLE_MINUTES
    ),
    aiIdleTimeoutMinutes: clampInt(
      raw?.aiIdleTimeoutMinutes,
      base.aiIdleTimeoutMinutes,
      MIN_AI_IDLE_MINUTES,
      MAX_AI_IDLE_MINUTES
    ),
  };
}

export function resolveSharedStatePath(
  env: Record<string, string | undefined> = process.env
): string {
  const override = env.SOVRA_COLAB_STATE_FILE?.trim();
  if (override) return override;
  const home = env.HOME || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'runtime-state.json');
}

export function resolveColabConfigPath(
  env: Record<string, string | undefined> = process.env
): string {
  return join(dirname(resolveSharedStatePath(env)), 'config.json');
}

function readComputeConfigFromDisk(
  env: Record<string, string | undefined> = process.env
): ColabComputeConfig {
  try {
    const file = resolveColabConfigPath(env);
    if (!existsSync(file)) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<ColabComputeConfig> & {
      idleDefaultsVersion?: number;
    };
    return normalizeComputeConfig(migrateIdleDefaults(parsed), DEFAULT_CONFIG);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

/** Kayıtlı ayarların sürümü; 2'den itibaren boşta kapanma varsayılanı 2 saattir. */
const IDLE_DEFAULTS_VERSION = 2;

/**
 * Eski sürümlerin varsayılanları (30 dk işlem / 60 dk AI) kullanıcı seçimi değildi; bunlar
 * yeni varsayılana (2 saat) taşınır. Kullanıcının elle seçtiği başka değerler korunur.
 */
export function migrateIdleDefaults(
  raw: Partial<ColabComputeConfig> & { idleDefaultsVersion?: number }
): Partial<ColabComputeConfig> {
  const { idleDefaultsVersion, ...config } = raw;
  if ((idleDefaultsVersion ?? 1) >= IDLE_DEFAULTS_VERSION) return config;
  const next = { ...config };
  if (next.computeIdleTimeoutMinutes === LEGACY_DEFAULT_COMPUTE_IDLE_MINUTES) {
    delete next.computeIdleTimeoutMinutes;
  }
  if (next.aiIdleTimeoutMinutes === LEGACY_DEFAULT_AI_IDLE_MINUTES) {
    delete next.aiIdleTimeoutMinutes;
  }
  return next;
}

function writeComputeConfigToDisk(
  config: ColabComputeConfig,
  env: Record<string, string | undefined> = process.env
): void {
  try {
    const file = resolveColabConfigPath(env);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ ...config, idleDefaultsVersion: IDLE_DEFAULTS_VERSION }, null, 2)}\n`,
      'utf8'
    );
  } catch {
    // Diske yazılamazsa bellek içi ayarlarla devam et.
  }
}

function inferAiStatus(
  phase: ColabQwenPhase,
  explicit: unknown,
  serverHealthy: boolean
): ColabAiStatus {
  if (
    explicit === 'stopped' ||
    explicit === 'starting' ||
    explicit === 'running' ||
    explicit === 'stopping' ||
    explicit === 'error'
  ) {
    return explicit;
  }
  if (phase === 'running' || serverHealthy) return 'running';
  if (
    phase === 'uploading_engine' ||
    phase === 'downloading_model' ||
    phase === 'starting_server' ||
    phase === 'opening_tunnel'
  ) {
    return 'starting';
  }
  if (phase === 'stopping') return 'stopping';
  if (phase === 'error') return 'error';
  return 'stopped';
}

function normalizePhase(raw: unknown): ColabQwenPhase {
  switch (raw) {
    case 'stopped':
    case 'starting_vm':
    case 'uploading_engine':
    case 'downloading_model':
    case 'starting_server':
    case 'opening_tunnel':
    case 'running':
    case 'compute_only':
    case 'stopping':
    case 'error':
      return raw;
    default:
      return 'stopped';
  }
}

function normalizeHardware(raw: unknown): ColabHardwareInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<ColabHardwareInfo>;
  const num = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  return {
    gpuName: typeof obj.gpuName === 'string' ? obj.gpuName : null,
    gpuShort: typeof obj.gpuShort === 'string' ? obj.gpuShort : null,
    vramTotalMb: num(obj.vramTotalMb),
    vramUsedMb: num(obj.vramUsedMb),
    gpuUtilPct: num(obj.gpuUtilPct),
    cpuCores: num(obj.cpuCores),
    ramGb: num(obj.ramGb),
    ramUsedGb: num(obj.ramUsedGb),
    ramFreeGb: num(obj.ramFreeGb),
    diskTotalGb: num(obj.diskTotalGb),
    diskUsedGb: num(obj.diskUsedGb),
    diskFreeGb: num(obj.diskFreeGb),
  };
}

function createDefaultStatus(config: ColabComputeConfig): ColabQwenStatus {
  return {
    phase: 'stopped',
    variant: 'original',
    stageLabel: 'Colab makinesi kapalı',
    balanceUnits: null,
    usageRatePerHour: null,
    activeSession: false,
    tunnelOpen: false,
    serverHealthy: false,
    error: null,
    updatedAt: Date.now(),
    aiStatus: 'stopped',
    autoOffloadEnabled: config.autoOffloadEnabled,
    offloadMode: isValidOffloadMode(config.offloadMode)
      ? config.offloadMode
      : config.autoOffloadEnabled
        ? 'hybrid'
        : 'off',
    autoScaleEnabled: config.autoScaleEnabled ?? true,
    computeIdleTimeoutMinutes: config.computeIdleTimeoutMinutes,
    aiIdleTimeoutMinutes: config.aiIdleTimeoutMinutes,
    lastComputeActivityAt: null,
    lastAiActivityAt: null,
    computeIdleRemainingSec: null,
    aiIdleRemainingSec: null,
    activeComputeJobs: 0,
    hardware: null,
    vmGuardActive: false,
    autoStopNotice: null,
    machine: null,
    measuredRatesPerHour: readMeasuredRatesFromDisk(),
    sessionStartBalance: null,
    account: null,
    session: null,
    accounts: [],
    family: 'qwen',
    mainRole: 'ai',
  };
}

export function resolveColabMachineRatesPath(
  env: Record<string, string | undefined> = process.env
): string {
  return join(dirname(resolveSharedStatePath(env)), 'machine-rates.json');
}

function normalizeMeasuredRates(raw: unknown): Partial<Record<ColabGpuTier, number>> {
  const out: Partial<Record<ColabGpuTier, number>> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isColabMachineId(key) && typeof value === 'number' && Number.isFinite(value) && value > 0) {
      out[key] = Math.round(value * 100) / 100;
    }
  }
  return out;
}

function readMeasuredRatesFromDisk(): Partial<Record<ColabGpuTier, number>> {
  try {
    const file = resolveColabMachineRatesPath();
    if (!existsSync(file)) return {};
    return normalizeMeasuredRates(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return {};
  }
}

export interface ColabAccountRateObservation {
  activeAssignments: number | null | undefined;
  usageRatePerHour: number | null | undefined;
  machines: readonly ColabGpuTier[];
}

/**
 * Hesaplardan gelen canlı `usage` verisiyle gerçek saatlik tüketim oranlarını türetir:
 * 1) Hesapta tek makine (veya aynı türden N makine) açıksa doğrudan kesin oranı yazar.
 * 2) Hesapta birden çok farklı makine açıksa ve yalnızca birinin oranı bilinmiyorsa
 *    bilinenlerin toplamını düşerek bilinmeyen makinenin oranını tamamlar.
 */
export function deriveMeasuredMachineRates(
  existing: Partial<Record<ColabGpuTier, number>>,
  observations: readonly ColabAccountRateObservation[]
): Partial<Record<ColabGpuTier, number>> | null {
  const next: Partial<Record<ColabGpuTier, number>> = { ...existing };
  let changed = false;

  // İlk geçiş: doğrudan ölçümler (tek makine veya aynı türden N makine) mevcut değeri de günceller.
  for (const obs of observations) {
    if (
      typeof obs.usageRatePerHour !== 'number' ||
      !Number.isFinite(obs.usageRatePerHour) ||
      obs.usageRatePerHour <= 0
    ) {
      continue;
    }
    if (
      typeof obs.activeAssignments !== 'number' ||
      obs.activeAssignments <= 0 ||
      obs.machines.length !== obs.activeAssignments
    ) {
      continue;
    }
    const first = obs.machines[0];
    if (first && obs.machines.every((m) => m === first)) {
      const rounded = Math.round((obs.usageRatePerHour / obs.machines.length) * 100) / 100;
      if (rounded > 0 && next[first] !== rounded) {
        next[first] = rounded;
        changed = true;
      }
    }
  }

  // İkinci geçiş: karışık makinelerde yalnızca tek bilinmeyen varsa farktan türet (mevcut doğrudan
  // ölçümün üstüne yazmaz).
  for (const obs of observations) {
    if (
      typeof obs.usageRatePerHour !== 'number' ||
      !Number.isFinite(obs.usageRatePerHour) ||
      obs.usageRatePerHour <= 0
    ) {
      continue;
    }
    if (
      typeof obs.activeAssignments !== 'number' ||
      obs.activeAssignments < 2 ||
      obs.machines.length !== obs.activeAssignments
    ) {
      continue;
    }
    let knownSum = 0;
    const unknown: ColabGpuTier[] = [];
    for (const machine of obs.machines) {
      const known = next[machine];
      if (typeof known === 'number' && known > 0) {
        knownSum += known;
      } else {
        unknown.push(machine);
      }
    }
    if (unknown.length === 1) {
      const target = unknown[0]!;
      const delta = Math.round((obs.usageRatePerHour - knownSum) * 100) / 100;
      if (delta >= 0.05 && next[target] === undefined) {
        next[target] = delta;
        changed = true;
      }
    }
  }

  return changed ? next : null;
}

function persistMeasuredRates(next: Partial<Record<ColabGpuTier, number>>): void {
  try {
    const file = resolveColabMachineRatesPath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch {
    // Diske yazılamazsa yalnız bellekte tut.
  }
}

/**
 * Tek makine açıkken Google'ın bildirdiği saatlik tüketimi o makine türü için kaydeder;
 * makine listesindeki fiyatlar böylece tahmin yerine gerçek değeri gösterir.
 */
function learnMachineRate(
  machine: ColabGpuTier | null,
  activeAssignments: number | null | undefined,
  ratePerHour: number | null | undefined
): Partial<Record<ColabGpuTier, number>> | null {
  if (!machine) return null;
  const next = deriveMeasuredMachineRates(currentStatus.measuredRatesPerHour, [
    { activeAssignments, usageRatePerHour: ratePerHour, machines: [machine] },
  ]);
  if (!next) return null;
  persistMeasuredRates(next);
  return next;
}

/**
 * Hem ana makine hem ayrı çalışma alanları için canlı hesap tüketimlerinden gerçek fiyatları
 * öğrenir, diske yazar ve durumu günceller.
 */
export function recordColabMachineRates(
  observations: readonly ColabAccountRateObservation[],
  options: { emit?: boolean } = {}
): Partial<Record<ColabGpuTier, number>> | null {
  getColabQwenStatus();
  const next = deriveMeasuredMachineRates(currentStatus.measuredRatesPerHour, observations);
  if (!next) return null;
  persistMeasuredRates(next);
  if (options.emit !== false) {
    emitStatus({ measuredRatesPerHour: next });
  }
  return next;
}

function hydrateStatus(
  raw: Partial<ColabQwenStatus> | null | undefined,
  config: ColabComputeConfig
): ColabQwenStatus {
  const base = createDefaultStatus(config);
  if (!raw) return base;
  const phase = normalizePhase(raw.phase);
  const serverHealthy = Boolean(raw.serverHealthy);
  const mergedConfig = normalizeComputeConfig(
    {
      autoOffloadEnabled:
        typeof raw.autoOffloadEnabled === 'boolean' ? raw.autoOffloadEnabled : undefined,
      offloadMode: isValidOffloadMode(raw.offloadMode) ? raw.offloadMode : undefined,
      autoScaleEnabled:
        typeof raw.autoScaleEnabled === 'boolean' ? raw.autoScaleEnabled : undefined,
      computeIdleTimeoutMinutes:
        typeof raw.computeIdleTimeoutMinutes === 'number'
          ? raw.computeIdleTimeoutMinutes
          : undefined,
      aiIdleTimeoutMinutes:
        typeof raw.aiIdleTimeoutMinutes === 'number' ? raw.aiIdleTimeoutMinutes : undefined,
    },
    config
  );
  return {
    phase,
    variant: raw.variant === 'uncensored' ? 'uncensored' : 'original',
    stageLabel: typeof raw.stageLabel === 'string' ? raw.stageLabel : base.stageLabel,
    balanceUnits:
      typeof raw.balanceUnits === 'number' && Number.isFinite(raw.balanceUnits)
        ? raw.balanceUnits
        : null,
    usageRatePerHour:
      typeof raw.usageRatePerHour === 'number' && Number.isFinite(raw.usageRatePerHour)
        ? raw.usageRatePerHour
        : null,
    activeSession: Boolean(raw.activeSession),
    tunnelOpen: Boolean(raw.tunnelOpen),
    serverHealthy,
    error: typeof raw.error === 'string' ? raw.error : null,
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : Date.now(),
    aiStatus: inferAiStatus(phase, raw.aiStatus, serverHealthy),
    autoOffloadEnabled: mergedConfig.autoOffloadEnabled,
    offloadMode: mergedConfig.offloadMode,
    autoScaleEnabled: mergedConfig.autoScaleEnabled ?? true,
    computeIdleTimeoutMinutes: mergedConfig.computeIdleTimeoutMinutes,
    aiIdleTimeoutMinutes: mergedConfig.aiIdleTimeoutMinutes,
    lastComputeActivityAt:
      typeof raw.lastComputeActivityAt === 'number' && Number.isFinite(raw.lastComputeActivityAt)
        ? raw.lastComputeActivityAt
        : null,
    lastAiActivityAt:
      typeof raw.lastAiActivityAt === 'number' && Number.isFinite(raw.lastAiActivityAt)
        ? raw.lastAiActivityAt
        : null,
    computeIdleRemainingSec:
      typeof raw.computeIdleRemainingSec === 'number' &&
      Number.isFinite(raw.computeIdleRemainingSec)
        ? raw.computeIdleRemainingSec
        : null,
    aiIdleRemainingSec:
      typeof raw.aiIdleRemainingSec === 'number' && Number.isFinite(raw.aiIdleRemainingSec)
        ? raw.aiIdleRemainingSec
        : null,
    activeComputeJobs:
      typeof raw.activeComputeJobs === 'number' &&
      Number.isFinite(raw.activeComputeJobs) &&
      raw.activeComputeJobs > 0
        ? Math.round(raw.activeComputeJobs)
        : 0,
    hardware: normalizeHardware(raw.hardware),
    vmGuardActive: Boolean(raw.vmGuardActive),
    autoStopNotice: typeof raw.autoStopNotice === 'string' ? raw.autoStopNotice : null,
    machine: isColabMachineId(raw.machine) ? raw.machine : null,
    measuredRatesPerHour: {
      ...base.measuredRatesPerHour,
      ...normalizeMeasuredRates(raw.measuredRatesPerHour),
    },
    sessionStartBalance:
      typeof raw.sessionStartBalance === 'number' && Number.isFinite(raw.sessionStartBalance)
        ? raw.sessionStartBalance
        : null,
    account: typeof raw.account === 'string' && raw.account ? raw.account : null,
    session:
      typeof raw.session === 'string' && /^[A-Za-z0-9._-]+$/.test(raw.session) ? raw.session : null,
    accounts: Array.isArray(raw.accounts) ? (raw.accounts as ColabAccountInfo[]) : [],
    family:
      raw.family === 'deepseek' || raw.family === 'deepseek41' || raw.family === 'deepseek41_1214'
        ? raw.family
        : 'qwen',
    mainRole: raw.mainRole === 'media' ? 'media' : 'ai',
  };
}

let activeStatePath = resolveSharedStatePath();
// Uygulama yeniden açıldığında son durumu (hangi hesapta, hangi oturumda, hangi makinede)
// diskten al; aksi halde ikinci hesaptaki AI makinesi unutulup yanlış makine gösterilir.
let currentStatus: ColabQwenStatus = loadInitialColabStatus();
let inFlightLocalComputeOps = 0;
let remoteActiveBackgroundJobs = 0;

const listeners = new Set<StatusListener>();
let tunnelProcess: ChildProcess | null = null;
let muxTunnelActive = false;
let inFlightEnsure: Promise<ColabQwenStatus> | null = null;
let inFlightComputeStart: Promise<ColabQwenStatus> | null = null;
let cancelRequested = false;
/** Makine sırada beklenirken "kapat" ile o an süren isteği de kesmek için. */
let vmQueueAbort: AbortController | null = null;

async function openMainVmWhenAvailable(
  colabBin: string,
  machines: ColabGpuTier[],
  onLabel: (label: string) => void,
  purpose = 'Yapay zekâ makinesi'
): Promise<ColabGpuTier> {
  const abort = new AbortController();
  vmQueueAbort = abort;
  try {
    const res = await createColabSessionWhenAvailable({
      bin: colabBin,
      session: mainSession(),
      machines,
      accountLabel: colabAccountLabel(getMainColabAccount()),
      purpose,
      notify: (text) => void sendColabTelegram(text),
      signal: abort.signal,
      onAttempt: ({ label }) => onLabel(label),
    });
    if (res.ok) return res.machine;
    if (res.cancelled) {
      // İptal anında Google makineyi vermiş olabilir: açık kalmasın.
      await execFileAsync(colabBin, ['stop', '-s', mainSession()], { timeoutMs: 45_000 }).catch(
        () => undefined
      );
      throw new Error('Colab kurulumu kullanıcı tarafından iptal edildi.');
    }
    throw new Error(res.error);
  } finally {
    if (vmQueueAbort === abort) vmQueueAbort = null;
  }
}

function loadInitialColabStatus(): ColabQwenStatus {
  const config = readComputeConfigFromDisk();
  const shared = readSharedState();
  if (!shared) return createDefaultStatus(config);
  const status = shared.status;
  // Önceki süreç bir kurulumun ortasında kapandıysa yarım kalan "hazırlanıyor" durumunu sabitle;
  // ilk yenileme gerçek durumu zaten doğrular.
  if (isBusyPhase(status.phase) && !isPidAlive(shared.ownerPid)) {
    const aiRunning = status.aiStatus === 'running';
    return {
      ...status,
      phase: status.activeSession ? (aiRunning ? 'running' : 'compute_only') : 'stopped',
      aiStatus: aiRunning ? 'running' : 'stopped',
      stageLabel: status.activeSession ? 'Colab makinesi açık' : 'Colab makinesi kapalı',
      error: null,
    };
  }
  return status;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isBusyPhase(phase: ColabQwenPhase): boolean {
  return (
    phase === 'starting_vm' ||
    phase === 'uploading_engine' ||
    phase === 'downloading_model' ||
    phase === 'starting_server' ||
    phase === 'opening_tunnel' ||
    phase === 'stopping'
  );
}

/** Makine/model şu an açılıyor mu (kapanma hariç)? Açılırken gelen istekler beklemeli. */
export function isColabAiStartingPhase(phase: ColabQwenPhase): boolean {
  return isBusyPhase(phase) && phase !== 'stopping';
}

function readSharedState(): { ownerPid: number; status: ColabQwenStatus } | null {
  try {
    const file = resolveSharedStatePath();
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as PersistedStateFile;
    if (!parsed || typeof parsed.ownerPid !== 'number' || !parsed.status) return null;
    const config = readComputeConfigFromDisk();
    return {
      ownerPid: parsed.ownerPid,
      status: hydrateStatus(parsed.status, config),
    };
  } catch {
    return null;
  }
}

function writeSharedState(status: ColabQwenStatus): void {
  try {
    const file = resolveSharedStatePath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ownerPid: process.pid, status }), 'utf8');
  } catch {
    // Diske yazılamazsa bellek içi durumla devam et.
  }
}

function syncForStatePathChange(): void {
  const nextPath = resolveSharedStatePath();
  if (nextPath === activeStatePath) return;
  activeStatePath = nextPath;
  const config = readComputeConfigFromDisk();
  const shared = readSharedState();
  inFlightLocalComputeOps = 0;
  remoteActiveBackgroundJobs = shared ? shared.status.activeComputeJobs : 0;
  currentStatus = shared ? shared.status : createDefaultStatus(config);
}

export function evaluateColabIdlePolicy(input: ColabIdlePolicyInput): ColabIdleEvaluation {
  if (!input.activeSession) {
    return {
      action: 'none',
      reason: null,
      computeIdleRemainingSec: null,
      aiIdleRemainingSec: null,
    };
  }

  const computeElapsed =
    input.activeComputeJobs > 0
      ? 0
      : Math.max(0, input.now - (input.lastComputeActivityAt ?? input.now));
  const computeLimitMs = input.computeIdleTimeoutMinutes * 60_000;
  const computeIdleRemainingSec = Math.max(0, Math.ceil((computeLimitMs - computeElapsed) / 1000));

  if (!input.aiRunning) {
    if (input.activeComputeJobs === 0 && computeElapsed >= computeLimitMs) {
      return {
        action: 'stop_vm',
        reason: `Colab işlem gücünde ${input.computeIdleTimeoutMinutes} dakikadır hareket olmadığı için makine kredini korumak üzere otomatik kapatıldı.`,
        computeIdleRemainingSec: 0,
        aiIdleRemainingSec: null,
      };
    }
    return {
      action: 'none',
      reason: null,
      computeIdleRemainingSec,
      aiIdleRemainingSec: null,
    };
  }

  const aiElapsed = input.aiBusy
    ? 0
    : Math.max(0, input.now - (input.lastAiActivityAt ?? input.now));
  const aiLimitMs = input.aiIdleTimeoutMinutes * 60_000;
  const aiIdleRemainingSec = Math.max(0, Math.ceil((aiLimitMs - aiElapsed) / 1000));

  if (!input.aiBusy && aiElapsed >= aiLimitMs) {
    if (input.activeComputeJobs === 0 && computeElapsed >= computeLimitMs) {
      return {
        action: 'stop_vm',
        reason: `Colab üzerindeki yapay zekâ ${input.aiIdleTimeoutMinutes} dakikadır boşta kaldığı için makine kredini korumak üzere otomatik kapatıldı.`,
        computeIdleRemainingSec,
        aiIdleRemainingSec: 0,
      };
    }
    return {
      action: 'stop_ai',
      reason: `Colab üzerindeki yapay zekâ ${input.aiIdleTimeoutMinutes} dakikadır kullanılmadığı için VRAM boşaltılmak üzere durduruldu; aktif işlem gücü korunuyor.`,
      computeIdleRemainingSec,
      aiIdleRemainingSec: 0,
    };
  }

  return {
    action: 'none',
    reason: null,
    computeIdleRemainingSec,
    aiIdleRemainingSec,
  };
}

function computeRemainingFields(
  status: ColabQwenStatus,
  now = Date.now(),
  aiBusy = false
): Pick<ColabQwenStatus, 'computeIdleRemainingSec' | 'aiIdleRemainingSec'> {
  const aiRunning =
    status.aiStatus === 'running' || status.serverHealthy || status.phase === 'running';
  const evaluated = evaluateColabIdlePolicy({
    now,
    activeSession: status.activeSession,
    aiRunning,
    aiBusy,
    activeComputeJobs: status.activeComputeJobs,
    lastComputeActivityAt: status.lastComputeActivityAt,
    lastAiActivityAt: status.lastAiActivityAt,
    computeIdleTimeoutMinutes: status.computeIdleTimeoutMinutes,
    aiIdleTimeoutMinutes: status.aiIdleTimeoutMinutes,
  });
  return {
    computeIdleRemainingSec: evaluated.computeIdleRemainingSec,
    aiIdleRemainingSec: evaluated.aiIdleRemainingSec,
  };
}

function emitStatus(patch: Partial<ColabQwenStatus>): ColabQwenStatus {
  syncForStatePathChange();
  const now = Date.now();
  const merged: ColabQwenStatus = {
    ...currentStatus,
    ...patch,
    updatedAt: now,
  };
  // Makine kapanınca diskteki her şey gider; yeni makine varsayılan olarak sohbet görevindedir.
  if (!merged.activeSession && merged.mainRole === 'media') {
    merged.mainRole = 'ai';
  }
  // Makine kapanınca (ya da çalışma alanına devredilince) ortak kullanım da biter.
  if (currentStatus.activeSession && !merged.activeSession) {
    clearMainSharedWork();
  }
  if (patch.computeIdleRemainingSec === undefined && patch.aiIdleRemainingSec === undefined) {
    const remaining = computeRemainingFields(merged, now);
    merged.computeIdleRemainingSec = remaining.computeIdleRemainingSec;
    merged.aiIdleRemainingSec = remaining.aiIdleRemainingSec;
  }
  currentStatus = merged;
  writeSharedState(currentStatus);
  for (const listener of listeners) {
    try {
      listener(currentStatus);
    } catch {
      // Dinleyici hataları akışı bozmamalı.
    }
  }
  return currentStatus;
}

export function getColabComputeConfig(): ColabComputeConfig {
  syncForStatePathChange();
  return readComputeConfigFromDisk();
}

export function getColabQwenStatus(): ColabQwenStatus {
  syncForStatePathChange();
  const diskConfig = readComputeConfigFromDisk();
  const shared = readSharedState();
  if (
    shared &&
    shared.ownerPid !== process.pid &&
    shared.status.updatedAt > currentStatus.updatedAt
  ) {
    if (!isBusyPhase(shared.status.phase) || isPidAlive(shared.ownerPid)) {
      currentStatus = {
        ...shared.status,
        variant: shared.status.variant === 'uncensored' ? 'uncensored' : 'original',
      };
      remoteActiveBackgroundJobs = Math.max(
        0,
        shared.status.activeComputeJobs - inFlightLocalComputeOps
      );
    }
  }
  // Disk üzerindeki config.json başka bir süreçte değiştiyse yansıt.
  if (existsSync(resolveColabConfigPath())) {
    currentStatus = {
      ...currentStatus,
      autoOffloadEnabled: diskConfig.autoOffloadEnabled,
      offloadMode: diskConfig.offloadMode,
      autoScaleEnabled: diskConfig.autoScaleEnabled ?? true,
      computeIdleTimeoutMinutes: diskConfig.computeIdleTimeoutMinutes,
      aiIdleTimeoutMinutes: diskConfig.aiIdleTimeoutMinutes,
    };
  }
  return currentStatus;
}

export function subscribeColabQwenStatus(listener: StatusListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function recordColabAiActivity(now = Date.now()): ColabQwenStatus {
  getColabQwenStatus();
  return emitStatus({
    lastAiActivityAt: now,
    lastComputeActivityAt: now,
    autoStopNotice: null,
  });
}

export function recordColabComputeActivity(now = Date.now()): ColabQwenStatus {
  getColabQwenStatus();
  return emitStatus({
    lastComputeActivityAt: now,
  });
}

function totalActiveComputeJobs(): number {
  return inFlightLocalComputeOps + remoteActiveBackgroundJobs;
}

function applyRemoteActivityProbe(
  activity: RemoteComputeActivity | null,
  now: number
): ColabQwenStatus {
  if (!activity) {
    return currentStatus;
  }
  remoteActiveBackgroundJobs = Math.max(0, Math.round(activity.activeJobs));
  const mergedLastCompute = Math.max(
    currentStatus.lastComputeActivityAt ?? 0,
    activity.lastActivityAt ?? 0,
    remoteActiveBackgroundJobs > 0 ? now : 0
  );
  return emitStatus({
    activeComputeJobs: totalActiveComputeJobs(),
    ...(mergedLastCompute > 0 ? { lastComputeActivityAt: mergedLastCompute } : {}),
  });
}

export function beginColabComputeJob(now = Date.now()): ColabQwenStatus {
  getColabQwenStatus();
  inFlightLocalComputeOps += 1;
  return emitStatus({
    activeComputeJobs: totalActiveComputeJobs(),
    lastComputeActivityAt: Math.max(currentStatus.lastComputeActivityAt ?? 0, now),
  });
}

export function endColabComputeJob(now = Date.now()): ColabQwenStatus {
  getColabQwenStatus();
  inFlightLocalComputeOps = Math.max(0, inFlightLocalComputeOps - 1);
  return emitStatus({
    activeComputeJobs: totalActiveComputeJobs(),
    lastComputeActivityAt: Math.max(currentStatus.lastComputeActivityAt ?? 0, now),
  });
}

export function setRemoteBackgroundJobCount(count: number, now = Date.now()): ColabQwenStatus {
  getColabQwenStatus();
  remoteActiveBackgroundJobs = Math.max(0, Math.round(count));
  return emitStatus({
    activeComputeJobs: totalActiveComputeJobs(),
    ...(remoteActiveBackgroundJobs > 0
      ? { lastComputeActivityAt: Math.max(currentStatus.lastComputeActivityAt ?? 0, now) }
      : {}),
  });
}

export function noteRemoteBackgroundJobStarted(now = Date.now()): ColabQwenStatus {
  getColabQwenStatus();
  remoteActiveBackgroundJobs = Math.max(1, remoteActiveBackgroundJobs + 1);
  return emitStatus({
    activeComputeJobs: totalActiveComputeJobs(),
    lastComputeActivityAt: Math.max(currentStatus.lastComputeActivityAt ?? 0, now),
  });
}

export function syncActiveComputeJobsCount(count: number, now = Date.now()): ColabQwenStatus {
  return setRemoteBackgroundJobCount(count, now);
}

function mainSession(): string {
  return currentStatus.session ?? COLAB_QWEN_SESSION;
}

export function getMainColabSession(): string {
  return mainSession();
}

/** Ana makine için kullanılmayan oturum adı: qwen4, sovra-ai, sovra-ai-2, ... */
export function nextFreeMainSession(used: readonly string[]): string {
  const taken = new Set(used);
  const candidates = [COLAB_QWEN_SESSION, COLAB_ALT_MAIN_SESSION];
  for (let n = 2; n < 50; n += 1) candidates.push(`${COLAB_ALT_MAIN_SESSION}-${n}`);
  return candidates.find((name) => !taken.has(name)) ?? `${COLAB_ALT_MAIN_SESSION}-${Date.now()}`;
}

/**
 * Ana makinede yapay zekâ (sohbet modeli ya da Medya Stüdyosu) çalışıyor ve VRAM kullanıyor mu.
 * Makine çalışma alanına çevrilmeden önce kullanıcıya sorulur.
 */
export function isMainAiInUse(status: ColabQwenStatus = getColabQwenStatus()): boolean {
  if (!status.activeSession) return false;
  return (
    status.aiStatus === 'running' ||
    status.aiStatus === 'starting' ||
    status.serverHealthy ||
    status.mainRole === 'media'
  );
}

/** Medya Stüdyosu'nu (ComfyUI) dosyalarını silmeden durduran betik; VRAM boşalır. */
export function buildMediaStudioStopScript(): string {
  return [
    'if [ -f /content/comfyui.pid ]; then kill "$(cat /content/comfyui.pid)" 2>/dev/null || true; rm -f /content/comfyui.pid; fi',
    'pkill -f "ComfyUI/main.py" 2>/dev/null || true',
    'echo MEDIA_STUDIO_STOPPED',
  ].join('; ');
}

/**
 * Ana makinedeki yapay zekâyı makineyi kapatmadan durdurur (dosyalar silinmez, VRAM boşalır).
 * Makine çalışma alanına çevrilirken kullanılır.
 */
export async function stopMainAiForWork(): Promise<ColabQwenStatus> {
  const status = getColabQwenStatus();
  if (!status.activeSession) return status;
  if (status.aiStatus === 'running' || status.serverHealthy || status.tunnelOpen) {
    await stopColabAiEngine();
  }
  if (status.mainRole === 'media') {
    await runColabSshCommand(mainColabBinary(), mainSession(), [buildMediaStudioStopScript()], {
      timeoutMs: 30_000,
    }).catch(() => undefined);
  }
  return getColabQwenStatus();
}

/**
 * Açık ana makineyi kapatmadan çalışma alanına devreder: makine olduğu gibi açık kalır, ana
 * (yapay zekâ) taraf boşalır ve bir sonraki makinesini başka bir oturum adıyla açar.
 * Yapay zekâ çalışıyorsa ya da makine hazırlanıyorsa devredilmez (null).
 *
 * `avoidSessions`: açık çalışma alanlarının oturum adları; ana tarafın bir sonraki makinesi
 * bunlarla çakışmayan bir adla açılır (daha önce devredilmiş bir makine hâlâ açık olabilir).
 */
export function releaseMainMachineForWork(options: { avoidSessions?: readonly string[] } = {}): {
  account: string | null;
  machine: ColabGpuTier | null;
  session: string;
  hardware: ColabHardwareInfo | null;
  guardActive: boolean;
  startBalance: number | null;
} | null {
  const status = getColabQwenStatus();
  const aiRunning = status.aiStatus === 'running' || status.serverHealthy;
  if (!status.activeSession || aiRunning || isBusyPhase(status.phase)) return null;
  const released = {
    account: status.account,
    machine: status.machine,
    session: mainSession(),
    hardware: status.hardware,
    guardActive: status.vmGuardActive,
    startBalance: status.sessionStartBalance,
  };
  stopLocalTunnel();
  emitStatus({
    session: nextFreeMainSession([released.session, ...(options.avoidSessions ?? [])]),
    phase: 'stopped',
    aiStatus: 'stopped',
    stageLabel: 'Yapay zekâ makinesi kapalı',
    activeSession: false,
    tunnelOpen: false,
    serverHealthy: false,
    hardware: null,
    vmGuardActive: false,
    machine: null,
    sessionStartBalance: null,
    activeComputeJobs: 0,
    lastComputeActivityAt: null,
    lastAiActivityAt: null,
    autoStopNotice: null,
    error: null,
  });
  return released;
}

/**
 * Çalışma alanındaki açık makineyi (kapatmadan) tek/ana makine olarak devralır. Ana tarafta
 * açık bir makine varken devralmaz (false).
 */
export function takeOverMachineAsMain(machine: {
  account: string | null;
  session: string;
  machine: ColabGpuTier | null;
  hardware: ColabHardwareInfo | null;
  guardActive: boolean;
  startBalance: number | null;
}): boolean {
  const status = getColabQwenStatus();
  if (status.activeSession || isBusyPhase(status.phase)) return false;
  const label = machine.machine ? colabMachineDisplayName(machine.machine) : null;
  emitStatus({
    account: machine.account,
    session: machine.session,
    machine: machine.machine,
    hardware: machine.hardware,
    vmGuardActive: machine.guardActive,
    sessionStartBalance: machine.startBalance,
    activeSession: true,
    phase: 'compute_only',
    aiStatus: 'stopped',
    serverHealthy: false,
    tunnelOpen: false,
    stageLabel: `Colab${label ? ` ${label}` : ''} · Saf İşlem Gücü`,
    lastComputeActivityAt: Date.now(),
    error: null,
  });
  return true;
}

/** Ana (AI / ortak) makinenin hesabına ait Colab CLI komutu. */
export function mainColabBinary(): string {
  return resolveColabAccountBinary(currentStatus.account, resolveColabBinary());
}

export function getMainColabAccount(): string {
  return currentStatus.account ?? DEFAULT_COLAB_ACCOUNT_ID;
}

/**
 * Ana makine açılmadan önce hesabı belirler: istenen hesapta bakiye yoksa yedek hesaba geçer.
 * Makine başka bir hesapta açıksa önce onu kapatır.
 */
async function prepareMainAccount(requested?: string | null): Promise<void> {
  const ids = listColabAccountIds();
  const current = getMainColabAccount();
  const wanted = requested && isKnownColabAccount(requested) ? requested : current;
  if (ids.length <= 1 && wanted === DEFAULT_COLAB_ACCOUNT_ID) {
    if (currentStatus.account !== null) emitStatus({ account: null });
    return;
  }
  const accounts = await readAllColabAccounts(resolveColabBinary());
  const pick = pickColabAccount(wanted, accounts);
  if (currentStatus.activeSession && pick.id !== current) {
    emitStatus({
      phase: 'starting_vm',
      stageLabel: `${colabAccountLabel(current)} makinesi kapatılıyor, ${colabAccountLabel(pick.id)} kullanılacak...`,
    });
    const oldBin = mainColabBinary();
    stopLocalTunnel();
    await closeColabSshMaster(oldBin, mainSession()).catch(() => undefined);
    await execFileAsync(oldBin, ['stop', '-s', mainSession()], { timeoutMs: 45_000 }).catch(
      () => undefined
    );
    emitStatus({
      activeSession: false,
      tunnelOpen: false,
      serverHealthy: false,
      hardware: null,
      vmGuardActive: false,
      machine: null,
      sessionStartBalance: null,
      aiStatus: 'stopped',
    });
  }
  emitStatus({
    account: pick.id === DEFAULT_COLAB_ACCOUNT_ID ? null : pick.id,
    // Harcama başka hesabın başlangıç bakiyesiyle hesaplanmasın.
    ...(pick.id !== current ? { sessionStartBalance: null } : {}),
    accounts,
    ...(pick.switchedFrom
      ? {
          autoStopNotice: `${colabAccountLabel(pick.switchedFrom)} bakiyesi bitti; ${colabAccountLabel(pick.id)} kullanılıyor.`,
        }
      : {}),
  });
}

export function resolveColabBinary(env: Record<string, string | undefined> = process.env): string {
  const home = env.HOME || homedir();
  const candidates = [
    env.COLAB_CLI_PATH?.trim(),
    join(home, '.local', 'bin', 'colab'),
    '/opt/homebrew/bin/colab',
    '/usr/local/bin/colab',
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'colab';
}

export function resolveCachedEngineArchive(
  cudaArch: string = '120',
  env: Record<string, string | undefined> = process.env
): string {
  const home = env.HOME || homedir();
  const suffix = cudaArch === '80' ? 'llama-sm80.tar.gz' : 'llama-sm120.tar.gz';
  return join(home, '.local', 'share', 'sovra-colab-qwen4', suffix);
}

export function resolveCachedHereticLora(
  env: Record<string, string | undefined> = process.env
): string {
  const home = env.HOME || homedir();
  return join(
    home,
    '.local',
    'share',
    'sovra-colab-qwen4',
    'Qwen4-35B-A3B-Uncensored-Heretic-v2-LoRA.gguf'
  );
}

export function resolveCachedChatTemplate(
  env: Record<string, string | undefined> = process.env
): string {
  const home = env.HOME || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'qwen4-chat-template.jinja');
}

export function patchQwen4ChatTemplate(template: string): string {
  if (!template.includes(QWEN4_UNEXPECTED_PART_RAISE)) {
    return template;
  }
  return template.replace(QWEN4_UNEXPECTED_PART_RAISE, QWEN4_SAFE_PART_FALLBACK);
}

export function parseColabUsage(output: string): {
  balanceUnits: number | null;
  usageRatePerHour: number | null;
  activeAssignments: number | null;
} {
  const balanceMatch = /Current balance:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(output);
  const rateMatch = /Usage rate:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(output);
  const activeMatch = /Active assignments:\s*([0-9]+)/i.exec(output);
  return {
    balanceUnits: balanceMatch ? Number(balanceMatch[1]) : null,
    usageRatePerHour: rateMatch ? Number(rateMatch[1]) : null,
    activeAssignments: activeMatch ? Number(activeMatch[1]) : null,
  };
}

const STOP_INTENT_RE =
  /^\s*(?:\/colab[-_\s]?kapat|\/stop[-_\s]?colab|(?:colab(?:'?[ıiuü]|ı|i)?\s+)?(?:g4\s+|gpu\s+|qwen\s+)?(?:makine(?:yi|sini)?|sunucu(?:yu|sunu)?|colab(?:'?[ıiuü]|ı|i)?|gpu(?:'?yu)?)\s+(?:kapat|durdur|sonlandır|kapa)(?:\s+(?:lütfen|artık|kanka|şimdi|hadi))?[.!?]*)\s*$/i;

export function isStopMachineIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 90) return false;
  return STOP_INTENT_RE.test(trimmed);
}

const STOP_AI_INTENT_RE =
  /^\s*(?:\/(?:ai|qwen)[-_\s]?(?:durdur|kapat)|\/stop[-_\s]?(?:ai|qwen)|(?:(?:sadece|yalnızca)\s+)?(?:colab(?:'?(?:daki|taki|üzerindeki))?\s+)?(?:(?:sansürsüz\s+)?(?:yapay\s+zek[aâ](?:'?[yıiuü]|yı|yi|y[ıi])?(?:\s+motor(?:u|unu))?|model(?:i|ini)?|ai(?:'?(?:y[ıi]|[ıi]))?(?:\s+motor(?:u|unu))?|qwen(?:\s*4)?(?:'?(?:[ıiuü]|y[ıiuü]))?(?:\s+motor(?:u|unu))?)|sansürsüz(?:ü|u)?)\s+(?:durdur|kapat|sonlandır|kapa)(?:\s+(?:lütfen|artık|kanka|şimdi|hadi|(?:makine|vm)\s+açık\s+kalsın))*[.!?]*)\s*$/i;

export function isStopAiEngineIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 100) return false;
  return STOP_AI_INTENT_RE.test(trimmed);
}

export async function checkLocalQwenServerHealth(timeoutMs = 2000): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${COLAB_QWEN_BASE_URL}/health`, {
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const text = await res.text();
    return text.includes('ok');
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sunucu uzun bir talimatı okurken /health geç cevap verebiliyor; tek kısa denemeyle "çöktü"
 * sanıp bağlantıyı koparmak ve yeniden kurmak çalışan işi yarıda kesiyordu. İkinci, daha
 * sabırlı bir deneme yapılır.
 */
export async function isLocalAiServerResponsive(): Promise<boolean> {
  if (await checkLocalQwenServerHealth(2000)) return true;
  return await checkLocalQwenServerHealth(10_000);
}

export interface LiveColabSlotUsage {
  contextUsed: number;
  contextSize: number;
  isProcessing: boolean;
}

export function parseLiveColabSlotUsage(slots: unknown): LiveColabSlotUsage | null {
  if (!Array.isArray(slots) || slots.length === 0) return null;
  type RawSlot = {
    n_ctx?: number;
    is_processing?: boolean;
    n_prompt_tokens?: number;
    n_prompt_tokens_cache?: number;
    next_token?: Array<{ n_decoded?: number }>;
  };
  const typed = slots as RawSlot[];
  const slot = typed.find((s) => s && s.is_processing) ?? typed[0];
  const contextSize =
    typeof slot?.n_ctx === 'number' && slot.n_ctx > 0 ? Math.round(slot.n_ctx) : 0;
  if (contextSize <= 0) return null;

  const promptTokens = Math.max(
    typeof slot?.n_prompt_tokens === 'number' && slot.n_prompt_tokens > 0
      ? slot.n_prompt_tokens
      : 0,
    typeof slot?.n_prompt_tokens_cache === 'number' && slot.n_prompt_tokens_cache > 0
      ? slot.n_prompt_tokens_cache
      : 0
  );
  const decodedTokens =
    Array.isArray(slot?.next_token) &&
    typeof slot.next_token[0]?.n_decoded === 'number' &&
    slot.next_token[0].n_decoded > 0
      ? slot.next_token[0].n_decoded
      : 0;

  return {
    contextUsed: Math.min(contextSize, Math.max(0, Math.round(promptTokens + decodedTokens))),
    contextSize,
    isProcessing: Boolean(slot?.is_processing),
  };
}

export async function fetchLiveColabSlotUsage(
  timeoutMs = 1800
): Promise<LiveColabSlotUsage | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${COLAB_QWEN_BASE_URL}/slots`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const raw: unknown = await res.json();
    return parseLiveColabSlotUsage(raw);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const COLAB_QWEN_FORWARD_SPEC = `127.0.0.1:${COLAB_QWEN_PORT}:127.0.0.1:${COLAB_QWEN_PORT}`;

function stopLocalTunnel(): void {
  if (muxTunnelActive) {
    muxTunnelActive = false;
    void cancelColabSshForward(mainColabBinary(), mainSession(), COLAB_QWEN_FORWARD_SPEC).catch(
      () => undefined
    );
  }
  if (!tunnelProcess) return;
  const proc = tunnelProcess;
  tunnelProcess = null;
  try {
    proc.kill('SIGTERM');
  } catch {
    // Süreç zaten kapanmış olabilir.
  }
}

function emitTunnelLost(): void {
  if (currentStatus.phase !== 'running') return;
  emitStatus({
    phase: currentStatus.activeSession ? 'compute_only' : 'stopped',
    aiStatus: 'stopped',
    stageLabel: currentStatus.activeSession
      ? 'Colab bağlantısı kesildi (VM açık olabilir)'
      : 'Colab bağlantısı kesildi',
    tunnelOpen: false,
    serverHealthy: false,
  });
}

// Tünel ana SSH bağlantısının içinde yaşar; ana bağlantı düşerse tünel de gider.
subscribeColabSshMasterExit((session) => {
  if (session !== mainSession() || !muxTunnelActive) return;
  muxTunnelActive = false;
  emitTunnelLost();
});

/**
 * Yapay zekâ tünelini paylaşılan ana SSH bağlantısına yönlendirme olarak ekler. Colab aynı
 * anda tek SSH bağlantısına izin verdiği için ayrı bir tünel bağlantısı diğer komutları
 * (motor yükleme, durum kontrolü) koparıyor ya da 429 ile reddediliyordu.
 */
async function openMultiplexedTunnel(colabBin: string): Promise<boolean> {
  const ready = await ensureColabSshMaster(colabBin, mainSession()).catch(() => false);
  if (!ready) return false;
  const forward = await addColabSshForward(colabBin, mainSession(), COLAB_QWEN_FORWARD_SPEC);
  if (!forward.ok) {
    throw new Error(`Colab tüneli açılamadı: ${forward.stderr.trim() || 'yönlendirme reddedildi'}`);
  }
  muxTunnelActive = true;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await checkLocalQwenServerHealth(1500)) return true;
    await new Promise((r) => setTimeout(r, 800));
  }
  stopLocalTunnel();
  throw new Error('Colab tüneli üzerinden yapay zekâ sunucusuna ulaşılamadı.');
}

async function openLocalTunnelAttempt(colabBin: string, force: boolean): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const proc = spawn(
      'ssh',
      [
        ...buildColabSshArgs(
          colabBin,
          mainSession(),
          [
            '-o',
            'ExitOnForwardFailure=yes',
            '-N',
            '-L',
            `127.0.0.1:${COLAB_QWEN_PORT}:127.0.0.1:${COLAB_QWEN_PORT}`,
          ],
          { force }
        ),
        'root@colab',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildColabProcessEnv(),
      }
    );
    tunnelProcess = proc;

    let stderrBuf = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString();
    });

    proc.on('exit', (code) => {
      if (tunnelProcess === proc) {
        tunnelProcess = null;
      }
      if (!settled) {
        settled = true;
        const err = new Error(
          `Colab SSH tüneli kapandı (kod ${code ?? 'null'}): ${stderrBuf.trim()}`
        ) as Error & { sshExitCode?: number; sshStderr?: string };
        err.sshExitCode = code ?? 1;
        err.sshStderr = stderrBuf;
        reject(err);
      } else {
        emitTunnelLost();
      }
    });

    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    const deadline = Date.now() + 30_000;
    const poll = async () => {
      while (!settled && Date.now() < deadline) {
        if (await checkLocalQwenServerHealth(1500)) {
          settled = true;
          resolve();
          return;
        }
        await new Promise((r) => setTimeout(r, 800));
      }
      if (!settled) {
        settled = true;
        stopLocalTunnel();
        const err = new Error(
          `Colab tüneli üzerinden sunucuya ulaşılamadı: ${stderrBuf.trim()}`
        ) as Error & { sshExitCode?: number; sshStderr?: string };
        err.sshExitCode = 1;
        err.sshStderr = stderrBuf;
        reject(err);
      }
    };
    void poll();
  });
}

async function openLocalTunnel(colabBin: string): Promise<void> {
  if (await checkLocalQwenServerHealth(1500)) return;
  stopLocalTunnel();
  if (await openMultiplexedTunnel(colabBin)) return;
  try {
    await openLocalTunnelAttempt(colabBin, false);
  } catch (err) {
    const typed = err as Error & { sshExitCode?: number; sshStderr?: string };
    if (
      typeof typed.sshStderr === 'string' &&
      isRetryableColabSshTransportError({
        code: typed.sshExitCode ?? 1,
        stdout: '',
        stderr: typed.sshStderr,
      })
    ) {
      stopLocalTunnel();
      await openLocalTunnelAttempt(colabBin, true);
      return;
    }
    throw err;
  }
}

async function ensureColabCliAvailable(colabBin: string): Promise<void> {
  if (colabBin !== 'colab') return;
  const check = await execFileAsync('which', ['colab'], { timeoutMs: 5000 });
  if (check.code !== 0) {
    throw new Error(
      'Google Colab CLI kurulu değil. Önce terminalde "uv tool install google-colab-cli" çalıştırın.'
    );
  }
}

export async function ensureColabVmGuardian(options?: {
  touchComputeActivity?: boolean;
  touchAiActivity?: boolean;
}): Promise<boolean> {
  const status = getColabQwenStatus();
  const colabBin = mainColabBinary();
  const ok = await deployColabVmGuardianViaSsh(colabBin, mainSession(), {
    computeIdleTimeoutMinutes: status.computeIdleTimeoutMinutes,
    aiIdleTimeoutMinutes: status.aiIdleTimeoutMinutes,
    touchComputeActivity: options?.touchComputeActivity,
    touchAiActivity: options?.touchAiActivity,
  });
  if (ok !== currentStatus.vmGuardActive) {
    emitStatus({ vmGuardActive: ok });
  }
  return ok;
}

export async function updateColabComputeConfig(
  patch: Partial<ColabComputeConfig>,
  deps?: {
    pushGuardianConfig?: typeof pushColabVmGuardianConfigViaSsh;
  }
): Promise<ColabQwenStatus> {
  const pushGuardianConfig = deps?.pushGuardianConfig ?? pushColabVmGuardianConfigViaSsh;
  const current = getColabQwenStatus();
  const existingConfig = readComputeConfigFromDisk();
  const nextConfig = normalizeComputeConfig(patch, existingConfig);
  writeComputeConfigToDisk(nextConfig);

  const nextStatus = emitStatus({
    autoOffloadEnabled: nextConfig.autoOffloadEnabled,
    offloadMode: nextConfig.offloadMode,
    autoScaleEnabled: nextConfig.autoScaleEnabled ?? true,
    computeIdleTimeoutMinutes: nextConfig.computeIdleTimeoutMinutes,
    aiIdleTimeoutMinutes: nextConfig.aiIdleTimeoutMinutes,
  });

  const idle = {
    computeIdleTimeoutMinutes: nextConfig.computeIdleTimeoutMinutes,
    aiIdleTimeoutMinutes: nextConfig.aiIdleTimeoutMinutes,
  };
  // Açık çalışma alanlarının bekçileri de yeni süreleri hemen kullansın (otomatik yedek makineler
  // 10 dakikalık tavanı asla aşmaz).
  const workPushes = readColabWorkSlots()
    .slots.filter((slot) => slot.active && slot.session !== mainSession())
    .map((slot) => {
      const slotIdle =
        slot.autoScaled === true
          ? {
              ...idle,
              computeIdleTimeoutMinutes: Math.min(
                idle.computeIdleTimeoutMinutes,
                AUTO_SCALE_IDLE_TIMEOUT_MINUTES
              ),
            }
          : idle;
      return pushGuardianConfig(
        resolveColabAccountBinary(slot.account, resolveColabBinary()),
        slot.session,
        slotIdle
      ).catch(() => false);
    });

  if (current.activeSession) {
    const colabBin = mainColabBinary();
    const [pushed] = await Promise.all([
      pushGuardianConfig(colabBin, mainSession(), idle).catch(() => false),
      ...workPushes,
    ]);
    if (pushed && !nextStatus.vmGuardActive) {
      return emitStatus({ vmGuardActive: true });
    }
  } else {
    await Promise.all(workPushes);
  }

  return nextStatus;
}

const MAIN_HARDWARE_PROBE_COOLDOWN_MS = 2_500;
let lastMainHardwareProbeAt = 0;
let inFlightMainHardwareProbe: Promise<ColabHardwareInfo | null> | null = null;

/**
 * Açık ana (yapay zekâ / ortak) makinenin anlık RAM, VRAM ve SSD verilerini mevcut SSH
 * bağlantısı üzerinden okur. Boşta kapanma süresini sıfırlamaz ve zorla SSH yeniden başlatmaz.
 */
export async function refreshColabMainHardware(options?: {
  force?: boolean;
  deps?: {
    inspectHardware?: (colabBin: string, session: string) => Promise<ColabHardwareInfo | null>;
    now?: () => number;
  };
}): Promise<ColabHardwareInfo | null> {
  const status = getColabQwenStatus();
  if (!status.activeSession || isBusyPhase(status.phase) || status.phase === 'stopping') {
    return null;
  }
  const now = options?.deps?.now ?? Date.now;
  if (inFlightMainHardwareProbe) return inFlightMainHardwareProbe;
  if (
    !options?.force &&
    status.hardware?.diskTotalGb !== undefined &&
    status.hardware?.diskTotalGb !== null &&
    now() - lastMainHardwareProbeAt < MAIN_HARDWARE_PROBE_COOLDOWN_MS
  ) {
    return status.hardware;
  }

  const session = mainSession();
  const bin = mainColabBinary();
  const inspect =
    options?.deps?.inspectHardware ??
    ((b: string, s: string) =>
      inspectColabHardwareViaSsh(b, s, { timeoutMs: 8_000, allowForceFallback: false }));

  const task = (async () => {
    const hw = await inspect(bin, session).catch(() => null);
    lastMainHardwareProbeAt = now();
    if (!hw) return getColabQwenStatus().hardware;
    const latest = getColabQwenStatus();
    if (!latest.activeSession || mainSession() !== session) return null;
    emitStatus({ hardware: hw });
    return hw;
  })().finally(() => {
    if (inFlightMainHardwareProbe === task) inFlightMainHardwareProbe = null;
  });
  inFlightMainHardwareProbe = task;
  return task;
}

export async function refreshColabQwenStatus(
  options: RefreshColabStatusOptions = {}
): Promise<ColabQwenStatus> {
  getColabQwenStatus();
  const colabBin = mainColabBinary();
  const checkHealth = options.deps?.checkHealth ?? checkLocalQwenServerHealth;
  const runUsage =
    options.deps?.runUsage ??
    ((bin: string) =>
      execFileAsync(bin, ['usage'], { timeoutMs: 12_000 }).catch(() => ({
        stdout: '',
        stderr: '',
        code: 1,
      })));
  const inspectRemoteActivity =
    options.deps?.inspectRemoteActivity ?? inspectRemoteComputeActivityViaSsh;
  const getNow = options.deps?.now ?? Date.now;

  const readAccounts = options.deps ? null : () => readAllColabAccounts(resolveColabBinary());
  const [healthy, usageRes, accountsInfo] = await Promise.all([
    checkHealth(1500),
    runUsage(colabBin),
    readAccounts ? readAccounts().catch(() => null) : Promise.resolve(null),
  ]);

  const parsed = usageRes.code === 0 ? parseColabUsage(usageRes.stdout) : null;
  let activeSession =
    healthy || (parsed?.activeAssignments !== null && (parsed?.activeAssignments ?? 0) > 0);
  const inProgress = isBusyPhase(currentStatus.phase);
  const gpuShort = currentStatus.hardware?.gpuShort;
  const now = getNow();

  // Açık oturumun makine türünü bir kez öğren (uygulama yeniden açıldıysa ya da elle açıldıysa).
  let machine = activeSession ? currentStatus.machine : null;
  const runSessions =
    options.deps?.runSessions ??
    (options.deps
      ? null
      : (bin: string) =>
          execFileAsync(bin, ['sessions'], { timeoutMs: 12_000 }).catch(() => ({
            stdout: '',
            stderr: '',
            code: 1,
          })));
  // Aynı hesapta ayrı çalışma makinesi açıksa "açık makine var" bilgisi ana makineye ait
  // olmayabilir; ana oturumun gerçekten listede olup olmadığına bak.
  const workOnMainAccount = readColabWorkSlots().slots.some(
    (slot) => slot.active && (slot.account ?? DEFAULT_COLAB_ACCOUNT_ID) === getMainColabAccount()
  );
  if (!healthy && activeSession && workOnMainAccount) {
    if (runSessions) {
      const listed = await runSessions(colabBin);
      activeSession =
        listed.code === 0 ? new RegExp(`\\[${mainSession()}\\]`).test(listed.stdout) : false;
    } else {
      const workCount = readColabWorkSlots().slots.filter(
        (slot) =>
          slot.active && (slot.account ?? DEFAULT_COLAB_ACCOUNT_ID) === getMainColabAccount()
      ).length;
      activeSession = (parsed?.activeAssignments ?? 0) > workCount;
    }
    if (!activeSession) machine = null;
  }
  if (activeSession && machine === null && runSessions) {
    const sessionsRes = await runSessions(colabBin);
    if (sessionsRes.code === 0) {
      machine = parseColabSessionMachine(sessionsRes.stdout, mainSession());
    }
  }
  // Hem ana makineden hem tüm açık çalışma alanlarından gerçek Google saatlik tüketimlerini öğren.
  const activeWorkSlots = readColabWorkSlots().slots.filter((slot) => slot.active);
  const mainAccountId = getMainColabAccount();
  const rateObservations: ColabAccountRateObservation[] = [];
  if (accountsInfo && accountsInfo.length > 0) {
    for (const acc of accountsInfo) {
      const machines: ColabGpuTier[] = [];
      if (activeSession && machine && acc.id === mainAccountId) {
        machines.push(machine);
      }
      for (const slot of activeWorkSlots) {
        if ((slot.account ?? DEFAULT_COLAB_ACCOUNT_ID) === acc.id && slot.machine) {
          machines.push(slot.machine);
        }
      }
      if (machines.length > 0) {
        rateObservations.push({
          activeAssignments: acc.activeAssignments,
          usageRatePerHour: acc.usageRatePerHour,
          machines,
        });
      }
    }
  } else if (parsed) {
    const machines: ColabGpuTier[] = [];
    if (activeSession && machine) machines.push(machine);
    for (const slot of activeWorkSlots) {
      if ((slot.account ?? DEFAULT_COLAB_ACCOUNT_ID) === mainAccountId && slot.machine) {
        machines.push(slot.machine);
      }
    }
    if (machines.length > 0) {
      rateObservations.push({
        activeAssignments: parsed.activeAssignments,
        usageRatePerHour: parsed.usageRatePerHour,
        machines,
      });
    }
  }
  const learnedRates =
    rateObservations.length > 0 ? recordColabMachineRates(rateObservations, { emit: false }) : null;
  const freshBalance = parsed?.balanceUnits ?? null;
  const sessionStartBalance = activeSession
    ? (currentStatus.sessionStartBalance ?? freshBalance ?? currentStatus.balanceUnits)
    : null;

  let remoteActivity: RemoteComputeActivity | null = null;
  if (activeSession && !options.skipRemoteActivityProbe) {
    remoteActivity = await inspectRemoteActivity(colabBin, mainSession(), 12_000).catch(() => null);
    if (remoteActivity !== null) {
      remoteActiveBackgroundJobs = Math.max(0, Math.round(remoteActivity.activeJobs));
    }
  } else if (!activeSession) {
    remoteActiveBackgroundJobs = 0;
  }

  const mergedLastComputeActivityAt = activeSession
    ? Math.max(
        currentStatus.lastComputeActivityAt ?? 0,
        remoteActivity?.lastActivityAt ?? 0,
        remoteActiveBackgroundJobs > 0 ? now : 0
      ) || now
    : null;

  return emitStatus({
    balanceUnits: parsed?.balanceUnits ?? currentStatus.balanceUnits,
    usageRatePerHour: parsed?.usageRatePerHour ?? currentStatus.usageRatePerHour,
    activeSession,
    machine,
    sessionStartBalance,
    ...(accountsInfo ? { accounts: accountsInfo } : {}),
    ...(learnedRates ? { measuredRatesPerHour: learnedRates } : {}),
    tunnelOpen: Boolean(tunnelProcess) || muxTunnelActive || healthy,
    serverHealthy: healthy,
    activeComputeJobs: activeSession ? totalActiveComputeJobs() : 0,
    ...(activeSession && mergedLastComputeActivityAt !== null
      ? { lastComputeActivityAt: mergedLastComputeActivityAt }
      : {}),
    ...(inProgress
      ? {}
      : healthy
        ? {
            phase: 'running',
            aiStatus: 'running',
            stageLabel:
              currentStatus.stageLabel && currentStatus.phase === 'running'
                ? currentStatus.stageLabel
                : `Colab${gpuShort ? ` ${gpuShort}` : ''} · ${familyVariantLabel(currentStatus.family, currentStatus.variant)}`,
            lastComputeActivityAt: mergedLastComputeActivityAt ?? now,
            lastAiActivityAt: currentStatus.lastAiActivityAt ?? now,
            error: null,
          }
        : activeSession
          ? {
              phase: 'compute_only',
              aiStatus: 'stopped',
              stageLabel:
                currentStatus.phase === 'compute_only' && currentStatus.stageLabel
                  ? currentStatus.stageLabel
                  : `Colab${gpuShort ? ` ${gpuShort}` : ''} · Saf İşlem Gücü`,
              lastComputeActivityAt: mergedLastComputeActivityAt ?? now,
              error: null,
            }
          : {
              phase: 'stopped',
              aiStatus: 'stopped',
              stageLabel: 'Colab makinesi kapalı',
              hardware: null,
              vmGuardActive: false,
              activeComputeJobs: 0,
              lastComputeActivityAt: null,
              lastAiActivityAt: null,
              error: null,
            }),
  });
}

type ProvisionNotify = (patch: Partial<ColabQwenStatus>) => ColabQwenStatus;

/** DeepSeek V4.1 için derlenmiş güncel llama.cpp motorunun (deepseek41 + Engram) Mac'teki önbelleği. */
export function resolveCachedDeepSeekEngineArchive(
  env: Record<string, string | undefined> = process.env
): string {
  const home = env.HOME || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'llama-ds4-sm120.tar.gz');
}

/** DeepSeek modelini G4'e indiren (ve gerekirse sürüm gövdesini değiştiren) betiği üretir. */
export function buildDeepSeekDownloadScript(
  spec: DeepSeekSpec,
  variant: ColabQwenVariant
): { script: string; firstShard: string } {
  const quantDir = `${spec.remoteDir}/${spec.quantDir}`;
  const pad = (n: number) => String(n).padStart(5, '0');
  const total = pad(spec.shardCount);
  const shardName = (n: number) => `${spec.shardPrefix}-${pad(n)}-of-${total}.gguf`;
  const bodyShards = spec.engramFile ? spec.shardCount - 1 : spec.shardCount;
  const firstShard = `${quantDir}/${shardName(1)}`;
  const usesLora = Boolean(spec.loraRepo && spec.loraFile);
  const targetRepo =
    variant === 'uncensored' && spec.uncensoredRepo ? spec.uncensoredRepo : spec.repo;
  const otherDirs = [
    ...DEEPSEEK_SPECS.filter((other) => other.family !== spec.family).map((o) => o.remoteDir),
    QWEN_BASE_DIR,
    QWEN_LORA_DIR,
  ].join(' ');
  const patterns = [
    `${spec.quantDir}/*`,
    ...(spec.engramFile ? ['*Engram*'] : []),
    ...(spec.mmprojFile ? ['mmproj-*'] : []),
  ];
  const presentCheck = [
    ...Array.from({ length: bodyShards }, (_, i) => `[ -s ${quantDir}/${shardName(i + 1)} ]`),
    ...(spec.engramFile ? [`[ -s ${spec.remoteDir}/${spec.engramFile} ]`] : []),
    ...(spec.mmprojFile ? [`[ -s ${spec.remoteDir}/${spec.mmprojFile} ]`] : []),
  ].join(' && ');

  if (!usesLora) {
    // Orijinal ve Sansürsüz ayrı depolarda: ortak Engram parçası (ör. 3/7, 103 GB) ile görsel
    // modülü korunur, yalnız gövde parçaları (~113 GB) silinip hedef sürümden indirilir.
    const removableShards = Array.from({ length: spec.shardCount }, (_, i) => i + 1)
      .filter((n) => n !== spec.engramShardIndex)
      .map((n) => `${quantDir}/${shardName(n)}`)
      .join(' ');
    const engramShardName = spec.engramShardIndex ? shardName(spec.engramShardIndex) : null;
    const engramShardPath = engramShardName ? `${quantDir}/${engramShardName}` : null;
    const script = `set -e
# Başka model seçildi: önceki modelin dosyaları silinir (gerektiğinde yeniden iner).
rm -rf ${otherDirs}
mkdir -p ${quantDir}
CURRENT_VARIANT=$(cat ${spec.remoteDir}/.variant 2>/dev/null || cat ${spec.remoteDir}/.variant-pending 2>/dev/null || true)
if [ -n "$CURRENT_VARIANT" ] && [ "$CURRENT_VARIANT" != "${variant}" ]; then
  pkill -x llama-server || true
  sleep 1
  rm -f ${spec.remoteDir}/.variant ${spec.remoteDir}/.variant-pending ${removableShards}
  rm -rf ${spec.remoteDir}/.cache /root/.cache/huggingface
fi
if [ "$(cat ${spec.remoteDir}/.variant 2>/dev/null || true)" != "${variant}" ] || ! { ${presentCheck}; }; then
  pkill -x llama-server || true
  sleep 1
  printf '%s\\n' "${variant}" > ${spec.remoteDir}/.variant-pending
  rm -rf ${spec.remoteDir}/.cache /root/.cache/huggingface
  export HF_XET_HIGH_PERFORMANCE=1
  export HF_XET_CHUNK_CACHE_SIZE_BYTES=1073741824
  pip install -q -U huggingface_hub hf_xet >/dev/null 2>&1 || true
  python3 - <<'PY'
import os
from huggingface_hub import snapshot_download
ignore = []
${engramShardPath ? `if os.path.isfile(${JSON.stringify(engramShardPath)}) and os.path.getsize(${JSON.stringify(engramShardPath)}) > 100 * 1024**3:\n    ignore.append(${JSON.stringify(`*${engramShardName}`)})\n` : ''}${spec.mmprojFile ? `mmproj_path = ${JSON.stringify(`${spec.remoteDir}/${spec.mmprojFile}`)}\nif os.path.isfile(mmproj_path) and os.path.getsize(mmproj_path) > 500 * 1024**2:\n    ignore.append("mmproj-*")\n` : ''}snapshot_download(${JSON.stringify(targetRepo)}, allow_patterns=${JSON.stringify(patterns)}, ignore_patterns=ignore or None, local_dir=${JSON.stringify(spec.remoteDir)})
PY
  rm -rf ${spec.remoteDir}/.cache /root/.cache/huggingface
fi
printf '%s\\n' "${variant}" > ${spec.remoteDir}/.variant
rm -f ${spec.remoteDir}/.variant-pending
ls ${firstShard}
`;
    return { script, firstShard };
  }

  const loraDownloadBlock = spec.loraPeftSource
    ? `if [ ! -f ${spec.remoteDir}/${spec.loraFile} ]; then
  pip install -q -U huggingface_hub gguf safetensors >/dev/null 2>&1 || true
  python3 - <<'PY'
import numpy as np, gguf
from huggingface_hub import hf_hub_download
from safetensors import safe_open
src = hf_hub_download(${JSON.stringify(spec.loraRepo)}, ${JSON.stringify(spec.loraPeftSource.file)}, local_dir="/tmp/ds-lora-src")
w = gguf.GGUFWriter(${JSON.stringify(`${spec.remoteDir}/${spec.loraFile}`)}, arch="deepseek41")
w.add_type(gguf.GGUFType.ADAPTER)
w.add_string("adapter.type", "lora")
w.add_float32("adapter.lora.alpha", ${spec.loraPeftSource.alpha})
with safe_open(src, framework="numpy") as f:
    for k in sorted(f.keys()):
        parts = k.split(".")
        layer = parts[3]
        side = "lora_a" if parts[6] == "lora_A" else "lora_b"
        arr = np.ascontiguousarray(f.get_tensor(k), dtype=np.float32)
        w.add_tensor(f"blk.{layer}.attn_output_b.weight.{side}", arr)
w.write_header_to_file()
w.write_kv_data_to_file()
w.write_tensors_to_file()
w.close()
PY
  rm -rf /tmp/ds-lora-src
fi`
    : `if [ ! -f ${spec.remoteDir}/${spec.loraFile} ]; then
  python3 - <<'PY'
from huggingface_hub import hf_hub_download
hf_hub_download("${spec.loraRepo}", "${spec.loraFile}", local_dir="${spec.remoteDir}")
PY
fi`;

  const script = `set -e
# Başka model seçildi: önceki modelin dosyaları silinir (gerektiğinde yeniden iner).
rm -rf ${otherDirs}
mkdir -p ${quantDir}
# Eski sıkıştırma klasörü kaldıysa (ör. IQ1_M -> IQ2_XXS-Engram-Q3_K) diski boşalt.
for d in ${spec.remoteDir}/*/; do
  [ -d "$d" ] || continue
  base=$(basename "$d")
  if [ "$base" != "${spec.quantDir}" ]; then
    pkill -x llama-server || true
    rm -rf "$d"
  fi
done
if ! { ${presentCheck}; }; then
  rm -rf ${spec.remoteDir}/.cache /root/.cache/huggingface
  export HF_XET_HIGH_PERFORMANCE=1
  export HF_XET_CHUNK_CACHE_SIZE_BYTES=1073741824
  pip install -q -U huggingface_hub hf_xet >/dev/null 2>&1 || true
  python3 - <<'PY'
from huggingface_hub import snapshot_download
snapshot_download("${targetRepo}", allow_patterns=${JSON.stringify(patterns)}, local_dir="${spec.remoteDir}")
PY
  rm -rf ${spec.remoteDir}/.cache /root/.cache/huggingface
fi
${spec.engramFile ? `# Engram dosyası gövdenin son parçasıdır; llama.cpp diğer parçaları aynı klasörden açar.\nln -sf ../${spec.engramFile} ${quantDir}/${shardName(spec.shardCount)}\n` : ''}# Yama küçüktür ve her zaman iner: Orijinal/Sansürsüz geçişi yeniden yükleme olmadan yapılır.
${loraDownloadBlock}
ls ${firstShard}
`;
  return { script, firstShard };
}

/** DeepSeek sunucusunu (ve varsa Engram RAM ısıtmasını) başlatan betiği üretir. */
export function buildDeepSeekLaunchScript(
  spec: DeepSeekSpec,
  variant: ColabQwenVariant,
  firstShard: string
): string {
  const quantDir = `${spec.remoteDir}/${spec.quantDir}`;
  const pad = (n: number) => String(n).padStart(5, '0');
  const total = pad(spec.shardCount);
  const shardName = (n: number) => `${spec.shardPrefix}-${pad(n)}-of-${total}.gguf`;
  const usesLora = Boolean(spec.loraRepo && spec.loraFile);
  const effectiveAlias = usesLora ? spec.serverAlias : `${spec.serverAlias}-${variant}`;
  const loraScale = variant === 'uncensored' ? '1.0' : '0.0';
  const baseUrl = `http://127.0.0.1:${COLAB_QWEN_PORT}`;
  const engramPath = spec.engramFile
    ? `${spec.remoteDir}/${spec.engramFile}`
    : spec.engramShardIndex
      ? `${quantDir}/${shardName(spec.engramShardIndex)}`
      : null;

  // V4.1'in Engram tabloları her token için okunur; tamamı bellekte değilse okuma saniyede
  // ~60 tokena düşüyor. Gövde ekran kartında olduğu için onun disk önbelleği bırakılır ve
  // Engram baştan sona okunarak belleğe alınır.
  // Süslü parantez şart: `a || b &` tüm listeyi arkaplana atar ve o alt kabuk SSH oturumunun
  // çıktısını tuttuğu için başlatma komutu ısıtma bitene kadar (~5 dk) dönmüyordu; tünel de
  // ancak o zaman açıldığından model hazırken sohbetler 502 alıyordu.
  const preheat = engramPath
    ? `cat > /content/ds41-preheat.sh <<'PREHEAT'
python3 - <<'PY'
import glob, os
engram_real = os.path.realpath(${JSON.stringify(engramPath)})
for f in glob.glob("${quantDir}/${spec.shardPrefix}-*.gguf") + glob.glob("${spec.remoteDir}/mmproj-*.gguf"):
    if os.path.islink(f) or os.path.realpath(f) == engram_real:
        continue
    try:
        fd = os.open(f, os.O_RDONLY); os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED); os.close(fd)
    except OSError:
        pass
PY
dd if=${engramPath} of=/dev/null bs=64M 2>&1 | tail -1
PREHEAT
pgrep -f ds41-preheat.sh >/dev/null || { nohup bash /content/ds41-preheat.sh > /content/ds41-preheat.log 2>&1 < /dev/null & }`
    : ':';
  const loraFlags = usesLora
    ? `--lora ${spec.remoteDir}/${spec.loraFile} --lora-init-without-apply`
    : '';
  const extraFlags = [
    loraFlags,
    spec.mmprojFile ? `--mmproj ${spec.remoteDir}/${spec.mmprojFile}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const cacheRamMb = usesLora ? 16384 : 8192;
  const setEditionBlock = usesLora
    ? `set_edition() {
  N=$(curl -sf ${baseUrl}/lora-adapters 2>/dev/null | python3 -c 'import sys,json; print(len(json.load(sys.stdin)))' 2>/dev/null || echo 0)
  if [ "$N" -gt 0 ]; then
    curl -sf -X POST ${baseUrl}/lora-adapters -H 'content-type: application/json' -d '[{"id":0,"scale":${loraScale}}]' >/dev/null && echo EDITION_SET
  fi
  echo "LORA_COUNT:$N"
}`
    : `set_edition() { :; }`;

  return `${setEditionBlock}
if curl -sf ${baseUrl}/v1/models 2>/dev/null | grep -q '"${effectiveAlias}"'; then
  # Aynı model ve sürüm zaten çalışıyor: asla yeniden başlatma (uzun bir işi yarıda keser).
  set_edition >/dev/null 2>&1 || true
${preheat}
  echo READY; exit 0
fi
pkill -x llama-server || true
sleep 2
nohup ${DS4_ENGINE_DIR}/build/bin/llama-server \\
  -m ${firstShard} \\
  ${extraFlags ? `${extraFlags} \\\n  ` : ''}--fit on -fa on -b 4096 -ub 4096 \\
  --cache-ram ${cacheRamMb} \\
  -c ${COLAB_DS4_CONTEXT_WINDOW} \\
  -np 1 \\
  --no-reasoning-preserve \\
  --reasoning-budget 768 \\
  --reasoning-budget-message "I have thought enough; now I will answer directly." \\
  --host 127.0.0.1 --port ${COLAB_QWEN_PORT} \\
  --alias ${effectiveAlias} \\
  --jinja \\
  > /content/llama-server.log 2>&1 < /dev/null &
for i in $(seq 1 360); do
  if curl -sf ${baseUrl}/health | grep -q ok; then
    set_edition
${preheat}
    echo READY; exit 0
  fi
  if ! pgrep -x llama-server >/dev/null; then tail -n 30 /content/llama-server.log; exit 1; fi
  sleep 3
done
echo SERVER_START_TIMEOUT
exit 1
`;
}

/**
 * Seçilen DeepSeek modelini (V4, V4.1 Coder ya da V4.1 1214) hazırlayıp sunucuyu başlatır.
 * Başka bir model seçildiğinde önceki modelin dosyaları silinir; disk iki büyük modeli birden
 * tutmaz. Yalnız G4'te çalışır.
 */
async function launchDeepSeekOnColab(
  colabBin: string,
  family: ColabAiFamily,
  variant: ColabQwenVariant,
  notify: ProvisionNotify,
  checkCancelled: () => void
): Promise<string> {
  const spec = deepSeekSpec(family) ?? DS41_SPEC;
  const usesLora = Boolean(spec.loraRepo && spec.loraFile);
  notify({
    phase: 'uploading_engine',
    aiStatus: 'starting',
    autoStopNotice: null,
    stageLabel: 'DeepSeek motoru kontrol ediliyor...',
    activeSession: true,
  });
  const probe = await runColabSshCommand(
    colabBin,
    mainSession(),
    [
      `VRAM=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -n1 | tr -d " "); RAM=$(free -g | awk '/^Mem:/ {print $2}'); GPU=$(nvidia-smi --query-gpu=name --format=csv,noheader | head -n1); echo "VRAM:$VRAM RAM:$RAM GPU:$GPU"; test -x ${DS4_ENGINE_DIR}/build/bin/llama-server && echo ENGINE_OK`,
    ],
    { timeoutMs: 30_000 }
  );
  const vramMb = Number(/VRAM:(\d+)/.exec(probe.stdout)?.[1] ?? 0);
  const ramGb = Number(/RAM:(\d+)/.exec(probe.stdout)?.[1] ?? 0);
  const gpuName = (/GPU:([^\n]+)/.exec(probe.stdout)?.[1] ?? '').trim();
  if (vramMb < DS4_MIN_VRAM_MB || ramGb < DS4_MIN_RAM_GB) {
    throw new Error(
      `${spec.label} yalnız G4 makinesinde çalışır (96 GB ekran belleği ve yaklaşık 177 GB RAM gerekir). Yapay zekâ makinesi olarak G4 seçin.`
    );
  }

  if (!probe.stdout.includes('ENGINE_OK')) {
    const cached = resolveCachedDeepSeekEngineArchive();
    if (existsSync(cached)) {
      notify({ phase: 'uploading_engine', stageLabel: 'DeepSeek motoru yükleniyor...' });
      const up = await streamLocalFileOverSsh(
        colabBin,
        mainSession(),
        cached,
        `mkdir -p ${DS4_ENGINE_DIR}/build/bin && tar -xzf - -C ${DS4_ENGINE_DIR}/build/bin`,
        300_000
      );
      if (up.code !== 0) {
        throw new Error(`DeepSeek motoru yüklenemedi: ${(up.stderr || up.stdout).trim()}`);
      }
    } else {
      notify({
        phase: 'uploading_engine',
        stageLabel: 'DeepSeek motoru bu makinede derleniyor (~4 dk)...',
      });
      const build = await runColabSshCommand(colabBin, mainSession(), ['bash'], {
        timeoutMs: 1_200_000,
        input: `set -e
cd /content
rm -rf ${DS4_ENGINE_DIR}
git clone --depth 1 https://github.com/ggml-org/llama.cpp.git ${DS4_ENGINE_DIR} >/dev/null 2>&1
cd ${DS4_ENGINE_DIR}
cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=120 -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_CURL=OFF >/dev/null
cmake --build build --config Release --target llama-server -j $(nproc) >/dev/null
test -x build/bin/llama-server && echo BUILD_OK
`,
      });
      if (build.code !== 0 || !build.stdout.includes('BUILD_OK')) {
        throw new Error(
          `DeepSeek motoru derlenemedi: ${(build.stderr || build.stdout).slice(-400)}`
        );
      }
    }
  }
  checkCancelled();

  const { script: downloadScript, firstShard } = buildDeepSeekDownloadScript(spec, variant);

  notify({
    phase: 'downloading_model',
    aiStatus: 'starting',
    stageLabel: `${familyVariantLabel(spec.family, variant)} hazırlanıyor (gerekirse ${spec.sizeLabel} iner, ~${spec.downloadMinutes} dk)...`,
  });
  const download = await runColabSshCommand(colabBin, mainSession(), ['bash'], {
    timeoutMs: 2_400_000,
    input: downloadScript,
  });
  if (download.code !== 0 || !download.stdout.includes(firstShard)) {
    throw new Error(
      `${spec.label} indirilemedi: ${(download.stderr || download.stdout).slice(-400)}`
    );
  }
  checkCancelled();

  notify({
    phase: 'starting_server',
    aiStatus: 'starting',
    stageLabel: `${familyVariantLabel(spec.family, variant)} hazırlanıyor (ilk yükleme ~${spec.loadMinutes} dk${usesLora ? ', sürüm geçişi anında' : ''})...`,
  });
  const launchScript = buildDeepSeekLaunchScript(spec, variant, firstShard);
  const launch = await runColabSshCommand(colabBin, mainSession(), ['bash'], {
    timeoutMs: 1_200_000,
    input: launchScript,
  });
  if (launch.code !== 0 || !launch.stdout.includes('READY')) {
    throw new Error(
      `${spec.label} sunucusu başlatılamadı: ${(launch.stderr || launch.stdout).slice(-500)}`
    );
  }
  checkCancelled();
  return deriveGpuShort(gpuName) ?? 'G4';
}

/** Qwen 4 motorunu ve modelini hazırlayıp sunucuyu başlatır; ekran kartı kısa adını döner. */
async function launchQwenOnColab(
  colabBin: string,
  variant: ColabQwenVariant,
  variantLabel: string,
  notify: ProvisionNotify,
  checkCancelled: () => void
): Promise<string> {
  notify({
    phase: 'uploading_engine',
    aiStatus: 'starting',
    autoStopNotice: null,
    stageLabel: 'Hazır derlenmiş hız motoru kontrol ediliyor...',
    activeSession: true,
  });

  const checkBin = await runColabSshCommand(
    colabBin,
    mainSession(),
    [
      'CAP=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | head -n1 | tr -d " ."); VRAM=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -n1 | tr -d " "); GPU=$(nvidia-smi --query-gpu=name --format=csv,noheader | head -n1); echo "CAP:$CAP VRAM:$VRAM GPU:$GPU"; test -x /content/llama.cpp/build/bin/llama-server && echo OK',
    ],
    { timeoutMs: 30_000 }
  );
  const capMatch = /CAP:(\d+)/.exec(checkBin.stdout);
  const vramMatch = /VRAM:(\d+)/.exec(checkBin.stdout);
  const gpuName = (/GPU:([^\n]+)/.exec(checkBin.stdout)?.[1] ?? '').trim();
  const cudaArch = capMatch ? capMatch[1] : '120';
  const vramMb = vramMatch ? Number(vramMatch[1]) : 96_000;
  const useCompactQuant = vramMb < 55_000;
  const modelFiles = useCompactQuant ? COLAB_QWEN_MODEL_FILES_Q5 : COLAB_QWEN_MODEL_FILES_Q8;
  const gpuShort = deriveGpuShort(gpuName) ?? 'GPU';

  if (!checkBin.stdout.includes('OK')) {
    const cachedArchive = resolveCachedEngineArchive(cudaArch);
    if ((cudaArch === '120' || cudaArch === '80') && existsSync(cachedArchive)) {
      const upRes = await streamLocalFileOverSsh(
        colabBin,
        mainSession(),
        cachedArchive,
        'mkdir -p /content/llama.cpp/build && tar -xzf - -C /content/llama.cpp/build',
        180_000
      );
      if (upRes.code !== 0) {
        throw new Error(`Hazır motor yüklenemedi: ${(upRes.stderr || upRes.stdout).trim()}`);
      }
    } else {
      notify({
        phase: 'uploading_engine',
        aiStatus: 'starting',
        stageLabel: 'Motor bu ekran kartına özel derleniyor (~2 dk)...',
      });
      const buildScript = `
set -e
cd /content
if [ ! -d llama.cpp ]; then git clone --depth 1 https://github.com/ggml-org/llama.cpp.git; fi
cd llama.cpp
cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=${cudaArch} -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF
cmake --build build --config Release --target llama-server -j $(nproc)
`;
      const buildRes = await runColabSshCommand(colabBin, mainSession(), ['bash'], {
        timeoutMs: 900_000,
        input: buildScript,
      });
      if (buildRes.code !== 0) {
        throw new Error(`Motor derlenemedi: ${(buildRes.stderr || buildRes.stdout).slice(-500)}`);
      }
    }
  }
  checkCancelled();

  notify({
    phase: 'downloading_model',
    aiStatus: 'starting',
    stageLabel:
      variant === 'uncensored'
        ? 'Orijinal Qwen 4 + Heretic v2 zekâ korumalı yama hazırlanıyor...'
        : 'Orijinal tam güç Qwen 4 35B modeli hazırlanıyor...',
  });

  const baseDir = QWEN_BASE_DIR;
  const loraDir = QWEN_LORA_DIR;
  const remoteLoraPath = `${loraDir}/${COLAB_QWEN_LORA_FILE}`;
  const downloadScript = `
set -e
mkdir -p ${baseDir} ${loraDir}/lora
export HF_XET_HIGH_PERFORMANCE=1
NEED_BASE=0
for f in "${modelFiles[0]}" "${modelFiles[1]}" "${modelFiles[2]}"; do
  if [ ! -f "${baseDir}/$f" ]; then NEED_BASE=1; fi
done
# Başka model seçildi: önceki modelin (DeepSeek) dosyaları silinir, gerekirse yeniden iner.
rm -rf ${DEEPSEEK_SPECS.map((spec) => spec.remoteDir).join(' ')}
if [ "$NEED_BASE" = "1" ]; then
  pip install -q -U huggingface_hub 2>/dev/null || true
  python3 - << 'PY'
from huggingface_hub import hf_hub_download
for f in ${JSON.stringify(modelFiles)}:
    hf_hub_download(repo_id="${COLAB_QWEN_BASE_REPO}", filename=f, local_dir="${baseDir}")
PY
fi
if [ "${variant}" = "uncensored" ] && [ ! -f "${remoteLoraPath}" ]; then
  pip install -q -U huggingface_hub 2>/dev/null || true
  python3 - << 'PY' || echo "LORA_HF_FAILED"
from huggingface_hub import hf_hub_download
hf_hub_download(repo_id="${COLAB_QWEN_LORA_REPO}", filename="${COLAB_QWEN_LORA_FILE}", local_dir="${loraDir}")
PY
fi
if [ "${variant}" = "uncensored" ] && [ -f "${remoteLoraPath}" ]; then
  echo "LORA_PRESENT"
fi
`;

  const dlRes = await runColabSshCommand(colabBin, mainSession(), ['bash'], {
    timeoutMs: 600_000,
    input: downloadScript,
  });
  if (dlRes.code !== 0) {
    throw new Error(`Model indirilemedi: ${(dlRes.stderr || dlRes.stdout).slice(-500)}`);
  }

  // Sansürsüz yama Hugging Face'ten inemediyse Mac'teki yerel yedekten otomatik yükle.
  if (variant === 'uncensored' && !dlRes.stdout.includes('LORA_PRESENT')) {
    const localLora = resolveCachedHereticLora();
    if (!existsSync(localLora)) {
      throw new Error(
        'Sansürsüz Heretic v2 yaması ne Hugging Face üzerinden ne de yerel yedekten bulunamadı.'
      );
    }
    notify({
      phase: 'downloading_model',
      aiStatus: 'starting',
      stageLabel: 'Sansürsüz Heretic v2 yaması Mac yedeğinden yükleniyor...',
    });
    const upLora = await streamLocalFileOverSsh(
      colabBin,
      mainSession(),
      localLora,
      `mkdir -p ${loraDir}/lora && cat > ${remoteLoraPath}`,
      240_000
    );
    if (upLora.code !== 0) {
      throw new Error(
        `Yerel Heretic v2 yaması yüklenemedi: ${(upLora.stderr || upLora.stdout).trim()}`
      );
    }
  }
  checkCancelled();

  // Claude Code tool_reference bloklarında 500 hatasını önleyen uyumlu Qwen 4 sohbet şablonunu yükle.
  const localTemplate = resolveCachedChatTemplate();
  if (existsSync(localTemplate)) {
    const tplRes = await streamLocalFileOverSsh(
      colabBin,
      mainSession(),
      localTemplate,
      `mkdir -p /content/models && cat > ${COLAB_QWEN_REMOTE_TEMPLATE_PATH}`,
      45_000
    );
    if (tplRes.code !== 0) {
      // Şablon yüklenemezse uzak sunucu başlangıçta kendini otomatik yamayacak.
    }
  }
  checkCancelled();

  notify({
    phase: 'starting_server',
    aiStatus: 'starting',
    stageLabel: `Qwen 4 (${variantLabel}) ekran kartına yükleniyor (~10 sn)...`,
  });

  const loraFlag = variant === 'uncensored' ? `--lora ${loraDir}/${COLAB_QWEN_LORA_FILE}` : '';
  const aliasId =
    variant === 'uncensored' ? COLAB_QWEN_UNCENSORED_MODEL_ID : COLAB_QWEN_ORIGINAL_MODEL_ID;
  const launchScript = `
set -e
start_llama_server() {
  local tpl_flag=""
  if [ -s "${COLAB_QWEN_REMOTE_TEMPLATE_PATH}" ]; then
    tpl_flag="--chat-template-file ${COLAB_QWEN_REMOTE_TEMPLATE_PATH}"
  fi
  pkill -x llama-server || true
  sleep 1
  nohup /content/llama.cpp/build/bin/llama-server \
    -m ${baseDir}/${modelFiles[0]} \
    --mmproj ${baseDir}/${modelFiles[2]} \
    ${loraFlag} \
    $tpl_flag \
    -ngl 999 \
    -fa on \
    -ctk q8_0 -ctv q8_0 \
    -c ${useCompactQuant ? 131072 : 262144} \
    -np 1 \
    --host 127.0.0.1 --port ${COLAB_QWEN_PORT} \
    --alias ${aliasId} \
    --jinja \
    > /content/llama-server.log 2>&1 < /dev/null &

  for i in $(seq 1 60); do
    if curl -sf http://127.0.0.1:${COLAB_QWEN_PORT}/health | grep -q ok; then
      return 0
    fi
    if ! pgrep -x llama-server >/dev/null; then
      tail -n 30 /content/llama-server.log
      return 1
    fi
    sleep 2
  done
  echo "SERVER_START_TIMEOUT"
  return 1
}

start_llama_server

# Yerel şablon yedeği yoksa sunucunun kendi GGUF şablonunu tool_reference uyumlu yamala ve yenile.
if [ ! -s "${COLAB_QWEN_REMOTE_TEMPLATE_PATH}" ]; then
  python3 - << 'PYPATCH'
import json, urllib.request
data = json.loads(urllib.request.urlopen("http://127.0.0.1:${COLAB_QWEN_PORT}/props", timeout=10).read().decode("utf-8"))
tpl = data.get("chat_template", "")
old = ${JSON.stringify(QWEN4_UNEXPECTED_PART_RAISE)}
new = ${JSON.stringify(QWEN4_SAFE_PART_FALLBACK)}
if old in tpl:
    open("${COLAB_QWEN_REMOTE_TEMPLATE_PATH}", "w").write(tpl.replace(old, new, 1))
PYPATCH
  if [ -s "${COLAB_QWEN_REMOTE_TEMPLATE_PATH}" ]; then
    start_llama_server
  fi
fi

echo "READY"
`;

  const launchRes = await runColabSshCommand(colabBin, mainSession(), ['bash'], {
    timeoutMs: 180_000,
    input: launchScript,
  });
  if (launchRes.code !== 0) {
    throw new Error(
      `Qwen 4 sunucusu başlatılamadı: ${(launchRes.stderr || launchRes.stdout).slice(-500)}`
    );
  }
  checkCancelled();

  return gpuShort;
}

async function runProvisionSequence(
  variant: ColabQwenVariant,
  onProgress?: StatusListener,
  preferredGpu?: ColabGpuTier,
  requestedAccount?: string,
  family: ColabAiFamily = 'qwen'
): Promise<ColabQwenStatus> {
  cancelRequested = false;
  await prepareMainAccount(requestedAccount);
  const variantLabel = familyVariantLabel(family, variant);
  const notify = (patch: Partial<ColabQwenStatus>) => {
    const next = emitStatus({ variant, family, ...patch });
    onProgress?.(next);
    return next;
  };
  const checkCancelled = () => {
    if (cancelRequested) {
      throw new Error('Colab kurulumu kullanıcı tarafından iptal edildi.');
    }
  };

  getColabQwenStatus();
  const healthyAlready = await isLocalAiServerResponsive();
  if (
    healthyAlready &&
    // LoRA yamalı DeepSeek'te sürüm istek başına seçilir; ayrı depolu sürümde yeniden kurulur.
    (currentStatus.variant === variant || deepSeekUsesLora(family)) &&
    currentStatus.family === family &&
    currentStatus.phase === 'running'
  ) {
    if (currentStatus.variant !== variant) emitStatus({ variant });
    const refreshed = await refreshColabQwenStatus();
    if (!refreshed.vmGuardActive) {
      void ensureColabVmGuardian({ touchComputeActivity: true, touchAiActivity: true });
    }
    return recordColabAiActivity();
  }

  const colabBin = mainColabBinary();
  await ensureColabCliAvailable(colabBin);

  // Mevcut qwen4 oturumu açık mı kontrol et; değilse G4 → H100 → A100 sırasıyla dene.
  const sessionsRes = await execFileAsync(colabBin, ['sessions'], { timeoutMs: 25_000 });
  const hasSession =
    sessionsRes.code === 0 && new RegExp(`\\b${mainSession()}\\b`).test(sessionsRes.stdout);
  let provisionMachine: ColabGpuTier | null = hasSession
    ? parseColabSessionMachine(sessionsRes.stdout, mainSession())
    : null;

  if (hasSession && !isAiCapableColabMachine(provisionMachine)) {
    throw new Error(
      `${provisionMachine ? colabMachineDisplayName(provisionMachine) : 'Bu'} makinesinde yapay zekâ çalışmaz (yeterli ekran kartı belleği yok). Colab menüsünden G4, H100 veya A100 seçin.`
    );
  }

  if (!hasSession) {
    const gpuOrder: ColabGpuTier[] = preferredGpu
      ? [preferredGpu]
      : isDeepSeekFamily(family)
        ? ['G4']
        : ['G4', 'H100', 'A100'];
    checkCancelled();
    // Google büyük kartlar için sıra tutmaz: kart çıkana ya da kullanıcı durdurana kadar
    // sırayla tekrar istenir (reddedilen istekler bakiyeden düşmez).
    provisionMachine = await openMainVmWhenAvailable(colabBin, gpuOrder, (label) =>
      notify({
        phase: 'starting_vm',
        aiStatus: 'starting',
        autoStopNotice: null,
        stageLabel: `${label} (${variantLabel})`,
        error: null,
      })
    );
  }
  checkCancelled();

  // Sürüm geçişinde eski yerel SSH tüneli varsa bırak.
  stopLocalTunnel();
  await execFileAsync(
    'pkill',
    ['-f', `127.0.0.1:${COLAB_QWEN_PORT}:127.0.0.1:${COLAB_QWEN_PORT}`],
    {
      timeoutMs: 4_000,
    }
  ).catch(() => undefined);

  // Makine Medya Stüdyosu'na atanmışsa önce stüdyo durdurulup dosyaları silinir: sohbet
  // yapay zekâsı ile görsel/video üretimi aynı makinede birlikte çalışmaz.
  if (hasSession && currentStatus.mainRole === 'media') {
    notify({
      phase: 'starting_server',
      aiStatus: 'starting',
      stageLabel: 'Medya Stüdyosu kaldırılıyor (görsel ve video dosyaları siliniyor)...',
      error: null,
    });
    await runColabSshCommand(colabBin, mainSession(), [buildMediaStudioRemovalScript()], {
      timeoutMs: 60_000,
    }).catch(() => undefined);
  }
  checkCancelled();

  const gpuShort = isDeepSeekFamily(family)
    ? await launchDeepSeekOnColab(colabBin, family, variant, notify, checkCancelled)
    : await launchQwenOnColab(colabBin, variant, variantLabel, notify, checkCancelled);

  notify({
    phase: 'opening_tunnel',
    aiStatus: 'starting',
    stageLabel: 'Güvenli tünel bilgisayarına bağlanıyor...',
  });

  await openLocalTunnel(colabBin);
  checkCancelled();

  const [usageRes, { hardware, guardOk }] = await Promise.all([
    execFileAsync(colabBin, ['usage'], { timeoutMs: 15_000 }).catch(() => ({
      stdout: '',
      stderr: '',
      code: 1,
    })),
    (async () => {
      const hw = await inspectColabHardwareViaSsh(colabBin, mainSession());
      const ok = await deployColabVmGuardianViaSsh(colabBin, mainSession(), {
        computeIdleTimeoutMinutes: currentStatus.computeIdleTimeoutMinutes,
        aiIdleTimeoutMinutes: currentStatus.aiIdleTimeoutMinutes,
        touchComputeActivity: true,
        touchAiActivity: true,
      });
      return { hardware: hw, guardOk: ok };
    })(),
  ]);
  const parsed = usageRes.code === 0 ? parseColabUsage(usageRes.stdout) : null;
  const now = Date.now();
  const effectiveGpuShort = hardware?.gpuShort ?? gpuShort;

  const learnedRates = learnMachineRate(
    provisionMachine,
    parsed?.activeAssignments,
    parsed?.usageRatePerHour
  );
  return notify({
    phase: 'running',
    aiStatus: 'running',
    mainRole: 'ai',
    variant,
    machine: provisionMachine,
    sessionStartBalance:
      currentStatus.sessionStartBalance ?? parsed?.balanceUnits ?? currentStatus.balanceUnits,
    ...(learnedRates ? { measuredRatesPerHour: learnedRates } : {}),
    stageLabel: `Colab ${effectiveGpuShort} · ${variantLabel}`,
    balanceUnits: parsed?.balanceUnits ?? currentStatus.balanceUnits,
    usageRatePerHour: parsed?.usageRatePerHour ?? 12.35,
    activeSession: true,
    tunnelOpen: true,
    serverHealthy: true,
    hardware: hardware ?? currentStatus.hardware,
    vmGuardActive: guardOk,
    lastComputeActivityAt: now,
    lastAiActivityAt: now,
    autoStopNotice: null,
    error: null,
  });
}

/** Sohbet yapay zekâsının modellerinin durduğu kök klasör (Qwen ve DeepSeek). */
export const COLAB_AI_MODELS_ROOT = '/content/models';

/** Ana makinedeki sohbet modelini durdurup model dosyalarını silen betik. */
export function buildAiModelRemovalScript(): string {
  return [
    'pkill -x llama-server 2>/dev/null || true',
    'sleep 1',
    `rm -rf ${COLAB_AI_MODELS_ROOT} /content/llama-server.log /content/ds41-preheat.log /content/ds41-preheat.sh`,
    `rm -f ${COLAB_COMPUTE_DIR}/last_ai_activity`,
    'echo AI_MODELS_REMOVED',
  ].join('; ');
}

/** Ana makinedeki Medya Stüdyosu'nu (ComfyUI) durdurup görsel/video modellerini silen betik. */
export function buildMediaStudioRemovalScript(): string {
  return [
    'if [ -f /content/comfyui.pid ]; then kill "$(cat /content/comfyui.pid)" 2>/dev/null || true; rm -f /content/comfyui.pid; fi',
    'pkill -f "ComfyUI/main.py" 2>/dev/null || true',
    'pkill -f "/content/.sovra-studio-dl/" 2>/dev/null || true',
    `rm -rf ${COMFYUI_REMOTE_DIR}/models /content/.sovra-studio-dl /content/comfyui.log`,
    'echo MEDIA_STUDIO_REMOVED',
  ].join('; ');
}

/** Ana makine açık ve Medya Stüdyosu'na atanmışsa true; bu durumda sohbet modeli kendiliğinden açılmaz. */
export function isColabMainAssignedToMedia(
  status: Pick<ColabQwenStatus, 'activeSession' | 'mainRole'> = getColabQwenStatus()
): boolean {
  return status.activeSession && status.mainRole === 'media';
}

export const COLAB_MAIN_MEDIA_ROLE_MESSAGE =
  "Ana Colab makinesi şu an Medya Stüdyosu'na (görsel ve video) atanmış, sohbet yapay zekâsı bu makinede kapalı. Sohbet için Colab menüsünden makinenin görevini Sohbet yap; o zaman stüdyonun dosyaları silinir ve seçtiğin model kurulur.";

/**
 * Ana makinede zaten stüdyo dosyaları varsa (ör. elle kurulduysa) görevi silme yapmadan
 * Medya Stüdyosu olarak işaretler.
 */
export function markColabMainAssignedToMedia(): ColabQwenStatus {
  const prev = getColabQwenStatus();
  if (!prev.activeSession || prev.mainRole === 'media') return prev;
  const gpu = prev.hardware?.gpuShort;
  return emitStatus({
    mainRole: 'media',
    ...(prev.aiStatus !== 'running'
      ? { stageLabel: `${gpu ? `Colab ${gpu}` : 'Colab'} · Medya Stüdyosu` }
      : {}),
  });
}

/**
 * Ana makineyi Medya Stüdyosu'na atar: sohbet modeli durdurulur ve dosyaları silinir.
 * Stüdyonun kurulumu (ComfyUI + model) ayrıca Medya Stüdyosu tarafından yapılır.
 */
export async function assignColabMainMachineToMedia(): Promise<ColabQwenStatus> {
  const prev = getColabQwenStatus();
  if (!prev.activeSession) {
    throw new Error('Ana Colab makinesi kapalı. Önce Colab menüsünden makineyi aç.');
  }
  if (inFlightEnsure || isColabAiStartingPhase(prev.phase)) {
    throw new Error('Sohbet yapay zekâsı şu an açılıyor; bitince yeniden dene.');
  }
  if (prev.mainRole === 'media') return prev;

  if (prev.aiStatus === 'running' || prev.serverHealthy || prev.tunnelOpen) {
    await stopColabAiEngine();
  }
  emitStatus({
    stageLabel: 'Sohbet modeli siliniyor (makine Medya Stüdyosu’na geçiyor)...',
    error: null,
  });
  const res = await runColabSshCommand(
    mainColabBinary(),
    mainSession(),
    [buildAiModelRemovalScript()],
    { timeoutMs: 90_000 }
  );
  if (res.code !== 0 || !res.stdout.includes('AI_MODELS_REMOVED')) {
    const detail = (res.stderr || res.stdout).trim().slice(-300);
    emitStatus({ error: `Sohbet modeli silinemedi: ${detail || `kod ${res.code}`}` });
    throw new Error(`Sohbet modeli silinemedi: ${detail || `kod ${res.code}`}`);
  }
  recordColabComputeActivity();
  const gpu = currentStatus.hardware?.gpuShort;
  return emitStatus({
    mainRole: 'media',
    phase: 'compute_only',
    aiStatus: 'stopped',
    serverHealthy: false,
    tunnelOpen: false,
    lastAiActivityAt: null,
    stageLabel: `${gpu ? `Colab ${gpu}` : 'Colab'} · Medya Stüdyosu`,
    error: null,
  });
}

export function ensureColabQwenReady(
  optionsOrProgress?:
    | StatusListener
    | {
        variant?: ColabQwenVariant;
        gpu?: ColabGpuTier;
        account?: string;
        family?: ColabAiFamily;
        onProgress?: StatusListener;
      }
): Promise<ColabQwenStatus> {
  const onProgress =
    typeof optionsOrProgress === 'function' ? optionsOrProgress : optionsOrProgress?.onProgress;
  const variant: ColabQwenVariant =
    typeof optionsOrProgress === 'function'
      ? getColabQwenStatus().variant
      : (optionsOrProgress?.variant ?? getColabQwenStatus().variant);
  const preferredGpu: ColabGpuTier | undefined =
    typeof optionsOrProgress === 'function' ? undefined : optionsOrProgress?.gpu;
  const requestedAccount: string | undefined =
    typeof optionsOrProgress === 'function' ? undefined : optionsOrProgress?.account;
  const family: ColabAiFamily =
    typeof optionsOrProgress === 'function'
      ? getColabQwenStatus().family
      : (optionsOrProgress?.family ?? getColabQwenStatus().family);

  if (inFlightEnsure) {
    if (!onProgress) return inFlightEnsure;
    const unsubscribe = subscribeColabQwenStatus(onProgress);
    return inFlightEnsure.finally(unsubscribe);
  }

  // Başka bir Sovra süreci (ör. main vs worker) zaten kurulum yürütüyorsa çift istek atma, bekle.
  const shared = readSharedState();
  if (
    shared &&
    shared.ownerPid !== process.pid &&
    isBusyPhase(shared.status.phase) &&
    isPidAlive(shared.ownerPid) &&
    Date.now() - shared.status.updatedAt < 10 * 60_000
  ) {
    const waiter = (async (): Promise<ColabQwenStatus> => {
      let lastTs = 0;
      const deadline = Date.now() + 10 * 60_000;
      while (Date.now() < deadline) {
        const latest = readSharedState();
        if (!latest || !isPidAlive(latest.ownerPid)) break;
        if (latest.status.updatedAt !== lastTs) {
          lastTs = latest.status.updatedAt;
          currentStatus = latest.status;
          onProgress?.(latest.status);
        }
        if (latest.status.phase === 'running' && (await isLocalAiServerResponsive())) {
          return latest.status;
        }
        if (latest.status.phase === 'error') {
          throw new Error(latest.status.error || latest.status.stageLabel);
        }
        if (latest.status.phase === 'stopped') {
          break;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (
        (await isLocalAiServerResponsive()) &&
        (currentStatus.variant === variant || deepSeekUsesLora(family)) &&
        currentStatus.family === family
      ) {
        return await refreshColabQwenStatus();
      }
      return await runProvisionSequence(
        variant,
        onProgress,
        preferredGpu,
        requestedAccount,
        family
      );
    })().finally(() => {
      inFlightEnsure = null;
    });
    inFlightEnsure = waiter;
    return waiter;
  }

  const run = runProvisionSequence(variant, onProgress, preferredGpu, requestedAccount, family)
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      emitStatus({
        phase: cancelRequested ? 'stopped' : 'error',
        aiStatus: cancelRequested ? 'stopped' : 'error',
        stageLabel: cancelRequested ? 'Colab makinesi kapalı' : 'Colab kurulumu başarısız',
        error: cancelRequested ? null : message,
        serverHealthy: false,
      });
      throw err;
    })
    .finally(() => {
      inFlightEnsure = null;
    });

  inFlightEnsure = run;
  return run;
}

/**
 * Şu an süren bir makine/model açılışı varsa onun bitmesini bekleyen sözü döndürür; yoksa
 * null. Kendisi yeni makine açmaz (kredi harcamaz), yalnız var olan açılışa katılır.
 */
export function joinColabAiStartup(): Promise<ColabQwenStatus> | null {
  if (inFlightEnsure) return inFlightEnsure;
  const shared = readSharedState();
  if (
    shared &&
    shared.ownerPid !== process.pid &&
    isColabAiStartingPhase(shared.status.phase) &&
    isPidAlive(shared.ownerPid) &&
    Date.now() - shared.status.updatedAt < 10 * 60_000
  ) {
    return ensureColabQwenReady({ variant: shared.status.variant, family: shared.status.family });
  }
  return null;
}

export async function startColabAiEngine(options?: {
  variant?: ColabQwenVariant;
  family?: ColabAiFamily;
  onProgress?: StatusListener;
}): Promise<ColabQwenStatus> {
  const prev = getColabQwenStatus();
  const targetVariant: ColabQwenVariant = options?.variant ?? prev.variant;
  const targetFamily: ColabAiFamily = options?.family ?? prev.family;
  const alreadyRunningSameVariant =
    prev.phase === 'running' &&
    prev.aiStatus === 'running' &&
    prev.serverHealthy &&
    prev.variant === targetVariant &&
    prev.family === targetFamily;

  if (!inFlightEnsure && !alreadyRunningSameVariant) {
    const startingStatus = emitStatus({
      variant: targetVariant,
      family: targetFamily,
      phase: 'starting_server',
      aiStatus: 'starting',
      stageLabel: `${familyVariantLabel(targetFamily, targetVariant)} başlatılıyor...`,
      autoStopNotice: null,
      error: null,
    });
    options?.onProgress?.(startingStatus);
  }

  const ready = await ensureColabQwenReady({ ...options, family: targetFamily });
  const now = Date.now();
  if (!ready.vmGuardActive) {
    await ensureColabVmGuardian({ touchComputeActivity: true, touchAiActivity: true });
  }
  return emitStatus({
    aiStatus: 'running',
    lastAiActivityAt: now,
    lastComputeActivityAt: now,
    autoStopNotice: null,
  });
}

export async function stopColabAiEngine(
  options: StopColabAiEngineOptions = {}
): Promise<ColabQwenStatus> {
  const prev = getColabQwenStatus();
  const runCommand = options.deps?.runCommand ?? execFileAsync;
  const inspectHardware = options.deps?.inspectHardware ?? inspectColabHardwareViaSsh;
  const deployGuardian = options.deps?.deployGuardian ?? deployColabVmGuardianViaSsh;
  const inspectRemoteActivity =
    options.deps?.inspectRemoteActivity ?? inspectRemoteComputeActivityViaSsh;
  const getNow = options.deps?.now ?? Date.now;

  emitStatus({
    aiStatus: 'stopping',
    stageLabel: 'Colab yapay zekâ motoru durduruluyor (VM açık kalıyor)...',
    error: null,
  });

  const colabBin = mainColabBinary();
  stopLocalTunnel();
  await runCommand('pkill', ['-f', `127.0.0.1:${COLAB_QWEN_PORT}:127.0.0.1:${COLAB_QWEN_PORT}`], {
    timeoutMs: 5_000,
  }).catch(() => undefined);

  // Yalnızca llama-server durdurulur; `colab stop` kesinlikle çağrılmaz.
  // Aynı anda oturumun gerçekten açık olup olmadığını doğrula.
  const [usageRes, sessionsRes, pkillRes] = await Promise.all([
    runCommand(colabBin, ['usage'], { timeoutMs: 12_000 }).catch(() => ({
      stdout: '',
      stderr: '',
      code: 1,
    })),
    runCommand(colabBin, ['sessions'], { timeoutMs: 12_000 }).catch(() => ({
      stdout: '',
      stderr: '',
      code: 1,
    })),
    runColabSshCommand(
      colabBin,
      mainSession(),
      [`pkill -x llama-server || true; rm -f ${COLAB_COMPUTE_DIR}/last_ai_activity`],
      { timeoutMs: 20_000, runCommand }
    ).catch(() => ({
      stdout: '',
      stderr: '',
      code: 1,
    })),
  ]);

  const parsedUsage = usageRes.code === 0 ? parseColabUsage(usageRes.stdout) : null;
  const hasActiveAssignment = (parsedUsage?.activeAssignments ?? 0) > 0;
  const hasNamedSession =
    sessionsRes.code === 0 && new RegExp(`\\b${mainSession()}\\b`).test(sessionsRes.stdout);
  const sshPkillSucceeded = pkillRes.code === 0;
  const hasActiveSession = hasActiveAssignment || hasNamedSession || sshPkillSucceeded;

  if (!hasActiveSession) {
    remoteActiveBackgroundJobs = 0;
    return emitStatus({
      phase: 'stopped',
      aiStatus: 'stopped',
      stageLabel: 'Colab makinesi kapalı',
      balanceUnits: parsedUsage?.balanceUnits ?? prev.balanceUnits,
      usageRatePerHour: parsedUsage?.usageRatePerHour ?? 0,
      activeSession: false,
      machine: null,
      sessionStartBalance: null,
      tunnelOpen: false,
      serverHealthy: false,
      hardware: null,
      vmGuardActive: false,
      activeComputeJobs: 0,
      lastComputeActivityAt: null,
      lastAiActivityAt: null,
      computeIdleRemainingSec: null,
      aiIdleRemainingSec: null,
      error: null,
    });
  }

  const [hardware, guardOk, remoteActivity] = await Promise.all([
    inspectHardware(colabBin, mainSession()).catch(() => null),
    deployGuardian(colabBin, mainSession(), {
      computeIdleTimeoutMinutes: prev.computeIdleTimeoutMinutes,
      aiIdleTimeoutMinutes: prev.aiIdleTimeoutMinutes,
      touchComputeActivity: false,
      touchAiActivity: false,
    }).catch(() => false),
    inspectRemoteActivity(colabBin, mainSession(), 12_000).catch(() => null),
  ]);

  if (remoteActivity !== null) {
    remoteActiveBackgroundJobs = Math.max(0, Math.round(remoteActivity.activeJobs));
  }

  const effectiveHardware = hardware ?? prev.hardware;
  const gpuShort = effectiveHardware?.gpuShort;
  const labelPrefix = gpuShort ? `Colab ${gpuShort}` : 'Colab';
  const now = getNow();
  const mergedLastCompute =
    Math.max(
      prev.lastComputeActivityAt ?? 0,
      remoteActivity?.lastActivityAt ?? 0,
      remoteActiveBackgroundJobs > 0 ? now : 0
    ) || now;

  return emitStatus({
    phase: 'compute_only',
    aiStatus: 'stopped',
    stageLabel: `${labelPrefix} · Saf İşlem Gücü (AI Durduruldu)`,
    balanceUnits: parsedUsage?.balanceUnits ?? prev.balanceUnits,
    usageRatePerHour: parsedUsage?.usageRatePerHour ?? prev.usageRatePerHour,
    activeSession: true,
    tunnelOpen: false,
    serverHealthy: false,
    hardware: effectiveHardware,
    vmGuardActive: guardOk || prev.vmGuardActive,
    activeComputeJobs: totalActiveComputeJobs(),
    lastComputeActivityAt: mergedLastCompute,
    lastAiActivityAt: null,
    error: null,
  });
}

export function startColabComputeVm(options?: {
  gpu?: ColabGpuTier;
  account?: string;
  onProgress?: StatusListener;
}): Promise<ColabQwenStatus> {
  if (inFlightComputeStart) {
    if (!options?.onProgress) return inFlightComputeStart;
    const unsubscribe = subscribeColabQwenStatus(options.onProgress);
    return inFlightComputeStart.finally(unsubscribe);
  }

  const run = (async (): Promise<ColabQwenStatus> => {
    cancelRequested = false;
    const notify = (patch: Partial<ColabQwenStatus>) => {
      const next = emitStatus(patch);
      options?.onProgress?.(next);
      return next;
    };

    const prev = getColabQwenStatus();
    notify({
      phase: 'starting_vm',
      aiStatus: prev.aiStatus === 'running' ? 'running' : 'stopped',
      autoStopNotice: null,
      stageLabel: options?.gpu
        ? `Colab ${colabMachineDisplayName(options.gpu)} başlatılıyor...`
        : 'Colab işlem gücü başlatılıyor...',
      error: null,
    });
    await prepareMainAccount(options?.account);
    const colabBin = mainColabBinary();
    await ensureColabCliAvailable(colabBin);

    const sessionsRes = await execFileAsync(colabBin, ['sessions'], { timeoutMs: 25_000 });
    let hasSession =
      sessionsRes.code === 0 && new RegExp(`\\b${mainSession()}\\b`).test(sessionsRes.stdout);
    let openedMachine: ColabGpuTier | null = hasSession
      ? parseColabSessionMachine(sessionsRes.stdout, mainSession())
      : null;

    // Başka bir makine açıkken farklı makine seçildiyse: açık olanı kapatıp seçileni aç.
    if (hasSession && options?.gpu && openedMachine !== options.gpu) {
      notify({
        phase: 'starting_vm',
        aiStatus: 'stopped',
        stageLabel: `${openedMachine ? colabMachineDisplayName(openedMachine) : 'Açık makine'} kapatılıyor, ${colabMachineDisplayName(options.gpu)} açılacak...`,
        error: null,
      });
      stopLocalTunnel();
      await closeColabSshMaster(colabBin, mainSession()).catch(() => undefined);
      await execFileAsync(colabBin, ['stop', '-s', mainSession()], {
        timeoutMs: 45_000,
      }).catch(() => undefined);
      remoteActiveBackgroundJobs = 0;
      emitStatus({
        tunnelOpen: false,
        serverHealthy: false,
        hardware: null,
        vmGuardActive: false,
        machine: null,
        sessionStartBalance: null,
        lastAiActivityAt: null,
      });
      hasSession = false;
      openedMachine = null;
    }

    if (!hasSession) {
      const tiers: ColabGpuTier[] = options?.gpu
        ? [options.gpu]
        : ['G4', 'H100', 'A100', 'L4', 'T4'];
      if (cancelRequested) {
        throw new Error('Colab işlem gücü kurulumu kullanıcı tarafından iptal edildi.');
      }
      openedMachine = await openMainVmWhenAvailable(
        colabBin,
        tiers,
        (label) =>
          notify({
            phase: 'starting_vm',
            aiStatus: 'stopped',
            autoStopNotice: null,
            stageLabel: `Colab · ${label}`,
            error: null,
          }),
        'Ana makine'
      );
    }

    const [{ hardware, guardOk }, usageRes, healthy] = await Promise.all([
      (async () => {
        const hw = await inspectColabHardwareViaSsh(colabBin, mainSession());
        const ok = await deployColabVmGuardianViaSsh(colabBin, mainSession(), {
          computeIdleTimeoutMinutes: currentStatus.computeIdleTimeoutMinutes,
          aiIdleTimeoutMinutes: currentStatus.aiIdleTimeoutMinutes,
          touchComputeActivity: true,
          touchAiActivity: false,
        });
        return { hardware: hw, guardOk: ok };
      })(),
      execFileAsync(colabBin, ['usage'], { timeoutMs: 15_000 }).catch(() => ({
        stdout: '',
        stderr: '',
        code: 1,
      })),
      checkLocalQwenServerHealth(1500),
    ]);

    const parsed = usageRes.code === 0 ? parseColabUsage(usageRes.stdout) : null;
    const machineLabel = openedMachine ? colabMachineDisplayName(openedMachine) : null;
    const gpuShort =
      machineLabel ??
      hardware?.gpuShort ??
      (options?.gpu ? colabMachineDisplayName(options.gpu) : 'GPU');
    const now = Date.now();
    const learnedRates = learnMachineRate(
      openedMachine,
      parsed?.activeAssignments,
      parsed?.usageRatePerHour
    );
    const machineFields: Partial<ColabQwenStatus> = {
      machine: openedMachine,
      sessionStartBalance:
        currentStatus.sessionStartBalance ?? parsed?.balanceUnits ?? currentStatus.balanceUnits,
      ...(learnedRates ? { measuredRatesPerHour: learnedRates } : {}),
    };

    if (healthy) {
      return notify({
        ...machineFields,
        phase: 'running',
        aiStatus: 'running',
        stageLabel: `Colab ${gpuShort} · ${variantDisplayLabel(currentStatus.variant)}`,
        balanceUnits: parsed?.balanceUnits ?? currentStatus.balanceUnits,
        usageRatePerHour: parsed?.usageRatePerHour ?? currentStatus.usageRatePerHour,
        activeSession: true,
        tunnelOpen: true,
        serverHealthy: true,
        hardware: hardware ?? currentStatus.hardware,
        vmGuardActive: guardOk,
        lastComputeActivityAt: now,
        lastAiActivityAt: currentStatus.lastAiActivityAt ?? now,
        autoStopNotice: null,
        error: null,
      });
    }

    return notify({
      ...machineFields,
      phase: 'compute_only',
      aiStatus: 'stopped',
      stageLabel: `Colab ${gpuShort} · Saf İşlem Gücü`,
      balanceUnits: parsed?.balanceUnits ?? currentStatus.balanceUnits,
      usageRatePerHour: parsed?.usageRatePerHour ?? currentStatus.usageRatePerHour,
      activeSession: true,
      tunnelOpen: false,
      serverHealthy: false,
      hardware: hardware ?? currentStatus.hardware,
      vmGuardActive: guardOk,
      lastComputeActivityAt: now,
      autoStopNotice: null,
      error: null,
    });
  })()
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      emitStatus({
        phase: cancelRequested ? 'stopped' : 'error',
        aiStatus: 'stopped',
        stageLabel: cancelRequested ? 'Colab makinesi kapalı' : 'Colab işlem gücü açılamadı',
        error: cancelRequested ? null : message,
      });
      throw err;
    })
    .finally(() => {
      inFlightComputeStart = null;
    });

  inFlightComputeStart = run;
  return run;
}

export async function stopColabQwenRuntime(): Promise<ColabQwenStatus> {
  cancelRequested = true;
  vmQueueAbort?.abort();
  emitStatus({
    phase: 'stopping',
    aiStatus: currentStatus.aiStatus === 'running' ? 'stopping' : 'stopped',
    stageLabel: 'Colab makinesi kapatılıyor...',
    error: null,
  });

  stopLocalTunnel();
  await execFileAsync(
    'pkill',
    ['-f', `127.0.0.1:${COLAB_QWEN_PORT}:127.0.0.1:${COLAB_QWEN_PORT}`],
    {
      timeoutMs: 5_000,
    }
  ).catch(() => undefined);
  const colabBin = mainColabBinary();
  await closeColabSshMaster(colabBin, mainSession()).catch(() => undefined);
  // Yalnız bu makineyi kapat: aynı hesapta ayrı çalışma makinesi açık olabilir.
  await execFileAsync(colabBin, ['stop', '-s', mainSession()], { timeoutMs: 45_000 }).catch(
    () => undefined
  );

  const usageRes = await execFileAsync(colabBin, ['usage'], { timeoutMs: 15_000 }).catch(() => ({
    stdout: '',
    stderr: '',
    code: 1,
  }));
  const parsed = usageRes.code === 0 ? parseColabUsage(usageRes.stdout) : null;
  const stillActive = (parsed?.activeAssignments ?? 0) > 0;
  if (!stillActive) {
    remoteActiveBackgroundJobs = 0;
    inFlightLocalComputeOps = 0;
  }

  return emitStatus({
    phase: stillActive ? 'compute_only' : 'stopped',
    aiStatus: 'stopped',
    stageLabel: stillActive ? 'Colab makinesi hâlâ açık görünüyor' : 'Colab makinesi kapalı',
    balanceUnits: parsed?.balanceUnits ?? currentStatus.balanceUnits,
    usageRatePerHour: parsed?.usageRatePerHour ?? 0,
    activeSession: stillActive,
    tunnelOpen: false,
    serverHealthy: false,
    hardware: stillActive ? currentStatus.hardware : null,
    machine: stillActive ? currentStatus.machine : null,
    sessionStartBalance: stillActive ? currentStatus.sessionStartBalance : null,
    vmGuardActive: false,
    activeComputeJobs: stillActive ? totalActiveComputeJobs() : 0,
    lastComputeActivityAt: stillActive ? currentStatus.lastComputeActivityAt : null,
    lastAiActivityAt: null,
    error: null,
  });
}

export function startColabWatchdog(options: ColabWatchdogOptions = {}): () => void {
  const intervalMs = Math.max(1_000, options.intervalMs ?? 30_000);
  const refreshEveryTicks = Math.max(1, options.refreshEveryTicks ?? 4);
  const refreshStatus =
    options.deps?.refreshStatus ??
    (() => refreshColabQwenStatus({ skipRemoteActivityProbe: true }));
  const inspectRemoteActivity =
    options.deps?.inspectRemoteActivity ?? inspectRemoteComputeActivityViaSsh;
  const fetchSlotUsage = options.deps?.fetchSlotUsage ?? fetchLiveColabSlotUsage;
  const ensureGuardian = options.deps?.ensureGuardian ?? ensureColabVmGuardian;
  const stopAiEngine = options.deps?.stopAiEngine ?? (() => stopColabAiEngine());
  const stopVm = options.deps?.stopVm ?? stopColabQwenRuntime;
  const getNow = options.deps?.now ?? Date.now;

  let stopped = false;
  let tickRunning = false;
  let tickCount = 0;
  let lastGuardDeployAttemptAt = 0;

  const tick = async () => {
    if (stopped || tickRunning) return;
    tickRunning = true;
    try {
      if (options.deps?.reapAutoScaled) {
        await options.deps.reapAutoScaled().catch(() => []);
        if (stopped) return;
      }

      let status = getColabQwenStatus();
      if (!status.activeSession || isBusyPhase(status.phase)) return;

      tickCount += 1;
      if (tickCount % refreshEveryTicks === 0) {
        status = await refreshStatus().catch(() => status);
        if (stopped || !status.activeSession || isBusyPhase(status.phase)) return;
      }

      const now = getNow();
      const colabBin = mainColabBinary();

      // Aktif oturumda uzak arka plan işlerini ve gerçek son hareket zamanını SSH ile doğrula.
      // Sorgu geçici olarak başarısız olursa bilinen çalışan işleri sıfırlama.
      const remoteActivity = await inspectRemoteActivity(colabBin, mainSession(), 12_000).catch(
        () => null
      );
      if (stopped) return;
      if (remoteActivity !== null) {
        status = applyRemoteActivityProbe(remoteActivity, now);
      }

      const aiRunning =
        status.aiStatus === 'running' || status.serverHealthy || status.phase === 'running';
      let aiBusy = false;

      if (aiRunning) {
        const slot = await fetchSlotUsage(1500);
        if (slot?.isProcessing) {
          aiBusy = true;
          status = recordColabAiActivity(now);
        }
      }

      if (!status.vmGuardActive && now - lastGuardDeployAttemptAt > 5 * 60_000) {
        lastGuardDeployAttemptAt = now;
        await ensureGuardian({
          touchComputeActivity: false,
          touchAiActivity: false,
        }).catch(() => false);
        status = getColabQwenStatus();
      }

      let evaluation = evaluateColabIdlePolicy({
        now,
        activeSession: status.activeSession,
        aiRunning,
        aiBusy,
        activeComputeJobs: status.activeComputeJobs,
        lastComputeActivityAt: status.lastComputeActivityAt ?? status.updatedAt,
        lastAiActivityAt: status.lastAiActivityAt ?? status.updatedAt,
        computeIdleTimeoutMinutes: status.computeIdleTimeoutMinutes,
        aiIdleTimeoutMinutes: status.aiIdleTimeoutMinutes,
      });

      if (evaluation.action === 'stop_ai' && evaluation.reason) {
        await stopAiEngine();
        emitStatus({ autoStopNotice: evaluation.reason });
        options.onAutoStop?.({ kind: 'stop_ai', reason: evaluation.reason });
        return;
      }

      if (evaluation.action === 'stop_vm' && evaluation.reason) {
        // stop_vm öncesi uzak aktivite sorgusu başarısız olduysa son bir kez daha doğrula.
        if (remoteActivity === null) {
          const retryActivity = await inspectRemoteActivity(colabBin, mainSession(), 12_000).catch(
            () => null
          );
          if (stopped) return;
          if (retryActivity !== null) {
            const retryNow = getNow();
            status = applyRemoteActivityProbe(retryActivity, retryNow);
            evaluation = evaluateColabIdlePolicy({
              now: retryNow,
              activeSession: status.activeSession,
              aiRunning,
              aiBusy,
              activeComputeJobs: status.activeComputeJobs,
              lastComputeActivityAt: status.lastComputeActivityAt ?? status.updatedAt,
              lastAiActivityAt: status.lastAiActivityAt ?? status.updatedAt,
              computeIdleTimeoutMinutes: status.computeIdleTimeoutMinutes,
              aiIdleTimeoutMinutes: status.aiIdleTimeoutMinutes,
            });
            if (evaluation.action === 'stop_ai' && evaluation.reason) {
              await stopAiEngine();
              emitStatus({ autoStopNotice: evaluation.reason });
              options.onAutoStop?.({ kind: 'stop_ai', reason: evaluation.reason });
              return;
            }
            if (evaluation.action !== 'stop_vm' || !evaluation.reason) {
              return;
            }
          }
        }

        await stopVm();
        emitStatus({ autoStopNotice: evaluation.reason });
        options.onAutoStop?.({ kind: 'stop_vm', reason: evaluation.reason });
        return;
      }

      if (
        status.computeIdleRemainingSec !== evaluation.computeIdleRemainingSec ||
        status.aiIdleRemainingSec !== evaluation.aiIdleRemainingSec
      ) {
        emitStatus({
          computeIdleRemainingSec: evaluation.computeIdleRemainingSec,
          aiIdleRemainingSec: evaluation.aiIdleRemainingSec,
        });
      }
    } finally {
      tickRunning = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
