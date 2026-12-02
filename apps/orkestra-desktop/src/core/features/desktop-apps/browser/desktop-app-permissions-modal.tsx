import { Button, Dialog, Field, Input, Switch, toast } from '@orkestra/ui/react/primitives';
import { Shield } from 'lucide-react';
import { useState } from 'react';
import { useModalController } from '@core/manifests/browser/modal-api';
import { defineModal } from '@core/primitives/modals/react';
import type { DesktopAppIconSpec, DesktopAppInfo, DesktopAppPermissions } from '../api';
import { getDesktopAppsClient } from '../api/browser/client';
import { DesktopAppPermissionEditor } from './permission-editor';
import { DESKTOP_APP_ICON_CHOICES } from './starter-templates';

export interface DesktopAppPermissionsModalArgs {
  readonly app: DesktopAppInfo;
}

export function DesktopAppPermissionsModal({ app }: DesktopAppPermissionsModalArgs) {
  const { complete, dismiss } = useModalController('desktopAppPermissionsModal');
  const [name, setName] = useState(app.name);
  const [description, setDescription] = useState(app.description);
  const [icon, setIcon] = useState<DesktopAppIconSpec>(app.icon);
  const [permissions, setPermissions] = useState<DesktopAppPermissions>(app.permissions);
  const [startInMenuBar, setStartInMenuBar] = useState(app.window.startInMenuBar);
  const [alwaysOnTop, setAlwaysOnTop] = useState(app.window.alwaysOnTop);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    const cleanName = name.trim();
    if (!cleanName) {
      setError('Uygulama adı boş olamaz.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const client = await getDesktopAppsClient();
      const result = await client.updateSettings({
        id: app.id,
        name: cleanName,
        description: description.trim(),
        icon,
        permissions,
        window: {
          startInMenuBar: permissions.menuBar && startInMenuBar,
          alwaysOnTop: permissions.alwaysOnTop && alwaysOnTop,
        },
      });
      if (!result.success) {
        setError(result.error.message);
        return;
      }
      toast.success('Uygulama ayarları kaydedildi');
      complete(result.data);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Ayarlar kaydedilemedi.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Dialog.Header>
        <Dialog.Title className="flex items-center gap-2">
          <Shield className="text-accent size-4" />
          <span>{app.name} — İzinler ve Ayarlar</span>
        </Dialog.Title>
        <Dialog.Description>
          Bu masaüstü uygulamasının bilgisayar erişimini, menü çubuğu davranışını ve simgesini
          yönet.
        </Dialog.Description>
      </Dialog.Header>

      <Dialog.Body className="max-h-[70vh] gap-4 overflow-y-auto pt-0">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field.Root>
            <Field.Label>Uygulama adı</Field.Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
          </Field.Root>
          <Field.Root>
            <Field.Label>Açıklama</Field.Label>
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={240}
            />
          </Field.Root>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {DESKTOP_APP_ICON_CHOICES.map((choice) => {
            const selected = icon.emoji === choice.emoji && icon.accentColor === choice.accentColor;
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
                className={`flex size-8 items-center justify-center rounded-lg border text-sm ${
                  selected ? 'ring-accent ring-2' : 'border-border opacity-80 hover:opacity-100'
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
        </div>

        <DesktopAppPermissionEditor value={permissions} onChange={setPermissions} disabled={busy} />

        {(permissions.menuBar || permissions.alwaysOnTop) && (
          <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-background-secondary/20">
            {permissions.menuBar && (
              <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2">
                <span className="text-xs text-foreground">Açılışta menü çubuğuna yerleş</span>
                <Switch
                  checked={startInMenuBar}
                  onCheckedChange={setStartInMenuBar}
                  disabled={busy}
                />
              </label>
            )}
            {permissions.alwaysOnTop && (
              <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2">
                <span className="text-xs text-foreground">Her zaman üstte başlat</span>
                <Switch checked={alwaysOnTop} onCheckedChange={setAlwaysOnTop} disabled={busy} />
              </label>
            )}
          </div>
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
        <Button disabled={busy} onClick={() => void handleSave()}>
          {busy ? 'Kaydediliyor…' : 'Kaydet'}
        </Button>
      </Dialog.Footer>
    </>
  );
}

export const desktopAppPermissionsModal = defineModal<DesktopAppInfo>()({
  id: 'desktopAppPermissionsModal',
  component: DesktopAppPermissionsModal,
  size: 'lg',
});
