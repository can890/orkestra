import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildMqttConnectPacket,
  buildMqttDisconnectPacket,
  buildMqttPingreqPacket,
  buildMqttPubackPacket,
  buildMqttSubscribePacket,
  decodeMqttPackets,
  encodeMqttRemainingLength,
  formatCatWeightKg,
  formatDurationSecTr,
  parseTuyaMqPayload,
  SmartHomeHistoryStore,
} from './smart-home-history';

function buildServerPublishPacket(topic: string, payload: string, qos = 0, packetId?: number): Buffer {
  const topicBuf = Buffer.from(topic, 'utf8');
  const topicLen = Buffer.alloc(2);
  topicLen.writeUInt16BE(topicBuf.length, 0);
  const idBuf = qos > 0 ? Buffer.alloc(2) : Buffer.alloc(0);
  if (qos > 0) idBuf.writeUInt16BE(packetId ?? 1, 0);
  const payloadBuf = Buffer.from(payload, 'utf8');
  const body = Buffer.concat([topicLen, topicBuf, idBuf, payloadBuf]);
  const header = 0x30 | ((qos & 0x03) << 1);
  return Buffer.concat([Buffer.from([header]), encodeMqttRemainingLength(body.length), body]);
}

describe('SmartHomeHistoryStore (kedi tuvaleti ağırlık ve olay geçmişi)', () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sovra-history-test-'));
    storePath = join(tempDir, 'smart-home-history.json');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('kedi çıktığında ağırlık sıfırlansa bile son bilinen ağırlığı ve ziyaret zirvesini korur', async () => {
    let now = 1_750_000_000_000;
    const store = new SmartHomeHistoryStore({ storePath, now: () => now });

    // 1. Kedi giriyor: ağırlık artarak 4350 g zirvesine çıkıyor
    await store.recordCatLitterUpdate({
      deviceId: 'cb001',
      deviceName: 'Haustier Kedi Tuvaleti',
      source: 'mqtt',
      weightGrams: 3900,
    });
    now += 15_000;
    await store.recordCatLitterUpdate({
      deviceId: 'cb001',
      deviceName: 'Haustier Kedi Tuvaleti',
      source: 'mqtt',
      weightGrams: 4350,
    });
    now += 40_000;
    // 2. Kedi çıktı: ağırlık 0, günlük giriş 1, süre 55 sn
    const afterExit = await store.recordCatLitterUpdate({
      deviceId: 'cb001',
      deviceName: 'Haustier Kedi Tuvaleti',
      source: 'mqtt',
      weightGrams: 0,
      dailyCount: 1,
      dailyDurationSec: 55,
      status: 'standby',
    });

    expect(afterExit.lastKnownWeightGrams).toBe(4350);
    expect(afterExit.visits).toHaveLength(1);
    expect(afterExit.visits[0]?.weightGrams).toBe(4350);
    expect(afterExit.visits[0]?.durationSec).toBe(55);
    expect(afterExit.visits[0]?.dailyCount).toBe(1);

    // 3. 2 saat sonra ikinci ziyaret: yeni kayıt açılır, süre farkı hesaplanır
    now += 2 * 60 * 60_000;
    await store.recordCatLitterUpdate({
      deviceId: 'cb001',
      deviceName: 'Haustier Kedi Tuvaleti',
      source: 'mqtt',
      weightGrams: 4420,
    });
    now += 45_000;
    const secondExit = await store.recordCatLitterUpdate({
      deviceId: 'cb001',
      deviceName: 'Haustier Kedi Tuvaleti',
      source: 'mqtt',
      weightGrams: 0,
      dailyCount: 2,
      dailyDurationSec: 100,
    });

    expect(secondExit.lastKnownWeightGrams).toBe(4420);
    expect(secondExit.visits).toHaveLength(2);
    expect(secondExit.visits[1]?.weightGrams).toBe(4420);
    expect(secondExit.visits[1]?.durationSec).toBe(45);
    expect(secondExit.visits[1]?.dailyTotalDurationSec).toBe(100);

    // Diskten geri okunduğunda korunur
    const reloaded = await store.load();
    expect(reloaded.catLitter?.lastKnownWeightGrams).toBe(4420);
    expect(reloaded.catLitter?.visits).toHaveLength(2);
  });

  it('arıza bayrağı değiştiğinde olay kaydeder ve aynı maskeyi tekrar yazmaz', async () => {
    const store = new SmartHomeHistoryStore({ storePath, now: () => 1_750_000_000_000 });
    await store.recordCatLitterUpdate({
      deviceId: 'cb001',
      deviceName: 'Haustier',
      source: 'query',
      faultMask: 4,
      faultLabels: ['atık haznesi dolu'],
    });
    await store.recordCatLitterUpdate({
      deviceId: 'cb001',
      deviceName: 'Haustier',
      source: 'query',
      faultMask: 4,
      faultLabels: ['atık haznesi dolu'],
    });
    const loaded = await store.load();
    const faults = loaded.events.filter((e) => e.eventType === 'fault');
    expect(faults).toHaveLength(1);
    expect(faults[0]?.summary).toContain('atık haznesi dolu');
  });

  it('Türkçe ağırlık ve süre biçimleyicileri doğru döner', () => {
    expect(formatCatWeightKg(4350)).toBe('4,35');
    expect(formatCatWeightKg(4000)).toBe('4');
    expect(formatDurationSecTr(48)).toBe('48 saniye');
    expect(formatDurationSecTr(125)).toBe('2 dakika 5 saniye');
  });
});

