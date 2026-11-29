// oxlint-disable-next-line typescript/triple-slash-reference -- `ws` için paket içi minimal tür bildirimi
/// <reference path="./ws.d.ts" />
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, type RawData } from 'ws';
import { z } from 'zod';
import { defineContract, procedure } from '../../api/define';
import { createController } from '../../rpc/controller';
import { connectRemoteTransport } from '../client';
import { REMOTE_WS_PATH, type RemoteSocket } from '../protocol';
import { AuthRateLimiter } from './rate-limiter';
import { createRemoteServer, type RemoteRejection, type RemoteServerLimits } from './server';
import { listenRemoteServer, remoteClientAddress, type RemoteListener } from './ws-listener';

/**
 * Dinleyicinin KİMLİK DOĞRULAMADAN ÖNCEKİ dayanıklılığı. Port yerel ağa (ve tünel varsa internete)
 * açıktır; bu testler sırrı bilmeyen bir istemcinin uygulamayı tüketememesini güvenceye alır.
 */

const DEVICE_ID = 'device-0001-abcdef';
const SECRET = new Uint8Array(32).fill(7);

const contract = defineContract({
  echo: procedure({ input: z.object({ text: z.string() }), output: z.string() }),
});
const controller = createController(contract, { echo: ({ text }) => `echo:${text}` });

const listeners: RemoteListener[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const listener of listeners.splice(0)) await listener.close();
});

async function start(
  options: {
    limits?: Partial<RemoteServerLimits>;
    maxConnections?: number;
    maxConnectionsPerAddress?: number;
    closeGraceMs?: number;
  } = {}
) {
  const rejected: RemoteRejection[] = [];
  const server = createRemoteServer({
    controller,
    lookupSecret: async (id) => (id === DEVICE_ID ? SECRET : null),
    hostInfo: () => ({ hostId: 'host-1', hostName: 'Masaüstü', addresses: ['127.0.0.1'], port: 1 }),
    rateLimiter: new AuthRateLimiter(),
    limits: options.limits,
    onRejected: (info) => rejected.push(info),
  });
  const listener = await listenRemoteServer(server, {
    host: '127.0.0.1',
    port: 0,
    ...(options.maxConnections === undefined ? {} : { maxConnections: options.maxConnections }),
    ...(options.maxConnectionsPerAddress === undefined
      ? {}
      : { maxConnectionsPerAddress: options.maxConnectionsPerAddress }),
    ...(options.closeGraceMs === undefined ? {} : { closeGraceMs: options.closeGraceMs }),
  });
  listeners.push(listener);
  return { listener, rejected };
}

