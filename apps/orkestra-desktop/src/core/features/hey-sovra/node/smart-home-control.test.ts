import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAwsV4SignedHeaders,
  classifySmartHomeKind,
  extractHomeWhizByteMap,
  HeySovraSmartHomeController,
  parseMiotAirPurifierSpecJson,
  renderQrSvgDataUrl,
  tuyaAesGcmDecrypt,
  tuyaAesGcmEncrypt,
  tuyaDeriveSecret,
  tuyaRestfulSign,
} from './smart-home-control';
import { matchFastPath } from './fast-path-router';
import type { MiioTransport } from './vacuum-control';

describe('smart-home-control crypto & helpers', () => {
  it('encrypts and decrypts Smart Life AES-128-GCM payloads and signs requests', () => {
    const rid = '123e4567-e89b-12d3-a456-426614174000';
    const hashKey = '0123456789abcdef0123456789abcdef';
    const secret = tuyaDeriveSecret(rid, '', hashKey);
    expect(secret).toHaveLength(16);

    const payload = JSON.stringify({ commands: [{ code: 'start', value: true }] });
    const enc = tuyaAesGcmEncrypt(payload, secret, 'AbCdEfGhJkMn');
    // Python AESGCM returns base64(nonce12) + base64(cipher+tag), whereas server responses are single base64(nonce12+cipher+tag)
    const nonceBuf = Buffer.from('AbCdEfGhJkMn', 'utf8');
    const b64Nonce = nonceBuf.toString('base64');
    expect(enc.startsWith(b64Nonce)).toBe(true);
    const cipherBuf = Buffer.from(enc.slice(b64Nonce.length), 'base64');
    const serverStyle = Buffer.concat([nonceBuf, cipherBuf]).toString('base64');
    expect(tuyaAesGcmDecrypt(serverStyle, secret)).toBe(payload);

    const sig = tuyaRestfulSign(hashKey, '', enc, {
      'X-appKey': 'HA_3y9q4ak7g4ephrvke',
      'X-requestId': rid,
      'X-time': '1734000000000',
      'X-token': 'tok123',
    });
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
  });

  it('generates valid SVG QR data URL for Smart Life pairing', () => {
    const dataUrl = renderQrSvgDataUrl('tuyaSmart--qrLogin?token=EU1234567890');
    expect(dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const svg = Buffer.from(dataUrl.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8');
    expect(svg).toContain('<svg');
    expect(svg).toContain('<path');
  });

  it('builds valid AWS V4 signed headers for HomeWhiz execute-api and iotdata', () => {
    const headers = buildAwsV4SignedHeaders({
      method: 'GET',
      host: 'ajf7v9dcoe69w-ats.iot.eu-west-1.amazonaws.com',
      canonicalUri: '/things/T12345/shadow',
      region: 'eu-west-1',
      service: 'iotdata',
      accessKey: 'ASIAEXAMPLE',
      secretKey: 'secret-key-example',
      sessionToken: 'session-token-example',
      nowMs: Date.UTC(2026, 11, 12, 10, 0, 0),
    });
    expect(headers['x-amz-date']).toBe('20261212T100000Z');
    expect(headers.Authorization).toContain('AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE/20261212/eu-west-1/iotdata/aws4_request');
    expect(headers['x-amz-security-token']).toBe('session-token-example');
  });

  it('parses Xiaomi air purifier MIoT-Spec v2 and Beko HomeWhiz byte-map', () => {
    const spec = parseMiotAirPurifierSpecJson('zhimi.airp.mb5', {
      services: [
        {
          iid: 2,
          type: 'urn:miot-spec-v2:service:air-purifier:00007811:zhimi-mb5:1',
          properties: [
            { iid: 1, type: 'urn:miot-spec-v2:property:on:00000006:zhimi-mb5:1' },
            {
              iid: 4,
              type: 'urn:miot-spec-v2:property:mode:00000008:zhimi-mb5:1',
              'value-list': [
                { value: 0, description: 'Auto' },
                { value: 1, description: 'Sleep' },
                { value: 2, description: 'Favorite' },
              ],
            },
            { iid: 5, type: 'urn:miot-spec-v2:property:fan-level:00000016:zhimi-mb5:1' },
          ],
        },
        {
          iid: 3,
          type: 'urn:miot-spec-v2:service:environment:0000780A:zhimi-mb5:1',
          properties: [
            { iid: 4, type: 'urn:miot-spec-v2:property:pm2.5-density:00000034:zhimi-mb5:1' },
            { iid: 7, type: 'urn:miot-spec-v2:property:temperature:00000020:zhimi-mb5:1' },
            { iid: 1, type: 'urn:miot-spec-v2:property:relative-humidity:0000000C:zhimi-mb5:1' },
          ],
        },
      ],
    });
    expect(spec?.on).toEqual({ siid: 2, piid: 1 });
    expect(spec?.pm25).toEqual({ siid: 3, piid: 4 });
    expect(spec?.temperature).toEqual({ siid: 3, piid: 7 });

    const byteMap = extractHomeWhizByteMap({
      deviceStates: {
        wifiArrayReadIndex: 35,
        wifiArrayWriteIndex: 35,
        states: [
          { strKey: 'DEVICE_STATE_RUNNING', wifiArrayValue: 30 },
          { strKey: 'DEVICE_STATE_PAUSED', wifiArrayValue: 20 },
        ],
      },
      progressVariables: {
        remaining: {
          hour: { wifiArrayIndex: 44 },
          minute: { wifiArrayIndex: 45 },
        },
      },
      remoteControl: { wifiArrayReadIndex: 43 },
    });
    expect(byteMap.stateReadIndex).toBe(35);
    expect(byteMap.remainingHourIndex).toBe(44);
    expect(byteMap.remainingMinuteIndex).toBe(45);
    expect(byteMap.remoteControlReadIndex).toBe(43);

    expect(classifySmartHomeKind({ applianceType: 3, name: 'Beko' })).toBe('dishwasher');
    expect(classifySmartHomeKind({ applianceType: 'TD', name: 'Haier' })).toBe('dryer');
    expect(classifySmartHomeKind({ applianceType: 'WM', name: 'Haier' })).toBe('washer');
    expect(classifySmartHomeKind({ model: 'zhimi.airp.mb5' })).toBe('air_purifier');
  });
});

describe('HeySovraSmartHomeController integrations', () => {
  let tmpDir: string;
  let storePath: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'sovra-smart-home-'));
    storePath = join(tmpDir, 'smart-home.json');
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('controls Xiaomi Air Purifier locally via miio transport', async () => {
    let enabled = true;
    const sendCommand = vi.fn(async (_ip: string, _tok: string, method: string) => {
      if (method === 'set_properties') enabled = false;
      if (method === 'get_properties') {
        return [
          { siid: 2, piid: 2, code: 0, value: enabled },
          { siid: 2, piid: 5, code: 0, value: 0 },
          { siid: 3, piid: 6, code: 0, value: 14 },
          { siid: 3, piid: 7, code: 0, value: 48 },
          { siid: 3, piid: 8, code: 0, value: 23 },
          { siid: 4, piid: 3, code: 0, value: 82 },
        ];
      }
      return [{ siid: 2, piid: 2, code: 0 }];
    });
    const transport: MiioTransport = {
      handshake: vi.fn(async () => null),
      sendCommand,
    };
    const fetchFn = vi.fn(async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;

    const controller = new HeySovraSmartHomeController({ storePath, transport, fetchFn });
    await controller.importXiaomiCloudDevices([
      {
        did: '2001',
        name: 'Salon Hava Temizleyici',
        model: 'zhimi.airp.mb5',
        localIp: '192.168.1.180',
        server: 'in',
        isVacuum: false,
        token: 'a'.repeat(32),
      },
    ]);

    const status = await controller.execute({ target: 'air_purifier', action: 'status' });
    expect(status.ok).toBe(true);
    expect(status.summary).toContain('Salon Hava Temizleyici');
    expect(status.summary).toContain('PM2.5: 14');
    expect(status.summary).toContain('yüzde 48');

    const off = await controller.execute({ target: 'air_purifier', action: 'turn_off' });
    expect(off.ok).toBe(true);
    expect(off.summary).toContain('kapatıldı');
  });

  it('connects Samsung SmartThings and reads refrigerator status + rapid cooling', async () => {
    let cooling = 'off';
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/devices')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                deviceId: 'fridge-1',
                name: 'Samsung Fridge',
                label: 'Mutfak Buzdolabı',
                ocf: { ocfDeviceType: 'oic.d.refrigerator' },
                components: [
                  { id: 'main', capabilities: [{ id: 'refrigeration' }, { id: 'contactSensor' }] },
                  { id: 'cooler', capabilities: [{ id: 'temperatureMeasurement' }] },
                  { id: 'freezer', capabilities: [{ id: 'temperatureMeasurement' }] },
                ],
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/devices/fridge-1/health')) return Response.json({ state: 'ONLINE' });
      if (url.endsWith('/devices/fridge-1/status')) {
        return new Response(
          JSON.stringify({
            components: {
              main: {
                contactSensor: { contact: { value: 'closed' } },
                refrigeration: { rapidCooling: { value: cooling } },
              },
              cooler: { temperatureMeasurement: { temperature: { value: 4 } } },
              freezer: { temperatureMeasurement: { temperature: { value: -18 } } },
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/devices/fridge-1/commands') && init?.method === 'POST') {
        expect(JSON.parse(String(init.body)).commands[0].arguments).toEqual(['on']);
        cooling = 'on';
        return new Response(JSON.stringify({ results: [{ status: 'ACCEPTED' }] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const controller = new HeySovraSmartHomeController({ storePath, fetchFn });
    const conn = await controller.connectSmartThings({ accessToken: 'st-pat-token-123456' });
    expect(conn.ok).toBe(true);
    expect(conn.state?.devices[0]?.kind).toBe('refrigerator');

    const status = await controller.execute({ target: 'refrigerator', action: 'status' });
    expect(status.ok).toBe(true);
    expect(status.summary).toContain('4 derece');
    expect(status.summary).toContain('-18 derece');
    expect(status.summary).toContain('kapısı kapalı');

    const cool = await controller.execute({ target: 'refrigerator', action: 'rapid_cool_on' });
    expect(cool.ok).toBe(true);
    expect(cool.summary).toContain('hızlı soğutma açıldı');
  });

  it('saves only the Samsung fridge and never dispatches to offline hardware', async () => {
    const smartThingsPort = {
      devices: vi.fn(async () => [
        { deviceId: 'tv', name: 'TV' },
        { deviceId: 'fridge', name: 'Samsung-Refrigerator', label: 'Mutfak' },
      ]),
      read: vi.fn(async () => ({
        health: { state: 'OFFLINE' },
        components: { cooler: { temperatureMeasurement: { temperature: { value: 3 } } } },
      })),
      send: vi.fn(),
      logout: vi.fn(),
    };
    const controller = new HeySovraSmartHomeController({ storePath, smartThingsPort });
    const res = await controller.connectSmartThings({ useCli: true });
    expect(res.ok).toBe(true);
    expect(res.state?.devices.map((device) => device.name)).toEqual(['Mutfak']);
    const saved = JSON.parse(await readFile(storePath, 'utf8')).smartThings;
    expect(saved).not.toHaveProperty('accessToken');
    expect(saved).not.toHaveProperty('refreshToken');
    const reopened = new HeySovraSmartHomeController({ storePath, smartThingsPort });
    const status = await reopened.execute({ target: 'refrigerator', action: 'status' });
    expect(status.summary).toContain('çevrimdışı');
    expect(status.summary).not.toContain('derece');
    const action = await reopened.execute({ target: 'refrigerator', action: 'rapid_cool_on' });
    expect(action.ok).toBe(false);
    expect(smartThingsPort.send).not.toHaveBeenCalled();
    await reopened.disconnectProvider('smartthings');
    expect(smartThingsPort.logout).toHaveBeenCalledOnce();
    expect((await reopened.getState()).devices).toEqual([]);
  });

  it('does not claim a Samsung connection when there is no refrigerator', async () => {
    const port = { devices: async () => [{deviceId:'tv',name:'TV'}], read: vi.fn(), send: vi.fn(), logout: vi.fn() };
    const controller = new HeySovraSmartHomeController({ storePath, smartThingsPort:port });
    expect((await controller.connectSmartThings({ useCli:true })).ok).toBe(false);
    expect((await controller.getState()).providers.find(p=>p.provider==='smartthings')?.connected).toBe(false);
  });

  it('connects Haier hOn (2026 CIAM PKCE) and reports washer remaining time & remote-control guard', async () => {
    let connection: string | undefined = 'CONNECTED';
    let remote = '0';
    let mode = '2';
    const fetchFn = vi.fn(async (url: string) => {
      if (url.includes('/ciam/authorize')) {
        return new Response(JSON.stringify({ session_id: 'sess-1' }), { status: 200 });
      }
      if (url.includes('/ciam/token')) {
        return new Response(
          JSON.stringify({
            tokens: {
              id_token: 'id-1',
              access_token: 'acc-1',
              refresh_token: 'ref-1',
              cognito_token: 'cog-1',
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/unified-api/v1/view/appliance-list')) {
        return new Response(
          JSON.stringify({
            modules: {
              applianceList: {
                payload: {
                  appliances: [
                    { macAddress: 'aa-bb-11', applianceTypeName: 'WM', nickName: 'Haier Çamaşır' },
                    { macAddress: 'aa-bb-22', applianceTypeName: 'TD', nickName: 'Haier Kurutma' },
                  ],
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/commands/v1/context')) {
        return new Response(
          JSON.stringify({
            payload: {
              resultCode: '0',
              lastConnEvent: { category: connection },
              shadow: {
                parameters: {
                  machMode: { parNewVal: mode },
                  remainingTimeMM: { parNewVal: '42' },
                  remoteCtrValid: { parNewVal: remote },
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    let now = Date.now();
    const controller = new HeySovraSmartHomeController({ storePath, fetchFn, now: () => now });
    const conn = await controller.connectHaierHon({ email: 'selim@example.com', password: 'secret' });
    expect(conn.ok).toBe(true);
    expect(conn.state?.devices).toHaveLength(2);
    expect(JSON.parse(await readFile(storePath, 'utf8')).haierHon).not.toHaveProperty('password');
    now += 8 * 3600_000;

    const status = await controller.execute({ target: 'washer', action: 'status' });
    expect(status.ok).toBe(true);
    expect(status.summary).toContain('42 dakika');
    expect(vi.mocked(fetchFn).mock.calls.filter(([url]) => String(url).includes('/ciam/authorize'))).toHaveLength(1);
    expect(vi.mocked(fetchFn).mock.calls.filter(([url]) => String(url).includes('/ciam/token'))).toHaveLength(2);

    const pause = await controller.execute({ target: 'washer', action: 'pause' });
    expect(pause.ok).toBe(false);
    expect(pause.summary).toContain('uzaktan kontrol');
    remote = '1';
    const live = await controller.execute({ target: 'dryer', action: 'status' });
    expect(live.summary).toContain('uzaktan kontrol açık');
    connection = 'DISCONNECTED';
    const stale = await controller.execute({ target: 'washer', action: 'status' });
    expect(stale.summary).toContain('Çamaşır makinesi çevrimdışı');
    expect(stale.summary).not.toContain('42 dakika');
    expect(stale.summary).not.toContain('çalışıyor');
    expect((await controller.execute({ target: 'washer', action: 'start' })).ok).toBe(false);
    mode = '7';
    const finished = await controller.execute({ target: 'dryer', action: 'status' });
    expect(finished.summary).toContain('çevrimdışı');
    expect(finished.summary).toContain('Son kayıtlı program tamamlandı');
    connection = undefined;
    expect((await controller.execute({ target: 'dryer', action: 'start' })).ok).toBe(false);
    expect(vi.mocked(fetchFn).mock.calls.some(([url]) => String(url).includes('/commands/v1/send'))).toBe(false);
  });

  it('does not mark an empty hOn account as paired', async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.includes('/ciam/authorize')) return Response.json({ session_id: 'sample' });
      if (url.includes('/ciam/token')) return Response.json({ tokens: { id_token: 'a', cognito_token: 'b' } });
      return Response.json({ payload: { appliances: [] } });
    }) as unknown as typeof fetch;
    const controller = new HeySovraSmartHomeController({ storePath, fetchFn });
    const result = await controller.connectHaierHon({ email: 'sample@example.com', password: 'example' });
    expect(result.ok).toBe(false);
    expect((await controller.getState()).providers.find((p) => p.provider === 'haier_hon')?.connected).toBe(false);
  });

  it('does not expose hOn authorization URLs when a network error includes the URL', async () => {
    const fetchFn = vi.fn(async (url: string) => { throw new Error(url); }) as unknown as typeof fetch;
    const controller = new HeySovraSmartHomeController({ storePath, fetchFn });
    const result = await controller.connectHaierHon({ email: 'sample@example.com', password: 'example' });
    expect(result.ok).toBe(false);
    expect(result.error).not.toContain('example');
  });

  it('connects Beko HomeWhiz and decodes dishwasher shadow remaining time', async () => {
    const wfa = new Array<number>(30).fill(0);
    wfa[9] = 30; // index 26 + 9 = 35 -> RUNNING
    wfa[17] = 1; // index 43 -> remoteControl enabled
    wfa[18] = 1; // index 44 -> 1 hour
    wfa[19] = 25; // index 45 -> 25 min

    const fetchFn = vi.fn(async (url: string) => {
      if (url.includes('/auth/login')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              credentials: {
                accessKey: 'ASIA1',
                secretKey: 'SEC1',
                sessionToken: 'TOK1',
                expiration: Date.now() + 3_600_000,
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/my-homes')) {
        return new Response(JSON.stringify({ data: [{ id: 101 }] }), { status: 200 });
      }
      if (url.endsWith('/my-homes/101')) {
        return new Response(
          JSON.stringify({
            data: {
              appliances: [
                {
                  applianceId: 'T999',
                  name: 'Beko Bulaşık',
                  model: 'BM 6046',
                  applianceType: 3,
                  connectivity: 'WIFI',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/procam/contents')) {
        return new Response(
          JSON.stringify({
            data: { results: [{ cid: 'C1', ctype: 'CONFIGURATION', ver: 1, lang: 'en-GB' }] },
          }),
          { status: 200 }
        );
      }
      if (url.includes('s3-eu-west-1.amazonaws.com')) {
        return new Response(
          JSON.stringify({
            deviceStates: {
              wifiArrayReadIndex: 35,
              wifiArrayWriteIndex: 35,
              states: [{ strKey: 'DEVICE_STATE_RUNNING', wifiArrayValue: 30 }],
            },
            progressVariables: {
              remaining: { hour: { wifiArrayIndex: 44 }, minute: { wifiArrayIndex: 45 } },
            },
            remoteControl: { wifiArrayReadIndex: 43 },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/things/T999/shadow')) {
        return new Response(
          JSON.stringify({ state: { reported: { wfa, wfaStartOffset: 26 } } }),
          { status: 200 }
        );
      }
      if (url.includes('/topics/T999/tuyacommand')) {
        return new Response(JSON.stringify({ message: 'OK' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const controller = new HeySovraSmartHomeController({ storePath, fetchFn });
    const conn = await controller.connectBekoHomeWhiz({ username: 'selim@example.com', password: 'pw' });
    expect(conn.ok).toBe(true);

    const status = await controller.execute({ target: 'dishwasher', action: 'status' });
    expect(status.ok).toBe(true);
    expect(status.summary).toContain('çalışıyor');
    expect(status.summary).toContain('1 saat 25 dakika');

    const pause = await controller.execute({ target: 'dishwasher', action: 'pause' });
    expect(pause.ok).toBe(true);
    expect(pause.summary).toContain('duraklatıldı');
  });

  it('never launches a phone app or marks the old iCSee switch as paired', async () => {
    const controller = new HeySovraSmartHomeController({ storePath });
    const cfg = await controller.configureIcseeFeeder({ enabled: true });
    expect(cfg.ok).toBe(false);
    expect((await controller.getState()).devices).toEqual([]);
    for (const target of ['pet_feeder', 'air_purifier', 'washer', 'dryer', 'dishwasher', 'cat_litter_box', 'refrigerator'] as const) {
      const result = await controller.execute({target, action:'status'});
      expect(result.ok).toBe(false);
      expect(result.data).toBeUndefined();
    }
    expect((await controller.execute({target:'pet_feeder',action:'feed'})).ok).toBe(false);
  });

  it('uses the matching LAN id on a changed address and checks 4 Compact state after writes', async () => {
    let power=false;
    const transport: MiioTransport = {
      discoverLan: async()=>[{ip:'192.168.1.77',did:'12'}],
      handshake: async()=>null,
      sendCommand: vi.fn(async(ip,_token,method,props)=>{
        expect(ip).toBe('192.168.1.77');
        expect(props).toEqual(expect.arrayContaining([expect.objectContaining({did:'12',siid:2,piid:1})]));
        if(method==='set_properties') {
          power=true;
          return [{code:0}];
        }
        return [{siid:2,piid:1,code:0,value:power},{siid:3,piid:4,code:0,value:9},{siid:4,piid:1,code:0,value:41}];
      }),
    };
    const controller = new HeySovraSmartHomeController({storePath, transport});
    const record = {name:'Salon',model:'xiaomi.airp.cpa4',localIp:'192.168.1.80',token:'a'.repeat(32),server:'de',isVacuum:false};
    await controller.importXiaomiCloudDevices([{...record,did:'11',name:'Eski'},{...record,did:'12'}]);
    const status=await controller.execute({target:'air_purifier',action:'status'});
    expect(status.summary).toContain('Salon şu an kapalı');
    expect(status.summary).toContain('PM2.5: 9');
    expect(status.summary).toContain('yüzde 41');
    const on=await controller.execute({target:'air_purifier',action:'turn_on'});
    expect(on.ok).toBe(true);
    expect(transport.sendCommand).toHaveBeenCalledTimes(3);
    const off=await controller.execute({target:'air_purifier',action:'turn_off'});
    expect(off.ok).toBe(false);
  });

  it('does not guess between two active purifiers or claim an empty reply means on',async()=>{
    const sendCommand=vi.fn(async()=>[]);
    const controller=new HeySovraSmartHomeController({storePath,transport:{
      handshake:async()=>null,sendCommand,discoverLan:async()=>[
        {ip:'192.168.1.40',did:'1'},{ip:'192.168.1.41',did:'2'}
      ]
    }});
    const record={model:'xiaomi.airp.cpa4',localIp:'',token:'a'.repeat(32),server:'de',isVacuum:false};
    await controller.importXiaomiCloudDevices([{...record,did:'1',name:'Salon'},{...record,did:'2',name:'Ofis'}]);
    const off=await controller.execute({target:'air_purifier',action:'turn_off'});
    expect(off.ok).toBe(false);
    expect(sendCommand).not.toHaveBeenCalled();
    const state=await controller.execute({target:'air_purifier',action:'status',deviceName:'Ofis'});
    expect(state.ok).toBe(false);
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });

  it('connects Google Home via loopback Gmail OAuth and controls devices over MCP fallback', async () => {
    const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'gh-access-1',
            refresh_token: 'gh-refresh-1',
            expires_in: 3600,
          }),
          { status: 200 }
        );
      }
      if (url.includes('googleapis.com/oauth2/v2/userinfo')) {
        return new Response(JSON.stringify({ email: 'selim@gmail.com' }), { status: 200 });
      }
      if (url.includes('home.googleapis.com/mcp')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        const name = body.params?.name ?? '';
        const args = body.params?.arguments ?? {};
        mcpCalls.push({ name, args });
        if (name === 'list_homes') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { structuredContent: { homes: [{ structure_id: 'home-1', name: 'Evim' }] } },
            }),
            { status: 200 }
          );
        }
        if (name === 'list_home_resources') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  resources: [
                    { resource_id: 'dev-dw-1', name: 'Beko Bulaşık Makinesi', device_type: 'DISHWASHER' },
                    { resource_id: 'dev-ap-1', name: 'Salon Hava Temizleyici', device_type: 'AIR_PURIFIER' },
                  ],
                },
              },
            }),
            { status: 200 }
          );
        }
        if (name === 'list_home_states') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { content: [{ type: 'text', text: 'Çalışıyor, kalan 35 dk' }] },
            }),
            { status: 200 }
          );
        }
        if (name === 'run_home_actions') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { ok: true } } }),
            { status: 200 }
          );
        }
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const controller = new HeySovraSmartHomeController({ storePath, fetchFn });
    const started = await controller.startGoogleHomeOAuth({
      clientId: '12345.apps.googleusercontent.com',
      clientSecret: 'g-secret-123',
      redirectPort: 0,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const parsedAuth = new URL(started.authUrl);
    const stateParam = parsedAuth.searchParams.get('state') ?? '';
    expect(stateParam.length).toBeGreaterThan(8);

    // Simüle edilen tarayıcı OAuth geri dönüşü (gerçek yerel loopback sunucuya)
    const cbRes = await fetch(`${started.redirectUri}?code=test-auth-code&state=${encodeURIComponent(stateParam)}`);
    expect(cbRes.status).toBe(200);

    // Arka plandaki token + cihaz keşfinin tamamlanmasını bekle
    let polled = await controller.pollGoogleHomeOAuth(started.sessionId);
    for (let i = 0; i < 20 && polled.status !== 'completed' && polled.status !== 'error'; i++) {
      await new Promise((r) => setTimeout(r, 25));
      polled = await controller.pollGoogleHomeOAuth(started.sessionId);
    }
    expect(polled.status).toBe('completed');
    expect(polled.devices).toHaveLength(2);

    // Direkt Beko bağlı olmasa bile Google Home yedeğinden çalışmalı
    const status = await controller.execute({ target: 'dishwasher', action: 'status' });
    expect(status.ok).toBe(true);
    expect(status.summary).toContain('Beko Bulaşık Makinesi');
    expect(status.summary).toContain('35 dk');

    const off = await controller.execute({ target: 'air_purifier', action: 'turn_off' });
    expect(off.ok).toBe(true);
    expect(off.summary).toContain('kapatıldı');
    expect(mcpCalls.some((c) => c.name === 'run_home_actions')).toBe(true);

    // Genel ev durumu da Google Home cihazlarını kapsamalı
    const home = await controller.execute({ target: 'all', action: 'home_status' });
    expect(home.ok).toBe(true);
    expect(home.summary).toContain('Beko Bulaşık Makinesi');
  });
});

describe('fast-path smart home Turkish voice routing', () => {
  const match = (text: string) => matchFastPath({ userText: text, channel: 'mobile' });

  it('uses a native fan command for a short Turkish speed request',()=>{
    expect(match('hava temizleyicisini yükselt')).toMatchObject({
      actionCall:{action:'smart_home_control',args:{target:'air_purifier',action:'set_fan',fanLevel:'high'}},
    });
  });

  it.each(['Hızlı soğutma açık mı', 'Hızlı dondurma kapalı mı', 'Buzdolabı çevrimiçi mi', 'Buzluğun kapısı açık mı'])('only reads for %s', (text) => {
    expect(match(text)).toMatchObject({actionCall:{action:'smart_home_control',args:{target:'refrigerator',action:'status'}}});
  });

  it('preserves freezer temperature signs', () => {
    expect(match('Dondurucuyu -18 derece yap')).toMatchObject({
      actionCall:{args:{target:'refrigerator',action:'set_temperature',zone:'freezer',temperature:-18}},
    });
  });

  it('routes all home smart devices without LLM latency', () => {
    expect(match('hava temizleyiciyi aç')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'smart_home_control', args: { target: 'air_purifier', action: 'turn_on' } },
    });
    expect(match('hava temizleyiciyi gece moduna al')).toEqual({
      kind: 'action_call',
      actionCall: {
        action: 'smart_home_control',
        args: { target: 'air_purifier', action: 'set_mode', mode: 'sleep' },
      },
    });
    expect(match('odanın havası nasıl')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'smart_home_control', args: { target: 'air_purifier', action: 'status' } },
    });
    expect(match('kedi tuvaletini temizle')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'smart_home_control', args: { target: 'cat_litter_box', action: 'clean' } },
    });
    expect(match('kediye 2 porsiyon mama ver')).toEqual({
      kind: 'action_call',
      actionCall: {
        action: 'smart_home_control',
        args: { target: 'pet_feeder', action: 'feed', portions: 2 },
      },
    });
    expect(match('buzdolabı kaç derece')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'smart_home_control', args: { target: 'refrigerator', action: 'status' } },
    });
    expect(match('hızlı soğutmayı aç')).toEqual({
      kind: 'action_call',
      actionCall: {
        action: 'smart_home_control',
        args: { target: 'refrigerator', action: 'rapid_cool_on' },
      },
    });
    expect(match('çamaşır makinesinin kaç dakikası kaldı')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'smart_home_control', args: { target: 'washer', action: 'status' } },
    });
    expect(match('kurutma makinesi bitti mi')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'smart_home_control', args: { target: 'dryer', action: 'status' } },
    });
    expect(match('bulaşık makinesini duraklat')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'smart_home_control', args: { target: 'dishwasher', action: 'pause' } },
    });
    expect(match('evdeki cihazlar ne durumda')).toEqual({
      kind: 'action_call',
      actionCall: { action: 'smart_home_control', args: { target: 'all', action: 'home_status' } },
    });
  });
});
