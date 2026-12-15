import http from 'node:http';

/**
 * Claude Code ile Colab'daki llama-server arasında duran küçük yerel ara katman.
 *
 * Neden var: DeepSeek V4 gibi görsel desteği olmayan modeller, istekte tek bir görsel bile
 * olsa (ekran görüntüsü, Read aracının döndürdüğü resim) tüm isteği "image input is not
 * supported" (HTTP 500) ile reddediyor ve ajan görevin ortasında duruyor. Bu katman,
 * yüklü model görsel okuyamıyorsa görselleri kısa bir metin notuyla değiştirir; diğer her
 * şeyi (akış dahil) olduğu gibi iletir. Görsel destekli modellerde (Qwen + mmproj) istek
 * hiç değiştirilmez.
 *
 * Ayrıca: düşünme bölümüne üst sınır koyar (model düşünürken döngüye girip cevaba hiç
 * geçmesin), motor görev ortasında durursa ya da hâlâ açılıyorsa hazır olmasını bekleyip
 * isteği bir kez yeniden gönderir, uzun prompt değerlendirmelerinde SSE keepalive göndererek
 * ConnectionIdle zaman aşımlarını engeller, özetleme (compaction) isteklerinde bağlam taşmasını
 * otomatik budayıp boş özet yanıtlarını yeniden deneme/deterministik özetle kurtarır ve normal
 * bağlam taşmasını Claude Code'un otomatik özetlediği "prompt is too long" hatasına çevirir.
 */

export const COLAB_AI_GATEWAY_PORT = 8097;
export const COLAB_AI_GATEWAY_URL = `http://127.0.0.1:${COLAB_AI_GATEWAY_PORT}`;

// Görsel ayıklanan modeller (DeepSeek) yalnız İngilizce konuşur; not da İngilizce olmalı ki
// modeli Türkçeye çekmesin.
export const COLAB_IMAGE_PLACEHOLDER =
  '[An image was here, but the running AI model cannot see images, so it was skipped. If its content matters, ask the user to describe what it shows.]';

const IMAGE_BLOCK_TYPES = new Set(['image', 'image_url', 'input_image']);

/** SSE akışı uzun süre sessiz kalırsa istemcinin ConnectionIdle ile düşmemesi için kalp atışı. */
export const DEFAULT_SSE_KEEPALIVE_MS = 15_000;

/** Özetleme isteğinde eski büyük araç çıktılarını budama eşiği (karakter). */
const COMPACTION_OLD_TOOL_RESULT_MAX_CHARS = 1_800;
const COMPACTION_RECENT_TOOL_RESULT_MAX_CHARS = 6_000;
const COMPACTION_RECENT_MESSAGES_KEEP = 4;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripBlocks(blocks: unknown[], counter: { removed: number }): unknown[] {
  return blocks.map((block) => {
    if (!isObject(block)) return block;
    if (typeof block.type === 'string' && IMAGE_BLOCK_TYPES.has(block.type)) {
      counter.removed += 1;
      return { type: 'text', text: COLAB_IMAGE_PLACEHOLDER };
    }
    // Read aracı görseli tool_result içinde döndürür.
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      return { ...block, content: stripBlocks(block.content, counter) };
    }
    return block;
  });
}

/**
 * Anthropic (/v1/messages) ve OpenAI (/v1/chat/completions) gövdelerindeki görsel bloklarını
 * metin notuna çevirir. Gövde değişmediyse aynı nesneyi döndürür.
 */
export function stripImagesFromRequestBody(body: unknown): { body: unknown; removed: number } {
  if (!isObject(body) || !Array.isArray(body.messages)) return { body, removed: 0 };
  const counter = { removed: 0 };
  const messages = body.messages.map((message) => {
    if (!isObject(message) || !Array.isArray(message.content)) return message;
    return { ...message, content: stripBlocks(message.content, counter) };
  });
  if (counter.removed === 0) return { body, removed: 0 };
  return { body: { ...body, messages }, removed: counter.removed };
}

export interface ColabAiGatewayOptions {
  /** Colab tünelinin yerel ucu (llama-server). */
  upstreamPort: number;
  /** Yüklü model görsel okuyamıyorsa true; görseller bu durumda ayıklanır. */
  shouldStripImages: (requestedModel: string | undefined) => boolean | Promise<boolean>;
  /**
   * İsteğe eklenecek alanlar (ör. llama-server'ın istek başına `lora` ayarı). Böylece her
   * sohbet kendi sürümüyle (Orijinal/Sansürsüz) çalışır ve sunucunun istem önbelleği her
   * sürümün okuduğu talimatı ayrı saklar; sürümler arasında gidip gelmek baştan okuma gerektirmez.
   */
  extraFields?: (
    requestedModel: string | undefined
  ) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>;
  /**
   * Düşünme (thinking) bölümü için üst sınır (token). Zayıf/küçültülmüş modeller düşünürken
   * kendini tekrar eden döngüye girip hiç cevaba geçmeyebiliyor; ekranda yalnız "düşünüyor"
   * kalıyordu. Sınır dolunca sunucu düşünmeyi kapatıp cevaba geçirir. null: sınır yok.
   */
  maxThinkingTokens?: (
    requestedModel: string | undefined,
    body?: Record<string, unknown>
  ) => number | null;
  /**
   * Yanıtın toplam çıkış uzunluğu için isteğe bağlı üst sınır (ör. otomatik sohbet özetlemesinin
   * binlerce kelime üretip sohbeti dakikalarca dondurmaması için). null: sınır yok.
   */
  maxOutputTokens?: (
    requestedModel: string | undefined,
    body?: Record<string, unknown>
  ) => number | null;
  /**
   * Sistem talimatının sonuna eklenecek kural (ör. DeepSeek'in yalnız İngilizce konuşması).
   * Sona eklenir ki diğer dil talimatlarını geçersiz kılsın; sabit olduğu için sunucunun istem
   * önbelleğini bozmaz. null: ekleme yok.
   */
  systemInstruction?: (requestedModel: string | undefined) => string | null;
  /**
   * Yukarı akışa hiç bağlanılamadığında (motor durmuş, tünel düşmüş) çağrılır. true dönerse
   * istek bir kez yeniden gönderilir; böylece görev ortasında motor kapansa da sohbet ölmez.
   */
  recover?: (requestedModel: string | undefined) => Promise<boolean>;
  /** Akış sırasında sessizlikte gönderilecek SSE keepalive aralığı (ms; 0: kapalı). */
  keepaliveIntervalMs?: number;
  port?: number;
}

