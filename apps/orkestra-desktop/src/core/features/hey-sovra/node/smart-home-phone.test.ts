import { describe, expect, it, vi } from 'vitest';
import { matchFastPath } from './fast-path-router';
import { HeySovraSmartHomeController } from './smart-home-control';
import { SmartHomePhone, homeReading, parseHomeScreen } from './smart-home-phone';

const hon = 'com.haiereurope.hon';
const tuya = 'com.tuya.smartlife';
function tree(pkg: string, labels: string[]) {
  return [
    'Foreground app: ' + pkg + '. Screen 720x1500 (screen coordinates).',
    '# Window (app, ' + pkg + ', active)',
    ...labels.map(
      (s, i) =>
        '[' +
        i +
        '] TextView "' +
        s +
        '" [20,' +
        i * 60 +
        '][180,' +
        (i * 60 + 42) +
        '] c=(100,' +
        (i * 60 + 21) +
        ')'
    ),
  ].join('\n');
}

function setup(screens: string[], accessibility = true) {
  const execute = vi.fn(async (_id: string, tool: string, _args: Record<string, unknown>) => ({
    ok: true as const,
    text: tool === 'ui_tree' ? screens.shift() : 'OK',
  }));
  const exec = vi.fn(async (_file: string, _args: readonly string[]) => ({
    ok: true,
    stdout: '',
    stderr: '',
    exitCode: 0,
  }));
  const phone = new SmartHomePhone({
    phone: {
      pickDevice: () => ({ deviceId: 'test', accessibility, device: { model: 'phone' } }),
      execute,
    },
    sleep: async () => {},
    adb: () => '/adb',
    exec,
  });
  return { phone, execute, exec };
}

