import { Button, Dialog, Field, Input, Switch, toast } from '@orkestra/ui/react/primitives';
import { AppWindow } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useModalController } from '@core/manifests/browser/modal-api';
import { defineModal } from '@core/primitives/modals/react';
import {
  defaultDesktopAppPermissions,
  type DesktopAppIconSpec,
  type DesktopAppInfo,
  type DesktopAppPermissions,
  type DesktopAppSource,
  type DesktopAppWindowOptions,
} from '../api';
import { getDesktopAppsClient } from '../api/browser/client';
import { DesktopAppPermissionEditor } from './permission-editor';
import { DESKTOP_APP_ICON_CHOICES } from './starter-templates';

export interface InstallDesktopAppModalArgs {
  readonly initialName: string;
  readonly initialDescription?: string;
  readonly html: string;
  readonly source: DesktopAppSource;
  readonly initialIcon?: DesktopAppIconSpec;
  readonly initialPermissions?: DesktopAppPermissions;
  readonly initialWindow?: Partial<DesktopAppWindowOptions>;
}

const DEFAULT_ICON: DesktopAppIconSpec = {
  emoji: '📋',
  accentColor: '#ea580c',
  backgroundColor: '#241813',
};

export function InstallDesktopAppModal(args: InstallDesktopAppModalArgs) {
  const { complete, dismiss } = useModalController('installDesktopAppModal');
  const [name, setName] = useState(args.initialName.trim() || 'Masaüstü Uygulaması');
  const [description, setDescription] = useState(args.initialDescription ?? '');
  const [icon, setIcon] = useState<DesktopAppIconSpec>(args.initialIcon ?? DEFAULT_ICON);
  const [permissions, setPermissions] = useState<DesktopAppPermissions>(
    args.initialPermissions ?? defaultDesktopAppPermissions('app')
  );
  const [startInMenuBar, setStartInMenuBar] = useState(Boolean(args.initialWindow?.startInMenuBar));
  const [alwaysOnTop, setAlwaysOnTop] = useState(Boolean(args.initialWindow?.alwaysOnTop));
  const [launchAfterInstall, setLaunchAfterInstall] = useState(true);
  const [existingApp, setExistingApp] = useState<DesktopAppInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getDesktopAppsClient()
      .then((client) =>
        client.findBySource({
          kind: args.source.kind,
          ...(args.source.kind === 'file' ? { filePath: args.source.filePath } : {}),
          ...(args.source.kind === 'widget'
            ? {
                conversationId: args.source.conversationId,
                widgetId: args.source.widgetId,
                title: args.source.title,
              }
            : {}),
        })
      )
      .then((found) => {
        if (cancelled || !found) return;
        setExistingApp(found);
        setName(found.name);
        setDescription(found.description);
        setIcon(found.icon);
        setPermissions(found.permissions);
        setStartInMenuBar(found.window.startInMenuBar);
        setAlwaysOnTop(found.window.alwaysOnTop);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [args.source]);

  const handleInstall = async () => {
    const cleanName = name.trim();
    if (!cleanName) {
      setError('Lütfen uygulama için bir ad gir.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const client = await getDesktopAppsClient();
      const result = await client.install({
        existingId: existingApp?.id,
        name: cleanName,
        description: description.trim(),
        html: args.html,
        icon,
        source: args.source,
        permissions,
        window: {
          width: args.initialWindow?.width ?? 920,
          height: args.initialWindow?.height ?? 680,
          alwaysOnTop: permissions.alwaysOnTop && alwaysOnTop,
          startInMenuBar: permissions.menuBar && startInMenuBar,
        },
        launchAfterInstall,
      });
      if (!result.success) {
        setError(result.error.message);
        return;
      }
      toast.success(
        existingApp ? `"${result.data.name}" güncellendi` : `"${result.data.name}" kuruldu`,
        {
          description: result.data.osBundlePath
            ? `Konum: ${result.data.osBundlePath}`
            : 'Uygulamalar sekmesinden her zaman açabilirsin.',
        }
      );
      complete(result.data);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Uygulama kurulamadı.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Dialog.Header>
        <Dialog.Title className="flex items-center gap-2">
          <AppWindow className="text-accent size-4" />
          <span>{existingApp ? 'Masaüstü uygulamasını güncelle' : 'Uygulama olarak kur'}</span>
        </Dialog.Title>
        <Dialog.Description>
          Bu aracı kendi simgesi ve bağımsız penceresiyle masaüstüne kur. Spotlight, Dock veya
          Başlat menüsünden doğrudan açabilirsin.
        </Dialog.Description>
      </Dialog.Header>

      <Dialog.Body className="max-h-[70vh] gap-4 overflow-y-auto pt-0">
        <div className="flex items-center gap-3 rounded-lg border border-border bg-background-secondary/40 p-3">
          <div
            className="flex size-14 shrink-0 items-center justify-center rounded-2xl border-2 text-2xl shadow-sm"
            style={{
              backgroundColor: icon.backgroundColor,
              borderColor: icon.accentColor,
            }}
          >
            {icon.emoji}
          </div>
          <div className="min-w-0 flex-1 space-y-2">
            <Field.Root>
              <Field.Label>Uygulama adı</Field.Label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Ör. Sipariş Takibi"
                maxLength={80}
              />
            </Field.Root>
          </div>
        </div>

        <Field.Root>
          <Field.Label>Kısa açıklama (isteğe bağlı)</Field.Label>
          <Input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Ne iş yaptığını kısaca yaz..."
            maxLength={240}
          />
        </Field.Root>

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-foreground">Uygulama simgesi</div>
          <div className="flex flex-wrap items-center gap-1.5">
            {DESKTOP_APP_ICON_CHOICES.map((choice) => {
              const selected =
                icon.emoji === choice.emoji && icon.accentColor === choice.accentColor;
              return (
                <button
                  key={choice.label}
                  type="button"
                  title={choice.label}
                  onClick={() =>
                    setIcon({
                      emoji: choice.emoji,
                      accentColor: choice.accentColor,
                      backgroundColor: choice.backgroundColor,
                    })
                  }
                  className={`flex size-9 items-center justify-center rounded-xl border text-base transition-transform ${
                    selected
                      ? 'ring-accent scale-105 ring-2'
                      : 'border-border opacity-80 hover:opacity-100'
                  }`}
                  style={{
                    backgroundColor: choice.backgroundColor,
                    borderColor: choice.accentColor,
                  }}
                >
                  {choice.emoji}
                </button>
              );
            })}
            <Input
              aria-label="Özel emoji"
              value={icon.emoji}
              onChange={(e) =>
                setIcon({ ...icon, emoji: e.target.value.slice(0, 8) || DEFAULT_ICON.emoji })
              }
              className="w-16 text-center text-sm"
              placeholder="⚡"
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div className="text-xs font-medium text-foreground">İzinler ve güvenlik kademesi</div>
            <span className="text-[11px] text-foreground-passive">
              Sonradan Uygulamalar ekranından değiştirilebilir
            </span>
          </div>
          <DesktopAppPermissionEditor
            value={permissions}
            onChange={setPermissions}
            disabled={busy}
          />
        </div>

        <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-background-secondary/20">
          {permissions.menuBar && (
            <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2">
              <span className="text-xs text-foreground">
                Açılışta menü çubuğu öğesini otomatik başlat
              </span>
              <Switch
                checked={startInMenuBar}
                onCheckedChange={setStartInMenuBar}
                disabled={busy}
              />
            </label>
          )}
          {permissions.alwaysOnTop && (
            <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2">
              <span className="text-xs text-foreground">Pencereyi her zaman üstte başlat</span>
              <Switch checked={alwaysOnTop} onCheckedChange={setAlwaysOnTop} disabled={busy} />
            </label>
          )}
          <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2">
            <span className="text-xs text-foreground">Kurulumdan hemen sonra uygulamayı aç</span>
            <Switch
              checked={launchAfterInstall}
              onCheckedChange={setLaunchAfterInstall}
              disabled={busy}
            />
          </label>
        </div>

        {args.source.kind === 'file' && (
          <p className="text-[11px] text-foreground-passive">
            Canlı senkronizasyon etkin: kaynak dosya ({args.source.filePath}) değiştiğinde kurulu
            uygulama otomatik güncellenir; yüksek izinler için güvenlik onayı yeniden istenir.
          </p>
        )}

        {error && (
          <p role="alert" className="text-destructive text-xs">
            {error}
          </p>
        )}
      </Dialog.Body>

      <Dialog.Footer>
        <Button variant="secondary" disabled={busy} onClick={() => dismiss()}>
          Vazgeç
        </Button>
        <Button disabled={busy} onClick={() => void handleInstall()}>
          {busy
            ? 'Kuruluyor…'
            : existingApp
              ? 'Güncelle ve aç'
              : launchAfterInstall
                ? 'Uygulama olarak kur ve aç'
                : 'Uygulama olarak kur'}
        </Button>
      </Dialog.Footer>
    </>
  );
}

export const installDesktopAppModal = defineModal<DesktopAppInfo>()({
  id: 'installDesktopAppModal',
  component: InstallDesktopAppModal,
  size: 'lg',
});
