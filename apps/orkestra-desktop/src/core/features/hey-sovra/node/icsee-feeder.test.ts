import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HeySovraCommandHub, type CommandHubConfirmationPayload } from './command-hub';
import { HeySovraDeviceActions } from './device-actions';
import { HeySovraEcosystemActions } from './ecosystem-actions';
import { matchFastPath } from './fast-path-router';
import { findIcseeShortcut } from './icsee-feeder';
import { SafetyConfirmationGate, detectConfirmationVoiceReply } from './safety-gate';
import { HeySovraSmartHomeController } from './smart-home-control';

const id = '00000000-1111-2222-3333-444444444444';
const alternate = '00000000-1111-2222-3333-555555555555';
const name = 'Dobby';
const scene = 'Dobby 1 Porsiyon (' + id + ')';

describe('iCSee Home manuel sahnesi', () => {
  let dir: string;
  let storePath: string;
  let clock: number;
  const find = vi.fn(async (_name: string): Promise<string | null> => id);
  const run = vi.fn(async (_id: string): Promise<void> => {});
  let home: HeySovraSmartHomeController;
  let hub: HeySovraCommandHub;
  let gate: SafetyConfirmationGate<CommandHubConfirmationPayload>;
  const create = () =>
    new HeySovraSmartHomeController({ storePath, icseePort: { find, run }, now: () => clock });
  const ctx = {
    channel: 'desktop' as const,
    projects: [],
    userText: 'Hey Sovra, Dobby’ye mama ver',
  };
  const request = async (text = ctx.userText) => {
    const match = matchFastPath({ channel: 'desktop', userText: text });
    if (match?.kind !== 'action_call') throw Error('Eylem bulunamadı');
    return hub.executeAction(match.actionCall, { ...ctx, userText: text });
  };
  beforeEach(async () => {
    clock = 10000;
    find.mockReset();
    find.mockResolvedValue(id);
    run.mockReset();
    run.mockResolvedValue(undefined);
    dir = await mkdtemp(join(tmpdir(), 'sovra-icsee-test-'));
    storePath = join(dir, 'test.json');
    home = create();
    gate = new SafetyConfirmationGate({ now: () => clock });
    hub = new HeySovraCommandHub({
      ports: {},
      deviceActions: new HeySovraDeviceActions({ platform: 'darwin' }),
      safetyGate: gate,
      ecosystemActions: new HeySovraEcosystemActions({ smartHomeController: home }),
    });
    const linked = await home.configureIcseeFeeder({ enabled: true, name });
    expect(linked.ok).toBe(true);
  });
  afterEach(async () => {
    hub.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  it('yalnız tek ve tam isim eşleşmesine izin verir', () => {
    expect(findIcseeShortcut('Deneme ' + scene + '\n' + scene, 'dobby')).toBe(id);
    expect(findIcseeShortcut(scene + '\n' + scene.replace(id, alternate), name)).toBeNull();
    expect(findIcseeShortcut(scene.replace('1 Porsiyon', '2 Porsiyon'), name)).toBeNull();
    expect(findIcseeShortcut('Dobby 1 Porsiyon (yanlış)', name)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
  it('bağlantıyı korur ve durum sorgusunda mama vermez', async () => {
    const saved = await create().getState();
    expect(saved.devices).toMatchObject([{ provider: 'icsee', kind: 'pet_feeder', name }]);
    expect(saved.devices[0]?.online).toBeUndefined();
    for (const text of [
      'Mama kabı ne durumda?',
      'Bugün mama verdin mi?',
      'Mama kabında mama kaldı mı?',
      'Evdeki cihazlar ne durumda?',
    ]) {
      const res = await request(text);
      expect(res.pendingConfirmation).toBeUndefined();
      expect(res.summary).toContain('tek porsiyon');
      expect(res.summary).not.toContain('çevrimiçi ve hazır');
    }
    expect(run).not.toHaveBeenCalled();
  });
  it.each([
    'Dobby’ye mama verme',
    'Dobby’ye sıfır porsiyon mama ver',
    'Dobby’ye iki kere mama ver',
    'Yarın saat 5 mama ver',
    'Dobby’ye on iki porsiyon mama ver',
  ])('%s için besleme oluşturmaz', (text) => {
    expect(matchFastPath({ channel: 'desktop', userText: text })).toMatchObject({
      kind: 'instant_reply',
    });
  });
  it('yetki istemeden gönderilen ham besleme çağrısını reddeder', async () => {
    const result = await home.execute({ target: 'pet_feeder', action: 'feed' });
    expect(result.ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
  it('iki porsiyon talebini tek porsiyona çevirmez', async () => {
    const r = await request('Dobby’ye iki porsiyon mama ver');
    expect(r.ok).toBe(false);
    expect(gate.getPending('desktop')).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
  it('sesli onayı doğru kanalda bir kez kabul eder, art arda beslemeyi engeller', async () => {
    const res = await request();
    expect(res.pendingConfirmation?.actionType).toBe('pet_feed');
    expect(res.summary).toContain('Dobby için bir porsiyon');
    expect(run).not.toHaveBeenCalled();
    expect(gate.consume('mobile', res.pendingConfirmation!.id)).toBeNull();
    const record = gate.consume('desktop', res.pendingConfirmation!.id)!;
    expect(gate.consume('desktop', record.id)).toBeNull();
    const done = await hub.executeConfirmedRecord(record, []);
    expect(done.ok).toBe(true);
    expect(done.summary).toContain('doğrulayamıyorum');
    expect(run).toHaveBeenCalledExactlyOnceWith(id);
    expect((await request()).ok).toBe(false);
    expect((await hub.executeConfirmedRecord(record, [])).ok).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    clock += 61000;
    expect((await request('Dobiye bir porsiyon mama ver')).pendingConfirmation).toBeDefined();
  });
  it('net yanıt ister ve zaman aşımında iptal eder', async () => {
    expect(detectConfirmationVoiceReply('evet', 'pet_feed')).toBe('approve');
    expect(detectConfirmationVoiceReply('Evet ama mama verme', 'pet_feed')).toBe('reject');
    expect(detectConfirmationVoiceReply('tamam, televizyonu aç', 'pet_feed')).toBeNull();
    const res = await request();
    clock += 91000;
    expect(gate.consume('desktop', res.pendingConfirmation!.id)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
  it('aynı adlı yeni kestirmeyi veya silinmiş bir sahneyi çalıştırmaz', async () => {
    await request();
    const record = gate.consume('desktop')!;
    find.mockResolvedValue(alternate);
    expect((await hub.executeConfirmedRecord(record, [])).ok).toBe(false);
    expect((await home.getState()).devices).toHaveLength(0);
    find.mockResolvedValue(null);
    expect((await request()).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
  it('kaldırılan bağlantı için bekleyen onayı çalıştırmaz', async () => {
    await request();
    const record = gate.consume('desktop')!;
    await home.disconnectProvider('icsee');
    expect((await hub.executeConfirmedRecord(record, [])).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
  it('yanıt alınmadığında tekrar göndermez', async () => {
    await request();
    const record = gate.consume('desktop')!;
    run.mockRejectedValueOnce(new Error('timeout'));
    const result = await hub.executeConfirmedRecord(record, []);
    expect(result.ok).toBe(false);
    expect((await request()).ok).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
