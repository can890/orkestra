import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SmartHomeControlRequest, SmartHomeControlResult } from './smart-home-control';

type Attribute = { value?: unknown; unit?: string; timestamp?: string };
type Capability = Record<string, Attribute>;
type Component = Record<string, Capability>;
export type RefrigeratorSnapshot = {
  health?: { state?: string; lastUpdatedDate?: string };
  components: Record<string, Component>;
};
export type FridgeCommand = {
  component: 'main' | 'cooler' | 'freezer';
  capability:
    | 'samsungce.powerCool'
    | 'samsungce.powerFreeze'
    | 'refrigeration'
    | 'thermostatCoolingSetpoint';
  command:
    | 'activate'
    | 'deactivate'
    | 'setRapidCooling'
    | 'setRapidFreezing'
    | 'setCoolingSetpoint';
  arguments: (number | 'on' | 'off')[];
};
export interface SmartThingsPort {
  devices(): Promise<Record<string, unknown>[]>;
  read(id: string): Promise<RefrigeratorSnapshot>;
  send(id: string, command: FridgeCommand): Promise<void>;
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
    async send(id, cmd) {
      // Yalnızca aşağıdaki sabit komutlar ve doğrulanmış sayısal ayarlar kabul edilir.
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
  return parts.length
    ? { ok: true, summary: parts.join('. ') + '.' }
    : { ok: false, summary: 'Buzdolabı bağlı ama sensör bilgileri alınamadı.' };
}

type Operation = {
  cmd: FridgeCommand;
  matches: (s: RefrigeratorSnapshot) => boolean;
  success: string;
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
  send: (cmd: FridgeCommand) => Promise<void>
): Promise<SmartHomeControlResult> {
  const before = await read();
  if (before.health?.state !== 'ONLINE') {
    const offline = before.health?.state === 'OFFLINE';
    const summary = offline
      ? 'Samsung buzdolabı çevrimdışı.'
      : 'Buzdolabının canlı bağlantısı doğrulanamadı.';
    if (req.action !== 'status') return fail(summary + ' Komut gönderilmedi.');
    return { ok: offline, summary };
  }
  if (req.action === 'status') return describe(before);
  const op = operation(req, before);
  if ('ok' in op) return op;
  if (op.matches(before)) return { ok: true, summary: 'Buzdolabı zaten istediğin ayarda.' };
  // Bir kez gönder, tekrar yazmadan cihazın güncel durumunu kontrol et.
  try {
    await send(op.cmd);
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
