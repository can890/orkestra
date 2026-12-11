import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AppSession } from '@/core/app-session';
import type { ConnectionManager } from '@/core/connection-manager';
import { describeStatus } from '@/core/connection-state';
import { DEFAULT_DISCOVERY_URL } from '@/core/discovery';
import { triggerHaptic } from '@/core/native-bridge';
import { isValidAddress } from '@/core/pairing';
import type { PairingRecord } from '@/core/pairing-store';
import { getThemeMode, setThemeMode, subscribeTheme, type ThemeMode } from '@/core/theme';
import {
  POCKET_TTS_EMOTIONS,
  POCKET_TTS_VOICES,
  TTS_PLAYBACK_RATES,
  VOICE_PREVIEW_SENTENCE,
  formatPlaybackRate,
  voiceSpeech,
} from '@/core/voice-speech';
import type { RemoteApi } from '@/core/wire-client';
import { AgentNotificationsSection, SwitchRow } from '../AgentNotificationsSection';
import { ErrorNote, SovraMark } from '../components';
import { HeySovraSettingsSection } from '../HeySovraSettingsSection';
import { useConnectionStatus } from '../hooks';
import {
  CheckIcon,
  GlobeIcon,
  HeadphonesIcon,
  LaptopIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  ServerIcon,
  ShareIcon,
  ShieldAlertIcon,
  SquareStopIcon,
  TrashIcon,
  VolumeIcon,
  XIcon,
} from '../icons';
import { Button, Chip, Row, Section, Sheet, TopBar, useScrolled } from '../kit';
import { PhoneControlSection } from '../PhoneControlSection';
import { ArtifactSharesSheet, LogHealthSheet, StorageCleanupSheet } from '../SystemExtrasSheets';

declare const __APP_VERSION__: string;

const APP_VERSION =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '1.2.183';

const PROJECT_CHAT_LIMIT_KEY = 'sovra.mobile.projectChatLimit';

type ProjectChatLimitOption = '3' | '5' | '10' | 'all';

const PROJECT_CHAT_LIMIT_OPTIONS: readonly { id: ProjectChatLimitOption; label: string }[] = [
  { id: '3', label: '3' },
  { id: '5', label: '5' },
  { id: '10', label: '10' },
  { id: 'all', label: 'Tümü' },
];

function readProjectChatLimit(): ProjectChatLimitOption {
  try {
    const raw = localStorage.getItem(PROJECT_CHAT_LIMIT_KEY);
    if (raw === '3' || raw === '5' || raw === '10' || raw === 'all') {
      return raw;
    }
  } catch {
    // depolama okunamazsa varsayılana düş
  }
  return '5';
}

