import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchFastPath } from './fast-path-router';
import { HeySovraCommandHub } from './command-hub';
import { HeySovraDeviceActions } from './device-actions';
import { HeySovraEcosystemActions } from './ecosystem-actions';
import { SafetyConfirmationGate } from './safety-gate';
import {
  buildMiioPacket,
  HeySovraVacuumController,
  parseMiioPacket,
  parseMiotVacuumSpecJson,
  rc4Drop1024,
  type MiioTransport,
} from './vacuum-control';

const TEST_TOKEN = '0123456789abcdef0123456789abcdef';

const SAMPLE_MIOT_SPEC_JSON: Record<string, unknown> = {
  type: 'urn:miot-spec-v2:device:vacuum:0000A006:xiaomi-c102gl:1',
  services: [
    {
      iid: 2,
      type: 'urn:miot-spec-v2:service:vacuum:00007810:xiaomi-c102gl:1',
      properties: [
        {
          iid: 1,
          type: 'urn:miot-spec-v2:property:status:00000007:xiaomi-c102gl:1',
          access: ['read', 'notify'],
          'value-list': [
            { value: 1, description: 'Idle' },
            { value: 2, description: 'Sweeping' },
            { value: 3, description: 'Paused' },
            { value: 4, description: 'Go Charging' },
            { value: 5, description: 'Charging' },
          ],
        },
        {
          iid: 4,
          type: 'urn:miot-spec-v2:property:fan-level:00000016:xiaomi-c102gl:1',
          access: ['read', 'write', 'notify'],
          'value-list': [
            { value: 0, description: 'Silent' },
            { value: 1, description: 'Standard' },
            { value: 2, description: 'Strong' },
            { value: 3, description: 'Turbo' },
          ],
        },
        {
          iid: 5,
          type: 'urn:miot-spec-v2:property:sweep-mop-type:00000199:xiaomi-c102gl:1',
          access: ['read', 'write'],
          'value-list': [
            { value: 1, description: 'Sweep' },
            { value: 2, description: 'Sweep and Mop' },
            { value: 3, description: 'Mop' },
          ],
        },
        {
          iid: 6,
          type: 'urn:miot-spec-v2:property:water-level:00000200:xiaomi-c102gl:1',
          access: ['read', 'write'],
          'value-list': [
            { value: 1, description: 'Low' },
            { value: 2, description: 'Medium' },
            { value: 3, description: 'High' },
          ],
        },
      ],
      actions: [
        { iid: 1, type: 'urn:miot-spec-v2:action:start-sweep:00002804:xiaomi-c102gl:1' },
        { iid: 2, type: 'urn:miot-spec-v2:action:stop-sweeping:00002805:xiaomi-c102gl:1' },
        { iid: 3, type: 'urn:miot-spec-v2:action:pause-sweeping:00002806:xiaomi-c102gl:1' },
      ],
    },
    {
      iid: 3,
      type: 'urn:miot-spec-v2:service:battery:00007805:xiaomi-c102gl:1',
      properties: [
        {
          iid: 1,
          type: 'urn:miot-spec-v2:property:battery-level:00000014:xiaomi-c102gl:1',
          access: ['read', 'notify'],
        },
      ],
      actions: [{ iid: 1, type: 'urn:miot-spec-v2:action:start-charge:00002802:xiaomi-c102gl:1' }],
    },
    {
      iid: 6,
      type: 'urn:miot-spec-v2:service:identify:0000782C:xiaomi-c102gl:1',
      actions: [{ iid: 1, type: 'urn:miot-spec-v2:action:identify:00002801:xiaomi-c102gl:1' }],
    },
  ],
};

