import { artifactSharesBrowserContributions } from '@core/features/artifact-shares/contributions/browser';
import { automationsBrowserContributions } from '@core/features/automations/contributions/browser';
import { boardBrowserContributions } from '@core/features/board/contributions/browser';
import { codeReviewBrowserContributions } from '@core/features/code-review/contributions/browser';
import { conversationsBrowserContributions } from '@core/features/conversations/contributions/browser';
import { desktopAppsBrowserContributions } from '@core/features/desktop-apps/contributions/browser';
import { devPerfBrowserContributions } from '@core/features/dev-perf/contributions/browser';
import { editorBrowserContributions } from '@core/features/editor/contributions/browser';
import { integrationsBrowserContributions } from '@core/features/integrations/contributions/browser';
import { libraryBrowserContributions } from '@core/features/library/contributions/browser';
import { machinesBrowserContributions } from '@core/features/machines/contributions/browser';
import { mediaStudioBrowserContributions } from '@core/features/media-studio/contributions/browser';
import { orchestraWorkflowBrowserContributions } from '@core/features/orchestra/contributions/browser';
import { projectsBrowserContributions } from '@core/features/projects/contributions/browser';
import { settingsBrowserContributions } from '@core/features/settings/contributions/browser';
import { skillsBrowserContributions } from '@core/features/skills/contributions/browser';
import { sourceControlBrowserContributions } from '@core/features/source-control/contributions/browser';
import { tasksBrowserContributions } from '@core/features/tasks/contributions/browser';
import { workbenchBrowserContributions } from '@core/features/workbench/contributions/browser';
import { workflowsBrowserContributions } from '@core/features/workflows/contributions/browser';

export const featureViewRuntimes = [
  ...workbenchBrowserContributions.views,
  ...automationsBrowserContributions.views,
  ...boardBrowserContributions.views,
  ...desktopAppsBrowserContributions.views,
  ...mediaStudioBrowserContributions.views,
  ...projectsBrowserContributions.views,
  ...settingsBrowserContributions.views,
  ...tasksBrowserContributions.views,
  ...workflowsBrowserContributions.views,
] as const;

export const featureModalDefs = [
  ...artifactSharesBrowserContributions.modalDefs,
  ...codeReviewBrowserContributions.modalDefs,
  ...conversationsBrowserContributions.modalDefs,
  ...desktopAppsBrowserContributions.modalDefs,
  ...devPerfBrowserContributions.modalDefs,
  ...editorBrowserContributions.modalDefs,
  ...integrationsBrowserContributions.modalDefs,
  ...libraryBrowserContributions.modalDefs,
  ...machinesBrowserContributions.modalDefs,
  ...orchestraWorkflowBrowserContributions.modalDefs,
  ...projectsBrowserContributions.modalDefs,
  ...settingsBrowserContributions.modalDefs,
  ...skillsBrowserContributions.modalDefs,
  ...sourceControlBrowserContributions.modalDefs,
  ...tasksBrowserContributions.modalDefs,
  ...workbenchBrowserContributions.modalDefs,
] as const;
