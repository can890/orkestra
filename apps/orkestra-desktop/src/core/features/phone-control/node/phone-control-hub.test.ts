import type { Controller } from '@orkestra/wire/rpc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneCommandEventSchema, type PhoneCommandEvent } from '../api/contract';
import {
  PHONE_DISCONNECTED_MESSAGE,
  PhoneControlError,
  PhoneControlHub,
  type StoredPhoneControlState,
} from './phone-control-hub';

const logger = { info: vi.fn(), warn: vi.fn() };
const HELLO = {
  enabled: true,
  accessibility: true,
  device: { model: 'Pixel 9', android: '16', width: 720, height: 1600, scale: 0.5902 },
};

function setup(initial: StoredPhoneControlState | null = null) {
  let stored = initial;
  const saves: StoredPhoneControlState[] = [];
  const clock = { now: 1_000 };
  let ids = 0;
  const hub = new PhoneControlHub({
    store: {
      load: async () => (stored ? structuredClone(stored) : null),
      save: async (state) => {
        stored = structuredClone(state);
        saves.push(stored);
      },
    },
    logger,
    now: () => clock.now,
    commandTimeoutMs: 25_000,
    randomId: () => `cmd-${(ids += 1)}`,
  });
  return { hub, clock, saves, stored: () => stored };
}

/** Telefonun yaptığını taklit eder: komut konusuna abone olur, gelen olayları toplar. */
function phone(controller: Controller) {
  const commands: PhoneCommandEvent[] = [];
  const source = controller.resolveLive('commands');
  if (!source) throw new Error('commands topic missing');
  const unsubscribe = source.subscribe((update) => {
    commands.push(phoneCommandEventSchema.parse((update.delta as { event: unknown }).event));
  });
  return {
    commands,
    unsubscribe,
    hello: (input: unknown = HELLO) => controller.call('hello', input),
    respond: (input: unknown) => controller.call('respond', input),
  };
}

