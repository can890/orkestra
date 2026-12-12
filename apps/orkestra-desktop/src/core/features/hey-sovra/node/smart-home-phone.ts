import type { DevicePhoneControlPort } from './device-actions';
import type { EcosystemExecFile } from './ecosystem-actions';
import type {
  SmartHomeControlRequest,
  SmartHomeControlResult,
  SmartHomeDeviceKind,
} from './smart-home-control';

const apps = {
  washer: ['com.haiereurope.hon', 'hOn', 'Çamaşır makinesi'],
  dryer: ['com.haiereurope.hon', 'hOn', 'Kurutma makinesi'],
  dishwasher: ['com.homewhiz.global', 'HomeWhiz', 'Bulaşık makinesi'],
  cat_litter_box: ['com.tuya.smartlife', 'Smart Life', 'Kedi tuvaleti'],
  pet_feeder: ['com.jf.jlink', 'iCSee Home', 'Mama kabı'],
  air_purifier: ['com.xiaomi.smarthome', 'Xiaomi Home', 'Hava temizleyici'],
  refrigerator: ['com.samsung.android.oneconnect', 'SmartThings', 'Buzdolabı'],
} as const;

type Target = keyof typeof apps;
type Node = { text: string; x: number; y: number; disabled: boolean; shortcut: boolean };
type Screen = Node[];
type Session = {
  open(pkg: string): Promise<boolean>;
  read(pkg: string): Promise<Screen>;
  tap(pkg: string, button: Node): Promise<boolean>;
  back(pkg: string): Promise<void>;
};
type Phone = Pick<DevicePhoneControlPort, 'execute'> & {
  pickDevice(): {
    deviceId: string;
    device: { model: string } | null;
    accessibility: boolean | null;
  } | null;
};
export type SmartHomePhoneDeps = {
  phone: Phone;
  adb: () => string | null;
  exec: EcosystemExecFile;
  sleep: (ms: number) => Promise<void>;
};

const fail = (summary: string) => ({ ok: false, summary });
const ok = (summary: string) => ({ ok: true, summary });
const normalize = (s: string) =>
  s.toLocaleLowerCase('tr-TR').replace(/ı/g, 'i').replace(/\s+/g, ' ').trim();
const offline = /çevrim\s*dişi|bağli değil|bağlanti yok|bağlanti kesildi|offline|disconnected/;
const login = /^(?:giriş yap|oturum aç|sign in|log in|google ile (?:devam et|giriş yap))$/;

function node(label: string, bounds: string, disabled: boolean, shortcut: boolean): Node[] {
  const [l, t, r, b] = bounds.match(/-?\d+/g)?.map(Number) ?? [];
  if (
    l == null ||
    t == null ||
    r == null ||
    b == null ||
    l < 0 ||
    t < 0 ||
    r <= l ||
    b <= t ||
    !label
  )
    return [];
  return [
    {
      text: normalize(label),
      x: Math.floor((l + r) / 2),
      y: Math.floor((t + b) / 2),
      disabled,
      shortcut,
    },
  ];
}

