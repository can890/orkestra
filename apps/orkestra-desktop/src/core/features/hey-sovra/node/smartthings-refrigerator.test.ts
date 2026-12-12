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

  it('detaylı incelemede güç tüketimi, kapı geçmişi, tatil modu, aydınlatma ve alarmı raporlar', async () => {
    const rich = parseSmartThingsDevice({
      deviceId: 'fridge-1',
      healthState: { state: 'ONLINE' },
      components: [
        {
          id: 'main',
          capabilities: [
            { id: 'contactSensor', status: { contact: { value: 'closed' } } },
            { id: 'samsungce.powerCool', status: { activated: { value: false } } },
            { id: 'samsungce.powerFreeze', status: { activated: { value: false } } },
            {
              id: 'powerConsumptionReport',
              status: {
                powerConsumption: {
                  value: { power: 22, energy: 8430, deltaEnergy: 12 },
                },
              },
            },
            {
              id: 'samsungce.fridgeVacationMode',
              status: { vacationMode: { value: 'off' } },
            },
            {
              id: 'samsungce.fridgeInteriorLighting',
              status: {
                interiorLighting: { value: 'on' },
                brightnessLevel: { value: 'high' },
                nightLight: { value: 'off' },
                brightenGradually: { value: 'on' },
              },
            },
            {
              id: 'samsungce.doorAlarm',
              status: {
                alarm: { value: 'off' },
                alarmSound: { value: 2 },
                supportedAlarmSounds: { value: [1, 2, 3, 4] },
              },
            },
            { id: 'samsungce.audioVolumeLevel', status: { volumeLevel: { value: 1 } } },
            {
              id: 'custom.energyType',
              status: {
                energySavingOperation: { value: true },
                energySavingLevel: { value: 2 },
                supportedEnergySavingLevels: { value: [1, 2] },
              },
            },
            {
              id: 'samsungce.selfCheck',
              status: { result: { value: 'normal' } },
            },
          ],
        },
        {
          id: 'cooler',
          capabilities: [
            { id: 'temperatureMeasurement', status: { temperature: { value: 4, unit: 'C' } } },
            { id: 'contactSensor', status: { contact: { value: 'closed' } } },
          ],
        },
        {
          id: 'freezer',
          capabilities: [
            { id: 'thermostatCoolingSetpoint', status: { coolingSetpoint: { value: -19, unit: 'C' } } },
            { id: 'contactSensor', status: { contact: { value: 'closed' } } },
          ],
        },
      ],
    });
    const nowMs = new Date(2026, 11, 12, 15, 0, 0).getTime();
    const history = [
      {
        time: new Date(2026, 11, 12, 14, 30, 0).toISOString(),
        component: 'cooler',
        capability: 'contactSensor',
        attribute: 'contact',
        value: 'open',
      },
      {
        time: new Date(2026, 11, 12, 14, 30, 15).toISOString(),
        component: 'cooler',
        capability: 'contactSensor',
        attribute: 'contact',
        value: 'closed',
      },
      {
        time: new Date(2026, 11, 12, 11, 15, 0).toISOString(),
        component: 'freezer',
        capability: 'contactSensor',
        attribute: 'contact',
        value: 'open',
      },
    ];

    const res = await controlRefrigerator(
      { target: 'refrigerator', action: 'inspect' },
      async () => rich,
      vi.fn(),
      { readHistory: async () => history, nowMs }
    );
    expect(res.ok).toBe(true);
    expect(res.summary).toContain('22 W');
    expect(res.summary).toContain('8,43 kWh');
    expect(res.summary).toContain('bugün kayıtlı açılma sayısı: 2');
    expect(res.summary).toContain('tatil modu kapalı');
    expect(res.summary).toContain('kapı alarm tonu 2');
    expect(res.summary).toContain('AI enerji tasarrufu açık (seviye 2)');
  });

  it('tatil modu, aydınlatma, kapı alarmı, ses, enerji seviyesi ve sağlık testini doğru komutla gönderir', async () => {
    const rich = parseSmartThingsDevice({
      deviceId: 'fridge-1',
      healthState: { state: 'ONLINE' },
      components: [
        {
          id: 'main',
          capabilities: [
            { id: 'samsungce.fridgeVacationMode', status: { vacationMode: { value: 'off' } } },
            {
              id: 'samsungce.fridgeInteriorLighting',
              status: {
                interiorLighting: { value: 'on' },
                brightnessLevel: { value: 'medium' },
                nightLight: { value: 'off' },
                brightenGradually: { value: 'on' },
              },
            },
            {
              id: 'samsungce.doorAlarm',
              status: { alarmSound: { value: 1 }, supportedAlarmSounds: { value: [1, 2, 3, 4] } },
            },
            { id: 'samsungce.audioVolumeLevel', status: { volumeLevel: { value: 1 } } },
            {
              id: 'custom.energyType',
              status: { energySavingLevel: { value: 1 }, supportedEnergySavingLevels: { value: [1, 2] } },
            },
            { id: 'samsungce.selfCheck', status: { result: { value: 'normal' } } },
          ],
        },
      ],
    });

    // Tatil modu
    const vacAfter = structuredClone(rich);
    vacAfter.components.main!['samsungce.fridgeVacationMode'] = { vacationMode: { value: 'on' } };
    const sendVac = vi.fn();
    const vacRes = await controlRefrigerator(
      { target: 'refrigerator', action: 'set_vacation_mode', enabled: true },
      vi.fn().mockResolvedValueOnce(rich).mockResolvedValueOnce(vacAfter),
      sendVac
    );
    expect(vacRes.ok).toBe(true);
    expect(sendVac).toHaveBeenCalledWith({
      component: 'main',
      capability: 'samsungce.fridgeVacationMode',
      command: 'setVacationMode',
      arguments: ['on'],
    });

    // Gece ışığı
    const nightAfter = structuredClone(rich);
    nightAfter.components.main!['samsungce.fridgeInteriorLighting']!.nightLight = { value: 'on' };
    const sendLight = vi.fn();
    const lightRes = await controlRefrigerator(
      { target: 'refrigerator', action: 'set_light', lightSetting: 'night', enabled: true },
      vi.fn().mockResolvedValueOnce(rich).mockResolvedValueOnce(nightAfter),
      sendLight
    );
    expect(lightRes.ok).toBe(true);
    expect(sendLight).toHaveBeenCalledWith({
      component: 'main',
      capability: 'samsungce.fridgeInteriorLighting',
      command: 'setNightLight',
      arguments: ['on'],
    });

    // Kapı alarm tonu (geçersiz ton reddedilir, geçerli ton gönderilir)
    const badAlarm = await controlRefrigerator(
      { target: 'refrigerator', action: 'set_door_alarm', alarmSound: 9 },
      async () => rich,
      vi.fn()
    );
    expect(badAlarm.ok).toBe(false);

    const alarmAfter = structuredClone(rich);
    alarmAfter.components.main!['samsungce.doorAlarm']!.alarmSound = { value: 3 };
    const sendAlarm = vi.fn();
    const alarmRes = await controlRefrigerator(
      { target: 'refrigerator', action: 'set_door_alarm', alarmSound: 3 },
      vi.fn().mockResolvedValueOnce(rich).mockResolvedValueOnce(alarmAfter),
      sendAlarm
    );
    expect(alarmRes.ok).toBe(true);
    expect(sendAlarm).toHaveBeenCalledWith({
      component: 'main',
      capability: 'samsungce.doorAlarm',
      command: 'setAlarmSound',
      arguments: [3],
    });

    // Bip sesi kapatma
    const volAfter = structuredClone(rich);
    volAfter.components.main!['samsungce.audioVolumeLevel']!.volumeLevel = { value: 0 };
    const sendVol = vi.fn();
    const volRes = await controlRefrigerator(
      { target: 'refrigerator', action: 'set_sound', enabled: false },
      vi.fn().mockResolvedValueOnce(rich).mockResolvedValueOnce(volAfter),
      sendVol
    );
    expect(volRes.ok).toBe(true);
    expect(sendVol).toHaveBeenCalledWith({
      component: 'main',
      capability: 'samsungce.audioVolumeLevel',
      command: 'setVolumeLevel',
      arguments: [0],
    });

    // Enerji seviyesi 2
    const enAfter = structuredClone(rich);
    enAfter.components.main!['custom.energyType']!.energySavingLevel = { value: 2 };
    const sendEn = vi.fn();
    const enRes = await controlRefrigerator(
      { target: 'refrigerator', action: 'set_energy_saving', energyLevel: 2 },
      vi.fn().mockResolvedValueOnce(rich).mockResolvedValueOnce(enAfter),
      sendEn
    );
    expect(enRes.ok).toBe(true);
    expect(sendEn).toHaveBeenCalledWith({
      component: 'main',
      capability: 'custom.energyType',
      command: 'setEnergySavingLevel',
      arguments: [2],
    });

    // Kendi kendine sağlık testi
    const sendCheck = vi.fn();
    const checkRes = await controlRefrigerator(
      { target: 'refrigerator', action: 'self_check' },
      async () => rich,
      sendCheck
    );
    expect(checkRes.ok).toBe(true);
    expect(sendCheck).toHaveBeenCalledWith({
      component: 'main',
      capability: 'samsungce.selfCheck',
      command: 'startSelfCheck',
      arguments: [],
    });
  });
});
