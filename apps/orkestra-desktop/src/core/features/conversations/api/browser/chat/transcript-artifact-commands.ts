import { encodeResourceUri } from '@orkestra/core/primitives/path/api';
import type { ChatCommands } from '@core/features/conversations/api/browser/chat/chat-transcript';
import { getFilesClient, type FilesClient } from '@core/features/files/api/browser/client';
import { getMachinesStore } from '@core/features/machines/contributions/app-stores';
import { getProjectStore } from '@core/features/projects/api/browser/stores/project-selectors';
import {
  asProvisioned,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { workspaceRegistry } from '@core/features/workspaces/api/browser/stores/workspace-registry';
import {
  absoluteRuntimePath,
  hostFileRefFromNativePath,
  hostPathFromNative,
  nativePathFromHost,
} from '@core/primitives/desktop-runtime/api';

type ArtifactHostCandidate = {
  ref: ReturnType<typeof hostFileRefFromNativePath>;
  filePath: string;
};

type ArtifactHostResolution =
  | {
      supported: true;
      primary: ArtifactHostCandidate;
      fallbacks: ArtifactHostCandidate[];
      cacheKey: string;
    }
  | { supported: false; message: string };

const OS_ROOT_PREFIXES = [
  '/users/',
  '/home/',
  '/tmp/',
  '/private/',
  '/var/',
  '/opt/',
  '/etc/',
  '/system/',
  '/library/',
  '/applications/',
  '/volumes/',
  '/root/',
  '/srv/',
  '/mnt/',
  '/proc/',
  '/sys/',
  '/dev/',
  '/usr/',
  '/bin/',
  '/sbin/',
];

const WEB_ROOT_SUBDIRS = [
  'public',
  '',
  'static',
  'assets',
  'src/assets',
  'apps/web/public',
  'web/public',
  'client/public',
  'frontend/public',
  'app/public',
  'dist',
];

const FALLBACK_MIME_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  heic: 'image/heic',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac',
};

const RESOLVED_FALLBACK_TTL_MS = 5 * 60 * 1000;
const RESOLVED_FALLBACK_MAX_ENTRIES = 1000;

const resolvedFallbackCache = new Map<string, { candidate: ArtifactHostCandidate; at: number }>();

/** Belirli bir görev veya tüm görevler için yedek yol önbelleğini temizler. */
export function clearResolvedArtifactCache(projectId?: string, taskId?: string): void {
  if (!projectId && !taskId) {
    resolvedFallbackCache.clear();
    return;
  }
  const prefix = taskId ? `${projectId ?? ''}::${taskId}::` : `${projectId ?? ''}::`;
  for (const key of resolvedFallbackCache.keys()) {
    if (key.startsWith(prefix)) resolvedFallbackCache.delete(key);
  }
}

function getCachedFallback(cacheKey: string): ArtifactHostCandidate | undefined {
  const entry = resolvedFallbackCache.get(cacheKey);
  if (!entry) return undefined;
  if (Date.now() - entry.at > RESOLVED_FALLBACK_TTL_MS) {
    resolvedFallbackCache.delete(cacheKey);
    return undefined;
  }
  return entry.candidate;
}

function setCachedFallback(cacheKey: string, candidate: ArtifactHostCandidate): void {
  if (resolvedFallbackCache.size >= RESOLVED_FALLBACK_MAX_ENTRIES) {
    const oldest = resolvedFallbackCache.keys().next().value;
    if (oldest !== undefined) resolvedFallbackCache.delete(oldest);
  }
  resolvedFallbackCache.set(cacheKey, { candidate, at: Date.now() });
}

function safeProjectRepoPath(
  projectId: string,
  expectedSshConnectionId: string | undefined
): string | undefined {
  try {
    const project = getProjectStore(projectId)?.data;
    if (!project?.path) return undefined;
    const projectSshId = project.type === 'ssh' ? project.connectionId : undefined;
    if (projectSshId !== expectedSshConnectionId) return undefined;
    return project.path;
  } catch {
    return undefined;
  }
}

