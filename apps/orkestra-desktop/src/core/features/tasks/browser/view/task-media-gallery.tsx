import type { ToolNode, TranscriptTurn } from '@orkestra/chat-ui';
import type { TranscriptArtifact } from '@orkestra/core/runtimes/acp/api/client';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  Images,
  Loader2,
  Maximize2,
  Music,
  Pause,
  Play,
  RefreshCw,
  X,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import {
  clearResolvedArtifactCache,
  createTranscriptArtifactExists,
  createTranscriptArtifactMediaUrl,
  createTranscriptArtifactResolver,
  createTranscriptArtifactSaver,
} from '@core/features/conversations/api/browser/chat/transcript-artifact-commands';
import { cn } from '@core/primitives/styling/browser/cn';

export type TaskMediaKind = 'image' | 'video' | 'audio' | 'pdf';

export interface TaskMediaItem {
  id: string;
  uri: string;
  name: string;
  folderHint?: string;
  kind: TaskMediaKind;
  mimeType?: string;
  artifact: TranscriptArtifact;
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg']);
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac']);
const PDF_EXTS = new Set(['pdf']);

const MEDIA_EXT_PATTERN =
  '(?:png|jpe?g|webp|gif|avif|mp4|m4v|webm|mov|mp3|wav|m4a|ogg|aac|flac|pdf)';

// 1) Markdown bağlantıları (boşluklu/parantezli, sorgulu veya başlıklı dosya adlarını yakalar)
const MARKDOWN_MEDIA_LINK_RE = new RegExp(
  `!?\\[[^\\]]*\\]\\((?:<([^>]+\\.${MEDIA_EXT_PATTERN}(?:[?#][^>]*)?)>|([^\\s)]+\\.${MEDIA_EXT_PATTERN}(?:[?#][^\\s)]*)?))(?:\\s+"[^"]*")?\\)`,
  'gi'
);
// 2) Ters tırnak içindeki mutlak, ev dizini (~/) veya göreli klasörlü yollar
const BACKTICK_MEDIA_PATH_RE = new RegExp(
  `\`(?:file://)?((?:/|~/|[A-Za-z0-9._-]+/)[^\\\`\\n]+?\\.${MEDIA_EXT_PATTERN}(?:[?#][^\\\`\\s]*)?)\``,
  'gi'
);
// 3) Düz metindeki mutlak veya ~/ dosya yolları (Türkçe/Unicode karakterler dahil; göreli yolun ortasından kesmez)
const ABSOLUTE_MEDIA_PATH_RE = new RegExp(
  `(?<![\\p{L}\\p{N}._@+\\-:/])(?:file://)?((?:~/|/)[\\p{L}\\p{N}._@+\\-/]+\\.${MEDIA_EXT_PATTERN})(?![\\p{L}\\p{N}_-])`,
  'giu'
);

const HTTP_URL_SPAN_RE = /\bhttps?:\/\/[^\s"'<>)\]`]+/gi;
const PROTOCOL_RELATIVE_SPAN_RE = /(?<![:\w])\/\/[^\s"'<>)\]`]+/g;
const BACKTICK_SPAN_RE = /`[^`\n]+`/g;

// Yalnızca başarıyla çözülen medya URL'lerini önbellekte tut; hatalar kalıcı önbelleğe alınmaz
// ki yeni render edilen videolar veya geçici SSH kopmaları kalıcı "bulunamadı"da takılmasın.
type CachedMediaEntry =
  | { status: 'ok'; url: string }
  | { status: 'pending'; promise: Promise<string | null> };

const mediaUrlCache = new Map<string, CachedMediaEntry>();

type AvailabilityEntry = {
  state: 'present' | 'missing';
  at: number;
};

const MISSING_AVAILABILITY_TTL_MS = 10_000;
const MAX_CONCURRENT_AVAILABILITY_PROBES = 6;
const mediaAvailabilityCache = new Map<string, AvailabilityEntry>();

function mediaCacheKey(projectId: string, taskId: string, itemId: string): string {
  return `${projectId}::${taskId}::${itemId}`;
}

function evictCachedMediaUrl(projectId: string, taskId: string, itemId: string): void {
  const key = mediaCacheKey(projectId, taskId, itemId);
  const existing = mediaUrlCache.get(key);
  if (existing?.status === 'ok' && existing.url.startsWith('blob:')) {
    URL.revokeObjectURL(existing.url);
  }
  mediaUrlCache.delete(key);
}

function clearTaskMediaCaches(projectId: string, taskId: string): void {
  const prefix = `${projectId}::${taskId}::`;
  for (const key of mediaAvailabilityCache.keys()) {
    if (key.startsWith(prefix)) mediaAvailabilityCache.delete(key);
  }
  clearResolvedArtifactCache(projectId, taskId);
}

function getCachedAvailability(
  key: string,
  uri: string
): 'present' | 'missing' | undefined {
  if (uri.startsWith('data:')) return 'present';
  const entry = mediaAvailabilityCache.get(key);
  if (entry) {
    if (entry.state === 'present') return 'present';
    if (Date.now() - entry.at < MISSING_AVAILABILITY_TTL_MS) return 'missing';
    mediaAvailabilityCache.delete(key);
  }
  if (/^https?:\/\//i.test(uri)) return 'present';
  if (mediaUrlCache.get(key)?.status === 'ok') return 'present';
  return undefined;
}

/**
 * Görev medyalarının gerçekten erişilebilir olduğunu arka planda doğrular; bulunamayan
 * veya okunamayan dosyaları panelden ve sayaçtan tamamen çıkarır.
 */
export function useAvailableTaskMedia(
  items: readonly TaskMediaItem[],
  projectId: string,
  taskId: string
): {
  items: TaskMediaItem[];
  refreshToken: number;
  refresh: () => void;
  markMissing: (itemId: string) => void;
} {
  const [version, setVersion] = useState(0);
  const [refreshToken, setRefreshToken] = useState(0);

  const itemsSignature = useMemo(() => items.map((it) => it.id).join('\n'), [items]);

  const markMissing = useCallback(
    (itemId: string) => {
      const key = mediaCacheKey(projectId, taskId, itemId);
      evictCachedMediaUrl(projectId, taskId, itemId);
      mediaAvailabilityCache.set(key, { state: 'missing', at: Date.now() });
      setVersion((v) => v + 1);
    },
    [projectId, taskId]
  );

  const refresh = useCallback(() => {
    clearTaskMediaCaches(projectId, taskId);
    setRefreshToken((n) => n + 1);
    setVersion((v) => v + 1);
  }, [projectId, taskId]);

  useEffect(() => {
    if (items.length === 0) return;
    const pending = items.filter(
      (item) =>
        getCachedAvailability(mediaCacheKey(projectId, taskId, item.id), item.uri) === undefined
    );
    if (pending.length === 0) return;

    let cancelled = false;
    const controller = new AbortController();
    const exists = createTranscriptArtifactExists({ projectId, taskId });
    let nextIndex = 0;
    let notifyTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNotify = () => {
      if (cancelled || notifyTimer !== null) return;
      notifyTimer = setTimeout(() => {
        notifyTimer = null;
        if (!cancelled) setVersion((v) => v + 1);
      }, 25);
    };

    const runWorker = async () => {
      while (!cancelled) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= pending.length) return;
        const item = pending[idx]!;
        const key = mediaCacheKey(projectId, taskId, item.id);
        try {
          const found = await exists(item.artifact, { signal: controller.signal });
          if (cancelled || controller.signal.aborted) return;
          mediaAvailabilityCache.set(key, {
            state: found ? 'present' : 'missing',
            at: Date.now(),
          });
          if (found) scheduleNotify();
        } catch {
          // Geçici erişim/bağlantı hatasında kalıcı "eksik" önbelleği yazma; yenilemede tekrar denenir.
        }
      }
    };

    const workerCount = Math.min(MAX_CONCURRENT_AVAILABILITY_PROBES, pending.length);
    void Promise.all(Array.from({ length: workerCount }, () => runWorker())).then(() => {
      if (!cancelled) {
        if (notifyTimer !== null) {
          clearTimeout(notifyTimer);
          notifyTimer = null;
        }
        setVersion((v) => v + 1);
      }
    });

    return () => {
      cancelled = true;
      controller.abort();
      if (notifyTimer !== null) clearTimeout(notifyTimer);
    };
  }, [items, itemsSignature, projectId, taskId, refreshToken]);

  const availableItems = useMemo(() => {
    void version;
    void refreshToken;
    return items.filter(
      (item) =>
        getCachedAvailability(mediaCacheKey(projectId, taskId, item.id), item.uri) === 'present'
    );
  }, [items, projectId, taskId, version, refreshToken]);

  return { items: availableItems, refreshToken, refresh, markMissing };
}

function resolveMediaCached(
  item: TaskMediaItem,
  projectId: string,
  taskId: string
): Promise<string | null> {
  if (item.uri.startsWith('data:') || /^https?:\/\//i.test(item.uri)) {
    return Promise.resolve(item.uri);
  }
  const key = mediaCacheKey(projectId, taskId, item.id);
  const existing = mediaUrlCache.get(key);
  if (existing?.status === 'ok') return Promise.resolve(existing.url);
  if (existing?.status === 'pending') return existing.promise;

  const promise = (async (): Promise<string | null> => {
    try {
      if (item.kind === 'video' || item.kind === 'audio' || item.kind === 'pdf') {
        try {
          const mediaUrl = createTranscriptArtifactMediaUrl({ projectId, taskId });
          const res = await mediaUrl(item.artifact);
          mediaUrlCache.set(key, { status: 'ok', url: res.url });
          return res.url;
        } catch {
          // orkestra-media:// başarısız olursa doğrudan byte akışıyla (Blob URL) yedek dene
          const resolve = createTranscriptArtifactResolver({ projectId, taskId });
          const res = await resolve(item.artifact);
          mediaUrlCache.set(key, { status: 'ok', url: res.url });
          return res.url;
        }
      }
      try {
        const resolve = createTranscriptArtifactResolver({ projectId, taskId });
        const res = await resolve(item.artifact);
        mediaUrlCache.set(key, { status: 'ok', url: res.url });
        return res.url;
      } catch {
        // Büyük veya akış gerektiren görsellerde orkestra-media:// yedek yolunu dene
        const mediaUrl = createTranscriptArtifactMediaUrl({ projectId, taskId });
        const res = await mediaUrl(item.artifact);
        mediaUrlCache.set(key, { status: 'ok', url: res.url });
        return res.url;
      }
    } catch {
      mediaUrlCache.delete(key);
      return null;
    }
  })();

  mediaUrlCache.set(key, { status: 'pending', promise });
  return promise;
}

function detectKind(uri: string, mimeType?: string): TaskMediaKind | null {
  const mime = (mimeType ?? '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';

  if (uri.startsWith('data:image/')) return 'image';
  if (uri.startsWith('data:video/')) return 'video';
  if (uri.startsWith('data:audio/')) return 'audio';
  if (uri.startsWith('data:application/pdf')) return 'pdf';

  const clean = uri.split(/[?#]/)[0] ?? '';
  const ext = clean.split('.').pop()?.toLowerCase() ?? '';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (PDF_EXTS.has(ext)) return 'pdf';
  return null;
}

function fileBasename(uri: string, fallback?: string): string {
  if (fallback && fallback.trim()) return fallback.trim();
  if (uri.startsWith('data:')) {
    const ext = uri.match(/^data:[^/]+\/([a-z0-9+.-]+);/i)?.[1] ?? 'png';
    return `gorsel.${ext.replace('+xml', '')}`;
  }
  const clean = uri.replace(/^file:\/\//i, '').split(/[?#]/)[0] ?? uri;
  let decoded = clean;
  if (/%[0-9A-Fa-f]{2}/.test(clean)) {
    try {
      decoded = decodeURIComponent(clean);
    } catch {
      decoded = clean;
    }
  }
  const parts = decoded.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? decoded;
}

function folderHintOf(uri: string): string | undefined {
  if (uri.startsWith('data:')) return undefined;
  const clean = uri.replace(/^file:\/\//i, '').split(/[?#]/)[0] ?? '';
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) return undefined;
  return parts[parts.length - 2];
}

function normalizeDedupKey(uri: string): string {
  if (uri.startsWith('data:')) {
    return `data:${uri.length}:${uri.slice(0, 80)}:${uri.slice(-32)}`;
  }
  const trimmed = uri.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  let normalized = trimmed
    .replace(/^file:\/\/(?:localhost)?/i, '')
    .replace(/^sandbox:/i, '')
    .split(/[?#]/)[0] ?? trimmed;
  if (/%[0-9A-Fa-f]{2}/.test(normalized)) {
    try {
      normalized = decodeURIComponent(normalized);
    } catch {
      // Ham yolu koru
    }
  }
  if (normalized.startsWith('/private/tmp/')) {
    normalized = normalized.slice('/private'.length);
  }
  return normalized.trim();
}

function isUsableMediaUri(uri: string): boolean {
  const trimmed = uri.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (trimmed.startsWith('data:') || /^https?:\/\//i.test(trimmed)) return true;
  // Protokolsüz web adreslerini (//cdn.example.com/a.png) yerel yol sanma
  if (trimmed.startsWith('//')) return false;
  const pathOnly = trimmed
    .replace(/^file:\/\/(?:localhost)?/i, '')
    .replace(/^sandbox:/i, '')
    .split(/[?#]/)[0] ?? '';
  if (!pathOnly) return false;
  // Kod şablonlarını (${slug}.png), glob kalıplarını (*.mp4) ve printf kalıplarını (%04d.png) ele
  if (/\$\{[^}]+\}|[*<>]|%0?\d*[dfsx]/.test(pathOnly)) return false;
  if (
    pathOnly.includes('/node_modules/') ||
    pathOnly.includes('/.git/') ||
    pathOnly.includes('/.claude/') ||
    pathOnly.includes('/tool-results/')
  ) {
    return false;
  }
  return true;
}

function extractPathsFromText(text: string | undefined): string[] {
  if (!text) return [];
  const results: string[] = [];
  const accept = (raw?: string) => {
    const candidate = raw?.replace(/^file:\/\/(?:localhost)?/i, '').trim();
    if (!candidate || candidate.length > 260) return;
    if (!isUsableMediaUri(candidate)) return;
    results.push(candidate);
  };

  MARKDOWN_MEDIA_LINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKDOWN_MEDIA_LINK_RE.exec(text)) !== null) {
    accept(match[1] ?? match[2]);
  }
  BACKTICK_MEDIA_PATH_RE.lastIndex = 0;
  while ((match = BACKTICK_MEDIA_PATH_RE.exec(text)) !== null) {
    accept(match[1]);
  }
  // Web URL'lerinin, ters tırnakların ve Markdown bağlantılarının içindeki alt parçaların
  // sahte yerel yol diye tekrar çıkarılmasını önlemek için düz yol taramasından önce maskele.
  const withoutAlreadyScanned = text
    .replace(MARKDOWN_MEDIA_LINK_RE, ' ')
    .replace(BACKTICK_SPAN_RE, ' ')
    .replace(HTTP_URL_SPAN_RE, ' ')
    .replace(PROTOCOL_RELATIVE_SPAN_RE, ' ');
  ABSOLUTE_MEDIA_PATH_RE.lastIndex = 0;
  while ((match = ABSOLUTE_MEDIA_PATH_RE.exec(withoutAlreadyScanned)) !== null) {
    accept(match[1]);
  }
  return results;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/**
 * Görevdeki tüm konuşma turlarından (mesajlar, araç çıktıları ve alt ajanlar)
 * üretilen veya işlenen görsel, video, ses ve PDF dosyalarını kararlı kimliklerle toplar.
 */
export function collectTaskMedia(turnGroups: readonly (readonly TranscriptTurn[])[]): TaskMediaItem[] {
  const seen = new Set<string>();
  const collected: TaskMediaItem[] = [];

  const pushArtifact = (artifact: TranscriptArtifact) => {
    const uri = artifact.uri?.trim();
    if (!uri || !isUsableMediaUri(uri)) return;
    const kind = detectKind(uri, artifact.mimeType);
    if (!kind) return;
    const key = normalizeDedupKey(uri);
    if (seen.has(key)) return;
    seen.add(key);
    collected.push({
      // Kararlı kimlik (dizi sırasına bağlı değil!) — yeni öğe geldiğinde mevcut oynatıcılar sıfırlanmaz.
      id: key,
      uri,
      name: fileBasename(uri, artifact.name),
      folderHint: folderHintOf(uri),
      kind,
      mimeType: artifact.mimeType,
      artifact: { ...artifact, uri },
    });
  };

  const pushPaths = (text?: string) => {
    for (const p of extractPathsFromText(text)) {
      pushArtifact({ uri: p, name: fileBasename(p) });
    }
  };

  const walkTools = (nodes: readonly ToolNode[]) => {
    for (const node of nodes) {
      if (node.kind !== 'tool-group' && node.artifacts?.length) {
        for (const art of node.artifacts) pushArtifact(art);
      }
      if (node.kind === 'execute-tool-call') {
        // Yalnızca komut çıktısındaki gerçek dosya yolları (komut satırındaki geçici/silinen argümanlar değil)
        pushPaths(node.outputText);
      } else if (node.kind === 'create-file-tool-call' || node.kind === 'modify-file-tool-call') {
        pushPaths(node.path);
      } else if (node.kind === 'read-tool-call') {
        for (const loc of node.locations ?? []) pushPaths(loc.path);
      } else if (node.kind === 'spawn-subagent-tool-call') {
        pushPaths(node.outputText);
      }
      if ('children' in node && node.children?.length) {
        walkTools(node.children);
      }
    }
  };

  for (const turns of turnGroups) {
    for (const turn of turns) {
      for (const item of turn.items) {
        if (item.kind === 'message') {
          for (const art of item.artifacts ?? []) pushArtifact(art);
          if (item.role === 'assistant') {
            pushPaths(item.text);
          }
        } else if (item.kind !== 'thinking') {
          walkTools([item]);
        }
      }
    }
  }

  return collected.reverse();
}

/** Öğe ekrana girince tek seferde görünür kabul eder (194 öğeyi aynı anda SSH'tan çekmez). */
function useVisibleOnce(): [React.RefObject<HTMLDivElement | null>, boolean] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (visible) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '160px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  return [ref, visible];
}

function readImmediateCachedMediaUrl(
  item: TaskMediaItem | null,
  projectId: string,
  taskId: string
): string | null {
  if (!item) return null;
  if (item.uri.startsWith('data:') || /^https?:\/\//i.test(item.uri)) return item.uri;
  const cached = mediaUrlCache.get(mediaCacheKey(projectId, taskId, item.id));
  return cached?.status === 'ok' ? cached.url : null;
}

/** Önbellekli medya URL kancası — üst bileşen yeniden çizilse bile asla sıfırlanmaz. */
function useCachedMediaUrl(
  item: TaskMediaItem | null,
  projectId: string,
  taskId: string,
  enabled: boolean,
  refreshToken = 0
): { url: string | null; loading: boolean; error: boolean } {
  const immediateUrl = readImmediateCachedMediaUrl(item, projectId, taskId);
  const [url, setUrl] = useState<string | null>(immediateUrl);
  const [error, setError] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(Boolean(enabled && item && !immediateUrl));

  useEffect(() => {
    if (!item || !enabled) return;
    const snapUrl = readImmediateCachedMediaUrl(item, projectId, taskId);
    if (snapUrl) {
      setUrl(snapUrl);
      setError(false);
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);
    setError(false);
    void resolveMediaCached(item, projectId, taskId).then((resolved) => {
      if (!active) return;
      if (resolved) {
        setUrl(resolved);
        setError(false);
      } else {
        setUrl(null);
        setError(true);
      }
      setLoading(false);
    });

    return () => {
      active = false;
    };
  }, [item, projectId, taskId, enabled, refreshToken]);

  return { url, loading, error };
}

const ImageThumbCard = memo(function ImageThumbCard({
  item,
  projectId,
  taskId,
  refreshToken,
  onOpen,
  onSave,
  onMissing,
}: {
  item: TaskMediaItem;
  projectId: string;
  taskId: string;
  refreshToken: number;
  onOpen: (uri: string) => void;
  onSave: (item: TaskMediaItem) => void;
  onMissing: (id: string) => void;
}) {
  const [containerRef, isVisible] = useVisibleOnce();
  const { url, loading, error } = useCachedMediaUrl(
    item,
    projectId,
    taskId,
    isVisible,
    refreshToken
  );
  const [decodeError, setDecodeError] = useState(false);

  useEffect(() => {
    setDecodeError(false);
  }, [url, refreshToken]);

  const failed = error || decodeError;

  useEffect(() => {
    if (failed) onMissing(item.id);
  }, [failed, item.id, onMissing]);

  if (failed) return null;

  return (
    <div
      ref={containerRef}
      role="button"
      tabIndex={0}
      onClick={() => onOpen(item.uri)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(item.uri);
        }
      }}
      className="group relative aspect-[4/3] cursor-pointer overflow-hidden rounded-xl border border-white/[0.08] bg-white/[0.03] transition-colors hover:border-white/[0.22]"
    >
      {loading || !url ? (
        <div className="flex size-full items-center justify-center">
          <Loader2 className="size-4 animate-spin text-foreground-passive" />
        </div>
      ) : (
        <img
          src={url}
          alt={item.name}
          loading="lazy"
          onError={() => {
            evictCachedMediaUrl(projectId, taskId, item.id);
            setDecodeError(true);
          }}
          className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
        />
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-2 pt-4 pb-1.5">
        <div className="truncate text-[10.5px] font-medium text-white/95">{item.name}</div>
      </div>
      {!item.uri.startsWith('data:') && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSave(item);
          }}
          title="İndir"
          aria-label="İndir"
          className="absolute top-1.5 right-1.5 flex size-6 cursor-pointer items-center justify-center rounded-lg bg-black/75 text-white/80 opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100 hover:bg-black/95 hover:text-white"
        >
          <Download className="size-3" />
        </button>
      )}
    </div>
  );
});

/** Koyu temaya tam uyumlu, sabit boyutlu ve yeniden çizimde kesilmeyen özel ses oynatıcı. */
const AudioMediaRow = memo(function AudioMediaRow({
  item,
  projectId,
  taskId,
  refreshToken,
  onSave,
  onMissing,
}: {
  item: TaskMediaItem;
  projectId: string;
  taskId: string;
  refreshToken: number;
  onSave: (item: TaskMediaItem) => void;
  onMissing: (id: string) => void;
}) {
  const [containerRef, isVisible] = useVisibleOnce();
  const [requested, setRequested] = useState(false);
  const { url, loading, error } = useCachedMediaUrl(
    item,
    projectId,
    taskId,
    isVisible || requested,
    refreshToken
  );
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [decodeError, setDecodeError] = useState(false);

  useEffect(() => {
    setDecodeError(false);
  }, [url, refreshToken]);

  const failed = error || decodeError;

  useEffect(() => {
    if (failed) onMissing(item.id);
  }, [failed, item.id, onMissing]);

  if (failed) return null;

  const togglePlay = () => {
    setRequested(true);
    const audio = audioRef.current;
    if (!audio || !url) return;
    if (audio.paused) {
      void audio.play().catch(() => undefined);
    } else {
      audio.pause();
    }
  };

  const progress = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <div
      ref={containerRef}
      className="flex flex-col gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] p-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            disabled={loading || !url}
            onClick={togglePlay}
            aria-label={playing ? 'Duraklat' : 'Oynat'}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/[0.09] text-foreground transition-colors hover:bg-white/[0.16] disabled:cursor-default disabled:opacity-50"
          >
            {loading ? (
              <Loader2 className="size-3.5 animate-spin text-foreground-muted" />
            ) : playing ? (
              <Pause className="size-3.5 fill-current" />
            ) : (
              <Play className="ml-0.5 size-3.5 fill-current" />
            )}
          </button>
          <div className="min-w-0">
            <div className="truncate text-[11.5px] font-medium text-foreground">{item.name}</div>
            <div className="flex items-center gap-1.5 text-[10px] text-foreground-passive">
              {item.folderHint && <span className="truncate">{item.folderHint}</span>}
              <span className="font-mono tabular-nums">
                {formatDuration(currentTime)}
                {duration > 0 ? ` / ${formatDuration(duration)}` : ''}
              </span>
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => onSave(item)}
          title="Kaydet"
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-foreground-passive transition-colors hover:bg-white/[0.08] hover:text-foreground"
        >
          <Download className="size-3.5" />
        </button>
      </div>

      {/* İnce koyu ilerleme çubuğu */}
      <div
        role="slider"
        aria-label="Ses konumu"
        aria-valuemin={0}
        aria-valuemax={Math.floor(duration)}
        aria-valuenow={Math.floor(currentTime)}
        tabIndex={0}
        onClick={(e) => {
          const audio = audioRef.current;
          if (!audio || !duration) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          audio.currentTime = ratio * duration;
          setCurrentTime(audio.currentTime);
        }}
        className="relative h-1.5 w-full cursor-pointer overflow-hidden rounded-full bg-white/[0.08]"
      >
        <div
          className="h-full rounded-full bg-sky-400/90 transition-[width] duration-100"
          style={{ width: `${progress}%` }}
        />
      </div>

      {url && (
        <audio
          ref={audioRef}
          src={url}
          preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onError={() => {
            evictCachedMediaUrl(projectId, taskId, item.id);
            setDecodeError(true);
          }}
          onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime || 0)}
          className="hidden"
        />
      )}
    </div>
  );
});

const VideoMediaCard = memo(function VideoMediaCard({
  item,
  projectId,
  taskId,
  refreshToken,
  onOpen,
  onSave,
  onMissing,
}: {
  item: TaskMediaItem;
  projectId: string;
  taskId: string;
  refreshToken: number;
  onOpen: (uri: string) => void;
  onSave: (item: TaskMediaItem) => void;
  onMissing: (id: string) => void;
}) {
  const [containerRef, isVisible] = useVisibleOnce();
  const { url, loading, error } = useCachedMediaUrl(
    item,
    projectId,
    taskId,
    isVisible,
    refreshToken
  );
  const [decodeError, setDecodeError] = useState(false);

  useEffect(() => {
    setDecodeError(false);
  }, [url, refreshToken]);

  const failed = error || decodeError;

  useEffect(() => {
    if (failed) onMissing(item.id);
  }, [failed, item.id, onMissing]);

  if (failed) return null;

  return (
    <div
      ref={containerRef}
      className="overflow-hidden rounded-xl border border-white/[0.08] bg-white/[0.03]"
    >
      <div className="relative aspect-video bg-black">
        {loading || !url ? (
          <div className="flex size-full items-center justify-center">
            <Loader2 className="size-4 animate-spin text-foreground-passive" />
          </div>
        ) : (
          <video
            src={url}
            controls
            preload="metadata"
            onError={() => {
              evictCachedMediaUrl(projectId, taskId, item.id);
              setDecodeError(true);
            }}
            className="size-full object-contain"
          />
        )}
      </div>
      <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Film className="size-3.5 shrink-0 text-sky-400" />
          <span className="truncate text-[11px] font-medium text-foreground">{item.name}</span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => onOpen(item.uri)}
            title="Büyüt"
            className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive hover:bg-white/[0.08] hover:text-foreground"
          >
            <Maximize2 className="size-3" />
          </button>
          <button
            type="button"
            onClick={() => onSave(item)}
            title="Kaydet"
            className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive hover:bg-white/[0.08] hover:text-foreground"
          >
            <Download className="size-3" />
          </button>
        </div>
      </div>
    </div>
  );
});

function MediaLightbox({
  items,
  activeUri,
  projectId,
  taskId,
  refreshToken,
  onSelectUri,
  onClose,
  onSave,
  onMissing,
}: {
  items: readonly TaskMediaItem[];
  activeUri: string;
  projectId: string;
  taskId: string;
  refreshToken: number;
  onSelectUri: (uri: string) => void;
  onClose: () => void;
  onSave: (item: TaskMediaItem) => void;
  onMissing: (id: string) => void;
}) {
  const index = items.findIndex((x) => x.uri === activeUri);
  const item = index >= 0 ? items[index]! : null;
  const { url, loading, error } = useCachedMediaUrl(item, projectId, taskId, true, refreshToken);

  useEffect(() => {
    if (!item || !error) return;
    onMissing(item.id);
    const next = items[index + 1] ?? items[index - 1];
    if (next) onSelectUri(next.uri);
    else onClose();
  }, [error, item, index, items, onMissing, onSelectUri, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowLeft' && index > 0) {
        e.preventDefault();
        const prev = items[index - 1];
        if (prev) onSelectUri(prev.uri);
      } else if (e.key === 'ArrowRight' && index >= 0 && index < items.length - 1) {
        e.preventDefault();
        const next = items[index + 1];
        if (next) onSelectUri(next.uri);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, items, onSelectUri, onClose]);

  if (!item || typeof document === 'undefined') return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      className="fixed inset-0 z-[140] flex flex-col bg-black/88 backdrop-blur-md"
    >
      <header
        onClick={(e) => e.stopPropagation()}
        className="flex shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-3"
      >
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-foreground">{item.name}</div>
          <div className="truncate font-mono text-[11px] text-foreground-passive">
            {item.uri.startsWith('data:') ? 'Gömülü görsel' : item.uri}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {items.length > 1 && (
            <div className="flex items-center gap-0.5 rounded-xl border border-white/[0.1] bg-white/[0.04] p-0.5">
              <button
                type="button"
                disabled={index <= 0}
                onClick={() => {
                  const prev = items[index - 1];
                  if (prev) onSelectUri(prev.uri);
                }}
                className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-foreground-muted hover:bg-white/[0.08] hover:text-foreground disabled:opacity-30"
              >
                <ChevronLeft className="size-4" />
              </button>
              <span className="px-1.5 font-mono text-xs tabular-nums text-foreground-passive">
                {index + 1}/{items.length}
              </span>
              <button
                type="button"
                disabled={index >= items.length - 1}
                onClick={() => {
                  const next = items[index + 1];
                  if (next) onSelectUri(next.uri);
                }}
                className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-foreground-muted hover:bg-white/[0.08] hover:text-foreground disabled:opacity-30"
              >
                <ChevronRight className="size-4" />
              </button>
            </div>
          )}
          {!item.uri.startsWith('data:') && (
            <button
              type="button"
              onClick={() => onSave(item)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.06] px-3 py-1.5 text-xs font-medium text-foreground hover:bg-white/[0.12]"
            >
              <Download className="size-3.5" />
              <span>Kaydet</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="flex size-8 cursor-pointer items-center justify-center rounded-xl text-foreground-muted hover:bg-white/[0.1] hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
      </header>

      <div
        onClick={(e) => e.stopPropagation()}
        className="flex min-h-0 flex-1 items-center justify-center p-6"
      >
        {error ? (
          <div className="text-sm text-foreground-muted">Bu dosya okunamadı.</div>
        ) : loading || !url ? (
          <Loader2 className="size-6 animate-spin text-foreground-muted" />
        ) : item.kind === 'image' ? (
          <img
            src={url}
            alt={item.name}
            className="max-h-full max-w-full rounded-xl object-contain shadow-2xl"
          />
        ) : item.kind === 'video' ? (
          <video
            src={url}
            controls
            autoPlay
            className="max-h-full max-w-full rounded-xl shadow-2xl"
          />
        ) : item.kind === 'audio' ? (
          <div className="flex w-full max-w-md flex-col items-center gap-4 rounded-2xl border border-white/[0.1] bg-[#0e0e14] p-6">
            <Music className="size-10 text-violet-400" />
            <div className="text-sm font-medium text-foreground">{item.name}</div>
            <audio src={url} controls autoPlay className="w-full" />
          </div>
        ) : (
          <RemoteSafeDocumentFrame url={url} name={item.name} />
        )}
      </div>
    </div>,
    document.body
  );
}

/**
 * Belge (PDF) görüntüleyici. Uzak (http/https) bir adres ana pencerenin içine ASLA gömülmez: `.pdf`
 * ile biten bir bağlantı aslında betik çalıştıran bir web sayfası olabilir. Uzak belge yalnızca
 * kullanıcının tarayıcısında açılır; yerel/çözülmüş belgeler eskisi gibi gösterilir.
 */
function RemoteSafeDocumentFrame({ url, name }: { url: string; name: string }) {
  if (isRemoteDocumentUrl(url)) {
    return (
      <div className="flex w-full max-w-md flex-col items-center gap-4 rounded-2xl border border-white/[0.1] bg-[#0e0e14] p-6 text-center">
        <div className="text-sm font-medium text-foreground">{name}</div>
        <div className="text-xs text-muted-foreground">
          Bu belge internetteki bir adreste duruyor; güvenlik için uygulamanın içinde açılmaz.
        </div>
        <button
          type="button"
          className="rounded-lg border border-white/[0.14] px-3 py-1.5 text-xs text-foreground hover:bg-white/[0.06]"
          onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
        >
          Tarayıcıda aç
        </button>
      </div>
    );
  }
  return <iframe src={url} title={name} className="size-full rounded-xl bg-white" />;
}

/** `true`: adres uzak bir web kaynağı (iframe'e gömülmemeli). */
function isRemoteDocumentUrl(url: string): boolean {
  return /^\s*https?:/i.test(url);
}

const PAGE_STEP = 24;

/** Sağ paneldeki veya büyütülmüş penceredeki derli toplu, sarsıntısız Medya ve Çıktılar galerisi. */
export const TaskMediaGalleryPanel = memo(function TaskMediaGalleryPanel({
  items,
  projectId,
  taskId,
  onClose,
  refreshToken: externalRefreshToken = 0,
  onRefresh,
  onMissingItem,
}: {
  items: readonly TaskMediaItem[];
  projectId: string;
  taskId: string;
  onClose: () => void;
  refreshToken?: number;
  onRefresh?: () => void;
  onMissingItem?: (id: string) => void;
}) {
  const [filter, setFilter] = useState<'all' | TaskMediaKind>('all');
  const [expandedModal, setExpandedModal] = useState(false);
  const [lightboxUri, setLightboxUri] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_STEP);
  const [missingIds, setMissingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [localRefreshToken, setLocalRefreshToken] = useState(0);
  const refreshToken = externalRefreshToken + localRefreshToken;

  const handleMissing = useCallback(
    (id: string) => {
      setMissingIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      onMissingItem?.(id);
    },
    [onMissingItem]
  );

  const handleRefresh = useCallback(() => {
    setMissingIds(new Set());
    clearTaskMediaCaches(projectId, taskId);
    setLocalRefreshToken((n) => n + 1);
    onRefresh?.();
  }, [onRefresh, projectId, taskId]);

  // Filtre değişince sayfa limitini sıfırla
  useEffect(() => {
    setVisibleLimit(PAGE_STEP);
  }, [filter]);

  // Büyük modal açıkken Esc ile kapat
  useEffect(() => {
    if (!expandedModal || lightboxUri) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setExpandedModal(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expandedModal, lightboxUri]);

  const activeItems = useMemo(
    () => (missingIds.size === 0 ? items : items.filter((it) => !missingIds.has(it.id))),
    [items, missingIds]
  );

  const counts = useMemo(() => {
    const c = { image: 0, video: 0, audio: 0, pdf: 0 };
    for (const it of activeItems) c[it.kind] += 1;
    return c;
  }, [activeItems]);

  useEffect(() => {
    if (filter !== 'all' && counts[filter] === 0) {
      setFilter('all');
    }
  }, [filter, counts]);

  const filtered = useMemo(
    () => (filter === 'all' ? activeItems : activeItems.filter((it) => it.kind === filter)),
    [activeItems, filter]
  );

  const visibleItems = useMemo(
    () => filtered.slice(0, visibleLimit),
    [filtered, visibleLimit]
  );
  const remainingCount = Math.max(0, filtered.length - visibleItems.length);

  const videos = useMemo(() => visibleItems.filter((it) => it.kind === 'video'), [visibleItems]);
  const audios = useMemo(() => visibleItems.filter((it) => it.kind === 'audio'), [visibleItems]);
  const images = useMemo(() => visibleItems.filter((it) => it.kind === 'image'), [visibleItems]);
  const pdfs = useMemo(() => visibleItems.filter((it) => it.kind === 'pdf'), [visibleItems]);

  if (activeItems.length === 0) return null;

  const handleSave = (item: TaskMediaItem) => {
    void (async () => {
      try {
        const saver = createTranscriptArtifactSaver({ projectId, taskId });
        const savedPath = await saver(item.artifact);
        if (savedPath) toast.success('Dosya kaydedildi', { description: savedPath });
      } catch (err) {
        toast.error('Kaydedilemedi', {
          description: err instanceof Error ? err.message : 'Bilinmeyen hata',
        });
      }
    })();
  };

  const renderFilters = () => {
    const tabs: Array<{ id: 'all' | TaskMediaKind; label: string; count: number }> = [
      { id: 'all', label: 'Tümü', count: activeItems.length },
      ...(counts.image > 0 ? [{ id: 'image' as const, label: 'Görsel', count: counts.image }] : []),
      ...(counts.video > 0 ? [{ id: 'video' as const, label: 'Video', count: counts.video }] : []),
      ...(counts.audio > 0 ? [{ id: 'audio' as const, label: 'Ses', count: counts.audio }] : []),
      ...(counts.pdf > 0 ? [{ id: 'pdf' as const, label: 'Belge', count: counts.pdf }] : []),
    ];
    if (tabs.length <= 2) return null;
    return (
      <div className="flex shrink-0 flex-wrap gap-1 border-b border-border/60 px-2.5 py-2">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setFilter(tab.id)}
            className={cn(
              'cursor-pointer rounded-lg px-2 py-0.5 text-[11px] transition-colors outline-none',
              filter === tab.id
                ? 'bg-white/[0.11] font-medium text-foreground'
                : 'text-foreground-passive hover:bg-white/[0.05] hover:text-foreground'
            )}
          >
            {tab.label} <span className="opacity-65">{tab.count}</span>
          </button>
        ))}
      </div>
    );
  };

  const renderContent = (wide: boolean) => (
    <div className="flex-1 space-y-4 overflow-y-auto p-2.5">
      {videos.length > 0 && (
        <section className="space-y-2">
          {filter === 'all' && (
            <div className="flex items-center gap-1.5 px-0.5 text-[10.5px] font-medium text-foreground-passive uppercase">
              <Film className="size-3" />
              <span>Videolar ({counts.video})</span>
            </div>
          )}
          <div className={wide ? 'grid grid-cols-2 gap-3' : 'space-y-2'}>
            {videos.map((item) => (
              <VideoMediaCard
                key={item.id}
                item={item}
                projectId={projectId}
                taskId={taskId}
                refreshToken={refreshToken}
                onOpen={setLightboxUri}
                onSave={handleSave}
                onMissing={handleMissing}
              />
            ))}
          </div>
        </section>
      )}

      {audios.length > 0 && (
        <section className="space-y-2">
          {filter === 'all' && (
            <div className="flex items-center gap-1.5 px-0.5 text-[10.5px] font-medium text-foreground-passive uppercase">
              <Music className="size-3" />
              <span>Sesler ({counts.audio})</span>
            </div>
          )}
          <div className={wide ? 'grid grid-cols-2 gap-2.5' : 'space-y-2'}>
            {audios.map((item) => (
              <AudioMediaRow
                key={item.id}
                item={item}
                projectId={projectId}
                taskId={taskId}
                refreshToken={refreshToken}
                onSave={handleSave}
                onMissing={handleMissing}
              />
            ))}
          </div>
        </section>
      )}

      {images.length > 0 && (
        <section className="space-y-2">
          {filter === 'all' && (
            <div className="flex items-center gap-1.5 px-0.5 text-[10.5px] font-medium text-foreground-passive uppercase">
              <ImageIcon className="size-3" />
              <span>Görseller ({counts.image})</span>
            </div>
          )}
          <div className={wide ? 'grid grid-cols-4 gap-3' : 'grid grid-cols-2 gap-2'}>
            {images.map((item) => (
              <ImageThumbCard
                key={item.id}
                item={item}
                projectId={projectId}
                taskId={taskId}
                refreshToken={refreshToken}
                onOpen={setLightboxUri}
                onSave={handleSave}
                onMissing={handleMissing}
              />
            ))}
          </div>
        </section>
      )}

      {pdfs.length > 0 && (
        <section className="space-y-1.5">
          {filter === 'all' && (
            <div className="flex items-center gap-1.5 px-0.5 text-[10.5px] font-medium text-foreground-passive uppercase">
              <FileText className="size-3" />
              <span>Belgeler ({counts.pdf})</span>
            </div>
          )}
          <div className="space-y-1.5">
            {pdfs.map((item) => (
              <div
                key={item.id}
                onClick={() => setLightboxUri(item.uri)}
                className="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-2.5 py-2 hover:bg-white/[0.06]"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <FileText className="size-3.5 shrink-0 text-amber-400" />
                  <span className="truncate text-xs text-foreground">{item.name}</span>
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSave(item);
                  }}
                  className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground-passive hover:bg-white/[0.08] hover:text-foreground"
                >
                  <Download className="size-3" />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {remainingCount > 0 && (
        <button
          type="button"
          onClick={() => setVisibleLimit((n) => n + PAGE_STEP)}
          className="flex w-full cursor-pointer items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.03] py-2 text-xs font-medium text-foreground-muted transition-colors hover:bg-white/[0.07] hover:text-foreground"
        >
          Daha fazla göster (+{remainingCount})
        </button>
      )}
    </div>
  );

  return (
    <>
      <aside className="mt-2.5 flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-xl border border-border bg-background-1">
        <header className="flex shrink-0 items-center justify-between border-b border-border/70 px-3 py-2">
          <div className="flex items-center gap-2">
            <Images className="size-3.5 text-foreground-passive" />
            <h2 className="text-xs font-medium text-foreground">Üretilen medya</h2>
            <span className="font-mono text-[11px] tabular-nums text-foreground-passive">
              {activeItems.length}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleRefresh}
              title="Medyaları yenile"
              aria-label="Medyaları yenile"
              className="flex size-6 cursor-pointer items-center justify-center rounded-lg text-foreground-passive transition-colors hover:bg-white/[0.08] hover:text-foreground"
            >
              <RefreshCw className="size-3" />
            </button>
            <button
              type="button"
              onClick={() => setExpandedModal(true)}
              title="Büyük galeride aç"
              aria-label="Büyük galeride aç"
              className="flex size-6 cursor-pointer items-center justify-center rounded-lg text-foreground-passive transition-colors hover:bg-white/[0.08] hover:text-foreground"
            >
              <Maximize2 className="size-3" />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Kapat"
              aria-label="Kapat"
              className="flex size-6 cursor-pointer items-center justify-center rounded-lg text-foreground-passive transition-colors hover:bg-white/[0.08] hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </header>

        {renderFilters()}
        {renderContent(false)}
      </aside>

      {expandedModal && typeof document !== 'undefined'
        ? createPortal(
            <div
              role="dialog"
              aria-modal="true"
              onClick={() => setExpandedModal(false)}
              className="fixed inset-0 z-[120] flex items-center justify-center bg-black/75 p-6 backdrop-blur-md"
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="flex h-[min(86vh,820px)] w-[min(92vw,980px)] flex-col overflow-hidden rounded-3xl border border-white/[0.1] bg-[#09090d] shadow-[0_32px_90px_-12px_rgba(0,0,0,0.9)]"
              >
                <header className="flex shrink-0 items-center justify-between border-b border-white/[0.08] px-6 py-4">
                  <div className="flex items-center gap-2.5">
                    <Images className="size-4 text-foreground-muted" />
                    <h2 className="text-[15px] font-semibold text-foreground">
                      Üretilen Medya ve Çıktılar
                    </h2>
                    <span className="rounded-full bg-white/[0.07] px-2 py-0.5 font-mono text-[11px] text-foreground-muted">
                      {activeItems.length}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setExpandedModal(false)}
                    className="flex size-8 cursor-pointer items-center justify-center rounded-xl text-foreground-passive hover:bg-white/[0.08] hover:text-foreground"
                  >
                    <X className="size-4" />
                  </button>
                </header>
                {renderFilters()}
                {renderContent(true)}
              </div>
            </div>,
            document.body
          )
        : null}

      {lightboxUri !== null && (
        <MediaLightbox
          items={filtered}
          activeUri={lightboxUri}
          projectId={projectId}
          taskId={taskId}
          refreshToken={refreshToken}
          onSelectUri={setLightboxUri}
          onClose={() => setLightboxUri(null)}
          onSave={handleSave}
          onMissing={handleMissing}
        />
      )}
    </>
  );
});
