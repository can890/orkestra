import { useCallback, useEffect, useState } from 'react';
import {
  describeHeySovraNativeState,
  isHeySovraNativeAvailable,
  openHeySovraDefaultAssistantSettings,
  openHeySovraNotificationListenerSettings,
  readHeySovraNativeStatus,
  requestHeySovraBatteryExemption,
  requestHeySovraOverlayPermission,
  setHeySovraHeadsetTriggerEnabled,
  setHeySovraLocalWakeOnlyEnabled,
  setHeySovraNativeEnabled,
  setHeySovraSpeakWhenLocked,
  subscribeHeySovraNativeEvents,
  type HeySovraNativeStatus,
} from '@/core/hey-sovra';
import type { PairingRecord } from '@/core/pairing-store';
import { SwitchRow } from './AgentNotificationsSection';
import {
  BellIcon,
  HeadphonesIcon,
  LayoutGridIcon,
  MaximizeIcon,
  MicIcon,
  SparklesIcon,
  VolumeIcon,
  ZapIcon,
} from './icons';
import { Button, Row, Section } from './kit';

const REFRESH_INTERVAL_MS = 3_000;

export function resolveHeySovraStatusBadge(status: HeySovraNativeStatus): {
  label: string;
  toneClass: string;
} {
  if (!status.enabled && !status.running) {
    return { label: 'Kapalı', toneClass: '' };
  }
  switch (status.state) {
    case 'error':
      return { label: 'Hata', toneClass: ' is-danger' };
    case 'unsupported':
      return { label: 'Güncelleme', toneClass: ' is-warn' };
    case 'offline':
      return { label: 'Çevrimdışı', toneClass: ' is-warn' };
    case 'listening':
    case 'wake':
    case 'thinking':
    case 'speaking':
      return status.running
        ? { label: 'Aktif', toneClass: ' is-ok' }
        : { label: 'Kapalı', toneClass: '' };
    default:
      return status.running
        ? { label: 'Aktif', toneClass: ' is-ok' }
        : { label: 'Kapalı', toneClass: '' };
  }
}

/**
 * Ayarlar → Hey Sovra · Sesli Asistan kartı:
 * Ekran kapalıyken sesli uyanma anahtarı, canlı servis durumu, üstte gösterme izni,
 * pil kısıtlaması muafiyeti ve Xiaomi HyperOS kurulum ipuçları.
 */
