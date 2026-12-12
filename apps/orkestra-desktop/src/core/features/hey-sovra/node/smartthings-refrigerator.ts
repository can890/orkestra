import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SmartHomeControlRequest, SmartHomeControlResult } from './smart-home-control';
import { formatTurkishDateTime } from './smart-home-history';

type Attribute = { value?: unknown; unit?: string; timestamp?: string };
type Capability = Record<string, Attribute>;
type Component = Record<string, Capability>;
export type RefrigeratorSnapshot = {
  health?: { state?: string; lastUpdatedDate?: string };
  components: Record<string, Component>;
};
export type SmartThingsHistoryEvent = {
  readonly time?: string;
  readonly epoch?: number;
  readonly component?: string;
  readonly capability?: string;
  readonly attribute?: string;
  readonly value?: unknown;
  readonly unit?: string;
  readonly text?: string;
};
export type FridgeCommand = {
  component: 'main' | 'cooler' | 'freezer';
  capability:
    | 'samsungce.powerCool'
    | 'samsungce.powerFreeze'
    | 'refrigeration'
    | 'thermostatCoolingSetpoint'
    | 'samsungce.fridgeVacationMode'
    | 'samsungce.fridgeInteriorLighting'
    | 'samsungce.doorAlarm'
    | 'samsungce.audioVolumeLevel'
    | 'samsungce.selfCheck'
    | 'custom.energyType';
  command:
    | 'activate'
    | 'deactivate'
    | 'setRapidCooling'
    | 'setRapidFreezing'
    | 'setCoolingSetpoint'
    | 'setVacationMode'
    | 'setBrightnessLevel'
    | 'setNightLight'
    | 'setNightLightBrightnessLevel'
    | 'setBrightenGradually'
    | 'setInteriorLighting'
    | 'on'
    | 'off'
    | 'setAlarmSound'
    | 'setVolumeLevel'
    | 'startSelfCheck'
    | 'setEnergySavingLevel';
  arguments: (number | string)[];
};
export interface SmartThingsPort {
  devices(): Promise<Record<string, unknown>[]>;
  read(id: string): Promise<RefrigeratorSnapshot>;
  send(id: string, command: FridgeCommand): Promise<void>;
  history?(id: string, limit?: number): Promise<readonly SmartThingsHistoryEvent[]>;
  logout(): Promise<void>;
}

type DetailedDevice = {
  deviceId: string;
  healthState?: RefrigeratorSnapshot['health'];
  components?: { id: string; capabilities?: { id: string; status?: Capability }[] }[];
};

export function parseSmartThingsDevice(item: DetailedDevice): RefrigeratorSnapshot {
  return {
    health: item.healthState,
    components: Object.fromEntries(
      (item.components ?? []).map((component) => [
        component.id,
        Object.fromEntries((component.capabilities ?? []).map((c) => [c.id, c.status ?? {}])),
      ])
    ),
  };
}

// Samsung'un resmi istemcisi kendi oturumunu açar ve yeniler. Sovra oturum dosyalarını okumaz.
export function createSmartThingsPort(): SmartThingsPort {
  const base = join(homedir(), '.sovra', 'smartthings');
  const session = join(base, 'session');
  const distribution = join(base, 'cli-3.0.1');
  const executable = join(distribution, 'node');
  const entry = join(distribution, 'node_modules', '@smartthings', 'cli', 'dist', 'src', 'run.js');
  const run = promisify(execFile);
  const deviceId = (id: string) => {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
      throw new Error('Geçersiz SmartThings cihazı.');
    return id;
  };
  const invoke = async (args: string[], timeout = 15000) => {
    await mkdir(session, { recursive: true, mode: 0o700 });
    try {
      const { stdout } = await run(executable, [entry, ...args], {
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        cwd: session,
        env: {
          HOME: session,
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          LANG: 'en_US.UTF-8',
          NO_COLOR: '1',
          TMPDIR: process.env.TMPDIR,
        },
      });
      return stdout;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Error('SmartThings bağlantı aracı bu Mac’te kurulu değil.');
      throw new Error('SmartThings’e ulaşılamadı. İnterneti ve Samsung oturumunu kontrol et.');
    }
  };
  return {
    async devices() {
      const output = JSON.parse(await invoke(['devices', '--json'], 360000));
      const list = Array.isArray(output) ? output : output?.items;
      if (!Array.isArray(list)) throw new Error('SmartThings cihaz listesi alınamadı.');
      return list;
    },
    async read(id) {
      const detailed = JSON.parse(
        await invoke(['devices', deviceId(id), '--health', '--status', '--json'])
      ) as DetailedDevice;
      if (detailed.deviceId !== id) throw new Error('SmartThings cihazı eşleşmedi.');
      return parseSmartThingsDevice(detailed);
    },
    async history(id, limit = 25) {
      const safeLimit = Math.max(1, Math.min(100, Math.round(limit)));
      const raw = JSON.parse(
        await invoke(['devices:history', deviceId(id), '--limit', String(safeLimit), '--json'])
      ) as unknown;
      const list = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as { items?: unknown } | null)?.items)
          ? ((raw as { items: unknown[] }).items)
          : [];
      return list.filter(
        (entry): entry is SmartThingsHistoryEvent => Boolean(entry && typeof entry === 'object')
      );
    },
    async send(id, cmd) {
      // Yalnızca aşağıdaki sabit komutlar ve doğrulanmış ayarlar kabul edilir.
      const args = cmd.arguments.map((v) => JSON.stringify(v)).join(',');
      const operation = cmd.component + ':' + cmd.capability + ':' + cmd.command + '(' + args + ')';
      await invoke(['devices:commands', deviceId(id), operation]);
    },
    async logout() {
      await invoke(['logout']);
    },
  };
}