function safeConnectedSshMachines(): Array<{ id: string; username?: string }> {
  try {
    const store = getMachinesStore();
    return store.connections
      .filter((conn) => store.stateFor(conn.id) === 'connected')
      .map((conn) => ({ id: conn.id, username: conn.username }));
  } catch {
    return [];
  }
}

function inferHomeDirectory(paths: Array<string | undefined>): string | undefined {
  for (const candidate of paths) {
    if (!candidate) continue;
    const posixMatch = /^(\/(?:Users|home)\/[^/]+)(?:\/|$)/.exec(candidate);
    if (posixMatch?.[1]) return posixMatch[1];
    const winMatch = /^([A-Za-z]:\\Users\\[^\\]+)(?:\\|$)/i.exec(candidate);
    if (winMatch?.[1]) return winMatch[1];
  }
  return undefined;
}

function isOsRootPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return OS_ROOT_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function hasInvalidTemplateOrGlob(filePath: string): boolean {
  return /\$\{[^}]+\}|[*<>]|%0?\d*[dfsx]/.test(filePath);
}

function joinPathSegment(base: string, relative: string): string {
  const trimmedBase = base.replace(/[\\/]+$/, '');
  const trimmedRel = relative.replace(/^\/+/, '');
  if (!trimmedRel) return trimmedBase;
  return `${trimmedBase}/${trimmedRel}`;
}

function pathNormalizationVariants(filePath: string): string[] {
  const variants: string[] = [];
  const push = (value: string) => {
    if (value && value !== filePath && !variants.includes(value)) variants.push(value);
  };

  let decoded = filePath;
  if (/%[0-9A-Fa-f]{2}/.test(filePath)) {
    try {
      decoded = decodeURIComponent(filePath);
      push(decoded);
    } catch {
      // Geçersiz yüzde kodlamasını yok say.
    }
  }

  for (const value of [filePath, decoded]) {
    if (/[^\x00-\x7f]/.test(value)) {
      push(value.normalize('NFC'));
      push(value.normalize('NFD'));
    }
  }
  return variants;
}

function tryBuildCandidate(
  basePath: string | undefined,
  filePath: string,
  sshConnectionId: string | undefined
): ArtifactHostCandidate | null {
  try {
    const resolvedPath = basePath
      ? nativePathFromHost(absoluteRuntimePath(hostPathFromNative(basePath), filePath))
      : filePath;
    return {
      ref: hostFileRefFromNativePath(resolvedPath, sshConnectionId),
      filePath: resolvedPath,
    };
  } catch {
    return null;
  }
}

/**
 * Single uri -> host file mapping (plus ordered fallback candidates for web-root,
 * percent-encoded, Unicode NFC/NFD, worktree->repo, and cross-host local/SSH paths)
 * shared by the existence probe, resolver, streamer, and saver.
 */
