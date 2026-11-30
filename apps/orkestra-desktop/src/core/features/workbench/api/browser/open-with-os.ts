import type { HostFileRef } from '@orkestra/core/primitives/path/api';
import { toast } from '@orkestra/ui/react/primitives';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';
import { nativePathFromHost } from '@core/primitives/desktop-runtime/api';
import { detectPlatformContext } from '@core/primitives/keybindings/api';

const PLATFORM = detectPlatformContext().os;

/** Platform-native label for revealing a file in the OS file manager. */
export function getRevealInFolderLabel(): string {
  if (PLATFORM === 'mac') return 'Show in Finder';
  if (PLATFORM === 'windows') return 'Show in File Explorer';
  return 'Show in File Manager';
}

/**
 * Opens a file with the operating system's default application. The explicit
 * sibling verb of {@link openFile} (spec §10) — used by the chat "open
 * external" affordance and the binary/too-large placeholder actions — never a
 * silent fallback of the editor open path.
 */
export async function openWithOS(target: HostFileRef): Promise<void> {
  const path = nativePathFromHost(target.path);
  if (target.host.type !== 'local') {
    toast.error(`Could not open ${path}: default applications are only available for local files`);
    return;
  }
  const result = await (await getHostClient()).openPath({ ref: target });
  if (!result.success) {
    toast.error(`Could not open ${path}: ${result.error}`);
  }
}

/**
 * Reveals a local file in the OS file manager (Finder / File Explorer), or opens a local folder
 * directly. Remote (SSH) paths are never sent to the local OS.
 */
export async function revealInOS(target: HostFileRef): Promise<boolean> {
  const path = nativePathFromHost(target.path);
  if (target.host.type !== 'local') {
    toast.error(`Could not show ${path}: file manager is only available for local files`);
    return false;
  }
  const client = await getHostClient();
  if (typeof client.showPathInFolder !== 'function') return false;
  const result = await client.showPathInFolder({ ref: target });
  if (!result.success) {
    toast.error(`Could not show ${path}: ${result.error}`);
    return false;
  }
  return result.revealed;
}

/**
 * Opens a local path in the OS file manager only if it is an existing directory on disk;
 * returns false silently for files, missing paths, or remote hosts so callers can fall back to the
 * editor.
 */
export async function revealDirectoryInOS(target: HostFileRef): Promise<boolean> {
  if (target.host.type !== 'local') return false;
  const client = await getHostClient();
  if (typeof client.showPathInFolder !== 'function') return false;
  const result = await client.showPathInFolder({ ref: target, onlyIfDirectory: true });
  return result.success && result.revealed;
}
