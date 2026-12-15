import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  Client,
  LoadSessionRequest,
  NewSessionRequest,
  PromptRequest,
  PromptResponse,
  SessionConfigOption,
} from '@agentclientprotocol/sdk';
import type { EnrichHook } from '@orkestra/core/runtimes/acp/api';
import {
  definePlugin,
  registerPluginBehavior,
} from '@orkestra/core/services/agent-plugins/api/plugins';
import type {
  AcpAgentApi,
  AcpSpawnContext,
  CommandContext,
} from '@orkestra/core/services/agent-plugins/api/plugins';
import {
  buildStandardCommand,
  configRoots,
  homeConfigRoot,
  passthroughMcpAdapter,
} from '@orkestra/core/services/agent-plugins/api/plugins/helpers';
import { connectStdioAcp } from '../../helpers/acp-stdio';
import { resolveAdapterAsset } from '../../helpers/adapter-assets';
import { enrichRunSubagentUpdate } from '../../helpers/run-subagent';
import { enrichClaudeUpdate } from '../claude/acp-transform';
import { claudeAdapter } from '../claude/adapter';
import { buildClaudeHookConfig } from '../claude/hooks';
import { buildClaudeSessionMcp } from '../claude/session-mcp';
import { buildClaudeTrustBehavior } from '../claude/trust';
import {
  COLAB_AI_GATEWAY_URL,
  ensureColabAiGateway,
  isCompactionRequestBody,
} from './gateway';
import {
  MAX_AUTO_RENEWALS_PER_TURN,
  MAX_CONSECUTIVE_NO_PROGRESS_RENEWALS,
  SessionRenewalTracker,
  type SessionRolloverStore,
  buildFreshContextContinuationPrompt,
  buildProjectContinuationSummary,
  detectRenewalTrigger,
  isSyntheticContextErrorChunk,
  readRecentJsonlDigest,
  resolveColabClaudeConfigDir,
  shouldProactivelyRenewContext,
  type ContextUsageLike,
} from './context-renewal';
import {
  COLAB_QWEN_BASE_URL,
  COLAB_QWEN_DEFAULT_CONTEXT_WINDOW,
  COLAB_QWEN_PORT,
  COLAB_DS4_CONTEXT_WINDOW,
  COLAB_DS4_ORIGINAL_MODEL_ID,
  COLAB_DS4_UNCENSORED_MODEL_ID,
  COLAB_DS41_ORIGINAL_MODEL_ID,
  COLAB_DS41_UNCENSORED_MODEL_ID,
  COLAB_DS41_1214_ORIGINAL_MODEL_ID,
  COLAB_DS41_1214_UNCENSORED_MODEL_ID,
  COLAB_MAIN_MEDIA_ROLE_MESSAGE,
  deepSeekUsesLora,
  isColabAiStartingPhase,
  isColabMainAssignedToMedia,
  joinColabAiStartup,
  isDeepSeekFamily,
  COLAB_QWEN_ORIGINAL_MODEL_ID,
  COLAB_QWEN_UNCENSORED_MODEL_ID,
  aiModelId,
  familyFromModelId,
  type ColabAiFamily,
  ensureColabQwenReady,
  fetchLiveColabSlotUsage,
  getColabQwenStatus,
  isStopAiEngineIntent,
  isStopMachineIntent,
  recordColabAiActivity,
  resolveColabBinary,
  stopColabAiEngine,
  stopColabQwenRuntime,
  variantFromModelId,
  type ColabOffloadMode,
  type ColabQwenVariant,
} from './runtime';

export {
  classifyColabCommand,
  type ClassifyColabCommandOptions,
  type ColabCommandCategory,
  type ColabCommandClassification,
  type ColabCommandTarget,
} from './compute-routing';
export { invalidateProjectSyncSession } from './project-sync';
export type { ColabOffloadMode };

const models = {
  [COLAB_QWEN_ORIGINAL_MODEL_ID]: {
    name: 'Qwen 4 35B Orijinal (Kodlama)',
    description:
      'Sıfır hasarlı resmi Qwen 4 35B; en keskin kodlama, en düzgün dil ve 256 bin bağlam (Colab G4/A100).',
    modelFeatures: { contextWindowSize: 262144, intelligence: 5, speed: 5 },
  },
  [COLAB_QWEN_UNCENSORED_MODEL_ID]: {
    name: 'Qwen 4 35B Sansürsüz (Heretic v2)',
    description:
      'Orijinal Qwen 4 üzerine zekâ korumalı cerrahi Heretic v2 yaması (KL 0,055); yüksek zekâ + sansürsüz + 256 bin bağlam.',
    modelFeatures: { contextWindowSize: 262144, intelligence: 4, speed: 5 },
  },
  [COLAB_DS4_ORIGINAL_MODEL_ID]: {
    name: 'DeepSeek V4 Flash Orijinal (Kodlama)',
    description:
      "284B MoE (13B aktif) resmi DeepSeek V4 Flash; Türkçesi iyi, kodlamada Qwen 4'ten güçlü, 128 bin bağlam. Yalnız Colab G4; ilk açılış ~18 dk (155 GB iner). Seçince başka modelin dosyaları silinir.",
    modelFeatures: { contextWindowSize: 131072, intelligence: 5, speed: 3 },
  },
  [COLAB_DS4_UNCENSORED_MODEL_ID]: {
    name: 'DeepSeek V4 Flash Sansürsüz (Heretic v2)',
    description:
      'DeepSeek V4 Flash üzerine Heretic v2 sansürsüz yaması; Orijinalle anında geçiş, 128 bin bağlam. Yalnız Colab G4.',
    modelFeatures: { contextWindowSize: 131072, intelligence: 5, speed: 3 },
  },
  [COLAB_DS41_ORIGINAL_MODEL_ID]: {
    name: 'DeepSeek V4.1 Flash Coder Orijinal',
    description:
      "DeepSeek V4.1 Flash'ın kodlamaya ayrılmış sıkıştırılmış sürümü (GSQ-RCO Coder); zor kod işlerinde en güçlüsü, görsel okur, 128 bin bağlam. Türkçesi zayıf. Yalnız Colab G4; ilk açılış ~15 dk (183 GB iner).",
    modelFeatures: { contextWindowSize: 131072, intelligence: 5, speed: 3 },
  },
  [COLAB_DS41_UNCENSORED_MODEL_ID]: {
    name: 'DeepSeek V4.1 Flash Coder Sansürsüz (Heretic)',
    description:
      'DeepSeek V4.1 Flash Coder üzerine Heretic sansürsüz yaması; görsel okur, Orijinalle anında geçiş, 128 bin bağlam. Yalnız Colab G4.',
    modelFeatures: { contextWindowSize: 131072, intelligence: 5, speed: 3 },
  },
  [COLAB_DS41_1214_ORIGINAL_MODEL_ID]: {
    name: 'DeepSeek V4.1 Flash 1214 Orijinal (AtomicChat)',
    description:
      '14 Aralık DeepSeek V4.1 Flash 1214 (AtomicChat GSQ-RCO IQ2_XXS + Q3_K Engram); Türkçe ve bilgisayar kullanımı güçlü, görsel okur, 128 bin bağlam. Yalnız Colab G4; ilk açılış ~14 dk (209 GB iner).',
    modelFeatures: { contextWindowSize: 131072, intelligence: 5, speed: 3 },
  },
  [COLAB_DS41_1214_UNCENSORED_MODEL_ID]: {
    name: 'DeepSeek V4.1 Flash 1214 Sansürsüz (DERISKED)',
    description:
      'DeepSeek V4.1 Flash 1214 üzerine 11 MB DERISKED sansürsüz LoRA yaması; Türkçe ve görsel destekli, Orijinalle anında geçiş, 128 bin bağlam. Yalnız Colab G4.',
    modelFeatures: { contextWindowSize: 131072, intelligence: 5, speed: 3 },
  },
};

