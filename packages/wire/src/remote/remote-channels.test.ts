import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { connect } from '../api/connect';
import { defineContract, procedure } from '../api/define';
import { WireError } from '../api/protocol';
import { createController } from '../rpc/controller';
import { connectRemoteTransport, RemoteHandshakeError } from './client';
import { createMemorySocketPair } from './memory-socket';
import {
  createRemoteServer,
  type RemoteChannelController,
  type RemoteSessionInfo,
} from './node/server';
import {
  isRemoteChannelName,
  REMOTE_CLOSE,
  REMOTE_HEY_SOVRA_CHANNEL,
  REMOTE_NOTIFICATIONS_CHANNEL,
} from './protocol';

// Yardımcı oturum kanalı: aynı cihazın arka plan bildirim servisi, ana oturumu düşürmeden
// yalnızca dar bir yüzeye bağlanabilmeli.

const DEVICE_ID = 'device-0001-abcdef';
const SECRET = new Uint8Array(32).fill(7);

const mainContract = defineContract({
  echo: procedure({ input: z.object({ text: z.string() }), output: z.string() }),
});
const channelContract = defineContract({
  ping: procedure({ input: z.void(), output: z.string() }),
});
const heySovraChannelContract = defineContract({
  voicePing: procedure({ input: z.void(), output: z.string() }),
});

function harness(
  options: {
    withChannel?: boolean;
    channel?: RemoteChannelController;
    withHeySovraChannel?: boolean;
    heySovraChannel?: RemoteChannelController;
  } = {}
) {
  const opened: RemoteSessionInfo[] = [];
  const closed: RemoteSessionInfo[] = [];
  const channelControllers: Record<string, RemoteChannelController> = {};
  if (options.withChannel !== false) {
    channelControllers[REMOTE_NOTIFICATIONS_CHANNEL] =
      options.channel ??
      createController(channelContract, {
        ping: () => 'pong',
      });
  }
  if (options.withHeySovraChannel !== false && options.withChannel !== false) {
    channelControllers[REMOTE_HEY_SOVRA_CHANNEL] =
      options.heySovraChannel ??
      createController(heySovraChannelContract, {
        voicePing: () => 'sovra-pong',
      });
  }
  const server = createRemoteServer({
    controller: createController(mainContract, { echo: ({ text }) => `echo:${text}` }),
    ...(Object.keys(channelControllers).length > 0 ? { channelControllers } : {}),
    lookupSecret: async (id) => (id === DEVICE_ID ? SECRET : null),
    hostInfo: () => ({ hostId: 'host-1', hostName: 'Mac', addresses: ['10.0.0.2'], port: 4000 }),
    onSessionOpen: (info) => opened.push(info),
    onSessionClose: (info) => closed.push(info),
  });
  const dial = (channel?: string) => {
    const pair = createMemorySocketPair();
    server.handleConnection(pair.server, '10.0.0.9');
    return connectRemoteTransport({
      url: 'ws://memory/orkestra-remote/v1',
      deviceId: DEVICE_ID,
      secret: SECRET,
      platform: 'android',
      createSocket: () => pair.client,
      handshakeTimeoutMs: 2000,
      pingIntervalMs: 0,
      idleTimeoutMs: 0,
      ...(channel ? { channel } : {}),
    });
  };
  return { server, opened, closed, dial };
}