/** Sınır dolduğunda modele düşünmeyi bırakıp cevaba geçmesini söyleyen not. */
export const COLAB_THINKING_BUDGET_MESSAGE =
  '\n\nI have thought enough; now I will answer directly.\n';

const UNREACHABLE_MESSAGE =
  'Colab yapay zekâ sunucusuna ulaşılamadı (tünel kapalı ya da model yükleniyor).';

function sendGatewayError(res: http.ServerResponse, status: number, message: string): void {
  sendGatewayJson(
    res,
    status,
    JSON.stringify({ type: 'error', error: { type: 'api_error', message } })
  );
}

function sendGatewayJson(res: http.ServerResponse, status: number, payload: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export interface ParsedContextOverflow {
  actual: number;
  limit: number;
}

/** llama-server ya da Anthropic biçimindeki bağlam taşması hatasını ayrıştırır. */
export function parseContextOverflowError(raw: string): ParsedContextOverflow | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const error = isObject(parsed) && isObject(parsed.error) ? parsed.error : null;
  if (!error) return null;
  const message = typeof error.message === 'string' ? error.message : '';
  const llamaMatch = /\((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/.exec(
    message
  );
  if (error.type === 'exceed_context_size_error' || llamaMatch) {
    const actual =
      typeof error.n_prompt_tokens === 'number' ? error.n_prompt_tokens : Number(llamaMatch?.[1]);
    const limit = typeof error.n_ctx === 'number' ? error.n_ctx : Number(llamaMatch?.[2]);
    if (Number.isFinite(actual) && Number.isFinite(limit) && limit > 0) {
      return { actual, limit };
    }
  }
  const anthropicMatch = /prompt is too long:\s*(\d+)\s*tokens\s*>\s*(\d+)/i.exec(message);
  if (anthropicMatch) {
    const actual = Number(anthropicMatch[1]);
    const limit = Number(anthropicMatch[2]);
    if (Number.isFinite(actual) && Number.isFinite(limit) && limit > 0) {
      return { actual, limit };
    }
  }
  return null;
}

/**
 * llama-server bağlam sınırını aşan isteği kendi biçimiyle reddeder ("request (N tokens) exceeds
 * the available context size (M tokens)"). Claude Code bu metni tanımadığı için sohbet "İstek
 * işlenirken bir hata oluştu" ile ölüyordu. Anthropic'in "prompt is too long: N tokens > M
 * maximum" hatasına çevrilince Claude Code sohbeti kendiliğinden özetleyip yeniden dener.
 */
export function toAnthropicContextError(raw: string): string | null {
  const overflow = parseContextOverflowError(raw);
  if (!overflow) return null;
  return JSON.stringify({
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: `prompt is too long: ${overflow.actual} tokens > ${overflow.limit} maximum`,
    },
  });
}

const MAX_ERROR_BODY_BYTES = 256 * 1024;
const MAX_COMPACTION_RESPONSE_BYTES = 512 * 1024;

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * llama-server Anthropic gövdesini (/v1/messages) OpenAI biçimine çevirirken yalnız bilinen
 * alanları taşır; `lora`, `thinking_budget_tokens` gibi llama.cpp ayarları üst seviyede
 * sessizce düşer. Bu ayarlar orada `extra_params` içinde gönderilmelidir.
 */
function isAnthropicMessagesPath(url: string | undefined): boolean {
  return (
    /^\/v1\/messages(?:[/?]|$)/.test(url ?? '') && !/^\/v1\/messages\/count_tokens/.test(url ?? '')
  );
}

function extractMessageText(message: unknown): string {
  if (!isObject(message)) return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  const parts: string[] = [];
  for (const block of message.content) {
    if (!isObject(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/**
 * İsteğin Claude Code otomatik/manuel sohbet özetlemesi (/compact) olup olmadığını saptar.
 */
export function isCompactionRequestBody(body: unknown): boolean {
  if (!isObject(body) || !Array.isArray(body.messages) || body.messages.length === 0) return false;
  for (let i = body.messages.length - 1; i >= 0; i -= 1) {
    const msg = body.messages[i];
    if (!isObject(msg) || msg.role !== 'user') continue;
    const text = extractMessageText(msg);
    if (!text) return false;
    return (
      /Your task is to create a detailed summary of the conversation/i.test(text) ||
      /summarize the conversation so far/i.test(text) ||
      /provide a detailed summary of the conversation/i.test(text) ||
      (/<analysis>[\s\S]*?<summary>/i.test(text) && /summary/i.test(text))
    );
  }
  return false;
}

function truncateMiddle(text: string, maxChars: number, marker: string): string {
  if (text.length <= maxChars) return text;
  const keepHead = Math.max(120, Math.floor(maxChars * 0.65));
  const keepTail = Math.max(80, maxChars - keepHead - marker.length);
  return `${text.slice(0, keepHead)}${marker}${text.slice(text.length - keepTail)}`;
}

function trimToolResultBlock(block: Json, maxChars: number): { block: Json; changed: boolean } {
  const marker = '\n[... trimmed for summary context ...]\n';
  if (typeof block.content === 'string') {
    if (block.content.length <= maxChars) return { block, changed: false };
    return {
      block: { ...block, content: truncateMiddle(block.content, maxChars, marker) },
      changed: true,
    };
  }
  if (Array.isArray(block.content)) {
    let changed = false;
    const nextContent = block.content.map((inner) => {
      if (
        isObject(inner) &&
        inner.type === 'text' &&
        typeof inner.text === 'string' &&
        inner.text.length > maxChars
      ) {
        changed = true;
        return { ...inner, text: truncateMiddle(inner.text, maxChars, marker) };
      }
      return inner;
    });
    return changed ? { block: { ...block, content: nextContent }, changed: true } : { block, changed: false };
  }
  return { block, changed: false };
}

/**
 * Özetleme isteklerinde eski mesajlardaki devasa araç çıktılarını kısaltır. Böylece 100k+ tokenlık
 * bir oturumun özetlenmesi 5–8 dakika yerine ~20–40 saniyede biter ve bağlam taşması riski düşer.
 */
export function pruneCompactionToolResults(
  body: Json,
  options?: { oldMaxChars?: number; recentMaxChars?: number; keepRecentMessages?: number }
): { body: Json; changed: boolean } {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { body, changed: false };
  }
  const oldMax = options?.oldMaxChars ?? COMPACTION_OLD_TOOL_RESULT_MAX_CHARS;
  const recentMax = options?.recentMaxChars ?? COMPACTION_RECENT_TOOL_RESULT_MAX_CHARS;
  const keepRecent = options?.keepRecentMessages ?? COMPACTION_RECENT_MESSAGES_KEEP;
  const recentThreshold = Math.max(0, body.messages.length - keepRecent);

  let changed = false;
  const messages = body.messages.map((msg, idx) => {
    if (!isObject(msg) || !Array.isArray(msg.content)) return msg;
    const limit = idx >= recentThreshold ? recentMax : oldMax;
    let msgChanged = false;
    const nextContent = msg.content.map((block) => {
      if (!isObject(block)) return block;
      if (block.type === 'tool_result') {
        const res = trimToolResultBlock(block, limit);
        if (res.changed) msgChanged = true;
        return res.block;
      }
      if (
        idx > 0 &&
        idx < recentThreshold &&
        block.type === 'thinking' &&
        typeof block.thinking === 'string' &&
        block.thinking.length > 600
      ) {
        msgChanged = true;
        return { ...block, thinking: truncateMiddle(block.thinking, 600, '\n[...]\n') };
      }
      return block;
    });
    if (!msgChanged) return msg;
    changed = true;
    return { ...msg, content: nextContent };
  });

  return changed ? { body: { ...body, messages }, changed: true } : { body, changed: false };
}

function hasBlockType(message: unknown, blockType: string): boolean {
  if (!isObject(message) || !Array.isArray(message.content)) return false;
  return message.content.some((b) => isObject(b) && b.type === blockType);
}

function mergeConsecutiveSameRole(messages: Json[]): Json[] {
  const out: Json[] = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (prev && prev.role === msg.role) {
      const prevBlocks = Array.isArray(prev.content)
        ? prev.content
        : [{ type: 'text', text: String(prev.content ?? '') }];
      const nextBlocks = Array.isArray(msg.content)
        ? msg.content
        : [{ type: 'text', text: String(msg.content ?? '') }];
      out[out.length - 1] = { ...prev, content: [...prevBlocks, ...nextBlocks] };
    } else {
      out.push(msg);
    }
  }
  return out;
}

function shrinkMessageContent(msg: Json, maxTextChars: number): Json {
  const marker = '\n[... trimmed ...]\n';
  if (typeof msg.content === 'string') {
    return msg.content.length > maxTextChars
      ? { ...msg, content: truncateMiddle(msg.content, maxTextChars, marker) }
      : msg;
  }
  if (!Array.isArray(msg.content)) return msg;
  return {
    ...msg,
    content: msg.content.map((block) => {
      if (!isObject(block)) return block;
      if (block.type === 'tool_result') return trimToolResultBlock(block, maxTextChars).block;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.length > maxTextChars) {
        return { ...block, text: truncateMiddle(block.text, maxTextChars, marker) };
      }
      if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 300) {
        return { ...block, thinking: truncateMiddle(block.thinking, 300, '\n[...]\n') };
      }
      return block;
    }),
  };
}

/**
 * Bağlam sınırını aşan bir `/v1/messages` gövdesini Anthropic protokol kurallarını bozmadan
 * (ilk kullanıcı hedefi, tool_use/tool_result çiftleri ve son özetleme yönergesi korunarak)
 * hedef karakter bütçesine sığdırır.
 */
export function trimMessagesToFitContext(body: Json, targetCharBudget: number): Json {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return body;
  const pruned = pruneCompactionToolResults(body, {
    oldMaxChars: 900,
    recentMaxChars: 2_400,
    keepRecentMessages: 4,
  }).body;
  const rawMessages = (pruned.messages as unknown[]).filter(isObject);
  if (rawMessages.length === 0) return pruned;

  const serializedLen = (msgs: Json[]) => JSON.stringify(msgs).length;
  if (serializedLen(rawMessages) <= targetCharBudget) {
    return { ...pruned, messages: rawMessages };
  }

  // tool_use -> tool_result çiftlerini asla bölmeden atomik gruplara ayır.
  const groups: Json[][] = [];
  for (let i = 0; i < rawMessages.length; i += 1) {
    const cur = rawMessages[i]!;
    const next = rawMessages[i + 1];
    if (
      cur.role === 'assistant' &&
      hasBlockType(cur, 'tool_use') &&
      next &&
      next.role === 'user' &&
      hasBlockType(next, 'tool_result')
    ) {
      groups.push([cur, next]);
      i += 1;
    } else {
      groups.push([cur]);
    }
  }

  if (groups.length <= 2) {
    const shrunk = rawMessages.map((m, idx) =>
      idx === rawMessages.length - 1 ? m : shrinkMessageContent(m, Math.max(800, Math.floor(targetCharBudget / 3)))
    );
    return { ...pruned, messages: mergeConsecutiveSameRole(shrunk) };
  }

  // İlk grup (ana görev) ve son grup (özetleme / son kullanıcı isteği) korunur; orta gruplar
  // en eskiden başlayarak bütçeye sığana dek düşürülür.
  const firstGroup = groups[0]!.map((m) => shrinkMessageContent(m, 5_000));
  const lastGroup = groups[groups.length - 1]!;
  const middle = groups.slice(1, -1);

  const keptTail: Json[][] = [];
  const bridgeNote: Json = {
    role: 'user',
    content:
      '[Earlier intermediate turns were omitted to fit the model context window. Preserve the original goal from the first message and summarize all remaining progress accurately.]',
  };
  let usedChars = serializedLen(firstGroup) + serializedLen(lastGroup) + JSON.stringify(bridgeNote).length;

  for (let i = middle.length - 1; i >= 0; i -= 1) {
    const g = middle[i]!;
    const gLen = serializedLen(g);
    if (usedChars + gLen <= targetCharBudget) {
      keptTail.unshift(g);
      usedChars += gLen;
    } else if (keptTail.length === 0) {
      const compactGroup = g.map((m) => shrinkMessageContent(m, 800));
      if (usedChars + serializedLen(compactGroup) <= targetCharBudget) {
        keptTail.unshift(compactGroup);
        usedChars += serializedLen(compactGroup);
      }
      break;
    } else {
      break;
    }
  }

  const droppedAny = keptTail.length < middle.length;
  let assembled: Json[] = [
    ...firstGroup,
    ...(droppedAny ? [bridgeNote] : []),
    ...keptTail.flat(),
    ...lastGroup,
  ];
  assembled = mergeConsecutiveSameRole(assembled);

  // Hâlâ bütçeyi aşıyorsa son mesaj dışındaki tüm blokları daha sıkı kırp.
  if (serializedLen(assembled) > targetCharBudget) {
    assembled = assembled.map((m, idx) =>
      idx === assembled.length - 1 ? m : shrinkMessageContent(m, 600)
    );
  }

  return { ...pruned, messages: assembled };
}

function stripContextNoise(text: string): string {
  return text
    .replace(/<orkestra_context>[\s\S]*?<\/orkestra_context>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Model özetleme sırasında boş yanıt verirse ya da tekrar taşarsa Claude Code'un oturumu
 * öldürmemesi için mesaj geçmişinden deterministik, yüksek kaliteli özet üretir.
 */
export function buildDeterministicCompactionSummary(body: Json): string {
  const messages = Array.isArray(body.messages) ? body.messages.filter(isObject) : [];
  const userGoals: string[] = [];
  const assistantNotes: string[] = [];
  const toolHistory: string[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    // Son özetleme yönergesini kullanıcı isteği gibi listeleme.
    if (i === messages.length - 1 && isCompactionRequestBody({ messages: [msg] })) continue;
    if (msg.role === 'user') {
      const cleaned = stripContextNoise(extractMessageText(msg));
      if (cleaned && cleaned.length >= 2) {
        userGoals.push(cleaned.slice(0, 400));
      }
    } else if (msg.role === 'assistant') {
      const text = stripContextNoise(extractMessageText(msg));
      if (text) assistantNotes.push(text.slice(0, 450));
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!isObject(block) || block.type !== 'tool_use') continue;
          const name = typeof block.name === 'string' ? block.name : 'tool';
          const input = isObject(block.input) ? block.input : null;
          const detail =
            typeof input?.file_path === 'string'
              ? input.file_path
              : typeof input?.path === 'string'
                ? input.path
                : typeof input?.command === 'string'
                  ? input.command.slice(0, 140)
                  : '';
          toolHistory.push(detail ? `${name}: ${detail}` : name);
        }
      }
    }
  }

  const primaryGoal = userGoals[0] ?? 'Continue the active project task.';
  const recentUsers = userGoals.slice(1).slice(-5);
  const recentAssistant = assistantNotes.slice(-6);
  const recentTools = toolHistory.slice(-15);

  const sections: string[] = [
    '<summary>',
    '## Primary Request & Goal',
    primaryGoal,
  ];
  if (recentUsers.length > 0) {
    sections.push('', '## Recent User Messages', ...recentUsers.map((u) => `- ${u}`));
  }
  if (recentTools.length > 0) {
    sections.push('', '## Recent Files & Tool Actions', ...recentTools.map((t) => `- ${t}`));
  }
  if (recentAssistant.length > 0) {
    sections.push('', '## Latest Progress & Findings', ...recentAssistant.map((a) => `- ${a}`));
  }
  sections.push(
    '',
    '## Next Step',
    'Continue immediately from the latest progress above without stopping until the task is finished.',
    '</summary>'
  );
  return sections.join('\n');
}

