import type { PendingPrompt } from './conversation-session';

export type OutboxScope = {
  deviceId: string;
  hostId: string;
  conversationId: string;
};

export const MAX_MOBILE_IMAGES = 4;
export const MAX_MOBILE_IMAGE_BYTES = 512 * 1024;
export const MAX_MOBILE_FILES = 3;
export const MAX_MOBILE_FILE_BYTES = 2 * 1024 * 1024;

export const MOBILE_FILE_MIME_TYPES = [
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'text/html',
  'text/xml',
  'text/javascript',
  'text/typescript',
  'text/css',
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/ogg',
  'audio/webm',
] as const;

export type MobileFileMimeType = (typeof MOBILE_FILE_MIME_TYPES)[number];

export type MobileImage = {
  name: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  data: string;
};

export type MobilePromptFile = {
  name: string;
  mimeType: MobileFileMimeType;
  data: string;
  size?: number;
};

export type ComposerDraft = {
  text: string;
  attachments: MobileImage[];
  files?: MobilePromptFile[];
};

type Snapshot = { draft: ComposerDraft; pending: PendingPrompt[] };

const PREFIX = 'orkestra.mobile-outbox.v1:';
const locks = new Set<string>();

export function outboxKey(scope: OutboxScope): string {
  return PREFIX + JSON.stringify([scope.deviceId, scope.hostId, scope.conversationId]);
}

function emptySnapshot(): Snapshot {
  return { draft: { text: '', attachments: [] }, pending: [] };
}

function isImage(value: unknown): value is MobileImage {
  if (!value || typeof value !== 'object') return false;
  const image = value as Partial<MobileImage>;
  return (
    typeof image.name === 'string' &&
    typeof image.data === 'string' &&
    !!image.data &&
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(image.mimeType ?? '')
  );
}

function isPending(value: unknown): value is PendingPrompt {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<PendingPrompt>;
  return (
    typeof item.promptId === 'string' &&
    !!item.promptId &&
    typeof item.text === 'string' &&
    ['auto', 'queue', 'steer'].includes(item.placement ?? '') &&
    ['waiting', 'sending', 'queued', 'delivered', 'failed'].includes(item.state ?? '') &&
    (item.error === null || typeof item.error === 'string') &&
    (item.attachments === undefined ||
      (Array.isArray(item.attachments) && item.attachments.every(isImage)))
  );
}

function read(key: string, forUpdate = false): Snapshot {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (!raw) return emptySnapshot();
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return emptySnapshot();
    }
    const rec = parsed as Record<string, unknown>;
    const rawDraft =
      typeof rec['draft'] === 'object' && rec['draft'] !== null && !Array.isArray(rec['draft'])
        ? (rec['draft'] as Record<string, unknown>)
        : {};
    const rawFiles = Array.isArray(rawDraft['files'])
      ? (rawDraft['files'] as MobilePromptFile[]).filter(
          (item) =>
            typeof item === 'object' &&
            item !== null &&
            typeof item.name === 'string' &&
            typeof item.mimeType === 'string' &&
            typeof item.data === 'string'
        )
      : [];
    const draft: ComposerDraft = {
      text: typeof rawDraft['text'] === 'string' ? rawDraft['text'] : '',
      attachments: Array.isArray(rawDraft['attachments'])
        ? rawDraft['attachments'].filter(isImage)
        : [],
      ...(rawFiles.length > 0 ? { files: rawFiles } : {}),
    };
    const pending = Array.isArray(rec['pending']) ? rec['pending'].filter(isPending) : [];
    return { draft, pending };
  } catch (error) {
    // Geçici bir okuma hatasında önceki taslağın ve mesajların üzerine yazma.
    if (forUpdate) throw error;
    return emptySnapshot();
  }
}

export function readOutbox(scope: OutboxScope): Snapshot {
  return read(outboxKey(scope));
}

