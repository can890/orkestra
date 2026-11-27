// T3 Code'dan uyarlandı (MIT, © 2026 T3 Tools Inc.) — kaynak: apps/mobile/src/features/settings/SettingsNotificationsRouteScreen.tsx
// Aynı yapı: ana anahtar, kategori anahtarları, süren etkinlik anahtarı, izin/sistem ayarı
// yönlendirmeleri. T3'teki bulut hesabı/cihaz kaydı yerine yerel servis durumu gösterilir.
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  isAgentNotificationBridgeAvailable,
  openBatteryOptimizationSettings,
  openNotificationChannelSettings,
  readAgentNotificationStatus,
  requestNotificationPermission,
  describeHostNotificationStatus,
  type AgentNotificationStatus,
} from '@/core/agent-notifications/native';
import {
  AGENT_NOTIFICATION_CATEGORIES,
  agentNotificationPrefs,
  type AgentNotificationPrefs,
} from '@/core/agent-notifications/preferences';
import { triggerHaptic } from '@/core/native-bridge';
import type { PairingRecord } from '@/core/pairing-store';
import { AlertCircleIcon, BellIcon, ExternalLinkIcon, LaptopIcon } from './icons';
import { Button, Row, Section } from './kit';

const STATUS_REFRESH_MS = 3_000;

/** Açma/kapama satırı (anahtar). Tüm satır dokunulabilir; en az 56 px yükseklik. */
export function SwitchRow(props: {
  checked: boolean;
  disabled?: boolean;
  label: ReactNode;
  description?: ReactNode;
  leading?: ReactNode;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      disabled={props.disabled}
      className="sv-row set-switch-row"
      onClick={() => {
        triggerHaptic('light');
        props.onChange(!props.checked);
      }}
    >
      {props.leading ? <span className="sv-row-leading">{props.leading}</span> : null}
      <span className="sv-row-main">
        <span className="set-switch-title">{props.label}</span>
        {props.description ? <span className="set-switch-desc">{props.description}</span> : null}
      </span>
      <span className={`set-switch${props.checked ? ' is-on' : ''}`} aria-hidden="true">
        <span className="set-switch-knob" />
      </span>
    </button>
  );
}