function unavailable(snapshot: RefrigeratorSnapshot, component: string, cap: string) {
  const main = snapshot.components.main;
  const section = snapshot.components[component];
  const flags = [
    main?.['custom.disabledComponents']?.disabledComponents?.value,
    section?.['custom.disabledCapabilities']?.disabledCapabilities?.value,
    section?.['samsungce.unavailableCapabilities']?.unavailableCapabilities?.value,
  ];
  return (
    !section?.[cap] ||
    flags.some((v, i) => Array.isArray(v) && v.includes(i === 0 ? component : cap))
  );
}

function rapidState(snapshot: RefrigeratorSnapshot, cool: boolean): boolean | undefined {
  const m = snapshot.components.main;
  const cap = cool ? 'samsungce.powerCool' : 'samsungce.powerFreeze';
  const raw =
    (!unavailable(snapshot, 'main', cap) ? m?.[cap]?.activated?.value : undefined) ??
    (!unavailable(snapshot, 'main', 'refrigeration')
      ? m?.refrigeration?.[cool ? 'rapidCooling' : 'rapidFreezing']?.value
      : undefined);
  return raw === true || raw === 'on' ? true : raw === false || raw === 'off' ? false : undefined;
}

function brightnessLabelTr(level: unknown): string {
  if (level === 'low') return 'düşük';
  if (level === 'medium') return 'orta';
  if (level === 'high') return 'yüksek';
  return typeof level === 'string' ? level : 'bilinmiyor';
}

function parseDriverStateEntries(snapshot: RefrigeratorSnapshot): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  const raw = snapshot.components.main?.['samsungce.driverState']?.driverState?.value as
    | { 'device/0'?: Array<{ href?: string; rep?: Record<string, unknown> }> }
    | undefined;
  const items = raw?.['device/0'];
  if (!Array.isArray(items)) return out;
  for (const item of items) {
    if (typeof item?.href === 'string' && item.rep && typeof item.rep === 'object') {
      out[item.href] = item.rep;
    }
  }
  return out;
}

function formatEventTs(ev: SmartThingsHistoryEvent, nowMs: number): string {
  const ms =
    typeof ev.epoch === 'number' && Number.isFinite(ev.epoch)
      ? ev.epoch
      : typeof ev.time === 'string'
        ? Date.parse(ev.time)
        : NaN;
  if (!Number.isFinite(ms)) return 'zaman bilinmiyor';
  return formatTurkishDateTime(ms, nowMs);
}

function translateHistoryEventTr(ev: SmartThingsHistoryEvent, nowMs: number): string | null {
  const ts = formatEventTs(ev, nowMs);
  const compLabel =
    ev.component === 'cooler'
      ? 'Soğutucu'
      : ev.component === 'freezer'
        ? 'Dondurucu'
        : 'Buzdolabı';
  if (ev.capability === 'contactSensor' && ev.attribute === 'contact') {
    const val = ev.value === 'open' ? 'kapısı açıldı' : ev.value === 'closed' ? 'kapısı kapandı' : String(ev.value);
    return `${ts}: ${compLabel} ${val}`;
  }
  if (ev.capability === 'temperatureMeasurement' && ev.attribute === 'temperature') {
    return `${ts}: ${compLabel} sıcaklığı ${String(ev.value)}°${ev.unit || 'C'}`;
  }
  if (ev.capability === 'thermostatCoolingSetpoint' && ev.attribute === 'coolingSetpoint') {
    return `${ts}: ${compLabel} sıcaklık ayarı ${String(ev.value)}°${ev.unit || 'C'}`;
  }
  if (ev.capability === 'samsungce.powerCool') {
    return `${ts}: Hızlı soğutma ${ev.value === true ? 'açıldı' : 'kapatıldı'}`;
  }
  if (ev.capability === 'samsungce.powerFreeze') {
    return `${ts}: Hızlı dondurma ${ev.value === true ? 'açıldı' : 'kapatıldı'}`;
  }
  if (ev.capability === 'samsungce.fridgeVacationMode') {
    return `${ts}: Tatil modu ${ev.value === 'on' ? 'açıldı' : 'kapatıldı'}`;
  }
  if (ev.text) return `${ts}: ${ev.text}`;
  return null;
}