export function updateOutbox(scope: OutboxScope, update: (value: Snapshot) => Snapshot): Snapshot {
  const key = outboxKey(scope);
  const updated = update(read(key, true));
  const normalizedDraft: ComposerDraft = {
    text: updated.draft.text,
    attachments: updated.draft.attachments,
    ...(updated.draft.files && updated.draft.files.length > 0
      ? { files: updated.draft.files }
      : {}),
  };
  const next: Snapshot = { draft: normalizedDraft, pending: updated.pending };
  if (
    next.pending.length ||
    next.draft.text ||
    next.draft.attachments.length ||
    (next.draft.files?.length ?? 0) > 0
  ) {
    globalThis.localStorage.setItem(key, JSON.stringify(next));
  } else {
    globalThis.localStorage.removeItem(key);
  }
  return next;
}

export function pendingChats(deviceId: string, hostId: string): string[] {
  try {
    return listPendingChats(deviceId, hostId);
  } catch {
    // Tarayıcı depolamayı kapatmışsa sonraki bağlantıda tekrar dene.
    return [];
  }
}

function listPendingChats(deviceId: string, hostId: string): string[] {
  const storage = globalThis.localStorage;
  if (!storage) return [];
  const prefix = PREFIX + JSON.stringify([deviceId, hostId]).slice(0, -1) + ',';
  const conversations: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    if (read(key).pending.some((item) => item.state === 'waiting' || item.state === 'sending')) {
      try {
        const [, , conversationId] = JSON.parse(key.slice(PREFIX.length)) as [
          string,
          string,
          string,
        ];
        if (typeof conversationId === 'string' && conversationId) {
          conversations.push(conversationId);
        }
      } catch {
        // Bozuk anahtarı atla.
      }
    }
  }
  return conversations;
}

export function claimOutbox(scope: OutboxScope | undefined): (() => void) | null {
  if (!scope) return () => {};
  const key = outboxKey(scope);
  if (locks.has(key)) return null;
  locks.add(key);
  return () => locks.delete(key);
}

const DEFAULT_MAX_COMPRESSED_BYTES = 480 * 1024;
const COMPRESS_MAX_SIDES = [1600, 1280, 960, 720, 512] as const;
const COMPRESS_QUALITIES = [0.82, 0.7, 0.58, 0.45] as const;

type DecodedImage = {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
};

async function decodeImageForCanvas(file: File): Promise<DecodedImage | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      };
    } catch {
      // Image öğesine düş.
    }
  }
  if (typeof Image === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) {
    return null;
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('image-load-failed'));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch {
    URL.revokeObjectURL(objectUrl);
    return null;
  }
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: 'image/webp' | 'image/jpeg',
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

function replaceImageExtension(name: string, mimeType: string): string {
  const ext = mimeType === 'image/webp' ? '.webp' : '.jpg';
  const base = name.replace(/\.[^./\\]+$/, '') || 'gorsel';
  return `${base}${ext}`;
}

/**
 * 256 KB üstü Android telefon fotoğraflarını HTMLCanvasElement ile otomatik yeniden boyutlandırıp
 * WebP/JPEG olarak `maxBytes` (varsayılan 240 KB) altına sıkıştırır. Canvas desteklemeyen
 * ortamlarda (ör. Node testleri) zarifçe orijinal dosyayı döner.
 */
export async function compressImageIfNeeded(
  file: File,
  maxBytes = DEFAULT_MAX_COMPRESSED_BYTES
): Promise<File> {
  if (file.size === 0 || file.size <= maxBytes) return file;
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return file;

  const canvas = document.createElement('canvas');
  if (!canvas || typeof canvas.getContext !== 'function' || typeof canvas.toBlob !== 'function') {
    return file;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return file;

  const decoded = await decodeImageForCanvas(file);
  if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
    decoded?.cleanup();
    return file;
  }

  let bestBlob: Blob | null = null;
  try {
    for (const maxSide of COMPRESS_MAX_SIDES) {
      const scale = Math.min(1, maxSide / Math.max(decoded.width, decoded.height));
      const targetWidth = Math.max(1, Math.round(decoded.width * scale));
      const targetHeight = Math.max(1, Math.round(decoded.height * scale));
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      ctx.clearRect(0, 0, targetWidth, targetHeight);
      ctx.drawImage(decoded.source, 0, 0, targetWidth, targetHeight);

      for (const mimeType of ['image/webp', 'image/jpeg'] as const) {
        for (const quality of COMPRESS_QUALITIES) {
          const blob = await canvasToBlob(canvas, mimeType, quality);
          if (!blob || blob.size === 0) continue;
          if (!bestBlob || blob.size < bestBlob.size) {
            bestBlob = blob;
          }
          if (blob.size <= maxBytes) {
            const outType =
              blob.type === 'image/webp' || blob.type === 'image/jpeg' ? blob.type : mimeType;
            return new File([blob], replaceImageExtension(file.name, outType), { type: outType });
          }
        }
      }
    }
  } finally {
    decoded.cleanup();
  }

  if (bestBlob && bestBlob.size < file.size) {
    const outType =
      bestBlob.type === 'image/webp' || bestBlob.type === 'image/jpeg'
        ? bestBlob.type
        : 'image/jpeg';
    return new File([bestBlob], replaceImageExtension(file.name, outType), { type: outType });
  }
  return file;
}