/** Anthropic JSON veya SSE yanıtındaki görünür metin içeriğini çıkarır (thinking hariç). */
export function extractAnthropicResponseText(raw: string, isSse: boolean): string {
  if (!isSse) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isObject(parsed) || !Array.isArray(parsed.content)) return '';
      return parsed.content
        .filter((b): b is Json => isObject(b) && b.type === 'text' && typeof b.text === 'string')
        .map((b) => String(b.text))
        .join('')
        .trim();
    } catch {
      return '';
    }
  }

  const parts: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const evt = JSON.parse(data) as unknown;
      if (!isObject(evt)) continue;
      if (
        evt.type === 'content_block_delta' &&
        isObject(evt.delta) &&
        evt.delta.type === 'text_delta' &&
        typeof evt.delta.text === 'string'
      ) {
        parts.push(evt.delta.text);
      } else if (
        evt.type === 'content_block_start' &&
        isObject(evt.content_block) &&
        evt.content_block.type === 'text' &&
        typeof evt.content_block.text === 'string' &&
        evt.content_block.text.length > 0
      ) {
        parts.push(evt.content_block.text);
      }
    } catch {
      // Bozuk tekil SSE satırını yoksay.
    }
  }
  return parts.join('').trim();
}

export function buildAnthropicSyntheticResponse(
  text: string,
  model: string,
  stream: boolean
): { contentType: string; payload: string } {
  const id = `msg_colab_summary_${Date.now()}`;
  const outTokens = Math.max(1, Math.ceil(text.length / 4));
  if (!stream) {
    return {
      contentType: 'application/json',
      payload: JSON.stringify({
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: outTokens },
      }),
    };
  }
  const events = [
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({
      type: 'content_block_stop',
      index: 0,
    })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: outTokens },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  ];
  return { contentType: 'text/event-stream; charset=utf-8', payload: events.join('') };
}