type SystemToolSheet = 'storage' | 'health' | 'shares' | null;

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
  api?: RemoteApi;
  record: PairingRecord;
  hosts: PairingRecord[];
  manager: ConnectionManager;
  focusSection?: 'voice';
  onAddHost: () => void;
  /** Eski kenar çubuğu menüsü; artık çizilmez. */
  onOpenMenu?: () => void;
}) {
  const status = useConnectionStatus(props.manager);
  const theme = useSyncExternalStore(subscribeTheme, getThemeMode, getThemeMode);
  const voiceState = useSyncExternalStore(
    voiceSpeech.subscribe,
    voiceSpeech.getState,
    voiceSpeech.getState
  );
  const voiceSectionRef = useRef<HTMLDivElement>(null);
  const { scrolled, onScroll } = useScrolled();
  const [unpairOpen, setUnpairOpen] = useState(false);
  const [addrOpen, setAddrOpen] = useState(false);
  const [customAddr, setCustomAddr] = useState('');
  const [addrError, setAddrError] = useState<string | null>(null);
  const [addrBusy, setAddrBusy] = useState(false);
  const [addrSaved, setAddrSaved] = useState(false);
  const [projectChatLimit, setProjectChatLimit] =
    useState<ProjectChatLimitOption>(readProjectChatLimit);
  const [systemSheet, setSystemSheet] = useState<SystemToolSheet>(null);

  function updateProjectChatLimit(next: ProjectChatLimitOption): void {
    triggerHaptic('light');
    setProjectChatLimit(next);
    try {
      localStorage.setItem(PROJECT_CHAT_LIMIT_KEY, next);
    } catch {
      // yoksay
    }
    window.dispatchEvent(new Event('sovra:prefs-changed'));
  }

  useEffect(() => {
    if (status.kind === 'connected' && props.api) {
      void voiceSpeech.syncFromHost(props.api);
    }
  }, [props.api, status.kind]);

  useEffect(() => {
    if (props.focusSection !== 'voice') return;
    const timer = setTimeout(() => {
      voiceSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
    return () => clearTimeout(timer);
  }, [props.focusSection]);

  const voiceEngineLabel =
    voiceState.engineMode === 'mac-pocket'
      ? 'Mac Pocket TTS Türkçe aktif'
      : voiceState.engineMode === 'mac-cloud'
        ? 'Mac Bulut Sesi aktif'
        : voiceState.engineMode === 'checking'
          ? 'Ses motoru kontrol ediliyor…'
          : 'Cihaz Türkçe Sesi (yedek)';

  const previewPlayback = voiceState.playback?.isPreview ? voiceState.playback : null;

  function toggleVoicePreview(voiceId: string): void {
    triggerHaptic('light');
    if (previewPlayback && previewPlayback.voiceId === voiceId) {
      voiceSpeech.stop();
      return;
    }
    void voiceSpeech.speak(props.api ?? null, '__voice-preview__', VOICE_PREVIEW_SENTENCE, {
      isPreview: true,
      voiceId,
      emotion: voiceState.preferences.localTtsEmotion,
      playbackRate: voiceState.preferences.ttsPlaybackRate,
    });
  }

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

        <Section title="Konuşan Yapay Zeka (Sesli Özet)" className="set-section">
          <div ref={voiceSectionRef} className="voice-set-card">
            <div
              className={`voice-engine-badge${
                voiceState.engineMode === 'mac-pocket'
                  ? ' is-live'
                  : voiceState.engineMode === 'mac-cloud'
                    ? ' is-cloud'
                    : ''
              }`}
              role="status"
            >
              <HeadphonesIcon size={15} />
              <span>{voiceEngineLabel}</span>
            </div>

            <div className="sv-list">
              <SwitchRow
                checked={voiceState.preferences.autoSpeakReplies}
                leading={<VolumeIcon size={20} />}
                label="Yanıt bitince otomatik oku"
                description="Açıkken tamamlanan her yeni asistan özeti kendiliğinden sesli okunur."
                onChange={(checked) =>
                  void voiceSpeech.updatePreferences(props.api ?? null, {
                    autoSpeakReplies: checked,
                  })
                }
              />
            </div>

            <p className="sv-label set-sublabel">Türkçe sesler</p>
            <div className="voice-grid" role="radiogroup" aria-label="Türkçe ses seçimi">
              {POCKET_TTS_VOICES.map((voice) => {
                const selected = voiceState.preferences.localTtsVoice === voice.id;
                const isPreviewing = previewPlayback?.voiceId === voice.id;
                return (
                  <div key={voice.id} className={`voice-pill${selected ? ' is-selected' : ''}`}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 2,
                        padding: 0,
                        border: 0,
                        background: 'transparent',
                        color: 'inherit',
                        textAlign: 'left',
                      }}
                      onClick={() => {
                        triggerHaptic('light');
                        void voiceSpeech.updatePreferences(props.api ?? null, {
                          localTtsVoice: voice.id,
                        });
                      }}
                    >
                      <span style={{ fontSize: 13.5, fontWeight: 650, lineHeight: 1.25 }}>
                        {voice.name}
                      </span>
                      <span
                        style={{
                          fontSize: 11.5,
                          opacity: 0.72,
                          lineHeight: 1.25,
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {voice.description}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`voice-preview-btn${isPreviewing ? ' is-playing' : ''}`}
                      aria-label={
                        isPreviewing
                          ? `${voice.name} önizlemeyi durdur`
                          : `${voice.name} sesini önizle`
                      }
                      title="Önizle"
                      onClick={() => toggleVoicePreview(voice.id)}
                    >
                      {isPreviewing && previewPlayback?.status === 'loading' ? (
                        <span className="spinner xs" aria-hidden="true" />
                      ) : isPreviewing ? (
                        <SquareStopIcon size={14} />
                      ) : (
                        <PlayIcon size={14} />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>

            <p className="sv-label set-sublabel">Konuşma modu</p>
            <div className="voice-mood-row" role="radiogroup" aria-label="Konuşma modu">
              {POCKET_TTS_EMOTIONS.map((mood) => (
                <Chip
                  key={mood.id}
                  selected={voiceState.preferences.localTtsEmotion === mood.id}
                  onClick={() =>
                    void voiceSpeech.updatePreferences(props.api ?? null, {
                      localTtsEmotion: mood.id,
                    })
                  }
                >
                  {mood.label}
                </Chip>
              ))}
            </div>

            <p className="sv-label set-sublabel">Okuma hızı</p>
            <div className="voice-rate-row" role="radiogroup" aria-label="Okuma hızı">
              {TTS_PLAYBACK_RATES.map((rate) => (
                <Chip
                  key={rate}
                  selected={Math.abs(voiceState.preferences.ttsPlaybackRate - rate) < 0.02}
                  onClick={() =>
                    void voiceSpeech.updatePreferences(props.api ?? null, {
                      ttsPlaybackRate: rate,
                    })
                  }
                >
                  {formatPlaybackRate(rate)}
                </Chip>
              ))}
            </div>

            <ErrorNote message={voiceState.lastError} />
            <p className="set-note">
              Seçimler Mac ile eşitlenir; Mac çevrimdışıysa telefon yerleşik Türkçe sesi kullanır.
            </p>
          </div>
        </Section>

        <AgentNotificationsSection hosts={props.hosts} />

        <HeySovraSettingsSection
          hosts={props.hosts}
          api={props.api}
          connection={props.manager.connection}
          connected={status.kind === 'connected'}
        />

        <PhoneControlSection hosts={props.hosts} />

        <Section title="Görünüm" className="set-section">
          <div className="sv-list set-theme">
            <div className="set-appearance-group">
              <span className="set-appearance-label">Tema</span>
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
            <div className="set-appearance-divider" />
            <div className="set-appearance-group">
              <span className="set-appearance-label">Proje Başına Sohbet</span>
              <div
                className="set-limit-chips"
                role="radiogroup"
                aria-label="Proje başına gösterilen sohbet sayısı"
              >
                {PROJECT_CHAT_LIMIT_OPTIONS.map((option) => (
                  <Chip
                    key={option.id}
                    selected={projectChatLimit === option.id}
                    onClick={() => updateProjectChatLimit(option.id)}
                  >
                    {option.label}
                  </Chip>
                ))}
              </div>
            </div>
          </div>
        </Section>

        {props.api ? (
          <Section title="Sistem ve Araçlar" className="set-section">
            <div className="sv-list">
              <Row
                leading={<TrashIcon size={19} />}
                title="Depolama Temizliği"
                subtitle="Çalışma alanları, günlükler ve önbellek boyutu"
                chevron
                onClick={() => {
                  triggerHaptic('light');
                  setSystemSheet('storage');
                }}
              />
              <Row
                leading={<ShieldAlertIcon size={19} />}
                title="Sistem Sağlığı ve Doktor"
                subtitle="Hata grupları ve tek tık masaüstü tanı raporu"
                chevron
                onClick={() => {
                  triggerHaptic('light');
                  setSystemSheet('health');
                }}
              />
              <Row
                leading={<ShareIcon size={19} />}
                title="Yerel Ağ Paylaşımları"
                subtitle="Paylaşılan HTML ve belge bağlantıları"
                chevron
                onClick={() => {
                  triggerHaptic('light');
                  setSystemSheet('shares');
                }}
              />
            </div>
          </Section>
        ) : null}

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

      {props.api ? (
        <>
          <StorageCleanupSheet
            open={systemSheet === 'storage'}
            onClose={() => setSystemSheet(null)}
            api={props.api}
          />
          <LogHealthSheet
            open={systemSheet === 'health'}
            onClose={() => setSystemSheet(null)}
            api={props.api}
          />
          <ArtifactSharesSheet
            open={systemSheet === 'shares'}
            onClose={() => setSystemSheet(null)}
            api={props.api}
          />
        </>
      ) : null}
    </main>
  );
}
