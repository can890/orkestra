import { Sparkles } from 'lucide-react';
import { type ReactNode } from 'react';
import { mediaStudioViewDef } from '@core/features/media-studio/contributions/views';
import { Titlebar } from '@core/features/workbench/contributions/browser/Titlebar';
import { defineViewRuntime } from '@core/primitives/views/react';
import { MediaStudioPage } from './media-studio-page';

export function MediaStudioViewWrapper({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

function MediaStudioBreadcrumb() {
  return (
    <div className="flex items-center gap-1.5 px-2 text-xs font-medium text-foreground">
      <Sparkles className="size-3.5 text-foreground-passive" />
      <span>Medya Stüdyosu</span>
    </div>
  );
}

export function MediaStudioTitlebar() {
  return <Titlebar leftSlot={<MediaStudioBreadcrumb />} />;
}

export const mediaStudioViewRuntime = defineViewRuntime(mediaStudioViewDef, {
  slots: {
    wrap: MediaStudioViewWrapper,
    titlebar: MediaStudioTitlebar,
    main: MediaStudioPage,
  },
});
