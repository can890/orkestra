import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import type { Logger } from '@orkestra/shared/logger';

export type CatLitterVisitRecord = {
  readonly id: string;
  readonly timestamp: number;
  readonly weightGrams?: number;
  readonly durationSec?: number;
  readonly dailyTotalDurationSec?: number;
  readonly dailyCount?: number;
  readonly faultLabels?: readonly string[];
  readonly status?: string;
  readonly source: 'mqtt' | 'query';
};

export type CatLitterSnapshot = {
  readonly online?: boolean;
  readonly status?: string;
  readonly switchOn?: boolean;
  readonly autoClean?: boolean;
  readonly delayCleanTimeSec?: number;
  readonly light?: boolean;
  readonly dailyCount?: number;
  readonly dailyDurationSec?: number;
  readonly weightGrams?: number;
  readonly faultMask?: number;
  readonly faultLabels?: readonly string[];
  readonly updatedAt: number;
};

export type CatLitterHistoryState = {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly lastKnownWeightGrams?: number;
  readonly lastKnownWeightAt?: number;
  readonly visits: readonly CatLitterVisitRecord[];
  readonly lastSnapshot?: CatLitterSnapshot;
};

export type SmartHomeEventRecord = {
  readonly id: string;
  readonly timestamp: number;
  readonly deviceKind: string;
  readonly deviceName: string;
  readonly eventType: string;
  readonly summary: string;
  readonly data?: Record<string, unknown>;
};

export type SmartHomeHistoryData = {
  readonly version: 1;
  readonly catLitter?: CatLitterHistoryState;
  readonly events: readonly SmartHomeEventRecord[];
  readonly updatedAt: number;
};

const DEFAULT_HISTORY_PATH = (): string => join(homedir(), '.sovra', 'smart-home-history.json');
const MAX_CAT_VISITS = 200;
const MAX_EVENTS = 300;
const VISIT_MERGE_WINDOW_MS = 5 * 60_000;