function summarizeDoorHistory(history: readonly SmartThingsHistoryEvent[], nowMs: number): {
  readonly lastOpenAt?: string;
  readonly lastCloseAt?: string;
  readonly todayOpenCount: number;
  readonly recentLines: readonly string[];
} {
  const today = new Date(nowMs);
  let lastOpenAt: string | undefined;
  let lastCloseAt: string | undefined;
  let todayMainOpenCount = 0;
  let todayZoneOpenCount = 0;
  const recentLines: string[] = [];

  for (const ev of history) {
    const line = translateHistoryEventTr(ev, nowMs);
    if (line && recentLines.length < 10) recentLines.push(line);

    if (ev.capability === 'contactSensor' && ev.attribute === 'contact') {
      const ms =
        typeof ev.epoch === 'number' && Number.isFinite(ev.epoch)
          ? ev.epoch
          : typeof ev.time === 'string'
            ? Date.parse(ev.time)
            : NaN;
      if (ev.value === 'open') {
        if (!lastOpenAt && Number.isFinite(ms)) lastOpenAt = formatTurkishDateTime(ms, nowMs);
        if (Number.isFinite(ms)) {
          const d = new Date(ms);
          if (
            d.getFullYear() === today.getFullYear() &&
            d.getMonth() === today.getMonth() &&
            d.getDate() === today.getDate()
          ) {
            if (ev.component === 'main') todayMainOpenCount += 1;
            else todayZoneOpenCount += 1;
          }
        }
      } else if (ev.value === 'closed' && !lastCloseAt && Number.isFinite(ms)) {
        lastCloseAt = formatTurkishDateTime(ms, nowMs);
      }
    }
  }
  const todayOpenCount = todayMainOpenCount > 0 ? todayMainOpenCount : todayZoneOpenCount;
  return {
    ...(lastOpenAt ? { lastOpenAt } : {}),
    ...(lastCloseAt ? { lastCloseAt } : {}),
    todayOpenCount,
    recentLines,
  };
}

function describe(snapshot: RefrigeratorSnapshot): SmartHomeControlResult {
  const parts: string[] = [];
  const doors: string[] = [];
  for (const [id, label] of [
    ['cooler', 'Soğutucu'],
    ['freezer', 'Dondurucu'],
  ] as const) {
    const comp = snapshot.components[id];
    const measurement = !unavailable(snapshot, id, 'temperatureMeasurement')
      ? comp?.temperatureMeasurement?.temperature
      : undefined;
    const setpoint = !unavailable(snapshot, id, 'thermostatCoolingSetpoint')
      ? comp?.thermostatCoolingSetpoint?.coolingSetpoint
      : undefined;
    const reading = typeof measurement?.value === 'number' ? measurement : setpoint;
    if (typeof reading?.value === 'number' && Number.isFinite(reading.value)) {
      parts.push(
        label +
          (reading === measurement ? ' ' : ' ayarı ') +
          reading.value +
          (reading.unit === 'F' ? ' Fahrenheit' : ' derece')
      );
    }
    const door = comp?.contactSensor?.contact?.value;
    if (!unavailable(snapshot, id, 'contactSensor') && (door === 'open' || door === 'closed')) {
      doors.push(label + ' kapısı ' + (door === 'open' ? 'açık' : 'kapalı'));
    }
  }
  const mainDoor = snapshot.components.main?.contactSensor?.contact?.value;
  if (doors.length === 2 && doors.every((d) => d.endsWith('kapalı')) && mainDoor !== 'open') {
    parts.push('İki bölümün de kapısı kapalı');
  } else {
    parts.push(...doors);
    if (mainDoor === 'open' && !doors.some((d) => d.endsWith('açık')))
      parts.push('Buzdolabında açık kapı var');
    if (mainDoor === 'closed' && !doors.length) parts.push('Buzdolabının kapısı kapalı');
  }
  for (const cool of [true, false]) {
    const on = rapidState(snapshot, cool);
    if (on !== undefined)
      parts.push((cool ? 'Hızlı soğutma ' : 'Hızlı dondurma ') + (on ? 'açık' : 'kapalı'));
  }
  const vacation = !unavailable(snapshot, 'main', 'samsungce.fridgeVacationMode')
    ? snapshot.components.main?.['samsungce.fridgeVacationMode']?.vacationMode?.value
    : undefined;
  if (vacation === 'on') parts.push('Tatil modu açık');
  const pwr = !unavailable(snapshot, 'main', 'powerConsumptionReport')
    ? (snapshot.components.main?.powerConsumptionReport?.powerConsumption?.value as
        | { power?: number }
        | undefined)
    : undefined;
  if (typeof pwr?.power === 'number' && Number.isFinite(pwr.power)) {
    parts.push(`Anlık güç ${Math.round(pwr.power)} W`);
  }
  return parts.length
    ? { ok: true, summary: parts.join('. ') + '.' }
    : { ok: false, summary: 'Buzdolabı bağlı ama sensör bilgileri alınamadı.' };
}

