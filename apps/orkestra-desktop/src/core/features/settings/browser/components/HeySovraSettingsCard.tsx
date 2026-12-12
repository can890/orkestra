import { SettingsCard } from '@orkestra/ui/react/patterns';
import { Button, Select, SeparatedList, Switch } from '@orkestra/ui/react/primitives';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_HEY_SOVRA_STATE,
  getHeySovraClient,
  type HeySovraDispatchPermissionMode,
  type HeySovraSetSettingsInput,
  type HeySovraSpeakerLockStrictness,
  type HeySovraState,
  type HeySovraTaskAnnouncementMode,
  type HeySovraTaskAnnouncementScope,
  type HeySovraSmartHomeActionInput,
  type HeySovraSmartHomeProviderId,
  type HeySovraSmartHomePublicState,
  type HeySovraVacuumActionInput,
  type HeySovraVacuumConfigSummary,
  type HeySovraVacuumDeviceSummary,
} from '@core/features/hey-sovra-ui/api/browser/hey-sovra-client';
import { cn } from '@core/primitives/styling/browser/cn';
import { SettingRow } from './SettingRow';

const DESKTOP_CHANNEL = 'desktop' as const;

const TASK_ANNOUNCEMENT_SCOPE_LABELS: Record<HeySovraTaskAnnouncementScope, string> = {
  'hey-sovra': 'Yalnızca Hey Sovra görevleri',
  all: 'Tüm ana proje sohbetleri',
};

const TASK_ANNOUNCEMENT_MODE_LABELS: Record<HeySovraTaskAnnouncementMode, string> = {
  'voice-and-notification': 'Sesli ve bildirim',
  voice: 'Yalnızca sesli',
  notification: 'Yalnızca bildirim',
};

const SPEAKER_LOCK_STRICTNESS_LABELS: Record<HeySovraSpeakerLockStrictness, string> = {
  loose: 'Gevşek (seni nadiren kaçırır)',
  normal: 'Normal',
  strict: 'Sıkı (TV ve başkalarını en iyi eler)',
};

/** Ses tanıtırken okunacak metin: "Hey Sovra" + farklı seslerden oluşan doğal cümleler. */
const SPEAKER_ENROLL_SCRIPT = [
  'Hey Sovra, bugün hava nasıl olacak?',
  'Hey Sovra, televizyonun sesini biraz kıs.',
  'Akşam yemeğinden sonra projeye kaldığım yerden devam edeceğim.',
  'Hey Sovra, yarın sabah dokuzda beni uyandır.',
  'Bu benim sesim; sadece bana cevap ver.',
];
const SPEAKER_ENROLL_SECONDS = 15;

const DISPATCH_PERMISSION_LABELS: Record<HeySovraDispatchPermissionMode, string> = {
  default: 'Manuel onay',
  acceptEdits: 'Düzenlemeleri onayla',
  plan: 'Plan',
  auto: 'Otomatik',
  bypass: 'İzinleri atla',
};

function normalizeHeySovraState(incoming?: Partial<HeySovraState> | null): HeySovraState {
  if (!incoming) return DEFAULT_HEY_SOVRA_STATE;
  return {
    ...DEFAULT_HEY_SOVRA_STATE,
    ...incoming,
    announceTaskCompletions:
      incoming.announceTaskCompletions ?? DEFAULT_HEY_SOVRA_STATE.announceTaskCompletions,
    taskAnnouncementMode:
      incoming.taskAnnouncementMode ?? DEFAULT_HEY_SOVRA_STATE.taskAnnouncementMode,
    taskAnnouncementScope:
      incoming.taskAnnouncementScope ?? DEFAULT_HEY_SOVRA_STATE.taskAnnouncementScope,
    atlasAccessEnabled:
      incoming.atlasAccessEnabled ?? DEFAULT_HEY_SOVRA_STATE.atlasAccessEnabled,
    dispatchProvider:
      incoming.dispatchProvider !== undefined
        ? incoming.dispatchProvider
        : DEFAULT_HEY_SOVRA_STATE.dispatchProvider,
    dispatchModel:
      incoming.dispatchModel !== undefined
        ? incoming.dispatchModel
        : DEFAULT_HEY_SOVRA_STATE.dispatchModel,
    dispatchEffort:
      incoming.dispatchEffort !== undefined
        ? incoming.dispatchEffort
        : DEFAULT_HEY_SOVRA_STATE.dispatchEffort,
    dispatchPermissionMode:
      incoming.dispatchPermissionMode !== undefined
        ? incoming.dispatchPermissionMode
        : DEFAULT_HEY_SOVRA_STATE.dispatchPermissionMode,
    dispatchAgents: Array.isArray(incoming.dispatchAgents)
      ? incoming.dispatchAgents
      : DEFAULT_HEY_SOVRA_STATE.dispatchAgents,
    mediaDuckOnWake: incoming.mediaDuckOnWake ?? DEFAULT_HEY_SOVRA_STATE.mediaDuckOnWake,
    autoRelistenOnClarify:
      incoming.autoRelistenOnClarify ?? DEFAULT_HEY_SOVRA_STATE.autoRelistenOnClarify,
    streamingTtsEnabled:
      incoming.streamingTtsEnabled ?? DEFAULT_HEY_SOVRA_STATE.streamingTtsEnabled,
    speakerLockEnabled: incoming.speakerLockEnabled ?? DEFAULT_HEY_SOVRA_STATE.speakerLockEnabled,
    speakerLockStrictness:
      incoming.speakerLockStrictness ?? DEFAULT_HEY_SOVRA_STATE.speakerLockStrictness,
    speakerEnrolled: incoming.speakerEnrolled ?? DEFAULT_HEY_SOVRA_STATE.speakerEnrolled,
  };
}

type SpeakerEnrollPhase = 'idle' | 'ready' | 'recording' | 'processing';

