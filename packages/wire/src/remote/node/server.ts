import type { Controller } from '../../api/controller';
import { serve } from '../../api/serve';
import { base64UrlDecode, base64UrlEncode, randomBytes, utf8Decode, utf8Encode } from '../bytes';
import { createSecureTransport } from '../channel';
import { createFrameOpener, createFrameSealer, deriveChannelKeys } from '../crypto';
import {
  isRemoteChannelName,
  isRemoteDeviceId,
  REMOTE_CLOSE,
  REMOTE_MAX_HELLO_BYTES,
  REMOTE_NONCE_BYTES,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_SECRET_BYTES,
  type RemoteAuthPayload,
  type RemoteChallenge,
  type RemoteErrorCode,
  type RemoteErrorFrame,
  type RemoteHello,
  type RemoteSocket,
  type RemoteWelcomePayload,
} from '../protocol';
import { AuthRateLimiter } from './rate-limiter';

export type RemoteHostInfo = {
  hostId: string;
  hostName: string;
  addresses: string[];
  port: number;
};

export type RemoteSessionInfo = {
  deviceId: string;
  clientName?: string;
  platform?: string;
  remoteAddress: string;
  /** Yardımcı kanal oturumu ise kanal adı (ör. `notifications`, `heySovra`); ana oturumda yok. */
  channel?: string;
};

export type RemoteRejection = {
  reason: 'rate-limited' | 'busy' | 'bad-hello' | 'version' | 'timeout' | 'auth-failed' | 'revoked';
  remoteAddress: string;
  deviceId?: string;
};

/**
 * Oturum başına denetleyici fabrikası: her yeni kanal oturumunda o oturumun bilgisiyle (cihaz
 * kimliği dahil) çağrılır. Böylece denetleyici hangi cihazın çağırdığını bilir. Döndürülen
 * denetleyicinin `dispose`'u varsa oturum kapanınca çağrılır.
 */
export type RemoteChannelControllerFactory = (info: RemoteSessionInfo) => Controller;

/** Yardımcı kanal girdisi: tüm oturumlarca paylaşılan denetleyici ya da oturum başına fabrika. */
export type RemoteChannelController = Controller | RemoteChannelControllerFactory;

export type RemoteServerOptions = {
  /**
   * Oturumlara sunulan denetleyici. Çağıran, bunu izin listesiyle filtrelenmiş olarak vermekle
   * yükümlüdür; sunucu kimlik doğrulamadan önce hiçbir Wire mesajını işlemez.
   */
  controller: Controller;
  /**
   * Yardımcı kanallar: kanal adı → o kanalın (genellikle çok daha dar) denetleyicisi. Bir cihaz
   * aynı anda ana oturuma ek olarak her kanaldan bir oturum açabilir; kanal oturumu ana oturumu
   * düşürmez. Listede olmayan kanal isteği `PROTOCOL` ile reddedilir. Değer paylaşılan bir
   * denetleyici ya da oturum başına çağrılan bir fabrika olabilir (bkz.
   * `RemoteChannelControllerFactory`); paylaşılan denetleyici oturum kapanınca dispose EDİLMEZ.
   */
  channelControllers?: Readonly<Record<string, RemoteChannelController>>;
  /** Cihazın eşleştirme sırrı (32 bayt); bilinmeyen/iptal edilmiş cihaz için `null`. */
  lookupSecret(deviceId: string): Promise<Uint8Array | null>;
  hostInfo(): RemoteHostInfo;
  rateLimiter?: AuthRateLimiter;
  limits?: Partial<RemoteServerLimits>;
  onSessionOpen?(info: RemoteSessionInfo): void;
  onSessionClose?(info: RemoteSessionInfo): void;
  onRejected?(info: RemoteRejection): void;
  now?: () => number;
};

export type RemoteServerLimits = {
  maxSessions: number;
  maxPendingTotal: number;
  maxPendingPerAddress: number;
  handshakeTimeoutMs: number;
  idleTimeoutMs: number;
  /** Kimlik doğrulanmamış ikili çerçeve (auth) için üst sınır. */
  maxAuthFrameBytes: number;
  /**
   * El sıkışma tamamlanana dek bir bağlantıdan kabul edilen toplam ham bayt (hello + auth +
   * WebSocket çerçeve başlıkları ve ping yanıtları için pay). Aşan bağlantı hemen kesilir.
   */
  maxPreAuthBytes: number;
};