/** İstenen sınırı ve istemcinin (Claude Code) kendi bütçesini birlikte uygular. */
function capThinking(body: Json, limit: number, anthropic: boolean): Json {
  const thinking = isObject(body.thinking) ? body.thinking : null;
  if (thinking && thinking.type === 'disabled') return body;
  const asked =
    thinking && typeof thinking.budget_tokens === 'number' && thinking.budget_tokens > 0
      ? thinking.budget_tokens
      : null;
  const budget = asked === null ? limit : Math.min(asked, limit);
  const fields = {
    thinking_budget_tokens: budget,
    reasoning_budget_message: COLAB_THINKING_BUDGET_MESSAGE,
  };
  if (!anthropic) return { ...body, ...fields };
  const next: Json = {
    ...body,
    extra_params: { ...(isObject(body.extra_params) ? body.extra_params : {}), ...fields },
  };
  if (thinking && thinking.type === 'enabled') {
    next.thinking = { ...thinking, budget_tokens: budget };
  }
  return next;
}

/** Boş özet yanıtında düşünmeyi tamamen kapatarak doğrudan metin özet üretmeye zorlar. */
function disableThinkingForCompactionRetry(body: Json): Json {
  const existingExtra = isObject(body.extra_params) ? body.extra_params : {};
  const existingKwargs = isObject(existingExtra.chat_template_kwargs)
    ? existingExtra.chat_template_kwargs
    : {};
  return {
    ...body,
    thinking: { type: 'disabled' },
    max_tokens: typeof body.max_tokens === 'number' ? Math.min(body.max_tokens, 3072) : 3072,
    extra_params: {
      ...existingExtra,
      thinking_budget_tokens: 0,
      chat_template_kwargs: { ...existingKwargs, enable_thinking: false },
    },
  };
}

