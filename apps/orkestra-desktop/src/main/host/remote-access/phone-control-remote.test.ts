import type { Secret } from '@orkestra/shared';
import { noopLogger } from '@orkestra/shared/logger';
import {
  base64UrlDecode,
  connectRemoteTransport,
  createMemorySocketPair,
  REMOTE_CLOSE,
  REMOTE_NOTIFICATIONS_CHANNEL,
  type RemoteClientTransport,
} from '@orkestra/wire/remote';
import type { RemoteListener, RemoteServer } from '@orkestra/wire/remote/node';
import { connect, type Controller } from '@orkestra/wire/rpc';
import { describe, expect, it } from 'vitest';
import { AgentActivityFeed } from '@core/features/agent-activity/node/agent-activity-feed';
import { createAgentActivityWireController } from '@core/features/agent-activity/node/wire-controller';
import {
  phoneCommandEventSchema,
  type PhoneCommandEvent,
} from '@core/features/phone-control/api/contract';
import {
  PHONE_DISCONNECTED_MESSAGE,
  PhoneControlHub,
  type StoredPhoneControlState,
} from '@core/features/phone-control/node/phone-control-hub';
import { parsePairingPayload } from '@core/features/remote-access/api/pairing-payload';
import {
  RemoteAccessService,
  type StoredRemoteAccessState,
} from '@core/features/remote-access/node/remote-access-service';
import type { SecretStore } from '@core/primitives/secrets/api/secret-store';

// Uçtan uca (servis düzeyi): gerçek uzak erişim servisi + telefon kontrolü merkezi + gerçek
// şifreli el sıkışma (bellek içi soket). Telefonun arka plan servisinin `notifications` kanalında
// yaptığını taklit eder: `attach phoneControl.commands` → `hello` → komut → `respond`.

class MemorySecrets implements SecretStore {
  readonly values = new Map<string, Secret<string>>();
  async getSecret(key: string) {
    return this.values.get(key) ?? null;
  }
  async setSecret(key: string, value: Secret<string>) {
    this.values.set(key, value);
  }
  async deleteSecret(key: string) {
    this.values.delete(key);
  }
}

const HELLO = {
  enabled: true,
  accessibility: true,
  device: { model: 'Pixel 9', android: '16', width: 720, height: 1600, scale: 0.5902 },
};

async function setup() {
  let persisted: StoredRemoteAccessState | null = null;
  let phoneState: StoredPhoneControlState | null = null;
  let captured: RemoteServer | undefined;
  const hub = new PhoneControlHub({
    store: {
      load: async () => phoneState,
      save: async (state) => {
        phoneState = structuredClone(state);
      },
    },
    logger: noopLogger,
  });
  const feed = new AgentActivityFeed({
    resolveContext: async () => null,
    hostName: () => 'Ornek-Mac',
    pruneIntervalMs: 0,
  });
  const service = new RemoteAccessService({
    persistence: {
      load: async () => (persisted ? structuredClone(persisted) : null),
      save: async (state) => {
        persisted = structuredClone(state);
      },
    },
    secrets: new MemorySecrets(),
    logger: noopLogger,
    hostName: () => 'Ornek-Mac',
    networkInterfaces: () => ({
      en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
    }),
    isSecureStorageAvailable: () => true,
    listen: async (server, options) => {
      captured = server;
      const listener: RemoteListener = { port: options.port || 50999, close: async () => {} };
      return listener;
    },
    pickPort: () => 50123,
  });
  service.attachAgentActivity({
    controller: createAgentActivityWireController(feed),
    setPublishing: (enabled) => feed.setPublishing(enabled),
    dispose: () => feed.dispose(),
  });
  service.attachPhoneControl(hub);
  const controllers: Record<string, Controller> = {};
  await service.start(controllers);
  const enabled = await service.setEnabled(true);
  if (!enabled.success) throw new Error(enabled.error.message);
  const pairing = await service.createPairing();
  if (!pairing.success) throw new Error(pairing.error.message);
  const payload = parsePairingPayload(pairing.data.payload)!;

  const dial = (channel?: string): Promise<RemoteClientTransport> => {
    const pair = createMemorySocketPair();
    captured!.handleConnection(pair.server, '10.0.0.2');
    return connectRemoteTransport({
      url: 'ws://memory',
      deviceId: payload.d,
      secret: base64UrlDecode(payload.s)!,
      clientName: 'Pixel 9',
      platform: 'android',
      createSocket: () => pair.client,
      pingIntervalMs: 0,
      idleTimeoutMs: 0,
      ...(channel ? { channel } : {}),
    });
  };
  return { service, hub, dial, deviceId: payload.d, phoneState: () => phoneState };
}

