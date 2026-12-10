import { ATLAS_COMMAND_DEFS } from '@core/features/atlas/contributions/commands';
import { BOARD_COMMAND_DEFS } from '@core/features/board/contributions/commands';
import { conversationComposerScope } from '@core/features/conversations/contributions/scopes';
import { DESKTOP_APPS_COMMAND_DEFS } from '@core/features/desktop-apps/contributions/commands';
import { DEV_PERF_COMMAND_DEFS } from '@core/features/dev-perf/contributions/commands';
import { fileTreeScope } from '@core/features/editor/contributions/scopes';
import { MEDIA_STUDIO_COMMAND_DEFS } from '@core/features/media-studio/contributions/commands';
import { settingsScope } from '@core/features/settings/contributions/scopes';
import { taskListScope, taskViewScope } from '@core/features/tasks/contributions/scopes';
import {
  defineWindowScope,
  editorScope,
  modalScope,
  paneScope,
  terminalInputScope,
  terminalSearchScope,
} from '@core/features/workbench/contributions/scopes';
import { WORKFLOWS_COMMAND_DEFS } from '@core/features/workflows/contributions/commands';
import { COMMAND_CATALOG } from '../shared/command-catalog';

export const windowScope = defineWindowScope([
  ...DEV_PERF_COMMAND_DEFS,
  ...BOARD_COMMAND_DEFS,
  ...WORKFLOWS_COMMAND_DEFS,
  ...DESKTOP_APPS_COMMAND_DEFS,
  ...MEDIA_STUDIO_COMMAND_DEFS,
  ...ATLAS_COMMAND_DEFS,
]);

export const SCOPE_CATALOG = [
  windowScope,
  taskViewScope,
  fileTreeScope,
  modalScope,
  settingsScope,
  paneScope,
  editorScope,
  terminalInputScope,
  terminalSearchScope,
  taskListScope,
  conversationComposerScope,
] as const;

const catalogCommands = new Set(COMMAND_CATALOG.defs);
for (const scope of SCOPE_CATALOG) {
  const unknownCommands = scope.commands.filter((command) => !catalogCommands.has(command));
  if (unknownCommands.length > 0) {
    throw new Error(
      `View scope ${scope.id} declares commands outside COMMAND_CATALOG: ${unknownCommands
        .map((command) => command.id)
        .join(', ')}`
    );
  }
}

export type ViewScopeId = (typeof SCOPE_CATALOG)[number]['id'];
