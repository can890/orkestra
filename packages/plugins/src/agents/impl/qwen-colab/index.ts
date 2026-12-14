import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Client, SessionConfigOption } from '@agentclientprotocol/sdk';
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
import { COLAB_AI_GATEWAY_URL, ensureColabAiGateway } from './gateway';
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
  const last = inspectLastUserMessage(body);
  if (!last) return false;
  return (
    /Your task is to create a detailed summary of the conversation/i.test(last.text) ||
    /summarize the conversation so far/i.test(last.text)
  );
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
  if (!isDeepSeekRequest(requestedModel)) return null;
  if (body && isCompactionPrompt(body)) {
    return COLAB_DS_COMPACT_MAX_OUTPUT_TOKENS;
  }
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
    // özet ~94k'de (131072 - 20k çıktı payı, %85) başlar ve bir sonraki tura yer kalır.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(COLAB_DS4_CONTEXT_WINDOW),
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '85',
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
      let activeClient: Client | null = null;
      const sessionVariants = new Map<string, ColabQwenVariant>();
      const sessionFamilies = new Map<string, ColabAiFamily>();
      let liveContextWindowSize = COLAB_QWEN_DEFAULT_CONTEXT_WINDOW;
      const lastEmittedUsage = new Map<string, { used: number; size: number }>();

      const agent = connectStdioAcp(io, (raw) => {
        const client = toClient(raw);
        activeClient = client;
        return new Proxy(client, {
          get(target, key) {
            if (key === 'sessionUpdate')
              return (params: Parameters<typeof client.sessionUpdate>[0]) => {
                const update = params.update;
                if (update.sessionUpdate === 'config_option_update') {
                  return client.sessionUpdate({
                    ...params,
                    update: {
                      ...update,
                      configOptions: localizeQwenColabOptions(update.configOptions) ?? [],
                    },
                  });
                }
                if (update.sessionUpdate === 'usage_update') {
                  const normalized = normalizeQwenColabUsageUpdate(update, liveContextWindowSize);
                  lastEmittedUsage.set(params.sessionId, {
                    used: normalized.used,
                    size: normalized.size,
                  });
                  return client.sessionUpdate({
                    ...params,
                    update: normalized,
                  });
                }
                return client.sessionUpdate(params);
              };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });

      const syncLiveSlotUsage = async (sessionId: string) => {
        if (!activeClient) return;
        const slot = await fetchLiveColabSlotUsage();
        if (!slot) return;
        if (slot.isProcessing) {
          recordColabAiActivity();
        }
        liveContextWindowSize = slot.contextSize;
        const prev = lastEmittedUsage.get(sessionId);
        // Aktif çalışma yoksa ve sunucu 0 bildiriyorsa önceki oturumun bilinen kullanımını sıfırlama.
        const nextUsed = slot.contextUsed > 0 ? slot.contextUsed : (prev?.used ?? 0);
        if (prev && prev.used === nextUsed && prev.size === slot.contextSize) return;
        lastEmittedUsage.set(sessionId, { used: nextUsed, size: slot.contextSize });
        try {
          await activeClient.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: nextUsed,
              size: slot.contextSize,
            },
          });
        } catch {
          // İstemci kapandıysa sessizce yoksay.
        }
      };

      const sendTextUpdate = async (
        sessionId: string,
        kind: 'agent_thought_chunk' | 'agent_message_chunk',
        text: string
      ) => {
        if (!activeClient) return;
        try {
          await activeClient.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: kind,
              content: { type: 'text', text },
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

      const wrapped: AcpAgentApi = {
        initialize: (p) => agent.initialize(p),
        newSession: async (p) => map(await agent.newSession(p)),
        prompt: async (p) => {
          const text = extractPromptText(p.prompt);
          if (isStopAiEngineIntent(text)) {
            await sendTextUpdate(
              p.sessionId,
              'agent_thought_chunk',
              'Colab yapay zekâ motoru durduruluyor (makine açık kalıyor)...\n'
            );
            const paused = await stopColabAiEngine();
            const gpuLabel = paused.hardware?.gpuShort ? ` (${paused.hardware.gpuShort})` : '';
            await sendTextUpdate(
              p.sessionId,
              'agent_message_chunk',
              `Yalnızca Colab üzerindeki yapay zekâ motoru durduruldu ve ekran kartı belleği boşaltıldı. Colab makinesi${gpuLabel} işlem gücü görevleri için açık kalmaya devam ediyor.`
            );
            return { stopReason: 'end_turn' };
          }
          if (isStopMachineIntent(text)) {
            await sendTextUpdate(
              p.sessionId,
              'agent_thought_chunk',
              'Colab makinesi kapatılıyor...\n'
            );
            const stopped = await stopColabQwenRuntime();
            const balanceText =
              stopped.balanceUnits !== null
                ? ` Kalan bakiye: ${stopped.balanceUnits.toFixed(0)} birim.`
                : '';
            await sendTextUpdate(
              p.sessionId,
              'agent_message_chunk',
              `Colab makinesi kapatıldı ve güvenli bağlantı durduruldu; artık kredinden tüketim yapılmıyor.${balanceText}`
            );
            return { stopReason: 'end_turn' };
          }

          if (isColabMainAssignedToMedia()) {
            await sendTextUpdate(p.sessionId, 'agent_message_chunk', COLAB_MAIN_MEDIA_ROLE_MESSAGE);
            return { stopReason: 'end_turn' };
          }

          const preferredVariant = sessionVariants.get(p.sessionId) ?? getColabQwenStatus().variant;
          const preferredFamily = sessionFamilies.get(p.sessionId) ?? getColabQwenStatus().family;
          let lastLabel = '';
          await ensureColabQwenReady({
            variant: preferredVariant,
            family: preferredFamily,
            onProgress: (status) => {
              if (status.phase === 'running' || status.stageLabel === lastLabel) return;
              lastLabel = status.stageLabel;
              void sendTextUpdate(p.sessionId, 'agent_thought_chunk', `${status.stageLabel}\n`);
            },
          });
          recordColabAiActivity();

          if (lastLabel) {
            await sendTextUpdate(
              p.sessionId,
              'agent_thought_chunk',
              'Colab makinesi hazır, görev başlatılıyor.\n'
            );
          }

          void syncLiveSlotUsage(p.sessionId);
          const usagePoll = setInterval(() => {
            void syncLiveSlotUsage(p.sessionId);
          }, 3_500);

          try {
            return await agent.prompt(p);
          } finally {
            clearInterval(usagePoll);
            recordColabAiActivity();
            void syncLiveSlotUsage(p.sessionId);
          }
        },
        cancel: (p) => agent.cancel(p),
      };

      if (agent.loadSession) {
        wrapped.loadSession = async (p) => {
          const loaded = map(await agent.loadSession!(p));
          void syncLiveSlotUsage(p.sessionId);
          return loaded;
        };
      }
      if (agent.setSessionConfigOption) {
        wrapped.setSessionConfigOption = async (p) => {
          if (typeof p.value === 'string' && p.configId === 'model') {
            sessionVariants.set(p.sessionId, variantFromModelId(p.value));
            sessionFamilies.set(p.sessionId, familyFromModelId(p.value));
          }
          return map(
            await agent.setSessionConfigOption!(
              typeof p.value === 'string' && p.configId === 'model'
                ? { ...p, value: claudeModelAlias(p.value) }
                : p
            )
          );
        };
      }
      if (agent.setSessionMode) wrapped.setSessionMode = (p) => agent.setSessionMode!(p);
      if (agent.closeSession) {
        wrapped.closeSession = async (p) => {
          sessionVariants.delete(p.sessionId);
          sessionFamilies.delete(p.sessionId);
          lastEmittedUsage.delete(p.sessionId);
          return await agent.closeSession!(p);
        };
      }
      if (agent.extMethod) {
        wrapped.extMethod = (method, params) => agent.extMethod!(method, params);
      }
      return wrapped;
    },
  },
});
