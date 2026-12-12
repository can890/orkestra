import { describe, it, expect, vi } from 'vitest';
import { controlRefrigerator, parseSmartThingsDevice } from './smartthings-refrigerator';

function device(health = 'ONLINE', temperature = -19, enabled = false) {
  return parseSmartThingsDevice({
    deviceId: 'fridge-1',
    healthState: { state: health },
    components: [
      {
        id: 'main',
        capabilities: [
          { id: 'contactSensor', status: { contact: { value: 'closed' } } },
          { id: 'samsungce.powerCool', status: { activated: { value: enabled } } },
          { id: 'samsungce.powerFreeze', status: { activated: { value: false } } },
          {
            id: 'custom.disabledComponents',
            status: { disabledComponents: { value: ['cvroom'] } },
          },
        ],
      },
      {
        id: 'freezer',
        capabilities: [
          {
            id: 'thermostatCoolingSetpoint',
            status: {
              coolingSetpoint: { value: temperature, unit: 'C' },
              coolingSetpointRange: { value: { minimum: -23, maximum: -15, step: 1 } },
            },
          },
          { id: 'contactSensor', status: { contact: { value: 'open' } } },
        ],
      },
      {
        id: 'cooler',
        capabilities: [
          { id: 'temperatureMeasurement', status: { temperature: { value: 3, unit: 'C' } } },
          { id: 'contactSensor', status: { contact: { value: 'closed' } } },
        ],
      },
    ],
  });
}

describe('SmartThings buzdolabı bağlantısı', () => {
  it('ölçüm ile hedef ayarını ayırır, iki kapağı ayrı bildirir', async () => {
    const send = vi.fn();
    const result = await controlRefrigerator(
      { target: 'refrigerator', action: 'status' },
      async () => device(),
      send
    );
    expect(result.summary).toContain('Soğutucu 3 derece');
    expect(result.summary).toContain('Dondurucu ayarı -19 derece');
    expect(result.summary).toContain('Dondurucu kapısı açık');
    expect(result.summary).toContain('Soğutucu kapısı kapalı');
    expect(result.summary).toContain('Hızlı soğutma kapalı');
    expect(send).not.toHaveBeenCalled();
  });
  it.each(['OFFLINE', 'UNKNOWN', ''])('%s olduğunda eski verileri kullanmaz', async (state) => {
    const send = vi.fn();
    const result = await controlRefrigerator(
      { target: 'refrigerator', action: 'status' },
      async () => device(state),
      send
    );
    expect(result.summary).not.toMatch(/derece|kapısı|soğutma/);
    const write = await controlRefrigerator(
      { target: 'refrigerator', action: 'rapid_cool_on' },
      async () => device(state),
      send
    );
    expect(write.ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it.each([-24, -14, -17.5, 3])(
    'dondurucu sınırı dışındaki %s ayarını reddeder',
    async (temperature) => {
      const send = vi.fn();
      const result = await controlRefrigerator(
        { target: 'refrigerator', action: 'set_temperature', zone: 'freezer', temperature },
        async () => device(),
        send
      );
      expect(result.ok).toBe(false);
      expect(send).not.toHaveBeenCalled();
    }
  );
  it('mevcut ayarı tekrar göndermez', async () => {
    const send = vi.fn();
    const result = await controlRefrigerator(
      { target: 'refrigerator', action: 'set_temperature', zone: 'freezer', temperature: -19 },
      async () => device(),
      send
    );
    expect(result.ok).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
  it('sıcaklık komutunun sonucu okunamazsa başarılı saymaz', async () => {
    const read = vi.fn().mockResolvedValueOnce(device()).mockResolvedValueOnce(device('OFFLINE'));
    const send = vi.fn();
    const result = await controlRefrigerator(
      { target: 'refrigerator', action: 'set_temperature', zone: 'freezer', temperature: -18 },
      read,
      send
    );
    expect(result.ok).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      component: 'freezer',
      capability: 'thermostatCoolingSetpoint',
      command: 'setCoolingSetpoint',
      arguments: [-18],
    });
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('Samsung hızlı soğutma komutunu bir kez gönderir ve ardından doğrular', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(device())
      .mockResolvedValueOnce(device('ONLINE', -19, true));
    const send = vi.fn();
    const result = await controlRefrigerator(
      { target: 'refrigerator', action: 'rapid_cool_on' },
      read,
      send
    );
    expect(result.ok).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      component: 'main',
      capability: 'samsungce.powerCool',
      command: 'activate',
      arguments: [],
    });
  });
  it('Samsung devre dışı gösterdiğinde desteklenmeyen komutu engeller', async () => {
    const status = device();
    status.components.main!['custom.disabledCapabilities'] = {
      disabledCapabilities: { value: ['samsungce.powerCool'] },
    };
    const send = vi.fn();
    const result = await controlRefrigerator(
      { target: 'refrigerator', action: 'rapid_cool_on' },
      async () => status,
      send
    );
    expect(result.ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});