/** İstenen çıkış üst sınırını uygular; istemcinin daha küçük sınırı varsa korur. */
function capOutputTokens(body: Json, limit: number): Json {
  const next: Json = { ...body };
  let modified = false;
  if (typeof next.max_tokens === 'number' && next.max_tokens > limit) {
    next.max_tokens = limit;
    modified = true;
  } else if (next.max_tokens === undefined) {
    next.max_tokens = limit;
    modified = true;
  }
  if (typeof next.max_completion_tokens === 'number' && next.max_completion_tokens > limit) {
    next.max_completion_tokens = limit;
    modified = true;
  }
  return modified ? next : body;
}

/** Anthropic `system` alanının ya da OpenAI sistem mesajının sonuna talimat ekler. */
export function appendSystemInstruction(body: Json, text: string, anthropic: boolean): Json {
  if (anthropic) {
    const system = body.system;
    if (typeof system === 'string' && system.length > 0) {
      return { ...body, system: `${system}\n\n${text}` };
    }
    if (Array.isArray(system)) return { ...body, system: [...system, { type: 'text', text }] };
    return { ...body, system: text };
  }
  if (!Array.isArray(body.messages)) return body;
  const [first, ...rest] = body.messages;
  if (isObject(first) && first.role === 'system' && typeof first.content === 'string') {
    return { ...body, messages: [{ ...first, content: `${first.content}\n\n${text}` }, ...rest] };
  }
  return { ...body, messages: [{ role: 'system', content: text }, ...body.messages] };
}