function SpeakerLockSection({
  state,
  disabled,
  onStateChange,
  updateSettings,
}: {
  state: HeySovraState;
  disabled: boolean;
  onStateChange: (next: HeySovraState) => void;
  updateSettings: (
    patch: Omit<HeySovraSetSettingsInput, 'channel'>,
    optimistic?: Partial<HeySovraState>
  ) => Promise<void>;
}) {
  const [phase, setPhase] = useState<SpeakerEnrollPhase>('idle');
  const [secondsLeft, setSecondsLeft] = useState(SPEAKER_ENROLL_SECONDS);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearInterval(timerRef.current);
    },
    []
  );

  const enrolled = state.speakerEnrolled === true;
  const lockOn = enrolled && state.speakerLockEnabled === true;
  const busy = phase === 'recording' || phase === 'processing';

  const startEnroll = useCallback(async () => {
    setMessage(null);
    setPhase('recording');
    setSecondsLeft(SPEAKER_ENROLL_SECONDS);
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          if (timerRef.current) clearInterval(timerRef.current);
          timerRef.current = null;
          setPhase((current) => (current === 'recording' ? 'processing' : current));
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    try {
      const client = await getHeySovraClient();
      const result = await client.enrollSpeaker({ seconds: SPEAKER_ENROLL_SECONDS });
      if (result.state) onStateChange(result.state);
      if (result.ok) {
        setMessage({
          tone: 'ok',
          text: 'Sesin kaydedildi. Artık Sovra yalnızca senin sesine cevap verecek.',
        });
        setPhase('idle');
      } else {
        setMessage({ tone: 'error', text: result.error ?? 'Ses tanıtılamadı, tekrar dene.' });
        setPhase('ready');
      }
    } catch (error) {
      setMessage({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Ses tanıtılamadı, tekrar dene.',
      });
      setPhase('ready');
    } finally {
      if (timerRef.current) clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, [onStateChange]);

  const clearProfile = useCallback(async () => {
    setMessage(null);
    try {
      const client = await getHeySovraClient();
      const next = await client.clearSpeakerProfile(undefined);
      if (next) onStateChange(next);
      setMessage({ tone: 'ok', text: 'Ses kaydı silindi; Sovra yeniden herkese cevap verir.' });
    } catch {
      setMessage({ tone: 'error', text: 'Ses kaydı silinemedi.' });
    }
  }, [onStateChange]);

  return (
    <>
      <SettingRow
        title="Yalnızca benim sesime cevap ver"
        description={
          enrolled
            ? 'Açıkken Mac, telefon ve saat TV, radyo veya başka birinin sesine tepki vermez; yalnız senin "Hey Sovra"na ve komutlarına cevap verir.'
            : 'Önce aşağıdan sesini bir kez tanıt; sonra Sovra yalnız senin sesine cevap verir.'
        }
        control={
          <Switch
            data-testid="hey-sovra-settings-speaker-lock-switch"
            aria-label="Yalnızca benim sesime cevap ver"
            checked={lockOn}
            disabled={disabled || !enrolled || busy}
            onCheckedChange={(next) => {
              void updateSettings({ speakerLockEnabled: next }, { speakerLockEnabled: next });
            }}
          />
        }
      />

      <SettingRow
        title={enrolled ? 'Sesimi yeniden tanıt' : 'Sesimi tanıt'}
        description="Sessiz bir ortamda, her zamanki gibi konuşarak 15 saniye boyunca ekrandaki cümleleri oku. Ses parmak izi bu Mac'te kalır; telefon ve saat sesi kontrol için Mac'e sorar."
        control={
          <div className="flex shrink-0 items-center gap-2">
            {enrolled && phase === 'idle' && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="hey-sovra-settings-speaker-clear"
                disabled={disabled || busy}
                onClick={() => void clearProfile()}
              >
                Kaydı sil
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              data-testid="hey-sovra-settings-speaker-enroll"
              disabled={disabled || busy}
              onClick={() => {
                if (phase === 'ready') {
                  void startEnroll();
                } else {
                  setMessage(null);
                  setPhase('ready');
                }
              }}
            >
              {phase === 'ready'
                ? 'Kaydı başlat'
                : phase === 'recording'
                  ? `Dinliyorum… ${secondsLeft}`
                  : phase === 'processing'
                    ? 'İşleniyor…'
                    : enrolled
                      ? 'Yeniden tanıt'
                      : 'Sesimi tanıt'}
            </Button>
          </div>
        }
      />

      {(phase === 'ready' || phase === 'recording') && (
        <div
          data-testid="hey-sovra-settings-speaker-script"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm leading-relaxed"
        >
          <p className="mb-1 text-xs text-muted-foreground">
            {phase === 'ready'
              ? '"Kaydı başlat"a basınca bu cümleleri sırayla, normal sesinle oku:'
              : 'Okumaya devam et…'}
          </p>
          {SPEAKER_ENROLL_SCRIPT.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )}

      {message && (
        <p
          data-testid="hey-sovra-settings-speaker-message"
          className={cn(
            'text-sm',
            message.tone === 'error' ? 'text-destructive' : 'text-muted-foreground'
          )}
        >
          {message.text}
        </p>
      )}

      {enrolled && (
        <div className={cn(!lockOn && 'pointer-events-none opacity-45')}>
          <SettingRow
            title="Ses tanıma sıkılığı"
            description="Seni bazen duymuyorsa gevşet; TV hâlâ araya giriyorsa sıkılaştır."
            control={
              <Select.Root
                value={state.speakerLockStrictness ?? 'normal'}
                disabled={disabled || !lockOn}
                onValueChange={(next) => {
                  if (next === 'loose' || next === 'normal' || next === 'strict') {
                    void updateSettings(
                      { speakerLockStrictness: next },
                      { speakerLockStrictness: next }
                    );
                  }
                }}
              >
                <Select.Trigger
                  data-testid="hey-sovra-settings-speaker-strictness-select"
                  className="w-auto min-w-[215px] shrink-0 gap-2 [&>span]:line-clamp-none"
                >
                  <Select.Value>
                    {SPEAKER_LOCK_STRICTNESS_LABELS[state.speakerLockStrictness ?? 'normal']}
                  </Select.Value>
                </Select.Trigger>
                <Select.Content align="end" className="min-w-max">
                  <Select.Item value="loose">{SPEAKER_LOCK_STRICTNESS_LABELS.loose}</Select.Item>
                  <Select.Item value="normal">{SPEAKER_LOCK_STRICTNESS_LABELS.normal}</Select.Item>
                  <Select.Item value="strict">{SPEAKER_LOCK_STRICTNESS_LABELS.strict}</Select.Item>
                </Select.Content>
              </Select.Root>
            }
          />
        </div>
      )}
    </>
  );
}

function SmartVacuumSection({ disabled }: { disabled: boolean }) {
  const [config, setConfig] = useState<HeySovraVacuumConfigSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [qrState, setQrState] = useState<{
    sessionId: string;
    qrDataUrl: string;
    loginUrl: string;
    status: 'waiting' | 'fetching_devices';
  } | null>(null);
  const [discoveredDevices, setDiscoveredDevices] = useState<HeySovraVacuumDeviceSummary[]>([]);
  const [showManual, setShowManual] = useState(false);
  const [manualIp, setManualIp] = useState('');
  const [manualToken, setManualToken] = useState('');
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => {
    let active = true;
    void getHeySovraClient()
      .then((client) => client.vacuumGetConfig({ scanLan: true }))
      .then((res) => {
        if (!active || !res) return;
        setConfig(res);
        if (!res.configured && res.lanCandidate?.ip) {
          setManualIp((prev) => prev || res.lanCandidate?.ip || '');
        }
      })
      .catch(() => {
        // Arka uç hazır değilse sessizce geç.
      });
    return () => {
      active = false;
      stopPolling();
    };
  }, [stopPolling]);

  const startQr = useCallback(async () => {
    stopPolling();
    setFeedback(null);
    setDiscoveredDevices([]);
    setBusy(true);
    try {
      const client = await getHeySovraClient();
      const started = await client.vacuumStartQrPairing(undefined);
      if (!started.ok) {
        setFeedback({ tone: 'error', text: started.error || 'QR kodu oluşturulamadı.' });
        return;
      }
      setQrState({
        sessionId: started.sessionId,
        qrDataUrl: started.qrDataUrl,
        loginUrl: started.loginUrl,
        status: 'waiting',
      });
      pollRef.current = setInterval(() => {
        void client
          .vacuumPollQrPairing({ sessionId: started.sessionId })
          .then((polled) => {
            if (polled.status === 'waiting' || polled.status === 'fetching_devices') {
              setQrState((prev) => (prev ? { ...prev, status: polled.status as 'waiting' | 'fetching_devices' } : null));
              return;
            }
            stopPolling();
            setQrState(null);
            if (polled.status === 'completed' && polled.selected) {
              setConfig(polled.selected);
              if (polled.devices && polled.devices.length > 1) {
                setDiscoveredDevices(polled.devices);
              }
              setFeedback({
                tone: 'ok',
                text: `${polled.selected.name ?? 'Akıllı süpürge'} bağlandı. Artık "Hey Sovra, evi süpür" diyebilirsin.`,
              });
            } else {
              setFeedback({
                tone: 'error',
                text: polled.error || 'QR eşleştirme tamamlanamadı, tekrar dene.',
              });
            }
          })
          .catch(() => {
            stopPolling();
            setQrState(null);
            setFeedback({ tone: 'error', text: 'Eşleştirme durumu okunamadı.' });
          });
      }, 2_000);
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Xiaomi bağlantısı başlatılamadı.',
      });
    } finally {
      setBusy(false);
    }
  }, [stopPolling]);

  const cancelQr = useCallback(() => {
    stopPolling();
    setQrState(null);
  }, [stopPolling]);

  const selectDevice = useCallback(async (did: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const res = await client.vacuumSelectDevice({ did });
      if (res.ok && res.config) {
        setConfig(res.config);
        setFeedback({ tone: 'ok', text: `${res.config.name ?? 'Süpürge'} seçildi.` });
      } else {
        setFeedback({ tone: 'error', text: res.error ?? 'Cihaz seçilemedi.' });
      }
    } catch {
      setFeedback({ tone: 'error', text: 'Cihaz seçilemedi.' });
    } finally {
      setBusy(false);
    }
  }, []);

  const saveManual = useCallback(async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const res = await client.vacuumSaveManualConfig({
        ip: manualIp.trim(),
        token: manualToken.trim(),
      });
      if (res.ok && res.config) {
        setConfig(res.config);
        setShowManual(false);
        setManualToken('');
        setFeedback({ tone: 'ok', text: 'Süpürge bağlantısı kaydedildi.' });
      } else {
        setFeedback({ tone: 'error', text: res.error ?? 'Bağlantı kaydedilemedi.' });
      }
    } catch {
      setFeedback({ tone: 'error', text: 'Bağlantı kaydedilemedi.' });
    } finally {
      setBusy(false);
    }
  }, [manualIp, manualToken]);

  const disconnect = useCallback(async () => {
    stopPolling();
    setQrState(null);
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const cleared = await client.vacuumClearConfig(undefined);
      setConfig(cleared);
      setDiscoveredDevices([]);
      setFeedback({ tone: 'ok', text: 'Akıllı süpürge bağlantısı kaldırıldı.' });
    } catch {
      setFeedback({ tone: 'error', text: 'Bağlantı kaldırılamadı.' });
    } finally {
      setBusy(false);
    }
  }, [stopPolling]);

  const runTestAction = useCallback(async (action: HeySovraVacuumActionInput['action']) => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const res = await client.vacuumAction({ action });
      setFeedback({ tone: res.ok ? 'ok' : 'error', text: res.summary });
    } catch {
      setFeedback({ tone: 'error', text: 'Süpürge komutu gönderilemedi.' });
    } finally {
      setBusy(false);
    }
  }, []);

  const configured = config?.configured === true;
  const description = configured
    ? `${config?.name ?? 'Akıllı Süpürge'}${config?.localIp ? ` · ${config.localIp}` : ''} bağlı. "Hey Sovra, evi süpür / fırça ömrü nasıl / son temizlik / şarja dön / sesini 5 yap" diyebilirsin.`
    : config?.lanCandidate
      ? 'Ev ağında bir Xiaomi süpürge tespit edildi. Tek seferlik QR kodu okutarak Hey Sovra’ya bağlayabilirsin.'
      : 'Xiaomi / Mi Home akıllı süpürgeni QR kodla bağla; ardından Mac, telefon ve saatten sesli yönet.';

  return (
    <>
      <SettingRow
        title="Akıllı süpürge (Xiaomi / Mi Home)"
        description={description}
        control={
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {configured ? (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="hey-sovra-vacuum-status-btn"
                  disabled={disabled || busy}
                  onClick={() => void runTestAction('status')}
                >
                  Durum
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="hey-sovra-vacuum-inspect-btn"
                  disabled={disabled || busy}
                  onClick={() => void runTestAction('inspect')}
                >
                  Detay & Bakım
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="hey-sovra-vacuum-start-btn"
                  disabled={disabled || busy}
                  onClick={() => void runTestAction('start')}
                >
                  Başlat
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="hey-sovra-vacuum-pause-btn"
                  disabled={disabled || busy}
                  onClick={() => void runTestAction('pause')}
                >
                  Duraklat
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="hey-sovra-vacuum-dock-btn"
                  disabled={disabled || busy}
                  onClick={() => void runTestAction('dock')}
                >
                  Şarja dön
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="hey-sovra-vacuum-clear-btn"
                  disabled={disabled || busy}
                  onClick={() => void disconnect()}
                >
                  Bağlantıyı kes
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="hey-sovra-vacuum-manual-toggle"
                  disabled={disabled || busy}
                  onClick={() => setShowManual((prev) => !prev)}
                >
                  Manuel
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="hey-sovra-vacuum-qr-start"
                  disabled={disabled || busy}
                  onClick={() => (qrState ? cancelQr() : void startQr())}
                >
                  {qrState ? 'İptal' : 'QR ile bağla'}
                </Button>
              </>
            )}
          </div>
        }
      />

      {qrState && (
        <div
          data-testid="hey-sovra-vacuum-qr-box"
          className="flex flex-col items-start gap-3 rounded-md border border-border bg-muted/40 p-3 sm:flex-row sm:items-center"
        >
          <img
            src={qrState.qrDataUrl}
            alt="Xiaomi QR giriş kodu"
            className="h-40 w-40 rounded-md bg-white p-2"
          />
          <div className="space-y-1.5 text-sm">
            <p className="font-medium">
              {qrState.status === 'fetching_devices'
                ? 'Giriş onaylandı, süpürgen bulunuyor…'
                : 'Xiaomi Home’da + → Tara ile okut ve hesabında onayla.'}
            </p>
            <p className="text-xs text-muted-foreground">
              Parolan saklanmaz; yalnızca ev ağı üzerinden süpürgeye komut göndermek için gereken cihaz anahtarı kaydedilir.
            </p>
          </div>
        </div>
      )}

      {!configured && showManual && (
        <div
          data-testid="hey-sovra-vacuum-manual-form"
          className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm"
        >
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              type="text"
              value={manualIp}
              onChange={(e) => setManualIp(e.target.value)}
              placeholder="Yerel IP (ör. 192.168.1.136)"
              className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
            />
            <input
              type="password"
              value={manualToken}
              onChange={(e) => setManualToken(e.target.value)}
              placeholder="32 karakterlik cihaz tokenı"
              className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={disabled || busy || !manualIp.trim() || !manualToken.trim()}
              onClick={() => void saveManual()}
            >
              Kaydet
            </Button>
          </div>
        </div>
      )}

      {discoveredDevices.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
          <span className="text-muted-foreground">Farklı bir Xiaomi cihazı seç:</span>
          {discoveredDevices.map((dev) => (
            <Button
              key={dev.did}
              variant={config?.did === dev.did ? 'secondary' : 'ghost'}
              size="sm"
              disabled={busy}
              onClick={() => void selectDevice(dev.did)}
            >
              {dev.name}
            </Button>
          ))}
        </div>
      )}

      {feedback && (
        <p
          data-testid="hey-sovra-vacuum-feedback"
          className={cn(
            'text-sm',
            feedback.tone === 'error' ? 'text-destructive' : 'text-muted-foreground'
          )}
        >
          {feedback.text}
        </p>
      )}
    </>
  );
}