describe('vacuum-control protokol ve kripto', () => {
  it('miio UDP paketini şifreleyip eksiksiz geri çözer', () => {
    const payload = JSON.stringify({ id: 42, method: 'action', params: { siid: 2, aiid: 1, in: [] } });
    const packet = buildMiioPacket(1066973233, 734719, TEST_TOKEN, payload);
    expect(packet.readUInt16BE(0)).toBe(0x2131);
    expect(packet.readUInt16BE(2)).toBe(packet.length);
    expect(packet.readUInt32BE(8)).toBe(1066973233);
    expect(packet.readUInt32BE(12)).toBe(734719);

    const decoded = parseMiioPacket(packet, TEST_TOKEN);
    expect(decoded).toEqual({ id: 42, method: 'action', params: { siid: 2, aiid: 1, in: [] } });
  });

  it('RC4 drop-1024 şifreleme ve çözme birebir geri döner', () => {
    const key = Buffer.from('test-signed-nonce-key-123456', 'utf8');
    const plain = Buffer.from('{"code":0,"result":{"list":[{"did":"1066973233"}]}}', 'utf8');
    const cipher = rc4Drop1024(key, plain);
    expect(cipher.equals(plain)).toBe(false);
    expect(rc4Drop1024(key, cipher).toString('utf8')).toBe(plain.toString('utf8'));
  });

  it('MIoT-Spec v2 JSON belgesinden tüm süpürge hizmet ve eylemlerini çıkarır', () => {
    const spec = parseMiotVacuumSpecJson('xiaomi.vacuum.c102gl', SAMPLE_MIOT_SPEC_JSON, 'urn:test', 1_000);
    expect(spec).not.toBeNull();
    expect(spec?.startSweep).toEqual({ siid: 2, aiid: 1 });
    expect(spec?.stopSweeping).toEqual({ siid: 2, aiid: 2 });
    expect(spec?.pauseSweeping).toEqual({ siid: 2, aiid: 3 });
    expect(spec?.startCharge).toEqual({ siid: 3, aiid: 1 });
    expect(spec?.locate).toEqual({ siid: 6, aiid: 1 });
    expect(spec?.status?.siid).toBe(2);
    expect(spec?.battery).toEqual({ siid: 3, piid: 1 });
    expect(spec?.fanLevel?.piid).toBe(4);
    expect(spec?.sweepMopType?.piid).toBe(5);
    expect(spec?.waterLevel?.piid).toBe(6);
  });
});

