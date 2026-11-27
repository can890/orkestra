import { useState, useSyncExternalStore } from 'react';
import type { AppSession } from '@/core/app-session';
import type { ConnectionManager } from '@/core/connection-manager';
import { describeStatus } from '@/core/connection-state';
import { DEFAULT_DISCOVERY_URL } from '@/core/discovery';
import { isValidAddress } from '@/core/pairing';
import type { PairingRecord } from '@/core/pairing-store';
import { getThemeMode, setThemeMode, subscribeTheme, type ThemeMode } from '@/core/theme';
import { AgentNotificationsSection } from '../AgentNotificationsSection';
import { ErrorNote, SovraMark } from '../components';
import { useConnectionStatus } from '../hooks';
import {
  CheckIcon,
  GlobeIcon,
  LaptopIcon,
  PlusIcon,
  RefreshIcon,
  ServerIcon,
  XIcon,
} from '../icons';
import { Button, Chip, Row, Section, Sheet, TopBar, useScrolled } from '../kit';
import { PhoneControlSection } from '../PhoneControlSection';

declare const __APP_VERSION__: string;

const APP_VERSION =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '1.2.88';

const THEME_OPTIONS: readonly { id: ThemeMode; label: string }[] = [
  { id: 'dark', label: 'Koyu' },
  { id: 'light', label: 'Açık' },
  { id: 'system', label: 'Sistem' },
];

function formatEndpoint(address: string, port: number): string {
  if (address.startsWith('wss://') || address.startsWith('ws://')) {
    return address;
  }
  return `${address}:${port}`;
}

