import { SettingsCard } from '@orkestra/ui/react/patterns';
import { Select, SeparatedList, Switch } from '@orkestra/ui/react/primitives';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_HEY_SOVRA_STATE,
  getHeySovraClient,
  type HeySovraSetSettingsInput,
  type HeySovraState,
  type HeySovraTaskAnnouncementScope,
} from '@core/features/hey-sovra-ui/api/browser/hey-sovra-client';
import { cn } from '@core/primitives/styling/browser/cn';
import { SettingRow } from './SettingRow';

const DESKTOP_CHANNEL = 'desktop' as const;

const TASK_ANNOUNCEMENT_SCOPE_LABELS: Record<HeySovraTaskAnnouncementScope, string> = {
  'hey-sovra': 'Yalnızca Hey Sovra görevleri',
  all: 'Tüm ana proje sohbetleri',
};

function normalizeHeySovraState(incoming?: Partial<HeySovraState> | null): HeySovraState {
  if (!incoming) return DEFAULT_HEY_SOVRA_STATE;
  return {
    ...DEFAULT_HEY_SOVRA_STATE,
    ...incoming,
    announceTaskCompletions:
      incoming.announceTaskCompletions ?? DEFAULT_HEY_SOVRA_STATE.announceTaskCompletions,
    taskAnnouncementScope:
      incoming.taskAnnouncementScope ?? DEFAULT_HEY_SOVRA_STATE.taskAnnouncementScope,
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

  return (
    <SettingsCard>
      <SeparatedList gap="0.75rem" direction="column">
        <SettingRow
          title="Biten görev cevaplarını otomatik söyle"
          description="Cevap tamamen bittiğinde sonucu özetleyip otomatik olarak sesli söyler."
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
            title="Otomatik söyleme kapsamı"
            description="Hangi sohbetlerde biten cevapların sesli okunacağını seçin."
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
      </SeparatedList>
    </SettingsCard>
  );
}

export default HeySovraSettingsCard;