function resolveArtifactHostCandidates(
  context: { projectId: string; taskId: string },
  uri: string
): ArtifactHostResolution {
  const task = asProvisioned(getTaskStore(context.projectId, context.taskId));
  const workspace = task ? workspaceRegistry.get(task.workspaceId) : undefined;
  if (!workspace) throw new Error('Çalışma alanına bağlanılamadı.');

  let filePath = uri.trim();
  if (!filePath || filePath.includes('\0')) {
    return { supported: false, message: 'Dosya bulunamadı.' };
  }

  if (/^file:/i.test(filePath)) {
    let url: URL;
    try {
      url = new URL(filePath);
    } catch {
      return { supported: false, message: 'Dosya adresi desteklenmiyor.' };
    }
    if (url.hostname && url.hostname !== 'localhost') {
      return { supported: false, message: 'Dosya adresi desteklenmiyor.' };
    }
    try {
      filePath = decodeURIComponent(url.pathname);
    } catch {
      filePath = url.pathname;
    }
    if (/^\/[A-Za-z]:\//.test(filePath)) filePath = filePath.slice(1);
  } else if (filePath.startsWith('sandbox:')) {
    filePath = (filePath.slice('sandbox:'.length).split(/[?#]/)[0] ?? '').trim();
  } else if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(filePath) && !/^[A-Za-z]:[\\/]/.test(filePath)) {
    return { supported: false, message: 'Bu çıktı adresinin önizlemesi desteklenmiyor.' };
  } else {
    filePath = (filePath.split(/[?#]/)[0] ?? '').trim();
  }

  if (!filePath || filePath.includes('\0') || hasInvalidTemplateOrGlob(filePath)) {
    return { supported: false, message: 'Dosya bulunamadı.' };
  }

  const repoPath = safeProjectRepoPath(context.projectId, workspace.sshConnectionId);

  if (filePath === '~' || filePath.startsWith('~/')) {
    const home = inferHomeDirectory([workspace.path, repoPath]);
    if (!home) return { supported: false, message: 'Dosya bulunamadı.' };
    filePath = filePath === '~' ? home : `${home}/${filePath.slice(2)}`;
  }

  const primary = tryBuildCandidate(workspace.path, filePath, workspace.sshConnectionId);
  if (!primary) return { supported: false, message: 'Dosya bulunamadı.' };

  const seenUris = new Set<string>([encodeResourceUri(primary.ref)]);
  const fallbacks: ArtifactHostCandidate[] = [];
  const addFallback = (candidate: ArtifactHostCandidate | null) => {
    if (!candidate) return;
    const encoded = encodeResourceUri(candidate.ref);
    if (seenUris.has(encoded)) return;
    seenUris.add(encoded);
    fallbacks.push(candidate);
  };

  // 1) Aynı host üzerinde yüzde kodlaması (%20 vb.) ve Unicode NFC/NFD varyantları
  const pathVariants = pathNormalizationVariants(filePath);
  for (const variant of pathVariants) {
    addFallback(tryBuildCandidate(workspace.path, variant, workspace.sshConnectionId));
  }

  // 2) macOS /private/tmp <-> /tmp ve /private/var <-> /var eşlemeleri
  if (primary.filePath.startsWith('/private/tmp/')) {
    addFallback(
      tryBuildCandidate(undefined, primary.filePath.slice('/private'.length), workspace.sshConnectionId)
    );
  } else if (primary.filePath.startsWith('/tmp/')) {
    addFallback(tryBuildCandidate(undefined, `/private${primary.filePath}`, workspace.sshConnectionId));
  }

  // 3) Web kökü (/covers/..., /brand/..., /assets/...) ve göreli yol yedekleri
  const allFileForms = [filePath, ...pathVariants];
  const isPosixWebRootCandidate =
    filePath.startsWith('/') && !filePath.startsWith('//') && !isOsRootPath(filePath);
  const isRelativePath =
    !filePath.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(filePath);

  if (isPosixWebRootCandidate) {
    for (const form of allFileForms) {
      const stripped = form.replace(/^\/+/, '');
      if (!stripped || stripped.split('/').includes('..')) continue;
      for (const subdir of WEB_ROOT_SUBDIRS) {
        const joined = subdir ? `${subdir}/${stripped}` : stripped;
        addFallback(tryBuildCandidate(workspace.path, joined, workspace.sshConnectionId));
      }
      if (repoPath && repoPath !== workspace.path) {
        addFallback(tryBuildCandidate(repoPath, `public/${stripped}`, workspace.sshConnectionId));
        addFallback(tryBuildCandidate(repoPath, stripped, workspace.sshConnectionId));
        addFallback(tryBuildCandidate(repoPath, `assets/${stripped}`, workspace.sshConnectionId));
      }
    }
  } else if (isRelativePath) {
    for (const form of allFileForms) {
      if (form.split(/[\\/]/).includes('..')) continue;
      addFallback(tryBuildCandidate(workspace.path, `public/${form}`, workspace.sshConnectionId));
      addFallback(tryBuildCandidate(workspace.path, `assets/${form}`, workspace.sshConnectionId));
      addFallback(tryBuildCandidate(workspace.path, `static/${form}`, workspace.sshConnectionId));
      if (repoPath && repoPath !== workspace.path) {
        addFallback(tryBuildCandidate(repoPath, form, workspace.sshConnectionId));
        addFallback(tryBuildCandidate(repoPath, `public/${form}`, workspace.sshConnectionId));
      }
    }
  }

  // 4) Worktree <-> ana depo eşlemesi (worktree silindiyse ya da dosya ana depodaysa)
  if (repoPath && repoPath !== workspace.path) {
    const wsPrefix = `${workspace.path.replace(/[\\/]+$/, '')}/`;
    const repoPrefix = `${repoPath.replace(/[\\/]+$/, '')}/`;
    if (primary.filePath.startsWith(wsPrefix)) {
      const rel = primary.filePath.slice(wsPrefix.length);
      addFallback(
        tryBuildCandidate(undefined, joinPathSegment(repoPath, rel), workspace.sshConnectionId)
      );
    } else if (primary.filePath.startsWith(repoPrefix)) {
      const rel = primary.filePath.slice(repoPrefix.length);
      addFallback(
        tryBuildCandidate(undefined, joinPathSegment(workspace.path, rel), workspace.sshConnectionId)
      );
    }
  }

  const worktreeTailMatch =
    /\/(?:\.orkestra-worktrees|worktrees)\/[^/]+\/orkestra-[^/]+\/(.+)$/.exec(primary.filePath);
  if (worktreeTailMatch?.[1] && !worktreeTailMatch[1].split('/').includes('..')) {
    const tail = worktreeTailMatch[1];
    addFallback(tryBuildCandidate(workspace.path, tail, workspace.sshConnectionId));
    if (repoPath && repoPath !== workspace.path) {
      addFallback(tryBuildCandidate(repoPath, tail, workspace.sshConnectionId));
    }
  }

  // 5) Çapraz makine yedeği: yerel Mac sohbetindeki Linux (/home/..., /tmp/...) yolu bağlı SSH
  // makinesinde olabilir; SSH sohbetindeki macOS (/Users/...) yolu yerel Mac'te olabilir.
  const crossHostForms = [primary.filePath, ...pathNormalizationVariants(primary.filePath)];
  if (!workspace.sshConnectionId) {
    if (/^\/(?:home|tmp|var|opt|srv|mnt)\//.test(primary.filePath)) {
      const targetUser = /^\/home\/([^/]+)\//.exec(primary.filePath)?.[1];
      const connected = safeConnectedSshMachines().sort((a, b) => {
        if (!targetUser) return 0;
        const aMatch = a.username === targetUser ? 0 : 1;
        const bMatch = b.username === targetUser ? 0 : 1;
        return aMatch - bMatch;
      });
      for (const machine of connected) {
        for (const form of crossHostForms) {
          addFallback(tryBuildCandidate(undefined, form, machine.id));
        }
      }
    }
  } else if (/^\/(?:Users|private|Applications|Volumes|tmp)\//.test(primary.filePath)) {
    for (const form of crossHostForms) {
      addFallback(tryBuildCandidate(undefined, form, undefined));
    }
  }

  const cacheKey = `${context.projectId}::${context.taskId}::${workspace.path}::${workspace.sshConnectionId ?? 'local'}::${uri}`;
  return { supported: true, primary, fallbacks, cacheKey };
}

type ExistsOutcome = 'present' | 'missing' | 'error';

async function probeCandidateExists(
  client: FilesClient,
  candidate: ArtifactHostCandidate,
  options?: { signal?: AbortSignal }
): Promise<ExistsOutcome> {
  try {
    const result = await client.fs.exists({ uri: encodeResourceUri(candidate.ref) }, options);
    if (!result) return 'missing';
    if (result.success) return result.data.exists ? 'present' : 'missing';
    if (result.error.type === 'not-found') return 'missing';
    return 'error';
  } catch {
    return 'error';
  }
}

async function findFirstExistingFallback(
  client: FilesClient,
  fallbacks: readonly ArtifactHostCandidate[],
  options?: { signal?: AbortSignal }
): Promise<ArtifactHostCandidate | undefined> {
  if (fallbacks.length === 0 || options?.signal?.aborted) return undefined;
  const outcomes = await Promise.all(
    fallbacks.map((candidate) => probeCandidateExists(client, candidate, options))
  );
  const index = outcomes.indexOf('present');
  return index >= 0 ? fallbacks[index] : undefined;
}

/**
 * Whether an artifact's path exists on the conversation's host (or a resolved fallback target).
 * A failed primary call (host unreachable) rejects instead of answering false, so the transcript
 * falls back to showing the card.
 */
export function createTranscriptArtifactExists(context: {
  projectId: string;
  taskId: string;
}): NonNullable<ChatCommands['artifactExists']> {
  return async (artifact, options) => {
    const target = resolveArtifactHostCandidates(context, artifact.uri);
    if (!target.supported) return false;
    const client = await getFilesClient();

    const cached = getCachedFallback(target.cacheKey);
    if (cached) {
      const cachedOutcome = await probeCandidateExists(client, cached, options);
      if (cachedOutcome === 'present') return true;
      if (cachedOutcome === 'missing') resolvedFallbackCache.delete(target.cacheKey);
    }

    const primaryOutcome = await probeCandidateExists(client, target.primary, options);
    if (primaryOutcome === 'present') return true;
    if (primaryOutcome === 'error') throw new Error('Dosyanın varlığı doğrulanamadı.');

    const matchedFallback = await findFirstExistingFallback(client, target.fallbacks, options);
    if (matchedFallback) {
      setCachedFallback(target.cacheKey, matchedFallback);
      return true;
    }
    return false;
  };
}

/** Resolve on the conversation's host (or resolved fallback target), including paths outside checkout. */
export function createTranscriptArtifactResolver(context: {
  projectId: string;
  taskId: string;
}): NonNullable<ChatCommands['resolveArtifact']> {
  return async (artifact, options) => {
    const target = resolveArtifactHostCandidates(context, artifact.uri);
    if (!target.supported) throw new Error(target.message);
    const client = await getFilesClient();

    const readCandidate = (candidate: ArtifactHostCandidate) =>
      client.fs.readBytes(
        {
          uri: encodeResourceUri(candidate.ref),
          options: { stream: true, offset: 0 },
        },
        { signal: options?.signal }
      );

    let activeCandidate: ArtifactHostCandidate = target.primary;
    let result: Awaited<ReturnType<typeof readCandidate>> | undefined;

    const cached = getCachedFallback(target.cacheKey);
    if (cached) {
      const cachedResult = await readCandidate(cached);
      if (cachedResult.success) {
        activeCandidate = cached;
        result = cachedResult;
      } else if (cachedResult.error.type === 'not-found') {
        resolvedFallbackCache.delete(target.cacheKey);
      } else {
        result = cachedResult;
      }
    }

    if (!result) {
      result = await readCandidate(target.primary);
      if (!result.success && result.error.type === 'not-found' && target.fallbacks.length > 0) {
        const matchedFallback = await findFirstExistingFallback(
          client,
          target.fallbacks,
          options?.signal ? { signal: options.signal } : undefined
        );
        if (matchedFallback) {
          const fallbackResult = await readCandidate(matchedFallback);
          if (fallbackResult.success) {
            setCachedFallback(target.cacheKey, matchedFallback);
            activeCandidate = matchedFallback;
            result = fallbackResult;
          }
        }
      }
    }

    if (!result.success)
      throw new Error(
        result.error.type === 'not-found'
          ? 'Dosya bulunamadı.'
          : 'Çıktı okunamadı. Dosyanın varlığını ve makine bağlantısını kontrol et.'
      );
    if (result.data.meta.truncated) {
      result.data.cancel();
      throw new Error(
        'Uzak makinenin Orkestra sürümü bu büyüklükteki dosyaları desteklemiyor.'
      );
    }
    const cancel = () => result.data.cancel();
    if (options?.signal?.aborted) {
      cancel();
      throw new Error('Önizleme iptal edildi.');
    }
    options?.signal?.addEventListener('abort', cancel, { once: true });
    const parts: ArrayBuffer[] = [];
    let totalBytes = 0;
    try {
      for await (const bytes of result.data.chunks()) {
        const part = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(part).set(bytes);
        parts.push(part);
        totalBytes += bytes.byteLength;
      }
    } catch (error) {
      result.data.cancel();
      throw error;
    } finally {
      options?.signal?.removeEventListener('abort', cancel);
    }
    if (options?.signal?.aborted) throw new Error('Önizleme iptal edildi.');
    if (totalBytes === 0) throw new Error('Dosya bulunamadı.');
    const extension = activeCandidate.filePath.split('.').pop()?.toLowerCase() ?? '';
    const mimeType =
      result.data.meta.mimeType === 'application/octet-stream'
        ? (FALLBACK_MIME_TYPES[extension] ?? result.data.meta.mimeType)
        : result.data.meta.mimeType;
    const url = URL.createObjectURL(new Blob(parts, { type: mimeType }));
    return { url, dispose: () => URL.revokeObjectURL(url) };
  };
}

/**
 * `orkestra-media://` stream URL for video, audio and PDF outputs: nothing is buffered in the
 * renderer, there is no size limit and seeking uses Range requests. `dispose` releases the token.
 */
export function createTranscriptArtifactMediaUrl(context: {
  projectId: string;
  taskId: string;
}): NonNullable<ChatCommands['mediaUrlForArtifact']> {
  return async (artifact, options) => {
    const target = resolveArtifactHostCandidates(context, artifact.uri);
    if (!target.supported) throw new Error(target.message);
    const client = await getFilesClient();

    const openCandidate = (candidate: ArtifactHostCandidate) =>
      client.media.open({ uri: encodeResourceUri(candidate.ref) }, { signal: options?.signal });

    let result: Awaited<ReturnType<typeof openCandidate>> | undefined;
    const cached = getCachedFallback(target.cacheKey);
    if (cached) {
      const cachedResult = await openCandidate(cached);
      if (cachedResult.success) {
        result = cachedResult;
      } else if (cachedResult.error.type === 'not-found') {
        resolvedFallbackCache.delete(target.cacheKey);
      } else {
        result = cachedResult;
      }
    }

    if (!result) {
      result = await openCandidate(target.primary);
      if (!result.success && result.error.type === 'not-found' && target.fallbacks.length > 0) {
        const matchedFallback = await findFirstExistingFallback(
          client,
          target.fallbacks,
          options?.signal ? { signal: options.signal } : undefined
        );
        if (matchedFallback) {
          const fallbackResult = await openCandidate(matchedFallback);
          if (fallbackResult.success) {
            setCachedFallback(target.cacheKey, matchedFallback);
            result = fallbackResult;
          }
        }
      }
    }

    if (!result.success) throw new Error(result.error.message);
    const { token, url, size } = result.data;
    return {
      url,
      size,
      dispose: () => {
        void client.media.release({ token }).catch(() => undefined);
      },
    };
  };
}

// Copying gigabytes from a remote machine can take minutes.
const SAVE_COPY_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/**
 * Streams the output to a user-picked location in the main process. Resolves the saved path, or
 * `undefined` when the user cancels the dialog.
 */
export function createTranscriptArtifactSaver(context: {
  projectId: string;
  taskId: string;
}): (
  artifact: Parameters<NonNullable<ChatCommands['saveArtifact']>>[0]
) => Promise<string | undefined> {
  return async (artifact) => {
    const target = resolveArtifactHostCandidates(context, artifact.uri);
    if (!target.supported) throw new Error(target.message);
    const client = await getFilesClient();

    const saveCandidate = (candidate: ArtifactHostCandidate) =>
      client.media.saveCopy(
        { uri: encodeResourceUri(candidate.ref) },
        { timeoutMs: SAVE_COPY_TIMEOUT_MS }
      );

    let result: Awaited<ReturnType<typeof saveCandidate>> | undefined;
    const cached = getCachedFallback(target.cacheKey);
    if (cached) {
      const cachedResult = await saveCandidate(cached);
      if (cachedResult.success) {
        result = cachedResult;
      } else if (cachedResult.error.type === 'not-found') {
        resolvedFallbackCache.delete(target.cacheKey);
      } else {
        result = cachedResult;
      }
    }

    if (!result) {
      result = await saveCandidate(target.primary);
      if (!result.success && result.error.type === 'not-found' && target.fallbacks.length > 0) {
        const matchedFallback = await findFirstExistingFallback(client, target.fallbacks);
        if (matchedFallback) {
          const fallbackResult = await saveCandidate(matchedFallback);
          if (fallbackResult.success) {
            setCachedFallback(target.cacheKey, matchedFallback);
            result = fallbackResult;
          }
        }
      }
    }

    if (!result.success) throw new Error(result.error.message);
    return result.data.path;
  };
}