export function HeySovraSettingsSection(props: { hosts: readonly PairingRecord[] }) {
  const bridge = isHeySovraNativeAvailable();
  const [status, setStatus] = useState<HeySovraNativeStatus>(() => readHeySovraNativeStatus());

  const refresh = useCallback(() => {
    setStatus(readHeySovraNativeStatus());
  }, []);

  useEffect(() => {
    if (!bridge) return;
    refresh();
    const unsub = subscribeHeySovraNativeEvents((next) => setStatus(next));
    const timer = setInterval(refresh, REFRESH_INTERVAL_MS);
    window.addEventListener('sovra:resume', refresh);
    return () => {
      unsub();
      clearInterval(timer);
      window.removeEventListener('sovra:resume', refresh);
    };
  }, [bridge, refresh]);

  const badge = resolveHeySovraStatusBadge(status);
  const overlayGranted = status.hasOverlayPermission !== false;

  return (
    <Section title="Hey Sovra · Sesli Asistan" className="set-section">
      {!bridge ? (
        <p className="set-note is-top">
          Ekran kapalıyken sesli uyanma yalnızca Android uygulamasında çalışır.
        </p>
      ) : null}

      <div className="sv-list">
        <SwitchRow
          checked={status.enabled}
          disabled={!bridge}
          leading={<MicIcon size={20} />}
          label="Ekran kapalıyken Hey Sovra ile uyan"
          description="Telefon kilitliyken veya uygulama kapalıyken “Hey Sovra” deyince yanıt verir ve proje işi başlatabilir."
          onChange={(checked) => {
            const next = setHeySovraNativeEnabled(checked, props.hosts);
            setStatus(next);
            setTimeout(refresh, 400);
          }}
        />

        {bridge && status.enabled ? (
          <SwitchRow
            checked={status.speakWhenLocked}
            leading={<VolumeIcon size={19} />}
            label="Kilitli ekranda sesli yanıtla"
            description="Ekran kapalıyken gelen yanıtları hoparlör veya kulaklıktan otomatik okur."
            onChange={(checked) => {
              setStatus(setHeySovraSpeakWhenLocked(checked));
            }}
          />
        ) : null}

        {bridge ? (
          <SwitchRow
            checked={status.localWakeOnlyEnabled === true}
            leading={<MicIcon size={18} />}
            label="Cihaz içi düşük veri uyanma"
            description={
              status.onDeviceWakeAvailable === false
                ? 'Ortam gürültüsü yerelde elenir; bu cihazda yerleşik konuşma modeli bulunmadığı için DSP filtreli kontrole düşer.'
                : '“Hey Sovra” telefondaki cihaz içi motorla doğrulanana kadar ağa sıfır ses gönderilir.'
            }
            onChange={(checked) => {
              setStatus(setHeySovraLocalWakeOnlyEnabled(checked));
            }}
          />
        ) : null}

        {bridge ? (
          <Row
            leading={<MaximizeIcon size={18} />}
            title="Diğer uygulamaların üstünde göster"
            subtitle={
              overlayGranted
                ? 'Başka bir uygulamadayken kayan Hey Sovra alt paneli açılabilir.'
                : 'Başka uygulamalardayken kayan yanıt panelini görmek için izin ver.'
            }
            trailing={
              overlayGranted ? (
                <span className="set-value is-ok">İzinli</span>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    requestHeySovraOverlayPermission();
                  }}
                >
                  İzin ver
                </Button>
              )
            }
          />
        ) : null}

        {bridge ? (
          <Row
            leading={<SparklesIcon size={18} />}
            title="Varsayılan Asistan olarak ayarla"
            subtitle="Güç tuşuna uzun basınca veya köşeden kaydırınca doğrudan Hey Sovra açılsın."
            trailing={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  openHeySovraDefaultAssistantSettings();
                }}
              >
                Ayarla
              </Button>
            }
          />
        ) : null}

        {bridge ? (
          <Row
            leading={<LayoutGridIcon size={18} />}
            title="Hızlı Ayarlar kutucuğu hazır"
            subtitle="Üst paneli aşağı çekip Düzenle'den “Hey Sovra” kutucuğunu ekleyebilir, uygulama simgesine uzun basıp “Hey Sovra Dinle” kısayolunu kullanabilirsin."
            trailing={<span className="set-value is-ok">Hazır</span>}
          />
        ) : null}

        {bridge ? (
          <SwitchRow
            checked={status.headsetTriggerEnabled === true}
            leading={<HeadphonesIcon size={18} />}
            label="Kulaklık sesli komut tuşu"
            description="Bluetooth kulaklıktaki sesli asistan tuşuyla Hey Sovra'yı uyandırır; normal müzik oynat/duraklat tuşlarına dokunmaz."
            onChange={(checked) => {
              setStatus(setHeySovraHeadsetTriggerEnabled(checked));
            }}
          />
        ) : null}

        {bridge ? (
          <Row
            leading={<BellIcon size={18} />}
            title="Bildirim okuma erişimi"
            subtitle={
              status.hasNotificationListenerAccess
                ? '“Bildirimlerimi oku” dediğinde anlık bildirimleri özetleyebilir.'
                : 'İsteğe bağlı: “bildirimlerimi oku” komutu için Android Bildirim Erişimi ver.'
            }
            trailing={
              status.hasNotificationListenerAccess ? (
                <span className="set-value is-ok">İzinli</span>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    openHeySovraNotificationListenerSettings();
                  }}
                >
                  İzin ver
                </Button>
              )
            }
          />
        ) : null}

        {bridge ? (
          <Row
            leading={<ZapIcon size={18} />}
            title="Canlı durum"
            subtitle={describeHeySovraNativeState(status)}
            trailing={<span className={`set-value${badge.toneClass}`}>{badge.label}</span>}
          />
        ) : null}
      </div>

      {bridge && status.enabled && !status.ignoringBatteryOptimizations ? (
        <div className="set-callout is-warn">
          <p className="set-callout-title">Pil kısıtlaması dinlemeyi durdurabilir</p>
          <p className="set-callout-text">
            Ekran uzun süre kapalı kaldığında Android servisi uyutmasın diye Sovra için pil
            kısıtlamasını kaldır.
          </p>
          <Button
            variant="secondary"
            block
            onClick={() => {
              requestHeySovraBatteryExemption();
            }}
          >
            Pil kısıtlamasını kaldır
          </Button>
        </div>
      ) : null}

      {bridge ? (
        <details className="set-details">
          <summary>Xiaomi / HyperOS arka plan kurulum ipuçları</summary>
          <p className="set-note">
            Xiaomi, Redmi veya POCO (HyperOS / MIUI) cihazlarda servisin uykuda kapanmaması ve
            kayan panelden görevin açılabilmesi için Uygulama Bilgisi ekranından şu üç izni aç:
          </p>
          <p className="set-note">
            1. <strong>Otomatik başlatma (Autostart)</strong>: Açık
            <br />
            2. <strong>Pil tasarrufu</strong>: Kısıtlama yok (No restrictions)
            <br />
            3. <strong>Diğer izinler → Arka planda açılır pencere göster</strong>: İzin ver
          </p>
        </details>
      ) : null}

      <p className="set-note">
        Ortam sessizken bilgisayara hiç ses gönderilmez; yalnızca konuşma algılandığında şifreli
        bağlantıyla kontrol edilir.
      </p>
    </Section>
  );
}
