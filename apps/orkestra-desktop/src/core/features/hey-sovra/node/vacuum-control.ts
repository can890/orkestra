import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { lookup as dnsLookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import type { Logger } from '@orkestra/shared/logger';

import { formatTurkishDateTime } from './smart-home-history';

export type VacuumControlAction =
  | 'start'
  | 'pause'
  | 'stop'
  | 'dock'
  | 'status'
  | 'battery'
  | 'set_fan'
  | 'set_mop'
  | 'locate'
  | 'inspect'
  | 'consumables'
  | 'history'
  | 'rooms'
  | 'clean_room'
  | 'set_volume'
  | 'set_repeat'
  | 'set_mop_route'
  | 'set_dnd';

export type VacuumFanLevel = 'quiet' | 'standard' | 'strong' | 'turbo';
export type VacuumMopMode = 'sweep' | 'mop' | 'sweep_and_mop';
export type VacuumWaterLevel = 'low' | 'medium' | 'high';
export type VacuumMopRoute = 's' | 'y';

export const VACUUM_CONTROL_ACTIONS: ReadonlySet<VacuumControlAction> = new Set([
  'start',
  'pause',
  'stop',
  'dock',
  'status',
  'battery',
  'set_fan',
  'set_mop',
  'locate',
  'inspect',
  'consumables',
  'history',
  'rooms',
  'clean_room',
  'set_volume',
  'set_repeat',
  'set_mop_route',
  'set_dnd',
]);

export type VacuumControlRequest = {
  readonly action: VacuumControlAction;
  readonly fanLevel?: VacuumFanLevel;
  readonly mopMode?: VacuumMopMode;
  readonly waterLevel?: VacuumWaterLevel;
  readonly volume?: number;
  readonly enabled?: boolean;
  readonly mopRoute?: VacuumMopRoute;
  readonly roomName?: string;
  readonly roomId?: number;
  readonly dndStartHour?: number;
  readonly dndStartMinute?: number;
  readonly dndEndHour?: number;
  readonly dndEndMinute?: number;
};

export type VacuumControlResult = {
  readonly ok: boolean;
  readonly summary: string;
  readonly data?: Record<string, unknown>;
};

export type VacuumMiotValueEntry = {
  readonly value: number;
  readonly description: string;
};

export type VacuumMiotPropRef = {
  readonly siid: number;
  readonly piid: number;
  readonly valueList?: readonly VacuumMiotValueEntry[];
};

export type VacuumMiotActionRef = {
  readonly siid: number;
  readonly aiid: number;
};

export type VacuumMiotSpec = {
  readonly model: string;
  readonly urn?: string;
  readonly fetchedAt: number;
  readonly status?: VacuumMiotPropRef;
  readonly battery?: VacuumMiotPropRef;
  readonly fanLevel?: VacuumMiotPropRef;
  readonly sweepMopType?: VacuumMiotPropRef;
  readonly waterLevel?: VacuumMiotPropRef;
  readonly startSweep?: VacuumMiotActionRef;
  readonly stopSweeping?: VacuumMiotActionRef;
  readonly pauseSweeping?: VacuumMiotActionRef;
  readonly startCharge?: VacuumMiotActionRef;
  readonly locate?: VacuumMiotActionRef;
  readonly alarmProp?: VacuumMiotPropRef;
  readonly volume?: VacuumMiotPropRef;
  readonly fault?: VacuumMiotPropRef;
  readonly repeatState?: VacuumMiotPropRef;
  readonly doorState?: VacuumMiotPropRef;
  readonly clothState?: VacuumMiotPropRef;
  readonly mopRoute?: VacuumMiotPropRef;
  readonly sideBrushLife?: VacuumMiotPropRef;
  readonly sideBrushHours?: VacuumMiotPropRef;
  readonly mainBrushLife?: VacuumMiotPropRef;
  readonly mainBrushHours?: VacuumMiotPropRef;
  readonly hypaLife?: VacuumMiotPropRef;
  readonly hypaHours?: VacuumMiotPropRef;
  readonly mopLife?: VacuumMiotPropRef;
  readonly mopHours?: VacuumMiotPropRef;
  readonly cleaningTime?: VacuumMiotPropRef;
  readonly cleaningArea?: VacuumMiotPropRef;
  readonly curMapId?: VacuumMiotPropRef;
  readonly dndEnable?: VacuumMiotPropRef;
  readonly dndStartHour?: VacuumMiotPropRef;
  readonly dndStartMinute?: VacuumMiotPropRef;
  readonly dndEndHour?: VacuumMiotPropRef;
  readonly dndEndMinute?: VacuumMiotPropRef;
  readonly setDnd?: VacuumMiotActionRef;
  readonly getMapList?: VacuumMiotActionRef;
  readonly getMapRoomList?: VacuumMiotActionRef;
  readonly startRoomSweep?: VacuumMiotActionRef;
  readonly setRoomClean?: VacuumMiotActionRef;
  readonly orderCount?: VacuumMiotPropRef;
};

export type VacuumProtocol = 'miot' | 'miio-legacy';

export type VacuumStoredConfig = {
  readonly version: 1;
  readonly name: string;
  readonly model: string;
  readonly did: string;
  readonly token: string;
  readonly localIp: string;
  readonly mac?: string;
  readonly hostname?: string;
  readonly server?: string;
  readonly protocol?: VacuumProtocol;
  readonly miotSpec?: VacuumMiotSpec;
  readonly updatedAt: number;
};

export type VacuumDiscoveredCloudDevice = {
  readonly did: string;
  readonly name: string;
  readonly model: string;
  readonly localIp: string;
  readonly mac?: string;
  readonly server: string;
  readonly isVacuum: boolean;
  readonly token: string;
};

export type VacuumPublicDeviceSummary = {
  readonly did: string;
  readonly name: string;
  readonly model: string;
  readonly localIp: string;
  readonly mac?: string;
  readonly server?: string;
  readonly isVacuum: boolean;
};

export type VacuumLanCandidate = {
  readonly ip: string;
  readonly did: string;
  readonly hostname?: string;
  readonly mac?: string;
};

export type VacuumConfigSummary = {
  readonly configured: boolean;
  readonly name?: string;
  readonly model?: string;
  readonly did?: string;
  readonly localIp?: string;
  readonly mac?: string;
  readonly hostname?: string;
  readonly protocol?: VacuumProtocol;
  readonly tokenPreview?: string;
  readonly supportsMop?: boolean;
  readonly supportsFan?: boolean;
  readonly lanCandidate?: VacuumLanCandidate | null;
};

export type VacuumQrStartResult =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly qrDataUrl: string;
      readonly loginUrl: string;
      readonly expiresAt: number;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type VacuumQrPollResult = {
  readonly status: 'waiting' | 'fetching_devices' | 'completed' | 'expired' | 'error';
  readonly error?: string;
  readonly devices?: readonly VacuumPublicDeviceSummary[];
  readonly selected?: VacuumConfigSummary;
};

export type MiioHandshakeResult = {
  readonly ip: string;
  readonly deviceId: number;
  readonly stamp: number;
};

export type MiioTransport = {
  handshake(ip: string, timeoutMs?: number): Promise<MiioHandshakeResult | null>;
  sendCommand(
    ip: string,
    tokenHex: string,
    method: string,
    params: unknown,
    options?: { readonly timeoutMs?: number; readonly retries?: number }
  ): Promise<unknown>;
  discoverLan?(timeoutMs?: number): Promise<readonly VacuumLanCandidate[]>;
};

export type VacuumXiaomiCloudAuth = {
  readonly userId: string;
  readonly ssecurity: string;
  readonly serviceToken: string;
  readonly agent: string;
};

export type VacuumControllerDeps = {
  readonly storePath?: string;
  readonly fetchFn?: typeof fetch;
  readonly transport?: MiioTransport;
  readonly dnsLookupFn?: (hostname: string) => Promise<string | null>;
  readonly readArpTable?: () => Promise<string>;
  readonly getXiaomiCloudAuth?: () => Promise<VacuumXiaomiCloudAuth | undefined>;
  readonly now?: () => number;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
};

const DEFAULT_VACUUM_STORE_PATH = () => join(homedir(), '.sovra', 'vacuum.json');
const MIIO_PORT = 54321;
const MIIO_HELLO_PACKET = Buffer.from(
  '21310020ffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  'hex'
);
const XIAOMI_CLOUD_SERVERS = ['de', 'ru', 'sg', 'cn', 'us', 'i2', 'in', 'tw'] as const;
const MIOT_SPEC_INSTANCES_URL = 'https://miot-spec.org/miot-spec-v2/instances?status=all';
const MIOT_SPEC_INSTANCE_URL = 'https://miot-spec.org/miot-spec-v2/instance?type=';

const VACUUM_MODEL_RE = /vacuum|robot|cleaner|sweep|mop|rockrobo|roborock|dreame|viomi|ijai|mijia/i;

function md5(buf: Buffer): Buffer {
  return createHash('md5').update(buf).digest();
}

/**
 * Node 24 OpenSSL 3 ortamında legacy RC4 kısıtına takılmadan Xiaomi Cloud API
 * şifrelemesi için saf RC4 (ilk 1024 baytı atlayan drop-1024) uygular.
 */
export function rc4Drop1024(key: Buffer, input: Buffer): Buffer {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 0xff;
    const tmp = s[i]!;
    s[i] = s[j]!;
    s[j] = tmp;
  }
  let i = 0;
  j = 0;
  for (let k = 0; k < 1024; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]!) & 0xff;
    const tmp = s[i]!;
    s[i] = s[j]!;
    s[j] = tmp;
  }
  const out = Buffer.allocUnsafe(input.length);
  for (let k = 0; k < input.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]!) & 0xff;
    const tmp = s[i]!;
    s[i] = s[j]!;
    s[j] = tmp;
    out[k] = input[k]! ^ s[(s[i]! + s[j]!) & 0xff]!;
  }
  return out;
}

/** `miio` 16 baytlık token'dan AES-128-CBC anahtarı ve IV türetir. */
export function deriveMiioAesKeyIv(tokenHex: string): { key: Buffer; iv: Buffer; token: Buffer } {
  const clean = tokenHex.trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(clean)) {
    throw new Error('Geçersiz Xiaomi cihaz token biçimi (32 hex karakter olmalı).');
  }
  const token = Buffer.from(clean, 'hex');
  const key = md5(token);
  const iv = md5(Buffer.concat([key, token]));
  return { key, iv, token };
}

/** `miio` UDP 54321 şifreli komut paketini oluşturur. */
export function buildMiioPacket(
  deviceId: number,
  stamp: number,
  tokenHex: string,
  payloadJson: string
): Buffer {
  const { key, iv, token } = deriveMiioAesKeyIv(tokenHex);
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(payloadJson, 'utf8')), cipher.final()]);

  const totalLength = 32 + encrypted.length;
  const header = Buffer.alloc(32);
  header.writeUInt16BE(0x2131, 0);
  header.writeUInt16BE(totalLength, 2);
  header.writeUInt32BE(0, 4);
  header.writeUInt32BE(deviceId >>> 0, 8);
  header.writeUInt32BE(stamp >>> 0, 12);

  const checksum = md5(Buffer.concat([header.subarray(0, 16), token, encrypted]));
  checksum.copy(header, 16);
  return Buffer.concat([header, encrypted]);
}

/** `miio` UDP 54321 yanıt paketini çözer ve JSON gövdesini döndürür. */
export function parseMiioPacket(packet: Buffer, tokenHex: string): unknown {
  if (packet.length < 32 || packet.readUInt16BE(0) !== 0x2131) {
    throw new Error('Geçersiz miio yanıt paketi.');
  }
  const encrypted = packet.subarray(32);
  if (encrypted.length === 0) return null;
  const { key, iv } = deriveMiioAesKeyIv(tokenHex);
  const decipher = createDecipheriv('aes-128-cbc', key, iv);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  const text = decrypted.toString('utf8').replace(/\0+$/g, '').trim();
  if (!text) return null;
  return JSON.parse(text) as unknown;
}

function normalizeMacHex(raw: string): string | null {
  const parts = raw.trim().toLowerCase().split(/[:-]/);
  if (parts.length !== 6) return null;
  const bytes: string[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,2}$/.test(part)) return null;
    bytes.push(part.padStart(2, '0'));
  }
  return bytes.join(':');
}

function parseArpByMac(arpOutput: string, targetMac: string): string | null {
  const wanted = normalizeMacHex(targetMac);
  if (!wanted) return null;
  for (const line of arpOutput.split(/\r?\n/)) {
    const m = /\((\d{1,3}(?:\.\d{1,3}){3})\)\s+at\s+([0-9a-fA-F:]{7,17})/.exec(line);
    if (!m?.[1] || !m[2]) continue;
    if (normalizeMacHex(m[2]) === wanted) return m[1];
  }
  return null;
}

function parseArpByIp(arpOutput: string, ip: string): { hostname?: string; mac?: string } {
  for (const line of arpOutput.split(/\r?\n/)) {
    const m = /^(\S+)\s+\((\d{1,3}(?:\.\d{1,3}){3})\)\s+at\s+([0-9a-fA-F:]{7,17})/.exec(line.trim());
    if (!m?.[2] || m[2] !== ip) continue;
    const hostname = m[1] && m[1] !== '?' ? m[1] : undefined;
    const mac = m[3] ? (normalizeMacHex(m[3]) ?? undefined) : undefined;
    return { ...(hostname ? { hostname } : {}), ...(mac ? { mac } : {}) };
  }
  return {};
}

function defaultReadArpTable(): Promise<string> {
  return new Promise((resolve) => {
    execFile('arp', ['-a'], { timeout: 2_500 }, (_err, stdout) => {
      resolve(String(stdout ?? ''));
    });
  });
}

async function defaultDnsLookup(hostname: string): Promise<string | null> {
  try {
    const res = await dnsLookup(hostname, { family: 4 });
    return res.address || null;
  } catch {
    return null;
  }
}

