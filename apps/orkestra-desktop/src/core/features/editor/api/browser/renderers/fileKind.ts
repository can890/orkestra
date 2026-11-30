import type { ManagedFileKind } from '../../../browser/renderers/types';

/** Raster image extensions — rendered with <img>, not Monaco. */
export const RASTER_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp']);

/** HTML extensions — rendered with the HTML preview iframe. */
export const HTML_EXTS = new Set(['html', 'htm']);

/** Mermaid diagram extensions — rendered as SVG diagrams + editable source. */
export const MERMAID_EXTS = new Set(['mmd', 'mermaid']);

/** Font extensions — rendered with FontFace specimen preview. */
export const FONT_EXTS = new Set(['ttf', 'otf', 'woff', 'woff2']);

/** OpenXML Office document extensions — parsed from ZIP/XML for preview. */
export const OFFICE_EXTS = new Set(['docx', 'xlsx', 'pptx']);

/**
 * Known binary / non-text extensions — shown as "unsupported" instead of
 * attempting to load into Monaco.
 */
export const BINARY_EXTS = new Set([
  'apk',
  'aab',
  'ipa',
  'xapk',
  'apks',
  'app',
  'appimage',
  'deb',
  'rpm',
  'msi',
  'exe',
  'dll',
  'so',
  'dylib',
  'wasm',
  'zip',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  'zst',
  'lz4',
  'cab',
  '7z',
  'rar',
  'db',
  'sqlite',
  'sqlite3',
  'parquet',
  'class',
  'jar',
  'war',
  'ear',
  'aar',
  'whl',
  'vsix',
  'crx',
  'xpi',
  'nupkg',
  'pyc',
  'o',
  'a',
  'lib',
  'bin',
  'dat',
  'pkg',
  'dmg',
  'iso',
  'eot',
  'mp3',
  'mp4',
  'wav',
  'ogg',
  'webm',
  'mov',
  'avi',
  'mkv',
  'm4v',
  'm4a',
  'aac',
  'flac',
  'wmv',
  'flv',
  'psd',
  'ai',
  'sketch',
  'fig',
  'blend',
  'glb',
  'gltf',
  'fbx',
  'stl',
  'heic',
  'heif',
  'epub',
  'mobi',
  'onnx',
  'safetensors',
  'gguf',
  'pt',
  'pth',
  'p12',
  'pfx',
  'jks',
  'keystore',
]);

/**
 * Determine the kind of a file purely from its extension, with no I/O.
 * Returns everything except `'too-large'`, which is set after reading the file
 * and checking the `truncated` flag from the FS layer.
 */
export function getFileKind(filePath: string): Exclude<ManagedFileKind, 'too-large'> {
  const base = filePath.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  if (RASTER_EXTS.has(ext)) return 'image';
  if (ext === 'svg') return 'svg';
  if (ext === 'csv') return 'csv';
  if (ext === 'md' || ext === 'mdx') return 'markdown';
  if (MERMAID_EXTS.has(ext)) return 'mermaid';
  if (ext === 'ipynb') return 'notebook';
  if (ext === 'pdf') return 'pdf';
  if (FONT_EXTS.has(ext)) return 'font';
  if (OFFICE_EXTS.has(ext)) return 'office';
  if (HTML_EXTS.has(ext)) return 'html';
  if (BINARY_EXTS.has(ext)) return 'binary';
  return 'text';
}

/** True for file kinds that default to rendered/preview mode. */
export function isPreviewableKind(kind: ManagedFileKind): boolean {
  return (
    kind === 'svg' ||
    kind === 'markdown' ||
    kind === 'mermaid' ||
    kind === 'notebook' ||
    kind === 'html' ||
    kind === 'csv'
  );
}

/** True for files backed by Monaco text models for source editing and saving. */
export function isMonacoBackedKind(kind: ManagedFileKind): boolean {
  return kind === 'text' || isPreviewableKind(kind);
}

/** True for files the diff viewer must not load into Monaco. */
export function isBinaryForDiff(filePath: string): boolean {
  const kind = getFileKind(filePath);
  return (
    kind === 'binary' ||
    kind === 'image' ||
    kind === 'svg' ||
    kind === 'pdf' ||
    kind === 'font' ||
    kind === 'office'
  );
}

/** True for files the diff viewer renders as an `<img>` preview instead of text. */
export function isImageForDiff(filePath: string): boolean {
  const kind = getFileKind(filePath);
  return kind === 'image' || kind === 'svg';
}