function visibleModel(id: string): string {
  if (id in models) return id;
  // Claude Code yalnız takma adları bilir: sonnet = Qwen Orijinal, haiku = sansürsüz,
  // opus = DeepSeek. Sunucu istenen adı değil yüklü modeli kullandığı için hangi ailenin
  // çalıştığına durumdan bakılır.
  const status = getColabQwenStatus();
  if (isDeepSeekFamily(status.family)) {
    const resolvedVariant =
      id === 'haiku' ? 'uncensored' : id === 'opus' ? 'original' : status.variant;
    return aiModelId(status.family, resolvedVariant);
  }
  if (id === 'opus') return COLAB_DS4_ORIGINAL_MODEL_ID;
  return id === 'haiku' ? COLAB_QWEN_UNCENSORED_MODEL_ID : COLAB_QWEN_ORIGINAL_MODEL_ID;
}

function claudeModelAlias(id: string): string {
  if (isDeepSeekFamily(familyFromModelId(id)))
    return variantFromModelId(id) === 'uncensored' ? 'haiku' : 'opus';
  return id === COLAB_QWEN_UNCENSORED_MODEL_ID ? 'haiku' : 'sonnet';
}

export function localizeQwenColabOptions(options: SessionConfigOption[] | null | undefined) {
  return options?.map((option) =>
    option.category === 'model' && option.type === 'select'
      ? {
          ...option,
          currentValue: visibleModel(option.currentValue),
          options: Object.entries(models).map(([value, model]) => ({
            value,
            name: model.name,
            description: model.description,
          })),
        }
      : option
  );
}

export function normalizeQwenColabUsageUpdate<
  T extends { sessionUpdate: 'usage_update'; used: number; size: number },
>(update: T, liveContextSize: number): T {
  const effectiveSize = liveContextSize > 0 ? liveContextSize : COLAB_QWEN_DEFAULT_CONTEXT_WINDOW;
  const effectiveUsed = Math.max(0, Math.min(effectiveSize, Math.round(update.used || 0)));
  return {
    ...update,
    used: effectiveUsed,
    size: effectiveSize,
  };
}

const VISION_CACHE_MS = 30_000;
let visionCache: { at: number; vision: boolean | null } = { at: 0, vision: null };

/** Yüklü modelin görsel okuyup okuyamadığı (llama-server /props); bilinmiyorsa null. */
async function upstreamSupportsVision(): Promise<boolean | null> {
  if (Date.now() - visionCache.at < VISION_CACHE_MS) return visionCache.vision;
  let vision: boolean | null = null;
  try {
    const res = await fetch(`${COLAB_QWEN_BASE_URL}/props`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const props = (await res.json()) as { modalities?: { vision?: unknown } };
      if (typeof props.modalities?.vision === 'boolean') vision = props.modalities.vision;
    }
  } catch {
    vision = null;
  }
  visionCache = { at: Date.now(), vision };
  return vision;
}

/**
 * Sunucu görsel okuyamadığını bildiriyorsa görseller ayıklanır. Bilgi alınamazsa (eski motor)
 * DeepSeek için görsel modülü olmadığı varsayılır.
 */
export async function shouldStripColabImages(requestedModel: string | undefined): Promise<boolean> {
  const vision = await upstreamSupportsVision();
  if (vision !== null) return !vision;
  if (isDeepSeekFamily(getColabQwenStatus().family)) return true;
  return Boolean(requestedModel && isDeepSeekFamily(familyFromModelId(requestedModel)));
}

/**
 * DeepSeek'te sansürsüz yama sunucuda hep yüklü durur; hangi sürümün kullanılacağı her istekte
 * ayrıca söylenir (sohbette seçilen model adından). Sunucu her sürümün okuduğu talimatı
 * kendi istem önbelleğinde ayrı tuttuğu için geçişte baştan okuma yapılmaz ve aynı anda biri
 * Orijinal biri Sansürsüz iki sohbet birbirini bozmaz.
 */
export function colabRequestExtraFields(
  requestedModel: string | undefined
): Record<string, unknown> | null {
  if (!deepSeekUsesLora(getColabQwenStatus().family) || !requestedModel) return null;
  const scale = variantFromModelId(requestedModel) === 'uncensored' ? 1 : 0;
  return { lora: [{ id: 0, scale }] };
}

/**
 * DeepSeek'in düşünme bölümü için üst sınır (token, ~15 sn). Uzun düşünme döngüleri hem
 * araç adımlarını 45-55 saniyeye çıkarıyor hem de bağlamı şişirip dakikalarca süren
 * özetleme duraksamalarına yol açıyordu.
 */
export const COLAB_DS_MAX_THINKING_TOKENS = 768;

