import { useCallback, useEffect, useRef, useState } from 'react';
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
  type HeySovraConnection,
  type HeySovraNativeStatus,
} from '@/core/hey-sovra';
import { triggerHaptic } from '@/core/native-bridge';
import type { PairingRecord } from '@/core/pairing-store';
import {
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { SwitchRow } from './AgentNotificationsSection';
import { ErrorNote } from './components';
import {
  BellIcon,
  HeadphonesIcon,
  LayoutGridIcon,
  MaximizeIcon,
  MicIcon,
  ShieldAlertIcon,
  SparklesIcon,
  VolumeIcon,
  ZapIcon,
} from './icons';
import { Button, Chip, Row, Section } from './kit';

type SpeakerLockStrictness = 'loose' | 'normal' | 'strict';

const STRICTNESS_OPTIONS: readonly { id: SpeakerLockStrictness; label: string }[] = [
  { id: 'loose', label: 'Gevşek' },
  { id: 'normal', label: 'Normal' },
  { id: 'strict', label: 'Sıkı' },
];

type RemoteSpeakerLockState = {
  enabled: boolean;
  strictness: SpeakerLockStrictness;
  enrolled: boolean;
};

function parseSpeakerLockState(raw: unknown): RemoteSpeakerLockState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawStrict = rec['speakerLockStrictness'];
  const strictness: SpeakerLockStrictness =
    rawStrict === 'loose' || rawStrict === 'strict' ? rawStrict : 'normal';
  return {
    enabled: rec['speakerLockEnabled'] === true,
    strictness,
    enrolled: rec['speakerEnrolled'] === true,
  };
}

type VacuumConfigSummary = {
  configured: boolean;
  name?: string;
  model?: string;
  did?: string;
  localIp?: string;
  supportsMop?: boolean;
  supportsFan?: boolean;
  lanCandidate?: { ip: string; did: string; hostname?: string } | null;
};

type VacuumDeviceSummary = {
  did: string;
  name: string;
  model: string;
  localIp: string;
  isVacuum: boolean;
};

type VacuumQrStartResult =
  | { ok: true; sessionId: string; qrDataUrl: string; loginUrl: string; expiresAt: number }
  | { ok: false; error: string };

type VacuumQrPollResult = {
  status: 'waiting' | 'fetching_devices' | 'completed' | 'expired' | 'error';
  error?: string;
  devices?: VacuumDeviceSummary[];
  selected?: VacuumConfigSummary;
};

type VacuumActionResult = {
  ok: boolean;
  summary: string;
};

const FAN_OPTIONS: readonly { id: 'quiet' | 'standard' | 'strong' | 'turbo'; label: string }[] = [
  { id: 'quiet', label: 'Sessiz' },
  { id: 'standard', label: 'Standart' },
  { id: 'strong', label: 'Güçlü' },
  { id: 'turbo', label: 'Turbo' },
];

const MOP_OPTIONS: readonly { id: 'sweep' | 'sweep_and_mop' | 'mop'; label: string }[] = [
  { id: 'sweep', label: 'Süpür' },
  { id: 'sweep_and_mop', label: 'Süpür + Paspas' },
  { id: 'mop', label: 'Paspas' },
];