function rawConnect(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    sockets.push(socket);
    socket.on('error', () => {});
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

/** Ham TCP üzerinde WebSocket yükseltmesi yapar; `101` yanıtı gelince çözülür. */
async function rawUpgrade(port: number): Promise<net.Socket> {
  const socket = await rawConnect(port);
  const upgraded = new Promise<void>((resolve, reject) => {
    let head = '';
    const onData = (chunk: Buffer): void => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      if (head.startsWith('HTTP/1.1 101')) resolve();
      else reject(new Error(`unexpected response: ${head.slice(0, 40)}`));
    };
    socket.on('data', onData);
    socket.once('close', () => reject(new Error('closed before upgrade')));
  });
  socket.write(
    [
      `GET ${REMOTE_WS_PATH} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version: 13',
      '\r\n',
    ].join('\r\n')
  );
  await upgraded;
  return socket;
}

function closedWithin(socket: net.Socket, ms: number): Promise<boolean> {
  if (socket.destroyed) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Başlık gönderebilen `ws` istemcisini `RemoteSocket`'e uyarlar (tünel başlığı testleri için). */
function headerSocket(url: string, headers: Record<string, string>): Promise<RemoteSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, [], { headers });
    let messageCb: ((data: string | Uint8Array) => void) | undefined;
    let closeCb: ((code: number, reason: string) => void) | undefined;
    const queue: Array<string | Uint8Array> = [];
    ws.on('message', (raw: RawData, isBinary: boolean) => {
      const bytes = Array.isArray(raw)
        ? new Uint8Array(Buffer.concat(raw))
        : new Uint8Array(raw as Buffer);
      const data = isBinary ? bytes : new TextDecoder().decode(bytes);
      if (messageCb) messageCb(data);
      else queue.push(data);
    });
    ws.on('close', (code, reason) => closeCb?.(code, reason.toString('utf8')));
    ws.on('error', () => {});
    ws.once('error', reject);
    ws.once('open', () =>
      resolve({
        send: (data) => ws.send(data),
        close: (code, reason) => ws.close(code, reason),
        onMessage(cb) {
          messageCb = cb;
          for (const item of queue.splice(0)) cb(item);
        },
        onClose(cb) {
          closeCb = cb;
        },
      })
    );
  });
}

function connectVia(
  port: number,
  clientIp: string,
  credentials: { deviceId?: string; secret?: Uint8Array } = {}
) {
  return connectRemoteTransport({
    address: '127.0.0.1',
    port,
    deviceId: credentials.deviceId ?? DEVICE_ID,
    secret: credentials.secret ?? SECRET,
    pingIntervalMs: 0,
    idleTimeoutMs: 0,
    createSocket: (url) => headerSocket(url, { 'CF-Connecting-IP': clientIp }),
  });
}

describe('remoteClientAddress', () => {
  it('trusts the tunnel header only when the peer is the local tunnel daemon', () => {
    expect(remoteClientAddress('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' })).toBe(
      'tunnel:203.0.113.7'
    );
    expect(remoteClientAddress('::1', { 'cf-connecting-ip': '2001:db8::1' })).toBe(
      'tunnel:2001:db8::1'
    );
    expect(remoteClientAddress('::ffff:127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' })).toBe(
      'tunnel:203.0.113.7'
    );
    // Yerel ağdaki bir istemci başlığı uydurarak başkasının kovasına giremez.
    expect(remoteClientAddress('192.168.1.20', { 'cf-connecting-ip': '203.0.113.7' })).toBe(
      '192.168.1.20'
    );
    // Başlık yoksa ya da IP değilse eş adresi kullanılır.
    expect(remoteClientAddress('127.0.0.1', {})).toBe('127.0.0.1');
    expect(remoteClientAddress('127.0.0.1', { 'cf-connecting-ip': 'x'.repeat(4000) })).toBe(
      '127.0.0.1'
    );
    expect(remoteClientAddress('127.0.0.1', { 'cf-connecting-ip': ['1.1.1.1', '2.2.2.2'] })).toBe(
      '127.0.0.1'
    );
    expect(remoteClientAddress(undefined, {})).toBe('unknown');
  });
});

describe('web socket listener hardening', () => {
  it('caps simultaneous TCP connections so a flood cannot exhaust file descriptors', async () => {
    const { listener } = await start({ maxConnections: 8, maxConnectionsPerAddress: 8 });
    const opened = await Promise.all(
      Array.from({ length: 40 }, () => rawConnect(listener.port).catch(() => null))
    );
    await sleep(200);
    const alive = opened.filter((socket) => socket && !socket.destroyed);
    expect(alive.length).toBeLessThanOrEqual(8);
  });

  it('caps connections per address below the total so one peer cannot take every slot', async () => {
    const { listener } = await start({ maxConnections: 32, maxConnectionsPerAddress: 4 });
    const opened = await Promise.all(
      Array.from({ length: 20 }, () => rawConnect(listener.port).catch(() => null))
    );
    await sleep(200);
    const alive = opened.filter((socket) => socket && !socket.destroyed);
    expect(alive.length).toBeLessThanOrEqual(4);
  });

  it('destroys a rejected socket even when the peer never answers the close frame', async () => {
    const { listener, rejected } = await start({
      limits: { handshakeTimeoutMs: 40 },
      closeGraceMs: 80,
    });
    const socket = await rawUpgrade(listener.port);
    // Hiçbir şey gönderilmez ve kapanış çerçevesi yanıtlanmaz.
    expect(await closedWithin(socket, 1500)).toBe(true);
    expect(rejected.map((entry) => entry.reason)).toEqual(['timeout']);
  });

  it('drops a connection that streams more than the pre-auth byte budget', async () => {
    const { listener } = await start();
    const socket = await rawUpgrade(listener.port);
    // 1 MiB'lık (maskeli, ikili) tek çerçeve başlığı ve ardından 64 KiB gövde: kimlik doğrulanmadan
    // tamponlanmamalı, bağlantı hemen kesilmeli.
    const header = Buffer.alloc(14);
    header[0] = 0x82;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(1024 * 1024), 2);
    socket.write(header);
    socket.write(Buffer.alloc(64 * 1024, 0x41));
    expect(await closedWithin(socket, 1500)).toBe(true);
  });

  it('answers plain HTTP with 426 and closes the connection', async () => {
    const { listener } = await start();
    const socket = await rawConnect(listener.port);
    const response = new Promise<string>((resolve) => {
      let text = '';
      socket.on('data', (chunk: Buffer) => (text += chunk.toString('latin1')));
      socket.once('close', () => resolve(text));
    });
    socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${listener.port}\r\n\r\n`);
    const text = await response;
    expect(text.startsWith('HTTP/1.1 426')).toBe(true);
    expect(text).not.toMatch(/orkestra|sovra/i);
  });

  it('keeps tunnel clients in separate rate-limit buckets (CF-Connecting-IP)', async () => {
    const { listener, rejected } = await start();
    // Bir internet istemcisi tünelden beş kez uydurma kimlikle dener ve kilitlenir.
    for (let i = 0; i < 5; i += 1) {
      await expect(
        connectVia(listener.port, '203.0.113.7', {
          deviceId: `unknown-device-${i}`,
          secret: new Uint8Array(32).fill(1),
        })
      ).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    }
    await expect(connectVia(listener.port, '203.0.113.7')).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    expect(rejected.at(-1)).toMatchObject({
      reason: 'rate-limited',
      remoteAddress: 'tunnel:203.0.113.7',
    });
    // Aynı tünelden gelen meşru telefon (başka genel IP) bundan etkilenmez.
    const phone = await connectVia(listener.port, '198.51.100.9');
    phone.close?.();
  });
});
