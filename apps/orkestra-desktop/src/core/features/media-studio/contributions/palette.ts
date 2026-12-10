import { defineCommandPaletteItem } from '@core/primitives/palette/api';
import { openMediaStudioCommand } from './commands';

export const MEDIA_STUDIO_COMMAND_PALETTE_ITEMS = [
  defineCommandPaletteItem({
    command: openMediaStudioCommand,
    aliases: [
      'medya stüdyosu',
      'stüdyo',
      'flux',
      'flux 2',
      'wan',
      'wan 2.2',
      'görsel üret',
      'video üret',
      'comfyui',
    ],
  }),
] as const;