export function inspectRefrigerator(
  snapshot: RefrigeratorSnapshot,
  history: readonly SmartThingsHistoryEvent[] = [],
  nowMs = Date.now()
): SmartHomeControlResult {
  const main = snapshot.components.main;
  const driver = parseDriverStateEntries(snapshot);
  const lines: string[] = ['Samsung Buzdolabı — Detaylı Durum:'];
  lines.push(`- Bağlantı: ${snapshot.health?.state === 'ONLINE' ? 'Çevrimiçi' : String(snapshot.health?.state ?? 'bilinmiyor')}`);

  for (const [id, label] of [
    ['cooler', 'Soğutucu'],
    ['freezer', 'Dondurucu'],
  ] as const) {
    const comp = snapshot.components[id];
    const measured = !unavailable(snapshot, id, 'temperatureMeasurement')
      ? comp?.temperatureMeasurement?.temperature?.value
      : undefined;
    const set = !unavailable(snapshot, id, 'thermostatCoolingSetpoint')
      ? comp?.thermostatCoolingSetpoint?.coolingSetpoint?.value
      : undefined;
    const range = comp?.thermostatCoolingSetpoint?.coolingSetpointRange?.value as
      | { minimum?: number; maximum?: number }
      | undefined;
    const door = !unavailable(snapshot, id, 'contactSensor')
      ? comp?.contactSensor?.contact
      : undefined;
    const parts: string[] = [];
    if (typeof measured === 'number') parts.push(`ölçülen ${measured}°C`);
    if (typeof set === 'number') parts.push(`hedef ${set}°C`);
    if (range && typeof range.minimum === 'number' && typeof range.maximum === 'number') {
      parts.push(`aralık ${range.minimum}..${range.maximum}°C`);
    }
    if (door?.value === 'open' || door?.value === 'closed') {
      const doorTs = door.timestamp ? ` (${formatTurkishDateTime(Date.parse(door.timestamp), nowMs)})` : '';
      parts.push(`kapı ${door.value === 'open' ? 'açık' : 'kapalı'}${doorTs}`);
    }
    if (parts.length) lines.push(`- ${label}: ${parts.join(', ')}`);
  }

  const mainDoor = main?.contactSensor?.contact;
  if (mainDoor?.value === 'open' || mainDoor?.value === 'closed') {
    const ts = mainDoor.timestamp ? ` (son hareket: ${formatTurkishDateTime(Date.parse(mainDoor.timestamp), nowMs)})` : '';
    lines.push(`- Genel kapı: ${mainDoor.value === 'open' ? 'açık' : 'kapalı'}${ts}`);
  }

  const rapidCool = rapidState(snapshot, true);
  const rapidFreeze = rapidState(snapshot, false);
  const vacation = !unavailable(snapshot, 'main', 'samsungce.fridgeVacationMode')
    ? main?.['samsungce.fridgeVacationMode']?.vacationMode?.value
    : undefined;
  const modeParts: string[] = [];
  if (rapidCool !== undefined) modeParts.push(`hızlı soğutma ${rapidCool ? 'açık' : 'kapalı'}`);
  if (rapidFreeze !== undefined) modeParts.push(`hızlı dondurma ${rapidFreeze ? 'açık' : 'kapalı'}`);
  if (vacation === 'on' || vacation === 'off') modeParts.push(`tatil modu ${vacation === 'on' ? 'açık' : 'kapalı'}`);
  if (modeParts.length) lines.push(`- Modlar: ${modeParts.join(', ')}`);

  // Güç ve enerji tüketimi
  const pwr = !unavailable(snapshot, 'main', 'powerConsumptionReport')
    ? (main?.powerConsumptionReport?.powerConsumption?.value as
        | {
            power?: number;
            energy?: number;
            deltaEnergy?: number;
            energySaved?: number;
            start?: string;
            end?: string;
          }
        | undefined)
    : undefined;
  const energyType = !unavailable(snapshot, 'main', 'custom.energyType')
    ? main?.['custom.energyType']
    : undefined;
  const energyParts: string[] = [];
  if (typeof pwr?.power === 'number') energyParts.push(`anlık güç ${Math.round(pwr.power)} W`);
  if (typeof pwr?.energy === 'number') {
    energyParts.push(`toplam tüketim ${(pwr.energy / 1000).toFixed(2).replace('.', ',')} kWh (${Math.round(pwr.energy)} Wh)`);
  }
  if (typeof pwr?.deltaEnergy === 'number') energyParts.push(`son aralık ${Math.round(pwr.deltaEnergy)} Wh`);
  if (energyType) {
    const op = energyType.energySavingOperation?.value;
    const lvl = energyType.energySavingLevel?.value;
    if (typeof op === 'boolean') {
      energyParts.push(`AI enerji tasarrufu ${op ? 'açık' : 'kapalı'}${typeof lvl === 'number' ? ` (seviye ${lvl})` : ''}`);
    }
  }
  if (energyParts.length) lines.push(`- Enerji: ${energyParts.join(', ')}`);

  // Aydınlatma
  if (!unavailable(snapshot, 'main', 'samsungce.fridgeInteriorLighting')) {
    const light = main?.['samsungce.fridgeInteriorLighting'];
    const lParts: string[] = [];
    if (light?.brightnessLevel?.value) {
      lParts.push(`iç ışık parlaklığı ${brightnessLabelTr(light.brightnessLevel.value)}`);
    }
    if (light?.nightLight?.value) {
      lParts.push(`gece ışığı ${light.nightLight.value === 'on' ? 'açık' : 'kapalı'}`);
    }
    if (light?.nightLightBrightnessLevel?.value) {
      lParts.push(`gece ışığı parlaklığı ${brightnessLabelTr(light.nightLightBrightnessLevel.value)}`);
    }
    if (light?.brightenGradually?.value) {
      lParts.push(`kademeli aydınlatma ${light.brightenGradually.value === 'on' ? 'açık' : 'kapalı'}`);
    }
    if (lParts.length) lines.push(`- Aydınlatma: ${lParts.join(', ')}`);
  }

  // Kapı alarmı, ses, çocuk kilidi
  const miscParts: string[] = [];
  if (!unavailable(snapshot, 'main', 'samsungce.doorAlarm')) {
    const alarmSound = main?.['samsungce.doorAlarm']?.alarmSound?.value;
    if (typeof alarmSound === 'number') miscParts.push(`kapı alarm tonu ${alarmSound}`);
  }
  if (!unavailable(snapshot, 'main', 'samsungce.audioVolumeLevel')) {
    const vol = main?.['samsungce.audioVolumeLevel']?.volumeLevel?.value;
    if (typeof vol === 'number') miscParts.push(`ses/bip ${vol > 0 ? 'açık' : 'kapalı'}`);
  }
  const lockRep = driver['/status/lock/vs/0'];
  if (typeof lockRep?.['x.com.samsung.da.childlock'] === 'string') {
    miscParts.push(`panel çocuk kilidi ${lockRep['x.com.samsung.da.childlock'] === 'Locked' ? 'kilitli' : 'açık'}`);
  }
  if (miscParts.length) lines.push(`- Ses & Kilit: ${miscParts.join(', ')}`);

  // Kendi kendini test / sağlık
  if (!unavailable(snapshot, 'main', 'samsungce.selfCheck')) {
    const sc = main?.['samsungce.selfCheck'];
    const result = sc?.result?.value;
    const errors = Array.isArray(sc?.errors?.value) ? sc.errors.value : [];
    const resTr =
      result === 'passed' ? 'başarılı (sorun yok)' : result === 'failed' ? 'hata tespit edildi' : String(result ?? 'hazır');
    lines.push(`- Sağlık / Kendi Testi: ${resTr}${errors.length > 0 ? `, hatalar: ${errors.join(', ')}` : ''}`);
  }

  // Yazılım & Wi-Fi
  const swUpdate = main?.['samsungce.softwareUpdate']?.newVersionAvailable?.value;
  const ssid = main?.['samsungce.wifiConnectionInfo']?.ssid?.value;
  const sysParts: string[] = [];
  if (typeof swUpdate === 'boolean') sysParts.push(swUpdate ? 'yazılım güncellemesi var' : 'yazılım güncel');
  if (typeof ssid === 'string' && ssid) sysParts.push(`Wi-Fi: ${ssid}`);
  if (sysParts.length) lines.push(`- Sistem: ${sysParts.join(', ')}`);

  // Geçmiş olaylar (kapı açılma/kapanma vb.)
  if (history.length > 0) {
    const histSummary = summarizeDoorHistory(history, nowMs);
    const doorStats: string[] = [];
    if (histSummary.lastOpenAt) doorStats.push(`kapı en son ${histSummary.lastOpenAt} açıldı`);
    if (histSummary.lastCloseAt) doorStats.push(`en son ${histSummary.lastCloseAt} kapandı`);
    doorStats.push(`bugün kayıtlı açılma sayısı: ${histSummary.todayOpenCount}`);
    lines.push(`- Kapı geçmişi: ${doorStats.join(', ')}`);
    if (histSummary.recentLines.length > 0) {
      lines.push(`- Son olaylar:\n  ${histSummary.recentLines.slice(0, 8).join('\n  ')}`);
    }
  }

  lines.push(
    '- Kullanılabilir kontroller: soğutucu/dondurucu sıcaklığı ayarlama, hızlı soğutma/dondurma aç/kapat, tatil modu aç/kapat, iç ışık parlaklığı (düşük/orta/yüksek), gece ışığı aç/kapat, kademeli aydınlatma aç/kapat, kapı alarmı aç/kapat/ton (1-4), ses aç/kapat, enerji tasarruf seviyesi (1-2), kendi kendini test etme.'
  );

  return {
    ok: true,
    summary: lines.join('\n'),
    data: {
      health: snapshot.health?.state ?? 'UNKNOWN',
      historyCount: history.length,
    },
  };
}