function openExternalUrlSafe(rawUrl: string): void {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
    }
  } catch {
    // Geçersiz URL açılmaz.
  }
}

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
export function HeySovraSettingsSection(props: {
  hosts: readonly PairingRecord[];
  api?: RemoteApi;
  connection?: HeySovraConnection;
  connected?: boolean;
}) {
  const bridge = isHeySovraNativeAvailable();
  const [status, setStatus] = useState<HeySovraNativeStatus>(() => readHeySovraNativeStatus());
  const [speakerLock, setSpeakerLock] = useState<RemoteSpeakerLockState | null>(null);
  const [speakerBusy, setSpeakerBusy] = useState(false);
  const [speakerError, setSpeakerError] = useState<string | null>(null);

  const [vacuumConfig, setVacuumConfig] = useState<VacuumConfigSummary | null>(null);
  const [vacuumBusy, setVacuumBusy] = useState(false);
  const [vacuumQr, setVacuumQr] = useState<{
    sessionId: string;
    qrDataUrl: string;
    loginUrl: string;
    status: 'waiting' | 'fetching_devices';
  } | null>(null);
  const [vacuumDevices, setVacuumDevices] = useState<VacuumDeviceSummary[]>([]);
  const [vacuumManualOpen, setVacuumManualOpen] = useState(false);
  const [vacuumIp, setVacuumIp] = useState('');
  const [vacuumToken, setVacuumToken] = useState('');
  const [vacuumNote, setVacuumNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const vacuumPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  type SmartHomeProviderId =
    | 'google_home'
    | 'xiaomi'
    | 'smart_life'
    | 'smartthings'
    | 'haier_hon'
    | 'beko_homewhiz'
    | 'icsee';
  type SmartHomePublicState = {
    providers: Array<{
      provider: SmartHomeProviderId;
      connected: boolean;
      label: string;
      accountHint?: string;
      deviceCount: number;
    }>;
    devices: Array<{
      id: string;
      provider: SmartHomeProviderId;
      kind: string;
      name: string;
      model?: string;
    }>;
  };
  const [smartHomeState, setSmartHomeState] = useState<SmartHomePublicState | null>(null);
  const [smartHomeOpen, setSmartHomeOpen] = useState(false);
  const [smartHomeSetup, setSmartHomeSetup] = useState<SmartHomeProviderId | null>(null);
  const [smartHomeBusy, setSmartHomeBusy] = useState(false);
  const [smartHomeNote, setSmartHomeNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [smartHomeQr, setSmartHomeQr] = useState<{
    provider: 'xiaomi' | 'smart_life';
    sessionId: string;
    qrDataUrl: string;
    loginUrl?: string;
    status: string;
  } | null>(null);
  const [ghClientId, setGhClientId] = useState('');
  const [ghClientSecret, setGhClientSecret] = useState('');
  const [ghOAuthSession, setGhOAuthSession] = useState<{
    sessionId: string;
    authUrl: string;
    redirectUri: string;
    status: string;
  } | null>(null);
  const [slUserCode, setSlUserCode] = useState('');
  const [stToken, setStToken] = useState('');
  const [honEmail, setHonEmail] = useState('');
  const [honPass, setHonPass] = useState('');
  const [bekoEmail, setBekoEmail] = useState('');
  const [bekoPass, setBekoPass] = useState('');
  const smartHomePollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopSmartHomePolling = useCallback(() => {
    if (smartHomePollRef.current) {
      clearInterval(smartHomePollRef.current);
      smartHomePollRef.current = null;
    }
  }, []);

  const stopVacuumPolling = useCallback(() => {
    if (vacuumPollRef.current) {
      clearInterval(vacuumPollRef.current);
      vacuumPollRef.current = null;
    }
  }, []);

  const callHeySovra = useCallback(
    async (path: string, input: unknown) => {
      if (props.connection) {
        return unwrapResult(await props.connection.call(path, input));
      }
      if (props.api) {
        const rawCall = props.api.call as (p: string, i: unknown) => Promise<unknown>;
        return unwrapResult(await rawCall(path, input));
      }
      throw new Error('Bağlantı yok');
    },
    [props.api, props.connection]
  );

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

  const canSyncRemote = Boolean(props.connected && (props.connection || props.api));

  useEffect(() => {
    if (!canSyncRemote) return;
    let active = true;
    void callHeySovra('heySovra.getState', { channel: 'mobile' })
      .then((res) => {
        if (!active) return;
        const parsed = parseSpeakerLockState(res);
        if (parsed) {
          setSpeakerLock(parsed);
          setSpeakerError(null);
        }
      })
      .catch(() => {
        // Eski Mac'lerde veya geçici kopmada sessizce gizle.
        if (active) setSpeakerLock(null);
      });
    return () => {
      active = false;
    };
  }, [canSyncRemote, callHeySovra]);

  useEffect(() => {
    if (!canSyncRemote) {
      setVacuumConfig(null);
      stopVacuumPolling();
      setVacuumQr(null);
      setSmartHomeState(null);
      stopSmartHomePolling();
      setSmartHomeQr(null);
      return;
    }
    let active = true;
    void callHeySovra('heySovra.smartHomeGetState', undefined)
      .then((res) => {
        if (!active || !res || typeof res !== 'object') return;
        setSmartHomeState(res as SmartHomePublicState);
      })
      .catch(() => {
        if (active) setSmartHomeState(null);
      });
    void callHeySovra('heySovra.vacuumGetConfig', { scanLan: true })
      .then((res) => {
        if (!active || !res || typeof res !== 'object') return;
        const parsed = res as VacuumConfigSummary;
        setVacuumConfig(parsed);
        if (!parsed.configured && parsed.lanCandidate?.ip) {
          setVacuumIp((prev) => prev || parsed.lanCandidate?.ip || '');
        }
      })
      .catch(() => {
        // Eski Mac sürümünde süpürge prosedürü yoksa sessizce gizle.
        if (active) setVacuumConfig(null);
      });
    return () => {
      active = false;
      stopVacuumPolling();
      stopSmartHomePolling();
    };
  }, [canSyncRemote, callHeySovra, stopVacuumPolling, stopSmartHomePolling]);

  async function startVacuumPairing(): Promise<void> {
    if (!canSyncRemote || vacuumBusy) return;
    triggerHaptic('light');
    stopVacuumPolling();
    setVacuumNote(null);
    setVacuumDevices([]);
    setVacuumBusy(true);
    try {
      const started = (await callHeySovra(
        'heySovra.vacuumStartQrPairing',
        undefined
      )) as VacuumQrStartResult;
      if (!started?.ok) {
        setVacuumNote({ tone: 'error', text: started?.error || 'Xiaomi girişi başlatılamadı.' });
        return;
      }
      setVacuumQr({
        sessionId: started.sessionId,
        qrDataUrl: started.qrDataUrl,
        loginUrl: started.loginUrl,
        status: 'waiting',
      });
      vacuumPollRef.current = setInterval(() => {
        void callHeySovra('heySovra.vacuumPollQrPairing', { sessionId: started.sessionId })
          .then((raw) => {
            const polled = raw as VacuumQrPollResult;
            if (polled.status === 'waiting' || polled.status === 'fetching_devices') {
              setVacuumQr((prev) =>
                prev
                  ? { ...prev, status: polled.status as 'waiting' | 'fetching_devices' }
                  : null
              );
              return;
            }
            stopVacuumPolling();
            setVacuumQr(null);
            if (polled.status === 'completed' && polled.selected) {
              setVacuumConfig(polled.selected);
              if (polled.devices && polled.devices.length > 1) {
                setVacuumDevices(polled.devices);
              }
              setVacuumNote({
                tone: 'ok',
                text: `${polled.selected.name ?? 'Akıllı süpürge'} bağlandı. Artık “Hey Sovra, evi süpür” diyebilirsin.`,
              });
            } else {
              setVacuumNote({
                tone: 'error',
                text: polled.error || 'Eşleştirme tamamlanamadı, tekrar dene.',
              });
            }
          })
          .catch(() => {
            stopVacuumPolling();
            setVacuumQr(null);
            setVacuumNote({ tone: 'error', text: 'Eşleştirme durumu alınamadı.' });
          });
      }, 2_000);
    } catch (cause) {
      setVacuumNote({ tone: 'error', text: describeCallError(cause) });
    } finally {
      setVacuumBusy(false);
    }
  }

  async function runVacuumAction(payload: {
    action:
      | 'start'
      | 'pause'
      | 'stop'
      | 'dock'
      | 'status'
      | 'battery'
      | 'set_fan'
      | 'set_mop'
      | 'locate'
      | 'inspect'
      | 'consumables'
      | 'history'
      | 'rooms'
      | 'clean_room'
      | 'set_volume'
      | 'set_repeat'
      | 'set_mop_route'
      | 'set_dnd';
    fanLevel?: 'quiet' | 'standard' | 'strong' | 'turbo';
    mopMode?: 'sweep' | 'mop' | 'sweep_and_mop';
  }): Promise<void> {
    if (!canSyncRemote || vacuumBusy) return;
    triggerHaptic('light');
    setVacuumBusy(true);
    setVacuumNote(null);
    try {
      const res = (await callHeySovra('heySovra.vacuumAction', payload)) as VacuumActionResult;
      setVacuumNote({ tone: res.ok ? 'ok' : 'error', text: res.summary });
    } catch (cause) {
      setVacuumNote({ tone: 'error', text: describeCallError(cause) });
    } finally {
      setVacuumBusy(false);
    }
  }

  async function saveVacuumManual(): Promise<void> {
    if (!canSyncRemote || vacuumBusy) return;
    triggerHaptic('light');
    setVacuumBusy(true);
    setVacuumNote(null);
    try {
      const res = (await callHeySovra('heySovra.vacuumSaveManualConfig', {
        ip: vacuumIp.trim(),
        token: vacuumToken.trim(),
      })) as { ok: boolean; error?: string; config?: VacuumConfigSummary };
      if (res.ok && res.config) {
        setVacuumConfig(res.config);
        setVacuumManualOpen(false);
        setVacuumToken('');
        setVacuumNote({ tone: 'ok', text: 'Süpürge bağlantısı kaydedildi.' });
      } else {
        setVacuumNote({ tone: 'error', text: res.error || 'Bağlantı kaydedilemedi.' });
      }
    } catch (cause) {
      setVacuumNote({ tone: 'error', text: describeCallError(cause) });
    } finally {
      setVacuumBusy(false);
    }
  }

  async function selectVacuumDevice(did: string): Promise<void> {
    if (!canSyncRemote || vacuumBusy) return;
    triggerHaptic('light');
    setVacuumBusy(true);
    setVacuumNote(null);
    try {
      const res = (await callHeySovra('heySovra.vacuumSelectDevice', { did })) as {
        ok: boolean;
        error?: string;
        config?: VacuumConfigSummary;
      };
      if (res.ok && res.config) {
        setVacuumConfig(res.config);
        setVacuumNote({ tone: 'ok', text: `${res.config.name ?? 'Süpürge'} seçildi.` });
      } else {
        setVacuumNote({ tone: 'error', text: res.error || 'Cihaz seçilemedi.' });
      }
    } catch (cause) {
      setVacuumNote({ tone: 'error', text: describeCallError(cause) });
    } finally {
      setVacuumBusy(false);
    }
  }

  async function disconnectVacuum(): Promise<void> {
    if (!canSyncRemote || vacuumBusy) return;
    triggerHaptic('light');
    stopVacuumPolling();
    setVacuumQr(null);
    setVacuumBusy(true);
    setVacuumNote(null);
    try {
      const res = (await callHeySovra('heySovra.vacuumClearConfig', undefined)) as VacuumConfigSummary;
      setVacuumConfig(res);
      setVacuumDevices([]);
      setVacuumNote({ tone: 'ok', text: 'Akıllı süpürge bağlantısı kaldırıldı.' });
    } catch (cause) {
      setVacuumNote({ tone: 'error', text: describeCallError(cause) });
    } finally {
      setVacuumBusy(false);
    }
  }

  function pollSmartHomeQr(provider: 'xiaomi' | 'smart_life', sessionId: string): void {
    stopSmartHomePolling();
    smartHomePollRef.current = setInterval(() => {
      void callHeySovra('heySovra.smartHomePollQr', { sessionId })
        .then((raw) => {
          const poll = raw as {
            status: string;
            error?: string;
            devices?: unknown[];
            state?: SmartHomePublicState;
          };
          if (poll.status === 'completed') {
            stopSmartHomePolling();
            setSmartHomeQr(null);
            setSmartHomeSetup(null);
            if (poll.state) setSmartHomeState(poll.state);
            setSmartHomeNote({
              tone: 'ok',
              text: `${provider === 'xiaomi' ? 'Xiaomi Home' : 'Smart Life'} bağlandı (${poll.devices?.length ?? 0} cihaz).`,
            });
          } else if (poll.status === 'expired' || poll.status === 'error') {
            stopSmartHomePolling();
            setSmartHomeQr(null);
            setSmartHomeNote({ tone: 'error', text: poll.error || 'Eşleştirme tamamlanamadı.' });
          } else {
            setSmartHomeQr((prev) => (prev ? { ...prev, status: poll.status } : prev));
          }
        })
        .catch(() => {});
    }, 2_000);
  }

  async function runSmartHomeAction(input: Record<string, unknown>): Promise<void> {
    if (!canSyncRemote || smartHomeBusy) return;
    triggerHaptic('light');
    setSmartHomeBusy(true);
    setSmartHomeNote(null);
    try {
      const res = (await callHeySovra('heySovra.smartHomeAction', input)) as {
        ok: boolean;
        summary: string;
      };
      setSmartHomeNote({ tone: res.ok ? 'ok' : 'error', text: res.summary });
    } catch (cause) {
      setSmartHomeNote({ tone: 'error', text: describeCallError(cause) });
    } finally {
      setSmartHomeBusy(false);
    }
  }

  async function startGoogleHomeOAuth(): Promise<void> {
    if (!canSyncRemote || smartHomeBusy) return;
    triggerHaptic('light');
    stopSmartHomePolling();
    setSmartHomeQr(null);
    setSmartHomeBusy(true);
    setSmartHomeNote(null);
    try {
      const res = (await callHeySovra('heySovra.smartHomeStartGoogleHomeOAuth', {
        clientId: ghClientId.trim(),
        clientSecret: ghClientSecret.trim(),
      })) as
        | { ok: true; sessionId: string; authUrl: string; redirectUri: string }
        | { ok: false; error: string };
      if (!res.ok) {
        setSmartHomeNote({ tone: 'error', text: res.error });
        return;
      }
      setGhOAuthSession({
        sessionId: res.sessionId,
        authUrl: res.authUrl,
        redirectUri: res.redirectUri,
        status: 'waiting',
      });
      setSmartHomeNote({
        tone: 'ok',
        text: 'Google ile giriş hazır. Mac tarayıcısında veya aşağıdaki düğmeyle Gmail onayı ver; onaylayınca cihazlar otomatik eklenecek.',
      });
      openExternalUrlSafe(res.authUrl);
      smartHomePollRef.current = setInterval(() => {
        void callHeySovra('heySovra.smartHomePollGoogleHomeOAuth', { sessionId: res.sessionId })
          .then((raw) => {
            const poll = raw as {
              status: string;
              error?: string;
              devices?: unknown[];
              state?: SmartHomePublicState;
            };
            if (poll.status === 'completed') {
              stopSmartHomePolling();
              setGhOAuthSession(null);
              setSmartHomeSetup(null);
              setGhClientSecret('');
              if (poll.state) setSmartHomeState(poll.state);
              setSmartHomeNote({
                tone: 'ok',
                text: `Google Home Gmail ile bağlandı (${poll.devices?.length ?? 0} cihaz).`,
              });
            } else if (poll.status === 'expired' || poll.status === 'error') {
              stopSmartHomePolling();
              setGhOAuthSession(null);
              setSmartHomeNote({
                tone: 'error',
                text: poll.error || 'Google Home girişi tamamlanamadı.',
              });
            } else {
              setGhOAuthSession((prev) => (prev ? { ...prev, status: poll.status } : prev));
            }
          })
          .catch(() => {});
      }, 2_000);
    } catch (cause) {
      setSmartHomeNote({ tone: 'error', text: describeCallError(cause) });
    } finally {
      setSmartHomeBusy(false);
    }
  }

  async function startSmartHomeQr(provider: 'xiaomi' | 'smart_life'): Promise<void> {
    if (!canSyncRemote || smartHomeBusy) return;
    triggerHaptic('light');
    setSmartHomeBusy(true);
    setSmartHomeNote(null);
    try {
      const res = (await (provider === 'xiaomi'
        ? callHeySovra('heySovra.smartHomeStartXiaomiQr', undefined)
        : callHeySovra('heySovra.smartHomeStartSmartLifeQr', { userCode: slUserCode.trim() }))) as
        | { ok: true; sessionId: string; qrDataUrl: string; loginUrl?: string }
        | { ok: false; error: string };
      if (!res.ok) {
        setSmartHomeNote({ tone: 'error', text: res.error });
        return;
      }
      setSmartHomeQr({
        provider,
        sessionId: res.sessionId,
        qrDataUrl: res.qrDataUrl,
        loginUrl: res.loginUrl,
        status: 'waiting',
      });
      pollSmartHomeQr(provider, res.sessionId);
    } catch (cause) {
      setSmartHomeNote({ tone: 'error', text: describeCallError(cause) });
    } finally {
      setSmartHomeBusy(false);
    }
  }

  async function submitSmartHomeConnect(
    procedureName: string,
    payload: Record<string, unknown>,
    onSuccessReset: () => void
  ): Promise<void> {
    if (!canSyncRemote || smartHomeBusy) return;
    triggerHaptic('light');
    setSmartHomeBusy(true);
    setSmartHomeNote(null);
    try {
      const res = (await callHeySovra(procedureName, payload)) as {
        ok: boolean;
        error?: string;
        summary?: string;
        state?: SmartHomePublicState;
      };
      if (res.ok) {
        if (res.state) setSmartHomeState(res.state);
        onSuccessReset();
        setSmartHomeSetup(null);
        setSmartHomeNote({ tone: 'ok', text: res.summary || 'Bağlandı.' });
      } else {
        setSmartHomeNote({ tone: 'error', text: res.error || 'Bağlantı kurulamadı.' });
      }
    } catch (cause) {
      setSmartHomeNote({ tone: 'error', text: describeCallError(cause) });
    } finally {
      setSmartHomeBusy(false);
    }
  }

  async function disconnectSmartHome(provider: SmartHomeProviderId): Promise<void> {
    if (!canSyncRemote || smartHomeBusy) return;
    triggerHaptic('light');
    setSmartHomeBusy(true);
    setSmartHomeNote(null);
    try {
      const next = (await callHeySovra('heySovra.smartHomeDisconnectProvider', {
        provider,
      })) as SmartHomePublicState;
      setSmartHomeState(next);
      setSmartHomeNote({ tone: 'ok', text: 'Sağlayıcı bağlantısı kaldırıldı.' });
    } catch (cause) {
      setSmartHomeNote({ tone: 'error', text: describeCallError(cause) });
    } finally {
      setSmartHomeBusy(false);
    }
  }

  async function updateSpeakerLock(patch: {
    speakerLockEnabled?: boolean;
    speakerLockStrictness?: SpeakerLockStrictness;
  }): Promise<void> {
    if (!canSyncRemote || speakerBusy) return;
    triggerHaptic('light');
    setSpeakerBusy(true);
    setSpeakerError(null);
    setSpeakerLock((prev) =>
      prev
        ? {
            ...prev,
            ...(patch.speakerLockEnabled !== undefined
              ? { enabled: patch.speakerLockEnabled }
              : {}),
            ...(patch.speakerLockStrictness !== undefined
              ? { strictness: patch.speakerLockStrictness }
              : {}),
          }
        : prev
    );
    try {
      const updated = await callHeySovra('heySovra.setSettings', {
        ...patch,
        channel: 'mobile',
      });
      const parsed = parseSpeakerLockState(updated);
      if (parsed) setSpeakerLock(parsed);
    } catch (cause) {
      if (!isUnsupportedProcedureError(cause)) {
        setSpeakerError(describeCallError(cause));
      }
      // Sunucu reddederse güncel durumu tekrar çek.
      void callHeySovra('heySovra.getState', { channel: 'mobile' })
        .then((res) => {
          const parsed = parseSpeakerLockState(res);
          if (parsed) setSpeakerLock(parsed);
        })
        .catch(() => {});
    } finally {
      setSpeakerBusy(false);
    }
  }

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

      {canSyncRemote && speakerLock ? (
        <div className="set-speaker-group">
          <p className="sv-label set-sublabel">Ses Parmak İzi ve TV Filtresi</p>
          <div className="sv-list">
            <SwitchRow
              checked={speakerLock.enabled}
              disabled={speakerBusy}
              leading={<ShieldAlertIcon size={19} />}
              label="Yalnızca benim sesimle uyan"
              description={
                speakerLock.enrolled
                  ? 'Sesin yalnızca “Hey Sovra” derken kontrol edilir. Sonrasında yakındaki başka biri de komut verebilir.'
                  : "Mac'ten ses kaydet · ses parmak izi henüz oluşturulmadı."
              }
              onChange={(checked) => {
                void updateSpeakerLock({ speakerLockEnabled: checked });
              }}
            />
            <div className="sv-row set-speaker-status-row">
              <span className="sv-row-main">
                <span className="sv-row-title">Ses profili</span>
                <span className="sv-row-sub">Masaüstü Hey Sovra ses kaydı durumu</span>
              </span>
              <span className={`set-value${speakerLock.enrolled ? ' is-ok' : ' is-warn'}`}>
                {speakerLock.enrolled ? 'Ses kayıtlı' : "Mac'ten ses kaydet"}
              </span>
            </div>
            <div className="set-speaker-strictness">
              <span className="set-speaker-strictness-label">Uyandırma hassasiyeti</span>
              <div
                className="set-speaker-chips"
                role="radiogroup"
                aria-label="Uyandırma hassasiyeti"
              >
                {STRICTNESS_OPTIONS.map((option) => (
                  <Chip
                    key={option.id}
                    selected={speakerLock.strictness === option.id}
                    disabled={speakerBusy}
                    onClick={() => {
                      void updateSpeakerLock({ speakerLockStrictness: option.id });
                    }}
                  >
                    {option.label}
                  </Chip>
                ))}
              </div>
            </div>
          </div>
          <ErrorNote message={speakerError} />
        </div>
      ) : null}

      {canSyncRemote && vacuumConfig ? (
        <div className="set-speaker-group">
          <p className="sv-label set-sublabel">Akıllı Süpürge (Xiaomi / Mi Home)</p>
          <div className="sv-list">
            <Row
              leading={<SparklesIcon size={18} />}
              title={vacuumConfig.configured ? (vacuumConfig.name ?? 'Akıllı Süpürge') : 'Süpürge bağlı değil'}
              subtitle={
                vacuumConfig.configured
                  ? `${vacuumConfig.localIp ?? 'Ev ağı'} · Hey Sovra ile sesli yönetime hazır`
                  : vacuumConfig.lanCandidate
                    ? 'Ev ağında Xiaomi süpürge bulundu. Tek dokunuşla Xiaomi hesabından bağla.'
                    : 'Xiaomi / Mi Home süpürgeni bağla; ardından sesle çalıştır, durdur veya şarja gönder.'
              }
              trailing={
                vacuumConfig.configured ? (
                  <span className="set-value is-ok">Bağlı</span>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={vacuumBusy}
                    onClick={() => {
                      if (vacuumQr) {
                        stopVacuumPolling();
                        setVacuumQr(null);
                      } else {
                        void startVacuumPairing();
                      }
                    }}
                  >
                    {vacuumQr ? 'İptal' : 'Bağla'}
                  </Button>
                )
              }
            />

            {!vacuumConfig.configured && vacuumQr ? (
              <div className="set-vacuum-box">
                <p className="set-vacuum-title">
                  {vacuumQr.status === 'fetching_devices'
                    ? 'Onay alındı, süpürgen bulunuyor…'
                    : 'Aşağıdaki düğmeyle Xiaomi girişini açıp onayla'}
                </p>
                <Button
                  variant="primary"
                  block
                  onClick={() => openExternalUrlSafe(vacuumQr.loginUrl)}
                >
                  Xiaomi giriş sayfasını aç
                </Button>
                <p className="set-vacuum-sub">
                  İstersen başka bir telefondan bu QR kodu da okutabilirsin. Onay verince Sovra birkaç saniyede kendisi bağlanır.
                </p>
                <img
                  src={vacuumQr.qrDataUrl}
                  alt="Xiaomi QR kodu"
                  className="set-vacuum-qr"
                />
              </div>
            ) : null}

            {!vacuumConfig.configured ? (
              <div className="set-vacuum-box">
                <div className="set-vacuum-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={vacuumBusy}
                    onClick={() => setVacuumManualOpen((prev) => !prev)}
                  >
                    {vacuumManualOpen ? 'Manuel girişi gizle' : 'Manuel IP / Token'}
                  </Button>
                </div>
                {vacuumManualOpen ? (
                  <div className="set-vacuum-manual">
                    <input
                      type="text"
                      className="set-vacuum-input"
                      value={vacuumIp}
                      onChange={(e) => setVacuumIp(e.target.value)}
                      placeholder="Yerel IP (ör. 192.168.1.136)"
                    />
                    <input
                      type="password"
                      className="set-vacuum-input"
                      value={vacuumToken}
                      onChange={(e) => setVacuumToken(e.target.value)}
                      placeholder="32 karakterlik cihaz anahtarı"
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={vacuumBusy || !vacuumIp.trim() || !vacuumToken.trim()}
                      onClick={() => void saveVacuumManual()}
                    >
                      Kaydet
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {vacuumConfig.configured ? (
              <div className="set-vacuum-box">
                <div className="set-vacuum-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={vacuumBusy}
                    onClick={() => void runVacuumAction({ action: 'status' })}
                  >
                    Durum
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={vacuumBusy}
                    onClick={() => void runVacuumAction({ action: 'inspect' })}
                  >
                    Detay & Bakım
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={vacuumBusy}
                    onClick={() => void runVacuumAction({ action: 'start' })}
                  >
                    Başlat
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={vacuumBusy}
                    onClick={() => void runVacuumAction({ action: 'pause' })}
                  >
                    Duraklat
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={vacuumBusy}
                    onClick={() => void runVacuumAction({ action: 'dock' })}
                  >
                    Şarja dön
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={vacuumBusy}
                    onClick={() => void runVacuumAction({ action: 'locate' })}
                  >
                    Bul
                  </Button>
                </div>

                {vacuumConfig.supportsFan !== false ? (
                  <div className="set-vacuum-group">
                    <span className="set-speaker-strictness-label">Emiş gücü</span>
                    <div className="set-speaker-chips">
                      {FAN_OPTIONS.map((opt) => (
                        <Chip
                          key={opt.id}
                          disabled={vacuumBusy}
                          onClick={() => void runVacuumAction({ action: 'set_fan', fanLevel: opt.id })}
                        >
                          {opt.label}
                        </Chip>
                      ))}
                    </div>
                  </div>
                ) : null}

                {vacuumConfig.supportsMop ? (
                  <div className="set-vacuum-group">
                    <span className="set-speaker-strictness-label">Temizlik modu</span>
                    <div className="set-speaker-chips">
                      {MOP_OPTIONS.map((opt) => (
                        <Chip
                          key={opt.id}
                          disabled={vacuumBusy}
                          onClick={() => void runVacuumAction({ action: 'set_mop', mopMode: opt.id })}
                        >
                          {opt.label}
                        </Chip>
                      ))}
                    </div>
                  </div>
                ) : null}

                {vacuumDevices.length > 1 ? (
                  <div className="set-vacuum-group">
                    <span className="set-speaker-strictness-label">Cihaz seç</span>
                    <div className="set-speaker-chips">
                      {vacuumDevices.map((dev) => (
                        <Chip
                          key={dev.did}
                          selected={vacuumConfig.did === dev.did}
                          disabled={vacuumBusy}
                          onClick={() => void selectVacuumDevice(dev.did)}
                        >
                          {dev.name}
                        </Chip>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="set-vacuum-actions">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={vacuumBusy}
                    onClick={() => void disconnectVacuum()}
                  >
                    Bağlantıyı kes
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
          {vacuumNote ? (
            vacuumNote.tone === 'error' ? (
              <ErrorNote message={vacuumNote.text} />
            ) : (
              <p className="set-note">{vacuumNote.text}</p>
            )
          ) : null}
        </div>
      ) : null}

      {canSyncRemote && smartHomeState ? (
        <div className="set-speaker-block">
          <div className="sv-list">
            <Row
              leading={<ZapIcon size={18} />}
              title="Diğer akıllı ev cihazları"
              subtitle={
                smartHomeState.providers.some((p) => p.connected)
                  ? `${smartHomeState.providers.filter((p) => p.connected).length} platform · ${smartHomeState.devices.length} cihaz bağlı`
                  : 'Hava temizleyici, kedi tuvaleti, mama kabı ve beyaz eşyaları bağla.'
              }
              trailing={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setSmartHomeOpen((prev) => !prev)}
                >
                  {smartHomeOpen ? 'Gizle' : 'Yönet'}
                </Button>
              }
            />
            {smartHomeOpen ? (
              <div className="set-vacuum-body">
                <p className="set-note">
                  QR kodunu Mac’te açıp Xiaomi Home veya Smart Life ile bir kez onayla. Komutlar doğrudan cihaza veya üretici hesabına gider.
                </p>
                  <div className="set-vacuum-actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={smartHomeBusy}
                      onClick={() => void runSmartHomeAction({ target: 'all', action: 'home_status' })}
                    >
                      Tüm ev durumu
                    </Button>
                  </div>

                {smartHomeState.providers.map((p) => (
                  <div key={p.provider} className="set-vacuum-group">
                    <span className="set-speaker-strictness-label">
                      {p.label} {p.connected ? `(${p.deviceCount} cihaz)` : '· Bağlı değil'}
                    </span>
                    <div className="set-vacuum-actions">
                      {p.provider === 'icsee' && p.connected ? (
                        <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'pet_feeder', action: 'status' })}>
                          Kestirmeyi kontrol et
                        </Chip>
                      ) : null}
                      {p.provider === 'xiaomi' && p.connected ? (
                        <>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'air_purifier', action: 'status' })}>
                            Durum
                          </Chip>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'air_purifier', action: 'inspect' })}>
                            Detay
                          </Chip>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'air_purifier', action: 'turn_on' })}>
                            Aç
                          </Chip>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'air_purifier', action: 'turn_off' })}>
                            Kapat
                          </Chip>
                        </>
                      ) : null}
                      {p.provider === 'smart_life' && p.connected ? (
                        <>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'cat_litter_box', action: 'status' })}>
                            Durum
                          </Chip>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'cat_litter_box', action: 'inspect' })}>
                            Detay & Kilo
                          </Chip>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'cat_litter_box', action: 'clean' })}>
                            Temizle
                          </Chip>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'cat_litter_box', action: 'deodorize' })}>
                            UV / Koku
                          </Chip>
                        </>
                      ) : null}
                      {p.provider === 'smartthings' && p.connected ? (
                        <>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'refrigerator', action: 'status' })}>
                            Buzdolabı
                          </Chip>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'refrigerator', action: 'inspect' })}>
                            Detay & Enerji
                          </Chip>
                        </>
                      ) : null}
                      {p.provider === 'haier_hon' && p.connected ? (
                        <>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'washer', action: 'status' })}>
                            Çamaşır
                          </Chip>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'washer', action: 'inspect' })}>
                            Çamaşır detay
                          </Chip>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'dryer', action: 'status' })}>
                            Kurutma
                          </Chip>
                          <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'dryer', action: 'inspect' })}>
                            Kurutma detay
                          </Chip>
                        </>
                      ) : null}
                      {p.provider === 'beko_homewhiz' && p.connected ? (
                        <Chip disabled={smartHomeBusy} onClick={() => void runSmartHomeAction({ target: 'dishwasher', action: 'status' })}>
                          Bulaşık
                        </Chip>
                      ) : null}
                      {p.connected ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={smartHomeBusy}
                          onClick={() => void disconnectSmartHome(p.provider)}
                        >
                          Kaldır
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={smartHomeBusy}
                          onClick={() => {
                            if (p.provider === 'xiaomi') {
                              void startSmartHomeQr('xiaomi');
                            } else {
                              setSmartHomeSetup((prev) => (prev === p.provider ? null : p.provider));
                            }
                          }}
                        >
                          {p.provider === 'google_home'
                            ? 'Gmail ile bağla'
                            : p.provider === 'xiaomi'
                              ? 'QR ile bağla'
                              : 'Bağla'}
                        </Button>
                      )}
                    </div>

                    {p.provider === 'icsee' && (p.connected || smartHomeSetup === 'icsee') ? (
                      <p className="set-note">
                        {p.connected
                          ? 'Tek porsiyon için sesli onay gerekir. Bu komut mama miktarını ölçemez.'
                          : 'iCSee Home kestirmesini Mac’te Sovra ayarlarından bağla.'}
                      </p>
                    ) : null}
                    {smartHomeSetup === 'google_home' && p.provider === 'google_home' && !p.connected ? (
                      <div className="set-vacuum-manual">
                        <p className="set-note">
                          Google Home’a önceden eklediğin uyumlu cihazlar için Google Home Premium Advanced ve Google Cloud OAuth
                          bilgilerini girip Google ile onayla. Yönlendirme Mac’te tamamlanır.
                        </p>
                        <input
                          className="set-vacuum-input"
                          type="text"
                          value={ghClientId}
                          onChange={(e) => setGhClientId(e.target.value)}
                          placeholder="Google OAuth Client ID"
                        />
                        <input
                          className="set-vacuum-input"
                          type="password"
                          value={ghClientSecret}
                          onChange={(e) => setGhClientSecret(e.target.value)}
                          placeholder="Google OAuth Client Secret"
                        />
                        <div className="set-vacuum-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={smartHomeBusy || !ghClientId.trim() || !ghClientSecret.trim()}
                            onClick={() => void startGoogleHomeOAuth()}
                          >
                            Google ile Giriş Yap
                          </Button>
                          {ghOAuthSession ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => openExternalUrlSafe(ghOAuthSession.authUrl)}
                            >
                              Giriş sayfasını tekrar aç
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}

                    {smartHomeSetup === 'smart_life' && p.provider === 'smart_life' && !p.connected ? (
                      <div className="set-vacuum-manual">
                        <p className="set-note">
                          Smart Life hesabın Gmail ile bağlı olsa bile şifresiz QR ile çalışır.
                        </p>
                        <input
                          className="set-vacuum-input"
                          type="text"
                          value={slUserCode}
                          onChange={(e) => setSlUserCode(e.target.value)}
                          placeholder="Smart Life Kullanıcı Kodu"
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={smartHomeBusy || slUserCode.trim().length < 4}
                          onClick={() => void startSmartHomeQr('smart_life')}
                        >
                          QR Oluştur
                        </Button>
                      </div>
                    ) : null}

                    {smartHomeSetup === 'smartthings' && p.provider === 'smartthings' && !p.connected ? (
                      <div className="set-vacuum-manual">
                        <p className="set-note">
                          Samsung girişini Mac’teki tarayıcıda onayla. Yalnızca buzdolabı kayıtları eklenecek.
                        </p>
                        <div className="set-vacuum-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={smartHomeBusy}
                            onClick={() => void submitSmartHomeConnect(
                              'heySovra.smartHomeConnectSmartThings', { useCli: true }, () => setStToken('')
                            )}
                          >
                            Samsung ile giriş yap
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => openExternalUrlSafe('https://account.smartthings.com/tokens')}
                          >
                            Geçici anahtar oluştur
                          </Button>
                        </div>
                        <input
                          className="set-vacuum-input"
                          type="password"
                          value={stToken}
                          onChange={(e) => setStToken(e.target.value)}
                          placeholder="SmartThings erişim tokenı"
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={smartHomeBusy || stToken.trim().length < 8}
                          onClick={() =>
                            void submitSmartHomeConnect(
                              'heySovra.smartHomeConnectSmartThings',
                              { accessToken: stToken.trim() },
                              () => setStToken('')
                            )
                          }
                        >
                          Bağlan
                        </Button>
                      </div>
                    ) : null}

                    {smartHomeSetup === 'haier_hon' && p.provider === 'haier_hon' && !p.connected ? (
                      <div className="set-vacuum-manual">
                        <p className="set-note">
                          Yalnızca hOn hesabının şifresini kullan. Sadece Google ile giriş yapıyorsan Google Home’a bağlı uyumlu cihazları oradan ekleyebilirsin.
                        </p>
                        <input
                          className="set-vacuum-input"
                          type="email"
                          value={honEmail}
                          onChange={(e) => setHonEmail(e.target.value)}
                          placeholder="hOn e-posta (Gmail adresin)"
                        />
                        <input
                          className="set-vacuum-input"
                          type="password"
                          value={honPass}
                          onChange={(e) => setHonPass(e.target.value)}
                          placeholder="hOn şifre"
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={smartHomeBusy || !honEmail.trim() || !honPass}
                          onClick={() =>
                            void submitSmartHomeConnect(
                              'heySovra.smartHomeConnectHaierHon',
                              { email: honEmail.trim(), password: honPass },
                              () => setHonPass('')
                            )
                          }
                        >
                          Giriş yap
                        </Button>
                      </div>
                    ) : null}

                    {smartHomeSetup === 'beko_homewhiz' && p.provider === 'beko_homewhiz' && !p.connected ? (
                      <div className="set-vacuum-manual">
                        <p className="set-note">
                          Yalnızca HomeWhiz hesabının şifresini kullan. Sadece Google ile giriş yapıyorsan Google Home’a bağlı uyumlu cihazları oradan ekleyebilirsin.
                        </p>
                        <input
                          className="set-vacuum-input"
                          type="email"
                          value={bekoEmail}
                          onChange={(e) => setBekoEmail(e.target.value)}
                          placeholder="HomeWhiz e-posta (Gmail adresin)"
                        />
                        <input
                          className="set-vacuum-input"
                          type="password"
                          value={bekoPass}
                          onChange={(e) => setBekoPass(e.target.value)}
                          placeholder="HomeWhiz şifre"
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={smartHomeBusy || !bekoEmail.trim() || !bekoPass}
                          onClick={() =>
                            void submitSmartHomeConnect(
                              'heySovra.smartHomeConnectBekoHomeWhiz',
                              { username: bekoEmail.trim(), password: bekoPass },
                              () => setBekoPass('')
                            )
                          }
                        >
                          Giriş yap
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ))}

                {smartHomeQr ? (
                  <div className="set-vacuum-qr">
                    <img
                      src={smartHomeQr.qrDataUrl}
                      alt="Akıllı ev QR kodu"
                      className="set-vacuum-qr-img"
                    />
                    <p className="set-note">
                      {smartHomeQr.provider === 'smart_life'
                        ? 'Smart Life → Ben → Sağ üstteki Tara ile bu QR kodu okut.'
                        : 'Xiaomi Home ile bu QR kodu okut.'}
                    </p>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        stopSmartHomePolling();
                        setSmartHomeQr(null);
                      }}
                    >
                      İptal
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
          {smartHomeNote ? (
            smartHomeNote.tone === 'error' ? (
              <ErrorNote message={smartHomeNote.text} />
            ) : (
              <p className="set-note">{smartHomeNote.text}</p>
            )
          ) : null}
        </div>
      ) : null}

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
            Xiaomi, Redmi veya POCO (HyperOS / MIUI) cihazlarda servisin uykuda kapanmaması ve kayan
            panelden görevin açılabilmesi için Uygulama Bilgisi ekranından şu üç izni aç:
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
