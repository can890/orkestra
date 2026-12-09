import { SettingsCard } from '@orkestra/ui/react/patterns';
import { Select, SeparatedList, Switch } from '@orkestra/ui/react/primitives';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_HEY_SOVRA_STATE,
  getHeySovraClient,
  type HeySovraDispatchPermissionMode,
  type HeySovraSetSettingsInput,
  type HeySovraState,
  type HeySovraTaskAnnouncementMode,
  type HeySovraTaskAnnouncementScope,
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
  };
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
