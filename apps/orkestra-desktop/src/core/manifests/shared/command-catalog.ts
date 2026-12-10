import { ATLAS_COMMAND_DEFS } from '@core/features/atlas/contributions/commands';
import { BOARD_COMMAND_DEFS } from '@core/features/board/contributions/commands';
import { CONVERSATION_COMPOSER_COMMAND_DEFS } from '@core/features/conversations/contributions/commands';
import { DESKTOP_APPS_COMMAND_DEFS } from '@core/features/desktop-apps/contributions/commands';
import { DEV_PERF_COMMAND_DEFS } from '@core/features/dev-perf/contributions/commands';
import { EDITOR_FILE_TREE_COMMAND_DEFS } from '@core/features/editor/contributions/commands';
import { MEDIA_STUDIO_COMMAND_DEFS } from '@core/features/media-studio/contributions/commands';
import { SETTINGS_COMMAND_DEFS } from '@core/features/settings/contributions/commands';
import {
  TASK_COMMAND_DEFS,
  TASK_LIST_COMMAND_DEFS,
} from '@core/features/tasks/contributions/commands';
import { WORKBENCH_COMMAND_DEFS } from '@core/features/workbench/contributions/commands';
import { WORKFLOWS_COMMAND_DEFS } from '@core/features/workflows/contributions/commands';
import { defineCommandCatalog } from '@core/primitives/commands/api';

export const COMMAND_CATALOG = defineCommandCatalog([
  ...BOARD_COMMAND_DEFS,
  ...DEV_PERF_COMMAND_DEFS,
  ...SETTINGS_COMMAND_DEFS,
  ...EDITOR_FILE_TREE_COMMAND_DEFS,
  ...WORKBENCH_COMMAND_DEFS,
  ...TASK_COMMAND_DEFS,
  ...TASK_LIST_COMMAND_DEFS,
  ...WORKFLOWS_COMMAND_DEFS,
  ...DESKTOP_APPS_COMMAND_DEFS,
  ...MEDIA_STUDIO_COMMAND_DEFS,
  ...CONVERSATION_COMPOSER_COMMAND_DEFS,
  ...ATLAS_COMMAND_DEFS,
] as const);

export type CommandId = (typeof COMMAND_CATALOG.defs)[number]['id'];
