import { Alert, Badge, Button, toast } from '@orkestra/ui/react/primitives';
import {
  AppWindow,
  FolderOpen,
  Play,
  RefreshCw,
  Shield,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { openModal } from '@core/manifests/browser/modal-api';
import type { DesktopAppInfo } from '../api';
import { getDesktopAppsClient } from '../api/browser/client';
import { DESKTOP_APP_STARTER_TEMPLATES, type DesktopAppStarterTemplate } from './starter-templates';

function tierLabel(tier: DesktopAppInfo['permissions']['tier']): {
  label: string;
  tone: 'neutral' | 'info' | 'error';
} {
  if (tier === 'full') return { label: 'Tam bilgisayar erişimi', tone: 'error' };
  if (tier === 'app') return { label: 'Uygulama izinleri', tone: 'info' };
  return { label: 'Varsayılan (sandbox)', tone: 'neutral' };
}

function sourceLabel(source: DesktopAppInfo['source']): string {
  if (source.kind === 'widget') return `Sohbet aracı · ${source.title}`;
  if (source.kind === 'file') return `Canlı dosya · ${source.filePath}`;
  return `Yerleşik araç · ${source.label}`;
}

export function DesktopAppsView() {
  const [apps, setApps] = useState<DesktopAppInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const client = await getDesktopAppsClient();
      const list = await client.list();
      setApps(list);
    } catch {
      // Başlangıçta geçici wire gecikmesi olursa sessiz kal.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void getDesktopAppsClient().then(async (client) => {
      const unsub = await client.events.subscribe(undefined, {
        onEvent: () => {
          if (!disposed) void refresh();
        },
        onGap: () => {
          if (!disposed) void refresh();
        },
      });
      if (disposed) unsub();
      else unsubscribe = unsub;
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [refresh]);

  const handleLaunch = async (app: DesktopAppInfo) => {
    setBusyId(app.id);
    try {
      const client = await getDesktopAppsClient();
      const res = await client.launch({ id: app.id });
      if (!res.success) toast.error('Uygulama açılamadı', { description: res.error.message });
    } finally {
      setBusyId(null);
    }
  };

  const handleStop = async (app: DesktopAppInfo) => {
    setBusyId(app.id);
    try {
      const client = await getDesktopAppsClient();
      const res = await client.stop({ id: app.id });
      if (!res.success) toast.error('Uygulama kapatılamadı', { description: res.error.message });
      else toast('Uygulama kapatıldı');
    } finally {
      setBusyId(null);
    }
  };

  const handleSync = async (app: DesktopAppInfo) => {
    setBusyId(app.id);
    try {
      const client = await getDesktopAppsClient();
      const res = await client.syncFromSource({ id: app.id });
      if (!res.success) {
        toast.error('Eşitleme başarısız', { description: res.error.message });
      } else if (res.data.updated) {
        toast.success('Uygulama kodu kaynak dosyadan güncellendi');
      } else {
        toast('Uygulama zaten güncel');
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleApproveUpdate = async (app: DesktopAppInfo) => {
    setBusyId(app.id);
    try {
      const client = await getDesktopAppsClient();
      const res = await client.approveUpdate({ id: app.id });
      if (!res.success) toast.error(res.error.message);
      else toast.success('Güncel sürüm için izinler onaylandı');
    } finally {
      setBusyId(null);
    }
  };

  const handleReveal = async (app: DesktopAppInfo) => {
    const client = await getDesktopAppsClient();
    const res = await client.revealBundle({ id: app.id });
    if (!res.success) toast.error(res.error.message);
  };

  const handleUninstall = async (app: DesktopAppInfo) => {
    setBusyId(app.id);
    try {
      const client = await getDesktopAppsClient();
      const res = await client.uninstall({ id: app.id });
      if (!res.success) {
        toast.error('Kaldırılamadı', { description: res.error.message });
      } else {
        toast.success(`"${app.name}" kaldırıldı`, {
          description: 'Tüm uygulama izinleri ve masaüstü kısayolu temizlendi.',
        });
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleInstallTemplate = (template: DesktopAppStarterTemplate) => {
    void openModal('installDesktopAppModal', {
      initialName: template.name,
      initialDescription: template.description,
      html: template.html,
      initialIcon: template.icon,
      initialPermissions: template.permissions,
      initialWindow: template.window,
      source: { kind: 'inline', label: template.name },
    });
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-background px-6 py-6">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
          <div className="space-y-1">
            <h1 className="flex items-center gap-2 text-lg font-semibold text-foreground">
              <AppWindow className="text-accent size-5" />
              <span>Masaüstü Uygulamaları</span>
            </h1>
            <p className="text-xs text-foreground-passive">
              Sohbette ürettiğin araçları ve HTML dosyalarını kendi simgesi ve penceresiyle
              masaüstüne kur. Bildirim, menü çubuğu, AI ve bağlayıcı izinlerini buradan yönet.
            </p>
          </div>
          <Badge variant="soft" tone="neutral">
            {apps.length} kurulu
          </Badge>
        </header>

        <section className="space-y-3">
          <h2 className="text-xs font-semibold tracking-wide text-foreground-passive uppercase">
            Kurulu uygulamalar
          </h2>

          {loading ? (
            <div className="rounded-lg border border-border p-6 text-center text-xs text-foreground-passive">
              Yükleniyor…
            </div>
          ) : apps.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-background-secondary/20 p-6 text-center">
              <div className="text-sm font-medium text-foreground">
                Henüz kurulu masaüstü uygulaman yok
              </div>
              <p className="mx-auto mt-1 max-w-md text-xs text-foreground-passive">
                Sohbetteki herhangi bir widget kartında, HTML dosyasının önizleme çubuğunda veya
                Artifact paylaşım penceresinde <strong>Uygulama olarak kur</strong> düğmesine tıkla
                — ya da aşağıdaki hazır örneklerden birini tek tıkla dene.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {apps.map((app) => {
                const tier = tierLabel(app.permissions.tier);
                const isBusy = busyId === app.id;
                return (
                  <div
                    key={app.id}
                    className="flex flex-col gap-3 rounded-xl border border-border bg-background-secondary/30 p-4"
                  >
                    <div className="flex flex-wrap items-start gap-3">
                      <div
                        className="flex size-12 shrink-0 items-center justify-center rounded-2xl border-2 text-xl shadow-xs"
                        style={{
                          backgroundColor: app.icon.backgroundColor,
                          borderColor: app.icon.accentColor,
                        }}
                      >
                        {app.icon.emoji}
                      </div>

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-semibold text-foreground">
                            {app.name}
                          </span>
                          {app.isRunning && (
                            <Badge variant="soft" tone="success">
                              {app.isMenuBarActive ? 'Menü çubuğunda aktif' : 'Çalışıyor'}
                            </Badge>
                          )}
                          <Badge variant="soft" tone={tier.tone}>
                            {tier.label}
                          </Badge>
                          {app.aiRequestCount > 0 && (
                            <Badge variant="soft" tone="neutral">
                              {app.aiRequestCount} AI isteği
                            </Badge>
                          )}
                        </div>
                        {app.description && (
                          <p className="text-xs text-foreground-secondary">{app.description}</p>
                        )}
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-foreground-passive">
                          <span className="truncate">{sourceLabel(app.source)}</span>
                          {app.osBundlePath && (
                            <span className="truncate font-mono">{app.osBundlePath}</span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button size="sm" disabled={isBusy} onClick={() => void handleLaunch(app)}>
                          <Play className="mr-1 size-3.5" />
                          {app.isRunning ? 'Öne getir' : 'Aç'}
                        </Button>
                        {app.isRunning && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={isBusy}
                            onClick={() => void handleStop(app)}
                          >
                            <Square className="mr-1 size-3.5" />
                            Çık
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={isBusy}
                          onClick={() => void openModal('desktopAppPermissionsModal', { app })}
                        >
                          <Shield className="mr-1 size-3.5" />
                          İzinler
                        </Button>
                        {app.source.kind === 'file' && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={isBusy}
                            title="Kaynak dosyadan kodu eşitle"
                            onClick={() => void handleSync(app)}
                          >
                            <RefreshCw className="size-3.5" />
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={isBusy}
                          title="Kurulu uygulamayı klasörde göster"
                          onClick={() => void handleReveal(app)}
                        >
                          <FolderOpen className="size-3.5" />
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={isBusy}
                          title="Uygulamayı kaldır"
                          onClick={() => void handleUninstall(app)}
                        >
                          <Trash2 className="text-destructive size-3.5" />
                        </Button>
                      </div>
                    </div>

                    {app.pendingReapproval && (
                      <Alert.Root status="warning">
                        <Alert.Title className="flex items-center gap-1.5">
                          <ShieldAlert className="size-4" />
                          <span>Kaynak kod güncellendi — yeniden onay gerekiyor</span>
                        </Alert.Title>
                        <Alert.Description className="flex flex-wrap items-center justify-between gap-2">
                          <span>
                            Güvenlik gereği, bu uygulamanın yüksek izinleri güncellenen kod için
                            yeniden onaylanana dek askıya alındı.
                          </span>
                          <Button
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void handleApproveUpdate(app)}
                          >
                            İzinleri yeniden onayla
                          </Button>
                        </Alert.Description>
                      </Alert.Root>
                    )}

                    <div className="flex flex-wrap gap-1.5 text-[11px]">
                      {app.permissions.notifications && (
                        <Badge variant="outline" tone="neutral">
                          Bildirimler
                        </Badge>
                      )}
                      {app.permissions.menuBar && (
                        <Badge variant="outline" tone="neutral">
                          Menü çubuğu
                        </Badge>
                      )}
                      {app.permissions.globalShortcuts && (
                        <Badge variant="outline" tone="neutral">
                          Global kısayol
                        </Badge>
                      )}
                      {app.permissions.alwaysOnTop && (
                        <Badge variant="outline" tone="neutral">
                          Her zaman üstte
                        </Badge>
                      )}
                      {app.permissions.aiAndConnectors && (
                        <Badge variant="outline" tone="neutral">
                          AI ve bağlayıcılar
                        </Badge>
                      )}
                      {app.permissions.fullComputerAccess && (
                        <Badge variant="outline" tone="error">
                          Dosya & komut erişimi
                        </Badge>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="space-y-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-foreground-passive uppercase">
            <Sparkles className="text-accent size-3.5" />
            <span>Hazır örnek uygulamalar (tek tıkla dene)</span>
          </div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {DESKTOP_APP_STARTER_TEMPLATES.map((template) => (
              <div
                key={template.id}
                className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-background-secondary/20 p-4"
              >
                <div className="space-y-2">
                  <div className="flex items-center gap-2.5">
                    <div
                      className="flex size-10 shrink-0 items-center justify-center rounded-xl border text-lg"
                      style={{
                        backgroundColor: template.icon.backgroundColor,
                        borderColor: template.icon.accentColor,
                      }}
                    >
                      {template.icon.emoji}
                    </div>
                    <div className="text-sm font-semibold text-foreground">{template.name}</div>
                  </div>
                  <p className="text-xs leading-relaxed text-foreground-passive">
                    {template.description}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => handleInstallTemplate(template)}
                >
                  Uygulama olarak kur
                </Button>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