// Yalnızca istenen uygulamanın etkin penceresi. Bildirim, klavye ve parola alanları atlanır.
export function parseHomeScreen(input: string, pkg: string): Screen {
  if (input.startsWith('Foreground app: ')) {
    if (!input.startsWith('Foreground app: ' + pkg + '. Screen ')) return [];
    const part = input
      .split(/^# Window /m)
      .slice(1)
      .find((p) => p.startsWith('(app, ' + pkg + ', active)'));
    if (!part) return [];
    return part.split('\n').flatMap((line) => {
      const label = line.match(/^\s*\[\d+\] \w+ (?:desc=)?"((?:[^"\\]|\\.)*)"/)?.[1];
      const bounds = line.match(/(\[\d+,\d+\]\[\d+,\d+\]) c=\(\d+,\d+\)$/)?.[1];
      if (!label || !bounds || /password|editable|EditText/.test(line)) return [];
      return node(
        label,
        bounds,
        line.includes('disabled'),
        line.includes(' id=shortcut_container ') && line.includes('clickable')
      );
    });
  }
  const entries = [...input.matchAll(/<node\s[^>]*>/g)];
  if (!entries[0]?.[0].includes('package="' + pkg + '"')) return [];
  return entries.flatMap(([line]) => {
    if (!line.includes('package="' + pkg + '"') || /password="true"|EditText/.test(line)) return [];
    const label = line.match(/ text="([^"]+)"/)?.[1] ?? line.match(/ content-desc="([^"]+)"/)?.[1];
    const bounds = line.match(/ bounds="([^"]+)"/)?.[1];
    if (!label || !bounds) return [];
    return node(
      label.replace(/&#(?:10|13);/g, ' '),
      bounds,
      line.includes('enabled="false"'),
      line.includes(':id/shortcut_container"') && line.includes('clickable="true"')
    );
  });
}

function unique(screen: Screen, re: RegExp): Node | undefined {
  const found = screen.filter((n) => re.test(n.text) && !n.disabled);
  if (
    !found.length ||
    found.some((n) => Math.abs(n.x - found[0]!.x) > 12 || Math.abs(n.y - found[0]!.y) > 12)
  )
    return;
  return found[0];
}

const washer = /^(çamaşir makinesi|washing machine)$/;
const dryer = /^(tamburlu kurutucu|kurutma makinesi|kurutucu|tumble dryer|dryer)$/;
const litter = /^(?:haustier cb001|kedi tuvaleti|otomatik kedi tuvaleti|cat litter box)$/;
const feeder = /^(?:dobby|mama kabi|akilli mama kabi|pet feeder)$/;
const purifier = /^(?:xiaomi |mi )?(?:smart )?(?:air purifier|hava temizleyici)[\w .-]*$/;
const remoteOff = /uzaktan (?:kumanda|kontrol).*?(?:kapali|devre dişi)|remote control off/;
const remoteOn = /^(?:uzaktan (?:kumanda|kontrol) açik|remote control on)$/;
const remaining = /(?:(\d{1,2})\s*(?:h|sa|saat)\s*)?(?:(\d{1,2})\s*(?:m|dk|dakika)\s*)?kaldi/;
const paused = /^(?:duraklatildi|bekletiliyor|paused|duraklatilmiş)$/;
const running = /^(?:kurutma|yikama|çalişiyor|sikma|durulama|running|drying|washing)$/;
const cleaning = /^(?:temizleniyor|temizlik yapiliyor|temizleme modu|cleaning)$/;

// Xiaomi Home'da aynı modelin eski çevrimdışı kayıtları da listelenebilir.
// Durum metni ve kendi kısayolu eşleşen tek kartı kullan, başka cihazın anahtarına dokunma.
function livePurifier(screen: Screen) {
  const cards = screen.flatMap((n, i) => {
    if (
      !/^(?:xiaomi |mi )?(?:smart )?(?:air purifier|hava temizleyici)/.test(n.text) ||
      offline.test(n.text)
    )
      return [];
    const state = n.text.match(/(açik|kapali)$/)?.[1];
    if (!state) return [];
    const toggle = screen[i + 1];
    const name = screen.slice(i + 1, i + 5).find((row) => purifier.test(row.text));
    if (!name || !n.text.startsWith(name.text)) return [];
    const pm = n.text.match(/(\d{1,4})\s*[μµ]g\/m³/)?.[1];
    return [
      {
        state,
        pm,
        toggle: toggle?.shortcut && !toggle.disabled && toggle.text === state ? toggle : null,
      },
    ];
  });
  return cards.length === 1 ? cards[0] : undefined;
}