function getLocalIpv4Subnets(): readonly string[] {
  const subnets = new Set<string>();
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(entry.address);
      if (m?.[1]) subnets.add(m[1]);
    }
  }
  return [...subnets];
}

let globalMiioSeqId = Math.floor(Math.random() * 1000) + 1;

function nextMiioId(): number {
  globalMiioSeqId = (globalMiioSeqId % 65_000) + 1;
  return globalMiioSeqId;
}

/** Gerçek yerel ağ UDP 54321 `miio` taşıyıcısı. */
export function createUdpMiioTransport(): MiioTransport {
  const handshake = (ip: string, timeoutMs = 1_500): Promise<MiioHandshakeResult | null> =>
    new Promise((resolve) => {
      const socket = createSocket('udp4');
      let settled = false;
      const finish = (value: MiioHandshakeResult | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          // Zaten kapalı olabilir.
        }
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref();

      socket.on('error', () => finish(null));
      socket.on('message', (msg) => {
        if (msg.length >= 32 && msg.readUInt16BE(0) === 0x2131) {
          finish({
            ip,
            deviceId: msg.readUInt32BE(8),
            stamp: msg.readUInt32BE(12),
          });
        }
      });
      socket.send(MIIO_HELLO_PACKET, MIIO_PORT, ip, (err) => {
        if (err) finish(null);
      });
    });

  const sendOnce = (
    ip: string,
    tokenHex: string,
    method: string,
    params: unknown,
    timeoutMs: number
  ): Promise<unknown> =>
    new Promise((resolve, reject) => {
      void handshake(ip, Math.min(timeoutMs, 1_500)).then((hs) => {
        if (!hs) {
          reject(new Error(`Süpürge (${ip}) yerel ağda yanıt vermedi.`));
          return;
        }
        const id = nextMiioId();
        const payload = JSON.stringify({ id, method, params });
        let packet: Buffer;
        try {
          packet = buildMiioPacket(hs.deviceId, hs.stamp + 1, tokenHex, payload);
        } catch (err) {
          reject(err instanceof Error ? err : new Error('Paket oluşturulamadı.'));
          return;
        }

        const socket = createSocket('udp4');
        let settled = false;
        const finishOk = (value: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            socket.close();
          } catch {
            // Yoksay.
          }
          resolve(value);
        };
        const finishErr = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            socket.close();
          } catch {
            // Yoksay.
          }
          reject(err);
        };

        const timer = setTimeout(
          () => finishErr(new Error(`Süpürge komut yanıtı zaman aşımına uğradı (${method}).`)),
          timeoutMs
        );
        timer.unref();

        socket.on('error', (err) => finishErr(err));
        socket.on('message', (msg) => {
          try {
            const parsed = parseMiioPacket(msg, tokenHex) as Record<string, unknown> | null;
            if (!parsed) return;
            if (typeof parsed.id === 'number' && parsed.id !== id) return;
            if (parsed.error && typeof parsed.error === 'object') {
              const errObj = parsed.error as { code?: number; message?: string };
              const err = new Error(
                `miio hata (${errObj.code ?? '?'}): ${errObj.message ?? 'bilinmeyen hata'}`
              ) as Error & { miioCode?: number };
              err.miioCode = errObj.code;
              finishErr(err);
              return;
            }
            finishOk(parsed.result);
          } catch (err) {
            finishErr(err instanceof Error ? err : new Error('Süpürge yanıtı çözülemedi.'));
          }
        });

        socket.send(packet, MIIO_PORT, ip, (err) => {
          if (err) finishErr(err);
        });
      });
    });

  const sendCommand: MiioTransport['sendCommand'] = async (ip, tokenHex, method, params, options) => {
    const timeoutMs = options?.timeoutMs ?? 3_500;
    const retries = options?.retries ?? 1;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await sendOnce(ip, tokenHex, method, params, timeoutMs);
      } catch (err) {
        lastErr = err;
        const code = (err as { miioCode?: number })?.miioCode;
        // Protokol/yöntem hatalarını tekrar denemek anlamsız.
        if (typeof code === 'number') throw err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Süpürge komutu başarısız oldu.');
  };

  const discoverLan = async (timeoutMs = 1_800): Promise<readonly VacuumLanCandidate[]> => {
    const found = new Map<string, { ip: string; did: string }>();
    await new Promise<void>((resolve) => {
      const socket = createSocket('udp4');
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          // Yoksay.
        }
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref();

      socket.on('error', () => done());
      socket.on('message', (msg, rinfo) => {
        if (msg.length >= 32 && msg.readUInt16BE(0) === 0x2131) {
          const did = String(msg.readUInt32BE(8));
          if (!found.has(rinfo.address)) {
            found.set(rinfo.address, { ip: rinfo.address, did });
          }
        }
      });

      socket.bind(0, () => {
        try {
          socket.setBroadcast(true);
        } catch {
          // Bazı arayüzlerde broadcast kapalı olabilir.
        }
        try {
          socket.send(MIIO_HELLO_PACKET, MIIO_PORT, '255.255.255.255');
        } catch {
          // Yoksay.
        }
        const subnets = getLocalIpv4Subnets();
        for (const prefix of subnets.slice(0, 2)) {
          try {
            socket.send(MIIO_HELLO_PACKET, MIIO_PORT, `${prefix}.255`);
          } catch {
            // Yoksay.
          }
          for (let last = 1; last <= 254; last++) {
            try {
              socket.send(MIIO_HELLO_PACKET, MIIO_PORT, `${prefix}.${last}`);
            } catch {
              // Yoksay.
            }
          }
        }
      });
    });

    if (found.size === 0) return [];
    const arpOutput = await defaultReadArpTable().catch(() => '');
    return [...found.values()].map((entry) => {
      const meta = parseArpByIp(arpOutput, entry.ip);
      return {
        ip: entry.ip,
        did: entry.did,
        ...(meta.hostname ? { hostname: meta.hostname } : {}),
        ...(meta.mac ? { mac: meta.mac } : {}),
      };
    });
  };

  return { handshake, sendCommand, discoverLan };
}

/* -------------------------------------------------------------------------- */
/*  MIoT-Spec v2 Çözümleyici                                                  */
/* -------------------------------------------------------------------------- */

type RawMiotValueEntry = { value?: unknown; description?: unknown };
type RawMiotProperty = {
  iid?: unknown;
  type?: unknown;
  description?: unknown;
  access?: unknown;
  'value-list'?: unknown;
};
type RawMiotAction = {
  iid?: unknown;
  type?: unknown;
  description?: unknown;
};
type RawMiotService = {
  iid?: unknown;
  type?: unknown;
  description?: unknown;
  properties?: unknown;
  actions?: unknown;
};

function parseValueList(raw: unknown): readonly VacuumMiotValueEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list: VacuumMiotValueEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as RawMiotValueEntry;
    if (typeof entry.value === 'number' && typeof entry.description === 'string') {
      list.push({ value: entry.value, description: entry.description });
    }
  }
  return list.length > 0 ? list : undefined;
}

function extractUrnName(urn: string): string {
  const parts = urn.toLowerCase().split(':');
  return parts[3] ?? urn.toLowerCase();
}

/** Resmi MIoT-Spec v2 JSON belgesinden süpürge özellik ve eylem kimliklerini çıkarır. */
export function parseMiotVacuumSpecJson(
  model: string,
  specJson: Record<string, unknown>,
  urn?: string,
  nowMs = Date.now()
): VacuumMiotSpec | null {
  const services = Array.isArray(specJson.services) ? (specJson.services as RawMiotService[]) : [];
  if (services.length === 0) return null;

  let status: VacuumMiotPropRef | undefined;
  let battery: VacuumMiotPropRef | undefined;
  let fanLevel: VacuumMiotPropRef | undefined;
  let fanScore = -1;
  let sweepMopType: VacuumMiotPropRef | undefined;
  let waterLevel: VacuumMiotPropRef | undefined;
  let startSweep: VacuumMiotActionRef | undefined;
  let stopSweeping: VacuumMiotActionRef | undefined;
  let pauseSweeping: VacuumMiotActionRef | undefined;
  let startCharge: VacuumMiotActionRef | undefined;
  let locate: VacuumMiotActionRef | undefined;
  let alarmProp: VacuumMiotPropRef | undefined;
  let volume: VacuumMiotPropRef | undefined;
  let fault: VacuumMiotPropRef | undefined;
  let repeatState: VacuumMiotPropRef | undefined;
  let doorState: VacuumMiotPropRef | undefined;
  let clothState: VacuumMiotPropRef | undefined;
  let mopRoute: VacuumMiotPropRef | undefined;
  let sideBrushLife: VacuumMiotPropRef | undefined;
  let sideBrushHours: VacuumMiotPropRef | undefined;
  let mainBrushLife: VacuumMiotPropRef | undefined;
  let mainBrushHours: VacuumMiotPropRef | undefined;
  let hypaLife: VacuumMiotPropRef | undefined;
  let hypaHours: VacuumMiotPropRef | undefined;
  let mopLife: VacuumMiotPropRef | undefined;
  let mopHours: VacuumMiotPropRef | undefined;
  let cleaningTime: VacuumMiotPropRef | undefined;
  let cleaningArea: VacuumMiotPropRef | undefined;
  let curMapId: VacuumMiotPropRef | undefined;
  let dndEnable: VacuumMiotPropRef | undefined;
  let dndStartHour: VacuumMiotPropRef | undefined;
  let dndStartMinute: VacuumMiotPropRef | undefined;
  let dndEndHour: VacuumMiotPropRef | undefined;
  let dndEndMinute: VacuumMiotPropRef | undefined;
  let setDnd: VacuumMiotActionRef | undefined;
  let getMapList: VacuumMiotActionRef | undefined;
  let getMapRoomList: VacuumMiotActionRef | undefined;
  let startRoomSweep: VacuumMiotActionRef | undefined;
  let setRoomClean: VacuumMiotActionRef | undefined;
  let orderCount: VacuumMiotPropRef | undefined;

  for (const svc of services) {
    if (typeof svc.iid !== 'number' || typeof svc.type !== 'string') continue;
    const siid = svc.iid;
    const svcName = extractUrnName(svc.type);
    const isVacuumSvc = svcName === 'vacuum' || svcName === 'robot-cleaner';
    const isBatterySvc = svcName === 'battery';
    const isIdentifySvc = svcName === 'identify';

    const props = Array.isArray(svc.properties) ? (svc.properties as RawMiotProperty[]) : [];
    for (const prop of props) {
      if (typeof prop.iid !== 'number' || typeof prop.type !== 'string') continue;
      const piid = prop.iid;
      const propName = extractUrnName(prop.type);
      const desc = typeof prop.description === 'string' ? prop.description.toLowerCase() : '';
      const valueList = parseValueList(prop['value-list']);
      const access = Array.isArray(prop.access) ? (prop.access as string[]) : [];
      const writable = access.includes('write');
      const ref: VacuumMiotPropRef = {
        siid,
        piid,
        ...(valueList ? { valueList } : {}),
      };

      if (isVacuumSvc && propName === 'status' && !status) {
        status = ref;
      }
      if (isVacuumSvc && propName === 'fault' && !fault) {
        fault = ref;
      }
      if ((isBatterySvc || propName === 'battery-level') && propName === 'battery-level' && !battery) {
        battery = ref;
      }
      if (svcName === 'alarm' && propName === 'alarm' && !alarmProp) {
        alarmProp = ref;
      }
      if ((svcName === 'alarm' || svcName === 'speaker') && propName === 'volume' && !volume) {
        volume = ref;
      }
      if (propName === 'repeat-state' && !repeatState) repeatState = ref;
      if (propName === 'door-state' && !doorState) doorState = ref;
      if (propName === 'cloth-state' && !clothState) clothState = ref;
      if (propName === 'mop-route' && !mopRoute) mopRoute = ref;
      if ((propName === 'side-brush-life' || (svcName === 'brush-cleaner' && propName === 'brush-life-level')) && !sideBrushLife) {
        sideBrushLife = ref;
      }
      if (propName === 'side-brush-hours' && !sideBrushHours) sideBrushHours = ref;
      if (propName === 'main-brush-life' && !mainBrushLife) mainBrushLife = ref;
      if (propName === 'main-brush-hours' && !mainBrushHours) mainBrushHours = ref;
      if ((propName === 'hypa-life' || propName === 'filter-life-level') && !hypaLife) hypaLife = ref;
      if ((propName === 'hypa-hours' || propName === 'filter-left-time') && !hypaHours) hypaHours = ref;
      if (propName === 'mop-life' && !mopLife) mopLife = ref;
      if (propName === 'mop-hours' && !mopHours) mopHours = ref;
      if ((propName === 'cleaning-time' || propName === 'clean-time') && !cleaningTime) cleaningTime = ref;
      if ((propName === 'cleaning-area' || propName === 'clean-area') && !cleaningArea) cleaningArea = ref;
      if (propName === 'cur-map-id' && !curMapId) curMapId = ref;
      if (propName === 'dnd-enable' && !dndEnable) dndEnable = ref;
      if (propName === 'dnd-start-hour' && !dndStartHour) dndStartHour = ref;
      if (propName === 'dnd-start-minute' && !dndStartMinute) dndStartMinute = ref;
      if (propName === 'dnd-end-hour' && !dndEndHour) dndEndHour = ref;
      if (propName === 'dnd-end-minute' && !dndEndMinute) dndEndMinute = ref;
      if (propName === 'all-enable-count' && !orderCount) orderCount = ref;

      // Emiş gücü / fan seviyesi
      if (writable) {
        const looksLikeFanValues = Boolean(
          valueList?.some((v) =>
            /silent|quiet|standard|basic|normal|medium|strong|turbo|max|high|low/i.test(v.description)
          )
        );
        let score = -1;
        if (propName === 'fan-level' || propName === 'suction-level' || propName === 'suction-state') {
          score = isVacuumSvc ? 100 : 85;
        } else if (propName === 'mode' && isVacuumSvc && looksLikeFanValues) {
          score = 80;
        } else if (
          (desc.includes('suction') || desc.includes('fan level') || desc.includes('vacuum power')) &&
          looksLikeFanValues
        ) {
          score = 70;
        }
        if (score > fanScore) {
          fanScore = score;
          fanLevel = ref;
        }

        // Süpür / paspas / karma temizlik tipi
        if (
          !sweepMopType &&
          (propName === 'sweep-mop-type' ||
            propName === 'sweep-type' ||
            propName === 'cleaning-mode' ||
            propName === 'work-mode' ||
            (valueList &&
              valueList.some((v) => /mop/i.test(v.description)) &&
              valueList.some((v) => /sweep|vacuum/i.test(v.description))))
        ) {
          sweepMopType = ref;
        }

        // Paspas su seviyesi
        if (
          !waterLevel &&
          (propName === 'water-level' ||
            propName === 'water-state' ||
            propName === 'mop-water-output' ||
            propName === 'water-grade' ||
            desc.includes('water level') ||
            desc.includes('water output'))
        ) {
          waterLevel = ref;
        }
      }
    }

    const actions = Array.isArray(svc.actions) ? (svc.actions as RawMiotAction[]) : [];
    for (const act of actions) {
      if (typeof act.iid !== 'number' || typeof act.type !== 'string') continue;
      const aiid = act.iid;
      const actName = extractUrnName(act.type);
      const desc = typeof act.description === 'string' ? act.description.toLowerCase() : '';

      if (isVacuumSvc && (actName === 'start-sweep' || actName === 'start-clean') && !startSweep) {
        startSweep = { siid, aiid };
      } else if (!startSweep && actName === 'start-sweep') {
        startSweep = { siid, aiid };
      }

      if (isVacuumSvc && (actName === 'stop-sweeping' || actName === 'stop-clean') && !stopSweeping) {
        stopSweeping = { siid, aiid };
      } else if (!stopSweeping && actName === 'stop-sweeping') {
        stopSweeping = { siid, aiid };
      }

      if ((actName === 'pause-sweeping' || actName === 'pause' || desc === 'pause') && !pauseSweeping) {
        pauseSweeping = { siid, aiid };
      }

      if (
        (isBatterySvc || isVacuumSvc || actName === 'start-charge') &&
        (actName === 'start-charge' || actName === 'return-charge' || actName === 'go-charge') &&
        !startCharge
      ) {
        startCharge = { siid, aiid };
      }

      if (
        !locate &&
        ((isIdentifySvc && actName === 'identify') ||
          actName === 'find' ||
          actName === 'locate-robot' ||
          actName === 'seek' ||
          desc.includes('locate') ||
          desc.includes('find robot'))
      ) {
        locate = { siid, aiid };
      }
      if (actName === 'set-notdisturb' && !setDnd) setDnd = { siid, aiid };
      if (actName === 'get-map-list' && !getMapList) getMapList = { siid, aiid };
      if (actName === 'get-map-room-list' && !getMapRoomList) getMapRoomList = { siid, aiid };
      if (actName === 'start-room-sweep' && !startRoomSweep) startRoomSweep = { siid, aiid };
      if (actName === 'set-room-clean' && !setRoomClean) setRoomClean = { siid, aiid };
    }
  }

  if (!startSweep && !stopSweeping && !startCharge && !status && !battery) {
    return null;
  }

  return {
    model,
    ...(urn ? { urn } : {}),
    fetchedAt: nowMs,
    ...(status ? { status } : {}),
    ...(battery ? { battery } : {}),
    ...(fanLevel ? { fanLevel } : {}),
    ...(sweepMopType ? { sweepMopType } : {}),
    ...(waterLevel ? { waterLevel } : {}),
    ...(startSweep ? { startSweep } : {}),
    ...(stopSweeping ? { stopSweeping } : {}),
    ...(pauseSweeping ? { pauseSweeping } : {}),
    ...(startCharge ? { startCharge } : {}),
    ...(locate ? { locate } : {}),
    ...(alarmProp ? { alarmProp } : {}),
    ...(volume ? { volume } : {}),
    ...(fault ? { fault } : {}),
    ...(repeatState ? { repeatState } : {}),
    ...(doorState ? { doorState } : {}),
    ...(clothState ? { clothState } : {}),
    ...(mopRoute ? { mopRoute } : {}),
    ...(sideBrushLife ? { sideBrushLife } : {}),
    ...(sideBrushHours ? { sideBrushHours } : {}),
    ...(mainBrushLife ? { mainBrushLife } : {}),
    ...(mainBrushHours ? { mainBrushHours } : {}),
    ...(hypaLife ? { hypaLife } : {}),
    ...(hypaHours ? { hypaHours } : {}),
    ...(mopLife ? { mopLife } : {}),
    ...(mopHours ? { mopHours } : {}),
    ...(cleaningTime ? { cleaningTime } : {}),
    ...(cleaningArea ? { cleaningArea } : {}),
    ...(curMapId ? { curMapId } : {}),
    ...(dndEnable ? { dndEnable } : {}),
    ...(dndStartHour ? { dndStartHour } : {}),
    ...(dndStartMinute ? { dndStartMinute } : {}),
    ...(dndEndHour ? { dndEndHour } : {}),
    ...(dndEndMinute ? { dndEndMinute } : {}),
    ...(setDnd ? { setDnd } : {}),
    ...(getMapList ? { getMapList } : {}),
    ...(getMapRoomList ? { getMapRoomList } : {}),
    ...(startRoomSweep ? { startRoomSweep } : {}),
    ...(setRoomClean ? { setRoomClean } : {}),
    ...(orderCount ? { orderCount } : {}),
  };
}

