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
 * isteği bir kez yeniden gönderir ve bağlam taşmasını Claude Code'un otomatik özetlediği
 * "prompt is too long" hatasına çevirir.
 */

export const COLAB_AI_GATEWAY_PORT = 8097;
export const COLAB_AI_GATEWAY_URL = `http://127.0.0.1:${COLAB_AI_GATEWAY_PORT}`;

// Görsel ayıklanan modeller (DeepSeek) yalnız İngilizce konuşur; not da İngilizce olmalı ki
// modeli Türkçeye çekmesin.
export const COLAB_IMAGE_PLACEHOLDER =
  '[An image was here, but the running AI model cannot see images, so it was skipped. If its content matters, ask the user to describe what it shows.]';

const IMAGE_BLOCK_TYPES = new Set(['image', 'image_url', 'input_image']);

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

/**
 * llama-server bağlam sınırını aşan isteği kendi biçimiyle reddeder ("request (N tokens) exceeds
 * the available context size (M tokens)"). Claude Code bu metni tanımadığı için sohbet "İstek
 * işlenirken bir hata oluştu" ile ölüyordu. Anthropic'in "prompt is too long: N tokens > M
 * maximum" hatasına çevrilince Claude Code sohbeti kendiliğinden özetleyip yeniden dener.
 */
export function toAnthropicContextError(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const error = isObject(parsed) && isObject(parsed.error) ? parsed.error : null;
  if (!error) return null;
  const message = typeof error.message === 'string' ? error.message : '';
  const match = /\((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/.exec(
    message
  );
  if (error.type !== 'exceed_context_size_error' && !match) return null;
  const actual =
    typeof error.n_prompt_tokens === 'number' ? error.n_prompt_tokens : Number(match?.[1]);
  const limit = typeof error.n_ctx === 'number' ? error.n_ctx : Number(match?.[2]);
  if (!Number.isFinite(actual) || !Number.isFinite(limit)) return null;
  return JSON.stringify({
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: `prompt is too long: ${actual} tokens > ${limit} maximum`,
    },
  });
}

const MAX_ERROR_BODY_BYTES = 256 * 1024;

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

async function prepareBody(
  req: http.IncomingMessage,
  raw: Buffer,
  options: ColabAiGatewayOptions
): Promise<{ body: Buffer; model: string | undefined }> {
  const contentType = String(req.headers['content-type'] ?? '');
  if (raw.length === 0 || !contentType.includes('json')) return { body: raw, model: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return { body: raw, model: undefined };
  }
  if (!isObject(parsed)) return { body: raw, model: undefined };
  const model = typeof parsed.model === 'string' ? parsed.model : undefined;
  const anthropic = isAnthropicMessagesPath(req.url);
  let changed = false;
  let body: Json = parsed;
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
  return { body: changed ? Buffer.from(JSON.stringify(body), 'utf8') : raw, model };
}

export function createColabAiGatewayServer(options: ColabAiGatewayOptions): http.Server {
  const server = http.createServer((req, res) => {
    void (async () => {
      let body: Buffer;
      let model: string | undefined;
      try {
        const raw = await readBody(req);
        ({ body, model } = await prepareBody(req, raw, options));
      } catch {
        sendGatewayError(res, 400, 'İstek okunamadı.');
        return;
      }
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
            const isJson = String(upRes.headers['content-type'] ?? '').includes('json');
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
                const headers = { ...upRes.headers };
                delete headers['transfer-encoding'];
                headers['content-length'] = String(raw.length);
                res.writeHead(status, headers);
                res.end(raw);
              });
              upRes.on('error', () => res.destroy());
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