function applianceCard(screen: Screen, target: 'washer' | 'dryer'): Screen {
  const title = target === 'washer' ? washer : dryer;
  if (!screen.some((n) => title.test(n.text))) return [];
  if (
    !screen.some(
      (n) =>
        /^(?:cihazlariniz|your appliances)/.test(n.text) ||
        (target === 'washer' ? dryer : washer).test(n.text)
    )
  )
    return screen;
  const index = screen.findIndex((n) => title.test(n.text));
  const list = screen.slice(index);
  const end = list.findIndex(
    (n) =>
      (target === 'washer' ? dryer : washer).test(n.text) ||
      /^(?:pencere öğeleriniz|widget_btn)/.test(n.text)
  );
  return end < 0 ? list : list.slice(0, end);
}

export function homeReading(target: Target, screen: Screen): SmartHomeControlResult | null {
  const [, app, label] = apps[target];
  if (!screen.length) return null;
  const rows = screen.map((n) => n.text);
  if (rows.some((s) => login.test(s))) return fail(app + ' içinde oturum açman gerekiyor.');
  if (target === 'washer' || target === 'dryer') {
    const card = applianceCard(screen, target).map((n) => n.text);
    if (card.some((s) => offline.test(s))) return ok(label + ' çevrimdışı.');
    const left = card.map((s) => s.match(remaining)).find((m) => m?.[1] || m?.[2]);
    const time = left
      ? [left[1] && Number(left[1]) + ' saat', left[2] && Number(left[2]) + ' dakika']
          .filter(Boolean)
          .join(' ') + ' kaldı'
      : '';
    const state = card.some((s) => paused.test(s))
      ? 'duraklatıldı'
      : card.some((s) => /^(?:bitti|program sona erdi|tamamlandi|finished)$/.test(s))
        ? 'programı bitti'
        : card.some((s) => running.test(s))
          ? 'çalışıyor'
          : card.some((s) => /^(beklemede|hazir|kapali)$/.test(s))
            ? 'boşta'
            : '';
    if (!time && !state) return null;
    return ok(
      [time && !state ? label + 'nin bitmesine' : label, state, time && (state ? ', ' : '') + time]
        .filter(Boolean)
        .join(' ')
        .replace(' ,', ',') +
        '.' +
        (card.some((s) => remoteOff.test(s)) ? ' Uzaktan kumanda kapalı.' : '')
    );
  }
  if (target === 'cat_litter_box') {
    if (!rows.some((s) => litter.test(s) || s === 'günlük kedi tuvalet verileri')) return null;
    if (rows.some((s) => offline.test(s))) return ok(label + ' çevrimdışı.');
    if (rows.some((s) => s === 'bekleme modu')) return ok(label + ' beklemede.');
    if (rows.some((s) => cleaning.test(s))) return ok(label + ' temizleniyor.');
    if (rows.some((s) => /^(?:kedi içeride|kedi algilandi)$/.test(s)))
      return ok('Kedi tuvaletinde kedi algılandı.');
    return null;
  }
  if (target === 'air_purifier') {
    const live = livePurifier(screen);
    if (live)
      return ok(
        label +
          (live.state === 'açik' ? ' açık.' : ' kapalı.') +
          (live.pm ? ' İnce parçacık ölçümü metreküpte ' + live.pm + ' mikrogram.' : '')
      );
    if (rows.some((s) => s.includes('kapali mekan hava kalitesi')) && rows.includes('kapat')) {
      const quality = rows.find((s) => /^(iyi|orta|kötü|çok iyi)$/.test(s));
      const filter = rows.map((s) => s.match(/^%(\d{1,3}) kaldi$/)?.[1]).find(Boolean);
      return ok(
        label +
          ' açık.' +
          (quality ? ' Hava kalitesi ' + quality + '.' : '') +
          (filter ? ' Filtre yüzde ' + filter + ' kaldı.' : '')
      );
    }
    const cards = rows.filter((s) => purifier.test(s));
    if (!cards.length) return null;
    if (rows.some((s) => s.includes('kullanici anlaşmasi')))
      return fail('Xiaomi Home telefonda kullanıcı onayı bekliyor.');
    if (rows.includes('cihaz çevrimdişi')) return ok(label + ' çevrimdışı.');
    const disconnected = cards.filter((name) =>
      rows.some(
        (s) =>
          s.startsWith(name) &&
          offline.test(s) &&
          !cards.some((other) => other.length > name.length && s.startsWith(other))
      )
    );
    if (disconnected.length === cards.length)
      return ok(
        cards.length === 1 ? label + ' çevrimdışı.' : cards.length + ' hava temizleyici çevrimdışı.'
      );
    if (cards.length > 1)
      return fail('Birden fazla hava temizleyici görünüyor. Xiaomi Home’dan birini seç.');
    const power = rows.find((s) => s.startsWith(cards[0]!) && /(?:kapali|açik)$/.test(s));
    if (power) return ok(label + (power.endsWith('açik') ? ' açık.' : ' kapalı.'));
    return null;
  }
  if (target === 'dishwasher') {
    const index = rows.findIndex((s) => /^(?:beko|bulaşik makinesi|dishwasher)$/.test(s));
    if (index < 0) return null;
    const state = rows[index + 1] ?? '';
    if (offline.test(state)) return ok(label + ' çevrimdışı.');
    if (running.test(state)) return ok(label + ' çalışıyor.');
    if (paused.test(state)) return ok(label + ' duraklatıldı.');
    if (/^(?:kapali|hazir|beklemede)$/.test(state)) return ok(label + ' şu an çalışmıyor.');
    return null;
  }
  if (target === 'pet_feeder') {
    const names = rows.filter((s) => feeder.test(s));
    if (
      names.length === 1 &&
      rows.includes('besleme kayitlari') &&
      rows.includes('yemleme plani') &&
      rows.some((s) => /^\d+(?:[,.]\d+)?\s*kb\/s$/.test(s) && parseFloat(s.replace(',', '.')) > 0)
    ) {
      const next = rows
        .map((s) =>
          s.match(/^sonraki besleme: (?:\d{4}\.\d{2}\.\d{2} )?(\d{2}:\d{2}) \| (\d+) porsiyon$/)
        )
        .find(Boolean);
      return ok(
        label +
          ' çevrimiçi.' +
          (next ? ' Sonraki besleme saat ' + next[1] + ', ' + next[2] + ' porsiyon.' : '')
      );
    }
    if (
      names.length === 1 &&
      rows.filter((s) => s === 'çevrim dişi' || s === 'çevrimdişi').length === 1 &&
      rows.includes('cihaz')
    )
      return ok(label + ' çevrimdışı.');
    if (names.length === 1 && rows.includes('çevrimiçi')) return ok(label + ' çevrimiçi.');
    return null;
  }
  if (target === 'refrigerator' && rows.some((s) => /buzdolabi|refrigerator/.test(s))) {
    const temp = rows.find((s) => /^(?:soğutucu|buzdolabi|fridge) -?\d{1,2}\s*°c$/.test(s));
    if (temp) return ok('Buzdolabı ' + temp.match(/-?\d+/)?.[0] + ' derece.');
  }
  return null;
}