/**
 * Daha önce kaydedilmiş `vacuum.json` şemasında eksik kalan genişletilmiş
 * `szkj.vacuum.fc01eu` (Xiaomi S10T 2) sensör/eylem referanslarını tamamlar.
 */
export function enrichKnownVacuumSpec(spec: VacuumMiotSpec): VacuumMiotSpec {
  if (spec.model !== 'szkj.vacuum.fc01eu') return spec;
  return {
    ...spec,
    fault: spec.fault ?? { siid: 2, piid: 2 },
    alarmProp: spec.alarmProp ?? { siid: 4, piid: 1, valueList: [{ value: 1, description: 'Play' }] },
    volume: spec.volume ?? { siid: 4, piid: 2 },
    repeatState: spec.repeatState ?? { siid: 7, piid: 1 },
    doorState: spec.doorState ?? {
      siid: 7,
      piid: 3,
      valueList: [
        { value: 0, description: 'Empty' },
        { value: 1, description: 'Dust Box' },
        { value: 2, description: 'Water Box' },
        { value: 3, description: 'Two-in-One Box' },
      ],
    },
    clothState: spec.clothState ?? {
      siid: 7,
      piid: 4,
      valueList: [
        { value: 0, description: 'Empty' },
        { value: 1, description: 'On' },
      ],
    },
    mopRoute: spec.mopRoute ?? {
      siid: 7,
      piid: 7,
      valueList: [
        { value: 0, description: 'S' },
        { value: 1, description: 'Y' },
      ],
    },
    sideBrushLife: spec.sideBrushLife ?? { siid: 7, piid: 8 },
    sideBrushHours: spec.sideBrushHours ?? { siid: 7, piid: 9 },
    mainBrushLife: spec.mainBrushLife ?? { siid: 7, piid: 10 },
    mainBrushHours: spec.mainBrushHours ?? { siid: 7, piid: 11 },
    hypaLife: spec.hypaLife ?? { siid: 7, piid: 12 },
    hypaHours: spec.hypaHours ?? { siid: 7, piid: 13 },
    mopLife: spec.mopLife ?? { siid: 7, piid: 14 },
    mopHours: spec.mopHours ?? { siid: 7, piid: 15 },
    cleaningTime: spec.cleaningTime ?? { siid: 7, piid: 22 },
    cleaningArea: spec.cleaningArea ?? { siid: 7, piid: 23 },
    curMapId: spec.curMapId ?? { siid: 10, piid: 2 },
    dndEnable: spec.dndEnable ?? { siid: 12, piid: 1 },
    dndStartHour: spec.dndStartHour ?? { siid: 12, piid: 2 },
    dndStartMinute: spec.dndStartMinute ?? { siid: 12, piid: 3 },
    dndEndHour: spec.dndEndHour ?? { siid: 12, piid: 4 },
    dndEndMinute: spec.dndEndMinute ?? { siid: 12, piid: 5 },
    setDnd: spec.setDnd ?? { siid: 12, aiid: 1 },
    getMapList: spec.getMapList ?? { siid: 10, aiid: 1 },
    getMapRoomList: spec.getMapRoomList ?? { siid: 10, aiid: 13 },
    startRoomSweep: spec.startRoomSweep ?? { siid: 2, aiid: 6 },
    setRoomClean: spec.setRoomClean ?? { siid: 7, aiid: 3 },
    orderCount: spec.orderCount ?? { siid: 8, piid: 18 },
  };
}

/** `miot-spec.org` üzerinden herhangi bir Xiaomi modelinin ham MIoT-Spec v2 belgesini indirir. */
export async function fetchMiotSpecDocument(
  model: string,
  fetchFn: typeof fetch = fetch
): Promise<{ readonly urn: string; readonly specJson: Record<string, unknown> } | null> {
  const cleanModel = model.trim();
  if (!cleanModel) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    timer.unref();
    let urn: string | null = null;
    try {
      const res = await fetchFn(MIOT_SPEC_INSTANCES_URL, { signal: controller.signal });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        instances?: ReadonlyArray<{ model?: string; type?: string; status?: string; version?: number }>;
      };
      const matches = (body.instances ?? []).filter((inst) => inst.model === cleanModel && inst.type);
      if (matches.length === 0) return null;
      matches.sort((a, b) => {
        const relDiff = (b.status === 'released' ? 1 : 0) - (a.status === 'released' ? 1 : 0);
        if (relDiff !== 0) return relDiff;
        return (b.version ?? 0) - (a.version ?? 0);
      });
      urn = matches[0]?.type ?? null;
    } finally {
      clearTimeout(timer);
    }

    if (!urn) return null;

    const controller2 = new AbortController();
    const timer2 = setTimeout(() => controller2.abort(), 10_000);
    timer2.unref();
    try {
      const specRes = await fetchFn(`${MIOT_SPEC_INSTANCE_URL}${encodeURIComponent(urn)}`, {
        signal: controller2.signal,
      });
      if (!specRes.ok) return null;
      const specJson = (await specRes.json()) as Record<string, unknown>;
      return { urn, specJson };
    } finally {
      clearTimeout(timer2);
    }
  } catch {
    return null;
  }
}

/** `miot-spec.org` üzerinden modelin resmi MIoT şemasını indirip ayrıştırır. */
export async function fetchMiotSpecForModel(
  model: string,
  fetchFn: typeof fetch = fetch,
  nowMs = Date.now()
): Promise<VacuumMiotSpec | null> {
  const doc = await fetchMiotSpecDocument(model, fetchFn);
  if (!doc) return null;
  return parseMiotVacuumSpecJson(model.trim(), doc.specJson, doc.urn, nowMs);
}

/** Çevrimdışı ortamlar için standart Xiaomi MIoT-Spec v2 varsayılan şeması. */
export function buildDefaultMiotVacuumSpec(model: string, nowMs = Date.now()): VacuumMiotSpec {
  return {
    model,
    fetchedAt: nowMs,
    status: { siid: 2, piid: 1 },
    fanLevel: {
      siid: 2,
      piid: 4,
      valueList: [
        { value: 0, description: 'Silent' },
        { value: 1, description: 'Standard' },
        { value: 2, description: 'Strong' },
        { value: 3, description: 'Turbo' },
      ],
    },
    battery: { siid: 3, piid: 1 },
    startSweep: { siid: 2, aiid: 1 },
    stopSweeping: { siid: 2, aiid: 2 },
    startCharge: { siid: 3, aiid: 1 },
  };
}

/* -------------------------------------------------------------------------- */
/*  Türkçe Durum ve Mod Eşleştiricileri                                       */
/* -------------------------------------------------------------------------- */

function translateVacuumStatusDescription(rawDesc: string | undefined, numericCode?: number): string {
  const desc = (rawDesc ?? '').toLowerCase();
  if (/sweep|clean|mop|working|running/.test(desc)) return 'evi temizliyor';
  if (/go\s*charg|return|docking|back/.test(desc)) return 'şarja dönüyor';
  if (/charg|full/.test(desc)) return 'şarj oluyor';
  if (/pause/.test(desc)) return 'duraklatılmış';
  if (/sleep/.test(desc)) return 'uyku modunda';
  if (/idle|standby|ready|waiting/.test(desc)) return 'beklemede';
  if (/error|fault|stuck|trap/.test(desc)) return 'bir hata durumunda';
  if (/update|ota/.test(desc)) return 'güncelleme yapıyor';

  // Standart MIoT ve legacy Roborock sayısal durum kodları
  switch (numericCode) {
    case 1:
    case 2:
      return 'beklemede';
    case 3:
    case 5:
    case 11:
    case 17:
    case 18:
      return 'evi temizliyor';
    case 4:
    case 6:
    case 15:
      return 'şarja dönüyor';
    case 8:
      return 'şarj oluyor';
    case 10:
      return 'duraklatılmış';
    case 12:
      return 'bir hata durumunda';
    default:
      return 'hazır';
  }
}