describe('HeySovraVacuumController', () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sovra-vacuum-test-'));
    storePath = join(tempDir, 'vacuum.json');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('bağlı süpürge yokken kullanıcıyı QR kurulumuna yönlendirir', async () => {
    const controller = new HeySovraVacuumController({
      storePath,
      transport: {
        handshake: vi.fn(async () => null),
        sendCommand: vi.fn(async () => null),
        discoverLan: vi.fn(async () => []),
      },
    });
    const res = await controller.execute({ action: 'start' });
    expect(res.ok).toBe(false);
    expect(res.summary).toContain('QR kodu');
  });

  it('MIoT süpürge komutlarını (başlat, duraklat, şarja dön, pil, turbo, paspas, bul) eksiksiz yürütür', async () => {
    const sent: Array<{ method: string; params: unknown }> = [];
    const transport: MiioTransport = {
      handshake: vi.fn(async (ip) => ({ ip, deviceId: 1066973233, stamp: 100 })),
      sendCommand: vi.fn(async (_ip, _token, method, params) => {
        sent.push({ method, params });
        if (method === 'get_properties') {
          return [
            { siid: 2, piid: 1, value: 5 },
            { siid: 3, piid: 1, value: 92 },
          ];
        }
        return { code: 0 };
      }),
      discoverLan: vi.fn(async () => []),
    };
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('instances?status=all')) {
        return new Response(
          JSON.stringify({
            instances: [
              { model: 'xiaomi.vacuum.c102gl', type: 'urn:miot:test', status: 'released', version: 1 },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify(SAMPLE_MIOT_SPEC_JSON), { status: 200 });
    }) as unknown as typeof fetch;

    const controller = new HeySovraVacuumController({
      storePath,
      transport,
      fetchFn,
      readArpTable: async () => 'rk3326_robot.hgw.local (192.168.1.136) at 84:46:93:82:58:6 on en0',
    });

    const saved = await controller.saveManualConfig({
      ip: '192.168.1.136',
      token: TEST_TOKEN,
      name: 'Salon Süpürgesi',
      model: 'xiaomi.vacuum.c102gl',
    });
    expect(saved.ok).toBe(true);
    expect(saved.config?.configured).toBe(true);
    expect(saved.config?.mac).toBe('84:46:93:82:58:06');

    expect((await controller.execute({ action: 'start' })).ok).toBe(true);
    expect((await controller.execute({ action: 'pause' })).ok).toBe(true);
    expect((await controller.execute({ action: 'dock' })).ok).toBe(true);
    expect((await controller.execute({ action: 'locate' })).ok).toBe(true);

    const bat = await controller.execute({ action: 'battery' });
    expect(bat.ok).toBe(true);
    expect(bat.summary).toContain('yüzde 92');
    expect(bat.summary).toContain('şarj oluyor');

    const fan = await controller.execute({ action: 'set_fan', fanLevel: 'turbo' });
    expect(fan.ok).toBe(true);
    expect(fan.summary).toContain('turbo');

    const mop = await controller.execute({
      action: 'set_mop',
      mopMode: 'sweep_and_mop',
      waterLevel: 'high',
    });
    expect(mop.ok).toBe(true);
    expect(mop.summary).toContain('süpürme ve paspas');
    expect(mop.summary).toContain('yüksek');

    expect(sent.some((s) => s.method === 'action' && (s.params as { aiid: number }).aiid === 1)).toBe(true);
    expect(
      sent.some(
        (s) =>
          s.method === 'set_properties' &&
          Array.isArray(s.params) &&
          (s.params[0] as { piid: number; value: number }).piid === 4 &&
          (s.params[0] as { piid: number; value: number }).value === 3
      )
    ).toBe(true);
  });

  it('MIoT desteklemeyen eski cihazlarda (-32601) otomatik legacy miio protokolüne geçer', async () => {
    const calls: string[] = [];
    const transport: MiioTransport = {
      handshake: vi.fn(async (ip) => ({ ip, deviceId: 555, stamp: 10 })),
      sendCommand: vi.fn(async (_ip, _token, method) => {
        calls.push(method);
        if (method === 'action') {
          const err = new Error('method not found') as Error & { miioCode?: number };
          err.miioCode = -32601;
          throw err;
        }
        if (method === 'get_status') {
          return [{ battery: 84, state: 8 }];
        }
        return ['ok'];
      }),
    };
    const controller = new HeySovraVacuumController({
      storePath,
      transport,
      fetchFn: vi.fn(async () => new Response('{}', { status: 404 })) as unknown as typeof fetch,
      readArpTable: async () => '',
    });

    await controller.saveManualConfig({ ip: '192.168.1.136', token: TEST_TOKEN, model: 'custom.vacuum.v1' });
    const startRes = await controller.execute({ action: 'start' });
    expect(startRes.ok).toBe(true);
    expect(calls).toContain('app_start');

    const statusRes = await controller.execute({ action: 'status' });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.summary).toContain('84');
  });

  it('DHCP ile IP değiştiğinde yeni IP adresini DNS/LAN üzerinden otomatik bulur', async () => {
    const transport: MiioTransport = {
      handshake: vi.fn(async (ip) =>
        ip === '192.168.1.210' ? { ip, deviceId: 1066973233, stamp: 50 } : null
      ),
      sendCommand: vi.fn(async (ip) => {
        expect(ip).toBe('192.168.1.210');
        return { code: 0 };
      }),
      discoverLan: vi.fn(async () => [{ ip: '192.168.1.210', did: '1066973233' }]),
    };

    const controller = new HeySovraVacuumController({
      storePath,
      transport,
      fetchFn: vi.fn(async () => new Response('{}', { status: 404 })) as unknown as typeof fetch,
      dnsLookupFn: async () => '192.168.1.210',
      readArpTable: async () => 'rk3326_robot.hgw.local (192.168.1.136) at 84:46:93:82:58:6 on en0',
    });

    await controller.saveManualConfig({ ip: '192.168.1.136', token: TEST_TOKEN });
    const res = await controller.execute({ action: 'dock' });
    expect(res.ok).toBe(true);
    expect((await controller.getConfigSummary({ scanLan: false })).localIp).toBe('192.168.1.210');
  });

  it('Xiaomi Cloud QR eşleştirmesi ile cihazı çekip kaydeder', async () => {
    const ssecurity = Buffer.from('1234567890abcdef').toString('base64');
    const transport: MiioTransport = {
      handshake: vi.fn(async (ip) => ({ ip, deviceId: 1066973233, stamp: 1 })),
      sendCommand: vi.fn(async () => ({ code: 0 })),
      discoverLan: vi.fn(async () => [{ ip: '192.168.1.136', did: '1066973233', hostname: 'rk3326_robot.hgw.local' }]),
    };

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('longPolling/loginUrl')) {
        return new Response(
          '&&&START&&&' +
            JSON.stringify({
              qr: 'https://account.xiaomi.com/pass/qr/test.png',
              loginUrl: 'https://account.xiaomi.com/login/test',
              lp: 'https://sgp.lp.account.xiaomi.com/lp/s?k=test',
              timeout: 120,
            }),
          { status: 200 }
        );
      }
      if (url.includes('/pass/qr/test.png')) {
        return new Response(Buffer.from([137, 80, 78, 71]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.includes('/lp/s?k=test')) {
        return new Response(
          '&&&START&&&' +
            JSON.stringify({
              userId: 987654321,
              ssecurity,
              location: 'https://sts.api.io.mi.com/sts?ticket=ok',
            }),
          { status: 200 }
        );
      }
      if (url.includes('sts.api.io.mi.com/sts')) {
        return new Response('ok', {
          status: 200,
          headers: { 'set-cookie': 'serviceToken=tok_abc123; Path=/; HttpOnly' },
        });
      }
      if (url.includes('api.io.mi.com')) {
        const parsedUrl = new URL(url);
        const nonce = parsedUrl.searchParams.get('_nonce') ?? '';
        const signedNonce = createHash('sha256')
          .update(Buffer.from(ssecurity, 'base64'))
          .update(Buffer.from(nonce, 'base64'))
          .digest();
        const encrypt = (obj: unknown) =>
          rc4Drop1024(signedNonce, Buffer.from(JSON.stringify(obj), 'utf8')).toString('base64');

        if (url.includes('de.api.io.mi.com') && url.includes('/v2/homeroom/gethome')) {
          return new Response(encrypt({ result: { homelist: [{ id: '1001' }] } }), { status: 200 });
        }
        if (url.includes('de.api.io.mi.com') && url.includes('/v2/home/home_device_list')) {
          return new Response(
            encrypt({
              result: {
                device_info: [
                  {
                    did: '1066973233',
                    name: 'Xiaomi Robot Vacuum S10',
                    model: 'xiaomi.vacuum.c102gl',
                    localip: '192.168.1.136',
                    mac: '84:46:93:82:58:06',
                    token: TEST_TOKEN,
                  },
                ],
              },
            }),
            { status: 200 }
          );
        }
        return new Response(encrypt({ result: {} }), { status: 200 });
      }
      if (url.includes('instances?status=all')) {
        return new Response(
          JSON.stringify({
            instances: [{ model: 'xiaomi.vacuum.c102gl', type: 'urn:miot:test', status: 'released' }],
          }),
          { status: 200 }
        );
      }
      if (url.includes('miot-spec-v2/instance')) {
        return new Response(JSON.stringify(SAMPLE_MIOT_SPEC_JSON), { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const controller = new HeySovraVacuumController({
      storePath,
      transport,
      fetchFn,
      readArpTable: async () => '',
    });

    const started = await controller.startQrPairing();
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.qrDataUrl.startsWith('data:image/png;base64,')).toBe(true);

    // Arka plan long-poll'un bitmesini bekle
    let polled = controller.pollQrPairing(started.sessionId);
    for (let i = 0; i < 30 && polled.status !== 'completed'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      polled = controller.pollQrPairing(started.sessionId);
    }

    expect(polled.status).toBe('completed');
    expect(polled.selected?.configured).toBe(true);
    expect(polled.selected?.name).toBe('Xiaomi Robot Vacuum S10');
    expect(polled.selected?.model).toBe('xiaomi.vacuum.c102gl');
  });
});

describe('fast-path-router süpürge sesli komutları', () => {
  const match = (userText: string, tvMode = false) =>
    matchFastPath({ userText, channel: 'desktop', tvMode });

  it('temel başlatma, durdurma, duraklatma ve şarja dönme komutlarını anında yakalar', () => {
    expect(match('Hey Sovra, süpürgeyi çalıştır')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'start' } },
    });
    expect(match('evi süpür')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'start' } },
    });
    expect(match('şarja geri dön')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'dock' } },
    });
    expect(match('süpürgeyi şarja gönder')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'dock' } },
    });
    expect(match('süpürgeyi durdur', true)).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'stop' } },
    });
    expect(match('süpürgeyi duraklat')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'pause' } },
    });
  });

  it('pil, durum, bulma, emiş gücü ve paspas komutlarını doğru eşler', () => {
    expect(match('süpürgenin şarjı kaç')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'battery' } },
    });
    expect(match('süpürge ne yapıyor')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'status' } },
    });
    expect(match('süpürge nerede')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'locate' } },
    });
    expect(match('süpürgeyi turbo moda al')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'set_fan', fanLevel: 'turbo' } },
    });
    expect(match('turbo modda evi süpür')).toEqual({
      kind: 'action_calls',
      actionCalls: [
        { action: 'vacuum_control', args: { action: 'set_fan', fanLevel: 'turbo' } },
        { action: 'vacuum_control', args: { action: 'start' } },
      ],
    });
    expect(match('evi paspasla')).toEqual({
      kind: 'action_calls',
      actionCalls: [
        { action: 'vacuum_control', args: { action: 'set_mop', mopMode: 'mop' } },
        { action: 'vacuum_control', args: { action: 'start' } },
      ],
    });
    expect(match('paspas suyunu yüksek yap')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'vacuum_control', args: { action: 'set_mop', waterLevel: 'high' } },
    });
  });

  it('TV kumanda komutlarını bozmaz', () => {
    expect(match('durdur', true)).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'pause' } },
    });
    expect(match("TV'yi kapat")).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'power_off' } },
    });
  });

  it('CommandHub üzerinden vacuum_control eylemini yürütür', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'sovra-hub-vac-'));
    try {
      const vacuumController = new HeySovraVacuumController({
        storePath: join(tempDir, 'vacuum.json'),
        transport: {
          handshake: async (ip) => ({ ip, deviceId: 123, stamp: 1 }),
          sendCommand: async () => ({ code: 0 }),
        },
        fetchFn: vi.fn(async () => new Response('{}', { status: 404 })) as unknown as typeof fetch,
        readArpTable: async () => '',
      });
      await vacuumController.saveManualConfig({ ip: '192.168.1.136', token: TEST_TOKEN });
      const ecosystemActions = new HeySovraEcosystemActions({ vacuumController });
      const hub = new HeySovraCommandHub({
        ports: {},
        deviceActions: new HeySovraDeviceActions(),
        ecosystemActions,
        safetyGate: new SafetyConfirmationGate(),
      });
      const result = await hub.executeAction(
        { action: 'vacuum_control', args: { action: 'dock' } },
        { channel: 'desktop', userText: 'şarja geri dön', projects: [] }
      );
      expect(result.ok).toBe(true);
      expect(result.summary).toContain('şarja');
      expect(result.stopLoop).toBe(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
