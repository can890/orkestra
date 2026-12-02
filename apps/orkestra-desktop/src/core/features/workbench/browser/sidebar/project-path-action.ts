import { toast } from '@orkestra/ui/react/primitives';
import {
  copyTextToClipboard,
  getHostClient,
} from '@core/primitives/desktop-host/browser/host-client';
import { detectPlatformContext } from '@core/primitives/keybindings/api';

type PlatformOs = ReturnType<typeof detectPlatformContext>['os'];

export function getOpenProjectFolderLabel(os: PlatformOs = detectPlatformContext().os): string {
  if (os === 'mac') return "Finder'da aç";
  if (os === 'windows') return "Dosya Gezgini'nde aç";
  return 'Klasörde aç';
}

export async function openLocalProjectFolder(projectPath: string): Promise<boolean> {
  const trimmed = projectPath.trim();
  if (!trimmed) return false;

  try {
    const result = await (
      await getHostClient()
    ).openIn({
      app: 'finder',
      path: trimmed,
    });
    if (!result?.success) {
      toast.error('Proje klasörü açılamadı', {
        description: result?.error || trimmed,
      });
      return false;
    }
    return true;
  } catch (error: unknown) {
    toast.error('Proje klasörü açılamadı', {
      description: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function copyProjectPath(projectPath: string): Promise<boolean> {
  const trimmed = projectPath.trim();
  if (!trimmed) return false;

  let copied = false;
  let lastError: string | undefined;

  try {
    const result = await copyTextToClipboard(trimmed);
    if (result?.success) {
      copied = true;
    } else {
      lastError = result?.error;
    }
  } catch (error: unknown) {
    lastError = error instanceof Error ? error.message : String(error);
  }

  if (!copied && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(trimmed);
      copied = true;
    } catch (error: unknown) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  if (!copied) {
    toast.error('Dosya yolu kopyalanamadı', {
      description: lastError || trimmed,
    });
    return false;
  }

  toast('Dosya yolu kopyalandı', { description: trimmed });
  return true;
}