function actionButton(
  target: Target,
  req: SmartHomeControlRequest,
  screen: Screen
): { button: Node; after: RegExp } | null {
  const has = (re: RegExp) => screen.some((n) => re.test(n.text));
  if (has(login) || has(remoteOff) || has(/^(?:onayla|emin misiniz|tamam|izin ver|iptal)$/))
    return null;
  if (target === 'air_purifier') {
    const card = livePurifier(screen);
    if (
      card?.toggle &&
      ((req.action === 'turn_on' && card.state === 'kapali') ||
        (req.action === 'turn_off' && card.state === 'açik'))
    ) {
      return { button: card.toggle, after: req.action === 'turn_on' ? /^açik$/ : /^kapali$/ };
    }
  }
  if (has(offline)) return null;
  if (
    target === 'cat_litter_box' &&
    req.action === 'clean' &&
    has(litter) &&
    has(/^günlük kedi tuvalet verileri$/) &&
    has(/^bekleme modu$/) &&
    !has(/^(?:kedi içeride|kedi algilandi|çocuk kilidi açik|hata|uyari)/)
  ) {
    const button = unique(screen, /^manuel temizleme$/);
    if (button) return { button, after: cleaning };
  }
  if ((target === 'washer' || target === 'dryer' || target === 'dishwasher') && has(remoteOn)) {
    const title = target === 'dryer' ? dryer : target === 'washer' ? washer : /^bulaşik makinesi$/;
    if (!has(title) || has(/^cihazlariniz/)) return null;
    const button =
      req.action === 'pause' && has(running)
        ? unique(screen, /^duraklat$/)
        : req.action === 'resume' && has(paused)
          ? unique(screen, /^devam et$/)
          : req.action === 'start' && has(/^hazir$/) && has(/^geçerli program$/)
            ? unique(screen, /^başlat$/)
            : undefined;
    if (button) return { button, after: req.action === 'pause' ? paused : running };
  }
  if (target === 'air_purifier' && unique(screen, purifier) && !has(/^akilli ev$/)) {
    const turnOn = req.action === 'turn_on';
    if ((turnOn || req.action === 'turn_off') && has(turnOn ? /^kapali$/ : /^açik$/)) {
      const button = unique(screen, turnOn ? /^aç$/ : /^kapat$/);
      if (button) return { button, after: turnOn ? /^açik$/ : /^kapali$/ };
    }
  }
  return null;
}

