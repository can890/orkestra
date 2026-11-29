// oxlint-disable-next-line typescript/triple-slash-reference -- `ws` için paket içi minimal tür bildirimi
/// <reference path="./ws.d.ts" />
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { isIP, type Socket } from 'node:net';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { REMOTE_MAX_FRAME_BYTES, REMOTE_WS_PATH, type RemoteSocket } from '../protocol';
import type { RemoteServer } from './server';

export type RemoteListenOptions = {
  /** Dinlenecek arayüz adresi; LAN/Tailscale erişimi için genelde `0.0.0.0`. */
  host: string;
  /** 0: işletim sistemi boş bir port seçer. */
  port: number;
  /**
   * Aynı anda açık en fazla TCP bağlantısı (oturumlar, bekleyen el sıkışmalar ve henüz HTTP başlığı
   * göndermemiş bağlantılar dahil). Aşan bağlantı kabul edilmeden kapatılır; böylece kimliği
   * doğrulanmamış bir bağlantı seli sürecin dosya tanıtıcılarını tüketemez.
   */
  maxConnections?: number;
  /**
   * Tek bir eş adresinden en fazla bağlantı. Verilmezse yerel ağ adresleri için
   * `DEFAULT_MAX_CONNECTIONS_PER_ADDRESS`, loopback (arkasında birçok gerçek istemci olan tünel
   * süreci) için toplamın yarısı uygulanır.
   */
  maxConnectionsPerAddress?: number;
  /** Kapanış çerçevesine yanıt vermeyen eşin soketi bu süre sonunda zorla kapatılır. */
  closeGraceMs?: number;
};

export type RemoteListener = {
  port: number;
  close(): Promise<void>;
};

export const DEFAULT_MAX_CONNECTIONS = 128;
export const DEFAULT_MAX_CONNECTIONS_PER_ADDRESS = 24;
const DEFAULT_CLOSE_GRACE_MS = 2_000;
/** Yükseltme (upgrade) isteğini bu sürede tamamlamayan bağlantı kapatılır (slowloris). */
const HTTP_HEADERS_TIMEOUT_MS = 8_000;
const HTTP_REQUEST_TIMEOUT_MS = 10_000;
const HTTP_KEEP_ALIVE_TIMEOUT_MS = 1_000;
const HTTP_CONNECTIONS_CHECK_MS = 2_000;

function isLoopbackAddress(address: string): boolean {
  const plain = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return plain === '::1' || plain.startsWith('127.');
}

function forwardedClient(headers: IncomingHttpHeaders): string | null {
  // Cloudflare her isteğe bağlanan istemcinin adresini yazar (istemcinin gönderdiğini ezer).
  const direct = headers['cf-connecting-ip'];
  let candidate: string | undefined;
  if (typeof direct === 'string') candidate = direct;
  else if (direct === undefined) {
    // Yedek: zincirin SON halkası vekilin gördüğü adrestir; öncekiler istemci tarafından uydurulabilir.
    const chain = headers['x-forwarded-for'];
    if (typeof chain === 'string') candidate = chain.split(',').at(-1);
  }
  const trimmed = candidate?.trim() ?? '';
  if (trimmed.length === 0 || trimmed.length > 45 || isIP(trimmed) === 0) return null;
  return trimmed.toLowerCase();
}

/**
 * Hız sınırı ve günlük için istemci adresi. Bağlantı loopback'ten geliyorsa karşıdaki yerel tünel
 * sürecidir (ör. `cloudflared`); tüm internet istemcileri aynı `127.0.0.1` adresiyle görünür ve
 * tek bir saldırgan herkesi kilitleyebilir. Bu durumda tünelin yazdığı gerçek istemci adresi
 * `tunnel:<ip>` olarak kullanılır. Loopback DIŞINDAKİ eşlerde başlığa asla güvenilmez (yerel ağdaki
 * bir istemci başlığı uydurarak başkasının kovasına giremez ya da kendi kilidinden kaçamaz).
 */
export function remoteClientAddress(
  peerAddress: string | undefined,
  headers: IncomingHttpHeaders
): string {
  const peer = peerAddress ?? 'unknown';
  if (!isLoopbackAddress(peer)) return peer;
  const forwarded = forwardedClient(headers);
  return forwarded ? `tunnel:${forwarded}` : peer;
}

