import { Badge } from '@orkestra/ui/react/primitives';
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
    <nav aria-label="Breadcrumb" className="flex items-center gap-2 px-2">
      <Sparkles className="size-3.5 text-foreground-muted" />
      <span className="rounded-sm px-0.5 py-0.5 text-sm font-medium text-foreground">
        Medya Stüdyosu
      </span>
      <Badge variant="outline" tone="neutral" className="text-[11px] font-normal">
        FLUX.2 · Wan 2.2 · Colab
      </Badge>
    </nav>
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