function SmartHomeSection({ disabled }: { disabled: boolean }) {
  const [state, setState] = useState<HeySovraSmartHomePublicState | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [activeSetup, setActiveSetup] = useState<HeySovraSmartHomeProviderId | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [qrState, setQrState] = useState<{
    provider: 'xiaomi' | 'smart_life';
    sessionId: string;
    qrDataUrl: string;
    status: string;
  } | null>(null);

  const [smartLifeCode, setSmartLifeCode] = useState('');
  const [feederName, setFeederName] = useState('');
  const [stToken, setStToken] = useState('');
  const [ghClientId, setGhClientId] = useState('');
  const [ghClientSecret, setGhClientSecret] = useState('');
  const [ghAuthUrl, setGhAuthUrl] = useState<string | null>(null);
  const [haierEmail, setHaierEmail] = useState('');
  const [haierPassword, setHaierPassword] = useState('');
  const [bekoUser, setBekoUser] = useState('');
  const [bekoPassword, setBekoPassword] = useState('');

  const pollTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const refreshState = useCallback(async () => {
    try {
      const client = await getHeySovraClient();
      const next = await client.smartHomeGetState(undefined);
      if (mountedRef.current) setState(next);
    } catch {
      // Backend henüz hazır değilse sessizce bekle
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshState();
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [refreshState, stopPolling]);

  const startQrPolling = useCallback(
    (provider: 'xiaomi' | 'smart_life', sessionId: string) => {
      stopPolling();
      pollTimerRef.current = window.setInterval(() => {
        void getHeySovraClient().then(async (client) => {
          try {
            const poll = await client.smartHomePollQr({ sessionId });
            if (!mountedRef.current) return;
            if (poll.status === 'completed') {
              stopPolling();
              setQrState(null);
              setActiveSetup(null);
              if (poll.state) setState(poll.state);
              else void refreshState();
              setFeedback({
                tone: 'ok',
                text: `${provider === 'xiaomi' ? 'Xiaomi Home' : 'Smart Life'} bağlandı (${poll.devices?.length ?? 0} cihaz bulundu).`,
              });
            } else if (poll.status === 'expired' || poll.status === 'error') {
              stopPolling();
              setQrState(null);
              setFeedback({
                tone: 'error',
                text: poll.error || 'QR eşleştirme tamamlanamadı.',
              });
            } else {
              setQrState((prev) => (prev ? { ...prev, status: poll.status } : prev));
            }
          } catch {
            // Geçici hata; sonraki turda yeniden dene
          }
        });
      }, 2_000);
    },
    [refreshState, stopPolling]
  );

  const runAction = async (input: HeySovraSmartHomeActionInput) => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const res = await client.smartHomeAction(input);
      if (mountedRef.current) {
        setFeedback({ tone: res.ok ? 'ok' : 'error', text: res.summary });
      }
    } catch (err) {
      if (mountedRef.current) {
        setFeedback({
          tone: 'error',
          text: err instanceof Error ? err.message : 'Komut çalıştırılamadı.',
        });
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const startXiaomiQr = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const res = await client.smartHomeStartXiaomiQr(undefined);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setFeedback({ tone: 'error', text: res.error });
        return;
      }
      setQrState({ provider: 'xiaomi', sessionId: res.sessionId, qrDataUrl: res.qrDataUrl, status: 'waiting' });
      startQrPolling('xiaomi', res.sessionId);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const startSmartLifeQr = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const res = await client.smartHomeStartSmartLifeQr({ userCode: smartLifeCode.trim() });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setFeedback({ tone: 'error', text: res.error });
        return;
      }
      setQrState({
        provider: 'smart_life',
        sessionId: res.sessionId,
        qrDataUrl: res.qrDataUrl,
        status: 'waiting',
      });
      startQrPolling('smart_life', res.sessionId);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const startGoogleHomeOAuth = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const res = await client.smartHomeStartGoogleHomeOAuth({
        clientId: ghClientId.trim(),
        clientSecret: ghClientSecret.trim(),
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setFeedback({ tone: 'error', text: res.error });
        return;
      }
      setGhAuthUrl(res.authUrl);
      window.open(res.authUrl, '_blank', 'noopener,noreferrer');
      setFeedback({
        tone: 'ok',
        text: 'Tarayıcıda Google giriş ekranı açıldı; Gmail hesabını seçip onayladıktan sonra cihazlar otomatik eklenecek.',
      });
      stopPolling();
      pollTimerRef.current = window.setInterval(() => {
        void getHeySovraClient().then(async (c) => {
          try {
            const poll = await c.smartHomePollGoogleHomeOAuth({ sessionId: res.sessionId });
            if (!mountedRef.current) return;
            if (poll.status === 'completed') {
              stopPolling();
              setGhAuthUrl(null);
              setGhClientSecret('');
              setActiveSetup(null);
              if (poll.state) setState(poll.state);
              else void refreshState();
              setFeedback({
                tone: 'ok',
                text: `Google Home bağlandı (${poll.devices?.length ?? 0} cihaz bulundu).`,
              });
            } else if (poll.status === 'expired' || poll.status === 'error') {
              stopPolling();
              setGhAuthUrl(null);
              setFeedback({
                tone: 'error',
                text: poll.error || 'Google Home girişi tamamlanamadı.',
              });
            }
          } catch {
            // Geçici hata; sonraki turda yeniden dene
          }
        });
      }, 2_000);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const connectSmartThings = async (useCli = false) => {
    setBusy(true);
    setFeedback(useCli ? { tone: 'ok', text: 'Samsung girişini tarayıcıdan onayla.' } : null);
    try {
      const client = await getHeySovraClient();
      const res = await client.smartHomeConnectSmartThings(
        useCli ? { useCli: true } : { accessToken: stToken.trim() }
      );
      if (!mountedRef.current) return;
      if (res.ok && res.state) {
        setState(res.state);
        setStToken('');
        setActiveSetup(null);
        setFeedback({ tone: 'ok', text: res.summary || 'Samsung SmartThings bağlandı.' });
      } else {
        setFeedback({ tone: 'error', text: res.error || 'SmartThings bağlanamadı.' });
      }
    } catch {
      setFeedback({ tone: 'error', text: 'Samsung girişi tamamlanamadı. Lütfen tekrar dene.' });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const connectHaierHon = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const res = await client.smartHomeConnectHaierHon({
        email: haierEmail.trim(),
        password: haierPassword,
      });
      if (!mountedRef.current) return;
      if (res.ok && res.state) {
        setState(res.state);
        setHaierPassword('');
        setActiveSetup(null);
        setFeedback({ tone: 'ok', text: res.summary || 'Haier hOn bağlandı.' });
      } else {
        setFeedback({ tone: 'error', text: res.error || 'Haier hOn bağlanamadı.' });
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const connectBekoHomeWhiz = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const res = await client.smartHomeConnectBekoHomeWhiz({
        username: bekoUser.trim(),
        password: bekoPassword,
      });
      if (!mountedRef.current) return;
      if (res.ok && res.state) {
        setState(res.state);
        setBekoPassword('');
        setActiveSetup(null);
        setFeedback({ tone: 'ok', text: res.summary || 'Beko HomeWhiz bağlandı.' });
      } else {
        setFeedback({ tone: 'error', text: res.error || 'Beko HomeWhiz bağlanamadı.' });
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };


  const connectFeeder = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const result = await client.smartHomeConfigureIcsee({ enabled: true, name: feederName.trim() });
      if (!mountedRef.current) return;
      if (result.ok && result.state) {
        setState(result.state);
        setActiveSetup(null);
      }
      setFeedback({
        tone: result.ok ? 'ok' : 'error',
        text: result.summary || result.error || 'Kestirme bulunamadı.',
      });
    } catch {
      setFeedback({ tone: 'error', text: 'Mac’teki kestirmeye erişilemedi.' });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const disconnectProvider = async (provider: HeySovraSmartHomeProviderId) => {
    setBusy(true);
    setFeedback(null);
    try {
      const client = await getHeySovraClient();
      const next = await client.smartHomeDisconnectProvider({ provider });
      if (mountedRef.current) {
        setState(next);
        setFeedback({ tone: 'ok', text: 'Sağlayıcı bağlantısı kaldırıldı.' });
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const connectedCount = state?.providers.filter((p) => p.connected).length ?? 0;

  return (
    <>
      <SettingRow
        title="Diğer akıllı ev cihazları"
        description={
          connectedCount > 0
            ? `${connectedCount} hesap bağlı. Toplam ${state?.devices.length ?? 0} cihaz kaydı var. Durum sorgusuyla erişimi kontrol et.`
            : 'Xiaomi Home ve Smart Life için QR ile giriş yap. Komutlar doğrudan cihaza veya üretici hesabına gider.'
        }
        control={
          <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={disabled || busy}
                onClick={() => void runAction({ target: 'all', action: 'home_status' })}
              >
                Ev durumu
              </Button>
            <Button
              variant="secondary"
              size="sm"
              data-testid="hey-sovra-smart-home-toggle"
              disabled={disabled}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? 'Gizle' : 'Cihazları yönet'}
            </Button>
          </div>
        }
      />

      {expanded && state && (
        <div
          data-testid="hey-sovra-smart-home-panel"
          className="space-y-2.5 rounded-md border border-border bg-muted/30 p-3 text-sm"
        >
          <p className="text-xs text-muted-foreground">
            Xiaomi Home ve Smart Life’ta QR kodunu bir kez onayla. Sonraki komutlar için telefon ekranı gerekmez.
            Bağlantıyı sınamak için cihazın durumunu sor.
          </p>
          {state.providers.map((p) => (
            <div
              key={p.provider}
              className="space-y-2 rounded-md border border-border/70 bg-background/80 p-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-medium">{p.label}</div>
                  <div className="text-xs text-muted-foreground">
                    {p.connected
                      ? p.provider === 'icsee'
                        ? p.accountHint
                        : `Hesap bağlı · ${p.deviceCount} kayıt${p.accountHint ? ` (${p.accountHint})` : ''}`
                      : 'Bağlı değil'}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {p.provider === 'icsee' && p.connected && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => void runAction({ target: 'pet_feeder', action: 'status' })}
                    >
                      Kestirmeyi kontrol et
                    </Button>
                  )}
                  {p.provider === 'xiaomi' && p.connected && (
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'air_purifier', action: 'status' })}
                      >
                        Durum
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'air_purifier', action: 'inspect' })}
                      >
                        Detay
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'air_purifier', action: 'turn_on' })}
                      >
                        Aç
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'air_purifier', action: 'turn_off' })}
                      >
                        Kapat
                      </Button>
                    </>
                  )}
                  {p.provider === 'smart_life' && p.connected && (
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'cat_litter_box', action: 'status' })}
                      >
                        Durum
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'cat_litter_box', action: 'inspect' })}
                      >
                        Detay & Kilo
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'cat_litter_box', action: 'clean' })}
                      >
                        Temizle
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'cat_litter_box', action: 'deodorize' })}
                      >
                        UV / Koku
                      </Button>
                    </>
                  )}
                  {p.provider === 'smartthings' && p.connected && (
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'refrigerator', action: 'status' })}
                      >
                        Buzdolabı durumu
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'refrigerator', action: 'inspect' })}
                      >
                        Detay & Enerji
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => void connectSmartThings(true)}
                      >
                        Cihazları yenile
                      </Button>
                    </>
                  )}
                  {p.provider === 'haier_hon' && p.connected && (
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'washer', action: 'status' })}
                      >
                        Çamaşır
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'washer', action: 'inspect' })}
                      >
                        Çamaşır detay
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'dryer', action: 'status' })}
                      >
                        Kurutma
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runAction({ target: 'dryer', action: 'inspect' })}
                      >
                        Kurutma detay
                      </Button>
                    </>
                  )}
                  {p.provider === 'beko_homewhiz' && p.connected && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => void runAction({ target: 'dishwasher', action: 'status' })}
                    >
                      Bulaşık
                    </Button>
                  )}
                  {p.connected ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => void disconnectProvider(p.provider)}
                    >
                      Kaldır
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        setFeedback(null);
                        if (p.provider === 'xiaomi') {
                          void startXiaomiQr();
                        } else {
                          setActiveSetup((prev) => (prev === p.provider ? null : p.provider));
                        }
                      }}
                    >
                      {p.provider === 'xiaomi' ? 'QR ile bağla' : 'Bağla'}
                    </Button>
                  )}
                </div>
              </div>

              {p.provider === 'xiaomi' && p.connected && (
                <div className="space-y-1">
                  {state.devices.filter((d) => d.provider === 'xiaomi' && d.kind === 'air_purifier').map((device) => (
                    <div className="flex flex-wrap items-center justify-between gap-1.5" key={device.id}>
                      <span className="text-xs text-muted-foreground">{device.name}</span>
                      <Button size="sm" variant="secondary" disabled={busy} onClick={() => void runAction({
                        target: 'air_purifier', action: 'status', deviceName: device.name,
                      })}>Bağlantıyı sına</Button>
                    </div>
                  ))}
                  <p className="text-xs text-muted-foreground">
                    Aynı modelden birden çok kayıt varsa sesli komut, ev ağında tek eşleşme olduğunda çalışır.
                  </p>
                </div>
              )}
              {p.provider === 'icsee' && p.connected && (
                <p className="text-xs text-muted-foreground">
                  “Mama ver” dediğinde Sovra onayını bekler. Tek porsiyonluk iCSee komutu çalışır.
                  Mama seviyesi ve mama çıkışı bu bağlantıda görünmez.
                </p>
              )}
              {p.provider === 'icsee' && !p.connected && activeSetup === 'icsee' && (
                <div className="space-y-2">
                  <p className="text-xs text-muted-foreground">
                    Mac’te iCSee Home → Ben → Sahne yönetimi bölümünde elle besleme için bir porsiyonluk
                    manuel sahne oluştur. Adını “{feederName.trim() || 'Dobby'} 1 Porsiyon” yapıp Siri’ye ekle.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <input
                      aria-label="Mama kabının adı"
                      placeholder="Cihaz adı"
                      maxLength={40}
                      value={feederName}
                      onChange={(event) => setFeederName(event.target.value)}
                      className="rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    />
                    <Button size="sm" variant="secondary" disabled={busy || !feederName.trim()}
                      onClick={() => void connectFeeder()}>
                      Kestirmeyi bağla
                    </Button>
                  </div>
                </div>
              )}
              {activeSetup === 'google_home' && p.provider === 'google_home' && !p.connected && (
                <div className="space-y-2 pt-1">
                  <p className="text-xs text-muted-foreground">
                    Google Home’a önceden eklediğin uyumlu cihazlar için Google Home Premium Advanced ve Google Cloud OAuth gerekir. Xiaomi ve Smart Life için doğrudan QR bağlantısını kullanabilirsin.
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      type="text"
                      value={ghClientId}
                      onChange={(e) => setGhClientId(e.target.value)}
                      placeholder="Google OAuth Client ID"
                      className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    />
                    <input
                      type="password"
                      value={ghClientSecret}
                      onChange={(e) => setGhClientSecret(e.target.value)}
                      placeholder="Google OAuth Client Secret"
                      className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy || ghClientId.trim().length < 8 || ghClientSecret.trim().length < 6}
                      onClick={() => void startGoogleHomeOAuth()}
                    >
                      Google ile Giriş Yap
                    </Button>
                  </div>
                  {ghAuthUrl && (
                    <a
                      href={ghAuthUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-block text-xs underline"
                    >
                      Tarayıcı açılmadıysa Google giriş sayfasını buradan aç
                    </a>
                  )}
                </div>
              )}

              {activeSetup === 'smart_life' && p.provider === 'smart_life' && !p.connected && (
                <div className="space-y-1.5 pt-1">
                  <p className="text-xs text-muted-foreground">
                    Gmail ile bağlı hesaplarda da şifresiz QR ile çalışır.
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      type="text"
                      value={smartLifeCode}
                      onChange={(e) => setSmartLifeCode(e.target.value)}
                      placeholder="Smart Life Kullanıcı Kodu (Ben → Ayarlar → Hesap)"
                      className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy || smartLifeCode.trim().length < 4}
                      onClick={() => void startSmartLifeQr()}
                    >
                      QR Oluştur
                    </Button>
                  </div>
                </div>
              )}

              {activeSetup === 'smartthings' && p.provider === 'smartthings' && !p.connected && (
                <div className="space-y-2 pt-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>Samsung hesabınla giriş yapıp SmartThings erişimini onayla. Yalnızca buzdolabı kayıtları eklenecek.</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => void connectSmartThings(true)}
                    >
                      Samsung ile giriş yap
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        window.open('https://account.smartthings.com/tokens', '_blank', 'noopener,noreferrer')
                      }
                    >
                      Geçici erişim anahtarı oluştur
                    </Button>
                  </div>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      type="password"
                      value={stToken}
                      onChange={(e) => setStToken(e.target.value)}
                      placeholder="Geçici SmartThings anahtarı (24 saat)"
                      className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy || stToken.trim().length < 8}
                      onClick={() => void connectSmartThings()}
                    >
                      Bağlan
                    </Button>
                  </div>
                </div>
              )}

              {activeSetup === 'haier_hon' && p.provider === 'haier_hon' && !p.connected && (
                <div className="space-y-1.5 pt-1">
                  <p className="text-xs text-muted-foreground">
                    Yalnızca hOn hesabının şifresini kullan. Sadece Google ile giriş yapıyorsan Google Home’a bağlı uyumlu cihazları oradan ekleyebilirsin.
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      type="email"
                      value={haierEmail}
                      onChange={(e) => setHaierEmail(e.target.value)}
                      placeholder="hOn e-posta (Gmail adresin)"
                      className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    />
                    <input
                      type="password"
                      value={haierPassword}
                      onChange={(e) => setHaierPassword(e.target.value)}
                      placeholder="hOn şifre"
                      className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy || !haierEmail.trim() || !haierPassword}
                      onClick={() => void connectHaierHon()}
                    >
                      Giriş yap
                    </Button>
                  </div>
                </div>
              )}

              {activeSetup === 'beko_homewhiz' && p.provider === 'beko_homewhiz' && !p.connected && (
                <div className="space-y-1.5 pt-1">
                  <p className="text-xs text-muted-foreground">
                    Yalnızca HomeWhiz hesabının şifresini kullan. Sadece Google ile giriş yapıyorsan Google Home’a bağlı uyumlu cihazları oradan ekleyebilirsin.
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      type="email"
                      value={bekoUser}
                      onChange={(e) => setBekoUser(e.target.value)}
                      placeholder="HomeWhiz e-posta (Gmail adresin)"
                      className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    />
                    <input
                      type="password"
                      value={bekoPassword}
                      onChange={(e) => setBekoPassword(e.target.value)}
                      placeholder="HomeWhiz şifre"
                      className="flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy || !bekoUser.trim() || !bekoPassword}
                      onClick={() => void connectBekoHomeWhiz()}
                    >
                      Giriş yap
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ))}

          {qrState && (
            <div className="flex flex-col items-start gap-3 rounded-md border border-border bg-background p-3 sm:flex-row sm:items-center">
              <img
                src={qrState.qrDataUrl}
                alt="Akıllı ev QR kodu"
                onLoad={(event) => event.currentTarget.scrollIntoView({ block: 'center' })}
                className="h-56 w-56 rounded-md bg-white p-2"
              />
              <div className="space-y-1.5 text-sm">
                <p className="font-medium">
                  {qrState.status === 'fetching_devices'
                    ? 'Onay alındı, cihazlar aktarılıyor…'
                    : qrState.provider === 'smart_life'
                      ? 'Smart Life uygulamasında Ben → Sağ üstteki Tara ile bu QR kodu okut'
                      : 'Telefonundan Xiaomi Home veya kamera ile bu QR kodu okut'}
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    stopPolling();
                    setQrState(null);
                  }}
                >
                  İptal
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {feedback && (
        <p
          data-testid="hey-sovra-smart-home-feedback"
          className={cn(
            'text-sm',
            feedback.tone === 'error' ? 'text-destructive' : 'text-muted-foreground'
          )}
        >
          {feedback.text}
        </p>
      )}
    </>
  );
}