interface PreparedRequest {
  body: Buffer;
  parsedBody: Json | null;
  model: string | undefined;
  isCompaction: boolean;
  stream: boolean;
}

async function prepareBody(
  req: http.IncomingMessage,
  raw: Buffer,
  options: ColabAiGatewayOptions
): Promise<PreparedRequest> {
  const contentType = String(req.headers['content-type'] ?? '');
  if (raw.length === 0 || !contentType.includes('json')) {
    return { body: raw, parsedBody: null, model: undefined, isCompaction: false, stream: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return { body: raw, parsedBody: null, model: undefined, isCompaction: false, stream: false };
  }
  if (!isObject(parsed)) {
    return { body: raw, parsedBody: null, model: undefined, isCompaction: false, stream: false };
  }
  const model = typeof parsed.model === 'string' ? parsed.model : undefined;
  const anthropic = isAnthropicMessagesPath(req.url);
  const isCompaction = anthropic && isCompactionRequestBody(parsed);
  const stream = parsed.stream === true;
  let changed = false;
  let body: Json = parsed;

  if (isCompaction) {
    const pruned = pruneCompactionToolResults(body);
    if (pruned.changed) {
      body = pruned.body;
      changed = true;
    }
  }

  let strip = false;
  try {
    strip = await options.shouldStripImages(model);
  } catch {
    strip = false;
  }
  if (strip) {
    const result = stripImagesFromRequestBody(body);
    if (result.removed > 0) {
      body = result.body as Json;
      changed = true;
    }
  }
  let extra: Record<string, unknown> | null = null;
  try {
    extra = options.extraFields ? await options.extraFields(model) : null;
  } catch {
    extra = null;
  }
  if (extra && Object.keys(extra).length > 0 && Array.isArray(body.messages)) {
    body = anthropic
      ? {
          ...body,
          extra_params: { ...(isObject(body.extra_params) ? body.extra_params : {}), ...extra },
        }
      : { ...body, ...extra };
    changed = true;
  }
  let thinkingLimit: number | null = null;
  try {
    thinkingLimit = options.maxThinkingTokens ? options.maxThinkingTokens(model, body) : null;
  } catch {
    thinkingLimit = null;
  }
  if (thinkingLimit !== null && thinkingLimit > 0 && Array.isArray(body.messages)) {
    body = capThinking(body, thinkingLimit, anthropic);
    changed = true;
  }
  let outputLimit: number | null = null;
  try {
    outputLimit = options.maxOutputTokens ? options.maxOutputTokens(model, body) : null;
  } catch {
    outputLimit = null;
  }
  if (outputLimit !== null && outputLimit > 0 && Array.isArray(body.messages)) {
    const capped = capOutputTokens(body, outputLimit);
    if (capped !== body) {
      body = capped;
      changed = true;
    }
  }
  let instruction: string | null = null;
  try {
    instruction = options.systemInstruction ? options.systemInstruction(model) : null;
  } catch {
    instruction = null;
  }
  if (instruction && Array.isArray(body.messages)) {
    body = appendSystemInstruction(body, instruction, anthropic);
    changed = true;
  }
  return {
    body: changed ? Buffer.from(JSON.stringify(body), 'utf8') : raw,
    parsedBody: body,
    model,
    isCompaction,
    stream,
  };
}

interface BufferedUpstreamResult {
  kind: 'response';
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

interface UpstreamErrorResult {
  kind: 'network_error';
}

function sendBufferedUpstream(
  req: http.IncomingMessage,
  baseHeaders: http.OutgoingHttpHeaders,
  upstreamPort: number,
  payload: Buffer,
  setActive: (r: http.ClientRequest | null) => void
): Promise<BufferedUpstreamResult | UpstreamErrorResult> {
  return new Promise((resolve) => {
    const headers: http.OutgoingHttpHeaders = {
      ...baseHeaders,
      'content-length': String(payload.length),
    };
    let settled = false;
    const finish = (value: BufferedUpstreamResult | UpstreamErrorResult) => {
      if (settled) return;
      settled = true;
      setActive(null);
      resolve(value);
    };
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: upstreamPort,
        method: req.method,
        path: req.url,
        headers,
      },
      (upRes) => {
        const chunks: Buffer[] = [];
        let size = 0;
        upRes.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size <= MAX_COMPACTION_RESPONSE_BYTES) chunks.push(chunk);
        });
        upRes.on('end', () => {
          finish({
            kind: 'response',
            status: upRes.statusCode ?? 502,
            headers: upRes.headers,
            body: Buffer.concat(chunks),
          });
        });
        upRes.on('error', () => finish({ kind: 'network_error' }));
      }
    );
    setActive(upstream);
    upstream.on('error', () => finish({ kind: 'network_error' }));
    upstream.end(payload);
  });
}

