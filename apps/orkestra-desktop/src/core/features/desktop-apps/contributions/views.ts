import { z } from 'zod';
import { workbenchLayout } from '@core/primitives/layouts/api';
import { defineView } from '@core/primitives/views/api';

export const desktopAppsViewDef = defineView({
  id: 'desktop-apps',
  params: z.object({
    appId: z.string().optional(),
  }),
  layout: workbenchLayout,
  telemetryEvent: 'desktop_apps_viewed',
});