const DEFAULT_LIMITS: RemoteServerLimits = {
  maxSessions: 8,
  maxPendingTotal: 32,
  maxPendingPerAddress: 6,
  handshakeTimeoutMs: 12_000,
  idleTimeoutMs: 90_000,
  maxAuthFrameBytes: 2048,
  maxPreAuthBytes: 8192,
};

export type RemoteServer = {
  /** Kabul edilen her ham soket için çağrılır (ws dinleyicisi ya da test). */
  handleConnection(socket: RemoteSocket, remoteAddress: string): void;
  /** Cihazın (ana ve yardımcı kanal) açık bağlantılarını hemen kapatır; kapatılan oturum sayısını döner. */
  closeDevice(deviceId: string, code?: number, reason?: string): number;
  closeAll(code?: number, reason?: string): void;
  connectedDeviceIds(): string[];
};

type Session = { info: RemoteSessionInfo; close(code: number, reason: string): void };

/** Oturum anahtarı: ana oturum için cihaz kimliği, yardımcı kanal için `kimlik#kanal`. */
function sessionKey(deviceId: string, channel: string | undefined): string {
  return channel ? `${deviceId}#${channel}` : deviceId;
}

export function createRemoteServer(options: RemoteServerOptions): RemoteServer {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const limiter = options.rateLimiter ?? new AuthRateLimiter({ now: options.now });
  const sessions = new Map<string, Session>();
  const countSessions = (channel: string | undefined): number => {
    let count = 0;
    for (const session of sessions.values()) {
      if (session.info.channel === channel) count += 1;
    }
    return count;
  };
  const pendingByAddress = new Map<string, number>();
  const pendingSockets = new Set<RemoteSocket>();
  let pendingTotal = 0;

  const addPending = (address: string): void => {
    pendingTotal += 1;
    pendingByAddress.set(address, (pendingByAddress.get(address) ?? 0) + 1);
  };
  const removePending = (address: string): void => {
    pendingTotal -= 1;
    const next = (pendingByAddress.get(address) ?? 1) - 1;
    if (next <= 0) pendingByAddress.delete(address);
    else pendingByAddress.set(address, next);
  };

  function handleConnection(socket: RemoteSocket, rawAddress: string): void {
    const address = normalizeAddress(rawAddress);
    socket.limitInbound?.(limits.maxPreAuthBytes);
    const reject = (
      code: number,
      error: RemoteErrorCode,
      message: string,
      rejection: Omit<RemoteRejection, 'remoteAddress'>,
      retryAfterMs?: number
    ): void => {
      options.onRejected?.({ ...rejection, remoteAddress: address });
      sendText(socket, {
        t: 'error',
        code: error,
        message,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      } satisfies RemoteErrorFrame);
      closeQuietly(socket, code, error);
    };

    const ipDecision = limiter.check(`ip:${address}`);
    if (!ipDecision.allowed) {
      reject(
        REMOTE_CLOSE.RATE_LIMITED,
        'RATE_LIMITED',
        'Too many failed attempts',
        { reason: 'rate-limited' },
        ipDecision.retryAfterMs
      );
      return;
    }
    if (
      pendingTotal >= limits.maxPendingTotal ||
      (pendingByAddress.get(address) ?? 0) >= limits.maxPendingPerAddress
    ) {
      reject(REMOTE_CLOSE.BUSY, 'BUSY', 'Too many pending handshakes', { reason: 'busy' });
      return;
    }

    addPending(address);
    pendingSockets.add(socket);
    let phase: 'hello' | 'proof' | 'verifying' | 'open' | 'closed' = 'hello';
    let deviceId: string | undefined;
    let setup: Promise<HandshakeContext> | undefined;
    let queue: Promise<void> = Promise.resolve();

    const leavePending = (): void => {
      if (!pendingSockets.delete(socket)) return;
      removePending(address);
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      if (phase === 'open' || phase === 'closed') return;
      phase = 'closed';
      leavePending();
      reject(REMOTE_CLOSE.HANDSHAKE_TIMEOUT, 'PROTOCOL', 'Handshake timed out', {
        reason: 'timeout',
        deviceId,
      });
    }, limits.handshakeTimeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const fail = (
      code: number,
      error: RemoteErrorCode,
      message: string,
      reason: RemoteRejection['reason'],
      countAsFailure: boolean
    ): void => {
      if (phase === 'closed' || phase === 'open') return;
      phase = 'closed';
      leavePending();
      if (countAsFailure) {
        limiter.recordFailure(`ip:${address}`);
        if (deviceId) limiter.recordFailure(`device:${deviceId}`);
      }
      reject(code, error, message, { reason, deviceId });
    };

    socket.onClose(() => {
      if (phase === 'open') return;
      phase = 'closed';
      leavePending();
    });

    const handleHello = (data: string | Uint8Array): void => {
      if (typeof data !== 'string' || utf8Encode(data).byteLength > REMOTE_MAX_HELLO_BYTES) {
        fail(REMOTE_CLOSE.PROTOCOL, 'PROTOCOL', 'Malformed hello', 'bad-hello', true);
        return;
      }
      const hello = parseHello(data);
      if (!hello) {
        fail(REMOTE_CLOSE.PROTOCOL, 'PROTOCOL', 'Malformed hello', 'bad-hello', true);
        return;
      }
      if (hello.v !== REMOTE_PROTOCOL_VERSION) {
        fail(
          REMOTE_CLOSE.VERSION_UNSUPPORTED,
          'VERSION_UNSUPPORTED',
          'Unsupported version',
          'version',
          false
        );
        return;
      }
      deviceId = hello.deviceId;
      const deviceDecision = limiter.check(`device:${hello.deviceId}`);
      if (!deviceDecision.allowed) {
        phase = 'closed';
        leavePending();
        reject(
          REMOTE_CLOSE.RATE_LIMITED,
          'RATE_LIMITED',
          'Too many failed attempts',
          { reason: 'rate-limited', deviceId },
          deviceDecision.retryAfterMs
        );
        return;
      }
      const clientNonce = base64UrlDecode(hello.clientNonce);
      if (!clientNonce || clientNonce.byteLength !== REMOTE_NONCE_BYTES) {
        fail(REMOTE_CLOSE.PROTOCOL, 'PROTOCOL', 'Malformed hello', 'bad-hello', true);
        return;
      }
      const serverNonce = randomBytes(REMOTE_NONCE_BYTES);
      phase = 'proof';
      const claimed = hello.deviceId;
      setup = prepareHandshake(claimed, clientNonce, serverNonce);
      setup.catch(() => {});
      sendText(socket, {
        t: 'challenge',
        v: REMOTE_PROTOCOL_VERSION,
        serverNonce: base64UrlEncode(serverNonce),
      } satisfies RemoteChallenge);
    };

    async function prepareHandshake(
      claimedDeviceId: string,
      clientNonce: Uint8Array,
      serverNonce: Uint8Array
    ): Promise<HandshakeContext> {
      let secret: Uint8Array | null = null;
      try {
        secret = await options.lookupSecret(claimedDeviceId);
      } catch {
        secret = null;
      }
      const known = secret !== null && secret.byteLength === REMOTE_SECRET_BYTES;
      // Bilinmeyen/iptal cihaz için de rastgele bir sırla ilerlenir: yanıt biçimi ve süre
      // cihazın var olup olmadığını ele vermez; doğrulama doğal olarak başarısız olur.
      const effective = known && secret ? secret : randomBytes(REMOTE_SECRET_BYTES);
      const keys = await deriveChannelKeys('server', effective, clientNonce, serverNonce);
      return {
        known,
        sealer: createFrameSealer(keys.send, keys.sendDirection),
        opener: createFrameOpener(keys.receive, keys.receiveDirection),
      };
    }

    const handleProof = async (data: string | Uint8Array): Promise<void> => {
      if (typeof data === 'string' || data.byteLength > limits.maxAuthFrameBytes) {
        fail(REMOTE_CLOSE.PROTOCOL, 'PROTOCOL', 'Malformed frame', 'bad-hello', true);
        return;
      }
      phase = 'verifying';
      const context = await setup!;
      let auth: RemoteAuthPayload | null = null;
      try {
        auth = parseAuth(await context.opener.open(data));
      } catch {
        auth = null;
      }
      if (phase !== 'verifying') return;
      if (!auth || !context.known || auth.deviceId !== deviceId) {
        fail(REMOTE_CLOSE.AUTH_FAILED, 'AUTH_FAILED', 'Authentication failed', 'auth-failed', true);
        return;
      }
      // Doğrulama sürerken cihaz iptal edilmiş olabilir: yeniden sor.
      let stillActive = false;
      try {
        const current = await options.lookupSecret(auth.deviceId);
        stillActive = current !== null;
      } catch {
        stillActive = false;
      }
      if (phase !== 'verifying') return;
      if (!stillActive) {
        fail(REMOTE_CLOSE.REVOKED, 'AUTH_FAILED', 'Authentication failed', 'revoked', false);
        return;
      }
      if (auth.channel !== undefined && !options.channelControllers?.[auth.channel]) {
        fail(REMOTE_CLOSE.PROTOCOL, 'PROTOCOL', 'Unknown channel', 'bad-hello', false);
        return;
      }
      // Kanallar ayrı sayılır: yardımcı kanal oturumları (notifications, heySovra) ana oturum sınırını tüketmez.
      const key = sessionKey(auth.deviceId, auth.channel);
      if (countSessions(auth.channel) >= limits.maxSessions && !sessions.has(key)) {
        fail(REMOTE_CLOSE.BUSY, 'BUSY', 'Too many sessions', 'busy', false);
        return;
      }

      const welcome: RemoteWelcomePayload = {
        t: 'welcome',
        v: REMOTE_PROTOCOL_VERSION,
        ...options.hostInfo(),
        ...(auth.channel !== undefined ? { channel: auth.channel } : {}),
      };
      const sealed = await context.sealer.seal(utf8Encode(JSON.stringify(welcome)));
      if (phase !== 'verifying') return;
      phase = 'open';
      leavePending();
      socket.limitInbound?.(null);
      limiter.recordSuccess(`ip:${address}`);
      limiter.recordSuccess(`device:${auth.deviceId}`);
      socket.send(sealed);
      openSession(socket, address, auth, context);
    };

    socket.onMessage((data) => {
      queue = queue.then(async () => {
        if (phase === 'hello') handleHello(data);
        else if (phase === 'proof') await handleProof(data);
        else if (phase === 'verifying') {
          fail(REMOTE_CLOSE.PROTOCOL, 'PROTOCOL', 'Unexpected frame', 'bad-hello', true);
        }
      });
      queue.catch(() => {
        fail(REMOTE_CLOSE.PROTOCOL, 'PROTOCOL', 'Handshake failed', 'bad-hello', true);
      });
    });
  }

  function openSession(
    socket: RemoteSocket,
    address: string,
    auth: RemoteAuthPayload,
    context: HandshakeContext
  ): void {
    const key = sessionKey(auth.deviceId, auth.channel);
    const previous = sessions.get(key);
    previous?.close(REMOTE_CLOSE.REPLACED, 'replaced');
    const info: RemoteSessionInfo = {
      deviceId: auth.deviceId,
      remoteAddress: address,
      ...(auth.clientName ? { clientName: sanitizeLabel(auth.clientName) } : {}),
      ...(auth.platform ? { platform: sanitizeLabel(auth.platform) } : {}),
      ...(auth.channel !== undefined ? { channel: auth.channel } : {}),
    };
    const entry =
      auth.channel !== undefined ? options.channelControllers?.[auth.channel] : options.controller;
    let controller: Controller | undefined;
    // Fabrikadan gelen denetleyici yalnızca bu oturuma aittir: oturum kapanınca dispose edilir.
    let ownsController = false;
    if (typeof entry === 'function') {
      try {
        controller = entry(info);
        ownsController = true;
      } catch {
        controller = undefined;
      }
    } else {
      controller = entry;
    }
    if (!controller) {
      closeQuietly(socket, REMOTE_CLOSE.PROTOCOL, 'PROTOCOL');
      return;
    }

    const transport = createSecureTransport({
      socket,
      sealer: context.sealer,
      opener: context.opener,
      idleTimeoutMs: limits.idleTimeoutMs,
      now: options.now,
    });
    const stopServing = serve(transport, controller);
    const session: Session = {
      info,
      close(code, reason) {
        closeQuietly(socket, code, reason);
        transport.close?.();
      },
    };
    sessions.set(key, session);
    options.onSessionOpen?.(info);
    const owned = ownsController ? controller : undefined;
    transport.onClosed(() => {
      stopServing();
      if (sessions.get(key) === session) sessions.delete(key);
      options.onSessionClose?.(info);
      if (owned) disposeQuietly(owned);
    });
  }

  return {
    handleConnection,
    closeDevice(deviceId, code = REMOTE_CLOSE.REVOKED, reason = 'revoked') {
      // İptal, cihazın yardımcı kanal oturumlarını da (ör. arka plan bildirimleri) kapatır.
      const matching = [...sessions.values()].filter((entry) => entry.info.deviceId === deviceId);
      for (const session of matching) session.close(code, reason);
      return matching.length;
    },
    closeAll(code = REMOTE_CLOSE.GOING_AWAY, reason = 'going away') {
      for (const session of [...sessions.values()]) session.close(code, reason);
      for (const socket of [...pendingSockets]) closeQuietly(socket, code, reason);
    },
    connectedDeviceIds: () =>
      [...sessions.values()]
        .filter((session) => session.info.channel === undefined)
        .map((session) => session.info.deviceId),
  };
}