export class SmartHomePhone {
  private busy = false;
  constructor(private readonly deps: SmartHomePhoneDeps) {}

  private async session(): Promise<Session | null> {
    const { phone, exec } = this.deps;
    const device = phone.pickDevice();
    if (!device) return null;
    const current = () => phone.pickDevice()?.deviceId === device.deviceId;
    if (device.accessibility) {
      const run: Phone['execute'] = (id, tool, args) =>
        current()
          ? phone.execute(id, tool, args)
          : Promise.resolve({ ok: false, error: 'Telefon değişti.' });
      const id = device.deviceId;
      return {
        open: async (pkg) => (await run(id, 'open_app', { package: pkg })).ok,
        read: async (pkg) => {
          const result = await run(id, 'ui_tree', {});
          return result.ok ? parseHomeScreen(result.text ?? '', pkg) : [];
        },
        tap: async (_pkg, n) => (await run(id, 'tap', { x: n.x, y: n.y })).ok,
        back: async (pkg) => {
          const result = await run(id, 'ui_tree', {});
          if (result.ok && result.text?.startsWith('Foreground app: ' + pkg + '. Screen '))
            await run(id, 'press', { key: 'back' });
        },
      };
    }
    // USB yalnızca telefon kontrolü açıkken, tek fiziksel bağlantı ve aynı model için kullanılır.
    const adb = this.deps.adb();
    if (!adb || !device.device?.model) return null;
    const usb = async (...args: string[]) => {
      if (!current()) return '';
      const res = await exec(adb, ['-d', ...args], { timeoutMs: 5500, maxBuffer: 2 * 1024 * 1024 });
      return res.ok ? res.stdout.trim() : '';
    };
    if ((await usb('shell', 'getprop', 'ro.product.model')) !== device.device.model) return null;
    if (!(await usb('shell', 'pm', 'path', 'app.orkestra.mobile')).startsWith('package:'))
      return null;
    return {
      open: async (pkg) =>
        (
          await usb('shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1')
        ).includes('Events injected: 1'),
      read: async (pkg) => {
        const active = await usb('shell', 'dumpsys window | grep mCurrentFocus');
        if (!active.includes(' ' + pkg + '/')) return [];
        return parseHomeScreen(await usb('exec-out', 'uiautomator', 'dump', '/dev/tty'), pkg);
      },
      back: async (pkg) => {
        if ((await usb('shell', 'dumpsys window | grep mCurrentFocus')).includes(' ' + pkg + '/'))
          await usb('shell', 'input', 'keyevent', 'BACK');
      },
      tap: async (pkg, n) => {
        if (
          !current() ||
          !(await usb('shell', 'dumpsys window | grep mCurrentFocus')).includes(' ' + pkg + '/')
        )
          return false;
        // Yalnızca tanınan kartlar ve iki kez doğrulanan cihaz düğmeleri.
        if (
          !(pkg === apps.air_purifier[0] && n.shortcut) &&
          !(
            pkg === apps.cat_litter_box[0] &&
            (litter.test(n.text) || n.text === 'manuel temizleme')
          ) &&
          !(pkg === apps.pet_feeder[0] && feeder.test(n.text))
        )
          return false;
        const result = await exec(adb, ['-d', 'shell', 'input', 'tap', String(n.x), String(n.y)], {
          timeoutMs: 2000,
        });
        return result.ok;
      },
    };
  }

