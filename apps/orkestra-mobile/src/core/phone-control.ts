/**
 * Telefon kontrolü (`agents/architecture/phone-control.md`): masaüstündeki ajanların bu telefonu
 * kullanabilmesi. Tercihin asıl sahibi yerel taraftır (Android `PhoneControlBridge`): kalıcı
 * bildirimdeki "Durdur" uygulama kapalıyken de anahtarı kapatabilir. Bu modül durumu okur, anahtarı
 * yazar ve React için küçük bir depo sunar. Tarayıcıda/testte köprü yoktur: her şey kapalı görünür.
 */

export type PhoneControlHostState = 'off' | 'pending' | 'active' | 'unsupported';

export type PhoneControlStatus = {
  /** Yerel köprü var mı (yalnızca Android uygulaması)? */
  available: boolean;
  /** "Ajanlar bu telefonu kullanabilsin" anahtarı. */
  enabled: boolean;
  /** Android Ayarlar → Erişilebilirlik'te Sovra açık mı? */
  accessibilityEnabled: boolean;
  /** Erişilebilirlik servisi şu an bağlı mı? */
  accessibilityRunning: boolean;
  /** Ekran görüntüsü desteklenir mi (Android 11+)? Jestler daha eskide de çalışır. */
  supported: boolean;
  sdk: number | null;
  /** hostId → masaüstü oturumundaki telefon kontrolü durumu. */
  hosts: Record<string, PhoneControlHostState>;
};

type PhoneControlNativeApi = {
  phoneControlStatus?: () => string;
  phoneControlSetEnabled?: (enabled: boolean) => string;
  phoneControlOpenAccessibilitySettings?: () => boolean;
};

function nativeApi(): PhoneControlNativeApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { SovraNative?: PhoneControlNativeApi }).SovraNative;
}

export const UNAVAILABLE_PHONE_CONTROL: PhoneControlStatus = {
  available: false,
  enabled: false,
  accessibilityEnabled: false,
  accessibilityRunning: false,
  supported: false,
  sdk: null,
  hosts: {},
};

const HOST_STATES: readonly PhoneControlHostState[] = ['off', 'pending', 'active', 'unsupported'];

/** Köprünün döndürdüğü durum JSON'unu gevşekçe doğrular. */
export function parsePhoneControlStatus(raw: string | null | undefined): PhoneControlStatus {
  if (!raw) return UNAVAILABLE_PHONE_CONTROL;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return UNAVAILABLE_PHONE_CONTROL;
  }
  if (typeof value !== 'object' || value === null) return UNAVAILABLE_PHONE_CONTROL;
  const v = value as Record<string, unknown>;
  if (v['available'] !== true) return UNAVAILABLE_PHONE_CONTROL;
  const hosts: Record<string, PhoneControlHostState> = {};
  if (typeof v['hosts'] === 'object' && v['hosts'] !== null) {
    for (const [key, state] of Object.entries(v['hosts'] as Record<string, unknown>)) {
      if (HOST_STATES.includes(state as PhoneControlHostState)) {
        hosts[key] = state as PhoneControlHostState;
      }
    }
  }
  return {
    available: true,
    enabled: v['enabled'] === true,
    accessibilityEnabled: v['accessibilityEnabled'] === true,
    accessibilityRunning: v['accessibilityRunning'] === true,
    supported: v['supported'] === true,
    sdk: typeof v['sdk'] === 'number' ? v['sdk'] : null,
    hosts,
  };
}

/** Ayarlar ekranındaki "Bilgisayar" satırı: eşleşmiş bilgisayarların telefon kontrolü durumu. */
export function describePhoneControlHosts(
  status: PhoneControlStatus,
  hostIds: readonly string[]
): string {
  const states = hostIds.map((id) => status.hosts[id]).filter(Boolean);
  const active = states.filter((state) => state === 'active').length;
  if (active > 0)
    return active === 1 ? 'Bağlı, ajanlar kullanabilir' : `${active} bilgisayar bağlı`;
  if (states.length > 0 && states.every((state) => state === 'unsupported')) {
    return 'Bilgisayardaki Orkestra bu özelliği desteklemiyor (güncelleyin)';
  }
  if (states.includes('pending')) return 'Bilgisayar yanıtı bekleniyor…';
  return 'Bilgisayara bağlanılıyor…';
}

type PhoneControlApi = {
  read: () => string | null | undefined;
  setEnabled: (enabled: boolean) => string | null | undefined;
};

const defaultApi: PhoneControlApi = {
  read: () => nativeApi()?.phoneControlStatus?.(),
  setEnabled: (enabled) => nativeApi()?.phoneControlSetEnabled?.(enabled),
};

/** React (`useSyncExternalStore`) ile kullanılan durum deposu; anlık görüntü değişmedikçe aynı nesne. */
export function createPhoneControlStore(api: PhoneControlApi = defaultApi) {
  const listeners = new Set<() => void>();
  let current = UNAVAILABLE_PHONE_CONTROL;
  let currentKey = JSON.stringify(current);
  let loaded = false;

  const apply = (raw: string | null | undefined): PhoneControlStatus => {
    loaded = true;
    const next = parsePhoneControlStatus(raw);
    const key = JSON.stringify(next);
    if (key !== currentKey) {
      current = next;
      currentKey = key;
      for (const listener of listeners) listener();
    }
    return current;
  };

  const read = (): string | null | undefined => {
    try {
      return api.read();
    } catch {
      return null;
    }
  };

  return {
    /** İlk okumada yerel durumu eşzamanlı alır (açılışta "kapalı" sanıp servisi kapatmamak için). */
    get(): PhoneControlStatus {
      if (!loaded) {
        loaded = true;
        const next = parsePhoneControlStatus(read());
        current = next;
        currentKey = JSON.stringify(next);
      }
      return current;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Yerel durumu yeniden okur (uygulama öne gelince, ayarlar ekranında düzenli). */
    refresh: (): PhoneControlStatus => apply(read()),
    setEnabled(enabled: boolean): PhoneControlStatus {
      let raw: string | null | undefined;
      try {
        raw = api.setEnabled(enabled);
      } catch {
        raw = null;
      }
      return apply(raw ?? read());
    },
  };
}

export type PhoneControlStore = ReturnType<typeof createPhoneControlStore>;

export const phoneControl = createPhoneControlStore();

/**
 * Uygulama öne gelince (Android `sovra:resume`, sekme görünürlüğü) durumu tazeler: kullanıcı
 * Android ayarlarından dönmüş ya da bildirimden "Durdur"a basmış olabilir. Temizleme işlevi döner.
 */
export function watchPhoneControl(store: PhoneControlStore = phoneControl): () => void {
  if (typeof window === 'undefined') return () => {};
  const refresh = (): void => {
    store.refresh();
  };
  const onVisibility = (): void => {
    if (document.visibilityState === 'visible') refresh();
  };
  refresh();
  window.addEventListener('sovra:resume', refresh);
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    window.removeEventListener('sovra:resume', refresh);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

export function openAccessibilitySettings(): void {
  try {
    nativeApi()?.phoneControlOpenAccessibilitySettings?.();
  } catch {
    // yoksay
  }
}
