import { randomUUID } from 'node:crypto';
import type { Logger } from '@orkestra/shared/logger';
import { createEventStreamHost, type EventStreamHost } from '@orkestra/wire/live';
import { createController, type Controller } from '@orkestra/wire/rpc';
import {
  PHONE_COMMAND_TIMEOUT_MS,
  phoneControlContract,
  type PhoneCommandArgs,
  type PhoneCommandTool,
  type PhoneDeviceInfo,
  type PhoneHelloInput,
  type PhoneRespondInput,
  type PhoneResponseImage,
} from '../api/contract';

/** Kalıcı durum: yalnızca cihaz başına "telefon kontrolü açık" bayrağı (sır içermez). */
export type StoredPhoneControlState = {
  version: 1;
  devices: Record<string, { enabled: boolean; updatedAt: number }>;
};

export type PhoneControlStore = {
  load(): Promise<StoredPhoneControlState | null>;
  save(state: StoredPhoneControlState): Promise<void>;
};

export type PhoneControlHubDeps = {
  store: PhoneControlStore;
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => number;
  /** Test için kısaltılabilir; varsayılan 25 sn. */
  commandTimeoutMs?: number;
  /** Test için: komut kimliği üretici. */
  randomId?: () => string;
};

/** Ajan aracına olduğu gibi gösterilebilen (İngilizce) hata. */
export class PhoneControlError extends Error {
  override readonly name = 'PhoneControlError';
}

export type PhoneCommandOutcome =
  | { ok: true; text?: string; image?: PhoneResponseImage }
  | { ok: false; error: string };

export type PhoneDeviceStatus = {
  deviceId: string;
  /** Kalıcı (son `hello`) "telefon kontrolü açık" bayrağı. */
  enabled: boolean;
  /** `notifications` kanalı açık ve komut konusuna abone mi? */
  connected: boolean;
  /** Son `hello`'daki erişilebilirlik durumu; bu oturumda `hello` gelmediyse `null`. */
  accessibility: boolean | null;
  device: PhoneDeviceInfo | null;
  lastActiveAt: number | null;
};

const MAX_STORED_DEVICES = 32;

export const PHONE_DISCONNECTED_MESSAGE =
  'The phone disconnected before the command finished. Ask the user to keep Sovra running on the phone and the phone online, then take a screenshot to check the current state before retrying.';
const PHONE_NOT_CONNECTED_MESSAGE =
  'The phone is not connected. Ask the user to open Sovra on the phone, turn on "Telefon kontrolü" in its settings and keep the phone online.';
const PHONE_DISABLED_MESSAGE =
  'Phone control was turned off on the phone. Ask the user to turn "Telefon kontrolü" back on in Sovra if they want you to continue.';

