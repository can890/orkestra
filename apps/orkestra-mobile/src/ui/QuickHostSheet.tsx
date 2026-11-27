import type { AppSession } from '@/core/app-session';
import { describeStatus, type ConnectionStatus } from '@/core/connection-state';
import { triggerHaptic } from '@/core/native-bridge';
import type { PairingRecord } from '@/core/pairing-store';
import { GlobeIcon, LaptopIcon, PlusIcon, RefreshIcon } from './icons';
import { Button, IconButton, Option, Sheet } from './kit';

/** Üst çubuktaki bilgisayar adından açılan hızlı bilgisayar değiştirici. */
export function QuickHostSheet(props: {
  open: boolean;
  session: AppSession;
  activeRecord: PairingRecord;
  hosts: PairingRecord[];
  status: ConnectionStatus;
  onAddHost: () => void;
  onClose: () => void;
}) {
  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title="Bilgisayarlar"
      subtitle={describeStatus(props.status)}
      headerAction={
        <IconButton
          label="Bağlantıyı yenile"
          onClick={() => {
            props.session.refresh();
          }}
        >
          <RefreshIcon size={19} />
        </IconButton>
      }
      footer={
        <Button
          variant="secondary"
          block
          leading={<PlusIcon size={17} />}
          onClick={() => {
            props.onClose();
            props.onAddHost();
          }}
        >
          Bilgisayar ekle
        </Button>
      }
    >
      <div role="listbox" aria-label="Bilgisayar seç" className="hs-list">
        {props.hosts.map((host) => {
          const isActive = host.hostId === props.activeRecord.hostId;
          const tunnel = host.addresses.find((a) => a.startsWith('wss://'));
          const tone = !isActive
            ? null
            : props.status.kind === 'connected'
              ? 'ok'
              : props.status.kind === 'failed'
                ? 'err'
                : 'warn';
          return (
            <Option
              key={host.hostId}
              selected={isActive}
              onSelect={() => {
                triggerHaptic('medium');
                if (!isActive) void props.session.switchHost(host.hostId);
                else props.session.refresh();
                props.onClose();
              }}
              leading={
                <span className={`hs-tile${isActive ? ' is-active' : ''}`}>
                  <LaptopIcon size={19} />
                </span>
              }
              title={host.hostName || 'Adsız bilgisayar'}
              subtitle={
                <span className="hs-sub">
                  {tone ? (
                    <>
                      <span className={`set-dot is-${tone}`} aria-hidden="true" />
                      <span>
                        {tone === 'ok' ? 'Bağlı' : tone === 'err' ? 'Ulaşılamadı' : 'Bağlanıyor'}
                      </span>
                      <span className="hs-sep">·</span>
                    </>
                  ) : null}
                  {tunnel ? <GlobeIcon size={12} className="hs-globe" /> : null}
                  <span className="hs-addr mono">
                    {tunnel
                      ? tunnel.replace(/^wss:\/\//, '')
                      : `${host.addresses[0] ?? 'yerel'}:${host.port}`}
                  </span>
                </span>
              }
            />
          );
        })}
      </div>
      <p className="hs-note">
        {props.hosts.length > 1
          ? 'Etkin bilgisayar kapalıysa Sovra açık olana kendiliğinden geçer.'
          : 'İkinci bilgisayarını (Mac / Huawei) ekleyince otomatik geçiş açılır.'}
      </p>
    </Sheet>
  );
}
