import { defineCommand } from '@core/primitives/commands/api';

export const openMediaStudioCommand = defineCommand({
  id: 'mediaStudio.open',
  title: 'Medya Stüdyosunu Aç',
  description: 'FLUX.2 ve Wan 2.2 yerel görsel ve video stüdyosu',
  category: 'App',
  icon: 'film',
});

export const MEDIA_STUDIO_COMMAND_DEFS = [openMediaStudioCommand] as const;