function hostEndpoint(host: PairingRecord): string {
  const tunnel = host.addresses.find((a) => a.startsWith('wss://'));
  return tunnel ? tunnel.replace(/^wss:\/\//, '') : `${host.addresses[0] ?? 'yerel'}:${host.port}`;
}

export function SettingsScreen(props: {
  session: AppSession;
  record: PairingRecord;
  hosts: PairingRecord[];
  manager: ConnectionManager;
  onAddHost: () => void;
  /** Eski kenar çubuğu menüsü; artık çizilmez. */
  onOpenMenu?: () => void;
}) {
  const status = useConnectionStatus(props.manager);
  const theme = useSyncExternalStore(subscribeTheme, getThemeMode, getThemeMode);
  const { scrolled, onScroll } = useScrolled();
  const [unpairOpen, setUnpairOpen] = useState(false);
  const [addrOpen, setAddrOpen] = useState(false);
  const [customAddr, setCustomAddr] = useState('');
  const [addrError, setAddrError] = useState<string | null>(null);
  const [addrBusy, setAddrBusy] = useState(false);
  const [addrSaved, setAddrSaved] = useState(false);

  const hasDiscovery = Boolean(props.record.discoveryUrl ?? DEFAULT_DISCOVERY_URL);
  const statusTone = status.kind === 'connected' ? 'ok' : status.kind === 'failed' ? 'err' : 'warn';
  const activeName = props.record.hostName || 'Adsız bilgisayar';

  async function handleAddAddress(): Promise<void> {
    const trimmed = customAddr.trim();
    if (!isValidAddress(trimmed)) {
      setAddrError('Geçerli bir IP, alan adı ya da wss:// tünel adresi gir.');
      return;
    }
    setAddrError(null);
    setAddrBusy(true);
    const ok = await props.session.addAddress(props.record.hostId, trimmed);
    setAddrBusy(false);
    if (ok) {
      setCustomAddr('');
      setAddrOpen(false);
      setAddrSaved(true);
      setTimeout(() => setAddrSaved(false), 2500);
    } else {
      setAddrError('Adres kaydedilemedi.');
    }
  }

  return (
    <main className="sv-screen set-screen">
      <TopBar large scrolled={scrolled} title="Ayarlar" />

      <div className="sv-scroll set-scroll" onScroll={onScroll}>
        <Section title="Bilgisayarlar" className="set-section">
          <div className="sv-list">
            {props.hosts.map((host) => {
              const isActive = host.hostId === props.record.hostId;
              return (
                <Row
                  key={host.hostId}
                  className={`set-host${isActive ? ' is-active' : ''}`}
                  ariaLabel={`${host.hostName || 'Adsız bilgisayar'}${isActive ? ', etkin' : ', geçmek için dokun'}`}
                  onClick={() => {
                    if (isActive) props.session.refresh();
                    else void props.session.switchHost(host.hostId);
                  }}
                  leading={
                    <span className={`set-tile${isActive ? ' is-active' : ''}`}>
                      <LaptopIcon size={19} />
                    </span>
                  }
                  title={host.hostName || 'Adsız bilgisayar'}
                  subtitle={
                    isActive ? (
                      <>
                        <span className={`set-dot is-${statusTone}`} aria-hidden="true" />
                        <span className="set-ellipsis">
                          {status.kind === 'connected' ? 'Bağlı' : describeStatus(status)}
                        </span>
                      </>
                    ) : (
                      <span className="set-ellipsis mono">{hostEndpoint(host)}</span>
                    )
                  }
                  trailing={
                    isActive ? (
                      <span className="set-check" aria-hidden="true">
                        <CheckIcon size={18} />
                      </span>
                    ) : (
                      <span className="set-switch-label">Geç</span>
                    )
                  }
                />
              );
            })}
            <Row
              tone="accent"
              leading={
                <span className="set-tile is-add">
                  <PlusIcon size={19} />
                </span>
              }
              title="Bilgisayar ekle"
              onClick={props.onAddHost}
            />
          </div>
          <p className="set-note">
            {props.hosts.length > 1
              ? 'Etkin bilgisayar kapalıysa telefon açık olana kendiliğinden geçer.'
              : 'Mac ve Huawei’yi birlikte eklersen biri kapalıyken telefon diğerine geçer.'}
          </p>
          <div className="sv-list set-gap">
            <Row
              tone="danger"
              leading={<XIcon size={19} />}
              title={
                props.hosts.length > 1 ? `“${activeName}” eşleşmesini kaldır` : 'Eşleşmeyi kaldır'
              }
              onClick={() => setUnpairOpen(true)}
            />
          </div>
        </Section>

        <Section title="Bağlantı" className="set-section">
          <div className="sv-list">
            <Row
              leading={<span className={`set-dot is-lg is-${statusTone}`} aria-hidden="true" />}
              title={describeStatus(status)}
              subtitle="Bağlantı durumu"
            />
            <Row
              leading={<ServerIcon size={19} />}
              title="Uç noktalar"
              subtitle={
                <span className="set-endpoints mono">
                  {props.record.addresses
                    .map((address) => formatEndpoint(address, props.record.port))
                    .join('\n')}
                </span>
              }
              className="set-endpoints-row"
            />
            <Row
              leading={<GlobeIcon size={19} />}
              title="Otomatik tünel keşfi"
              subtitle="Dış ağda (5G) tüneli kendisi bulur"
              trailing={
                <span className={`set-value${hasDiscovery ? ' is-ok' : ''}`}>
                  {hasDiscovery ? 'Açık' : 'Kapalı'}
                </span>
              }
            />
            <Row
              leading={<PlusIcon size={19} />}
              title={addrSaved ? 'Adres eklendi' : 'Tünel adresi ekle'}
              subtitle="wss://… ya da IP adresi"
              chevron
              onClick={() => {
                setAddrError(null);
                setAddrOpen(true);
              }}
            />
            <Row
              leading={<RefreshIcon size={19} />}
              title="Bağlantıyı yenile"
              onClick={() => props.session.refresh()}
            />
          </div>
        </Section>

        <AgentNotificationsSection hosts={props.hosts} />

        <PhoneControlSection hosts={props.hosts} />

        <Section title="Görünüm" className="set-section">
          <div className="sv-list set-theme">
            <div className="set-theme-chips" role="radiogroup" aria-label="Tema">
              {THEME_OPTIONS.map((option) => (
                <Chip
                  key={option.id}
                  selected={theme === option.id}
                  onClick={() => setThemeMode(option.id)}
                >
                  {option.label}
                </Chip>
              ))}
            </div>
          </div>
        </Section>

        <Section title="Hakkında" className="set-section">
          <div className="sv-list">
            <Row
              leading={<SovraMark size={36} />}
              title="Sovra"
              subtitle={`Sürüm ${APP_VERSION}`}
            />
          </div>
        </Section>
      </div>

      <Sheet
        open={addrOpen}
        onClose={() => {
          if (!addrBusy) setAddrOpen(false);
        }}
        title="Tünel adresi ekle"
        subtitle={activeName}
        footer={
          <Button
            variant="primary"
            size="lg"
            block
            busy={addrBusy}
            disabled={!customAddr.trim()}
            onClick={() => void handleAddAddress()}
          >
            Ekle
          </Button>
        }
      >
        <div className="set-sheet">
          <input
            type="text"
            className="sv-field mono"
            value={customAddr}
            placeholder="wss://….trycloudflare.com veya IP"
            aria-label="Adres"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => setCustomAddr(e.target.value)}
          />
          <ErrorNote message={addrError} />
          <p className="set-note">
            Bilgisayar farklı bir ağdayken bu adres üzerinden bağlanılır. Adres bu bilgisayarın
            mevcut uç noktalarına eklenir.
          </p>
        </div>
      </Sheet>

      <Sheet
        open={unpairOpen}
        onClose={() => setUnpairOpen(false)}
        title="Eşleşme kaldırılsın mı?"
        subtitle={activeName}
        footer={
          <>
            <Button variant="secondary" block onClick={() => setUnpairOpen(false)}>
              Vazgeç
            </Button>
            <Button
              variant="danger"
              block
              onClick={() => {
                setUnpairOpen(false);
                void props.session.removeHost(props.record.hostId);
              }}
            >
              Evet, kaldır
            </Button>
          </>
        }
      >
        <p className="set-sheet-text">
          Bu bilgisayarın şifreleme anahtarı telefondan silinir. Yeniden bağlanmak için tekrar
          eşleştirmen gerekir.
        </p>
      </Sheet>
    </main>
  );
}
