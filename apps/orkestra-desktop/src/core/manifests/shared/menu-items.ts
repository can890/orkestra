import { openDesktopAppsCommand } from '@core/features/desktop-apps/contributions/commands';
import {
  closeTabCommand,
  commandPaletteCommand,
  settingsCommand,
} from '@core/features/workbench/contributions/commands';

export const MENU_ITEMS = [
  settingsCommand,
  openDesktopAppsCommand,
  closeTabCommand,
  commandPaletteCommand,
] as const;
