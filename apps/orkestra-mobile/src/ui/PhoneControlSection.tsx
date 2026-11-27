import { useEffect, useSyncExternalStore } from 'react';
import type { PairingRecord } from '@/core/pairing-store';
import {
  describePhoneControlHosts,
  openAccessibilitySettings,
  phoneControl,
} from '@/core/phone-control';
import { SwitchRow } from './AgentNotificationsSection';
import { LaptopIcon, ShieldAlertIcon, SmartphoneIcon } from './icons';
import { Row, Section } from './kit';

const STATUS_REFRESH_MS = 3_000;

/**
 * Ayarlar → Telefon kontrolü: masaüstündeki ajanların bu telefonu kullanması için açık rıza
 * (varsayılan kapalı) ve Android erişilebilirlik izni durumu. Tarayıcıda/önizlemede devre dışıdır.
 */
export function PhoneControlSection(props: { hosts: readonly PairingRecord[] }) {
  const status = useSyncExternalStore(phoneControl.subscribe, phoneControl.get, phoneControl.get);
  const bridge = status.available;

  // Ayarlar açıkken düzenli tazele: erişilebilirlik izni ve bilgisayar durumu dışarıda değişir.
  useEffect(() => {
    if (!bridge) return;
    const timer = setInterval(() => phoneControl.refresh(), STATUS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [bridge]);

  const accessibilityOn = status.accessibilityEnabled;

  return (
    <Section title="Telefon kontrolü" className="set-section">
      {!bridge ? (
        <p className="set-note is-top">Telefon kontrolü yalnızca Android uygulamasında çalışır.</p>
      ) : null}
      <div className="sv-list">
        <SwitchRow
          checked={status.enabled}
          disabled={!bridge}
          leading={<SmartphoneIcon size={20} />}
          label="Ajanlar bu telefonu kullanabilsin"
          description="Bilgisayarındaki ajanlar ekranı görebilir, dokunabilir, yazabilir ve uygulama açabilir."
          onChange={(checked) => {
            phoneControl.setEnabled(checked);
          }}
        />
        {bridge ? (
          <Row
            tone={status.enabled && !accessibilityOn ? 'warn' : 'default'}
            leading={<ShieldAlertIcon size={19} />}
            title="Erişilebilirlik izni"
            subtitle={
              accessibilityOn
                ? 'Android ayarlarında Sovra açık'
                : 'Dokun, Erişilebilirlik’te “Sovra telefon kontrolü”nü aç'
            }
            trailing={
              <span className={`set-value${accessibilityOn ? ' is-ok' : ''}`}>
                {accessibilityOn ? 'Açık' : 'Kapalı'}
              </span>
            }
            chevron
            onClick={openAccessibilitySettings}
          />
        ) : null}
        {bridge && status.enabled ? (
          <Row
            leading={<LaptopIcon size={18} />}
            title="Bilgisayar"
            subtitle={describePhoneControlHosts(
              status,
              props.hosts.map((host) => host.hostId)
            )}
          />
        ) : null}
      </div>
      <p className="set-note">
        Açıkken kalıcı bir bildirim görünür; Durdur ile hemen kapatırsın. Parola alanlarına
        yazılmaz.
        {bridge && !status.supported
          ? ' Bu Android sürümünde ekran görüntüsü alınamaz (Android 11+ gerekir).'
          : ''}
      </p>
      {bridge && !accessibilityOn ? (
        <details className="set-details">
          <summary>Ayarda Sovra gri ya da kısıtlı görünüyorsa</summary>
          <p>
            Android 13 ve sonrası, dosyadan kurulan uygulamaların erişilebilirlik iznini kısıtlar.
            Android Ayarlar → Uygulamalar → Sovra → sağ üstteki ⋮ → “Kısıtlanmış ayarlara izin ver”e
            dokun, sonra Erişilebilirlik → Sovra telefon kontrolü’nü aç. Xiaomi’de ayrıca Sovra için
            “Otomatik başlat”ı açık tut.
          </p>
        </details>
      ) : null}
    </Section>
  );
}
