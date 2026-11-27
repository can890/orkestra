import { describe, expect, it, vi } from 'vitest';
import {
  createPhoneControlStore,
  describePhoneControlHosts,
  parsePhoneControlStatus,
  UNAVAILABLE_PHONE_CONTROL,
} from './phone-control';

const status = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    available: true,
    enabled: true,
    accessibilityEnabled: true,
    accessibilityRunning: true,
    supported: true,
    sdk: 36,
    hosts: {},
    ...extra,
  });

describe('parsePhoneControlStatus', () => {
  it('köprü yoksa ya da bozuksa kapalı görünür', () => {
    expect(parsePhoneControlStatus(undefined)).toBe(UNAVAILABLE_PHONE_CONTROL);
    expect(parsePhoneControlStatus('{bozuk')).toBe(UNAVAILABLE_PHONE_CONTROL);
    expect(parsePhoneControlStatus(JSON.stringify({ available: false, enabled: true }))).toBe(
      UNAVAILABLE_PHONE_CONTROL
    );
  });

  it('bilinmeyen bilgisayar durumlarını ve yanlış türleri eler', () => {
    const parsed = parsePhoneControlStatus(
      status({ enabled: 'evet', sdk: '36', hosts: { a: 'active', b: 'garip', c: 'unsupported' } })
    );
    expect(parsed.enabled).toBe(false);
    expect(parsed.sdk).toBeNull();
    expect(parsed.hosts).toEqual({ a: 'active', c: 'unsupported' });
  });
});

describe('describePhoneControlHosts', () => {
  const base = parsePhoneControlStatus(status());

  it('bağlı bilgisayarları sayar', () => {
    expect(describePhoneControlHosts({ ...base, hosts: { a: 'active' } }, ['a'])).toBe(
      'Bağlı, ajanlar kullanabilir'
    );
    expect(
      describePhoneControlHosts({ ...base, hosts: { a: 'active', b: 'active' } }, ['a', 'b'])
    ).toBe('2 bilgisayar bağlı');
  });

  it('eski masaüstünü, bekleyeni ve bağlanmayı ayırır', () => {
    expect(describePhoneControlHosts({ ...base, hosts: { a: 'unsupported' } }, ['a'])).toContain(
      'desteklemiyor'
    );
    expect(describePhoneControlHosts({ ...base, hosts: { a: 'pending' } }, ['a'])).toBe(
      'Bilgisayar yanıtı bekleniyor…'
    );
    expect(describePhoneControlHosts(base, ['a'])).toBe('Bilgisayara bağlanılıyor…');
    // Eşleşmesi kaldırılmış bilgisayarın durumu sayılmaz.
    expect(describePhoneControlHosts({ ...base, hosts: { eski: 'active' } }, ['a'])).toBe(
      'Bilgisayara bağlanılıyor…'
    );
  });
});

describe('createPhoneControlStore', () => {
  it('ilk okumada yerel durumu eşzamanlı alır ve değişmeyince aynı nesneyi verir', () => {
    const store = createPhoneControlStore({ read: () => status(), setEnabled: () => null });
    const first = store.get();
    expect(first.enabled).toBe(true);
    expect(store.refresh()).toBe(first);
  });

  it('anahtarı yazar ve yalnızca değişince dinleyicilere haber verir', () => {
    let enabled = false;
    const store = createPhoneControlStore({
      read: () => status({ enabled }),
      setEnabled: (next) => {
        enabled = next;
        return status({ enabled });
      },
    });
    const listener = vi.fn();
    store.subscribe(listener);
    expect(store.get().enabled).toBe(false);
    expect(store.setEnabled(true).enabled).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    store.refresh();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('köprü hata verirse kapalı görünür', () => {
    const store = createPhoneControlStore({
      read: () => {
        throw new Error('köprü yok');
      },
      setEnabled: () => {
        throw new Error('köprü yok');
      },
    });
    expect(store.get()).toEqual(UNAVAILABLE_PHONE_CONTROL);
    expect(store.setEnabled(true)).toEqual(UNAVAILABLE_PHONE_CONTROL);
  });
});