/** Ayarlar → Bildirimler. Tercihleri yazar; yerel servisi App içindeki eşitleme kancası kurar. */
export function AgentNotificationsSection(props: { hosts: readonly PairingRecord[] }) {
  const prefs = useSyncExternalStore(
    agentNotificationPrefs.subscribe,
    agentNotificationPrefs.get,
    agentNotificationPrefs.get
  );
  const bridge = isAgentNotificationBridgeAvailable();
  const [status, setStatus] = useState<AgentNotificationStatus>(() =>
    readAgentNotificationStatus()
  );

  const refresh = useCallback(() => setStatus(readAgentNotificationStatus()), []);
  useEffect(() => {
    if (!bridge) return;
    const timer = setInterval(refresh, STATUS_REFRESH_MS);
    window.addEventListener('sovra:resume', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('sovra:resume', refresh);
    };
  }, [bridge, refresh]);

  const update = (patch: Partial<AgentNotificationPrefs>) => {
    agentNotificationPrefs.update(patch);
    // Eşitleme kancası bir sonraki çizimde servisi yapılandırır; durumu kısa süre sonra tazele.
    setTimeout(refresh, 400);
  };

  const enable = (checked: boolean) => {
    if (checked && status.permission === 'denied') requestNotificationPermission();
    update({ enabled: checked });
  };

  const permissionMissing = status.permission === 'denied' || !status.notificationsEnabled;

  return (
    <Section title="Bildirimler" className="set-section">
      {!bridge ? (
        <p className="set-note is-top">
          Arka plan bildirimleri yalnızca Android uygulamasında çalışır.
        </p>
      ) : null}
      <div className="sv-list">
        <SwitchRow
          checked={prefs.enabled}
          disabled={!bridge}
          leading={<BellIcon size={20} />}
          label="Arka plan bildirimleri"
          description="Uygulama kapalıyken de ajan bitirince, hata verince, onay ya da yanıt bekleyince haber ver."
          onChange={enable}
        />
        {bridge && prefs.enabled && permissionMissing ? (
          <Row
            tone="danger"
            leading={<AlertCircleIcon size={20} />}
            title="Bildirim izni kapalı"
            subtitle="Dokun ve Sovra'ya bildirim izni ver"
            chevron
            onClick={() =>
              status.permission === 'denied'
                ? requestNotificationPermission()
                : openNotificationChannelSettings()
            }
          />
        ) : null}
      </div>

      <p className="sv-label set-sublabel">Hangi durumlarda</p>
      <div className="sv-list">
        {AGENT_NOTIFICATION_CATEGORIES.map((category) => (
          <SwitchRow
            key={category.id}
            checked={prefs[category.id]}
            label={category.label}
            description={category.description}
            onChange={(checked) => update({ [category.id]: checked })}
          />
        ))}
        <SwitchRow
          checked={prefs.ongoing}
          label="Çalışan ajanlar kartı"
          description="Süren işleri ve son 15 dakikadaki sonuçları tek kalıcı bildirimde özetler."
          onChange={(checked) => update({ ongoing: checked })}
        />
      </div>
      <p className="set-note">Ekranda açık olan sohbet için ayrıca uyarı gösterilmez.</p>

      {bridge && prefs.enabled && status.batteryOptimized ? (
        <div className="set-callout is-warn">
          <p className="set-callout-title">Pil optimizasyonu bildirimleri geciktirebilir</p>
          <p className="set-callout-text">
            Sovra'yı pil optimizasyonundan muaf tut. Samsung, Xiaomi, Huawei, OnePlus gibi
            cihazlarda üreticinin pil ayarlarında “arka planda çalışmaya izin ver” / “otomatik
            başlat” seçeneğini de aç.
          </p>
          <Button variant="secondary" block onClick={openBatteryOptimizationSettings}>
            Pil ayarlarını aç
          </Button>
        </div>
      ) : null}

      {bridge && prefs.enabled ? (
        <>
          <p className="sv-label set-sublabel">Durum</p>
          <div className="sv-list">
            <Row
              title="Bildirim servisi"
              trailing={
                <span className={`set-value${status.running ? ' is-ok' : ''}`}>
                  {status.running ? 'Çalışıyor' : 'Durdu'}
                </span>
              }
            />
            {props.hosts.map((host) => (
              <Row
                key={host.hostId}
                leading={<LaptopIcon size={18} />}
                title={host.hostName || 'Bilgisayar'}
                subtitle={describeHostNotificationStatus(status.hosts[host.hostId])}
              />
            ))}
          </div>
        </>
      ) : null}

      {bridge ? (
        <div className="sv-list set-gap">
          <Row
            leading={<ExternalLinkIcon size={18} />}
            title="Android bildirim kanalları"
            subtitle="Türleri sistem ayarlarından tek tek sessize al"
            chevron
            onClick={openNotificationChannelSettings}
          />
        </div>
      ) : null}

      <details className="set-details">
        <summary>Bildirim neden gelmeyebilir?</summary>
        <p>
          Telefon eşleşmiş bilgisayarlarına doğrudan bağlı kalır (bulut ya da push servisi yok); bu
          yüzden kalıcı bir bildirim görünür. Uygulamayı “Zorla durdur” ile kapatırsan bildirimler
          uygulamayı yeniden açana dek gelmez. Telefon bilgisayara ulaşamadığında (farklı ağ, tünel
          yok) bildirim de gelmez. Bilgisayarda Ayarlar → Mobil erişim → “Ajan etkinliğini eşleşmiş
          cihazlarla paylaş” kapalıysa liste boş kalır.
        </p>
      </details>
    </Section>
  );
}
