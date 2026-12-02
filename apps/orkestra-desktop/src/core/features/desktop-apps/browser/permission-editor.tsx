import { Alert, Switch } from '@orkestra/ui/react/primitives';
import { Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  defaultDesktopAppPermissions,
  normalizeDesktopAppPermissions,
  type DesktopAppPermissionKey,
  type DesktopAppPermissions,
  type DesktopAppPermissionTier,
} from '../api';

interface PermissionEditorProps {
  value: DesktopAppPermissions;
  onChange: (next: DesktopAppPermissions) => void;
  disabled?: boolean;
}

const APP_PERMISSION_ITEMS: readonly {
  readonly key: Exclude<DesktopAppPermissionKey, 'fullComputerAccess'>;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    key: 'notifications',
    label: 'Masaüstü bildirimleri',
    description: 'Uygulama arka plandayken bile yerel sistem bildirimi gönderebilir.',
  },
  {
    key: 'menuBar',
    label: 'Menü çubuğu / sistem tepsisi öğesi',
    description:
      'Menü çubuğuna kendi simgesini ve canlı metin (ör. sayaç, sipariş adedi) ekleyebilir; pencere kapansa da çalışır.',
  },
  {
    key: 'globalShortcuts',
    label: 'Global klavye kısayolları',
    description: 'Başka bir uygulamadayken bile tanımlı tuş bileşimlerine yanıt verebilir.',
  },
  {
    key: 'alwaysOnTop',
    label: 'Diğer pencerelerin üstünde kal',
    description: 'Uygulama penceresini her zaman en üstte yüzer hâlde sabitleyebilir.',
  },
  {
    key: 'aiAndConnectors',
    label: 'Sovra AI ve bağlayıcılar (MCP)',
    description:
      'Mevcut Sovra oturumunuzla yapay zekâ ve bağlı servisleri çağırabilir. İstekler mevcut kullanım limitinizden düşer.',
  },
];

export function DesktopAppPermissionEditor({ value, onChange, disabled }: PermissionEditorProps) {
  const selectTier = (tier: DesktopAppPermissionTier) => {
    onChange(defaultDesktopAppPermissions(tier));
  };

  const toggleKey = (key: DesktopAppPermissionKey, checked: boolean) => {
    onChange(
      normalizeDesktopAppPermissions({
        ...value,
        [key]: checked,
      })
    );
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-3 gap-2">
        {(
          [
            {
              tier: 'default' as const,
              title: 'Varsayılan',
              subtitle: 'Yalnızca izole sandbox',
              Icon: Shield,
            },
            {
              tier: 'app' as const,
              title: 'Uygulama izinleri',
              subtitle: 'Bildirim, menü çubuğu, AI',
              Icon: ShieldCheck,
            },
            {
              tier: 'full' as const,
              title: 'Tam erişim',
              subtitle: 'Yerel dosya ve komutlar',
              Icon: ShieldAlert,
            },
          ] as const
        ).map(({ tier, title, subtitle, Icon }) => {
          const active = value.tier === tier;
          return (
            <button
              key={tier}
              type="button"
              disabled={disabled}
              onClick={() => selectTier(tier)}
              className={`flex flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                active
                  ? tier === 'full'
                    ? 'border-destructive/60 bg-destructive/10 text-foreground'
                    : 'border-accent bg-accent/10 text-foreground'
                  : 'border-border bg-background-secondary/40 text-foreground-secondary hover:bg-background-secondary'
              }`}
            >
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Icon className="size-3.5 shrink-0" />
                <span>{title}</span>
              </div>
              <span className="text-[11px] text-foreground-passive">{subtitle}</span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-background-secondary/30">
        {APP_PERMISSION_ITEMS.map((item) => (
          <label
            key={item.key}
            className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5"
          >
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium text-foreground">{item.label}</div>
              <div className="text-[11px] text-foreground-passive">{item.description}</div>
            </div>
            <Switch
              checked={value[item.key]}
              disabled={disabled}
              onCheckedChange={(checked) => toggleKey(item.key, checked)}
            />
          </label>
        ))}

        <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="text-destructive text-xs font-medium">
              Tam bilgisayar erişimi (dosya ve program çalıştırma)
            </div>
            <div className="text-[11px] text-foreground-passive">
              Yerel dosyaları okuma, değiştirme, silme ve komut çalıştırma yetkisi verir.
            </div>
          </div>
          <Switch
            checked={value.fullComputerAccess}
            disabled={disabled}
            onCheckedChange={(checked) => toggleKey('fullComputerAccess', checked)}
          />
        </label>
      </div>

      {value.fullComputerAccess && (
        <Alert.Root status="destructive">
          <Alert.Title>Tam bilgisayar erişimi uyarısı</Alert.Title>
          <Alert.Description>
            Bu uygulama kurulumdan önce manuel olarak incelenmez. Tam bilgisayar erişimini yalnızca
            kendi oluşturduğunuz veya tamamen güvendiğiniz araçlara verin. Kaynak kod değişirse izin
            yeniden sorulur.
          </Alert.Description>
        </Alert.Root>
      )}
    </div>
  );
}
