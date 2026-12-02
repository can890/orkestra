import { AppWindow } from 'lucide-react';
import type { ReactNode } from 'react';
import { desktopAppsViewDef } from '@core/features/desktop-apps/contributions/views';
import { Titlebar } from '@core/features/workbench/contributions/browser/Titlebar';
import { defineViewRuntime } from '@core/primitives/views/react';
import { DesktopAppsView } from './DesktopAppsView';

export function DesktopAppsViewWrapper({
  children,
  appId: _appId,
}: {
  children: ReactNode;
  appId?: string;
}) {
  return <>{children}</>;
}

export function DesktopAppsTitlebar() {
  return (
    <Titlebar
      leftSlot={
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <AppWindow className="size-3.5 text-foreground-passive" />
          <span>Masaüstü Uygulamaları</span>
        </div>
      }
    />
  );
}

export function DesktopAppsMainPanel() {
  return <DesktopAppsView />;
}

export const desktopAppsViewRuntime = defineViewRuntime(desktopAppsViewDef, {
  slots: {
    wrap: DesktopAppsViewWrapper,
    titlebar: DesktopAppsTitlebar,
    main: DesktopAppsMainPanel,
  },
});
