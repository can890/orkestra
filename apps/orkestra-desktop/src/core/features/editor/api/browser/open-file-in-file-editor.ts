import type { HostFileRef } from '@orkestra/core/primitives/path/api';
import { getFileKind } from '@core/features/editor/api/browser/renderers/fileKind';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import {
  asProvisioned,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { openFile } from '@core/features/workbench/api/browser/open-file';
import {
  openWithOS,
  revealDirectoryInOS,
  revealInOS,
} from '@core/features/workbench/api/browser/open-with-os';
import { getTaskComposition } from '@core/features/workbench/api/browser/task-composition-selectors';
import { workspaceRegistry } from '@core/features/workspaces/api/browser/stores/workspace-registry';
import {
  absoluteRuntimePath,
  hostFileRefFromNativePath,
  hostPathFromNative,
  nativePathFromHost,
  relativePathWithin,
} from '@core/primitives/desktop-runtime/api';
import { log } from '@core/primitives/logging/browser/logger';

/**
 * Resolves an agent's path spelling — relative, subdirectory-relative, or
 * absolute — against the task's workspace root into a canonical identity on
 * the task's host. Paths outside the workspace are ordinary absolute
 * HostFileRefs on the same host (spec §5/§10); null only for spellings that
 * cannot form a path at all.
 */
function resolveTaskFileRef(
  workspacePath: string,
  sshConnectionId: string | undefined,
  filePath: string
): HostFileRef | null {
  try {
    const root = hostPathFromNative(workspacePath);
    const resolved = absoluteRuntimePath(root, filePath);
    return hostFileRefFromNativePath(nativePathFromHost(resolved), sshConnectionId);
  } catch {
    return null;
  }
}

function isWithinWorkspace(workspacePath: string, filePath: HostFileRef['path']): boolean {
  try {
    relativePathWithin(hostPathFromNative(workspacePath), filePath);
    return true;
  } catch {
    return false;
  }
}

function isExplicitDirectoryPath(filePath: string): boolean {
  const trimmed = filePath.trim();
  return trimmed.length > 1 && (trimmed.endsWith('/') || trimmed.endsWith('\\'));
}

function hasNoFileExtension(filePath: string): boolean {
  const trimmed = filePath.trim().replace(/[\\/]+$/, '');
  const base = trimmed.split(/[\\/]/).pop() ?? '';
  if (!base || base === '.' || base === '..') return true;
  return base.lastIndexOf('.') <= 0;
}

/**
 * Thin adapter over the {@link openFile} seam for callers that carry task ids
 * and possibly-relative paths (chat links, command palette). Pure resolution +
 * open: no existence precheck — a link to a missing file opens a tab showing
 * the store's not-found placeholder, which auto-recovers once the file is
 * created.
 *
 * Local binary deliverables (e.g. `.apk`, `.dmg`, `.zip`) and local directories
 * cannot be edited in the code pane; on the local machine they reveal directly
 * in the OS file manager (Finder / Explorer). Remote (SSH) workspaces keep the
 * in-app editor flow because local Finder cannot reach remote paths.
 */
export async function openFileInTaskEditor(
  projectId: string,
  taskId: string,
  filePath: string,
  options: { target?: 'active' | 'right'; line?: number; reveal?: boolean } = {}
): Promise<void> {
  const provisioned = asProvisioned(getTaskStore(projectId, taskId));
  if (!provisioned) return;
  const workspace = workspaceRegistry.get(provisioned.workspaceId);
  if (!workspace) return;
  const ref = resolveTaskFileRef(workspace.path, workspace.sshConnectionId, filePath);
  if (ref === null) {
    log.warn('[openFileInTaskEditor] Unresolvable file path:', filePath);
    return;
  }

  if (ref.host.type === 'local' && options.line === undefined) {
    if (getFileKind(filePath) === 'binary' || isExplicitDirectoryPath(filePath)) {
      await revealInOS(ref);
      return;
    }
    if (hasNoFileExtension(filePath) && (await revealDirectoryInOS(ref))) {
      return;
    }
  }

  const inWorkspace = isWithinWorkspace(workspace.path, ref.path);
  const opened = openFile(ref, {
    context: { projectId, taskId },
    target: options.target ?? 'active',
    // `reveal: false` dosyayı açar ama Dosyalar kenar çubuğunu ve odağı değiştirmez (otomatik açma).
    // Çalışma alanı dışındaki dosyalarda kenar çubuğundaki ağaçta gösterme denemesi yapılmaz.
    reveal: options.reveal ?? inWorkspace,
  });
  if (!opened || options.line === undefined) return;

  const resource = getTaskComposition(
    projectId,
    taskId
  )?.paneLayout.focusedPane.activeResourceOfKind<FileTabResource>('file');
  resource?.requestSelection({
    lineNumber: Math.max(1, Math.trunc(options.line)),
    startColumn: 1,
    endColumn: 1,
  });
}

/**
 * Opens a file in the pane immediately to the right of the currently focused
 * pane. If no right pane exists it is created by splitting. Intended for chat
 * file affordances so the file appears beside the transcript without replacing
 * it.
 */
export async function openFileInAdjacentPane(
  projectId: string,
  taskId: string,
  filePath: string,
  options: { line?: number } = {}
): Promise<void> {
  return openFileInTaskEditor(projectId, taskId, filePath, { ...options, target: 'right' });
}

/**
 * Terminal sugar over the seam (spec §10). Callers choose the pane target;
 * the explicit "open external" affordance hands off to the OS via
 * {@link openWithOS}.
 */
export function makeFileLinkHandlers(
  projectId: string,
  taskId: string,
  options: { target?: 'active' | 'right' } = {}
): { onOpenFile: (filePath: string) => void; onOpenExternal: (filePath: string) => void } {
  return {
    onOpenFile: (filePath) => {
      void openFileInTaskEditor(projectId, taskId, filePath, options);
    },
    onOpenExternal: (filePath) => {
      const provisioned = asProvisioned(getTaskStore(projectId, taskId));
      if (!provisioned) return;
      const workspace = workspaceRegistry.get(provisioned.workspaceId);
      if (!workspace) return;
      const ref = resolveTaskFileRef(workspace.path, workspace.sshConnectionId, filePath);
      if (ref) void openWithOS(ref);
    },
  };
}