describe('PhoneControlHub', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends a command to the device session and resolves with the matching respond', async () => {
    const { hub } = setup();
    const controller = hub.sessionController('device-a');
    const device = phone(controller);
    await expect(device.hello()).resolves.toEqual({ accepted: true });
    expect(hub.pickDevice()).toMatchObject({ deviceId: 'device-a', connected: true });

    const pending = hub.execute('device-a', 'tap', { x: 360, y: 820 });
    await vi.waitFor(() => expect(device.commands).toHaveLength(1));
    expect(device.commands[0]).toEqual({
      type: 'command',
      id: 'cmd-1',
      tool: 'tap',
      args: { x: 360, y: 820 },
      issuedAt: 1_000,
    });
    await expect(
      device.respond({ id: 'cmd-1', ok: true, text: 'Tapped (360, 820).' })
    ).resolves.toEqual({ accepted: true });
    await expect(pending).resolves.toEqual({ ok: true, text: 'Tapped (360, 820).' });
  });

  it('passes images and phone-side errors through', async () => {
    const { hub } = setup();
    const device = phone(hub.sessionController('device-a'));
    await device.hello();

    const shot = hub.execute('device-a', 'screenshot', {});
    await vi.waitFor(() => expect(device.commands).toHaveLength(1));
    const image = { data: 'AAAA', mimeType: 'image/jpeg', width: 720, height: 1600 };
    await device.respond({ id: 'cmd-1', ok: true, image });
    await expect(shot).resolves.toEqual({ ok: true, image });

    const failing = hub.execute('device-a', 'press', { key: 'home' });
    await vi.waitFor(() => expect(device.commands).toHaveLength(2));
    await device.respond({ id: 'cmd-2', ok: false, error: 'Screen is locked.' });
    await expect(failing).resolves.toEqual({ ok: false, error: 'Screen is locked.' });
  });

  // Doğrudan denetleyici çağrısında şema hatası ZodError'dur; uzak oturumda CONTRACT_MISMATCH olur.
  it('ignores unknown ids and rejects oversized or malformed responses', async () => {
    const { hub } = setup();
    const device = phone(hub.sessionController('device-a'));
    await device.hello();
    await expect(device.respond({ id: 'nope', ok: true })).resolves.toEqual({ accepted: false });
    await expect(
      device.respond({ id: 'x', ok: true, text: 'a'.repeat(64 * 1024 + 1) })
    ).rejects.toThrow(/Too big|Invalid/);
    await expect(device.respond({ id: 'x', ok: false, error: 'e'.repeat(2049) })).rejects.toThrow(
      /Too big|Invalid/
    );
    await expect(
      device.respond({ id: 'x', ok: true, image: { data: 'not base64!', mimeType: 'image/jpeg' } })
    ).rejects.toThrow(/Too big|Invalid/);
    // 4 MiB'lık görsel kabul edilir (sınırın tam üstü değil).
    const big = 'A'.repeat(4 * 1024 * 1024);
    await expect(
      device.respond({ id: 'x', ok: true, image: { data: big, mimeType: 'image/png' } })
    ).resolves.toEqual({ accepted: false });
    await expect(
      device.respond({ id: 'x', ok: true, image: { data: `${big}AAAA`, mimeType: 'image/png' } })
    ).rejects.toThrow(/Too big|Invalid/);
  });

  it('times out after 25 seconds and ignores the late answer', async () => {
    const { hub } = setup();
    const device = phone(hub.sessionController('device-a'));
    await device.hello();
    const pending = hub.execute('device-a', 'ui_tree', {});
    const outcome = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(device.commands).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(24_999);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(error).toBeInstanceOf(PhoneControlError);
    expect((error as Error).message).toMatch(/did not respond within 25 seconds/);
    await expect(device.respond({ id: 'cmd-1', ok: true, text: 'late' })).resolves.toEqual({
      accepted: false,
    });
  });

  it('rejects pending commands with a clear error when the session closes', async () => {
    const { hub } = setup();
    const controller = hub.sessionController('device-a');
    const device = phone(controller);
    await device.hello();
    const pending = hub.execute('device-a', 'screenshot', {});
    await vi.waitFor(() => expect(device.commands).toHaveLength(1));
    await controller.dispose?.();
    await expect(pending).rejects.toThrow(PHONE_DISCONNECTED_MESSAGE);
    expect(hub.pickDevice()).toBeNull();
    await expect(hub.execute('device-a', 'screenshot', {})).rejects.toThrow(/not connected/);
  });

  it('serializes commands per device', async () => {
    const { hub } = setup();
    const device = phone(hub.sessionController('device-a'));
    await device.hello();
    const first = hub.execute('device-a', 'tap', { x: 1, y: 2 });
    const second = hub.execute('device-a', 'tap', { x: 3, y: 4 });
    await vi.waitFor(() => expect(device.commands).toHaveLength(1));
    // İkinci komut, birincinin yanıtı gelmeden gönderilmez.
    await vi.advanceTimersByTimeAsync(100);
    expect(device.commands).toHaveLength(1);
    await device.respond({ id: 'cmd-1', ok: true });
    await expect(first).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(device.commands).toHaveLength(2));
    expect(device.commands[1]!.args).toEqual({ x: 3, y: 4 });
    await device.respond({ id: 'cmd-2', ok: true });
    await expect(second).resolves.toEqual({ ok: true });
  });

  it('routes commands only to the chosen device and does not accept answers from another', async () => {
    const { hub, clock } = setup();
    const a = phone(hub.sessionController('device-a'));
    await a.hello();
    clock.now += 10;
    const b = phone(hub.sessionController('device-b'));
    await b.hello();
    // En son etkin olan seçilir.
    expect(hub.pickDevice()?.deviceId).toBe('device-b');

    const pending = hub.execute('device-a', 'tap', { x: 5, y: 5 });
    await vi.waitFor(() => expect(a.commands).toHaveLength(1));
    expect(b.commands).toHaveLength(0);
    await expect(b.respond({ id: 'cmd-1', ok: true })).resolves.toEqual({ accepted: false });
    await a.respond({ id: 'cmd-1', ok: true, text: 'a' });
    await expect(pending).resolves.toEqual({ ok: true, text: 'a' });
  });

  it('persists the enabled flag and gates on it across restarts', async () => {
    const first = setup();
    expect(await first.hub.hasEnabledDevice()).toBe(false);
    const device = phone(first.hub.sessionController('device-a'));
    await device.hello();
    expect(first.stored()?.devices['device-a']?.enabled).toBe(true);

    // Yeniden başlatma: bağlı cihaz yokken de MCP sunucusu eklenebilsin.
    const restarted = setup(first.stored());
    expect(await restarted.hub.hasEnabledDevice()).toBe(true);
    expect(restarted.hub.pickDevice()).toBeNull();
    expect(restarted.hub.status('device-a')).toMatchObject({
      enabled: true,
      connected: false,
      accessibility: null,
    });

    // Telefonda kapatıldı: bekleyen komutlar reddedilir, kalıcı bayrak düşer.
    const again = phone(restarted.hub.sessionController('device-a'));
    await again.hello();
    const pending = restarted.hub.execute('device-a', 'screenshot', {});
    await vi.waitFor(() => expect(again.commands).toHaveLength(1));
    await again.hello({ ...HELLO, enabled: false });
    await expect(pending).rejects.toThrow(/turned off on the phone/);
    expect(restarted.stored()?.devices['device-a']?.enabled).toBe(false);
    expect(await restarted.hub.hasEnabledDevice()).toBe(false);
    expect(restarted.hub.pickDevice()).toBeNull();
  });

  it('forgets a revoked device and closes its session', async () => {
    const { hub, stored } = setup();
    const device = phone(hub.sessionController('device-a'));
    await device.hello();
    const pending = hub.execute('device-a', 'screenshot', {});
    await vi.waitFor(() => expect(device.commands).toHaveLength(1));
    await hub.forgetDevice('device-a');
    await expect(pending).rejects.toThrow(PHONE_DISCONNECTED_MESSAGE);
    expect(stored()?.devices).toEqual({});
    expect(hub.status('device-a')).toBeNull();
  });

  it('keeps the newer session when an older one of the same device closes late', async () => {
    const { hub } = setup();
    const oldController = hub.sessionController('device-a');
    const old = phone(oldController);
    await old.hello();
    const fresh = phone(hub.sessionController('device-a'));
    await fresh.hello();
    await oldController.dispose?.();
    expect(hub.pickDevice()?.deviceId).toBe('device-a');
    const pending = hub.execute('device-a', 'tap', { x: 1, y: 1 });
    await vi.waitFor(() => expect(fresh.commands).toHaveLength(1));
    expect(old.commands).toHaveLength(0);
    await fresh.respond({ id: 'cmd-1', ok: true });
    await expect(pending).resolves.toEqual({ ok: true });
  });

  it('requires a subscription before sending commands', async () => {
    const { hub } = setup();
    const controller = hub.sessionController('device-a');
    await controller.call('hello', HELLO);
    expect(hub.pickDevice()).toBeNull();
    await expect(hub.execute('device-a', 'screenshot', {})).rejects.toThrow(/not connected/);
  });
});