describe('remote auxiliary channels', () => {
  it('opens a notifications session next to the main session without replacing it', async () => {
    const h = harness();
    const main = await h.dial();
    let mainClosed = false;
    main.onClosed(() => (mainClosed = true));
    const background = await h.dial(REMOTE_NOTIFICATIONS_CHANNEL);
    expect(background.welcome.channel).toBe(REMOTE_NOTIFICATIONS_CHANNEL);
    expect(main.welcome.channel).toBeUndefined();

    const mainConnection = connect(main);
    const backgroundConnection = connect(background);
    await expect(mainConnection.call('echo', { text: 'hi' })).resolves.toBe('echo:hi');
    await expect(backgroundConnection.call('ping', undefined)).resolves.toBe('pong');
    // Kanal oturumu yalnızca kendi denetleyicisini görür.
    await expect(backgroundConnection.call('echo', { text: 'x' })).rejects.toBeInstanceOf(
      WireError
    );
    expect(mainClosed).toBe(false);
    expect(h.server.connectedDeviceIds()).toEqual([DEVICE_ID]);
    expect(h.opened.map((info) => info.channel)).toEqual([undefined, REMOTE_NOTIFICATIONS_CHANNEL]);
    h.server.closeAll();
  });

  it('replaces only the older session of the same channel', async () => {
    const h = harness();
    const main = await h.dial();
    let mainClosed = false;
    main.onClosed(() => (mainClosed = true));
    const first = await h.dial(REMOTE_NOTIFICATIONS_CHANNEL);
    const firstClosed = new Promise<{ code: number }>((resolve) => first.onClosed(resolve));
    await h.dial(REMOTE_NOTIFICATIONS_CHANNEL);
    expect((await firstClosed).code).toBe(REMOTE_CLOSE.REPLACED);
    expect(mainClosed).toBe(false);
    h.server.closeAll();
  });

  it('closes every session of a revoked device, including channel sessions', async () => {
    const h = harness();
    const main = await h.dial();
    const background = await h.dial(REMOTE_NOTIFICATIONS_CHANNEL);
    const codes = Promise.all([
      new Promise<number>((resolve) => main.onClosed((info) => resolve(info.code))),
      new Promise<number>((resolve) => background.onClosed((info) => resolve(info.code))),
    ]);
    expect(h.server.closeDevice(DEVICE_ID)).toBe(2);
    expect(await codes).toEqual([REMOTE_CLOSE.REVOKED, REMOTE_CLOSE.REVOKED]);
  });

  it('rejects a channel the server does not offer', async () => {
    const h = harness({ withChannel: false });
    await expect(h.dial(REMOTE_NOTIFICATIONS_CHANNEL)).rejects.toBeInstanceOf(RemoteHandshakeError);
    expect(h.opened).toEqual([]);
  });

  it('builds a per-session controller from a factory and disposes it when the session closes', async () => {
    const created: RemoteSessionInfo[] = [];
    const disposed: string[] = [];
    let sequence = 0;
    const h = harness({
      channel: (info) => {
        created.push(info);
        const id = `session-${(sequence += 1)}`;
        const controller = createController(channelContract, {
          ping: () => `pong:${info.deviceId}:${id}`,
        });
        return {
          ...controller,
          dispose: async () => {
            disposed.push(id);
            await controller.dispose?.();
          },
        };
      },
    });
    const main = await h.dial();
    // Ana oturum fabrikayı tetiklemez.
    expect(created).toEqual([]);

    const first = await h.dial(REMOTE_NOTIFICATIONS_CHANNEL);
    await expect(connect(first).call('ping', undefined)).resolves.toBe(
      `pong:${DEVICE_ID}:session-1`
    );
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      deviceId: DEVICE_ID,
      channel: REMOTE_NOTIFICATIONS_CHANNEL,
      platform: 'android',
    });

    // Aynı kanalın yeni oturumu eskisinin yerini alır: eski denetleyici dispose edilir.
    const firstClosed = new Promise<void>((resolve) => first.onClosed(() => resolve()));
    const second = await h.dial(REMOTE_NOTIFICATIONS_CHANNEL);
    await firstClosed;
    await expect(connect(second).call('ping', undefined)).resolves.toBe(
      `pong:${DEVICE_ID}:session-2`
    );
    await waitUntil(() => disposed.length === 1);
    expect(disposed).toEqual(['session-1']);

    const secondClosed = new Promise<void>((resolve) => second.onClosed(() => resolve()));
    h.server.closeAll();
    await secondClosed;
    await waitUntil(() => disposed.length === 2);
    expect(disposed).toEqual(['session-1', 'session-2']);
    expect(main).toBeDefined();
  });

  it('never disposes a shared channel controller', async () => {
    const shared = createController(channelContract, { ping: () => 'pong' });
    let disposeCalls = 0;
    const h = harness({
      channel: {
        ...shared,
        dispose: async () => {
          disposeCalls += 1;
        },
      },
    });
    const background = await h.dial(REMOTE_NOTIFICATIONS_CHANNEL);
    const closed = new Promise<void>((resolve) => background.onClosed(() => resolve()));
    h.server.closeAll();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(disposeCalls).toBe(0);
  });

  it('keeps main, notifications and heySovra sessions open simultaneously for the same device without 4409 drops', async () => {
    expect(REMOTE_HEY_SOVRA_CHANNEL).toBe('heySovra');
    expect(isRemoteChannelName(REMOTE_HEY_SOVRA_CHANNEL)).toBe(true);
    expect(isRemoteChannelName(REMOTE_NOTIFICATIONS_CHANNEL)).toBe(true);

    const h = harness();
    const main = await h.dial();
    const notifications = await h.dial(REMOTE_NOTIFICATIONS_CHANNEL);
    const heySovra = await h.dial(REMOTE_HEY_SOVRA_CHANNEL);

    let mainClosed = false;
    let notificationsClosed = false;
    let heySovraClosed = false;
    main.onClosed(() => (mainClosed = true));
    notifications.onClosed(() => (notificationsClosed = true));
    heySovra.onClosed(() => (heySovraClosed = true));

    expect(main.welcome.channel).toBeUndefined();
    expect(notifications.welcome.channel).toBe(REMOTE_NOTIFICATIONS_CHANNEL);
    expect(heySovra.welcome.channel).toBe(REMOTE_HEY_SOVRA_CHANNEL);

    const mainConnection = connect(main);
    const notificationsConnection = connect(notifications);
    const heySovraConnection = connect(heySovra);

    await expect(mainConnection.call('echo', { text: 'ok' })).resolves.toBe('echo:ok');
    await expect(notificationsConnection.call('ping', undefined)).resolves.toBe('pong');
    await expect(heySovraConnection.call('voicePing', undefined)).resolves.toBe('sovra-pong');

    // Kanallar birbirinin yordamlarına erişemez.
    await expect(heySovraConnection.call('ping', undefined)).rejects.toBeInstanceOf(WireError);
    await expect(heySovraConnection.call('echo', { text: 'x' })).rejects.toBeInstanceOf(WireError);
    await expect(notificationsConnection.call('voicePing', undefined)).rejects.toBeInstanceOf(
      WireError
    );

    expect(mainClosed).toBe(false);
    expect(notificationsClosed).toBe(false);
    expect(heySovraClosed).toBe(false);
    expect(h.server.connectedDeviceIds()).toEqual([DEVICE_ID]);
    expect(h.opened.map((info) => info.channel)).toEqual([
      undefined,
      REMOTE_NOTIFICATIONS_CHANNEL,
      REMOTE_HEY_SOVRA_CHANNEL,
    ]);

    // Aynı heySovra kanalından ikinci bağlantı yalnızca eski heySovra oturumunu 4409 ile değiştirir.
    const prevHeySovraClosed = new Promise<{ code: number }>((resolve) =>
      heySovra.onClosed(resolve)
    );
    const replacement = await h.dial(REMOTE_HEY_SOVRA_CHANNEL);
    expect((await prevHeySovraClosed).code).toBe(REMOTE_CLOSE.REPLACED);
    expect(replacement.welcome.channel).toBe(REMOTE_HEY_SOVRA_CHANNEL);
    expect(mainClosed).toBe(false);
    expect(notificationsClosed).toBe(false);

    // Cihaz iptali üç oturumu da (ana + notifications + heySovra) 4403 ile kapatır.
    const codes = Promise.all([
      new Promise<number>((resolve) => main.onClosed((info) => resolve(info.code))),
      new Promise<number>((resolve) => notifications.onClosed((info) => resolve(info.code))),
      new Promise<number>((resolve) => replacement.onClosed((info) => resolve(info.code))),
    ]);
    expect(h.server.closeDevice(DEVICE_ID)).toBe(3);
    expect(await codes).toEqual([
      REMOTE_CLOSE.REVOKED,
      REMOTE_CLOSE.REVOKED,
      REMOTE_CLOSE.REVOKED,
    ]);
  });

  it('closes the session when the channel factory throws', async () => {
    const h = harness({
      channel: () => {
        throw new Error('boom');
      },
    });
    // Kapanış `welcome` ile yarışır: istemci ya el sıkışma hatası ya da PROTOCOL kapanışı görür.
    const outcome = await h.dial(REMOTE_NOTIFICATIONS_CHANNEL).then(
      (background) =>
        new Promise<number>((resolve) => background.onClosed((info) => resolve(info.code))),
      (error: unknown) => error
    );
    if (typeof outcome === 'number') expect(outcome).toBe(REMOTE_CLOSE.PROTOCOL);
    else expect(outcome).toMatchObject({ code: 'PROTOCOL' });
    expect(h.opened).toEqual([]);
  });
});

async function waitUntil(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
