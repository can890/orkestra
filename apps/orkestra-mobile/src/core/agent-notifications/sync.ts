import type { PairingRecord } from '../pairing-store';
import { buildConfigurePayload, hostsSignature, nativeHostsFromRecords } from './host-sync';
import type { AgentNotificationPrefs } from './preferences';

/**
 * Tercihler ya da eşleşmiş bilgisayarlar (adres güncellemesi, ekleme/çıkarma) değişince yerel
 * servisi yeniden yapılandırır; aynı içerik için tekrar çağırmaz. Bildirimler ve telefon kontrolü
 * ikisi de kapalıyken bilgisayar listesi (sırlar) servise hiç gönderilmez ve servis kendi kopyasını
 * siler.
 */
export class AgentNotificationSync {
  private lastKey: string | null = null;

  constructor(private readonly configure: (payloadJson: string) => void) {}

  sync(
    prefs: AgentNotificationPrefs,
    records: readonly PairingRecord[],
    phoneControl = false
  ): boolean {
    const needsHosts = prefs.enabled || phoneControl;
    const hosts = needsHosts ? nativeHostsFromRecords(records) : null;
    const key = `${JSON.stringify(prefs)}#${phoneControl ? 'p' : '-'}#${hosts ? hostsSignature(hosts) : '-'}`;
    if (key === this.lastKey) return false;
    this.lastKey = key;
    this.configure(buildConfigurePayload(prefs, hosts, phoneControl));
    return true;
  }

  /** Örn. izin verildikten sonra: bir sonraki `sync` her durumda gönderir. */
  reset(): void {
    this.lastKey = null;
  }
}