export function formatTurkishDateTime(timestampMs: number, nowMs = Date.now()): string {
  const date = new Date(timestampMs);
  const now = new Date(nowMs);
  const timeStr = new Intl.DateTimeFormat('tr-TR', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return `bugün ${timeStr}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return `dün ${timeStr}`;
  const dayMonth = new Intl.DateTimeFormat('tr-TR', {
    day: 'numeric',
    month: 'long',
  }).format(date);
  return `${dayMonth} ${timeStr}`;
}

export function formatCatWeightKg(weightGrams: number): string {
  const kg = weightGrams > 100 ? weightGrams / 1000 : weightGrams;
  return kg.toFixed(2).replace(/\.?0+$/, '').replace('.', ',');
}

export function formatDurationSecTr(seconds: number): string {
  const clean = Math.max(0, Math.round(seconds));
  if (clean < 60) return `${clean} saniye`;
  const m = Math.floor(clean / 60);
  const s = clean % 60;
  return s > 0 ? `${m} dakika ${s} saniye` : `${m} dakika`;
}

export class SmartHomeHistoryStore {
  private readonly storePath: string;
  private readonly now: () => number;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: { readonly storePath?: string; readonly now?: () => number } = {}) {
    this.storePath = options.storePath ?? DEFAULT_HISTORY_PATH();
    this.now = options.now ?? Date.now;
  }

  async load(): Promise<SmartHomeHistoryData> {
    try {
      const raw = await readFile(this.storePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SmartHomeHistoryData>;
      if (parsed && parsed.version === 1) {
        return {
          version: 1,
          ...(parsed.catLitter ? { catLitter: parsed.catLitter } : {}),
          events: Array.isArray(parsed.events) ? parsed.events : [],
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
        };
      }
    } catch {
      // İlk kayda kadar dosya olmayabilir.
    }
    return { version: 1, events: [], updatedAt: 0 };
  }

  private async save(data: SmartHomeHistoryData): Promise<void> {
    await mkdir(dirname(this.storePath), { recursive: true, mode: 0o700 });
    const temp = `${this.storePath}.${randomUUID()}`;
    try {
      await writeFile(temp, JSON.stringify(data, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      await rename(temp, this.storePath);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async recordCatLitterUpdate(input: {
    readonly deviceId: string;
    readonly deviceName: string;
    readonly source: 'mqtt' | 'query';
    readonly timestamp?: number;
    readonly online?: boolean;
    readonly status?: string;
    readonly switchOn?: boolean;
    readonly autoClean?: boolean;
    readonly delayCleanTimeSec?: number;
    readonly light?: boolean;
    readonly weightGrams?: number;
    readonly dailyCount?: number;
    readonly dailyDurationSec?: number;
    readonly faultMask?: number;
    readonly faultLabels?: readonly string[];
  }): Promise<CatLitterHistoryState> {
    return this.enqueue(async () => {
      const data = await this.load();
      const ts = input.timestamp ?? this.now();
      const prev = data.catLitter;
      const prevSnap = prev?.lastSnapshot;

      const mergedSnapshot: CatLitterSnapshot = {
        ...(input.online !== undefined
          ? { online: input.online }
          : prevSnap?.online !== undefined
            ? { online: prevSnap.online }
            : {}),
        ...(input.status !== undefined
          ? { status: input.status }
          : prevSnap?.status !== undefined
            ? { status: prevSnap.status }
            : {}),
        ...(input.switchOn !== undefined
          ? { switchOn: input.switchOn }
          : prevSnap?.switchOn !== undefined
            ? { switchOn: prevSnap.switchOn }
            : {}),
        ...(input.autoClean !== undefined
          ? { autoClean: input.autoClean }
          : prevSnap?.autoClean !== undefined
            ? { autoClean: prevSnap.autoClean }
            : {}),
        ...(input.delayCleanTimeSec !== undefined
          ? { delayCleanTimeSec: input.delayCleanTimeSec }
          : prevSnap?.delayCleanTimeSec !== undefined
            ? { delayCleanTimeSec: prevSnap.delayCleanTimeSec }
            : {}),
        ...(input.light !== undefined
          ? { light: input.light }
          : prevSnap?.light !== undefined
            ? { light: prevSnap.light }
            : {}),
        ...(input.dailyCount !== undefined
          ? { dailyCount: input.dailyCount }
          : prevSnap?.dailyCount !== undefined
            ? { dailyCount: prevSnap.dailyCount }
            : {}),
        ...(input.dailyDurationSec !== undefined
          ? { dailyDurationSec: input.dailyDurationSec }
          : prevSnap?.dailyDurationSec !== undefined
            ? { dailyDurationSec: prevSnap.dailyDurationSec }
            : {}),
        ...(input.weightGrams !== undefined
          ? { weightGrams: input.weightGrams }
          : prevSnap?.weightGrams !== undefined
            ? { weightGrams: prevSnap.weightGrams }
            : {}),
        ...(input.faultMask !== undefined
          ? { faultMask: input.faultMask }
          : prevSnap?.faultMask !== undefined
            ? { faultMask: prevSnap.faultMask }
            : {}),
        ...(input.faultLabels !== undefined
          ? { faultLabels: input.faultLabels }
          : prevSnap?.faultLabels !== undefined
            ? { faultLabels: prevSnap.faultLabels }
            : {}),
        updatedAt: ts,
      };

      const hasPositiveWeight =
        typeof input.weightGrams === 'number' &&
        Number.isFinite(input.weightGrams) &&
        input.weightGrams > 0;
      const lastKnownWeightGrams = hasPositiveWeight
        ? input.weightGrams
        : prev?.lastKnownWeightGrams;
      const lastKnownWeightAt = hasPositiveWeight ? ts : prev?.lastKnownWeightAt;

      const countIncreased =
        typeof input.dailyCount === 'number' &&
        input.dailyCount > 0 &&
        (prevSnap?.dailyCount === undefined || input.dailyCount > prevSnap.dailyCount);
      const durationIncreased =
        typeof input.dailyDurationSec === 'number' &&
        input.dailyDurationSec > 0 &&
        (prevSnap?.dailyDurationSec === undefined ||
          input.dailyDurationSec > prevSnap.dailyDurationSec);

      const visits = [...(prev?.visits ?? [])];
      const events = [...data.events];

      if (hasPositiveWeight || countIncreased || durationIncreased) {
        const lastVisit = visits[visits.length - 1];
        const canMerge =
          lastVisit !== undefined &&
          ts - lastVisit.timestamp >= 0 &&
          ts - lastVisit.timestamp <= VISIT_MERGE_WINDOW_MS &&
          !(
            countIncreased &&
            lastVisit.dailyCount !== undefined &&
            input.dailyCount !== undefined &&
            input.dailyCount > lastVisit.dailyCount &&
            lastVisit.durationSec !== undefined
          );

        const prevDailyDur =
          prevSnap?.dailyDurationSec !== undefined &&
          input.dailyDurationSec !== undefined &&
          input.dailyDurationSec >= prevSnap.dailyDurationSec &&
          prevSnap.dailyCount !== undefined &&
          input.dailyCount !== undefined &&
          input.dailyCount >= prevSnap.dailyCount
            ? prevSnap.dailyDurationSec
            : 0;
        const estimatedVisitDur =
          typeof input.dailyDurationSec === 'number' && input.dailyDurationSec > 0
            ? input.dailyCount === 1
              ? input.dailyDurationSec
              : prevDailyDur > 0 && input.dailyDurationSec > prevDailyDur
                ? input.dailyDurationSec - prevDailyDur
                : input.dailyDurationSec
            : undefined;

        if (canMerge && lastVisit) {
          const mergedWeight = hasPositiveWeight
            ? Math.max(lastVisit.weightGrams ?? 0, input.weightGrams!)
            : lastVisit.weightGrams;
          visits[visits.length - 1] = {
            ...lastVisit,
            timestamp: hasPositiveWeight ? ts : lastVisit.timestamp,
            ...(mergedWeight !== undefined ? { weightGrams: mergedWeight } : {}),
            ...(estimatedVisitDur !== undefined
              ? { durationSec: estimatedVisitDur }
              : lastVisit.durationSec !== undefined
                ? { durationSec: lastVisit.durationSec }
                : {}),
            ...(input.dailyDurationSec !== undefined
              ? { dailyTotalDurationSec: input.dailyDurationSec }
              : {}),
            ...(input.dailyCount !== undefined ? { dailyCount: input.dailyCount } : {}),
            ...(input.faultLabels?.length ? { faultLabels: input.faultLabels } : {}),
            ...(input.status ? { status: input.status } : {}),
          };
        } else {
          visits.push({
            id: randomUUID(),
            timestamp: ts,
            ...(hasPositiveWeight ? { weightGrams: input.weightGrams } : {}),
            ...(estimatedVisitDur !== undefined ? { durationSec: estimatedVisitDur } : {}),
            ...(input.dailyDurationSec !== undefined
              ? { dailyTotalDurationSec: input.dailyDurationSec }
              : {}),
            ...(input.dailyCount !== undefined ? { dailyCount: input.dailyCount } : {}),
            ...(input.faultLabels?.length ? { faultLabels: input.faultLabels } : {}),
            ...(input.status ? { status: input.status } : {}),
            source: input.source,
          });
          if (visits.length > MAX_CAT_VISITS) {
            visits.splice(0, visits.length - MAX_CAT_VISITS);
          }
        }

        const eventParts: string[] = [];
        if (hasPositiveWeight) {
          eventParts.push(`ağırlık ${formatCatWeightKg(input.weightGrams!)} kg`);
        }
        if (estimatedVisitDur !== undefined) {
          eventParts.push(`süre ${formatDurationSecTr(estimatedVisitDur)}`);
        }
        if (input.dailyCount !== undefined) {
          eventParts.push(`günlük giriş ${input.dailyCount}`);
        }
        events.push({
          id: randomUUID(),
          timestamp: ts,
          deviceKind: 'cat_litter_box',
          deviceName: input.deviceName,
          eventType: hasPositiveWeight ? 'cat_weight' : 'cat_visit',
          summary: `${input.deviceName}: ${eventParts.join(', ')}`,
          data: {
            ...(hasPositiveWeight ? { weightGrams: input.weightGrams } : {}),
            ...(estimatedVisitDur !== undefined ? { durationSec: estimatedVisitDur } : {}),
            ...(input.dailyCount !== undefined ? { dailyCount: input.dailyCount } : {}),
          },
        });
      }

      const prevFaultMask = prevSnap?.faultMask ?? 0;
      if (
        typeof input.faultMask === 'number' &&
        input.faultMask > 0 &&
        input.faultMask !== prevFaultMask &&
        input.faultLabels?.length
      ) {
        events.push({
          id: randomUUID(),
          timestamp: ts,
          deviceKind: 'cat_litter_box',
          deviceName: input.deviceName,
          eventType: 'fault',
          summary: `${input.deviceName} uyarısı: ${input.faultLabels.join(', ')}`,
        });
      }

      if (events.length > MAX_EVENTS) {
        events.splice(0, events.length - MAX_EVENTS);
      }

      const nextCatLitter: CatLitterHistoryState = {
        deviceId: input.deviceId,
        deviceName: input.deviceName,
        ...(lastKnownWeightGrams !== undefined ? { lastKnownWeightGrams } : {}),
        ...(lastKnownWeightAt !== undefined ? { lastKnownWeightAt } : {}),
        visits,
        lastSnapshot: mergedSnapshot,
      };

      await this.save({
        version: 1,
        catLitter: nextCatLitter,
        events,
        updatedAt: ts,
      });

      return nextCatLitter;
    });
  }

  async recordDeviceEvent(event: Omit<SmartHomeEventRecord, 'id' | 'timestamp'> & { readonly timestamp?: number }): Promise<void> {
    await this.enqueue(async () => {
      const data = await this.load();
      const ts = event.timestamp ?? this.now();
      const events = [
        ...data.events,
        {
          id: randomUUID(),
          timestamp: ts,
          deviceKind: event.deviceKind,
          deviceName: event.deviceName,
          eventType: event.eventType,
          summary: event.summary,
          ...(event.data ? { data: event.data } : {}),
        },
      ];
      if (events.length > MAX_EVENTS) {
        events.splice(0, events.length - MAX_EVENTS);
      }
      await this.save({
        ...data,
        events,
        updatedAt: ts,
      });
    });
  }
}

/* -------------------------------------------------------------------------- */
/*  Zero-Dep MQTT 3.1.1 Paket Kodlayıcı / Çözücü (Tuya SharingMQ için)        */
/* -------------------------------------------------------------------------- */

function encodeMqttString(str: string): Buffer {
  const bytes = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(bytes.length, 0);
  return Buffer.concat([len, bytes]);
}

export function encodeMqttRemainingLength(length: number): Buffer {
  const out: number[] = [];
  let x = length;
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 0x80;
    out.push(encoded);
  } while (x > 0);
  return Buffer.from(out);
}

export function buildMqttConnectPacket(opts: {
  readonly clientId: string;
  readonly username?: string;
  readonly password?: string;
  readonly keepAliveSec?: number;
}): Buffer {
  const keepAlive = opts.keepAliveSec ?? 60;
  let flags = 0x02; // Clean Session
  if (opts.username) flags |= 0x80;
  if (opts.password) flags |= 0x40;

  const varHeader = Buffer.concat([
    encodeMqttString('MQTT'),
    Buffer.from([0x04, flags, (keepAlive >> 8) & 0xff, keepAlive & 0xff]),
  ]);
  const payloadParts: Buffer[] = [encodeMqttString(opts.clientId)];
  if (opts.username) payloadParts.push(encodeMqttString(opts.username));
  if (opts.password) payloadParts.push(encodeMqttString(opts.password));
  const body = Buffer.concat([varHeader, ...payloadParts]);
  return Buffer.concat([Buffer.from([0x10]), encodeMqttRemainingLength(body.length), body]);
}

export function buildMqttSubscribePacket(packetId: number, topics: readonly string[]): Buffer {
  const idBuf = Buffer.alloc(2);
  idBuf.writeUInt16BE(packetId & 0xffff, 0);
  const topicParts = topics.map((t) => Buffer.concat([encodeMqttString(t), Buffer.from([0x00])]));
  const body = Buffer.concat([idBuf, ...topicParts]);
  return Buffer.concat([Buffer.from([0x82]), encodeMqttRemainingLength(body.length), body]);
}

export function buildMqttPubackPacket(packetId: number): Buffer {
  const buf = Buffer.alloc(4);
  buf[0] = 0x40;
  buf[1] = 0x02;
  buf.writeUInt16BE(packetId & 0xffff, 2);
  return buf;
}

export function buildMqttPingreqPacket(): Buffer {
  return Buffer.from([0xc0, 0x00]);
}

export function buildMqttDisconnectPacket(): Buffer {
  return Buffer.from([0xe0, 0x00]);
}

export type DecodedMqttPacket =
  | { readonly type: 'connack'; readonly returnCode: number }
  | { readonly type: 'suback'; readonly packetId: number }
  | { readonly type: 'pingresp' }
  | {
      readonly type: 'publish';
      readonly topic: string;
      readonly payload: Buffer;
      readonly qos: number;
      readonly packetId?: number;
    }
  | { readonly type: 'other'; readonly packetType: number };

export function decodeMqttPackets(buffer: Buffer): {
  readonly packets: readonly DecodedMqttPacket[];
  readonly remainder: Buffer;
} {
  const packets: DecodedMqttPacket[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    if (offset + 2 > buffer.length) break;
    const headerByte = buffer[offset]!;
    const packetType = (headerByte >> 4) & 0x0f;

    let multiplier = 1;
    let remainingLength = 0;
    let lengthBytes = 0;
    let completeHeader = false;
    while (offset + 1 + lengthBytes < buffer.length && lengthBytes < 4) {
      const encoded = buffer[offset + 1 + lengthBytes]!;
      remainingLength += (encoded & 0x7f) * multiplier;
      lengthBytes += 1;
      if ((encoded & 0x80) === 0) {
        completeHeader = true;
        break;
      }
      multiplier *= 128;
    }
    if (!completeHeader) break;

    const totalLen = 1 + lengthBytes + remainingLength;
    if (offset + totalLen > buffer.length) break;

    const bodyStart = offset + 1 + lengthBytes;
    const bodyEnd = offset + totalLen;
    const body = buffer.subarray(bodyStart, bodyEnd);

    if (packetType === 2 && body.length >= 2) {
      packets.push({ type: 'connack', returnCode: body[1]! });
    } else if (packetType === 9 && body.length >= 2) {
      packets.push({ type: 'suback', packetId: body.readUInt16BE(0) });
    } else if (packetType === 13) {
      packets.push({ type: 'pingresp' });
    } else if (packetType === 3 && body.length >= 2) {
      const qos = (headerByte >> 1) & 0x03;
      const topicLen = body.readUInt16BE(0);
      let cursor = 2 + topicLen;
      if (cursor <= body.length) {
        const topic = body.subarray(2, cursor).toString('utf8');
        let packetId: number | undefined;
        if (qos > 0 && cursor + 2 <= body.length) {
          packetId = body.readUInt16BE(cursor);
          cursor += 2;
        }
        const payload = Buffer.from(body.subarray(cursor));
        packets.push({
          type: 'publish',
          topic,
          payload,
          qos,
          ...(packetId !== undefined ? { packetId } : {}),
        });
      }
    } else {
      packets.push({ type: 'other', packetType });
    }

    offset += totalLen;
  }

  return {
    packets,
    remainder: offset < buffer.length ? Buffer.from(buffer.subarray(offset)) : Buffer.alloc(0),
  };
}

/* -------------------------------------------------------------------------- */
/*  Tuya SharingMQ Canlı Olay Dinleyicisi                                     */
/* -------------------------------------------------------------------------- */

export type TuyaMqBrokerConfig = {
  readonly url: string;
  readonly clientId: string;
  readonly username: string;
  readonly password: string;
  readonly expireTimeSec: number;
  readonly topics: readonly string[];
};

export type TuyaMqDeviceStatusEvent = {
  readonly devId: string;
  readonly status: ReadonlyArray<{ readonly code: string; readonly value: unknown; readonly t?: number }>;
};

export type TuyaMqOnlineEvent = {
  readonly devId: string;
  readonly online: boolean;
};

export function parseTuyaMqPayload(rawText: string):
  | { readonly kind: 'status'; readonly event: TuyaMqDeviceStatusEvent }
  | { readonly kind: 'online'; readonly event: TuyaMqOnlineEvent }
  | null {
  try {
    const parsed = JSON.parse(rawText) as {
      protocol?: number;
      data?: {
        devId?: string;
        status?: Array<{ code?: string; value?: unknown; t?: number }>;
        bizCode?: string;
        bizData?: { devId?: string };
      };
    };
    const data = parsed?.data;
    if (!data) return null;
    if (parsed.protocol === 4 && typeof data.devId === 'string' && Array.isArray(data.status)) {
      const items = data.status
        .filter((s) => typeof s?.code === 'string' && s.value !== undefined)
        .map((s) => ({
          code: String(s.code),
          value: s.value,
          ...(typeof s.t === 'number' ? { t: s.t } : {}),
        }));
      if (items.length > 0) {
        return { kind: 'status', event: { devId: data.devId, status: items } };
      }
    }
    if (
      parsed.protocol === 20 &&
      (data.bizCode === 'online' || data.bizCode === 'offline') &&
      typeof data.bizData?.devId === 'string'
    ) {
      return {
        kind: 'online',
        event: { devId: data.bizData.devId, online: data.bizCode === 'online' },
      };
    }
  } catch {
    // Geçersiz JSON paketi yoksayılır.
  }
  return null;
}

export class TuyaSharingMqClient {
  private readonly fetchBrokerConfig: () => Promise<TuyaMqBrokerConfig | null>;
  private readonly onDeviceStatus: (event: TuyaMqDeviceStatusEvent) => void;
  private readonly onDeviceOnline?: (event: TuyaMqOnlineEvent) => void;
  private readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
  private socket: TLSSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private connected = false;
  private backoffMs = 5_000;
  private nextPacketId = 1;
  private rxBuffer: Buffer = Buffer.alloc(0);

  constructor(deps: {
    readonly fetchBrokerConfig: () => Promise<TuyaMqBrokerConfig | null>;
    readonly onDeviceStatus: (event: TuyaMqDeviceStatusEvent) => void;
    readonly onDeviceOnline?: (event: TuyaMqOnlineEvent) => void;
    readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
  }) {
    this.fetchBrokerConfig = deps.fetchBrokerConfig;
    this.onDeviceStatus = deps.onDeviceStatus;
    this.onDeviceOnline = deps.onDeviceOnline;
    this.logger = deps.logger;
  }

  isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.backoffMs = 5_000;
    void this.connectCycle();
  }

  restart(): void {
    this.stop();
    this.start();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    this.clearTimers();
    this.closeSocket();
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSocket(): void {
    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    this.rxBuffer = Buffer.alloc(0);
    try {
      sock.removeAllListeners();
      if (!sock.destroyed) {
        sock.write(buildMqttDisconnectPacket());
        sock.end();
      }
    } catch {
      // Yoksay.
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const wait = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 300_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) void this.connectCycle();
    }, wait);
    this.reconnectTimer.unref();
  }

  private async connectCycle(): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();
    this.closeSocket();
    this.connected = false;

    let cfg: TuyaMqBrokerConfig | null = null;
    try {
      cfg = await this.fetchBrokerConfig();
    } catch (err) {
      this.logger?.debug('Smart Life canlı akış yapılandırması alınamadı', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (this.stopped) return;
    if (!cfg || !cfg.url || cfg.topics.length === 0) {
      // Bağlı değil veya oturum yenilenmesi gerekiyorsa sakin aralıkla tekrar dene.
      this.backoffMs = Math.max(this.backoffMs, 60_000);
      this.scheduleReconnect();
      return;
    }

    let host = '';
    let port = 8883;
    try {
      const normalizedUrl = cfg.url.replace(/^ssl:\/\//i, 'mqtts://');
      const parsed = new URL(normalizedUrl);
      host = parsed.hostname;
      port = parsed.port ? Number(parsed.port) : 8883;
    } catch {
      this.scheduleReconnect();
      return;
    }

    if (!host) {
      this.scheduleReconnect();
      return;
    }

    const socket = tlsConnect({ host, port, servername: host });
    this.socket = socket;
    this.rxBuffer = Buffer.alloc(0);

    socket.on('secureConnect', () => {
      if (this.stopped || this.socket !== socket) return;
      socket.write(
        buildMqttConnectPacket({
          clientId: cfg!.clientId,
          username: cfg!.username,
          password: cfg!.password,
          keepAliveSec: 60,
        })
      );
    });

    socket.on('data', (chunk: Buffer) => {
      if (this.stopped || this.socket !== socket) return;
      this.rxBuffer = Buffer.concat([this.rxBuffer, chunk]);
      const { packets, remainder } = decodeMqttPackets(this.rxBuffer);
      this.rxBuffer = remainder;

      for (const pkt of packets) {
        if (pkt.type === 'connack') {
          if (pkt.returnCode === 0) {
            this.connected = true;
            this.backoffMs = 5_000;
            const subId = this.nextPacketId;
            this.nextPacketId = (this.nextPacketId % 65_000) + 1;
            socket.write(buildMqttSubscribePacket(subId, cfg!.topics));

            if (this.pingTimer) clearInterval(this.pingTimer);
            this.pingTimer = setInterval(() => {
              if (this.socket === socket && !socket.destroyed) {
                socket.write(buildMqttPingreqPacket());
              }
            }, 45_000);
            this.pingTimer.unref();

            const renewMs = Math.max(60_000, (cfg!.expireTimeSec - 90) * 1_000);
            if (this.refreshTimer) clearTimeout(this.refreshTimer);
            this.refreshTimer = setTimeout(() => {
              this.refreshTimer = null;
              if (!this.stopped) void this.connectCycle();
            }, renewMs);
            this.refreshTimer.unref();

            this.logger?.info('Smart Life canlı akış bağlantısı kuruldu', {
              topics: cfg!.topics.length,
            });
          } else {
            this.connected = false;
            this.closeSocket();
            this.scheduleReconnect();
            return;
          }
        } else if (pkt.type === 'publish') {
          if (pkt.qos === 1 && pkt.packetId !== undefined && !socket.destroyed) {
            socket.write(buildMqttPubackPacket(pkt.packetId));
          }
          const parsed = parseTuyaMqPayload(pkt.payload.toString('utf8'));
          if (parsed?.kind === 'status') {
            this.onDeviceStatus(parsed.event);
          } else if (parsed?.kind === 'online') {
            this.onDeviceOnline?.(parsed.event);
          }
        }
      }
    });

    socket.on('error', (err) => {
      this.logger?.debug('Smart Life canlı akış bağlantı hatası', { error: err.message });
    });

    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.connected = false;
      this.socket = null;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });
  }
}
