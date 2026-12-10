import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type { MediaStudioMode, MediaStudioPresetId } from './catalog';

export interface MediaStudioGalleryItem {
  id: string;
  kind: 'image' | 'video';
  mode: MediaStudioMode;
  presetId: MediaStudioPresetId;
  presetName: string;
  prompt: string;
  negativePrompt?: string;
  filePath: string;
  filename: string;
  sizeBytes: number;
  width: number;
  height: number;
  steps: number;
  cfg: number;
  seed: number;
  frames?: number;
  fps?: number;
  useFastLora?: boolean;
  durationMs?: number;
  createdAt: number;
}

const MAX_GALLERY_ITEMS = 500;

export function resolveMediaStudioRootDir(
  env: Record<string, string | undefined> = process.env
): string {
  const override = env.SOVRA_MEDIA_STUDIO_DIR?.trim();
  if (override) return resolve(override);
  const home = env.HOME || homedir();
  return join(home, '.sovra', 'media-studio');
}

export function getMediaStudioOutputDir(
  env: Record<string, string | undefined> = process.env
): string {
  return join(resolveMediaStudioRootDir(env), 'outputs');
}

export function getMediaStudioGalleryPath(
  env: Record<string, string | undefined> = process.env
): string {
  return join(resolveMediaStudioRootDir(env), 'gallery.json');
}

function isValidGalleryItem(raw: unknown): raw is MediaStudioGalleryItem {
  if (!raw || typeof raw !== 'object') return false;
  const item = raw as Partial<MediaStudioGalleryItem>;
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    (item.kind === 'image' || item.kind === 'video') &&
    typeof item.filePath === 'string' &&
    typeof item.filename === 'string' &&
    typeof item.createdAt === 'number'
  );
}

function writeGalleryAtomic(
  items: MediaStudioGalleryItem[],
  env: Record<string, string | undefined> = process.env
): void {
  const galleryPath = getMediaStudioGalleryPath(env);
  mkdirSync(dirname(galleryPath), { recursive: true });
  const tmpPath = `${galleryPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(items, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, galleryPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function listMediaStudioGallery(
  env: Record<string, string | undefined> = process.env
): MediaStudioGalleryItem[] {
  const galleryPath = getMediaStudioGalleryPath(env);
  if (!existsSync(galleryPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(galleryPath, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(isValidGalleryItem)
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

export function addMediaStudioGalleryItem(
  item: MediaStudioGalleryItem,
  env: Record<string, string | undefined> = process.env
): MediaStudioGalleryItem {
  const existing = listMediaStudioGallery(env).filter((entry) => entry.id !== item.id);
  const next = [item, ...existing].slice(0, MAX_GALLERY_ITEMS);
  writeGalleryAtomic(next, env);
  return item;
}

export function isPathInsideOutputDir(
  targetPath: string,
  env: Record<string, string | undefined> = process.env
): boolean {
  const outputRoot = resolve(getMediaStudioOutputDir(env));
  const resolvedTarget = resolve(targetPath);
  return resolvedTarget.startsWith(`${outputRoot}${sep}`);
}

export function deleteMediaStudioGalleryItem(
  id: string,
  env: Record<string, string | undefined> = process.env
): { deleted: boolean; item?: MediaStudioGalleryItem } {
  const existing = listMediaStudioGallery(env);
  const index = existing.findIndex((entry) => entry.id === id);
  if (index < 0) return { deleted: false };

  const [removed] = existing.splice(index, 1);
  writeGalleryAtomic(existing, env);

  if (removed?.filePath && isPathInsideOutputDir(removed.filePath, env)) {
    try {
      rmSync(resolve(removed.filePath), { force: true });
    } catch {
      // Dosya daha önce silinmiş olabilir; metadata temizlendi.
    }
  }

  return { deleted: true, item: removed };
}