/** Telefonun arka plan servisi gibi: abone ol, `hello` gönder, gelen komutları topla. */
async function attachPhone(transport: RemoteClientTransport) {
  const connection = connect(transport);
  const commands: PhoneCommandEvent[] = [];
  await connection.attach('phoneControl.commands', (update) => {
    commands.push(phoneCommandEventSchema.parse((update.delta as { event: unknown }).event));
  });
  await expect(connection.call('phoneControl.hello', HELLO)).resolves.toEqual({ accepted: true });
  return { connection, commands };
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('phone control over the remote notifications channel', () => {
  it('round-trips a command to the phone and back, including a large screenshot', async () => {
    const ctx = await setup();
    const background = await ctx.dial(REMOTE_NOTIFICATIONS_CHANNEL);
    const phone = await attachPhone(background);
    await waitFor(() => ctx.hub.pickDevice() !== null);
    expect(ctx.hub.pickDevice()).toMatchObject({ deviceId: ctx.deviceId, accessibility: true });
    expect(ctx.phoneState()?.devices[ctx.deviceId]?.enabled).toBe(true);

    const tap = ctx.hub.execute(ctx.deviceId, 'tap', { x: 360, y: 820 });
    await waitFor(() => phone.commands.length === 1);
    expect(phone.commands[0]).toMatchObject({
      type: 'command',
      tool: 'tap',
      args: { x: 360, y: 820 },
    });
    await expect(
      phone.connection.call('phoneControl.respond', {
        id: phone.commands[0]!.id,
        ok: true,
        text: 'Tapped (360, 820).',
      })
    ).resolves.toEqual({ accepted: true });
    await expect(tap).resolves.toEqual({ ok: true, text: 'Tapped (360, 820).' });

    // ~3 MiB base64 ekran görüntüsü kanaldan geçer (sınır 4 MiB).
    const data = 'A'.repeat(3 * 1024 * 1024);
    const shot = ctx.hub.execute(ctx.deviceId, 'screenshot', {});
    await waitFor(() => phone.commands.length === 2);
    await phone.connection.call('phoneControl.respond', {
      id: phone.commands[1]!.id,
      ok: true,
      image: { data, mimeType: 'image/jpeg', width: 720, height: 1600 },
    });
    const result = await shot;
    expect(result.ok && result.image?.data.length).toBe(data.length);

    // Fazla büyük yanıt uzak yüzeyde reddedilir.
    await expect(
      phone.connection.call('phoneControl.respond', {
        id: 'x',
        ok: true,
        image: { data: `${'A'.repeat(4 * 1024 * 1024)}AAAA`, mimeType: 'image/jpeg' },
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_MISMATCH' });

    const state = await ctx.service.getState();
    expect(state.devices[0]).toMatchObject({
      notificationsConnected: true,
      phoneControl: { enabled: true, connected: true, accessibility: true },
    });
    await ctx.service.dispose();
  });

  it('keeps phoneControl off the main session and keeps the activity feed on the channel', async () => {
    const ctx = await setup();
    const main = connect(await ctx.dial());
    await expect(main.call('phoneControl.hello', HELLO)).rejects.toMatchObject({
      code: 'UNKNOWN_PROCEDURE',
    });
    await expect(main.attach('phoneControl.commands', () => {})).rejects.toBeDefined();

    const background = connect(await ctx.dial(REMOTE_NOTIFICATIONS_CHANNEL));
    await expect(background.call('agentActivity.getSnapshot', undefined)).resolves.toMatchObject({
      publishing: true,
    });
    await ctx.service.dispose();
  });

  it('rejects the pending command when the phone disconnects and forgets it on revoke', async () => {
    const ctx = await setup();
    const background = await ctx.dial(REMOTE_NOTIFICATIONS_CHANNEL);
    const phone = await attachPhone(background);
    await waitFor(() => ctx.hub.pickDevice() !== null);
    const pending = ctx.hub.execute(ctx.deviceId, 'ui_tree', {});
    const outcome = pending.catch((error: unknown) => error);
    await waitFor(() => phone.commands.length === 1);

    const closed = new Promise<number>((resolve) =>
      background.onClosed((info) => resolve(info.code))
    );
    const revoked = await ctx.service.revokeDevice(ctx.deviceId);
    expect(revoked.success).toBe(true);
    expect(await closed).toBe(REMOTE_CLOSE.REVOKED);
    expect(((await outcome) as Error).message).toBe(PHONE_DISCONNECTED_MESSAGE);
    expect(ctx.hub.pickDevice()).toBeNull();
    await waitFor(() => ctx.phoneState()?.devices[ctx.deviceId] === undefined);
    expect(await ctx.hub.hasEnabledDevice()).toBe(false);
    await ctx.service.dispose();
  });
});
