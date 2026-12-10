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
 * geçmesin) ve motor görev ortasında durursa onu geri açıp isteği bir kez yeniden gönderir.
 */

export const COLAB_AI_GATEWAY_PORT = 8097;
export const COLAB_AI_GATEWAY_URL = `http://127.0.0.1:${COLAB_AI_GATEWAY_PORT}`;

export const COLAB_IMAGE_PLACEHOLDER =
  '[Burada bir görsel vardı ama şu an çalışan yapay zekâ modeli görselleri göremiyor; görsel atlandı. Görselin içeriği önemliyse kullanıcıdan ne gösterdiğini yazmasını iste.]';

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
  maxThinkingTokens?: (requestedModel: string | undefined) => number | null;
  /**
   * Yukarı akışa hiç bağlanılamadığında (motor durmuş, tünel düşmüş) çağrılır. true dönerse
   * istek bir kez yeniden gönderilir; böylece görev ortasında motor kapansa da sohbet ölmez.
   */
  recover?: (requestedModel: string | undefined) => Promise<boolean>;
  port?: number;
}

/** Sınır dolduğunda modele düşünmeyi bırakıp cevaba geçmesini söyleyen not. */
export const COLAB_THINKING_BUDGET_MESSAGE =
  '\n\nYeterince düşündüm; şimdi doğrudan kullanıcının dilinde cevap veriyorum.\n';

const UNREACHABLE_MESSAGE =
  'Colab yapay zekâ sunucusuna ulaşılamadı (tünel kapalı ya da model yükleniyor).';

function sendGatewayError(res: http.ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = JSON.stringify({ type: 'error', error: { type: 'api_error', message } });
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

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
  return /^\/v1\/messages(?:[/?]|$)/.test(url ?? '') && !/^\/v1\/messages\/count_tokens/.test(url ?? '');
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
  const next: Json = { ...body, extra_params: { ...(isObject(body.extra_params) ? body.extra_params : {}), ...fields } };
  if (thinking && thinking.type === 'enabled') {
    next.thinking = { ...thinking, budget_tokens: budget };
  }
  return next;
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
    thinkingLimit = options.maxThinkingTokens ? options.maxThinkingTokens(model) : null;
  } catch {
    thinkingLimit = null;
  }
  if (thinkingLimit !== null && thinkingLimit > 0 && Array.isArray(body.messages)) {
    body = capThinking(body, thinkingLimit, anthropic);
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
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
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