/** `ws` ile bir `RemoteServer`'ı TCP üzerinde dinler. Port açan tek yer burasıdır. */
export async function listenRemoteServer(
  server: RemoteServer,
  options: RemoteListenOptions
): Promise<RemoteListener> {
  const maxConnections = Math.max(1, options.maxConnections ?? DEFAULT_MAX_CONNECTIONS);
  const perAddressLimit = options.maxConnectionsPerAddress ?? DEFAULT_MAX_CONNECTIONS_PER_ADDRESS;
  const loopbackLimit =
    options.maxConnectionsPerAddress ?? Math.max(1, Math.floor(maxConnections / 2));
  const closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;

  // WebSocket olmayan her istek kısa, kimliksiz bir yanıtla kapatılır.
  const httpServer = createServer(
    {
      headersTimeout: HTTP_HEADERS_TIMEOUT_MS,
      requestTimeout: HTTP_REQUEST_TIMEOUT_MS,
      keepAliveTimeout: HTTP_KEEP_ALIVE_TIMEOUT_MS,
      connectionsCheckingInterval: HTTP_CONNECTIONS_CHECK_MS,
    },
    (request, response) => {
      request.resume();
      const body = 'Upgrade Required';
      response.writeHead(426, {
        Connection: 'close',
        'Content-Type': 'text/plain',
        'Content-Length': Buffer.byteLength(body),
      });
      response.end(body);
    }
  );
  httpServer.maxConnections = maxConnections;

  const openSockets = new Set<Socket>();
  const perAddress = new Map<string, number>();
  httpServer.on('connection', (socket: Socket) => {
    const address = socket.remoteAddress ?? 'unknown';
    const key = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
    const count = perAddress.get(key) ?? 0;
    if (count >= (isLoopbackAddress(key) ? loopbackLimit : perAddressLimit)) {
      socket.destroy();
      return;
    }
    perAddress.set(key, count + 1);
    openSockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => {
      openSockets.delete(socket);
      const next = (perAddress.get(key) ?? 1) - 1;
      if (next <= 0) perAddress.delete(key);
      else perAddress.set(key, next);
    });
  });
  httpServer.on('clientError', (_error, socket) => {
    socket.destroy();
  });

  const wss = new WebSocketServer({
    server: httpServer,
    path: REMOTE_WS_PATH,
    maxPayload: REMOTE_MAX_FRAME_BYTES,
    perMessageDeflate: false,
    clientTracking: false,
  });
  wss.on('connection', (ws, request) => {
    server.handleConnection(
      adaptWebSocket(ws, request.socket, closeGraceMs),
      remoteClientAddress(request.socket.remoteAddress, request.headers)
    );
  });
  // Dinleme sonrası hatalar (ör. kabul hatası) süreci düşürmemeli.
  wss.on('error', () => {});

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      httpServer.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      httpServer.off('error', onError);
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen({ host: options.host, port: options.port, exclusive: true });
  });
  httpServer.on('error', () => {});

  const address = httpServer.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAll();
        wss.close();
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
        // Yükseltilmiş soketler HTTP sunucusunun listesinde değildir; kapanış süresi dolunca kesilir.
        const reaper = setTimeout(() => {
          for (const socket of openSockets) socket.destroy();
        }, closeGraceMs);
        (reaper as { unref?: () => void }).unref?.();
      }),
  };
}

const WS_PROTOCOL_PING_INTERVAL_MS = 20_000;

function adaptWebSocket(ws: WebSocket, rawSocket: Socket, closeGraceMs: number): RemoteSocket {
  let messageCb: ((data: string | Uint8Array) => void) | undefined;
  let closeCb: ((code: number, reason: string) => void) | undefined;
  // RFC 6455 protokol düzeyi ping: Cloudflare tüneli ve 5G/CGNAT bağlantısını Android arka plandayken bile sıcak tutar.
  const pingTimer = setInterval(() => {
    if (ws.readyState === 1) {
      try {
        ws.ping();
      } catch {
        // Soket kapanıyor olabilir.
      }
    }
  }, WS_PROTOCOL_PING_INTERVAL_MS);
  (pingTimer as { unref?: () => void }).unref?.();

  // Kimlik doğrulanana dek ham bayt bütçesi: `ws` bir mesajı `maxPayload`'a (16 MiB) kadar
  // tamponlar; sırrı bilmeyen istemcinin bunu yapmasına izin verilmez.
  let inboundBudget: number | null = null;
  const onRawData = (chunk: Buffer): void => {
    if (inboundBudget === null) return;
    inboundBudget -= chunk.length;
    if (inboundBudget < 0) {
      inboundBudget = null;
      ws.terminate();
    }
  };
  rawSocket.on('data', onRawData);

  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  ws.on('message', (raw: RawData, isBinary: boolean) => {
    const bytes = toBytes(raw);
    messageCb?.(isBinary ? bytes : new TextDecoder().decode(bytes));
  });
  ws.on('close', (code, reason) => {
    clearInterval(pingTimer);
    clearTimeout(closeTimer);
    rawSocket.off('data', onRawData);
    closeCb?.(code, reason.toString('utf8'));
  });
  ws.on('error', () => {
    // Hatalar `close` olayıyla da bildirilir; süreci düşürmesin.
  });
  return {
    send: (data) => ws.send(data),
    close: (code, reason) => {
      clearInterval(pingTimer);
      // `ws` kapanış el sıkışması için karşıyı 30 sn bekler; yanıt vermeyen eş soketi (ve dosya
      // tanıtıcısını) o kadar tutamasın diye kısa bir süre sonra zorla kapatılır.
      if (closeTimer === undefined) {
        closeTimer = setTimeout(() => ws.terminate(), closeGraceMs);
        (closeTimer as { unref?: () => void }).unref?.();
      }
      try {
        ws.close(code, reason);
      } catch (error) {
        ws.terminate();
        throw error;
      }
    },
    limitInbound(maxBytes) {
      inboundBudget = maxBytes;
    },
    onMessage(cb) {
      messageCb = cb;
    },
    onClose(cb) {
      closeCb = cb;
    },
  };
}

function toBytes(raw: RawData): Uint8Array {
  if (Array.isArray(raw)) return new Uint8Array(Buffer.concat(raw));
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return new Uint8Array(raw);
}
