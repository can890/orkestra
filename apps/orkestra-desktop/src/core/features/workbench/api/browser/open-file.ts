import type { HostFileRef } from '@orkestra/core/primitives/path/api';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { nativePathFromHost } from '@core/primitives/desktop-runtime/api';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import { focusTracker } from '@core/primitives/telemetry/browser/focus-tracker';
import type { OpenTarget } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { getFocusedTaskSurface } from './focused-task-surface';
import { getTaskComposition } from './task-composition-selectors';

const CONVERSATION_TAB_KINDS = new Set(['acp-chat', 'conversation']);

type FileRoutingPane = {
  resolvedTabs?: ReadonlyArray<{ kind: string }>;
};

type FileRoutingLayout = {
  activePaneId?: string;
  canInsertPane?: boolean;
  focusedPane?: FileRoutingPane;
  groups?: ReadonlyArray<{ paneId: string; pane: FileRoutingPane }>;
};

function isConversationPane(pane: FileRoutingPane | undefined): boolean {
  return Boolean(pane?.resolvedTabs?.some((tab) => CONVERSATION_TAB_KINDS.has(tab.kind)));
}

/**
 * Keeps AI conversation panes dedicated to chat when opening files:
 * - If the focused pane hosts a conversation, files route to an existing
 *   non-conversation side pane (or split one to the right) instead of covering
 *   the active AI chat.
 * - If the focused pane is already a non-conversation document pane and a
 *   caller asks for `'right'` (e.g. clicking a second image/file link from chat
 *   while focus remained in the side pane), reuse that document pane instead of
 *   spawning extra narrow columns.
 */
function resolveFileOpenTarget(
  paneLayout: FileRoutingLayout,
  requested: 'active' | 'right'
): OpenTarget {
  const groups = paneLayout.groups;
  const focusedPane = paneLayout.focusedPane;
  if (!groups || !focusedPane) return requested;

  const focusedIsChat = isConversationPane(focusedPane);

  if (requested === 'right') {
    if (!focusedIsChat && paneLayout.activePaneId) {
      return { paneId: paneLayout.activePaneId };
    }
    const existingDocPane = groups.find((group) => !isConversationPane(group.pane));
    if (existingDocPane) return { paneId: existingDocPane.paneId };
    return 'right';
  }

  if (focusedIsChat) {
    const existingDocPane = groups.find((group) => !isConversationPane(group.pane));
    if (existingDocPane) return { paneId: existingDocPane.paneId };
    if (paneLayout.canInsertPane) return 'right';
  }

  return 'active';
}

export interface OpenFileContext {
  projectId: string;
  taskId: string;
}

export interface OpenFileOptions {
  /** Task whose composition hosts the tab. Defaults to the focused task view. */
  context?: OpenFileContext;
  /** Pane placement: the focused pane, or the pane to its right (split if needed). */
  target?: 'active' | 'right';
  /** Open as a preview (italic, replaced-by-next-preview) tab. Defaults to pinned. */
  preview?: boolean;
  /**
   * Also reveal the file in the Files sidebar and move focus to the editor —
   * the "navigate to this file" intent (chat links, command palette). Sidebar
   * clicks leave this off: the tree already shows the file and keeps focus.
   */
  reveal?: boolean;
}

/**
 * The single entry point for opening a file in the editor (spec §10). Routes
 * placement through the pane/tab-layout machinery and never touches content:
 * the file tab acquires buffer and disk facets from the app-global
 * OpenFileStore when it mounts, so there is no existence precheck here —
 * missing files open as a tab showing the store's `error(not-found)`
 * placeholder.
 *
 * Returns false when no task composition could be resolved for the context.
 */
export function openFile(ref: HostFileRef, options: OpenFileOptions = {}): boolean {
  const context = options.context ?? focusedTaskContext();
  if (!context) return false;
  const composition = getTaskComposition(context.projectId, context.taskId);
  if (!composition) return false;

  const path = nativePathFromHost(ref.path);
  const target = resolveFileOpenTarget(composition.paneLayout, options.target ?? 'active');
  composition.paneLayout.open('file', { path }, { preview: options.preview ?? false, target });
  if (options.reveal) {
    focusTracker.transition({ mainPanel: 'editor' }, 'panel_switch');
    composition.setFocusedRegion('main');
    composition.revealWorkspaceFile(path);
  }
  return true;
}

function focusedTaskContext(): OpenFileContext | undefined {
  const current = getNavigation().currentRef;
  if (current.viewId !== taskViewDef.id) {
    // Outside the task view (for example the board) the focused surface owns the task.
    const surface = getFocusedTaskSurface();
    return surface ? { projectId: surface.projectId, taskId: surface.taskId } : undefined;
  }
  const { projectId, taskId } = current.params as { projectId?: string; taskId?: string };
  return projectId && taskId ? { projectId, taskId } : undefined;
}