export function resolveFanValueFromSpec(
  spec: VacuumMiotSpec,
  level: VacuumFanLevel
): { siid: number; piid: number; value: number; labelTr: string } | null {
  const prop = spec.fanLevel;
  if (!prop) return null;
  const labelMap: Record<VacuumFanLevel, string> = {
    quiet: 'sessiz',
    standard: 'standart',
    strong: 'güçlü',
    turbo: 'turbo',
  };
  const list = prop.valueList;
  if (!list || list.length === 0) {
    const fallbackMap: Record<VacuumFanLevel, number> = {
      quiet: 0,
      standard: 1,
      strong: 2,
      turbo: 3,
    };
    return { siid: prop.siid, piid: prop.piid, value: fallbackMap[level], labelTr: labelMap[level] };
  }

  const orderedPatterns: Record<VacuumFanLevel, readonly RegExp[]> = {
    quiet: [/silent|quiet|eco/i, /low|gentle/i],
    standard: [/standard|normal|balanced|basic/i, /medium|middle|auto/i],
    strong: [/strong|intense|power/i, /high/i, /medium|middle/i],
    turbo: [/turbo|max|super|ultra|extreme/i, /strong|high/i],
  };
  let matched: VacuumMiotValueEntry | undefined;
  for (const re of orderedPatterns[level]) {
    matched = list.find((item) => re.test(item.description));
    if (matched) break;
  }
  if (matched) {
    return { siid: prop.siid, piid: prop.piid, value: matched.value, labelTr: labelMap[level] };
  }

  // Sıralı değer listesinden pozisyonla eşle (en düşük → quiet, en yüksek → turbo)
  const sorted = [...list].sort((a, b) => a.value - b.value);
  const idxMap: Record<VacuumFanLevel, number> = {
    quiet: 0,
    standard: Math.min(1, sorted.length - 1),
    strong: Math.max(0, sorted.length - 2),
    turbo: sorted.length - 1,
  };
  const chosen = sorted[idxMap[level]] ?? sorted[0]!;
  return { siid: prop.siid, piid: prop.piid, value: chosen.value, labelTr: labelMap[level] };
}

export function resolveMopModeValueFromSpec(
  spec: VacuumMiotSpec,
  mode: VacuumMopMode
): { siid: number; piid: number; value: number; labelTr: string } | null {
  const prop = spec.sweepMopType;
  if (!prop) return null;
  const labelMap: Record<VacuumMopMode, string> = {
    sweep: 'yalnızca süpürme',
    mop: 'yalnızca paspas',
    sweep_and_mop: 'süpürme ve paspas',
  };
  const list = prop.valueList;
  if (!list || list.length === 0) {
    const fallback: Record<VacuumMopMode, number> = { sweep: 1, sweep_and_mop: 2, mop: 3 };
    return { siid: prop.siid, piid: prop.piid, value: fallback[mode], labelTr: labelMap[mode] };
  }

  let matched: VacuumMiotValueEntry | undefined;
  if (mode === 'sweep_and_mop') {
    matched = list.find((v) => /both|and|all|sweep.*mop|mop.*sweep/i.test(v.description));
  } else if (mode === 'mop') {
    matched = list.find((v) => /mop/i.test(v.description) && !/sweep|vacuum|both|and/i.test(v.description));
  } else {
    matched = list.find((v) => /sweep|vacuum/i.test(v.description) && !/mop|both|and/i.test(v.description));
  }
  if (!matched) return null;
  return { siid: prop.siid, piid: prop.piid, value: matched.value, labelTr: labelMap[mode] };
}

export function resolveWaterLevelValueFromSpec(
  spec: VacuumMiotSpec,
  level: VacuumWaterLevel
): { siid: number; piid: number; value: number; labelTr: string } | null {
  const prop = spec.waterLevel;
  if (!prop) return null;
  const labelMap: Record<VacuumWaterLevel, string> = {
    low: 'düşük',
    medium: 'orta',
    high: 'yüksek',
  };
  const list = prop.valueList;
  if (!list || list.length === 0) {
    const fallback: Record<VacuumWaterLevel, number> = { low: 1, medium: 2, high: 3 };
    return { siid: prop.siid, piid: prop.piid, value: fallback[level], labelTr: labelMap[level] };
  }
  const patterns: Record<VacuumWaterLevel, RegExp> = {
    low: /low|small|level\s*1|min/i,
    medium: /med|mid|normal|standard|level\s*2/i,
    high: /high|large|max|level\s*3/i,
  };
  const matched = list.find((v) => patterns[level].test(v.description));
  if (matched) {
    return { siid: prop.siid, piid: prop.piid, value: matched.value, labelTr: labelMap[level] };
  }
  const sorted = [...list].sort((a, b) => a.value - b.value);
  const idx = level === 'low' ? 0 : level === 'high' ? sorted.length - 1 : Math.floor(sorted.length / 2);
  const chosen = sorted[idx] ?? sorted[0]!;
  return { siid: prop.siid, piid: prop.piid, value: chosen.value, labelTr: labelMap[level] };
}

/* -------------------------------------------------------------------------- */
/*  Xiaomi Cloud QR Giriş ve Cihaz Keşfi (Sıfır Harici Bağımlılık)           */
/* -------------------------------------------------------------------------- */

export function stripXiaomiJsonPrefix(raw: string): Record<string, unknown> {
  const cleaned = raw.replace(/^&&&START&&&/, '').trim();
  return JSON.parse(cleaned) as Record<string, unknown>;
}

export function generateXiaomiAgent(): string {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const upper = 'ABCDE';
  let rnd = '';
  let id = '';
  for (let i = 0; i < 18; i++) rnd += letters[Math.floor(Math.random() * letters.length)];
  for (let i = 0; i < 13; i++) id += upper[Math.floor(Math.random() * upper.length)];
  return `${rnd}-${id} APP/com.xiaomi.mihome APPV/10.5.201`;
}

function generateXiaomiNonce(millis: number): string {
  const rand = randomBytes(8);
  const mins = Buffer.alloc(4);
  mins.writeUInt32BE(Math.floor(millis / 60_000) >>> 0, 0);
  return Buffer.concat([rand, mins]).toString('base64');
}

function computeSignedNonce(ssecurityB64: string, nonceB64: string): string {
  const hash = createHash('sha256')
    .update(Buffer.from(ssecurityB64, 'base64'))
    .update(Buffer.from(nonceB64, 'base64'))
    .digest();
  return hash.toString('base64');
}

function computeEncSignature(
  url: string,
  method: string,
  signedNonceB64: string,
  params: Record<string, string>
): string {
  const pathPart = (url.split('.com')[1] ?? '').replace('/app/', '/');
  const parts = [method.toUpperCase(), pathPart];
  for (const [k, v] of Object.entries(params)) {
    parts.push(`${k}=${v}`);
  }
  parts.push(signedNonceB64);
  return createHash('sha1').update(parts.join('&'), 'utf8').digest('base64');
}

function encryptXiaomiRc4(signedNonceB64: string, text: string): string {
  const key = Buffer.from(signedNonceB64, 'base64');
  return rc4Drop1024(key, Buffer.from(text, 'utf8')).toString('base64');
}

function decryptXiaomiRc4(signedNonceB64: string, b64Payload: string): string {
  const key = Buffer.from(signedNonceB64, 'base64');
  return rc4Drop1024(key, Buffer.from(b64Payload, 'base64')).toString('utf8');
}