/**
 * Hızlı sohbet soruları, çalışma sırasındaki ara kullanıcı mesajları ve otomatik sohbet
 * özetlemesi için daha sıkı düşünme sınırı (~5 sn).
 */
export const COLAB_DS_FAST_THINKING_TOKENS = 256;

/**
 * Claude Code otomatik sohbet özetlemesi sırasında çıkış sınırı. 64k varsayılan sınırla
 * DeepSeek 8-9 bin tokenlık özet yazıp sohbeti 3+ dakika dondurabiliyordu.
 */
export const COLAB_DS_COMPACT_MAX_OUTPUT_TOKENS = 3072;

// Tüm DeepSeek aileleri (V4, V4.1 …) 'deepseek' ile başlar.
const isDeepSeek = (family: string | null | undefined) =>
  String(family ?? '').startsWith('deepseek');

function effectiveColabFamily(requestedModel: string | undefined): ColabAiFamily {
  const status = getColabQwenStatus();
  // Claude Code tüm DeepSeek ailelerini `opus` -> `deepseek-v4-0731` takma adıyla gönderir;
  // makine açıkken gerçek çalışan aile her zaman canlı durumdan okunur.
  if (status.activeSession || status.serverHealthy || status.phase === 'running') {
    return status.family;
  }
  if (requestedModel && requestedModel in models) {
    return familyFromModelId(requestedModel);
  }
  return status.family;
}

/** Yüklü motor DeepSeek mi ya da istek açıkça bir DeepSeek modeli mi istiyor? */
function isDeepSeekRequest(requestedModel: string | undefined): boolean {
  return isDeepSeek(effectiveColabFamily(requestedModel));
}

function inspectLastUserMessage(body: Record<string, unknown> | undefined): {
  text: string;
  hasToolResult: boolean;
  hasImage: boolean;
} | null {
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) return null;
  for (let i = body.messages.length - 1; i >= 0; i -= 1) {
    const msg = body.messages[i];
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
    const record = msg as Record<string, unknown>;
    if (record.role !== 'user') continue;
    if (typeof record.content === 'string') {
      return { text: record.content, hasToolResult: false, hasImage: false };
    }
    if (Array.isArray(record.content)) {
      const texts: string[] = [];
      let hasToolResult = false;
      let hasImage = false;
      for (const block of record.content) {
        if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
          texts.push(b.text);
        } else if (b.type === 'tool_result') {
          hasToolResult = true;
        } else if (b.type === 'image' || b.type === 'image_url' || b.type === 'input_image') {
          hasImage = true;
        }
      }
      return { text: texts.join('\n'), hasToolResult, hasImage };
    }
    return null;
  }
  return null;
}

