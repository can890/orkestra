import { z } from 'zod';
import { COMMAND_CATALOG } from '@core/manifests/shared/command-catalog';
import {
  SIDEBAR_PROJECT_VISIBLE_TASKS_DEFAULT,
  SIDEBAR_PROJECT_VISIBLE_TASKS_MAX,
  type InterfaceSettings,
  type KeyboardSettings,
  type OpenInSettings,
  type Theme,
} from '@core/primitives/app-settings/api';
import { openInAppIdSchema } from '@core/primitives/open-in-apps/api/open-in-apps';
import { defineSettingsContribution } from '@core/primitives/settings/api';

const keyboardSettingsSchema = z
  .optional(
    z.object(
      Object.fromEntries(
        COMMAND_CATALOG.defs.flatMap((command) =>
          command.keybinding?.kind === 'settings'
            ? [[command.keybinding.settingsKey, z.string().nullable().optional()]]
            : []
        )
      ) as Record<string, z.ZodOptional<z.ZodNullable<z.ZodString>>>
    )
  )
  .default({});

const interfaceSettingsSchema = z.object({
  showTrayIcon: z.boolean(),
  taskHoverAction: z.enum(['delete', 'archive']),
  autoRightSidebarBehavior: z.boolean(),
  showLeftSidebarLineChanges: z.boolean(),
  showLeftSidebarPrStatus: z.boolean(),
  showLeftSidebarTimestamps: z.boolean(),
  sidebarProjectVisibleTasks: z
    .number()
    .int()
    .min(0)
    .max(SIDEBAR_PROJECT_VISIBLE_TASKS_MAX)
    .catch(SIDEBAR_PROJECT_VISIBLE_TASKS_DEFAULT)
    .default(SIDEBAR_PROJECT_VISIBLE_TASKS_DEFAULT),
  hideContextBar: z.boolean(),
  accentPreset: z
    .enum(['default', 'ocean', 'emerald', 'amber', 'violet', 'rose'])
    .default('default'),
  fontScale: z.enum(['compact', 'default', 'comfortable']).default('default'),
});

const themeSchema = z.enum(['emlight', 'emdark']).nullable().catch(null).optional().default(null);

const openInSettingsSchema = z.object({
  default: openInAppIdSchema,
  hidden: z.array(openInAppIdSchema),
});

export const keyboardSettingsContribution = defineSettingsContribution<
  'keyboard',
  KeyboardSettings
>({
  key: 'keyboard',
  schema: keyboardSettingsSchema,
  defaults: {},
});

export const interfaceSettingsContribution = defineSettingsContribution<
  'interface',
  InterfaceSettings
>({
  key: 'interface',
  schema: interfaceSettingsSchema,
  defaults: {
    showTrayIcon: true,
    taskHoverAction: 'delete',
    autoRightSidebarBehavior: false,
    showLeftSidebarLineChanges: true,
    showLeftSidebarPrStatus: true,
    showLeftSidebarTimestamps: true,
    sidebarProjectVisibleTasks: SIDEBAR_PROJECT_VISIBLE_TASKS_DEFAULT,
    hideContextBar: false,
    accentPreset: 'default',
    fontScale: 'default',
  },
});

export const themeSettingsContribution = defineSettingsContribution<'theme', Theme>({
  key: 'theme',
  schema: themeSchema,
  defaults: null,
});

export const openInSettingsContribution = defineSettingsContribution<'openIn', OpenInSettings>({
  key: 'openIn',
  schema: openInSettingsSchema,
  defaults: {
    default: 'terminal',
    hidden: [],
  },
});
