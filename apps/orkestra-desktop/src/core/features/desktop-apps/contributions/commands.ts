import { defineCommand } from '@core/primitives/commands/api';

export const openDesktopAppsCommand = defineCommand({
  id: 'desktopApps.open',
  title: 'Masaüstü Uygulamaları',
  description: 'Kurulu masaüstü uygulamalarını aç, izinlerini düzenle veya kaldır',
  category: 'App',
});

export const DESKTOP_APPS_COMMAND_DEFS = [openDesktopAppsCommand] as const;
