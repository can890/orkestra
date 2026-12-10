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
  port?: number;
}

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

async function prepareBody(
  req: http.IncomingMessage,
  raw: Buffer,
  options: ColabAiGatewayOptions
): Promise<Buffer> {
  const contentType = String(req.headers['content-type'] ?? '');
  if (raw.length === 0 || !contentType.includes('json')) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return raw;
  }
  if (!isObject(parsed)) return raw;
  const model = typeof parsed.model === 'string' ? parsed.model : undefined;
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
    body = { ...body, ...extra };
    changed = true;
  }
  return changed ? Buffer.from(JSON.stringify(body), 'utf8') : raw;
}

export function createColabAiGatewayServer(options: ColabAiGatewayOptions): http.Server {
  const server = http.createServer((req, res) => {
    void (async () => {
      let body: Buffer;
      try {
        const raw = await readBody(req);
        body = await prepareBody(req, raw, options);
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
      const upstream = http.request(
        {
          host: '127.0.0.1',
          port: options.upstreamPort,
          method: req.method,
          path: req.url,
          headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        }
      );
      upstream.on('error', () => {
        sendGatewayError(
          res,
          502,
          'Colab yapay zekâ sunucusuna ulaşılamadı (tünel kapalı ya da model yükleniyor).'
        );
      });
      // İstemci (Claude Code) isteği iptal ederse üretimi de kes.
      res.on('close', () => {
        if (!res.writableFinished) upstream.destroy();
      });
      upstream.end(body);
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