describe('Zero-dep MQTT 3.1.1 kodlayıcı/çözücü ve Tuya SharingMQ ayrıştırıcı', () => {
  it('CONNECT, SUBSCRIBE, PUBACK, PINGREQ ve DISCONNECT paketlerini geçerli üretir', () => {
    const conn = buildMqttConnectPacket({
      clientId: 'sovra-test',
      username: 'user1',
      password: 'pw1',
      keepAliveSec: 45,
    });
    expect(conn[0]).toBe(0x10);
    expect(conn.includes(Buffer.from('MQTT'))).toBe(true);
    expect(conn.includes(Buffer.from('sovra-test'))).toBe(true);

    const sub = buildMqttSubscribePacket(7, ['cloud/token/in/abc/sta']);
    expect(sub[0]).toBe(0x82);
    expect(sub.includes(Buffer.from('cloud/token/in/abc/sta'))).toBe(true);

    expect(buildMqttPubackPacket(42)).toEqual(Buffer.from([0x40, 0x02, 0x00, 0x2a]));
    expect(buildMqttPingreqPacket()).toEqual(Buffer.from([0xc0, 0x00]));
    expect(buildMqttDisconnectPacket()).toEqual(Buffer.from([0xe0, 0x00]));
  });

  it('parçalı TCP akışlarını, çok baytlı uzunlukları ve QoS 0/1 PUBLISH paketlerini çözer', () => {
    const connack = Buffer.from([0x20, 0x02, 0x00, 0x00]);
    const suback = Buffer.from([0x90, 0x03, 0x00, 0x07, 0x00]);
    const pingresp = Buffer.from([0xd0, 0x00]);
    const bigPayload = JSON.stringify({
      protocol: 4,
      data: {
        devId: 'bf123',
        status: [
          { code: 'cat_weight', value: 4580, t: 1_750_000_000_000 },
          { code: 'excretion_times_day', value: 3 },
          { code: 'note', value: 'x'.repeat(200) },
        ],
      },
    });
    const pubQos1 = buildServerPublishPacket('cloud/token/in/dev/sta', bigPayload, 1, 99);
    const full = Buffer.concat([connack, suback, pingresp, pubQos1]);

    // Kasıtlı olarak paketin ortasından böl
    const splitAt = full.length - 30;
    const part1 = decodeMqttPackets(full.subarray(0, splitAt));
    expect(part1.packets).toHaveLength(3);
    expect(part1.packets[0]).toEqual({ type: 'connack', returnCode: 0 });
    expect(part1.packets[1]).toEqual({ type: 'suback', packetId: 7 });
    expect(part1.packets[2]).toEqual({ type: 'pingresp' });
    expect(part1.remainder.length).toBeGreaterThan(0);

    const part2 = decodeMqttPackets(Buffer.concat([part1.remainder, full.subarray(splitAt)]));
    expect(part2.remainder.length).toBe(0);
    expect(part2.packets).toHaveLength(1);
    const pkt = part2.packets[0];
    expect(pkt?.type).toBe('publish');
    if (pkt?.type === 'publish') {
      expect(pkt.qos).toBe(1);
      expect(pkt.packetId).toBe(99);
      expect(pkt.topic).toBe('cloud/token/in/dev/sta');
      const parsed = parseTuyaMqPayload(pkt.payload.toString('utf8'));
      expect(parsed?.kind).toBe('status');
      if (parsed?.kind === 'status') {
        expect(parsed.event.devId).toBe('bf123');
        expect(parsed.event.status[0]).toEqual({
          code: 'cat_weight',
          value: 4580,
          t: 1_750_000_000_000,
        });
      }
    }
  });

  it('protocol 20 online/offline olaylarını ayrıştırır ve bozuk JSON için null döner', () => {
    const online = parseTuyaMqPayload(
      JSON.stringify({ protocol: 20, data: { bizCode: 'online', bizData: { devId: 'bf1' } } })
    );
    expect(online).toEqual({ kind: 'online', event: { devId: 'bf1', online: true } });

    const offline = parseTuyaMqPayload(
      JSON.stringify({ protocol: 20, data: { bizCode: 'offline', bizData: { devId: 'bf1' } } })
    );
    expect(offline).toEqual({ kind: 'online', event: { devId: 'bf1', online: false } });

    expect(parseTuyaMqPayload('{bozuk')).toBeNull();
  });
});