describe('Sovra telefon üzerinden akıllı ev', () => {
  it('yalnızca hedef uygulamanın etkin penceresini okur', () => {
    const input =
      tree(hon, ['Çamaşır Makinesi', 'Çevrimdışı']) +
      '\n# Window (system, other)\n[3] TextView "örnek" [0,0][120,48] c=(60,24)';
    expect(parseHomeScreen(input, tuya)).toEqual([]);
    const rows = parseHomeScreen(input, hon);
    expect(rows).toHaveLength(2);
    expect(homeReading('washer', rows)).toEqual({
      ok: true,
      summary: 'Çamaşır makinesi çevrimdışı.',
    });
  });
  it('aynı ekranda iki cihazı ayırır ve zaman birimlerini seslendirir', () => {
    const input = tree(hon, [
      'Cihazlarınız (2)',
      'Çamaşır Makinesi',
      'Çevrimdışı',
      'Tamburlu kurutucu',
      'Kurutma 1h 9m  kaldı',
      'Pencere öğeleriniz',
    ]);
    const rows = parseHomeScreen(input, hon);
    expect(homeReading('dryer', rows)?.summary).toContain('1 saat 9 dakika kaldı');
    expect(homeReading('washer', rows)?.summary).toContain('çevrimdışı');
  });
  it('USB durum sorgusunda kullanıcı bilgisini ve hatalı paketleri yoksayar', async () => {
    const { phone, exec, execute } = setup([], false);
    const xml = [
      'Cihazlarınız (2)',
      'Çamaşır Makinesi',
      'Çevrimdışı',
      'Tamburlu kurutucu',
      'Kurutma&#10;54m kaldı',
    ]
      .map((text) => '<node text="' + text + '" package="' + hon + '" bounds="[1,2][3,4]" />')
      .join('');
    const replies = [
      'phone',
      'package:/app/base.apk',
      'Events injected: 1',
      'Window{u0 ' + hon + '/Activity}',
      xml,
    ];
    exec.mockImplementation(async () => ({
      ok: true,
      stdout: replies.shift() ?? '',
      stderr: '',
      exitCode: 0,
    }));
    expect(await phone.control({ target: 'dryer', action: 'status' })).toMatchObject({
      ok: true,
      summary: expect.stringContaining('54 dakika'),
    });
    expect(execute).not.toHaveBeenCalled();
    expect(exec.mock.calls.every(([, args]) => args[0] === '-d' && !args.includes('input'))).toBe(
      true
    );
    expect(parseHomeScreen(xml, tuya)).toHaveLength(0);
  });
  it('farklı USB cihazına uygulama açma komutu göndermez', async () => {
    const { phone, exec } = setup([], false);
    expect((await phone.control({ target: 'washer', action: 'status' })).ok).toBe(false);
    expect(exec).toHaveBeenCalledTimes(1);
  });
  it('uzaktan kumanda kapalıyken programa dokunmaz', async () => {
    const { phone, execute } = setup([
      tree(hon, [
        'Tamburlu kurutucu',
        'Kurutma',
        '1h 8m kaldı',
        'Duraklat',
        'Uzaktan kumanda KAPALI',
      ]),
    ]);
    const res = await phone.control({ target: 'dryer', action: 'pause' });
    expect(res.ok).toBe(false);
    expect(res.summary).toContain('kapalı');
    expect(execute.mock.calls.some(([, t]) => t === 'tap')).toBe(false);
  });
  it('olumlu durumu görmeden başarı söylemez, aynı eylemi yinelemez', async () => {
    const before = tree(tuya, [
      'Haustier CB001',
      'Bekleme Modu',
      'Günlük Kedi Tuvalet Verileri',
      'Manuel Temizleme',
    ]);
    const { phone, execute } = setup([before, before, before, before]);
    expect((await phone.control({ target: 'cat_litter_box', action: 'clean' })).ok).toBe(false);
    expect(execute.mock.calls.filter(([, t]) => t === 'tap')).toHaveLength(1);
  });
  it('doğrulanmış sonucu bildirir ve düğmenin yerini ekrandan bulur', async () => {
    const before = tree(hon, ['Tamburlu kurutucu', 'Kurutma', 'Uzaktan kumanda AÇIK', 'Duraklat']);
    const after = tree(hon, [
      'Tamburlu kurutucu',
      'Duraklatıldı',
      'Uzaktan kumanda AÇIK',
      'Devam et',
    ]);
    const { phone, execute } = setup([before, before, after]);
    const res = await phone.control({ target: 'dryer', action: 'pause' });
    expect(res).toMatchObject({ ok: true, summary: expect.stringContaining('duraklatıldı') });
    expect(execute).toHaveBeenCalledWith('test', 'tap', { x: 100, y: 201 });
  });
  it('uygulama değişirse dokunmaz', async () => {
    const before = tree(hon, ['Tamburlu kurutucu', 'Kurutma', 'Uzaktan kumanda AÇIK', 'Duraklat']);
    const { phone, execute } = setup([before, tree('other', ['Duraklat'])]);
    expect((await phone.control({ target: 'dryer', action: 'pause' })).ok).toBe(false);
    expect(execute.mock.calls.some(([, t]) => t === 'tap')).toBe(false);
  });
  it('mama vermeden besleme planını okur', async () => {
    const pkg = 'com.jf.jlink';
    const { phone, execute } = setup([
      tree(pkg, [
        'dobby',
        '20,50KB/S',
        'Besleme Kayıtları',
        'Yemleme Planı',
        'Sonraki besleme: 2026.12.12 10:30 | 3 porsiyon',
      ]),
    ]);
    expect((await phone.control({ target: 'pet_feeder', action: 'status' })).summary).toContain(
      '10:30, 3 porsiyon'
    );
    expect(execute.mock.calls.some(([, t]) => t === 'tap')).toBe(false);
  });
  it('aynı modele ait eski kayıtların durumunu ayırır', () => {
    const pkg = 'com.xiaomi.smarthome';
    const name = 'Xiaomi Smart Air Purifier 4 Compact';
    const rows = parseHomeScreen(
      tree(pkg, [
        name + 'Oturma odasıUzun süredir çevrim dışı',
        name,
        name + ' 2AtanmadıUzun süredir çevrim dışı',
        name + ' 2',
      ]),
      pkg
    );
    expect(homeReading('air_purifier', rows)?.summary).toBe('2 hava temizleyici çevrimdışı.');
  });
  it('yalnızca çevrimiçi temizleyicinin kendi anahtarını kullanır', async () => {
    const pkg = 'com.xiaomi.smarthome';
    const name = 'Xiaomi Smart Air Purifier 4 Compact';
    const card = (state: string) =>
      tree(pkg, [
        'Akıllı ev',
        name + ' 2AtanmadıUzun süredir çevrim dışı',
        name + ' 2',
        'Xiaomi S10T 2Şarj Oluyor...Kapalı',
        'Kapalı',
        name + 'Oturma odası5μg/m³ Auto' + state,
        state,
        state,
        name,
      ]).replace(
        '[6] TextView "' + state + '"',
        '[6] TextView "' + state + '" id=shortcut_container {clickable}'
      );
    const { phone, execute } = setup([card('Açık'), card('Açık'), card('Kapalı')]);
    const result = await phone.control({ target: 'air_purifier', action: 'turn_off' });
    expect(result).toMatchObject({ ok: true, summary: expect.stringContaining('kapalı') });
    expect(execute.mock.calls.filter(([, tool]) => tool === 'tap')).toEqual([
      ['test', 'tap', { x: 100, y: 381 }],
    ]);
  });
  it('zaten açık olan temizleyiciyi tekrar açmaya çalışmaz', async () => {
    const pkg = 'com.xiaomi.smarthome';
    const name = 'Xiaomi Smart Air Purifier 4 Compact';
    const { phone, execute } = setup([
      tree(pkg, [name + 'Oturma odası5μg/m³ AutoAçık', 'Açık', name]),
    ]);
    const result = await phone.control({ target: 'air_purifier', action: 'turn_on' });
    expect(result).toMatchObject({ ok: true, summary: expect.stringContaining('5 mikrogram') });
    expect(execute.mock.calls.some(([, tool]) => tool === 'tap')).toBe(false);
  });
  it('bulutta hesap yoksa sesli sorguyu telefona aktarır', async () => {
    const { phone } = setup([
      tree(hon, ['Cihazlarınız (2)', 'Tamburlu kurutucu', 'Kurutma 43m kaldı']),
    ]);
    const controller = new HeySovraSmartHomeController({
      storePath: '/nonexistent/sovra-test',
      phone,
    });
    const match = matchFastPath({ channel: 'mobile', userText: 'Kurutma ne zaman bitecek?' });
    expect(match).toMatchObject({
      actionCall: { action: 'smart_home_control', args: { target: 'dryer', action: 'status' } },
    });
    expect((await controller.execute({ target: 'dryer', action: 'status' })).summary).toContain(
      '43 dakika'
    );
  });
  it.each([
    'mama kabı ne zaman mama verecek',
    'mama kabı',
    'mama verme',
    'kedi tuvaleti temizlendi mi',
  ])('%s komutunu eyleme dönüştürmez', (userText) => {
    const match = matchFastPath({ channel: 'mobile', userText });
    expect(match).toMatchObject({ actionCall: { args: { action: 'status' } } });
  });
});