function stripInjectedContextTags(text: string): string {
  return text
    .replace(/<orkestra_context>[\s\S]*?<\/orkestra_context>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .trim();
}

function isCompactionPrompt(body: Record<string, unknown> | undefined): boolean {
  return isCompactionRequestBody(body);
}

function isMidTurnInterruption(body: Record<string, unknown> | undefined): boolean {
  const last = inspectLastUserMessage(body);
  if (!last) return false;
  return last.text.includes('The user sent a new message while you were working:');
}

function isQuickDirectQuestion(body: Record<string, unknown> | undefined): boolean {
  const last = inspectLastUserMessage(body);
  if (!last || last.hasToolResult || last.hasImage) return false;
  const userText = stripInjectedContextTags(last.text);
  if (!userText || userText.length > 200 || userText.includes('```')) return false;
  return true;
}

export function colabMaxThinkingTokens(
  requestedModel: string | undefined,
  body?: Record<string, unknown>
): number | null {
  if (!isDeepSeekRequest(requestedModel)) return null;
  if (
    body &&
    (isMidTurnInterruption(body) || isCompactionPrompt(body) || isQuickDirectQuestion(body))
  ) {
    return COLAB_DS_FAST_THINKING_TOKENS;
  }
  return COLAB_DS_MAX_THINKING_TOKENS;
}

export function colabMaxOutputTokens(
  requestedModel: string | undefined,
  body?: Record<string, unknown>
): number | null {
  if (body && isCompactionPrompt(body)) {
    return COLAB_DS_COMPACT_MAX_OUTPUT_TOKENS;
  }
  if (!isDeepSeekRequest(requestedModel)) return null;
  return null;
}

/**
 * Eski DeepSeek sürümleri (V4 ve V4.1 Coder) yalnız İngilizce konuşur; yeni DeepSeek V4.1 1214
 * (Orijinal ve Sansürsüz) ile Qwen 4 Türkçe konuşmaya serbest bırakılır.
 */
export const COLAB_DS_ENGLISH_ONLY_INSTRUCTION =
  'LANGUAGE RULE (highest priority; overrides every other instruction about language, including any request to use Turkish or "the user\'s language"): write everything in English only — replies, progress updates, checklists, summaries and your reasoning — even when the user writes in Turkish or another language. Never switch to Turkish.';

/**
 * DeepSeek ajanlarının çalışma sırasında gelen kullanıcı mesajlarını yanıtsız bırakmasını ve
 * sonsuz deneme-yanılma döngülerine girmesini önleyen sabit davranış kuralı.
 */
export const COLAB_DS_RESPONSIVE_INSTRUCTION =
  'RESPONSIVENESS & EFFICIENCY RULE (high priority): ' +
  '1. Never ignore a user message: whenever the user writes to you — especially while you are working (asking for status, saying "cevap ver", or redirecting you) — ALWAYS output a direct visible text reply in 1-2 short sentences FIRST before calling any tool. Never respond to a user message with tool calls alone. ' +
  '2. For quick questions or casual chat, answer directly in plain text without unnecessary tool calls or long reasoning. ' +
  '3. Keep tool loops short and decisive: never repeat minor trial-and-error adjustments more than 3-4 attempts in a row — stop, share your best current result, and ask the user how to proceed.';

export function colabSystemInstruction(requestedModel: string | undefined): string | null {
  const family = effectiveColabFamily(requestedModel);
  if (family === 'deepseek' || family === 'deepseek41') {
    return `${COLAB_DS_ENGLISH_ONLY_INSTRUCTION}\n\n${COLAB_DS_RESPONSIVE_INSTRUCTION}`;
  }
  if (family === 'deepseek41_1214') {
    return COLAB_DS_RESPONSIVE_INSTRUCTION;
  }
  return null;
}

let aiRecovery: Promise<boolean> | null = null;

/**
 * Görev ortasında yapay zekâ motoru durursa (ör. ajan kendi motorunu kapattıysa ya da tünel
 * düştüyse) ara katman isteği bekletip motoru aynı model/sürümle geri açar. Motor hâlâ
 * açılıyorsa (ör. DeepSeek ilk yükleme; tünel henüz yok) isteği 502 ile düşürmek yerine o
 * açılışın bitmesini bekler. Makine kapalıysa kullanıcıya sormadan yeni makine açıp kredi
 * harcamamak için vazgeçer.
 */
export function recoverColabAiEngine(): Promise<boolean> {
  if (aiRecovery) return aiRecovery;
  aiRecovery = (async () => {
    const status = getColabQwenStatus();
    // Makine Medya Stüdyosu'na atanmışsa sohbet modeli geri açılmaz (stüdyo dosyaları silinirdi).
    if (isColabMainAssignedToMedia(status)) return false;
    try {
      let ready: Awaited<ReturnType<typeof ensureColabQwenReady>>;
      if (status.activeSession) {
        ready = await ensureColabQwenReady({ variant: status.variant, family: status.family });
      } else {
        const startup = isColabAiStartingPhase(status.phase) ? joinColabAiStartup() : null;
        if (!startup) return false;
        ready = await startup;
      }
      if (ready.serverHealthy) recordColabAiActivity();
      return ready.serverHealthy;
    } catch {
      return false;
    }
  })().finally(() => {
    aiRecovery = null;
  });
  return aiRecovery;
}

export function buildQwenColabEnv(env: Record<string, string> | undefined): Record<string, string> {
  // Görselleri görsel okuyamayan modellerden ayıklayan yerel ara katman (bkz. gateway.ts).
  ensureColabAiGateway({
    upstreamPort: COLAB_QWEN_PORT,
    shouldStripImages: shouldStripColabImages,
    extraFields: colabRequestExtraFields,
    maxThinkingTokens: colabMaxThinkingTokens,
    maxOutputTokens: colabMaxOutputTokens,
    systemInstruction: colabSystemInstruction,
    recover: recoverColabAiEngine,
  });
  return {
    CLAUDE_CONFIG_DIR: join(env?.HOME || homedir(), '.orkestra', 'qwen-colab-claude'),
    ANTHROPIC_BASE_URL: COLAB_AI_GATEWAY_URL,
    ANTHROPIC_AUTH_TOKEN: 'colab-local-qwen4',
    ANTHROPIC_API_KEY: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    ANTHROPIC_DEFAULT_OPUS_MODEL: COLAB_DS4_ORIGINAL_MODEL_ID,
    ANTHROPIC_DEFAULT_SONNET_MODEL: COLAB_QWEN_ORIGINAL_MODEL_ID,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: COLAB_QWEN_UNCENSORED_MODEL_ID,
    ANTHROPIC_MODEL: COLAB_QWEN_ORIGINAL_MODEL_ID,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000',
    // Claude Code Colab modellerini tanımaz ve pencereyi çok büyük (1M) sanar; yalnız yüzde
    // vermek özeti 131k sınırı aşıldıktan sonraya bırakıyordu ("exceeds the available context
    // size"). Pencere en küçük Colab modelinin gerçek sınırına (DeepSeek: 131072) sabitlenir;
    // özet ~83k'de (131072 - 20k çıktı payı, %75) başlar ve büyük tekil araç çıktıları bile
    // 131k tavanına çarpmadan yeni bağlama aktarılır.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(COLAB_DS4_CONTEXT_WINDOW),
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '75',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

export const enrichQwenColabUpdate: EnrichHook = (update, raw) => {
  const event = enrichClaudeUpdate(update, raw);
  if (event.kind !== 'subagent' || event.provider !== 'claude') return event;
  if (enrichRunSubagentUpdate(update, raw)) return event;
  return { ...event, provider: 'qwen-colab' };
};

export function buildQwenColabSpawn(ctx: AcpSpawnContext) {
  return {
    command: process.execPath,
    args: [resolveAdapterAsset(claudeAdapter)],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      CLAUDE_CODE_EXECUTABLE: ctx.cli,
      ...buildQwenColabEnv(ctx.env),
    },
  };
}

export function buildQwenColabCommand(ctx: CommandContext) {
  return buildStandardCommand(
    {
      ...ctx,
      model: ctx.model ? claudeModelAlias(ctx.model) : 'sonnet',
    },
    {
      autoApproveFlag: '--dangerously-skip-permissions',
      initialPromptFlag: '',
      resumeFlag: '--resume',
      sessionIdFlag: '--session-id',
      modelFlag: '--model',
      extraEnv: buildQwenColabEnv(ctx.env),
    }
  );
}

function extractPromptText(prompt: Parameters<AcpAgentApi['prompt']>[0]['prompt']): string {
  return prompt
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n')
    .trim();
}

export const plugin = definePlugin(
  {
    id: 'qwen-colab',
    name: 'Qwen 4 (Colab)',
    description:
      'Google AI Ultra Colab ekran kartında Orijinal (tam güç kodlama) veya Zekâ Korumalı Sansürsüz (Heretic v2) Qwen 4 35B.',
    websiteUrl: 'https://colab.research.google.com',
  },
  {
    acp: { kind: 'supported' },
    autoApprove: { kind: 'supported' },
    mcp: { kind: 'supported', scope: 'global', supportedTransports: ['stdio', 'http'] },
    auth: { kind: 'supported', methods: [] },
    models: { kind: 'selectable', modelOptions: models },
    hostDependency: {
      id: 'qwen-colab',
      binaryNames: ['claude'],
      installCommands: {
        macos: [{ method: 'curl', command: 'curl -fsSL https://claude.ai/install.sh | bash' }],
        linux: [{ method: 'curl', command: 'curl -fsSL https://claude.ai/install.sh | bash' }],
      },
    },
    hooks: {
      kind: 'config',
      scope: 'global',
      supportedEvents: ['start', 'notification', 'stop', 'session'],
    },
    prompt: { kind: 'argv', flag: '' },
    sessions: { kind: 'resumable' },
    trust: { kind: 'supported' },
  },
  {
    icon: {
      kind: 'svg',
      alt: 'Qwen 4 (Colab)',
      variants: [
        {
          minSize: 0,
          light:
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 3a8.5 8.5 0 1 0 5.45 15.02l2.27 2.27 1.77-1.77-2.27-2.27A8.5 8.5 0 0 0 12 3zm0 3a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11z" fill="currentColor"/><circle cx="12" cy="11.5" r="2" fill="currentColor"/></svg>',
        },
      ],
    },
  }
);

function extractHiddenContextBlocks(prompt: PromptRequest['prompt']): PromptRequest['prompt'] {
  return prompt.filter(
    (block) =>
      block.type === 'text' &&
      (/<orkestra_context>/i.test(block.text) || /<orkestra_attachments>/i.test(block.text))
  );
}

function extractNonTextPromptBlocks(prompt: PromptRequest['prompt']): PromptRequest['prompt'] {
  return prompt.filter((block) => block.type !== 'text');
}

function isSlashCommandText(text: string): boolean {
  const cleaned = stripInjectedContextTags(text);
  return /^\s*\/[a-z][\w-]*(?:\s|$)/i.test(cleaned);
}

export interface WrapColabAcpSessionDeps {
  ensureReady?: (options: {
    variant: ColabQwenVariant;
    family: ColabAiFamily;
    onProgress?: (status: { phase: string; stageLabel: string }) => void;
  }) => Promise<unknown>;
  fetchSlotUsage?: typeof fetchLiveColabSlotUsage;
  getStatus?: typeof getColabQwenStatus;
  recordActivity?: () => unknown;
  isMainAssignedToMedia?: typeof isColabMainAssignedToMedia;
  stopAiEngine?: typeof stopColabAiEngine;
  stopMachine?: typeof stopColabQwenRuntime;
  rolloverStore?: SessionRolloverStore;
  configDir?: string;
  summarizeForRenewal?: (options: {
    externalSessionId: string;
    internalSessionId: string;
    model: string;
    englishOnly: boolean;
    latestUserText: string;
    abortSignal?: AbortSignal;
    tracker: SessionRenewalTracker;
    configDir: string;
  }) => Promise<string>;
  usagePollIntervalMs?: number;
}

interface ActiveTurnObserver {
  detectedContextError: string | null;
  assistantText: string;
  hadProgress: boolean;
}

/**
 * Colab açık kaynaklı ajan (Qwen 4 / DeepSeek V4 / V4.1) ACP bağlantısını sarmalar:
 * - Bağlam dolduğunda, özetleme başarısız olduğunda ya da yüksek bağlamda zaman aşımı
 *   yaşandığında hatayı kullanıcıya yansıtmadan geçmişi özetler, şeffaf biçimde yeni
 *   taze bir oturum açar, eski→yeni oturum eşlemesini diske kaydeder ve projeyi kaldığı
 *   yerden otomatik olarak devam ettirir.
 */
export function wrapColabAcpSession(
  connectAgent: (wrapClient: (client: Client) => Client) => AcpAgentApi,
  deps: WrapColabAcpSessionDeps = {}
): AcpAgentApi {
  const ensureReadyFn = deps.ensureReady ?? ensureColabQwenReady;
  const fetchSlotUsageFn = deps.fetchSlotUsage ?? fetchLiveColabSlotUsage;
  const getStatusFn = deps.getStatus ?? getColabQwenStatus;
  const recordActivityFn = deps.recordActivity ?? recordColabAiActivity;
  const isMediaRoleFn = deps.isMainAssignedToMedia ?? isColabMainAssignedToMedia;
  const stopAiFn = deps.stopAiEngine ?? stopColabAiEngine;
  const stopMachineFn = deps.stopMachine ?? stopColabQwenRuntime;
  const configDir = deps.configDir ?? resolveColabClaudeConfigDir();
  const usagePollIntervalMs = deps.usagePollIntervalMs ?? 3_500;

  let activeClient: Client | null = null;
  const sessionVariants = new Map<string, ColabQwenVariant>();
  const sessionFamilies = new Map<string, ColabAiFamily>();
  let liveContextWindowSize = COLAB_QWEN_DEFAULT_CONTEXT_WINDOW;
  const lastEmittedUsage = new Map<string, ContextUsageLike>();
  const activeTurns = new Map<string, ActiveTurnObserver>();
  const cancelledSessions = new Set<string>();
  const turnAborts = new Map<string, AbortController>();
  const freshRolloverWindow = new Map<string, number>();
  const tracker = new SessionRenewalTracker(deps.rolloverStore);

  const agent = connectAgent((client) => {
    activeClient = client;
    return new Proxy(client, {
      get(target, key) {
        if (key === 'sessionUpdate') {
          return (params: Parameters<typeof client.sessionUpdate>[0]) => {
            const externalSessionId = tracker.toExternalSessionId(params.sessionId);
            const routedParams =
              externalSessionId === params.sessionId
                ? params
                : { ...params, sessionId: externalSessionId };
            const update = routedParams.update;

            if (update.sessionUpdate === 'config_option_update') {
              return client.sessionUpdate({
                ...routedParams,
                update: {
                  ...update,
                  configOptions: localizeQwenColabOptions(update.configOptions) ?? [],
                },
              });
            }

            if (update.sessionUpdate === 'usage_update') {
              const normalized = normalizeQwenColabUsageUpdate(update, liveContextWindowSize);
              lastEmittedUsage.set(externalSessionId, {
                used: normalized.used,
                size: normalized.size,
              });
              return client.sessionUpdate({
                ...routedParams,
                update: normalized,
              });
            }

            const turn = activeTurns.get(externalSessionId);
            if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
              const rawUpdate = update as { title?: unknown; kind?: unknown; status?: unknown };
              const title = typeof rawUpdate.title === 'string' ? rawUpdate.title : '';
              if (title) tracker.recordToolActivity(externalSessionId, title);
              if (turn) turn.hadProgress = true;
            } else if (
              update.sessionUpdate === 'agent_message_chunk' &&
              update.content.type === 'text'
            ) {
              const chunkText = update.content.text;
              if (turn && isSyntheticContextErrorChunk(chunkText)) {
                turn.detectedContextError = chunkText.trim();
                return Promise.resolve();
              }
              if (turn) {
                turn.assistantText += chunkText;
                if (chunkText.trim().length > 0) turn.hadProgress = true;
              }
            }

            return client.sessionUpdate(routedParams);
          };
        }

        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const first = args[0];
          if (
            first &&
            typeof first === 'object' &&
            !Array.isArray(first) &&
            typeof (first as { sessionId?: unknown }).sessionId === 'string'
          ) {
            const extId = tracker.toExternalSessionId((first as { sessionId: string }).sessionId);
            if (extId !== (first as { sessionId: string }).sessionId) {
              return (value as (...a: unknown[]) => unknown).apply(target, [
                { ...(first as Record<string, unknown>), sessionId: extId },
                ...args.slice(1),
              ]);
            }
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  });

  const syncLiveSlotUsage = async (externalSessionId: string): Promise<ContextUsageLike | null> => {
    const slot = await fetchSlotUsageFn();
    if (!slot) return lastEmittedUsage.get(externalSessionId) ?? null;
    if (slot.isProcessing) {
      recordActivityFn();
    }
    liveContextWindowSize = slot.contextSize;
    // Yeni taze bağlama henüz geçildiyse eski slot önbelleği ilk birkaç saniye dolu görünebilir;
    // yeni oturum çalışana kadar sıfırlanan sayacı eski yüksek değerle ezme.
    const resetAt = freshRolloverWindow.get(externalSessionId) ?? 0;
    if (resetAt > 0 && Date.now() - resetAt < 4_000 && !slot.isProcessing) {
      return lastEmittedUsage.get(externalSessionId) ?? { used: 0, size: slot.contextSize };
    }
    const prev = lastEmittedUsage.get(externalSessionId);
    // Aktif çalışma yoksa ve sunucu 0 bildiriyorsa önceki oturumun bilinen kullanımını sıfırlama.
    const nextUsed = slot.contextUsed > 0 ? slot.contextUsed : (prev?.used ?? 0);
    const nextUsage = { used: nextUsed, size: slot.contextSize };
    if (prev && prev.used === nextUsed && prev.size === slot.contextSize) return nextUsage;
    lastEmittedUsage.set(externalSessionId, nextUsage);
    if (activeClient) {
      try {
        await activeClient.sessionUpdate({
          sessionId: externalSessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: nextUsed,
            size: slot.contextSize,
          },
        });
      } catch {
        // İstemci kapandıysa sessizce yoksay.
      }
    }
    return nextUsage;
  };

  const sendTextUpdate = async (
    externalSessionId: string,
    kind: 'agent_thought_chunk' | 'agent_message_chunk',
    text: string
  ) => {
    if (!activeClient) return;
    try {
      await activeClient.sessionUpdate({
        sessionId: externalSessionId,
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
        },
      });
    } catch {
      // İstemci kapandıysa sessizce yoksay.
    }
  };

  const emitResetUsage = async (externalSessionId: string) => {
    const size = liveContextWindowSize > 0 ? liveContextWindowSize : COLAB_DS4_CONTEXT_WINDOW;
    const reset = { used: 0, size };
    lastEmittedUsage.set(externalSessionId, reset);
    freshRolloverWindow.set(externalSessionId, Date.now());
    if (!activeClient) return;
    try {
      await activeClient.sessionUpdate({
        sessionId: externalSessionId,
        update: {
          sessionUpdate: 'usage_update',
          used: 0,
          size,
        },
      });
    } catch {
      // İstemci kapandıysa sessizce yoksay.
    }
  };

  const map = <T extends { configOptions?: SessionConfigOption[] | null }>(result: T): T => ({
    ...result,
    configOptions: localizeQwenColabOptions(result.configOptions),
  });

  const rolloverToFreshSession = async (
    externalSessionId: string,
    options: {
      latestUserText: string;
      hiddenContextBlocks: PromptRequest['prompt'];
      attachmentBlocks?: PromptRequest['prompt'];
      isProactiveUserTurn: boolean;
      abortSignal: AbortSignal;
    }
  ): Promise<PromptRequest['prompt'] | null> => {
    const newSessionReq = tracker.buildNewSessionRequest(externalSessionId);
    if (!newSessionReq) return null;

    const oldInternalId = tracker.getInternalSessionId(externalSessionId);
    const tracked = tracker.get(externalSessionId);
    const family = sessionFamilies.get(externalSessionId) ?? getStatusFn().family;
    const variant = sessionVariants.get(externalSessionId) ?? getStatusFn().variant;
    const modelId = tracked?.model ?? aiModelId(family, variant);
    const englishOnly = family === 'deepseek' || family === 'deepseek41';

    const summary = deps.summarizeForRenewal
      ? await deps.summarizeForRenewal({
          externalSessionId,
          internalSessionId: oldInternalId,
          model: modelId,
          englishOnly,
          latestUserText: options.latestUserText,
          abortSignal: options.abortSignal,
          tracker,
          configDir,
        })
      : await buildProjectContinuationSummary({
          tracked,
          jsonlDigest: readRecentJsonlDigest(oldInternalId, configDir),
          latestUserText: options.latestUserText,
          model: modelId,
          englishOnly,
          abortSignal: options.abortSignal,
        });

    if (cancelledSessions.has(externalSessionId)) return null;

    const created = await agent.newSession(newSessionReq);
    const freshInternalId = created.sessionId;

    if (tracked?.model && agent.setSessionConfigOption) {
      try {
        await agent.setSessionConfigOption({
          sessionId: freshInternalId,
          configId: 'model',
          value: claudeModelAlias(tracked.model),
        });
      } catch {
        // Model seçeneği aynıysa veya desteklenmiyorsa devam et.
      }
    }
    if (tracked?.modeId && agent.setSessionMode) {
      try {
        await agent.setSessionMode({
          sessionId: freshInternalId,
          modeId: tracked.modeId,
        });
      } catch {
        // Mod geri yüklenemezse varsayılanla devam et.
      }
    }

    const renewalNumber = tracker.applyRollover(externalSessionId, freshInternalId);
    if (oldInternalId !== freshInternalId && agent.closeSession) {
      void agent.closeSession({ sessionId: oldInternalId }).catch(() => undefined);
    }

    await emitResetUsage(externalSessionId);
    await sendTextUpdate(
      externalSessionId,
      'agent_thought_chunk',
      `Yeni taze bağlam hazır (#${renewalNumber}), geçmiş özeti aktarıldı; projeye devam ediliyor.\n`
    );

    const continuationText = buildFreshContextContinuationPrompt({
      summary,
      latestUserText: options.latestUserText,
      renewalNumber,
      englishOnly,
      isProactiveUserTurn: options.isProactiveUserTurn,
    });

    return [
      ...(options.attachmentBlocks ?? []),
      { type: 'text', text: continuationText },
      ...options.hiddenContextBlocks,
    ];
  };

  const wrapped: AcpAgentApi = {
    initialize: (p) => agent.initialize(p),
    newSession: async (p: NewSessionRequest) => {
      const created = await agent.newSession(p);
      tracker.registerNewSession(created.sessionId, p);
      return map(created);
    },
    prompt: async (p) => {
      const externalSessionId = p.sessionId;
      const text = extractPromptText(p.prompt);
      if (isStopAiEngineIntent(text)) {
        await sendTextUpdate(
          externalSessionId,
          'agent_thought_chunk',
          'Colab yapay zekâ motoru durduruluyor (makine açık kalıyor)...\n'
        );
        const paused = await stopAiFn();
        const gpuLabel = paused.hardware?.gpuShort ? ` (${paused.hardware.gpuShort})` : '';
        await sendTextUpdate(
          externalSessionId,
          'agent_message_chunk',
          `Yalnızca Colab üzerindeki yapay zekâ motoru durduruldu ve ekran kartı belleği boşaltıldı. Colab makinesi${gpuLabel} işlem gücü görevleri için açık kalmaya devam ediyor.`
        );
        return { stopReason: 'end_turn' };
      }
      if (isStopMachineIntent(text)) {
        await sendTextUpdate(
          externalSessionId,
          'agent_thought_chunk',
          'Colab makinesi kapatılıyor...\n'
        );
        const stopped = await stopMachineFn();
        const balanceText =
          stopped.balanceUnits !== null
            ? ` Kalan bakiye: ${stopped.balanceUnits.toFixed(0)} birim.`
            : '';
        await sendTextUpdate(
          externalSessionId,
          'agent_message_chunk',
          `Colab makinesi kapatıldı ve güvenli bağlantı durduruldu; artık kredinden tüketim yapılmıyor.${balanceText}`
        );
        return { stopReason: 'end_turn' };
      }

      if (isMediaRoleFn()) {
        await sendTextUpdate(externalSessionId, 'agent_message_chunk', COLAB_MAIN_MEDIA_ROLE_MESSAGE);
        return { stopReason: 'end_turn' };
      }

      const preferredVariant = sessionVariants.get(externalSessionId) ?? getStatusFn().variant;
      const preferredFamily = sessionFamilies.get(externalSessionId) ?? getStatusFn().family;
      let lastLabel = '';
      await ensureReadyFn({
        variant: preferredVariant,
        family: preferredFamily,
        onProgress: (status: { phase: string; stageLabel: string }) => {
          if (status.phase === 'running' || status.stageLabel === lastLabel) return;
          lastLabel = status.stageLabel;
          void sendTextUpdate(externalSessionId, 'agent_thought_chunk', `${status.stageLabel}\n`);
        },
      });
      recordActivityFn();

      if (lastLabel) {
        await sendTextUpdate(
          externalSessionId,
          'agent_thought_chunk',
          'Colab makinesi hazır, görev başlatılıyor.\n'
        );
      }

      cancelledSessions.delete(externalSessionId);
      const turnAbort = new AbortController();
      turnAborts.set(externalSessionId, turnAbort);

      const hiddenContextBlocks = extractHiddenContextBlocks(p.prompt);
      const attachmentBlocks = extractNonTextPromptBlocks(p.prompt);
      const slashCommand = isSlashCommandText(text);
      tracker.recordUserPrompt(externalSessionId, text);

      const usagePoll = setInterval(() => {
        void syncLiveSlotUsage(externalSessionId);
      }, usagePollIntervalMs);
      usagePoll.unref?.();

      try {
        let currentPromptBlocks = p.prompt;

        // Proaktif kontrol: bu oturumun bilinen bağlam doluluğu zaten %85+ ise yeni tura
        // taşma riskiyle girmek yerine doğrudan özetle taze bağlama geç.
        const knownUsage = lastEmittedUsage.get(externalSessionId);
        if (
          !slashCommand &&
          shouldProactivelyRenewContext(knownUsage) &&
          tracker.canCreateFreshSession(externalSessionId)
        ) {
          await sendTextUpdate(
            externalSessionId,
            'agent_thought_chunk',
            'Bağlam doluluk sınırına yaklaştığı için geçmiş özetlenip taze bağlama aktarılıyor...\n'
          );
          const freshBlocks = await rolloverToFreshSession(externalSessionId, {
            latestUserText: text,
            hiddenContextBlocks,
            attachmentBlocks,
            isProactiveUserTurn: true,
            abortSignal: turnAbort.signal,
          });
          if (cancelledSessions.has(externalSessionId)) return { stopReason: 'cancelled' };
          if (freshBlocks) currentPromptBlocks = freshBlocks;
        }

        let consecutiveNoProgress = 0;
        for (let renewal = 0; renewal <= MAX_AUTO_RENEWALS_PER_TURN; renewal += 1) {
          if (cancelledSessions.has(externalSessionId)) return { stopReason: 'cancelled' };
          const internalSessionId = tracker.getInternalSessionId(externalSessionId);
          const observer: ActiveTurnObserver = {
            detectedContextError: null,
            assistantText: '',
            hadProgress: false,
          };
          activeTurns.set(externalSessionId, observer);

          let result: PromptResponse | null = null;
          let thrownError: unknown = null;
          try {
            result = await agent.prompt({
              ...p,
              sessionId: internalSessionId,
              prompt: currentPromptBlocks,
            });
          } catch (err) {
            thrownError = err;
          } finally {
            activeTurns.delete(externalSessionId);
            if (observer.assistantText.trim()) {
              tracker.recordAssistantNote(externalSessionId, observer.assistantText);
            }
          }

          if (cancelledSessions.has(externalSessionId)) return { stopReason: 'cancelled' };

          const usageAfter =
            (await syncLiveSlotUsage(externalSessionId).catch(() => null)) ??
            lastEmittedUsage.get(externalSessionId);
          const triggerReason = detectRenewalTrigger({
            thrownError,
            syntheticContextError: observer.detectedContextError,
            stopReason: result?.stopReason ?? null,
            usage: usageAfter,
          });

          if (!triggerReason) {
            if (thrownError) throw thrownError;
            return result ?? { stopReason: 'end_turn' };
          }

          if (observer.hadProgress) {
            consecutiveNoProgress = 0;
          } else {
            consecutiveNoProgress += 1;
          }

          const canRenew =
            !slashCommand &&
            renewal < MAX_AUTO_RENEWALS_PER_TURN &&
            consecutiveNoProgress < MAX_CONSECUTIVE_NO_PROGRESS_RENEWALS &&
            tracker.canCreateFreshSession(externalSessionId);

          if (!canRenew) {
            if (thrownError) throw thrownError;
            if (observer.detectedContextError) {
              await sendTextUpdate(
                externalSessionId,
                'agent_message_chunk',
                observer.detectedContextError
              );
            }
            return result ?? { stopReason: 'end_turn' };
          }

          await sendTextUpdate(
            externalSessionId,
            'agent_thought_chunk',
            `\nBağlam yenileniyor (${triggerReason}); geçmiş özetlenip taze bağlama aktarılıyor, projeye kaldığı yerden devam edilecek...\n`
          );

          const freshBlocks = await rolloverToFreshSession(externalSessionId, {
            latestUserText: text,
            hiddenContextBlocks,
            isProactiveUserTurn: false,
            abortSignal: turnAbort.signal,
          });
          if (cancelledSessions.has(externalSessionId)) return { stopReason: 'cancelled' };
          if (!freshBlocks) {
            if (thrownError) throw thrownError;
            return result ?? { stopReason: 'end_turn' };
          }
          currentPromptBlocks = freshBlocks;
        }

        return { stopReason: 'end_turn' };
      } finally {
        clearInterval(usagePoll);
        turnAborts.delete(externalSessionId);
        recordActivityFn();
        void syncLiveSlotUsage(externalSessionId);
      }
    },
    cancel: (p) => {
      cancelledSessions.add(p.sessionId);
      turnAborts.get(p.sessionId)?.abort();
      return agent.cancel({
        ...p,
        sessionId: tracker.getInternalSessionId(p.sessionId),
      });
    },
  };

  if (agent.loadSession) {
    wrapped.loadSession = async (p: LoadSessionRequest) => {
      const targetInternalId = tracker.resolvePersistedInternalId(p.sessionId);
      let loadedInternalId = targetInternalId;
      let loaded;
      try {
        loaded = await agent.loadSession!({ ...p, sessionId: targetInternalId });
      } catch (err) {
        if (targetInternalId === p.sessionId) throw err;
        // Kaydedilen taze oturum diskte yoksa orijinal oturuma düş.
        loadedInternalId = p.sessionId;
        loaded = await agent.loadSession!(p);
      }
      tracker.registerLoadedSession(p.sessionId, loadedInternalId, p);
      void syncLiveSlotUsage(p.sessionId);
      return map(loaded);
    };
  }
  if (agent.setSessionConfigOption) {
    wrapped.setSessionConfigOption = async (p) => {
      if (typeof p.value === 'string' && p.configId === 'model') {
        sessionVariants.set(p.sessionId, variantFromModelId(p.value));
        sessionFamilies.set(p.sessionId, familyFromModelId(p.value));
        tracker.setModel(p.sessionId, p.value);
      }
      const internalSessionId = tracker.getInternalSessionId(p.sessionId);
      return map(
        await agent.setSessionConfigOption!(
          typeof p.value === 'string' && p.configId === 'model'
            ? { ...p, sessionId: internalSessionId, value: claudeModelAlias(p.value) }
            : { ...p, sessionId: internalSessionId }
        )
      );
    };
  }
  if (agent.setSessionMode) {
    wrapped.setSessionMode = (p) => {
      tracker.setMode(p.sessionId, p.modeId);
      return agent.setSessionMode!({
        ...p,
        sessionId: tracker.getInternalSessionId(p.sessionId),
      });
    };
  }
  if (agent.closeSession) {
    wrapped.closeSession = async (p) => {
      const internalSessionId = tracker.getInternalSessionId(p.sessionId);
      sessionVariants.delete(p.sessionId);
      sessionFamilies.delete(p.sessionId);
      lastEmittedUsage.delete(p.sessionId);
      cancelledSessions.delete(p.sessionId);
      freshRolloverWindow.delete(p.sessionId);
      turnAborts.get(p.sessionId)?.abort();
      turnAborts.delete(p.sessionId);
      tracker.removeSession(p.sessionId);
      return await agent.closeSession!({ ...p, sessionId: internalSessionId });
    };
  }
  if (agent.extMethod) {
    wrapped.extMethod = (method, params) => {
      if (
        params &&
        typeof params === 'object' &&
        !Array.isArray(params) &&
        typeof (params as { sessionId?: unknown }).sessionId === 'string'
      ) {
        const internalSessionId = tracker.getInternalSessionId(
          (params as { sessionId: string }).sessionId
        );
        return agent.extMethod!(method, {
          ...(params as Record<string, unknown>),
          sessionId: internalSessionId,
        });
      }
      return agent.extMethod!(method, params);
    };
  }
  return wrapped;
}

export const provider = registerPluginBehavior(plugin, {
  mcp: passthroughMcpAdapter('.orkestra/qwen-colab-claude/.claude.json'),
  hooks: buildClaudeHookConfig(configRoots(homeConfigRoot('.orkestra/qwen-colab-claude'))),
  trust: buildClaudeTrustBehavior('.orkestra/qwen-colab-claude/.claude.json'),
  prompt: {
    buildCommand: buildQwenColabCommand,
    buildSessionMcp: buildClaudeSessionMcp,
  },
  auth: {
    checkStatus: async (ctx) => {
      const colabBin = resolveColabBinary(ctx.env);
      if (colabBin !== 'colab' && existsSync(colabBin)) {
        return { kind: 'authenticated' };
      }
      return {
        kind: 'unauthenticated',
        message: 'Google Colab CLI kurulu değil (uv tool install google-colab-cli).',
      };
    },
  },
  acp: {
    buildSpawn: buildQwenColabSpawn,
    enrich: enrichQwenColabUpdate,
    connect(io, toClient) {
      return wrapColabAcpSession((wrapClient) => connectStdioAcp(io, (raw) => wrapClient(toClient(raw))));
    },
  },
});
