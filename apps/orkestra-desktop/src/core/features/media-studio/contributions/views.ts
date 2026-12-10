import { z } from 'zod';
import { workbenchLayout } from '@core/primitives/layouts/api';
import { defineView } from '@core/primitives/views/api';

export const mediaStudioViewDef = defineView({
  id: 'media-studio',
  params: z.object({ mode: z.string().optional() }),
  layout: workbenchLayout,
  telemetryEvent: 'media_studio_viewed',
});