  private async inspect(
    session: Session,
    target: Target,
    req: SmartHomeControlRequest
  ): Promise<SmartHomeControlResult> {
    const [pkg, app, label] = apps[target];
    const wait = async (ms: number) => {
      await this.deps.sleep(ms);
      return session.read(pkg);
    };
    // hOn ekrana önce önbellekteki süreyi getirir. HomeWhiz bağlantısı kurulurken karar verme.
    let screen = await wait(target === 'dryer' || target === 'washer' ? 3500 : 650);
    if (!screen.length || screen.length < 3) screen = await wait(950);
    if (target === 'dishwasher' && screen.some((n) => n.text.startsWith('bağlaniyor')))
      screen = await wait(2800);
    if (!screen.length)
      return fail(app + ' ekranı okunamadı. Telefonun kilidini açıp uygulamayı kontrol et.');
    let reading = homeReading(target, screen);
    if (reading && (req.action === 'status' || !reading.ok)) return reading;
    if (reading?.summary.includes('çevrimdışı'))
      return fail(reading.summary + ' Komut gönderilmedi.');
    const live = target === 'air_purifier' ? livePurifier(screen) : undefined;
    if (
      live &&
      reading &&
      ((req.action === 'turn_on' && live.state === 'açik') ||
        (req.action === 'turn_off' && live.state === 'kapali'))
    )
      return reading;
    const title =
      target === 'dryer'
        ? dryer
        : target === 'washer'
          ? washer
          : target === 'cat_litter_box'
            ? litter
            : target === 'air_purifier'
              ? purifier
              : target === 'pet_feeder'
                ? feeder
                : undefined;
    if (
      !live &&
      title &&
      screen.some((n) =>
        /^(?:cihazlariniz \(\d+\)|favorites|favoriler|akilli ev|my ai apps|benim evim)$/.test(
          n.text
        )
      )
    ) {
      const card = unique(screen, title);
      const confirmed = card ? unique(await session.read(pkg), title) : null;
      if (
        card &&
        confirmed &&
        card.x === confirmed.x &&
        card.y === confirmed.y &&
        (await session.tap(pkg, card))
      ) {
        screen = await wait(1100);
        reading = homeReading(target, screen);
        if (!reading && req.action === 'status') reading = homeReading(target, await wait(900));
        if (target === 'pet_feeder' && req.action === 'status' && reading?.ok)
          await session.back(pkg);
      }
    }
    if (req.action === 'status')
      return (
        reading ??
        fail(
          app +
            ' içinde ' +
            label.toLocaleLowerCase('tr-TR') +
            ' kartını açıp tekrar sor. Durumu doğrulayamadım.'
        )
      );
    if (target === 'pet_feeder')
      return fail('Mama verilmedi. Porsiyonu iCSee Home’dan kontrol edip beslemeyi onayla.');
    if (screen.some((n) => remoteOff.test(n.text)))
      return fail(label + ' için uzaktan kumanda kapalı. Cihazın üzerinden açman gerekiyor.');
    const action = actionButton(target, req, screen);
    if (!action)
      return fail(app + ' içinde komut için uygun bir düğme bulamadım. İşlem yapılmadı.');
    // Son kez etkin pencereyi, durumu ve tekil düğmeyi doğrula. İşlem tekrarlanmaz, onay pencerelerine dokunulmaz.
    const check = actionButton(target, req, await session.read(pkg));
    if (!check || check.button.x !== action.button.x || check.button.y !== action.button.y)
      return fail('Ekran değişti. Komut gönderilmedi.');
    if (!(await session.tap(pkg, check.button)))
      return fail('Komut iletilemedi. Telefondaki Sovra erişilebilirlik iznini kontrol et.');
    for (const ms of [750, 1200]) {
      const after = await wait(ms);
      if (live) {
        const card = livePurifier(after);
        if (card && action.after.test(card.state))
          return homeReading(target, after) ?? fail('Sonucu doğrulayamadım.');
        continue;
      }
      if (
        after.some((n) => action.after.test(n.text)) &&
        !after.some((n) => offline.test(n.text))
      ) {
        const updated = homeReading(target, after);
        if (updated?.ok) return updated;
        if (target === 'air_purifier' && unique(after, purifier))
          return ok(label + (req.action === 'turn_on' ? ' açıldı.' : ' kapatıldı.'));
      }
    }
    return fail('Sonucu doğrulayamadım. ' + app + ' ekranını kontrol et. Komutu tekrarlamadım.');
  }