type HandshakeContext = {
  known: boolean;
  sealer: ReturnType<typeof createFrameSealer>;
  opener: ReturnType<typeof createFrameOpener>;
};

function parseHello(data: string): RemoteHello | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  const hello = value as Partial<RemoteHello> | null;
  if (
    !hello ||
    hello.t !== 'hello' ||
    typeof hello.v !== 'number' ||
    !isRemoteDeviceId(hello.deviceId) ||
    typeof hello.clientNonce !== 'string'
  ) {
    return null;
  }
  return hello as RemoteHello;
}

function parseAuth(plain: Uint8Array): RemoteAuthPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(utf8Decode(plain));
  } catch {
    return null;
  }
  const auth = value as Partial<RemoteAuthPayload> | null;
  if (
    !auth ||
    auth.t !== 'auth' ||
    auth.v !== REMOTE_PROTOCOL_VERSION ||
    !isRemoteDeviceId(auth.deviceId) ||
    // Bozuk kanal adı ana oturuma düşürülmez (yanlışlıkla ana oturumu değiştirmesin): reddedilir.
    (auth.channel !== undefined && !isRemoteChannelName(auth.channel))
  ) {
    return null;
  }
  return {
    t: 'auth',
    v: auth.v,
    deviceId: auth.deviceId,
    ...(typeof auth.clientName === 'string' ? { clientName: auth.clientName } : {}),
    ...(typeof auth.platform === 'string' ? { platform: auth.platform } : {}),
    ...(isRemoteChannelName(auth.channel) ? { channel: auth.channel } : {}),
  };
}

/** Günlük/arayüzde gösterilecek istemci etiketi: kontrol karakterleri atılır, 64 ile kısaltılır. */
export function sanitizeLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
}

function normalizeAddress(address: string): string {
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

function sendText(socket: RemoteSocket, frame: RemoteErrorFrame | RemoteChallenge): void {
  try {
    socket.send(JSON.stringify(frame));
  } catch {
    // Soket zaten kapanmış olabilir.
  }
}

function disposeQuietly(controller: Controller): void {
  try {
    void controller.dispose?.().catch(() => {});
  } catch {
    // Oturum denetleyicisinin temizliği sunucuyu düşürmemeli.
  }
}

function closeQuietly(socket: RemoteSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Soket zaten kapalı.
  }
}