type Operation = {
  cmd: FridgeCommand;
  matches: (s: RefrigeratorSnapshot) => boolean;
  success: string;
  skipVerify?: boolean;
};
const fail = (summary: string): SmartHomeControlResult => ({ ok: false, summary });
function operation(
  req: SmartHomeControlRequest,
  snapshot: RefrigeratorSnapshot
): Operation | SmartHomeControlResult {
  if (req.action === 'set_temperature') {
    const target = req.zone === 'freezer' ? 'freezer' : 'cooler';
    const label = target === 'freezer' ? 'Dondurucu' : 'Soğutucu';
    const cap = 'thermostatCoolingSetpoint';
    const section = snapshot.components[target];
    const settings = section?.[cap];
    if (unavailable(snapshot, target, cap) || settings?.coolingSetpoint?.unit !== 'C') {
      return fail(label + ' için Celsius ayarına erişilemiyor.');
    }
    const range = settings?.coolingSetpointRange?.value as
      | { minimum?: number; maximum?: number; step?: number }
      | undefined;
    const custom = section?.['custom.thermostatSetpointControl'];
    const min = range?.minimum ?? custom?.minimumSetpoint?.value;
    const max = range?.maximum ?? custom?.maximumSetpoint?.value;
    const step = range?.step ?? 1;
    if (
      typeof min !== 'number' ||
      typeof max !== 'number' ||
      min > max ||
      typeof step !== 'number' ||
      !(step > 0)
    )
      return fail(label + ' ayar sınırları alınamadı.');
    const t = req.temperature;
    if (
      typeof t !== 'number' ||
      !Number.isFinite(t) ||
      t < min ||
      t > max ||
      !Number.isInteger((t - min) / step)
    )
      return fail(
        label + ' için ' + min + ' ile ' + max + ' derece arasında geçerli bir değer söyle.'
      );
    return {
      cmd: { component: target, capability: cap, command: 'setCoolingSetpoint', arguments: [t] },
      matches: (s) => s.components[target]?.[cap]?.coolingSetpoint?.value === t,
      success: label + ' ayarı ' + t + ' derece.',
    };
  }

  if (req.action === 'set_vacation_mode') {
    const cap = 'samsungce.fridgeVacationMode';
    if (unavailable(snapshot, 'main', cap)) {
      return fail('Bu buzdolabında tatil modu desteklenmiyor.');
    }
    const nextMode = req.enabled === false ? 'off' : 'on';
    return {
      cmd: { component: 'main', capability: cap, command: 'setVacationMode', arguments: [nextMode] },
      matches: (s) => s.components.main?.[cap]?.vacationMode?.value === nextMode,
      success: `Buzdolabı tatil modu ${nextMode === 'on' ? 'açıldı' : 'kapatıldı'}.`,
    };
  }

  if (req.action === 'set_light') {
    const cap = 'samsungce.fridgeInteriorLighting';
    if (unavailable(snapshot, 'main', cap)) {
      return fail('Bu buzdolabında aydınlatma kontrolü desteklenmiyor.');
    }
    const setting = req.lightSetting ?? (req.lightLevel ? 'interior' : 'night');
    if (setting === 'night') {
      if (req.lightLevel) {
        const lvl = req.lightLevel;
        return {
          cmd: {
            component: 'main',
            capability: cap,
            command: 'setNightLightBrightnessLevel',
            arguments: [lvl],
          },
          matches: (s) => s.components.main?.[cap]?.nightLightBrightnessLevel?.value === lvl,
          success: `Buzdolabı gece ışığı parlaklığı ${brightnessLabelTr(lvl)} seviyeye alındı.`,
        };
      }
      const nextVal = req.enabled === false ? 'off' : 'on';
      return {
        cmd: { component: 'main', capability: cap, command: 'setNightLight', arguments: [nextVal] },
        matches: (s) => s.components.main?.[cap]?.nightLight?.value === nextVal,
        success: `Buzdolabı gece ışığı ${nextVal === 'on' ? 'açıldı' : 'kapatıldı'}.`,
      };
    }
    if (setting === 'gradual') {
      const nextVal = req.enabled === false ? 'off' : 'on';
      return {
        cmd: {
          component: 'main',
          capability: cap,
          command: 'setBrightenGradually',
          arguments: [nextVal],
        },
        matches: (s) => s.components.main?.[cap]?.brightenGradually?.value === nextVal,
        success: `Buzdolabı kademeli aydınlatması ${nextVal === 'on' ? 'açıldı' : 'kapatıldı'}.`,
      };
    }
    if (req.lightLevel) {
      const lvl = req.lightLevel;
      return {
        cmd: {
          component: 'main',
          capability: cap,
          command: 'setBrightnessLevel',
          arguments: [lvl],
        },
        matches: (s) => s.components.main?.[cap]?.brightnessLevel?.value === lvl,
        success: `Buzdolabı iç ışık parlaklığı ${brightnessLabelTr(lvl)} seviyeye alındı.`,
      };
    }
    const nextVal = req.enabled === false ? 'off' : 'on';
    return {
      cmd: {
        component: 'main',
        capability: cap,
        command: 'setInteriorLighting',
        arguments: [nextVal],
      },
      matches: (s) => s.components.main?.[cap]?.interiorLighting?.value === nextVal,
      success: `Buzdolabı iç aydınlatması ${nextVal === 'on' ? 'açıldı' : 'kapatıldı'}.`,
    };
  }

  if (req.action === 'set_door_alarm') {
    const cap = 'samsungce.doorAlarm';
    if (unavailable(snapshot, 'main', cap)) {
      return fail('Bu buzdolabında kapı alarmı kontrolü desteklenmiyor.');
    }
    if (typeof req.alarmSound === 'number') {
      const supported = snapshot.components.main?.[cap]?.supportedAlarmSounds?.value;
      const valid = Array.isArray(supported)
        ? supported.includes(req.alarmSound)
        : Number.isInteger(req.alarmSound) && req.alarmSound >= 1 && req.alarmSound <= 4;
      if (!valid) {
        return fail('Kapı alarm tonu 1 ile 4 arasında olmalıdır.');
      }
      return {
        cmd: {
          component: 'main',
          capability: cap,
          command: 'setAlarmSound',
          arguments: [req.alarmSound],
        },
        matches: (s) => s.components.main?.[cap]?.alarmSound?.value === req.alarmSound,
        success: `Buzdolabı kapı alarm tonu ${req.alarmSound} olarak ayarlandı.`,
      };
    }
    const enable = req.enabled !== false;
    return {
      cmd: {
        component: 'main',
        capability: cap,
        command: enable ? 'on' : 'off',
        arguments: [],
      },
      matches: () => false,
      success: `Buzdolabı kapı alarmı ${enable ? 'açıldı' : 'kapatıldı'}.`,
      skipVerify: true,
    };
  }

  if (req.action === 'set_sound') {
    const cap = 'samsungce.audioVolumeLevel';
    if (unavailable(snapshot, 'main', cap)) {
      return fail('Bu buzdolabında ses ayarı desteklenmiyor.');
    }
    const level = req.enabled === false ? 0 : 1;
    return {
      cmd: { component: 'main', capability: cap, command: 'setVolumeLevel', arguments: [level] },
      matches: (s) => s.components.main?.[cap]?.volumeLevel?.value === level,
      success: `Buzdolabının bip sesi ${level > 0 ? 'açıldı' : 'kapatıldı'}.`,
    };
  }

  if (req.action === 'set_energy_saving') {
    const cap = 'custom.energyType';
    if (unavailable(snapshot, 'main', cap)) {
      return fail('Bu buzdolabında enerji tasarruf seviyesi ayarı desteklenmiyor.');
    }
    const lvl = req.energyLevel ?? (req.enabled === false ? 1 : 2);
    const supported = snapshot.components.main?.[cap]?.supportedEnergySavingLevels?.value;
    if (Array.isArray(supported) && !supported.includes(lvl)) {
      return fail(`Desteklenen enerji tasarruf seviyeleri: ${supported.join(', ')}.`);
    }
    return {
      cmd: {
        component: 'main',
        capability: cap,
        command: 'setEnergySavingLevel',
        arguments: [lvl],
      },
      matches: (s) => s.components.main?.[cap]?.energySavingLevel?.value === lvl,
      success: `Buzdolabı enerji tasarruf seviyesi ${lvl} olarak ayarlandı.`,
    };
  }

  if (req.action === 'self_check') {
    const cap = 'samsungce.selfCheck';
    if (unavailable(snapshot, 'main', cap)) {
      return fail('Bu buzdolabında kendi kendini test etme özelliği desteklenmiyor.');
    }
    return {
      cmd: { component: 'main', capability: cap, command: 'startSelfCheck', arguments: [] },
      matches: () => false,
      success: 'Buzdolabının kendi kendine sağlık testi başlatıldı.',
      skipVerify: true,
    };
  }

  const cool = req.action === 'rapid_cool_on' || req.action === 'rapid_cool_off';
  if (!cool && req.action !== 'rapid_freeze_on' && req.action !== 'rapid_freeze_off')
    return fail('Bu buzdolabı komutu desteklenmiyor.');
  const enable = req.action === 'rapid_cool_on' || req.action === 'rapid_freeze_on';
  const cap = cool ? 'samsungce.powerCool' : 'samsungce.powerFreeze';
  const desc = cool ? 'hızlı soğutma' : 'hızlı dondurma';
  if (rapidState(snapshot, cool) === undefined)
    return fail('Bu cihazda ' + desc + ' durumu okunamadı.');
  let cmd: FridgeCommand;
  if (
    !unavailable(snapshot, 'main', cap) &&
    typeof snapshot.components.main?.[cap]?.activated?.value === 'boolean'
  ) {
    cmd = {
      component: 'main',
      capability: cap,
      command: enable ? 'activate' : 'deactivate',
      arguments: [],
    };
  } else if (!unavailable(snapshot, 'main', 'refrigeration')) {
    cmd = {
      component: 'main',
      capability: 'refrigeration',
      command: cool ? 'setRapidCooling' : 'setRapidFreezing',
      arguments: [enable ? 'on' : 'off'],
    };
  } else return fail('Bu cihaz ' + desc + ' komutunu desteklemiyor.');
  return {
    cmd,
    matches: (s) => rapidState(s, cool) === enable,
    success: 'Buzdolabında ' + desc + (enable ? ' açıldı.' : ' kapatıldı.'),
  };
}