export function HeySovraSettingsCard() {
  const [state, setState] = useState<HeySovraState>(DEFAULT_HEY_SOVRA_STATE);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;

    void getHeySovraClient()
      .then(async (client) => {
        try {
          const initial = await client.getState({ channel: DESKTOP_CHANNEL });
          if (!disposed && initial) {
            setState(normalizeHeySovraState(initial));
          }
        } catch {
          // Arka uç henüz hazır değilse varsayılan ayarlarla devam et.
        } finally {
          if (!disposed) {
            setLoading(false);
          }
        }

        if (disposed) return;

        const nextUnsubscribe = await client.events.subscribe(undefined, {
          onEvent: (event) => {
            if (disposed) return;
            if (event.channel && event.channel !== DESKTOP_CHANNEL) return;
            if (event.state) {
              setState(normalizeHeySovraState(event.state));
            }
          },
        });

        if (disposed) {
          nextUnsubscribe();
        } else {
          unsubscribe = nextUnsubscribe;
        }
      })
      .catch(() => {
        if (!disposed) {
          setLoading(false);
        }
      });

    return () => {
      mountedRef.current = false;
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  const updateSettings = useCallback(
    async (
      patch: Omit<HeySovraSetSettingsInput, 'channel'>,
      optimistic?: Partial<HeySovraState>
    ) => {
      if (optimistic) {
        setState((prev) => ({ ...prev, ...optimistic }));
      }
      setSaving(true);
      try {
        const client = await getHeySovraClient();
        const updated = await client.setSettings({
          ...patch,
          channel: DESKTOP_CHANNEL,
        });
        if (mountedRef.current && updated) {
          setState(normalizeHeySovraState(updated));
        }
      } catch {
        try {
          const client = await getHeySovraClient();
          const current = await client.getState({ channel: DESKTOP_CHANNEL });
          if (mountedRef.current && current) {
            setState(normalizeHeySovraState(current));
          }
        } catch {
          // Arka uca erişilemiyorsa yerel durumu koru.
        }
      } finally {
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    },
    []
  );

  const controlsDisabled = loading || saving;
  const announceEnabled = state.announceTaskCompletions;
  const isBackgroundActive = state.wakeWordEnabled || state.backgroundDaemonRunning;
  const dispatchAgents = state.dispatchAgents ?? [];
  const selectedAgent =
    dispatchAgents.find((agent) => agent.id === state.dispatchProvider) ?? null;
  const availableModels = selectedAgent?.models ?? [];
  const availableEfforts = selectedAgent?.efforts ?? [];

  return (
    <SettingsCard>
      <SeparatedList gap="0.75rem" direction="column">
        <SettingRow
          title="Biten görevleri proaktif haber ver"
          description="Arka plan görevi bittiğinde sonucu özetleyip sesli veya bildirimle otomatik haber verir."
          control={
            <Switch
              data-testid="hey-sovra-settings-announce-switch"
              aria-label="Biten görev cevaplarını otomatik söyle"
              checked={announceEnabled}
              disabled={controlsDisabled}
              onCheckedChange={(next) => {
                void updateSettings(
                  { announceTaskCompletions: next },
                  { announceTaskCompletions: next }
                );
              }}
            />
          }
        />

        <div className={cn(!announceEnabled && 'pointer-events-none opacity-45')}>
          <SettingRow
            title="Haber verme yöntemi"
            description="Görev tamamlandığında sesli duyuru, bildirim veya her ikisini birden seçin."
            control={
              <Select.Root
                value={state.taskAnnouncementMode ?? 'voice-and-notification'}
                disabled={controlsDisabled || !announceEnabled}
                onValueChange={(next) => {
                  if (
                    next === 'voice-and-notification' ||
                    next === 'voice' ||
                    next === 'notification'
                  ) {
                    void updateSettings(
                      { taskAnnouncementMode: next },
                      { taskAnnouncementMode: next }
                    );
                  }
                }}
              >
                <Select.Trigger
                  data-testid="hey-sovra-settings-mode-select"
                  className="w-auto min-w-[215px] shrink-0 gap-2 [&>span]:line-clamp-none"
                >
                  <Select.Value>
                    {TASK_ANNOUNCEMENT_MODE_LABELS[state.taskAnnouncementMode ?? 'voice-and-notification']}
                  </Select.Value>
                </Select.Trigger>
                <Select.Content align="end" className="min-w-max">
                  <Select.Item value="voice-and-notification">Sesli ve bildirim</Select.Item>
                  <Select.Item value="voice">Yalnızca sesli</Select.Item>
                  <Select.Item value="notification">Yalnızca bildirim</Select.Item>
                </Select.Content>
              </Select.Root>
            }
          />
        </div>

        <div className={cn(!announceEnabled && 'pointer-events-none opacity-45')}>
          <SettingRow
            title="Otomatik haber verme kapsamı"
            description="Hangi sohbetlerde biten görevlerin otomatik haber verileceğini seçin."
            control={
              <Select.Root
                value={state.taskAnnouncementScope}
                disabled={controlsDisabled || !announceEnabled}
                onValueChange={(next) => {
                  if (next === 'hey-sovra' || next === 'all') {
                    void updateSettings(
                      { taskAnnouncementScope: next },
                      { taskAnnouncementScope: next }
                    );
                  }
                }}
              >
                <Select.Trigger
                  data-testid="hey-sovra-settings-scope-select"
                  className="w-auto min-w-[215px] shrink-0 gap-2 [&>span]:line-clamp-none"
                >
                  <Select.Value>
                    {TASK_ANNOUNCEMENT_SCOPE_LABELS[state.taskAnnouncementScope]}
                  </Select.Value>
                </Select.Trigger>
                <Select.Content align="end" className="min-w-max">
                  <Select.Item value="hey-sovra">Yalnızca Hey Sovra görevleri</Select.Item>
                  <Select.Item value="all">Tüm ana proje sohbetleri</Select.Item>
                </Select.Content>
              </Select.Root>
            }
          />
        </div>

        <SettingRow
          title="Hey Sovra sesli yanıtları"
          description="Mini sohbetteki yanıtları otomatik olarak sesli okur."
          control={
            <Switch
              data-testid="hey-sovra-settings-autospeak-switch"
              aria-label="Hey Sovra sesli yanıtları"
              checked={state.autoSpeakReplies}
              disabled={controlsDisabled}
              onCheckedChange={(next) => {
                void updateSettings({ autoSpeakReplies: next }, { autoSpeakReplies: next });
              }}
            />
          }
        />

        <SettingRow
          title="Arka planda Hey Sovra"
          description="Uygulama kapalıyken bile 'Hey Sovra' dediğinde dinlemeye hazır bekler."
          control={
            <Switch
              data-testid="hey-sovra-settings-wake-switch"
              aria-label="Arka planda Hey Sovra"
              checked={isBackgroundActive}
              disabled={controlsDisabled}
              onCheckedChange={(next) => {
                void updateSettings(
                  { wakeWordEnabled: next, installBackgroundDaemon: next },
                  {
                    wakeWordEnabled: next,
                    backgroundDaemonRunning: next ? state.backgroundDaemonRunning : false,
                  }
                );
              }}
            />
          }
        />

        <SpeakerLockSection
          state={state}
          disabled={controlsDisabled}
          onStateChange={(next) => setState(normalizeHeySovraState(next))}
          updateSettings={updateSettings}
        />

        <SmartVacuumSection disabled={controlsDisabled} />

        <SmartHomeSection disabled={controlsDisabled} />

        <SettingRow
          title="Uyanınca sesi/medyayı kıs"
          description="Hey Sovra uyandığında çalan müzik veya videonun sesini geçici olarak kısar."
          control={
            <Switch
              data-testid="hey-sovra-settings-media-duck-switch"
              aria-label="Uyanınca sesi/medyayı kıs"
              checked={state.mediaDuckOnWake ?? true}
              disabled={controlsDisabled}
              onCheckedChange={(next) => {
                void updateSettings({ mediaDuckOnWake: next }, { mediaDuckOnWake: next });
              }}
            />
          }
        />

        <SettingRow
          title="Soru ve onay sonrası otomatik dinle"
          description="Sovra bir soru sorduğunda veya onay beklediğinde sesli yanıt bitince mikrofonu otomatik açar."
          control={
            <Switch
              data-testid="hey-sovra-settings-auto-relisten-switch"
              aria-label="Soru ve onay sonrası otomatik dinle"
              checked={state.autoRelistenOnClarify ?? true}
              disabled={controlsDisabled}
              onCheckedChange={(next) => {
                void updateSettings(
                  { autoRelistenOnClarify: next },
                  { autoRelistenOnClarify: next }
                );
              }}
            />
          }
        />

        <SettingRow
          title="Cümle cümle hızlı seslendirme"
          description="Uzun yanıtların ilk cümlesini hemen seslendirirken devamını arka planda hazırlar."
          control={
            <Switch
              data-testid="hey-sovra-settings-streaming-tts-switch"
              aria-label="Cümle cümle hızlı seslendirme"
              checked={state.streamingTtsEnabled ?? true}
              disabled={controlsDisabled}
              onCheckedChange={(next) => {
                void updateSettings(
                  { streamingTtsEnabled: next },
                  { streamingTtsEnabled: next }
                );
              }}
            />
          }
        />

        <SettingRow
          title="Atlas hafızasına erişim"
          description="Hey Sovra sesli ve yazılı yönlendiricisinin Atlas notlarını, açık konuları ve proje geçmişini okuyabilmesini sağlar."
          control={
            <Switch
              data-testid="hey-sovra-settings-atlas-switch"
              aria-label="Atlas hafızasına erişim"
              checked={state.atlasAccessEnabled}
              disabled={controlsDisabled}
              onCheckedChange={(next) => {
                void updateSettings({ atlasAccessEnabled: next }, { atlasAccessEnabled: next });
              }}
            />
          }
        />

        <SettingRow
          title="Sesli görev ajanı"
          description="Hey Sovra üzerinden açılan proje görevlerinin doğrudan başlatılacağı yapay zekayı seçin."
          control={
            <Select.Root
              value={state.dispatchProvider ?? '__auto__'}
              disabled={controlsDisabled}
              onValueChange={(next) => {
                const nextProvider = next === '__auto__' ? null : next;
                void updateSettings(
                  { dispatchProvider: nextProvider, dispatchModel: null, dispatchEffort: null },
                  { dispatchProvider: nextProvider, dispatchModel: null, dispatchEffort: null }
                );
              }}
            >
              <Select.Trigger
                data-testid="hey-sovra-settings-dispatch-provider-select"
                className="w-auto min-w-[215px] shrink-0 gap-2 [&>span]:line-clamp-none"
              >
                <Select.Value>
                  {selectedAgent?.name ?? 'Otomatik (son kullanılan)'}
                </Select.Value>
              </Select.Trigger>
              <Select.Content align="end" className="min-w-max">
                <Select.Item value="__auto__">Otomatik (son kullanılan)</Select.Item>
                {dispatchAgents.map((agent) => (
                  <Select.Item key={agent.id} value={agent.id}>
                    {agent.name}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          }
        />

        {availableModels.length > 0 && (
          <SettingRow
            title="Sesli görev modeli"
            description="Seçilen ajan için kullanılacak modeli belirleyin."
            control={
              <Select.Root
                value={state.dispatchModel ?? '__default__'}
                disabled={controlsDisabled}
                onValueChange={(next) => {
                  const nextModel = next === '__default__' ? null : next;
                  void updateSettings({ dispatchModel: nextModel }, { dispatchModel: nextModel });
                }}
              >
                <Select.Trigger
                  data-testid="hey-sovra-settings-dispatch-model-select"
                  className="w-auto min-w-[215px] shrink-0 gap-2 [&>span]:line-clamp-none"
                >
                  <Select.Value>
                    {availableModels.find((m) => m.id === state.dispatchModel)?.name ??
                      'Ajan varsayılanı'}
                  </Select.Value>
                </Select.Trigger>
                <Select.Content align="end" className="min-w-max">
                  <Select.Item value="__default__">Ajan varsayılanı</Select.Item>
                  {availableModels.map((model) => (
                    <Select.Item key={model.id} value={model.id}>
                      {model.name}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            }
          />
        )}

        {availableEfforts.length > 0 && (
          <SettingRow
            title="Sesli görev eforu"
            description="Ajanın düşünme derinliğini ve hızını seçin."
            control={
              <Select.Root
                value={state.dispatchEffort ?? '__default__'}
                disabled={controlsDisabled}
                onValueChange={(next) => {
                  const nextEffort = next === '__default__' ? null : next;
                  void updateSettings({ dispatchEffort: nextEffort }, { dispatchEffort: nextEffort });
                }}
              >
                <Select.Trigger
                  data-testid="hey-sovra-settings-dispatch-effort-select"
                  className="w-auto min-w-[215px] shrink-0 gap-2 [&>span]:line-clamp-none"
                >
                  <Select.Value>
                    {availableEfforts.find((e) => e.id === state.dispatchEffort)?.name ??
                      'Varsayılan'}
                  </Select.Value>
                </Select.Trigger>
                <Select.Content align="end" className="min-w-max">
                  <Select.Item value="__default__">Varsayılan</Select.Item>
                  {availableEfforts.map((effort) => (
                    <Select.Item key={effort.id} value={effort.id}>
                      {effort.name}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            }
          />
        )}

        <SettingRow
          title="Sesli görev izin modu"
          description="Sesle açılan görevlerin dosya ve komut onay davranışını seçin."
          control={
            <Select.Root
              value={state.dispatchPermissionMode ?? '__default__'}
              disabled={controlsDisabled}
              onValueChange={(next) => {
                const nextMode =
                  next === '__default__' ? null : (next as HeySovraDispatchPermissionMode);
                void updateSettings(
                  { dispatchPermissionMode: nextMode },
                  { dispatchPermissionMode: nextMode }
                );
              }}
            >
              <Select.Trigger
                data-testid="hey-sovra-settings-dispatch-permission-select"
                className="w-auto min-w-[215px] shrink-0 gap-2 [&>span]:line-clamp-none"
              >
                <Select.Value>
                  {state.dispatchPermissionMode
                    ? DISPATCH_PERMISSION_LABELS[state.dispatchPermissionMode]
                    : 'Uygulama varsayılanı'}
                </Select.Value>
              </Select.Trigger>
              <Select.Content align="end" className="min-w-max">
                <Select.Item value="__default__">Uygulama varsayılanı</Select.Item>
                {Object.entries(DISPATCH_PERMISSION_LABELS).map(([id, label]) => (
                  <Select.Item key={id} value={id}>
                    {label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          }
        />
      </SeparatedList>
    </SettingsCard>
  );
}

export default HeySovraSettingsCard;