function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function formatMobileFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function readMobileImage(file: File): Promise<MobileImage> {
  const prepared = file.size > MAX_MOBILE_IMAGE_BYTES ? await compressImageIfNeeded(file) : file;
  const mimeType = prepared.type;
  if (
    mimeType !== 'image/png' &&
    mimeType !== 'image/jpeg' &&
    mimeType !== 'image/gif' &&
    mimeType !== 'image/webp'
  ) {
    throw new Error('PNG, JPEG, GIF veya WebP biçiminde bir görsel seçin.');
  }
  if (prepared.size === 0 || prepared.size > MAX_MOBILE_IMAGE_BYTES) {
    throw new Error('Her görsel en fazla 512 KB olabilir.');
  }
  const bytes = new Uint8Array(await prepared.arrayBuffer());
  const name = prepared.name.replaceAll(/[/\\\u0000-\u001f]/gu, '_').slice(0, 120) || 'Görsel';
  return { name, mimeType, data: encodeBytesBase64(bytes) };
}

const MIME_ALIASES: Readonly<Record<string, MobileFileMimeType>> = {
  'application/javascript': 'text/javascript',
  'application/x-javascript': 'text/javascript',
  'application/typescript': 'text/typescript',
  'application/xml': 'text/xml',
  'text/x-markdown': 'text/markdown',
  'audio/mp3': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
};

const EXT_TO_MIME: Readonly<Record<string, MobileFileMimeType>> = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  log: 'text/plain',
  yaml: 'text/plain',
  yml: 'text/plain',
  toml: 'text/plain',
  py: 'text/plain',
  rb: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  java: 'text/plain',
  kt: 'text/plain',
  swift: 'text/plain',
  c: 'text/plain',
  cpp: 'text/plain',
  h: 'text/plain',
  sql: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  xml: 'text/xml',
  svg: 'text/xml',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/typescript',
  mts: 'text/typescript',
  cts: 'text/typescript',
  tsx: 'text/typescript',
  css: 'text/css',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  webm: 'audio/webm',
};

function resolveMobileFileMimeType(file: File): MobileFileMimeType | null {
  const rawType = file.type.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if ((MOBILE_FILE_MIME_TYPES as readonly string[]).includes(rawType)) {
    return rawType as MobileFileMimeType;
  }
  if (rawType && MIME_ALIASES[rawType]) {
    return MIME_ALIASES[rawType]!;
  }
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  if (ext && EXT_TO_MIME[ext]) {
    return EXT_TO_MIME[ext]!;
  }
  return null;
}

export async function readMobileFile(file: File): Promise<MobilePromptFile> {
  const mimeType = resolveMobileFileMimeType(file);
  if (!mimeType) {
    throw new Error(
      'Desteklenmeyen dosya türü. PDF, metin, kod, JSON, CSV veya ses dosyası seçin.'
    );
  }
  if (file.size === 0) {
    throw new Error('Boş dosya eklenemez.');
  }
  if (file.size > MAX_MOBILE_FILE_BYTES) {
    throw new Error('Her dosya en fazla 2 MB olabilir.');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const name = file.name.replaceAll(/[/\\\u0000-\u001f]/gu, '_').slice(0, 120) || 'Dosya';
  return { name, mimeType, data: encodeBytesBase64(bytes), size: file.size };
}