export async function callXiaomiCloudEncrypted(
  fetchFn: typeof fetch,
  auth: { userId: string; ssecurity: string; serviceToken: string; agent: string },
  server: string,
  apiPath: string,
  dataObj: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const baseUrl = `https://${server === 'cn' ? '' : `${server}.`}api.io.mi.com/app`;
  const url = `${baseUrl}${apiPath}`;
  const nonce = generateXiaomiNonce(Date.now());
  const signedNonce = computeSignedNonce(auth.ssecurity, nonce);

  const params: Record<string, string> = {
    data: JSON.stringify(dataObj),
  };
  params.rc4_hash__ = computeEncSignature(url, 'POST', signedNonce, params);
  for (const k of Object.keys(params)) {
    params[k] = encryptXiaomiRc4(signedNonce, params[k]!);
  }
  params.signature = computeEncSignature(url, 'POST', signedNonce, params);
  params.ssecurity = auth.ssecurity;
  params._nonce = nonce;

  const qs = new URLSearchParams(params).toString();
  const cookieHeader = [
    `userId=${auth.userId}`,
    `yetAnotherServiceToken=${auth.serviceToken}`,
    `serviceToken=${auth.serviceToken}`,
    'locale=tr_TR',
    'timezone=GMT+03:00',
    'is_daylight=0',
    'dst_offset=0',
    'channel=MI_APP_STORE',
  ].join('; ');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  timer.unref();
  try {
    const res = await fetchFn(`${url}?${qs}`, {
      method: 'POST',
      headers: {
        'Accept-Encoding': 'identity',
        'User-Agent': auth.agent,
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-xiaomi-protocal-flag-cli': 'PROTOCAL-HTTP2',
        'MIOT-ENCRYPT-ALGORITHM': 'ENCRYPT-RC4',
        Cookie: cookieHeader,
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const rawText = await res.text();
    const decoded = decryptXiaomiRc4(signedNonce, rawText.trim());
    return JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function extractServiceTokenFromHeaders(headers: Headers): string | null {
  const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = typeof getSetCookie === 'function'
    ? getSetCookie.call(headers)
    : [headers.get('set-cookie') ?? ''];
  for (const cookie of setCookies) {
    const m = /(?:^|;\s*)serviceToken=([^;\s]+)/i.exec(cookie);
    if (m?.[1]) return m[1];
  }
  return null;
}

export async function fetchServiceTokenFromLocation(
  fetchFn: typeof fetch,
  locationUrl: string,
  agent: string
): Promise<string | null> {
  let current = locationUrl;
  for (let hop = 0; hop < 5; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    timer.unref();
    try {
      const res = await fetchFn(current, {
        headers: {
          'User-Agent': agent,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        redirect: 'manual',
        signal: controller.signal,
      });
      const token = extractServiceTokenFromHeaders(res.headers);
      if (token) return token;
      const nextLoc = res.headers.get('location');
      if (nextLoc && res.status >= 300 && res.status < 400) {
        current = new URL(nextLoc, current).toString();
        continue;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export async function discoverXiaomiCloudDevices(
  fetchFn: typeof fetch,
  auth: { userId: string; ssecurity: string; serviceToken: string; agent: string }
): Promise<readonly VacuumDiscoveredCloudDevice[]> {
  const collected = new Map<string, VacuumDiscoveredCloudDevice>();

  const parseDeviceEntry = (raw: Record<string, unknown>, server: string) => {
    const did = typeof raw.did === 'string' || typeof raw.did === 'number' ? String(raw.did).trim() : '';
    const token = typeof raw.token === 'string' ? raw.token.trim().toLowerCase() : '';
    const model = typeof raw.model === 'string' ? raw.model.trim() : '';
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : model || 'Xiaomi Cihaz';
    const localIp = typeof raw.localip === 'string' ? raw.localip.trim() : '';
    const mac = typeof raw.mac === 'string' ? (normalizeMacHex(raw.mac) ?? undefined) : undefined;
    if (!did || !/^[0-9a-f]{32}$/.test(token)) return;
    if (did.startsWith('blt.')) return; // Yalnızca BLE sensörler Wi-Fi süpürge değildir.
    const isVacuum = VACUUM_MODEL_RE.test(model) || VACUUM_MODEL_RE.test(name);
    const existing = collected.get(did);
    if (!existing || (!existing.localIp && localIp)) {
      collected.set(did, {
        did,
        name,
        model,
        localIp,
        ...(mac ? { mac } : {}),
        server,
        isVacuum,
        token,
      });
    }
  };

  await Promise.all(
    XIAOMI_CLOUD_SERVERS.map(async (server) => {
      try {
        const homes: Array<{ homeId: string; homeOwner: string }> = [];
        const homesResp = await callXiaomiCloudEncrypted(fetchFn, auth, server, '/v2/homeroom/gethome', {
          fg: true,
          fetch_share: true,
          fetch_share_dev: true,
          limit: 300,
          app_ver: 7,
        });
        const homeList = (homesResp?.result as { homelist?: unknown } | undefined)?.homelist;
        if (Array.isArray(homeList)) {
          for (const h of homeList) {
            if (h && typeof h === 'object' && 'id' in h) {
              homes.push({ homeId: String((h as { id: unknown }).id), homeOwner: auth.userId });
            }
          }
        }

        const devCntResp = await callXiaomiCloudEncrypted(fetchFn, auth, server, '/v2/user/get_device_cnt', {
          fetch_own: true,
          fetch_share: true,
        });
        const shareFamily = (
          devCntResp?.result as { share?: { share_family?: unknown } } | undefined
        )?.share?.share_family;
        if (Array.isArray(shareFamily)) {
          for (const sh of shareFamily) {
            if (sh && typeof sh === 'object') {
              const obj = sh as { home_id?: unknown; home_owner?: unknown };
              if (obj.home_id && obj.home_owner) {
                homes.push({ homeId: String(obj.home_id), homeOwner: String(obj.home_owner) });
              }
            }
          }
        }

        for (const home of homes) {
          const listResp = await callXiaomiCloudEncrypted(
            fetchFn,
            auth,
            server,
            '/v2/home/home_device_list',
            {
              home_owner: Number(home.homeOwner) || home.homeOwner,
              home_id: Number(home.homeId) || home.homeId,
              limit: 200,
              get_split_device: true,
              support_smart_home: true,
            }
          );
          const devInfo = (listResp?.result as { device_info?: unknown } | undefined)?.device_info;
          if (Array.isArray(devInfo)) {
            for (const d of devInfo) {
              if (d && typeof d === 'object') parseDeviceEntry(d as Record<string, unknown>, server);
            }
          }
        }

        // Eski veya ev odasına atanmamış cihazlar için doğrudan cihaz listesi yedeği
        const fallbackResp = await callXiaomiCloudEncrypted(fetchFn, auth, server, '/home/device_list', {
          getVirtualModel: false,
          getHuamiDevices: 0,
        });
        const fallbackList = (fallbackResp?.result as { list?: unknown } | undefined)?.list;
        if (Array.isArray(fallbackList)) {
          for (const d of fallbackList) {
            if (d && typeof d === 'object') parseDeviceEntry(d as Record<string, unknown>, server);
          }
        }
      } catch {
        // Bölge zaman aşımı diğer bölgeleri engellemez.
      }
    })
  );

  return [...collected.values()].sort((a, b) => Number(b.isVacuum) - Number(a.isVacuum));
}

/* -------------------------------------------------------------------------- */
/*  Ana Süpürge Denetleyicisi                                                 */
/* -------------------------------------------------------------------------- */

type QrPairingSession = {
  readonly id: string;
  readonly expiresAt: number;
  status: 'waiting' | 'fetching_devices' | 'completed' | 'expired' | 'error';
  error?: string;
  devices: readonly VacuumDiscoveredCloudDevice[];
  selected?: VacuumConfigSummary;
  aborted: boolean;
};

function maskToken(token: string): string {
  const clean = token.trim();
  if (clean.length < 8) return '****';
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`;
}

export class HeySovraVacuumController {
  private readonly storePath: string;
  private readonly fetchFn: typeof fetch;
  private readonly transport: MiioTransport;
  private readonly dnsLookupFn: (hostname: string) => Promise<string | null>;
  private readonly readArpTable: () => Promise<string>;
  private readonly getXiaomiCloudAuth?: () => Promise<VacuumXiaomiCloudAuth | undefined>;
  private readonly now: () => number;
  private readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
  private readonly qrSessions = new Map<string, QrPairingSession>();
  private cachedConfig: VacuumStoredConfig | null | undefined = undefined;
  private lastDiscoveredCloudDevices: readonly VacuumDiscoveredCloudDevice[] = [];

  constructor(deps: VacuumControllerDeps = {}) {
    this.storePath = deps.storePath ?? DEFAULT_VACUUM_STORE_PATH();
    this.fetchFn = deps.fetchFn ?? fetch;
    this.transport = deps.transport ?? createUdpMiioTransport();
    this.dnsLookupFn = deps.dnsLookupFn ?? defaultDnsLookup;
    this.readArpTable = deps.readArpTable ?? defaultReadArpTable;
    this.getXiaomiCloudAuth = deps.getXiaomiCloudAuth;
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger;
  }

  private async loadConfig(): Promise<VacuumStoredConfig | null> {
    if (this.cachedConfig) return this.cachedConfig;
    try {
      const raw = await readFile(this.storePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<VacuumStoredConfig>;
      if (parsed && typeof parsed.token === 'string' && typeof parsed.localIp === 'string') {
        this.cachedConfig = {
          version: 1,
          name: parsed.name?.trim() || 'Akıllı Süpürge',
          model: parsed.model?.trim() || '',
          did: parsed.did?.trim() || '',
          token: parsed.token.trim().toLowerCase(),
          localIp: parsed.localIp.trim(),
          ...(parsed.mac ? { mac: parsed.mac } : {}),
          ...(parsed.hostname ? { hostname: parsed.hostname } : {}),
          ...(parsed.server ? { server: parsed.server } : {}),
          ...(parsed.protocol ? { protocol: parsed.protocol } : {}),
          ...(parsed.miotSpec ? { miotSpec: parsed.miotSpec } : {}),
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : this.now(),
        };
        return this.cachedConfig;
      }
    } catch {
      // Henüz kayıtlı süpürge yok; null önbelleğe alınmaz ki dışarıdan yazılırsa hemen görülsün.
    }
    return null;
  }

  private async saveConfig(config: VacuumStoredConfig): Promise<void> {
    this.cachedConfig = config;
    await mkdir(dirname(this.storePath), { recursive: true, mode: 0o700 });
    await writeFile(this.storePath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  private toPublicSummary(
    config: VacuumStoredConfig | null,
    lanCandidate?: VacuumLanCandidate | null
  ): VacuumConfigSummary {
    if (!config) {
      return {
        configured: false,
        ...(lanCandidate !== undefined ? { lanCandidate } : {}),
      };
    }
    return {
      configured: true,
      name: config.name,
      model: config.model || undefined,
      did: config.did || undefined,
      localIp: config.localIp,
      mac: config.mac,
      hostname: config.hostname,
      protocol: config.protocol ?? 'miot',
      tokenPreview: maskToken(config.token),
      supportsFan: Boolean(config.miotSpec?.fanLevel || config.protocol === 'miio-legacy'),
      supportsMop: Boolean(config.miotSpec?.sweepMopType || config.miotSpec?.waterLevel),
      ...(lanCandidate !== undefined ? { lanCandidate } : {}),
    };
  }

  async getConfigSummary(options?: { readonly scanLan?: boolean }): Promise<VacuumConfigSummary> {
    const config = await this.loadConfig();
    let lanCandidate: VacuumLanCandidate | null | undefined = undefined;
    if (!config && options?.scanLan !== false && this.transport.discoverLan) {
      const candidates = await this.transport.discoverLan(1_200).catch(() => []);
      lanCandidate = candidates[0] ?? null;
    }
    return this.toPublicSummary(config, lanCandidate);
  }

  async clearConfig(): Promise<VacuumConfigSummary> {
    this.cachedConfig = null;
    await unlink(this.storePath).catch(() => {});
    return this.toPublicSummary(null, null);
  }

  async saveManualConfig(input: {
    readonly ip: string;
    readonly token: string;
    readonly name?: string;
    readonly model?: string;
  }): Promise<{ readonly ok: boolean; readonly error?: string; readonly config?: VacuumConfigSummary }> {
    const ip = input.ip.trim();
    const token = input.token.trim().toLowerCase();
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
      return { ok: false, error: 'Geçerli bir yerel IP adresi gir (ör. 192.168.1.136).' };
    }
    if (!/^[0-9a-f]{32}$/.test(token)) {
      return { ok: false, error: 'Token tam 32 karakterlik hex kod olmalıdır.' };
    }

    let did = '';
    let model = input.model?.trim() ?? '';

    const hs = await this.transport.handshake(ip, 2_000).catch(() => null);
    if (hs) {
      did = String(hs.deviceId);
    }

    const arpOutput = await this.readArpTable().catch(() => '');
    const arpMeta = parseArpByIp(arpOutput, ip);
    let mac = arpMeta.mac;
    const hostname = arpMeta.hostname;

    if (!model) {
      try {
        const info = (await this.transport.sendCommand(ip, token, 'miIO.info', [], {
          timeoutMs: 2_500,
          retries: 0,
        })) as Record<string, unknown> | null;
        if (info && typeof info.model === 'string') {
          model = info.model.trim();
        }
        if (info && typeof info.mac === 'string' && !mac) {
          mac = normalizeMacHex(info.mac) ?? undefined;
        }
      } catch {
        // Cihaz şu an uykudaysa yine de kaydet.
      }
    }

    const miotSpec = model
      ? ((await fetchMiotSpecForModel(model, this.fetchFn, this.now())) ??
        buildDefaultMiotVacuumSpec(model, this.now()))
      : buildDefaultMiotVacuumSpec('xiaomi.vacuum', this.now());

    const stored: VacuumStoredConfig = {
      version: 1,
      name: input.name?.trim() || 'Akıllı Süpürge',
      model,
      did,
      token,
      localIp: ip,
      ...(mac ? { mac } : {}),
      ...(hostname ? { hostname } : {}),
      protocol: /^rockrobo\.vacuum\.v1$|^roborock\.vacuum\.s5/i.test(model) ? 'miio-legacy' : 'miot',
      miotSpec,
      updatedAt: this.now(),
    };
    await this.saveConfig(stored);
    return { ok: true, config: this.toPublicSummary(stored) };
  }

  /** Xiaomi Cloud QR eşleştirme oturumu başlatır (parola gerekmez). */
  async startQrPairing(): Promise<VacuumQrStartResult> {
    // Önceki bekleyen oturumları kapat
    for (const prev of this.qrSessions.values()) {
      prev.aborted = true;
    }
    this.qrSessions.clear();

    const agent = generateXiaomiAgent();
    const loginParams = new URLSearchParams({
      _qrsize: '320',
      qs: '%3Fsid%3Dxiaomiio%26_json%3Dtrue',
      callback: 'https://sts.api.io.mi.com/sts',
      _hasLogo: 'false',
      sid: 'xiaomiio',
      serviceParam: '',
      _locale: 'tr_TR',
      _dc: String(this.now()),
    });

    try {
      const initRes = await this.fetchFn(
        `https://account.xiaomi.com/longPolling/loginUrl?${loginParams.toString()}`,
        { headers: { 'User-Agent': agent } }
      );
      if (!initRes.ok) {
        return { ok: false, error: 'Xiaomi QR giriş bağlantısı alınamadı.' };
      }
      const initJson = stripXiaomiJsonPrefix(await initRes.text());
      const qrUrl = typeof initJson.qr === 'string' ? initJson.qr : '';
      const loginUrl = typeof initJson.loginUrl === 'string' ? initJson.loginUrl : '';
      const lpUrl = typeof initJson.lp === 'string' ? initJson.lp : '';
      const timeoutSec = typeof initJson.timeout === 'number' && initJson.timeout > 30 ? initJson.timeout : 300;
      if (!qrUrl || !lpUrl) {
        return { ok: false, error: 'Xiaomi QR kodu üretilemedi, tekrar dene.' };
      }

      const qrImgRes = await this.fetchFn(qrUrl, { headers: { 'User-Agent': agent } });
      if (!qrImgRes.ok) {
        return { ok: false, error: 'QR görseli indirilemedi.' };
      }
      const imgBuf = Buffer.from(await qrImgRes.arrayBuffer());
      const mime = qrImgRes.headers.get('content-type') || 'image/png';
      const qrDataUrl = `data:${mime};base64,${imgBuf.toString('base64')}`;

      const sessionId = randomUUID();
      const expiresAt = this.now() + timeoutSec * 1_000;
      const session: QrPairingSession = {
        id: sessionId,
        expiresAt,
        status: 'waiting',
        devices: [],
        aborted: false,
      };
      this.qrSessions.set(sessionId, session);

      // Arka planda long-poll döngüsü (kullanıcı telefondan QR okutunca otomatik tamamlanır)
      void this.runQrLongPoll(session, lpUrl, agent);

      return {
        ok: true,
        sessionId,
        qrDataUrl,
        loginUrl,
        expiresAt,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Xiaomi bağlantısı başlatılamadı.',
      };
    }
  }

  private async runQrLongPoll(session: QrPairingSession, lpUrl: string, agent: string): Promise<void> {
    try {
      while (!session.aborted && this.now() < session.expiresAt) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        timer.unref();
        let res: Response | null = null;
        try {
          res = await this.fetchFn(lpUrl, {
            headers: { 'User-Agent': agent },
            signal: controller.signal,
          });
        } catch {
          // 12 sn long-poll zaman aşımı normaldir, yeniden dene.
          continue;
        } finally {
          clearTimeout(timer);
        }

        if (session.aborted) return;
        if (!res || res.status !== 200) {
          if (res && res.status >= 400 && res.status < 500) {
            session.status = 'expired';
            session.error = 'QR kodunun süresi doldu; yenisini oluştur.';
            return;
          }
          continue;
        }

        const body = stripXiaomiJsonPrefix(await res.text());
        const userId = body.userId !== undefined ? String(body.userId) : '';
        const ssecurity = typeof body.ssecurity === 'string' ? body.ssecurity : '';
        const location = typeof body.location === 'string' ? body.location : '';
        if (!userId || !ssecurity || !location) {
          session.status = 'error';
          session.error = 'Xiaomi giriş yanıtı eksik geldi, tekrar dene.';
          return;
        }

        session.status = 'fetching_devices';
        const serviceToken = await fetchServiceTokenFromLocation(this.fetchFn, location, agent);
        if (!serviceToken) {
          session.status = 'error';
          session.error = 'Xiaomi servis oturumu açılamadı, tekrar dene.';
          return;
        }

        const devices = await discoverXiaomiCloudDevices(this.fetchFn, {
          userId,
          ssecurity,
          serviceToken,
          agent,
        });
        session.devices = devices;
        this.lastDiscoveredCloudDevices = devices;

        if (devices.length === 0) {
          session.status = 'error';
          session.error = 'Xiaomi hesabında bağlı akıllı cihaz bulunamadı.';
          return;
        }

        // Yerel ağda görünen süpürgeyle eşleşen ya da ilk robot süpürgeyi otomatik seç
        const lanDevices = this.transport.discoverLan
          ? await this.transport.discoverLan(1_200).catch(() => [])
          : [];
        const lanDidSet = new Set(lanDevices.map((c) => c.did));
        const preferred =
          devices.find((d) => d.isVacuum && lanDidSet.has(d.did)) ??
          devices.find((d) => d.isVacuum) ??
          devices.find((d) => lanDidSet.has(d.did)) ??
          devices[0]!;

        const lanMatch = lanDevices.find((c) => c.did === preferred.did);
        const saved = await this.persistDiscoveredDevice(preferred, lanMatch);
        session.selected = saved;
        session.status = 'completed';
        return;
      }

      if (!session.aborted && session.status === 'waiting') {
        session.status = 'expired';
        session.error = 'QR kodunun süresi doldu.';
      }
    } catch (err) {
      if (!session.aborted) {
        session.status = 'error';
        session.error = err instanceof Error ? err.message : 'Eşleştirme sırasında hata oluştu.';
      }
    }
  }

  private async persistDiscoveredDevice(
    device: VacuumDiscoveredCloudDevice,
    lanMatch?: VacuumLanCandidate
  ): Promise<VacuumConfigSummary> {
    const ip = lanMatch?.ip || device.localIp;
    const arpOutput = ip ? await this.readArpTable().catch(() => '') : '';
    const arpMeta = ip ? parseArpByIp(arpOutput, ip) : {};
    const miotSpec =
      (await fetchMiotSpecForModel(device.model, this.fetchFn, this.now())) ??
      buildDefaultMiotVacuumSpec(device.model, this.now());

    const stored: VacuumStoredConfig = {
      version: 1,
      name: device.name,
      model: device.model,
      did: device.did,
      token: device.token,
      localIp: ip,
      ...(device.mac || lanMatch?.mac || arpMeta.mac
        ? { mac: device.mac || lanMatch?.mac || arpMeta.mac }
        : {}),
      ...(lanMatch?.hostname || arpMeta.hostname
        ? { hostname: lanMatch?.hostname || arpMeta.hostname }
        : {}),
      server: device.server,
      protocol: /^rockrobo\.vacuum\.v1$|^roborock\.vacuum\.s5/i.test(device.model)
        ? 'miio-legacy'
        : 'miot',
      miotSpec,
      updatedAt: this.now(),
    };
    await this.saveConfig(stored);
    return this.toPublicSummary(stored);
  }

  pollQrPairing(sessionId: string): VacuumQrPollResult {
    const session = this.qrSessions.get(sessionId);
    if (!session) {
      return { status: 'expired', error: 'Eşleştirme oturumu bulunamadı.' };
    }
    return {
      status: session.status,
      ...(session.error ? { error: session.error } : {}),
      ...(session.devices.length > 0
        ? {
            devices: session.devices.map((d) => ({
              did: d.did,
              name: d.name,
              model: d.model,
              localIp: d.localIp,
              ...(d.mac ? { mac: d.mac } : {}),
              server: d.server,
              isVacuum: d.isVacuum,
            })),
          }
        : {}),
      ...(session.selected ? { selected: session.selected } : {}),
    };
  }

  async selectDiscoveredDevice(
    did: string
  ): Promise<{ readonly ok: boolean; readonly error?: string; readonly config?: VacuumConfigSummary }> {
    const found = this.lastDiscoveredCloudDevices.find((d) => d.did === did);
    if (!found) {
      return { ok: false, error: 'Seçilen cihaz önbellekte bulunamadı; QR eşleştirmeyi yenile.' };
    }
    const config = await this.persistDiscoveredDevice(found);
    return { ok: true, config };
  }

  /**
   * Süpürgenin ev ağındaki güncel IP'sini çözer (DHCP değişimlerine karşı DNS, ARP ve LAN taraması destekli).
   */
  private async resolveReachableConfig(config: VacuumStoredConfig): Promise<VacuumStoredConfig | null> {
    if (config.localIp) {
      const hs = await this.transport.handshake(config.localIp, 1_200).catch(() => null);
      if (hs) {
        if (!config.did && hs.deviceId) {
          const updated: VacuumStoredConfig = { ...config, did: String(hs.deviceId), updatedAt: this.now() };
          await this.saveConfig(updated).catch(() => {});
          return updated;
        }
        return config;
      }
    }

    // 1. Yerel DNS adı (ör. rk3326_robot.hgw.local)
    if (config.hostname) {
      const dnsIp = await this.dnsLookupFn(config.hostname).catch(() => null);
      if (dnsIp && dnsIp !== config.localIp) {
        const hs = await this.transport.handshake(dnsIp, 1_200).catch(() => null);
        if (hs) {
          const updated: VacuumStoredConfig = { ...config, localIp: dnsIp, updatedAt: this.now() };
          await this.saveConfig(updated).catch(() => {});
          return updated;
        }
      }
    }

    // 2. ARP tablosundan MAC eşleştirme
    if (config.mac) {
      const arpOutput = await this.readArpTable().catch(() => '');
      const arpIp = parseArpByMac(arpOutput, config.mac);
      if (arpIp && arpIp !== config.localIp) {
        const hs = await this.transport.handshake(arpIp, 1_200).catch(() => null);
        if (hs) {
          const updated: VacuumStoredConfig = { ...config, localIp: arpIp, updatedAt: this.now() };
          await this.saveConfig(updated).catch(() => {});
          return updated;
        }
      }
    }

    // 3. Aktif UDP 54321 yerel ağ keşfi (did eşleştirme)
    if (this.transport.discoverLan) {
      const found = await this.transport.discoverLan(1_800).catch(() => []);
      const match =
        (config.did ? found.find((c) => c.did === config.did) : undefined) ??
        (config.mac ? found.find((c) => c.mac === config.mac) : undefined) ??
        (found.length === 1 ? found[0] : undefined);
      if (match?.ip) {
        const updated: VacuumStoredConfig = {
          ...config,
          localIp: match.ip,
          ...(match.mac && !config.mac ? { mac: match.mac } : {}),
          ...(match.hostname && !config.hostname ? { hostname: match.hostname } : {}),
          updatedAt: this.now(),
        };
        await this.saveConfig(updated).catch(() => {});
        return updated;
      }
    }

    return null;
  }

  private async ensureMiotSpec(config: VacuumStoredConfig): Promise<VacuumMiotSpec> {
    if (config.miotSpec) return enrichKnownVacuumSpec(config.miotSpec);
    let model = config.model;
    if (!model) {
      try {
        const info = (await this.transport.sendCommand(config.localIp, config.token, 'miIO.info', [], {
          timeoutMs: 2_500,
          retries: 0,
        })) as Record<string, unknown> | null;
        if (info && typeof info.model === 'string') {
          model = info.model.trim();
        }
      } catch {
        // Yoksay.
      }
    }
    const fetched = model
      ? await fetchMiotSpecForModel(model, this.fetchFn, this.now())
      : null;
    const spec = enrichKnownVacuumSpec(
      fetched ?? buildDefaultMiotVacuumSpec(model || 'xiaomi.vacuum', this.now())
    );
    const updated: VacuumStoredConfig = {
      ...config,
      ...(model ? { model } : {}),
      miotSpec: spec,
      updatedAt: this.now(),
    };
    await this.saveConfig(updated).catch(() => {});
    return spec;
  }

  private async fetchCloudCleaningHistory(config: VacuumStoredConfig): Promise<readonly string[]> {
    if (!this.getXiaomiCloudAuth || !config.did) return [];
    const auth = await this.getXiaomiCloudAuth().catch(() => undefined);
    if (!auth) return [];
    const server = config.server || 'in';
    const nowSec = Math.floor(this.now() / 1000);
    const twoWeeksAgo = nowSec - 14 * 86_400;
    const [timeResp, areaResp, statusResp] = await Promise.all([
      callXiaomiCloudEncrypted(this.fetchFn, auth, server, '/user/get_user_device_data', {
        did: config.did,
        type: 'prop',
        key: '7.22',
        time_start: twoWeeksAgo,
        time_end: nowSec,
        limit: 120,
      }).catch(() => null),
      callXiaomiCloudEncrypted(this.fetchFn, auth, server, '/user/get_user_device_data', {
        did: config.did,
        type: 'prop',
        key: '7.23',
        time_start: twoWeeksAgo,
        time_end: nowSec,
        limit: 120,
      }).catch(() => null),
      callXiaomiCloudEncrypted(this.fetchFn, auth, server, '/user/get_user_device_data', {
        did: config.did,
        type: 'prop',
        key: '2.1',
        time_start: twoWeeksAgo,
        time_end: nowSec,
        limit: 60,
      }).catch(() => null),
    ]);

    const parseNum = (val: unknown): number | null => {
      if (typeof val === 'number') return val;
      if (typeof val === 'string') {
        try {
          const arr = JSON.parse(val) as unknown;
          if (Array.isArray(arr) && typeof arr[0] === 'number') return arr[0];
        } catch {
          const n = Number(val);
          if (Number.isFinite(n)) return n;
        }
      }
      return null;
    };

    const rawTime = Array.isArray(timeResp?.result)
      ? (timeResp.result as Array<{ time?: number; value?: unknown }>)
      : [];
    const rawArea = Array.isArray(areaResp?.result)
      ? (areaResp.result as Array<{ time?: number; value?: unknown }>)
      : [];
    const rawStatus = Array.isArray(statusResp?.result)
      ? (statusResp.result as Array<{ time?: number; value?: unknown }>)
      : [];

    // Ardışık temizlik dakikalık kayıtlarını (boşluk > 20 dk ise yeni oturum) özetle
    const timePoints = rawTime
      .map((r) => ({ sec: Number(r.time ?? 0), mins: parseNum(r.value) }))
      .filter((p): p is { sec: number; mins: number } => p.sec > 0 && p.mins !== null && p.mins > 0)
      .sort((a, b) => b.sec - a.sec);

    const areaPoints = rawArea
      .map((r) => ({ sec: Number(r.time ?? 0), area: parseNum(r.value) }))
      .filter((p): p is { sec: number; area: number } => p.sec > 0 && p.area !== null && p.area >= 0);

    const sessions: Array<{ endSec: number; mins: number; area?: number }> = [];
    for (const pt of timePoints) {
      const existing = sessions.find((s) => Math.abs(s.endSec - pt.sec) <= 3_600);
      if (existing) {
        if (pt.mins > existing.mins) existing.mins = pt.mins;
        if (pt.sec > existing.endSec) existing.endSec = pt.sec;
      } else {
        sessions.push({ endSec: pt.sec, mins: pt.mins });
      }
    }
    for (const sess of sessions) {
      const nearAreas = areaPoints.filter((a) => Math.abs(a.sec - sess.endSec) <= 3_600);
      if (nearAreas.length > 0) {
        sess.area = Math.max(...nearAreas.map((a) => a.area));
      }
    }

    if (sessions.length > 0) {
      return sessions.slice(0, 8).map((s) => {
        const ts = formatTurkishDateTime(s.endSec * 1000, this.now());
        const areaStr = s.area !== undefined ? `, ${s.area} m²` : '';
        return `${ts}: ${s.mins} dakika temizlik${areaStr}`;
      });
    }

    // Yalnızca durum geçişleri varsa son durum değişikliklerini özetle
    return rawStatus.slice(0, 6).flatMap((r) => {
      const sec = Number(r.time ?? 0);
      const code = parseNum(r.value);
      if (sec <= 0 || code === null) return [];
      const ts = formatTurkishDateTime(sec * 1000, this.now());
      return [`${ts}: ${translateVacuumStatusDescription(undefined, code)}`];
    });
  }

  private async runLegacyAction(
    config: VacuumStoredConfig,
    request: VacuumControlRequest
  ): Promise<VacuumControlResult> {
    const send = (method: string, params: unknown = []) =>
      this.transport.sendCommand(config.localIp, config.token, method, params);

    switch (request.action) {
      case 'start':
        await send('app_start');
        return { ok: true, summary: 'Süpürgeyi başlattım, evi süpürüyor.' };
      case 'pause':
        await send('app_pause');
        return { ok: true, summary: 'Süpürgeyi duraklattım.' };
      case 'stop':
        await send('app_stop');
        return { ok: true, summary: 'Süpürgeyi durdurdum.' };
      case 'dock':
        await send('app_charge');
        return { ok: true, summary: 'Süpürgeyi şarja gönderdim.' };
      case 'locate':
        await send('find_me');
        return { ok: true, summary: 'Süpürgeden ses çıkardım.' };
      case 'status':
      case 'battery': {
        const raw = await send('get_status');
        const st = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | undefined;
        const battery = typeof st?.battery === 'number' ? Math.round(st.battery) : null;
        const stateCode = typeof st?.state === 'number' ? st.state : undefined;
        const stateTr = translateVacuumStatusDescription(undefined, stateCode);
        if (request.action === 'battery' && battery !== null) {
          return {
            ok: true,
            summary: `Süpürgenin şarjı yüzde ${battery}, şu an ${stateTr}.`,
            data: { battery, state: stateTr },
          };
        }
        const batPart = battery !== null ? `, pili yüzde ${battery}` : '';
        return {
          ok: true,
          summary: `Süpürge şu an ${stateTr}${batPart}.`,
          data: { battery, state: stateTr },
        };
      }
      case 'set_fan': {
        const level = request.fanLevel ?? 'standard';
        const powerMap: Record<VacuumFanLevel, number> = {
          quiet: 38,
          standard: 60,
          strong: 77,
          turbo: 90,
        };
        const labelMap: Record<VacuumFanLevel, string> = {
          quiet: 'sessiz',
          standard: 'standart',
          strong: 'güçlü',
          turbo: 'turbo',
        };
        await send('set_custom_mode', [powerMap[level]]);
        return { ok: true, summary: `Süpürgeyi ${labelMap[level]} moda aldım.` };
      }
      case 'set_mop':
        return {
          ok: false,
          summary: 'Bu süpürge modelinde uzaktan paspas ayarı desteklenmiyor.',
        };
      case 'inspect':
      case 'consumables':
      case 'history':
      case 'rooms':
      case 'clean_room':
      case 'set_volume':
      case 'set_repeat':
      case 'set_mop_route':
      case 'set_dnd': {
        if (request.action === 'inspect' || request.action === 'consumables') {
          const raw = await send('get_consumable').catch(() => null);
          const c = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | undefined;
          if (c && typeof c === 'object') {
            return {
              ok: true,
              summary: `Süpürge sarf malzeme özeti: ${JSON.stringify(c)}`,
              data: c,
            };
          }
          const st = await this.runLegacyAction(config, { action: 'status' });
          return st;
        }
        return {
          ok: false,
          summary: 'Bu süpürge özelliği eski protokolde desteklenmiyor.',
        };
      }
    }
  }

  private async runMiotAction(
    config: VacuumStoredConfig,
    spec: VacuumMiotSpec,
    request: VacuumControlRequest
  ): Promise<VacuumControlResult> {
    const did = config.did || 'vacuum';
    const callAction = (ref: VacuumMiotActionRef, inParams: unknown[] = []) =>
      this.transport.sendCommand(config.localIp, config.token, 'action', {
        did,
        siid: ref.siid,
        aiid: ref.aiid,
        in: inParams,
      });
    const setProp = (siid: number, piid: number, value: number | string | boolean) =>
      this.transport.sendCommand(config.localIp, config.token, 'set_properties', [
        { did, siid, piid, value },
      ]);
    const getPropsChunked = async (
      refs: ReadonlyArray<{ siid: number; piid: number }>
    ): Promise<Array<Record<string, unknown>>> => {
      const out: Array<Record<string, unknown>> = [];
      for (let i = 0; i < refs.length; i += 10) {
        const chunk = refs.slice(i, i + 10);
        try {
          const raw = await this.transport.sendCommand(
            config.localIp,
            config.token,
            'get_properties',
            chunk.map((r) => ({ did, siid: r.siid, piid: r.piid }))
          );
          if (Array.isArray(raw)) {
            out.push(...(raw as Array<Record<string, unknown>>));
          }
        } catch (err) {
          const code = (err as { miioCode?: number })?.miioCode;
          if (code === -32601 || code === -9999 || refs.length <= 2) {
            throw err;
          }
        }
      }
      return out;
    };
    const findPropVal = (
      list: readonly Record<string, unknown>[],
      ref?: VacuumMiotPropRef
    ): unknown => {
      if (!ref) return undefined;
      const item = list.find(
        (entry) => entry.siid === ref.siid && entry.piid === ref.piid && entry.code === 0
      );
      return item?.value;
    };

    const readMapsAndRooms = async (): Promise<{
      maps: Array<{ id: number; name: string; cur?: boolean }>;
      rooms: Array<{ id: number; name: string }>;
      curMapId?: number;
    }> => {
      const maps: Array<{ id: number; name: string; cur?: boolean }> = [];
      const rooms: Array<{ id: number; name: string }> = [];
      let curMapId: number | undefined;
      if (spec.curMapId) {
        const curRaw = await getPropsChunked([spec.curMapId]);
        const val = findPropVal(curRaw, spec.curMapId);
        if (typeof val === 'number' && val > 0) curMapId = val;
      }
      if (spec.getMapList) {
        const mRaw = (await callAction(spec.getMapList).catch(() => null)) as
          | { out?: Array<{ value?: unknown }> }
          | null;
        const jsonStr = mRaw?.out?.[0]?.value;
        if (typeof jsonStr === 'string') {
          try {
            const parsed = JSON.parse(jsonStr) as Array<{ id?: number; name?: string; cur?: boolean }>;
            for (const m of parsed) {
              if (typeof m.id === 'number') {
                maps.push({ id: m.id, name: m.name || `Harita ${m.id}`, cur: m.cur });
                if (m.cur && !curMapId) curMapId = m.id;
              }
            }
          } catch {
            // Yoksay.
          }
        }
      }
      if (!curMapId && maps.length > 0) {
        curMapId = maps[0]!.id;
      }
      if (spec.getMapRoomList && curMapId) {
        const rRaw = (await callAction(spec.getMapRoomList, [{ piid: 2, value: curMapId }]).catch(
          () => null
        )) as { out?: Array<{ value?: unknown }> } | null;
        const jsonStr = rRaw?.out?.[0]?.value;
        if (typeof jsonStr === 'string') {
          try {
            const parsed = JSON.parse(jsonStr) as Array<{ id?: number; name?: string }>;
            for (const r of parsed) {
              if (typeof r.id === 'number') {
                rooms.push({ id: r.id, name: r.name || `Oda ${r.id}` });
              }
            }
          } catch {
            // Yoksay.
          }
        }
      }
      return { maps, rooms, ...(curMapId ? { curMapId } : {}) };
    };

    switch (request.action) {
      case 'start': {
        const act = spec.startSweep ?? { siid: 2, aiid: 1 };
        await callAction(act);
        return { ok: true, summary: 'Süpürgeyi başlattım, evi süpürüyor.' };
      }
      case 'pause': {
        const act = spec.pauseSweeping ?? spec.stopSweeping ?? { siid: 2, aiid: 2 };
        await callAction(act);
        return { ok: true, summary: 'Süpürgeyi duraklattım.' };
      }
      case 'stop': {
        const act = spec.stopSweeping ?? spec.pauseSweeping ?? { siid: 2, aiid: 2 };
        await callAction(act);
        return { ok: true, summary: 'Süpürgeyi durdurdum.' };
      }
      case 'dock': {
        const act = spec.startCharge ?? { siid: 3, aiid: 1 };
        await callAction(act);
        return { ok: true, summary: 'Süpürgeyi şarja gönderdim.' };
      }
      case 'locate': {
        if (spec.locate) {
          await callAction(spec.locate);
          return { ok: true, summary: 'Süpürgeden ses çıkardım.' };
        }
        if (spec.alarmProp) {
          const playVal = spec.alarmProp.valueList?.[0]?.value ?? 1;
          await setProp(spec.alarmProp.siid, spec.alarmProp.piid, playVal);
          return { ok: true, summary: 'Süpürgeden ses çıkardım.' };
        }
        return { ok: false, summary: 'Bu süpürgede ses çıkarma komutu tanımlı değil.' };
      }
      case 'set_volume': {
        if (!spec.volume) {
          return { ok: false, summary: 'Bu süpürgede ses seviyesi ayarı desteklenmiyor.' };
        }
        const rawVol = request.volume;
        if (typeof rawVol !== 'number' || !Number.isFinite(rawVol)) {
          return { ok: false, summary: 'Ses seviyesi için 0 ile 10 arasında bir sayı söyle.' };
        }
        const clamped = Math.max(0, Math.min(10, Math.round(rawVol)));
        await setProp(spec.volume.siid, spec.volume.piid, clamped);
        return {
          ok: true,
          summary:
            clamped === 0
              ? 'Süpürgenin sesli uyarılarını sessize aldım.'
              : `Süpürgenin ses seviyesini ${clamped} olarak ayarladım.`,
        };
      }
      case 'set_repeat': {
        if (!spec.repeatState) {
          return { ok: false, summary: 'Bu süpürgede çift geçiş temizleme ayarı bulunamadı.' };
        }
        const enable = request.enabled !== false;
        await setProp(spec.repeatState.siid, spec.repeatState.piid, enable ? 1 : 0);
        return {
          ok: true,
          summary: `Süpürgede çift geçiş (2x) temizleme ${enable ? 'açıldı' : 'kapatıldı'}.`,
        };
      }
      case 'set_mop_route': {
        if (!spec.mopRoute) {
          return { ok: false, summary: 'Bu süpürgede paspas rotası ayarı bulunamadı.' };
        }
        const isY = request.mopRoute === 'y';
        const targetVal =
          spec.mopRoute.valueList?.find((v) =>
            isY ? /^y$/i.test(v.description) : /^s$/i.test(v.description)
          )?.value ?? (isY ? 1 : 0);
        await setProp(spec.mopRoute.siid, spec.mopRoute.piid, targetVal);
        return {
          ok: true,
          summary: `Süpürgenin paspas rotasını ${isY ? 'Y tipi (yoğun)' : 'S tipi (standart)'} olarak ayarladım.`,
        };
      }
      case 'set_dnd': {
        if (!spec.setDnd) {
          return { ok: false, summary: 'Bu süpürgede rahatsız etme (DND) ayarı desteklenmiyor.' };
        }
        const dndRefs = [
          spec.dndEnable,
          spec.dndStartHour,
          spec.dndStartMinute,
          spec.dndEndHour,
          spec.dndEndMinute,
        ].filter((r): r is VacuumMiotPropRef => Boolean(r));
        const current = dndRefs.length ? await getPropsChunked(dndRefs) : [];
        const enable = request.enabled !== false ? 1 : 0;
        const sh =
          typeof request.dndStartHour === 'number'
            ? Math.max(0, Math.min(23, Math.round(request.dndStartHour)))
            : Number(findPropVal(current, spec.dndStartHour) ?? 22);
        const sm =
          typeof request.dndStartMinute === 'number'
            ? Math.max(0, Math.min(59, Math.round(request.dndStartMinute)))
            : Number(findPropVal(current, spec.dndStartMinute) ?? 0);
        const eh =
          typeof request.dndEndHour === 'number'
            ? Math.max(0, Math.min(23, Math.round(request.dndEndHour)))
            : Number(findPropVal(current, spec.dndEndHour) ?? 8);
        const em =
          typeof request.dndEndMinute === 'number'
            ? Math.max(0, Math.min(59, Math.round(request.dndEndMinute)))
            : Number(findPropVal(current, spec.dndEndMinute) ?? 0);
        const tzOffsetSec = new Date().getTimezoneOffset() * 60;
        await callAction(spec.setDnd, [
          { piid: 1, value: enable },
          { piid: 2, value: sh },
          { piid: 3, value: sm },
          { piid: 4, value: eh },
          { piid: 5, value: em },
          { piid: 6, value: tzOffsetSec },
        ]);
        const fmt = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
        return {
          ok: true,
          summary: enable
            ? `Süpürgenin rahatsız etme modu ${fmt(sh, sm)}–${fmt(eh, em)} arasında açıldı.`
            : 'Süpürgenin rahatsız etme modu kapatıldı.',
        };
      }
      case 'rooms': {
        const { maps, rooms } = await readMapsAndRooms();
        const mapPart = maps.length
          ? `Haritalar: ${maps.map((m) => `${m.name}${m.cur ? ' (aktif)' : ''}`).join(', ')}.`
          : 'Kayıtlı harita bilgisi alınamadı.';
        const roomPart = rooms.length
          ? `Odalar: ${rooms.map((r) => `${r.name} (ID ${r.id})`).join(', ')}.`
          : 'Haritada kayıtlı ayrı oda bulunamadı.';
        return {
          ok: true,
          summary: `${mapPart} ${roomPart}`,
          data: { maps, rooms },
        };
      }
      case 'clean_room': {
        const { rooms } = await readMapsAndRooms();
        const wantedName = request.roomName?.trim().toLocaleLowerCase('tr-TR');
        let targetRoom =
          typeof request.roomId === 'number'
            ? rooms.find((r) => r.id === request.roomId)
            : undefined;
        if (!targetRoom && wantedName) {
          targetRoom = rooms.find((r) => r.name.toLocaleLowerCase('tr-TR') === wantedName) ??
            rooms.find((r) => r.name.toLocaleLowerCase('tr-TR').includes(wantedName));
        }
        if (!targetRoom) {
          const listStr = rooms.length
            ? `Kayıtlı odalar: ${rooms.map((r) => r.name).join(', ')}.`
            : 'Haritada isimlendirilmiş oda yok; Mi Home uygulamasından odaları ayırıp isimlendirebilirsin.';
          return { ok: false, summary: `Bu isimde bir oda bulamadım. ${listStr}` };
        }
        if (spec.setRoomClean) {
          await callAction(spec.setRoomClean, [
            { piid: 24, value: JSON.stringify([targetRoom.id]) },
            { piid: 25, value: 0 },
            { piid: 26, value: 1 },
          ]);
          return { ok: true, summary: `Süpürgeyi ${targetRoom.name} odasını temizlemesi için başlattım.` };
        }
        if (spec.startRoomSweep) {
          await callAction(spec.startRoomSweep, [{ piid: 10, value: JSON.stringify([targetRoom.id]) }]);
          return { ok: true, summary: `Süpürgeyi ${targetRoom.name} odasını temizlemesi için başlattım.` };
        }
        return { ok: false, summary: 'Bu süpürgede oda bazlı temizlik komutu tanımlı değil.' };
      }
      case 'consumables': {
        const refs = [
          spec.mainBrushLife,
          spec.mainBrushHours,
          spec.sideBrushLife,
          spec.sideBrushHours,
          spec.hypaLife,
          spec.hypaHours,
          spec.mopLife,
          spec.mopHours,
        ].filter((r): r is VacuumMiotPropRef => Boolean(r));
        if (refs.length === 0) {
          return { ok: false, summary: 'Bu süpürgede sarf malzeme sensörleri tanımlı değil.' };
        }
        const list = await getPropsChunked(refs);
        const fmtPart = (label: string, lifeRef?: VacuumMiotPropRef, hoursRef?: VacuumMiotPropRef) => {
          const life = findPropVal(list, lifeRef);
          const hours = findPropVal(list, hoursRef);
          if (typeof life !== 'number' && typeof hours !== 'number') return null;
          const parts: string[] = [];
          if (typeof life === 'number') parts.push(`%${Math.round(life)}`);
          if (typeof hours === 'number') parts.push(`${Math.round(hours)} saat kaldı`);
          return `${label}: ${parts.join(' (')}${parts.length > 1 ? ')' : ''}`;
        };
        const items = [
          fmtPart('Ana fırça', spec.mainBrushLife, spec.mainBrushHours),
          fmtPart('Yan fırça', spec.sideBrushLife, spec.sideBrushHours),
          fmtPart('HEPA filtre', spec.hypaLife, spec.hypaHours),
          fmtPart('Paspas bezi', spec.mopLife, spec.mopHours),
        ].filter((s): s is string => Boolean(s));
        if (items.length === 0) {
          return { ok: false, summary: 'Süpürge sarf malzeme bilgileri okunamadı.' };
        }
        return {
          ok: true,
          summary: `${config.name} sarf malzeme durumu — ${items.join(', ')}.`,
          data: { consumables: items },
        };
      }
      case 'history':
      case 'inspect': {
        const allRefs = [
          spec.status,
          spec.battery,
          spec.fault,
          spec.fanLevel,
          spec.sweepMopType,
          spec.waterLevel,
          spec.repeatState,
          spec.doorState,
          spec.clothState,
          spec.mopRoute,
          spec.volume,
          spec.mainBrushLife,
          spec.mainBrushHours,
          spec.sideBrushLife,
          spec.sideBrushHours,
          spec.hypaLife,
          spec.hypaHours,
          spec.mopLife,
          spec.mopHours,
          spec.cleaningTime,
          spec.cleaningArea,
          spec.dndEnable,
          spec.dndStartHour,
          spec.dndStartMinute,
          spec.dndEndHour,
          spec.dndEndMinute,
          spec.orderCount,
        ].filter((r): r is VacuumMiotPropRef => Boolean(r));

        const [list, mapData, cloudHistory] = await Promise.all([
          getPropsChunked(allRefs),
          request.action === 'inspect' ? readMapsAndRooms().catch(() => ({ maps: [], rooms: [] })) : Promise.resolve({ maps: [], rooms: [] }),
          this.fetchCloudCleaningHistory(config).catch(() => []),
        ]);

        const statusVal = findPropVal(list, spec.status);
        const batteryVal = findPropVal(list, spec.battery);
        const faultVal = findPropVal(list, spec.fault);
        const fanVal = findPropVal(list, spec.fanLevel);
        const mopVal = findPropVal(list, spec.sweepMopType);
        const waterVal = findPropVal(list, spec.waterLevel);
        const repeatVal = findPropVal(list, spec.repeatState);
        const doorVal = findPropVal(list, spec.doorState);
        const clothVal = findPropVal(list, spec.clothState);
        const routeVal = findPropVal(list, spec.mopRoute);
        const volVal = findPropVal(list, spec.volume);
        const cleanMin = findPropVal(list, spec.cleaningTime);
        const cleanArea = findPropVal(list, spec.cleaningArea);

        const desc =
          typeof statusVal === 'number'
            ? spec.status?.valueList?.find((v) => v.value === statusVal)?.description
            : undefined;
        const stateTr = translateVacuumStatusDescription(desc, typeof statusVal === 'number' ? statusVal : undefined);

        const lines: string[] = [`${config.name} (${config.model}) — Detaylı Durum:`];
        lines.push(
          `- Durum: ${stateTr}${typeof batteryVal === 'number' ? `, pil %${Math.round(batteryVal)}` : ''}`
        );
        if (typeof faultVal === 'number' && faultVal > 0 && faultVal !== 2105) {
          lines.push(`- Hata kodu: ${faultVal}`);
        }

        const modeParts: string[] = [];
        if (typeof fanVal === 'number') {
          const d = spec.fanLevel?.valueList?.find((v) => v.value === fanVal)?.description;
          const tr =
            d && /silent|quiet/i.test(d)
              ? 'sessiz'
              : d && /standard/i.test(d)
                ? 'standart'
                : d && /medium|strong/i.test(d)
                  ? 'güçlü/orta'
                  : d && /turbo/i.test(d)
                    ? 'turbo'
                    : d ?? String(fanVal);
          modeParts.push(`emiş gücü ${tr}`);
        }
        if (typeof mopVal === 'number') {
          const d = spec.sweepMopType?.valueList?.find((v) => v.value === mopVal)?.description;
          const tr =
            d && /and|both/i.test(d)
              ? 'süpürme ve paspas'
              : d && /mop/i.test(d)
                ? 'yalnızca paspas'
                : 'yalnızca süpürme';
          modeParts.push(`temizlik modu ${tr}`);
        }
        if (typeof waterVal === 'number') {
          const d = spec.waterLevel?.valueList?.find((v) => v.value === waterVal)?.description;
          const tr =
            d && /low/i.test(d) ? 'düşük' : d && /high/i.test(d) ? 'yüksek' : 'orta';
          modeParts.push(`su seviyesi ${tr}`);
        }
        if (typeof routeVal === 'number') {
          modeParts.push(`paspas rotası ${routeVal === 1 ? 'Y tipi (yoğun)' : 'S tipi (standart)'}`);
        }
        if (typeof repeatVal === 'number') {
          modeParts.push(`çift geçiş (2x) ${repeatVal === 1 ? 'açık' : 'kapalı'}`);
        }
        if (modeParts.length) lines.push(`- Aktif ayarlar: ${modeParts.join(', ')}`);

        const attachParts: string[] = [];
        if (typeof doorVal === 'number') {
          const map: Record<number, string> = {
            0: 'hazne takılı değil',
            1: 'toz haznesi takılı',
            2: 'su tankı takılı',
            3: '2’si 1 arada toz/su haznesi takılı',
          };
          attachParts.push(map[doorVal] ?? `hazne kodu ${doorVal}`);
        }
        if (typeof clothVal === 'number') {
          attachParts.push(clothVal === 1 ? 'paspas bezi takılı' : 'paspas bezi takılı değil');
        }
        if (typeof volVal === 'number') {
          attachParts.push(`sesli uyarı seviyesi ${volVal}/10`);
        }
        if (attachParts.length) lines.push(`- Donanım & Ses: ${attachParts.join(', ')}`);

        const consParts: string[] = [];
        const addCons = (label: string, lRef?: VacuumMiotPropRef, hRef?: VacuumMiotPropRef) => {
          const l = findPropVal(list, lRef);
          const h = findPropVal(list, hRef);
          if (typeof l === 'number') {
            consParts.push(`${label} %${Math.round(l)}${typeof h === 'number' ? ` (${Math.round(h)} saat kaldı)` : ''}`);
          }
        };
        addCons('Ana fırça', spec.mainBrushLife, spec.mainBrushHours);
        addCons('Yan fırça', spec.sideBrushLife, spec.sideBrushHours);
        addCons('HEPA filtre', spec.hypaLife, spec.hypaHours);
        addCons('Paspas bezi', spec.mopLife, spec.mopHours);
        if (consParts.length) lines.push(`- Sarf malzemeler: ${consParts.join(', ')}`);

        if (typeof cleanMin === 'number' || typeof cleanArea === 'number') {
          const parts: string[] = [];
          if (typeof cleanMin === 'number') parts.push(`${cleanMin} dakika`);
          if (typeof cleanArea === 'number') parts.push(`${cleanArea} m²`);
          lines.push(`- Son temizlik ölçümü: ${parts.join(', ')}`);
        }

        const dndEn = findPropVal(list, spec.dndEnable);
        const dndSh = findPropVal(list, spec.dndStartHour);
        const dndSm = findPropVal(list, spec.dndStartMinute);
        const dndEh = findPropVal(list, spec.dndEndHour);
        const dndEm = findPropVal(list, spec.dndEndMinute);
        if (typeof dndEn === 'number' || typeof dndEn === 'boolean') {
          const pad = (n: unknown) => String(typeof n === 'number' ? n : 0).padStart(2, '0');
          const dndActive = dndEn === 1 || dndEn === true;
          lines.push(
            `- Rahatsız etme (DND): ${dndActive ? 'açık' : 'kapalı'} (${pad(dndSh)}:${pad(dndSm)}–${pad(dndEh)}:${pad(dndEm)})`
          );
        }

        const orderCnt = findPropVal(list, spec.orderCount);
        if (typeof orderCnt === 'string' && orderCnt.trim()) {
          let formattedOrder: string | null = orderCnt.trim();
          if (formattedOrder.startsWith('[')) {
            try {
              const parsed = JSON.parse(formattedOrder) as unknown;
              if (
                Array.isArray(parsed) &&
                parsed.length === 2 &&
                typeof parsed[0] === 'number' &&
                typeof parsed[1] === 'number'
              ) {
                formattedOrder =
                  parsed[0] === 0 && parsed[1] === 0
                    ? null
                    : `${parsed[0]} kayıtlı (${parsed[1]} etkin)`;
              }
            } catch {
              // ham değeri koru
            }
          }
          if (formattedOrder) {
            lines.push(`- Zamanlanmış temizlik kaydı: ${formattedOrder}`);
          }
        }

        if (mapData.maps.length > 0 || mapData.rooms.length > 0) {
          lines.push(
            `- Harita & Odalar: ${mapData.maps.map((m) => m.name).join(', ') || 'Harita'} / Odalar: ${mapData.rooms.map((r) => r.name).join(', ') || 'yok'}`
          );
        }

        if (cloudHistory.length > 0) {
          lines.push(`- Son temizlik geçmişi:\n  ${cloudHistory.join('\n  ')}`);
        }

        if (request.action === 'inspect') {
          lines.push(
            '- Kullanılabilir kontroller: başlat, duraklat, durdur, şarja dön, ses çıkar/bul, emiş gücü (sessiz/standart/güçlü/turbo), paspas modu & su seviyesi, paspas rotası (S/Y), çift geçiş (2x), ses seviyesi (0-10), rahatsız etme saatleri, oda temizliği.'
          );
        }

        return {
          ok: true,
          summary: lines.join('\n'),
          data: {
            state: stateTr,
            battery: typeof batteryVal === 'number' ? Math.round(batteryVal) : null,
            cleaningMinutes: typeof cleanMin === 'number' ? cleanMin : null,
            cleaningArea: typeof cleanArea === 'number' ? cleanArea : null,
          },
        };
      }
      case 'status':
      case 'battery': {
        const reqRefs: Array<{ key: 'status' | 'battery'; siid: number; piid: number }> = [];
        if (spec.status) reqRefs.push({ key: 'status', siid: spec.status.siid, piid: spec.status.piid });
        if (spec.battery) reqRefs.push({ key: 'battery', siid: spec.battery.siid, piid: spec.battery.piid });
        if (reqRefs.length === 0) {
          reqRefs.push({ key: 'status', siid: 2, piid: 1 }, { key: 'battery', siid: 3, piid: 1 });
        }
        const list = await getPropsChunked(reqRefs);
        let batteryVal: number | null = null;
        let statusVal: number | undefined;
        for (const item of list) {
          const siid = item.siid;
          const piid = item.piid;
          const val = item.value;
          if (typeof val !== 'number') continue;
          const matched = reqRefs.find((r) => r.siid === siid && r.piid === piid);
          if (matched?.key === 'battery') batteryVal = Math.round(val);
          if (matched?.key === 'status') statusVal = val;
        }
        const desc = spec.status?.valueList?.find((v) => v.value === statusVal)?.description;
        const stateTr = translateVacuumStatusDescription(desc, statusVal);
        if (request.action === 'battery') {
          if (batteryVal === null) {
            return { ok: true, summary: `Süpürge şu an ${stateTr}, ama pil bilgisi okunamadı.` };
          }
          return {
            ok: true,
            summary: `Süpürgenin şarjı yüzde ${batteryVal}, şu an ${stateTr}.`,
            data: { battery: batteryVal, state: stateTr },
          };
        }
        const batPart = batteryVal !== null ? `, pili yüzde ${batteryVal}` : '';
        return {
          ok: true,
          summary: `Süpürge şu an ${stateTr}${batPart}.`,
          data: { battery: batteryVal, state: stateTr },
        };
      }
      case 'set_fan': {
        const level = request.fanLevel ?? 'standard';
        const resolved = resolveFanValueFromSpec(spec, level);
        if (!resolved) {
          return { ok: false, summary: 'Bu süpürgede emiş gücü ayarı bulunamadı.' };
        }
        await setProp(resolved.siid, resolved.piid, resolved.value);
        return { ok: true, summary: `Süpürgeyi ${resolved.labelTr} moda aldım.` };
      }
      case 'set_mop': {
        const parts: string[] = [];
        if (request.mopMode) {
          const resolvedMode = resolveMopModeValueFromSpec(spec, request.mopMode);
          if (resolvedMode) {
            await setProp(resolvedMode.siid, resolvedMode.piid, resolvedMode.value);
            parts.push(`${resolvedMode.labelTr} moduna aldım`);
          }
        }
        if (request.waterLevel) {
          const resolvedWater = resolveWaterLevelValueFromSpec(spec, request.waterLevel);
          if (resolvedWater) {
            await setProp(resolvedWater.siid, resolvedWater.piid, resolvedWater.value);
            parts.push(`paspas su seviyesini ${resolvedWater.labelTr} yaptım`);
          }
        }
        if (parts.length === 0) {
          return { ok: false, summary: 'Bu süpürgede paspas modu veya su seviyesi ayarı bulunamadı.' };
        }
        return { ok: true, summary: `Süpürgeyi ${parts.join(', ')}.` };
      }
    }
  }

  /** Hey Sovra sesli komutlarından ve Ayarlar test butonlarından gelen süpürge eylemini yürütür. */
  async execute(request: VacuumControlRequest): Promise<VacuumControlResult> {
    const stored = await this.loadConfig();
    if (!stored) {
      return {
        ok: false,
        summary:
          'Akıllı süpürge henüz bağlı değil; Sovra Ayarları içindeki Hey Sovra bölümünden QR kodu okutarak hemen bağlayabilirsin.',
      };
    }

    const reachable = await this.resolveReachableConfig(stored);
    if (!reachable) {
      return {
        ok: false,
        summary: 'Süpürgeye ev ağında ulaşamadım; açık ve Wi-Fi ağına bağlı olduğundan emin ol.',
      };
    }

    try {
      if (reachable.protocol === 'miio-legacy') {
        return await this.runLegacyAction(reachable, request);
      }
      const spec = await this.ensureMiotSpec(reachable);
      try {
        return await this.runMiotAction(reachable, spec, request);
      } catch (err) {
        const code = (err as { miioCode?: number })?.miioCode;
        // Cihaz MIoT yöntemini tanımıyorsa eski miio protokolüne otomatik geç ve kaydet.
        if (code === -32601 || code === -9999) {
          const legacyConfig: VacuumStoredConfig = {
            ...reachable,
            protocol: 'miio-legacy',
            updatedAt: this.now(),
          };
          await this.saveConfig(legacyConfig).catch(() => {});
          return await this.runLegacyAction(legacyConfig, request);
        }
        throw err;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Bilinmeyen bağlantı hatası';
      this.logger?.warn('Hey Sovra süpürge komutu başarısız', { action: request.action, error: msg });
      return {
        ok: false,
        summary: 'Süpürgeye komut gönderilemedi; bağlantı veya eşleştirme yenilenmeli.',
        data: { error: msg },
      };
    }
  }
}
