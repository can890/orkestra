import { defaultAgentSettingsContribution } from '@core/features/agents/contributions/settings';
import { appearanceSettingsContribution } from '@core/features/appearance/contributions/settings';
import { atlasSettingsContribution } from '@core/features/atlas/contributions/settings';
import {
  browserPreviewSettingsContribution,
  browserSettingsContribution,
} from '@core/features/browser/contributions/settings';
import { cineticSettingsContribution } from '@core/features/cinetic/contributions/settings';
import { computerUseSettingsContribution } from '@core/features/computer-use/contributions/settings';
import { chatSettingsContribution } from '@core/features/conversations/contributions/chat-settings';
import { filesSettingsContribution } from '@core/features/editor/contributions/settings';
import { mcpAppsSettingsContribution } from '@core/features/mcp-apps/contributions/settings';
import { mediaProvidersSettingsContribution } from '@core/features/media-providers/contributions/settings';
import {
  localProjectSettingsSchemaContribution,
  projectSettingsContribution,
} from '@core/features/projects/contributions/settings';
import { secretsSettingsContribution } from '@core/features/secrets/contributions/settings';
import { simulatorSettingsContribution } from '@core/features/simulator/contributions/settings';
import { snapshotSettingsContribution } from '@core/features/snapshot/contributions/settings';
import { changesViewModeSettingsContribution } from '@core/features/source-control/contributions/settings';
import { storageCleanupSettingsContribution } from '@core/features/storage-cleanup/contributions/settings';
import { subagentRoutingSettingsContribution } from '@core/features/subagent-routing/contributions/settings';
import { taskSettingsContribution } from '@core/features/tasks/contributions/settings';
import { terminalSettingsContribution } from '@core/features/terminals/contributions/settings';
import { textGenerationSettingsContribution } from '@core/features/text-generation/contributions/settings';
import { updateSettingsContribution } from '@core/features/updates/contributions/settings';
import { widgetsSettingsContribution } from '@core/features/widgets/contributions/settings';
import { powerSettingsContribution } from '@core/features/workbench/contributions/power-settings';
import {
  interfaceSettingsContribution,
  keyboardSettingsContribution,
  openInSettingsContribution,
  themeSettingsContribution,
} from '@core/features/workbench/contributions/settings';
import { codeWorkflowsSettingsContribution } from '@core/features/workflows/contributions/settings';
import type { SettingsValues } from '@core/primitives/settings/api';
import { hostSettingsSchemaContribution } from '@core/services/hosts/contributions/settings';
import { notificationSettingsContribution } from '@core/services/notifications/contributions/settings';

/**
 * Schema-level view of every settings contribution: this manifest is shared
 * between the browser and node programs, so contributions whose defaults need
 * node APIs (localProject, remoteMachine) appear here as schema contributions
 * only. The node settings manifest overlays the full contributions with
 * defaults for the settings store.
 */
export const appSettingsSchemaContributions = {
  localProject: localProjectSettingsSchemaContribution,
  project: projectSettingsContribution,
  tasks: taskSettingsContribution,
  files: filesSettingsContribution,
  defaultAgent: defaultAgentSettingsContribution,
  keyboard: keyboardSettingsContribution,
  notifications: notificationSettingsContribution,
  theme: themeSettingsContribution,
  openIn: openInSettingsContribution,
  interface: interfaceSettingsContribution,
  terminal: terminalSettingsContribution,
  browserPreview: browserPreviewSettingsContribution,
  browser: browserSettingsContribution,
  computerUse: computerUseSettingsContribution,
  changesViewMode: changesViewModeSettingsContribution,
  remoteMachine: hostSettingsSchemaContribution,
  updates: updateSettingsContribution,
  simulator: simulatorSettingsContribution,
  power: powerSettingsContribution,
  widgets: widgetsSettingsContribution,
  mcpApps: mcpAppsSettingsContribution,
  textGeneration: textGenerationSettingsContribution,
  secrets: secretsSettingsContribution,
  snapshot: snapshotSettingsContribution,
  chat: chatSettingsContribution,
  codeWorkflows: codeWorkflowsSettingsContribution,
  appearance: appearanceSettingsContribution,
  storageCleanup: storageCleanupSettingsContribution,
  atlas: atlasSettingsContribution,
  subagentRouting: subagentRoutingSettingsContribution,
  mediaProviders: mediaProvidersSettingsContribution,
  cinetic: cineticSettingsContribution,
} as const;

export type AppSettings = SettingsValues<typeof appSettingsSchemaContributions>;
export type AppSettingsKey = keyof AppSettings;

export const AppSettingsKeys = Object.keys(appSettingsSchemaContributions) as AppSettingsKey[];
