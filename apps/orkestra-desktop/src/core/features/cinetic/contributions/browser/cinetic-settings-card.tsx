import { getCineticClient } from '@core/features/cinetic/api/browser/client';
import {
  DEFAULT_CINETIC_SETTINGS,
  type CineticRuntimeStatus,
  type CineticSettings,
} from '@core/features/cinetic/api/cinetic-model';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { SettingsRow, SettingsSection } from '@orkestra/ui/react/patterns';
import { Badge, Button, Switch, toast } from '@orkestra/ui/react/primitives';
import { useCallback, useEffect, useState } from 'react';

function pythonBadgeLabel(status: CineticRuntimeStatus): string {
  if (!status.python.available) return 'Python eksik';
  const version = status.python.version ? `Python ${status.python.version}` : 'Python';
  if (!status.deps.ready) {
    return `${version} · ${status.deps.missing.length} eksik paket`;
  }
  return status.python.isManagedVenv ? `${version} (Yönetilen)` : version;
}

/**
 * Ayarlar → Entegrasyonlar: Cinetic v3 hareket tasarımı stüdyosu çalışma zamanı,
 * otomatik tetikleme ve ajan yeteneği eşitleme kartı.
 */
export function CineticSettingsCard() {
  const { value, updateAsync, isLoading, isSaving } = useAppSettingsKey('cinetic');
  const [status, setStatus] = useState<CineticRuntimeStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const settings = value ?? DEFAULT_CINETIC_SETTINGS;
  const busy = checking || preparing || syncing;
  const switchDisabled = isLoading || isSaving || busy;

  const refreshStatus = useCallback(async (force: boolean) => {
    setChecking(true);
    try {
      const next = await (await getCineticClient()).status({ refresh: force });
      setStatus(next);
    } catch (error) {
      toast.error('Cinetic v3 durumu denetlenemedi', { description: String(error) });
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus(false);
  }, [refreshStatus]);

  const handleToggle = useCallback(
    async (partial: Partial<CineticSettings>) => {
      try {
        await updateAsync(partial);
        const next = await (await getCineticClient()).status({ refresh: true });
        setStatus(next);
      } catch (error) {
        toast.error('Cinetic v3 ayarı güncellenemedi', { description: String(error) });
      }
    },
    [updateAsync]
  );

  const handleEnsureReady = useCallback(async () => {
    setPreparing(true);
    try {
      const result = await (await getCineticClient()).ensureReady({ forceReinstall: false });
      setStatus(result.status);
      if (result.ok && result.status.ready) {
        toast.success('Cinetic v3 ortamı hazır', { description: result.message });
      } else if (result.ok) {
        toast.warning('Cinetic v3 kısmen hazır', { description: result.message });
      } else {
        toast.error('Cinetic v3 kurulumu tamamlanamadı', { description: result.message });
      }
    } catch (error) {
      toast.error('Cinetic v3 ortamı hazırlanamadı', { description: String(error) });
    } finally {
      setPreparing(false);
    }
  }, []);

  const handleSyncSkills = useCallback(async () => {
    setSyncing(true);
    try {
      const result = await (await getCineticClient()).syncSkills({});
      const next = await (await getCineticClient()).status({ refresh: true });
      setStatus(next);
      if (result.ok) {
        toast.success('Cinetic v3 yetenekleri eşitlendi', { description: result.message });
      } else {
        toast.error('Yetenek eşitlemesi başarısız', { description: result.message });
      }
    } catch (error) {
      toast.error('Yetenek eşitlemesi başarısız', { description: String(error) });
    } finally {
      setSyncing(false);
    }
  }, []);

  return (
    <SettingsSection title="Cinetic v3 Hareket Tasarımı Stüdyosu">
      <p className="text-xs leading-relaxed text-foreground-muted">
        Lansman filmleri, ürün tanıtım videoları, görsel makaleler, kinetik tipografi, hareketli
        arayüz ve kurgu incelemeleri için yerel Cinetic v3 çalışma zamanını ve ajan araçlarını
        yönetir.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={status ? (status.ready ? 'success' : 'warning') : 'neutral'}>
          {status ? (status.ready ? 'Hazır' : 'Kurulum Gerekli') : 'Kontrol Ediliyor…'}
        </Badge>
        {status ? (
          <>
            <Badge tone={status.python.available && status.deps.ready ? 'success' : 'warning'}>
              {pythonBadgeLabel(status)}
            </Badge>
            <Badge tone={status.ffmpeg.available ? 'success' : 'warning'}>
              {status.ffmpeg.available ? 'FFmpeg hazır' : 'FFmpeg eksik'}
            </Badge>
            <Badge tone={status.syncedAgents.length > 0 ? 'success' : 'neutral'}>
              {`${status.syncedAgents.length} ajan eşitlendi`}
            </Badge>
          </>
        ) : null}
      </div>

      {status?.message ? (
        <p className="text-xs leading-relaxed text-foreground-muted">{status.message}</p>
      ) : null}

      <div className="flex flex-col gap-2">
        <SettingsRow
          label="Cinetic v3 Stüdyo"
          description="Tüm yerel sohbetlere orkestra-cinetic araç sunucusunu bağlar."
          control={
            <Switch
              aria-label="Cinetic v3 Stüdyo"
              checked={settings.enabled}
              disabled={switchDisabled}
              onCheckedChange={(enabled) => void handleToggle({ enabled })}
            />
          }
        />
        <SettingsRow
          label="Otomatik Tetikleme"
          description="Lansman filmi, ürün tanıtım videosu, kinetik tipografi, hareketli grafik veya kurgu incelemesi istendiğinde sistem otomatik olarak Cinetic v3 akışını devreye alır."
          control={
            <Switch
              aria-label="Otomatik Tetikleme"
              checked={settings.autoTrigger}
              disabled={switchDisabled || !settings.enabled}
              onCheckedChange={(autoTrigger) => void handleToggle({ autoTrigger })}
            />
          }
        />
        <SettingsRow
          label="Ajan Yeteneklerini Otomatik Eşitle"
          description="Uygulama açıldığında Cinetic v3 yeteneğini kurulu ajan dizinlerine otomatik eşitler."
          control={
            <Switch
              aria-label="Ajan Yeteneklerini Otomatik Eşitle"
              checked={settings.autoSyncSkills}
              disabled={switchDisabled || !settings.enabled}
              onCheckedChange={(autoSyncSkills) => void handleToggle({ autoSyncSkills })}
            />
          }
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="sm"
          disabled={busy}
          onClick={() => void handleEnsureReady()}
        >
          {preparing ? 'Hazırlanıyor…' : 'Ortamı Hazırla / Onar'}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => void handleSyncSkills()}
        >
          {syncing ? 'Eşitleniyor…' : 'Yetenekleri Eşitle'}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => void refreshStatus(true)}
        >
          {checking ? 'Yenileniyor…' : 'Durumu Yenile'}
        </Button>
      </div>
    </SettingsSection>
  );
}