export async function controlRefrigerator(
  req: SmartHomeControlRequest,
  read: () => Promise<RefrigeratorSnapshot>,
  send: (cmd: FridgeCommand) => Promise<void>,
  options?: {
    readonly readHistory?: (limit?: number) => Promise<readonly SmartThingsHistoryEvent[]>;
    readonly nowMs?: number;
  }
): Promise<SmartHomeControlResult> {
  const before = await read();
  const isReadAction =
    req.action === 'status' ||
    req.action === 'inspect' ||
    req.action === 'history' ||
    req.action === 'maintenance';
  if (before.health?.state !== 'ONLINE') {
    const offline = before.health?.state === 'OFFLINE';
    const summary = offline
      ? 'Samsung buzdolabı çevrimdışı.'
      : 'Buzdolabının canlı bağlantısı doğrulanamadı.';
    if (!isReadAction) return fail(summary + ' Komut gönderilmedi.');
    if (req.action === 'history' && options?.readHistory) {
      const history = await options.readHistory(25).catch(() => []);
      if (history.length > 0) {
        const histSummary = summarizeDoorHistory(history, options.nowMs ?? Date.now());
        return {
          ok: true,
          summary: `${summary} Kayıtlı son olaylar:\n${histSummary.recentLines.join('\n')}`,
        };
      }
    }
    return { ok: offline, summary };
  }
  if (req.action === 'status') return describe(before);
  if (req.action === 'inspect' || req.action === 'history' || req.action === 'maintenance') {
    const history = options?.readHistory ? await options.readHistory(25).catch(() => []) : [];
    return inspectRefrigerator(before, history, options?.nowMs ?? Date.now());
  }
  const op = operation(req, before);
  if ('ok' in op) return op;
  if (!op.skipVerify && op.matches(before)) {
    return { ok: true, summary: 'Buzdolabı zaten istediğin ayarda.' };
  }
  // Bir kez gönder, tekrar yazmadan cihazın güncel durumunu kontrol et.
  try {
    await send(op.cmd);
    if (op.skipVerify) {
      return { ok: true, summary: op.success };
    }
    for (const pause of [0, 1200]) {
      if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
      const after = await read();
      if (after.health?.state !== 'ONLINE') break;
      if (op.matches(after)) return { ok: true, summary: op.success };
    }
  } catch {
    return fail('Samsung komutunun sonucu doğrulanamadı. SmartThings üzerinden kontrol et.');
  }
  return fail('Buzdolabından değişiklik onayı gelmedi. Komutu tekrarlamadım.');
}