function pipeSseWithKeepalive(
  upRes: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  keepaliveMs: number
): void {
  res.writeHead(status, upRes.headers);
  res.flushHeaders();
  let timer: ReturnType<typeof setInterval> | null = null;
  const clear = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
  const arm = () => {
    clear();
    if (keepaliveMs <= 0) return;
    timer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keepalive\n\n');
      }
    }, keepaliveMs);
    timer.unref?.();
  };
  arm();
  upRes.on('data', (chunk: Buffer) => {
    arm();
    if (!res.writableEnded && !res.destroyed) {
      res.write(chunk);
    }
  });
  upRes.on('end', () => {
    clear();
    if (!res.writableEnded && !res.destroyed) res.end();
  });
  upRes.on('error', () => {
    clear();
    if (!res.destroyed) res.destroy();
  });
  res.on('close', clear);
}

export function createColabAiGatewayServer(options: ColabAiGatewayOptions): http.Server {
  const keepaliveMs = options.keepaliveIntervalMs ?? DEFAULT_SSE_KEEPALIVE_MS;

  const server = http.createServer((req, res) => {
    void (async () => {
      let prepared: PreparedRequest;
      try {
        const raw = await readBody(req);
        prepared = await prepareBody(req, raw, options);
      } catch {
        sendGatewayError(res, 400, 'İstek okunamadı.');
        return;
      }
      const { body, parsedBody, model, isCompaction, stream } = prepared;
      const headers: http.OutgoingHttpHeaders = { ...req.headers };
      headers.host = `127.0.0.1:${options.upstreamPort}`;
      delete headers['transfer-encoding'];
      if (body.length > 0 || req.method === 'POST' || req.method === 'PUT') {
        headers['content-length'] = String(body.length);
      }
      let clientGone = false;
      let active: http.ClientRequest | null = null;
      // İstemci (Claude Code) isteği iptal ederse üretimi de kes.
      res.on('close', () => {
        if (res.writableFinished) return;
        clientGone = true;
        active?.destroy();
      });

      // Özetleme (compaction) koruma hattı: bağlam taşmasında otomatik budayıp yeniden dener,
      // boş yanıt gelirse düşünmeyi kapatıp tekrar dener ve son çare deterministik özet döndürür.
      if (isCompaction && parsedBody && isAnthropicMessagesPath(req.url)) {
        let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
        let sseStarted = false;
        const stopKeepalive = () => {
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
        };
        res.on('close', stopKeepalive);
        if (stream && keepaliveMs > 0) {
          keepaliveTimer = setInterval(() => {
            if (clientGone || res.writableEnded || res.destroyed) {
              stopKeepalive();
              return;
            }
            if (!res.headersSent) {
              sseStarted = true;
              res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
              });
              res.flushHeaders();
            }
            res.write(': keepalive\n\n');
          }, keepaliveMs);
          keepaliveTimer.unref?.();
        }

        const deliverSummaryText = (text: string) => {
          stopKeepalive();
          if (clientGone || res.writableEnded || res.destroyed) return;
          const synth = buildAnthropicSyntheticResponse(text, model ?? 'colab-model', stream);
          if (!res.headersSent) {
            res.writeHead(200, {
              'content-type': synth.contentType,
              ...(stream ? { 'cache-control': 'no-cache' } : { 'content-length': String(Buffer.byteLength(synth.payload)) }),
            });
          }
          res.end(synth.payload);
        };

        let currentBodyObj: Json = parsedBody;
        let currentBuf = body;
        let recoveredOnce = false;
        let retriedNoThinking = false;
        let trimPass = 0;

        for (let attempt = 0; attempt < 5; attempt += 1) {
          if (clientGone) {
            stopKeepalive();
            return;
          }
          const result = await sendBufferedUpstream(
            req,
            headers,
            options.upstreamPort,
            currentBuf,
            (r) => {
              active = r;
            }
          );
          if (clientGone) {
            stopKeepalive();
            return;
          }
          if (result.kind === 'network_error') {
            if (!recoveredOnce && options.recover) {
              recoveredOnce = true;
              const ok = await options.recover(model).catch(() => false);
              if (ok) continue;
            }
            if (!sseStarted && !res.headersSent) {
              stopKeepalive();
              sendGatewayError(res, 502, UNREACHABLE_MESSAGE);
              return;
            }
            // SSE başlıkları zaten açıldıysa oturumu bozmak yerine deterministik özetle bitir.
            deliverSummaryText(buildDeterministicCompactionSummary(parsedBody));
            return;
          }

          const isUpSse = String(result.headers['content-type'] ?? '').includes('text/event-stream');
          const rawText = result.body.toString('utf8');

          if (result.status === 400) {
            const overflow = parseContextOverflowError(rawText);
            if (overflow && trimPass < 2) {
              trimPass += 1;
              const ratio = Math.min(0.6, Math.max(0.15, (overflow.limit * 0.56) / overflow.actual));
              const currentMsgsLen = JSON.stringify(currentBodyObj.messages ?? []).length;
              const targetChars = Math.max(10_000, Math.floor(currentMsgsLen * ratio));
              currentBodyObj = trimMessagesToFitContext(currentBodyObj, targetChars);
              currentBuf = Buffer.from(JSON.stringify(currentBodyObj), 'utf8');
              continue;
            }
          }

          if (result.status === 200) {
            const extracted = extractAnthropicResponseText(rawText, isUpSse);
            if (extracted.length >= 20) {
              stopKeepalive();
              if (sseStarted) {
                if (isUpSse) {
                  res.end(result.body);
                } else {
                  deliverSummaryText(extracted);
                }
              } else {
                const outHeaders = { ...result.headers };
                delete outHeaders['transfer-encoding'];
                outHeaders['content-length'] = String(result.body.length);
                res.writeHead(200, outHeaders);
                res.end(result.body);
              }
              return;
            }
            // Boş veya yalnızca thinking dönen özet yanıtı: düşünmeyi kapatıp bir kez yeniden dene.
            if (!retriedNoThinking) {
              retriedNoThinking = true;
              currentBodyObj = disableThinkingForCompactionRetry(currentBodyObj);
              currentBuf = Buffer.from(JSON.stringify(currentBodyObj), 'utf8');
              continue;
            }
          }

          // Tüm model denemeleri başarısız ya da boş kaldıysa deterministik özetle kesin kurtar.
          deliverSummaryText(buildDeterministicCompactionSummary(parsedBody));
          return;
        }

        deliverSummaryText(buildDeterministicCompactionSummary(parsedBody));
        return;
      }

      const send = (attempt: number): void => {
        let responded = false;
        const upstream = http.request(
          {
            host: '127.0.0.1',
            port: options.upstreamPort,
            method: req.method,
            path: req.url,
            headers,
          },
          (upRes) => {
            responded = true;
            const status = upRes.statusCode ?? 502;
            const contentType = String(upRes.headers['content-type'] ?? '');
            const isJson = contentType.includes('json');
            const isSse = contentType.includes('text/event-stream');
            if (status === 400 && isJson && isAnthropicMessagesPath(req.url)) {
              // Hata gövdesi küçüktür; bağlam taşmasıysa Claude Code'un anlayacağı biçime çevir.
              const chunks: Buffer[] = [];
              let size = 0;
              upRes.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size <= MAX_ERROR_BODY_BYTES) chunks.push(chunk);
              });
              upRes.on('end', () => {
                const raw = Buffer.concat(chunks);
                const translated =
                  size <= MAX_ERROR_BODY_BYTES
                    ? toAnthropicContextError(raw.toString('utf8'))
                    : null;
                if (translated) {
                  sendGatewayJson(res, 400, translated);
                  return;
                }
                const outHeaders = { ...upRes.headers };
                delete outHeaders['transfer-encoding'];
                outHeaders['content-length'] = String(raw.length);
                res.writeHead(status, outHeaders);
                res.end(raw);
              });
              upRes.on('error', () => res.destroy());
              return;
            }
            if (status === 200 && isSse && keepaliveMs > 0) {
              pipeSseWithKeepalive(upRes, res, status, keepaliveMs);
              return;
            }
            res.writeHead(status, upRes.headers);
            upRes.pipe(res);
          }
        );
        active = upstream;
        upstream.on('error', () => {
          if (clientGone) return;
          // Yanıt hiç başlamadıysa motor durmuş ya da tünel düşmüş olabilir: bir kez kurtar.
          if (!responded && attempt === 0 && options.recover) {
            void options
              .recover(model)
              .catch(() => false)
              .then((ok) => {
                if (clientGone) return;
                if (ok) send(1);
                else sendGatewayError(res, 502, UNREACHABLE_MESSAGE);
              });
            return;
          }
          sendGatewayError(res, 502, UNREACHABLE_MESSAGE);
        });
        upstream.end(body);
      };
      send(0);
    })();
  });
  // Uzun akışlı yanıtlar (dakikalarca süren üretim) zaman aşımına düşmesin.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
  return server;
}

let gateway: http.Server | null = null;
let gatewayStarting = false;

/**
 * Ara katmanı (bir kez) başlatır. Port doluysa (ör. aynı makinedeki başka bir Sovra süreci
 * zaten dinliyorsa) sessizce vazgeçer; bir sonraki çağrıda yeniden dener.
 */
export function ensureColabAiGateway(options: ColabAiGatewayOptions): void {
  if (gateway || gatewayStarting) return;
  gatewayStarting = true;
  const server = createColabAiGatewayServer(options);
  server.once('error', () => {
    gatewayStarting = false;
    try {
      server.close();
    } catch {
      // Zaten kapalı.
    }
  });
  server.listen(options.port ?? COLAB_AI_GATEWAY_PORT, '127.0.0.1', () => {
    gatewayStarting = false;
    gateway = server;
    server.unref();
  });
}