type PendingCommand = {
  resolve(outcome: PhoneCommandOutcome): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

type PhoneSession = {
  readonly deviceId: string;
  readonly events: EventStreamHost<typeof phoneControlContract.commands>;
  readonly pending: Map<string, PendingCommand>;
  subscribed: boolean;
  hello: PhoneHelloInput | null;
  lastActiveAt: number;
  closed: boolean;
};

/**
 * Telefon kontrolünün masaüstü merkezi. Her `notifications` kanal oturumu için ayrı bir
 * `phoneControl` denetleyicisi kurar (cihaz kimliği oturumdan gelir), cihazın canlı durumunu
 * (abonelik + son `hello`) ve kalıcı `enabled` bayrağını tutar, komutları TEK bir cihaz oturumuna
 * gönderip rastgele kimlikle eşleşen `respond`'u bekler. Komutlar cihaz başına sıralıdır;
 * oturum kapanınca bekleyen komutlar açık bir hatayla reddedilir. Komut içerikleri (yazılan metin
 * vb.) asla günlüğe yazılmaz.
 */
export class PhoneControlHub {
  private readonly persisted = new Map<string, { enabled: boolean; updatedAt: number }>();
  private readonly sessions = new Map<string, PhoneSession>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly loaded: Promise<void>;
  private saveChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly deps: PhoneControlHubDeps) {
    this.loaded = this.load();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async load(): Promise<void> {
    try {
      const state = await this.deps.store.load();
      for (const [deviceId, entry] of Object.entries(state?.devices ?? {})) {
        this.persisted.set(deviceId, entry);
      }
    } catch (error) {
      this.deps.logger.warn('Phone control state could not be loaded', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Kalıcı durum okundu mu (testler ve açılış sırası için). */
  ready(): Promise<void> {
    return this.loaded;
  }

  /**
   * `notifications` kanalının bir oturumu için `phoneControl` denetleyicisi. Uzak erişim sunucusu
   * oturum kapanınca `dispose`'u çağırır; bekleyen komutlar o anda reddedilir.
   */
  sessionController(deviceId: string): Controller {
    const session: PhoneSession = {
      deviceId,
      events: createEventStreamHost(phoneControlContract.commands, {
        onActive: () => {
          if (session.closed) return;
          session.subscribed = true;
          session.lastActiveAt = this.now();
          this.deps.logger.info('Phone control subscribed', { deviceId });
        },
        onIdle: () => {
          session.subscribed = false;
        },
      }),
      pending: new Map(),
      subscribed: false,
      hello: null,
      lastActiveAt: this.now(),
      closed: this.disposed,
    };
    if (!this.disposed) {
      // Aynı cihazın yeni oturumu eskisinin yerini alır; eskisini sunucu kapatır (dispose gelir).
      this.sessions.set(deviceId, session);
    }
    const controller = createController(phoneControlContract, {
      commands: session.events,
      hello: async (input) => await this.handleHello(session, input),
      respond: async (input) => this.handleRespond(session, input),
    });
    return {
      call: (path, input, meta) => controller.call(path, input, meta),
      resolveLive: (topic) => controller.resolveLive(topic),
      acquireLive: (topic) => controller.acquireLive(topic),
      dispose: async () => {
        this.closeSession(session, PHONE_DISCONNECTED_MESSAGE);
        await controller.dispose?.();
      },
    };
  }

  /** En az bir eşleşmiş cihaz telefon kontrolünü açık bildirmiş mi (kalıcı; bağlı olmasa da)? */
  async hasEnabledDevice(): Promise<boolean> {
    await this.loaded;
    for (const entry of this.persisted.values()) if (entry.enabled) return true;
    for (const session of this.sessions.values()) if (session.hello?.enabled) return true;
    return false;
  }

  /** Komut alabilecek (bağlı + abone + açık) cihazlardan en son etkin olanı; yoksa `null`. */
  pickDevice(): PhoneDeviceStatus | null {
    let best: PhoneSession | null = null;
    for (const session of this.sessions.values()) {
      if (!this.isControllable(session)) continue;
      if (!best || session.lastActiveAt > best.lastActiveAt) best = session;
    }
    return best ? this.status(best.deviceId) : null;
  }

  /** Cihaz listesi için eşzamanlı durum; telefon kontrolünü hiç bildirmemiş cihaz için `null`. */
  status(deviceId: string): PhoneDeviceStatus | null {
    const stored = this.persisted.get(deviceId);
    const session = this.sessions.get(deviceId);
    const live = session && !session.closed ? session : undefined;
    if (!stored && !live?.hello) return null;
    return {
      deviceId,
      enabled: live?.hello ? live.hello.enabled : (stored?.enabled ?? false),
      connected: live ? live.subscribed : false,
      accessibility: live?.hello ? live.hello.accessibility : null,
      device: live?.hello?.device ?? null,
      lastActiveAt: live ? live.lastActiveAt : null,
    };
  }

  /**
   * Komutu cihaza gönderir ve yanıtını bekler. Aynı cihaza giden komutlar sıraya girer. Bağlantı
   * yoksa, zaman aşımında ya da oturum kapanınca `PhoneControlError` fırlatır.
   */
  execute(
    deviceId: string,
    tool: PhoneCommandTool,
    args: PhoneCommandArgs
  ): Promise<PhoneCommandOutcome> {
    const previous = this.queues.get(deviceId) ?? Promise.resolve();
    const run = previous.then(() => this.dispatch(deviceId, tool, args));
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.queues.set(deviceId, tail);
    void tail.then(() => {
      if (this.queues.get(deviceId) === tail) this.queues.delete(deviceId);
    });
    return run;
  }

  /** Cihaz iptal edildi: kalıcı kaydı silinir, açık oturumu kontrol dışı kalır. */
  async forgetDevice(deviceId: string): Promise<void> {
    const session = this.sessions.get(deviceId);
    if (session) this.closeSession(session, PHONE_DISCONNECTED_MESSAGE);
    await this.loaded;
    if (this.persisted.delete(deviceId)) await this.persist();
  }

  dispose(): void {
    this.disposed = true;
    for (const session of [...this.sessions.values()]) {
      this.closeSession(session, PHONE_DISCONNECTED_MESSAGE);
    }
  }

  // --- İç işlemler -----------------------------------------------------------------------

  private isControllable(session: PhoneSession): boolean {
    if (session.closed || !session.subscribed) return false;
    if (session.hello) return session.hello.enabled;
    // Telefon yalnızca kontrol açıkken abone olur; `hello` henüz gelmediyse kalıcı bayrağa bakılır.
    return this.persisted.get(session.deviceId)?.enabled ?? false;
  }

  private async handleHello(
    session: PhoneSession,
    input: PhoneHelloInput
  ): Promise<{ accepted: boolean }> {
    if (session.closed) return { accepted: false };
    const previous = session.hello;
    session.hello = input;
    session.lastActiveAt = this.now();
    if (
      !previous ||
      previous.enabled !== input.enabled ||
      previous.accessibility !== input.accessibility
    ) {
      this.deps.logger.info('Phone control status', {
        deviceId: session.deviceId,
        enabled: input.enabled,
        accessibility: input.accessibility,
        ...(input.device
          ? {
              width: input.device.width,
              height: input.device.height,
              android: input.device.android,
            }
          : {}),
      });
    }
    if (!input.enabled) this.rejectPending(session, PHONE_DISABLED_MESSAGE);
    await this.loaded;
    await this.setPersistedEnabled(session.deviceId, input.enabled);
    return { accepted: true };
  }

  private handleRespond(session: PhoneSession, input: PhoneRespondInput): { accepted: boolean } {
    const pending = session.pending.get(input.id);
    if (!pending) return { accepted: false };
    session.pending.delete(input.id);
    clearTimeout(pending.timer);
    session.lastActiveAt = this.now();
    if (input.ok) {
      pending.resolve({
        ok: true,
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.image ? { image: input.image } : {}),
      });
    } else {
      pending.resolve({ ok: false, error: input.error });
    }
    return { accepted: true };
  }

  private dispatch(
    deviceId: string,
    tool: PhoneCommandTool,
    args: PhoneCommandArgs
  ): Promise<PhoneCommandOutcome> {
    const session = this.sessions.get(deviceId);
    if (!session || session.closed || !session.subscribed) {
      return Promise.reject(new PhoneControlError(PHONE_NOT_CONNECTED_MESSAGE));
    }
    if (session.hello && !session.hello.enabled) {
      return Promise.reject(new PhoneControlError(PHONE_DISABLED_MESSAGE));
    }
    const id = (this.deps.randomId ?? randomUUID)();
    const timeoutMs = this.deps.commandTimeoutMs ?? PHONE_COMMAND_TIMEOUT_MS;
    return new Promise<PhoneCommandOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!session.pending.delete(id)) return;
        this.deps.logger.warn('Phone control command timed out', { deviceId, tool });
        reject(
          new PhoneControlError(
            `The phone did not respond within ${Math.round(timeoutMs / 1000)} seconds. It may be offline, locked or busy. The action may still have happened: take a screenshot to check the current state before retrying.`
          )
        );
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      session.pending.set(id, { resolve, reject, timer });
      session.lastActiveAt = this.now();
      try {
        session.events.emit(undefined, {
          type: 'command',
          id,
          tool,
          args,
          issuedAt: this.now(),
        });
      } catch (error) {
        session.pending.delete(id);
        clearTimeout(timer);
        reject(
          new PhoneControlError(
            `The command could not be sent to the phone: ${error instanceof Error ? error.message : String(error)}`
          )
        );
      }
    });
  }

  private rejectPending(session: PhoneSession, message: string): void {
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new PhoneControlError(message));
    }
    session.pending.clear();
  }

  private closeSession(session: PhoneSession, message: string): void {
    const wasOpen = !session.closed;
    session.closed = true;
    session.subscribed = false;
    this.rejectPending(session, message);
    if (wasOpen) session.events.dispose();
    if (this.sessions.get(session.deviceId) === session) {
      this.sessions.delete(session.deviceId);
      this.deps.logger.info('Phone control session closed', { deviceId: session.deviceId });
    }
  }

  private async setPersistedEnabled(deviceId: string, enabled: boolean): Promise<void> {
    if (this.persisted.get(deviceId)?.enabled === enabled) return;
    this.persisted.set(deviceId, { enabled, updatedAt: this.now() });
    // Sınır: en eski kayıtlar düşer (iptal edilen cihazlar zaten `forgetDevice` ile silinir).
    while (this.persisted.size > MAX_STORED_DEVICES) {
      let oldest: string | undefined;
      let oldestAt = Infinity;
      for (const [id, entry] of this.persisted) {
        if (entry.updatedAt < oldestAt) {
          oldest = id;
          oldestAt = entry.updatedAt;
        }
      }
      if (oldest === undefined) break;
      this.persisted.delete(oldest);
    }
    await this.persist();
  }

  private persist(): Promise<void> {
    const state: StoredPhoneControlState = {
      version: 1,
      devices: Object.fromEntries(this.persisted),
    };
    const next = this.saveChain.then(() => this.deps.store.save(state));
    this.saveChain = next.catch((error: unknown) => {
      this.deps.logger.warn('Phone control state could not be saved', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return this.saveChain;
  }
}