  async control(
    req: SmartHomeControlRequest,
    skip: ReadonlySet<SmartHomeDeviceKind> = new Set()
  ): Promise<SmartHomeControlResult> {
    if (this.busy)
      return fail('Telefonda başka bir cihaz kontrol ediliyor. Biraz sonra tekrar dene.');
    this.busy = true;
    try {
      const session = await this.session();
      if (!session)
        return fail(
          'Eşleşmiş telefonda Sovra telefon kontrolünü ve erişilebilirliği aç. USB ile durum sorgusu da yapabilirsin.'
        );
      if (req.target !== 'all') {
        if (req.target === 'other') return fail('Cihaz tanınmadı.');
        const [pkg, app] = apps[req.target];
        if (!(await session.open(pkg)))
          return fail(app + ' açılamadı. Telefonunda uygulamayı ve oturumunu kontrol et.');
        return await this.inspect(session, req.target, req);
      }
      const lines: string[] = [];
      for (const target of Object.keys(apps) as Target[]) {
        if (skip.has(target)) continue;
        const [pkg] = apps[target];
        if (target === 'dryer' && !skip.has('washer')) continue;
        if (!(await session.open(pkg))) continue;
        if (target === 'cat_litter_box' || target === 'dishwasher') {
          const status = await this.inspect(session, target, { target, action: 'status' });
          lines.push(status.ok ? status.summary : apps[target][2] + ' durumu okunamadı.');
          continue;
        }
        await this.deps.sleep(target === 'dryer' || target === 'washer' ? 3500 : 800);
        const screen = await session.read(pkg);
        const targets: Target[] =
          target === 'washer' && !skip.has('dryer') ? ['washer', 'dryer'] : [target];
        for (const t of targets) {
          const r = homeReading(t, screen);
          if (r?.ok) lines.push(r.summary);
          else lines.push(apps[t][2] + ' durumu okunamadı.');
        }
      }
      return lines.length ? ok(lines.join(' ')) : fail('Telefonda cihazların durumu okunamadı.');
    } catch {
      return fail(
        'Telefonla bağlantı kesildi. Komutu yeniden vermeden önce uygulamadaki durumu kontrol et.'
      );
    } finally {
      this.busy = false;
    }
  }
}
