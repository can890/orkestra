import { encodeResourceUri, type HostFileRef } from '@orkestra/core/primitives/path/api';
import { createScope } from '@orkestra/shared/concurrency';
import { observe, pin, remote } from '@orkestra/wire/state';
import { filesWireContract, type FilesContentModel } from '../contract';
import { getFilesClient } from './client';

/**
 * Watches a file's disk content and invokes `onChange` with every snapshot.
 * Intended for config-file watchers (e.g. `.orkestra.json`), not open editors —
 * editor tabs acquire interest through OpenFileStore instead.
 */
export async function watchFileContent(
  ref: HostFileRef,
  onChange: (content: FilesContentModel) => void
): Promise<() => void> {
  if (typeof window === 'undefined') return () => {};
  const client = await getFilesClient();
  const uri = encodeResourceUri(ref);
  const scope = createScope({ label: `watch-file-content:${uri}` });
  const contentRemote = remote(filesWireContract.content, client.content, { scope, lingerMs: 0 });
  const model = contentRemote({ uri, source: 'disk' });
  pin(scope, [model.states.content]);
  observe(
    model.states.content,
    (current) => {
      if (current.value) onChange(current.value);
    },
    { scope }
  );
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    void (async () => {
      try {
        await contentRemote.dispose();
      } finally {
        await scope.dispose();
      }
    })();
  };
}

/**
 * Opens an `orkestra-media://` streaming URL (zero memory buffering, no size limit, Range/206)
 * for PDF, image, video, and audio previews. Call `dispose()` when the preview unmounts.
 */
export async function openMediaStreamUrl(ref: HostFileRef, signal?: AbortSignal) {
  const client = await getFilesClient();
  const result = await client.media.open({ uri: encodeResourceUri(ref) }, { signal });
  if (!result.success) return result;
  const { token, url, size, mimeType, name } = result.data;
  return {
    success: true as const,
    data: {
      url,
      size,
      mimeType,
      name,
      dispose: () => {
        void client.media.release({ token }).catch(() => undefined);
      },
    },
  };
}

/** Reads an image file's bytes (without any size limit) and returns them as a data URL for previews. */
export async function readImageFile(ref: HostFileRef) {
  const client = await getFilesClient();
  const result = await client.fs.readBytes({
    uri: encodeResourceUri(ref),
    options: { stream: true, offset: 0 },
  });
  if (!result.success) return result;
  const bytes = await result.data.bytes();
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const dataUrl = await blobToDataUrl(new Blob([buffer], { type: result.data.meta.mimeType }));
  return {
    success: true as const,
    data: {
      dataUrl,
      mimeType: result.data.meta.mimeType,
      size: result.data.meta.totalSize,
      truncated: result.data.meta.truncated,
    },
  };
}

/** Reads a binary file's raw bytes and metadata without any size limit for specialized previews. */
export async function readBinaryFile(ref: HostFileRef, signal?: AbortSignal) {
  const client = await getFilesClient();
  const result = await client.fs.readBytes(
    {
      uri: encodeResourceUri(ref),
      options: { stream: true, offset: 0 },
    },
    { signal }
  );
  if (!result.success) return result;
  const raw = await result.data.bytes();
  const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
  bytes.set(raw);
  return {
    success: true as const,
    data: {
      bytes,
      mimeType: result.data.meta.mimeType,
      size: result.data.meta.totalSize,
      truncated: result.data.meta.truncated,
    },
  };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(String(reader.result)), { once: true });
    reader.addEventListener('error', () => reject(reader.error ?? new Error('Image read failed')), {
      once: true,
    });
    reader.readAsDataURL(blob);
  });
}
