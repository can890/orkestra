import { useCallback, useEffect, useState } from 'react';
import {
  describeHeySovraNativeState,
  isHeySovraNativeAvailable,
  readHeySovraNativeStatus,
  requestHeySovraBatteryExemption,
  setHeySovraNativeEnabled,
  setHeySovraSpeakWhenLocked,
  subscribeHeySovraNativeEvents,
  type HeySovraNativeStatus,
} from '@/core/hey-sovra';
import type { PairingRecord } from '@/core/pairing-store';
import { SwitchRow } from './AgentNotificationsSection';
import { MicIcon, VolumeIcon, ZapIcon } from './icons';
import { Button, Row, Section } from './kit';

const REFRESH_INTERVAL_MS = 3_000;

/**
 * Ayarlar → Hey Sovra · Sesli Asistan kartı:
 * Ekran kapalıyken sesli uyanma anahtarı, canlı servis durumu ve pil kısıtlaması muafiyeti.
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

  const statusToneClass =
    status.running && status.state === 'listening'
      ? ' is-ok'
      : status.state === 'error'
        ? ''
        : '';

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
          <Row
            leading={<ZapIcon size={18} />}
            title="Canlı durum"
            subtitle={describeHeySovraNativeState(status)}
            trailing={
              <span className={`set-value${statusToneClass}`}>
                {status.running ? 'Aktif' : 'Kapalı'}
              </span>
            }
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

      <p className="set-note">
        Ortam sessizken bilgisayara hiç ses gönderilmez; yalnızca konuşma algılandığında şifreli
        bağlantıyla kontrol edilir.
      </p>
    </Section>
  );
}
