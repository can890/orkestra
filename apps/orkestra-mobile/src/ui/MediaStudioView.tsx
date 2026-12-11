import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type RefObject,
} from 'react';
import { triggerHaptic } from '@/core/native-bridge';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { ErrorNote, Loading } from './components';
import {
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  PaperclipIcon,
  PlayIcon,
  RefreshIcon,
  RotateCcwIcon,
  ServerIcon,
  SparklesIcon,
  SquareStopIcon,
  TrashIcon,
  XIcon,
} from './icons';
import { Button, Chip, EmptyState, IconButton, Sheet } from './kit';

type MediaStudioMode =
  | 'flux2_txt2img'
  | 'flux2_edit'
  | 'wan22_t2v'
  | 'wan22_i2v'
  | 'wan22_flf2v'
  | 'wan22_ti2v_5b';

type MediaStudioFamily = 'flux2' | 'wan22';

type MediaStudioPresetId =
  | 'flux2-dev-fp8'
  | 'flux2-dev-bf16'
  | 'flux2-klein-9b-uncensored'
  | 'flux2-klein-4b'
  | 'wan22-t2v-14b-fp16'
  | 'wan22-t2v-14b-fp8'
  | 'wan22-i2v-14b-fp16'
  | 'wan22-i2v-14b-fp8'
  | 'wan22-ti2v-5b-fp16';

interface MediaStudioPresetSpec {
  id: MediaStudioPresetId;
  family: MediaStudioFamily;
  modes: MediaStudioMode[];
  name: string;
  shortLabel?: string;
  description: string;
  precision: string;
  minVramGb: number;
  totalSizeGb: number;
  defaultWidth: number;
  defaultHeight: number;
  defaultSteps: number;
  defaultCfg: number;
  defaultFrames?: number;
  defaultFps?: number;
  defaultShift?: number;
  supportsFastLora: boolean;
  fastLoraSteps?: number;
  fastLoraCfg?: number;
  uncensored?: boolean;
  recommended?: boolean;
}

interface MediaStudioCatalog {
  comfyVersion: string;
  comfyRepo: string;
  presets: MediaStudioPresetSpec[];
  defaultNegativePrompt: string;
}

interface MediaStudioGalleryItem {
  id: string;
  kind: 'image' | 'video';
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fps: number | null;
  mode: MediaStudioMode;
  presetId: MediaStudioPresetId;
  prompt: string;
  negativePrompt: string | null;
  seed: number;
  steps: number;
  cfg: number;
  useFastLora: boolean;
  createdAt: number;
}

interface MediaStudioDownloadJob {
  jobId: string;
  presetId: MediaStudioPresetId | null;
  label: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  progressPct: number | null;
  currentFile: string | null;
  completedFiles?: number;
  totalFiles?: number;
  logTail: string;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

interface MediaStudioGenerationJob {
  jobId: string;
  promptId: string | null;
  mode: MediaStudioMode;
  presetId: MediaStudioPresetId;
  prompt: string;
  status: 'queued' | 'uploading' | 'running' | 'downloading' | 'completed' | 'failed' | 'cancelled';
  progressPct: number | null;
  step: number | null;
  totalSteps: number | null;
  stageLabel: string;
  error: string | null;
  output: MediaStudioGalleryItem | null;
  startedAt: number;
  finishedAt: number | null;
}

interface MediaStudioWorkspaceOption {
  id: string;
  label: string;
  session: string;
  gpuName: string | null;
  gpuShort: string | null;
  vramTotalMb: number | null;
  vramUsedMb: number | null;
  isMain: boolean;
  aiRunning: boolean;
  active: boolean;
}

interface MediaStudioStatus {
  phase: 'stopped' | 'bootstrapping' | 'ready' | 'error';
  stageLabel: string;
  error: string | null;
  workspaceId: string | null;
  session: string | null;
  workspaces: MediaStudioWorkspaceOption[];
  comfyInstalled: boolean;
  comfyRunning: boolean;
  comfyVersion: string | null;
  comfyUrl: string | null;
  localPort: number | null;
  gpuName: string | null;
  vramTotalMb: number | null;
  vramUsedMb: number | null;
  diskFreeGb: number | null;
  diskTotalGb: number | null;
  aiRunningOnTarget: boolean;
  mainRole?: 'ai' | 'media';
  installedPresets: MediaStudioPresetId[];
  installedFastLoras: MediaStudioPresetId[];
  installedCustomLoras: string[];
  activeDownload: MediaStudioDownloadJob | null;
  activeGeneration: MediaStudioGenerationJob | null;
  updatedAt: number;
}

interface MobileImagePayload {
  id: string;
  fileName: string;
  mimeType: string;
  base64: string;
  dataUrl: string;
  sizeBytes: number;
}

type StudioTab = 'generate' | 'gallery';
type StudioKind = 'image' | 'video';
type VideoTier = 'full' | 'balanced' | 'fast';
type VideoQuality = '720p' | '480p';

interface AspectPreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

const IMAGE_ASPECTS: readonly AspectPreset[] = [
  { id: '1:1', label: '1:1', width: 1024, height: 1024 },
  { id: '16:9', label: '16:9', width: 1344, height: 768 },
  { id: '9:16', label: '9:16', width: 768, height: 1344 },
  { id: '4:3', label: '4:3', width: 1152, height: 896 },
  { id: '3:4', label: '3:4', width: 896, height: 1152 },
];

const VIDEO_ASPECTS: Readonly<Record<VideoQuality, readonly AspectPreset[]>> = {
  '720p': [
    { id: '16:9', label: '16:9', width: 1280, height: 720 },
    { id: '9:16', label: '9:16', width: 720, height: 1280 },
    { id: '1:1', label: '1:1', width: 960, height: 960 },
  ],
  '480p': [
    { id: '16:9', label: '16:9', width: 832, height: 480 },
    { id: '9:16', label: '9:16', width: 480, height: 832 },
    { id: '1:1', label: '1:1', width: 640, height: 640 },
  ],
};

const VIDEO_TIERS: ReadonlyArray<{
  tier: VideoTier;
  title: string;
  subtitle: string;
  textPreset: MediaStudioPresetId;
  imagePreset: MediaStudioPresetId;
}> = [
  {
    tier: 'full',
    title: 'Wan 2.2 Tam',
    subtitle: '14B FP16 · en yüksek kalite',
    textPreset: 'wan22-t2v-14b-fp16',
    imagePreset: 'wan22-i2v-14b-fp16',
  },
  {
    tier: 'balanced',
    title: 'Wan 2.2 Dengeli',
    subtitle: '14B FP8 · daha az bellek',
    textPreset: 'wan22-t2v-14b-fp8',
    imagePreset: 'wan22-i2v-14b-fp8',
  },
  {
    tier: 'fast',
    title: 'Wan 2.2 Hızlı',
    subtitle: '5B · hızlı üretim',
    textPreset: 'wan22-ti2v-5b-fp16',
    imagePreset: 'wan22-ti2v-5b-fp16',
  },
];

const FALLBACK_PRESETS: readonly MediaStudioPresetSpec[] = [
  {
    id: 'flux2-dev-fp8',
    family: 'flux2',
    modes: ['flux2_txt2img', 'flux2_edit'],
    name: 'FLUX.2 Dev (FP8)',
    shortLabel: 'FLUX.2 Dev',
    description: 'En iyi kalite ve hız dengesi',
    precision: 'FP8',
    minVramGb: 24,
    totalSizeGb: 28,
    defaultWidth: 1024,
    defaultHeight: 1024,
    defaultSteps: 28,
    defaultCfg: 3.5,
    supportsFastLora: true,
    fastLoraSteps: 8,
    fastLoraCfg: 2.5,
    recommended: true,
  },
  {
    id: 'flux2-dev-bf16',
    family: 'flux2',
    modes: ['flux2_txt2img', 'flux2_edit'],
    name: 'FLUX.2 Dev (BF16)',
    shortLabel: 'Dev Tam Kalite',
    description: 'Maksimum ayrıntı, yüksek VRAM ister',
    precision: 'BF16',
    minVramGb: 48,
    totalSizeGb: 45,
    defaultWidth: 1024,
    defaultHeight: 1024,
    defaultSteps: 28,
    defaultCfg: 3.5,
    supportsFastLora: true,
    fastLoraSteps: 8,
    fastLoraCfg: 2.5,
  },
  {
    id: 'flux2-klein-9b-uncensored',
    family: 'flux2',
    modes: ['flux2_txt2img', 'flux2_edit'],
    name: 'FLUX.2 Klein 9B',
    shortLabel: 'Klein 9B',
    description: 'Sansürsüz ve hafif görsel modeli',
    precision: 'FP8',
    minVramGb: 16,
    totalSizeGb: 14,
    defaultWidth: 1024,
    defaultHeight: 1024,
    defaultSteps: 20,
    defaultCfg: 3.5,
    supportsFastLora: false,
    uncensored: true,
  },
  {
    id: 'flux2-klein-4b',
    family: 'flux2',
    modes: ['flux2_txt2img', 'flux2_edit'],
    name: 'FLUX.2 Klein 4B',
    shortLabel: 'Klein 4B',
    description: 'Çok hızlı, küçük GPU dostu',
    precision: 'FP8',
    minVramGb: 12,
    totalSizeGb: 8,
    defaultWidth: 1024,
    defaultHeight: 1024,
    defaultSteps: 16,
    defaultCfg: 3.5,
    supportsFastLora: false,
  },
  {
    id: 'wan22-t2v-14b-fp16',
    family: 'wan22',
    modes: ['wan22_t2v'],
    name: 'Wan 2.2 T2V 14B (FP16)',
    shortLabel: 'Wan T2V Tam',
    description: 'Yazıdan yüksek kalite video',
    precision: 'FP16',
    minVramGb: 40,
    totalSizeGb: 38,
    defaultWidth: 1280,
    defaultHeight: 720,
    defaultSteps: 24,
    defaultCfg: 5,
    defaultFrames: 81,
    defaultFps: 16,
    defaultShift: 5,
    supportsFastLora: true,
    fastLoraSteps: 6,
    fastLoraCfg: 1,
    recommended: true,
  },
  {
    id: 'wan22-t2v-14b-fp8',
    family: 'wan22',
    modes: ['wan22_t2v'],
    name: 'Wan 2.2 T2V 14B (FP8)',
    shortLabel: 'Wan T2V Dengeli',
    description: 'Yazıdan video, daha az VRAM',
    precision: 'FP8',
    minVramGb: 24,
    totalSizeGb: 22,
    defaultWidth: 1280,
    defaultHeight: 720,
    defaultSteps: 24,
    defaultCfg: 5,
    defaultFrames: 81,
    defaultFps: 16,
    defaultShift: 5,
    supportsFastLora: true,
    fastLoraSteps: 6,
    fastLoraCfg: 1,
  },
  {
    id: 'wan22-i2v-14b-fp16',
    family: 'wan22',
    modes: ['wan22_i2v', 'wan22_flf2v'],
    name: 'Wan 2.2 I2V 14B (FP16)',
    shortLabel: 'Wan I2V Tam',
    description: 'Görselden yüksek kalite video',
    precision: 'FP16',
    minVramGb: 40,
    totalSizeGb: 38,
    defaultWidth: 1280,
    defaultHeight: 720,
    defaultSteps: 24,
    defaultCfg: 5,
    defaultFrames: 81,
    defaultFps: 16,
    defaultShift: 5,
    supportsFastLora: true,
    fastLoraSteps: 6,
    fastLoraCfg: 1,
  },
  {
    id: 'wan22-i2v-14b-fp8',
    family: 'wan22',
    modes: ['wan22_i2v', 'wan22_flf2v'],
    name: 'Wan 2.2 I2V 14B (FP8)',
    shortLabel: 'Wan I2V Dengeli',
    description: 'Görselden video, daha az VRAM',
    precision: 'FP8',
    minVramGb: 24,
    totalSizeGb: 22,
    defaultWidth: 1280,
    defaultHeight: 720,
    defaultSteps: 24,
    defaultCfg: 5,
    defaultFrames: 81,
    defaultFps: 16,
    defaultShift: 5,
    supportsFastLora: true,
    fastLoraSteps: 6,
    fastLoraCfg: 1,
  },
  {
    id: 'wan22-ti2v-5b-fp16',
    family: 'wan22',
    modes: ['wan22_ti2v_5b'],
    name: 'Wan 2.2 TI2V 5B (FP16)',
    shortLabel: 'Wan Hızlı 5B',
    description: 'Yazıdan ve görselden hızlı video',
    precision: 'FP16',
    minVramGb: 16,
    totalSizeGb: 14,
    defaultWidth: 1280,
    defaultHeight: 720,
    defaultSteps: 20,
    defaultCfg: 5,
    defaultFrames: 81,
    defaultFps: 24,
    defaultShift: 5,
    supportsFastLora: false,
  },
];

const MAX_MOBILE_UPLOAD_BYTES = 500 * 1024;
const MEDIA_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_BLOBS = 64;

interface CachedGalleryBlob {
  url: string;
  mimeType: string;
  sizeBytes: number;
}

const galleryMediaCache = new Map<string, CachedGalleryBlob>();
const galleryMediaInFlight = new Map<string, Promise<CachedGalleryBlob>>();

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function evictOldestCacheEntry(): void {
  if (galleryMediaCache.size < MAX_CACHED_BLOBS) return;
  const firstKey = galleryMediaCache.keys().next().value;
  if (firstKey) {
    const entry = galleryMediaCache.get(firstKey);
    if (entry) URL.revokeObjectURL(entry.url);
    galleryMediaCache.delete(firstKey);
  }
}

async function fetchGalleryBlob(
  callRemote: (path: string, input?: unknown) => Promise<unknown>,
  id: string,
  fallbackMime: string,
  onProgress?: (loaded: number, total: number) => void
): Promise<CachedGalleryBlob> {
  const cached = galleryMediaCache.get(id);
  if (cached) return cached;

  const existing = galleryMediaInFlight.get(id);
  if (existing) return existing;

  const task = (async (): Promise<CachedGalleryBlob> => {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let mimeType = fallbackMime || 'application/octet-stream';
    let totalSize = 0;

    for (;;) {
      const raw = await callRemote('mediaStudio.readGalleryMedia', {
        id,
        offset,
        maxBytes: MEDIA_CHUNK_BYTES,
      });
      const res = unwrapResult(raw) as {
        base64?: string;
        mimeType?: string;
        size?: number;
        eof?: boolean;
      } | null;
      if (!res || typeof res.base64 !== 'string') {
        throw new Error('Medya içeriği okunamadı.');
      }
      if (res.mimeType) mimeType = res.mimeType;
      if (typeof res.size === 'number') totalSize = res.size;
      const bytes = base64ToUint8Array(res.base64);
      if (bytes.byteLength > 0) {
        chunks.push(bytes);
        offset += bytes.byteLength;
        onProgress?.(offset, totalSize || offset);
      }
      if (res.eof || bytes.byteLength === 0) break;
    }

    const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const merged = new Uint8Array(totalLen);
    let cursor = 0;
    for (const chunk of chunks) {
      merged.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    const blob = new Blob([merged], { type: mimeType });
    const url = URL.createObjectURL(blob);
    evictOldestCacheEntry();
    const result: CachedGalleryBlob = { url, mimeType, sizeBytes: totalLen };
    galleryMediaCache.set(id, result);
    return result;
  })();

  galleryMediaInFlight.set(id, task);
  try {
    return await task;
  } finally {
    galleryMediaInFlight.delete(id);
  }
}

async function compressImageFile(file: File): Promise<MobileImagePayload> {
  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Görsel okunamadı.'));
      el.src = bitmapUrl;
    });

    const maxEdge = 1024;
    let width = img.naturalWidth || img.width || 1024;
    let height = img.naturalHeight || img.height || 1024;
    if (width > maxEdge || height > maxEdge) {
      const ratio = Math.min(maxEdge / width, maxEdge / height);
      width = Math.max(1, Math.round(width * ratio));
      height = Math.max(1, Math.round(height * ratio));
    }

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Görsel sıkıştırılamadı.');

    const qualities = [0.85, 0.72, 0.58, 0.45];
    let scale = 1;
    let dataUrl = '';
    let base64 = '';
    let approxBytes = Number.POSITIVE_INFINITY;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const w = Math.max(64, Math.round(width * scale));
      const h = Math.max(64, Math.round(height * scale));
      canvas.width = w;
      canvas.height = h;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);

      for (const quality of qualities) {
        dataUrl = canvas.toDataURL('image/jpeg', quality);
        const commaIdx = dataUrl.indexOf(',');
        base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        approxBytes = Math.floor((base64.length * 3) / 4);
        if (approxBytes <= MAX_MOBILE_UPLOAD_BYTES) break;
      }
      if (approxBytes <= MAX_MOBILE_UPLOAD_BYTES) break;
      scale *= 0.75;
    }

    const baseName =
      (file.name.replace(/\.[^.]+$/, '') || 'gorsel')
        .replace(/[/\\\u0000-\u001f]+/g, '_')
        .slice(0, 110) || 'gorsel';
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      fileName: `${baseName}.jpg`,
      mimeType: 'image/jpeg',
      base64,
      dataUrl,
      sizeBytes: approxBytes,
    };
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

function framesForDuration(durationSec: number, fps: number): number {
  const raw = Math.round(durationSec * fps);
  const aligned = Math.round(raw / 4) * 4 + 1;
  return Math.min(161, Math.max(17, aligned));
}

function dayKey(ts: number): string {
  const date = new Date(ts);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function dayLabel(ts: number): string {
  const now = Date.now();
  const key = dayKey(ts);
  if (key === dayKey(now)) return 'Bugün';
  if (key === dayKey(now - 86_400_000)) return 'Dün';
  const date = new Date(ts);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString('tr-TR', {
    day: 'numeric',
    month: 'long',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

function groupGalleryByDay(items: readonly MediaStudioGalleryItem[]) {
  const sorted = [...items].sort((a, b) => b.createdAt - a.createdAt);
  const groups: Array<{ key: string; label: string; items: MediaStudioGalleryItem[] }> = [];
  for (const item of sorted) {
    const key = dayKey(item.createdAt);
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.items.push(item);
    } else {
      groups.push({ key, label: dayLabel(item.createdAt), items: [item] });
    }
  }
  return groups;
}

function presetShortTitle(
  id: MediaStudioPresetId,
  presets: readonly MediaStudioPresetSpec[]
): string {
  const found = presets.find((p) => p.id === id);
  return found?.shortLabel ?? found?.name ?? id;
}

function isGenerationActive(job: MediaStudioGenerationJob | null | undefined): boolean {
  if (!job) return false;
  return (
    job.status === 'queued' ||
    job.status === 'uploading' ||
    job.status === 'running' ||
    job.status === 'downloading'
  );
}

function isDownloadActive(job: MediaStudioDownloadJob | null | undefined): boolean {
  if (!job) return false;
  return job.status === 'queued' || job.status === 'running';
}

function formatSizeMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function useInView<T extends Element>(rootMargin = '220px'): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (seen) return;
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setSeen(true);
          observer.disconnect();
        }
      },
      { rootMargin }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [seen, rootMargin]);
  return [ref, seen];
}

function GalleryThumbCard(props: {
  item: MediaStudioGalleryItem;
  presetLabel: string;
  callRemote: (path: string, input?: unknown) => Promise<unknown>;
  onOpen: () => void;
}) {
  const { item, callRemote } = props;
  const [ref, inView] = useInView<HTMLButtonElement>();
  const [thumbUrl, setThumbUrl] = useState<string | null>(
    () => galleryMediaCache.get(item.id)?.url ?? null
  );
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (item.kind !== 'image' || !inView || thumbUrl) return;
    let active = true;
    setLoading(true);
    void fetchGalleryBlob(callRemote, item.id, item.mimeType)
      .then((res) => {
        if (active) setThumbUrl(res.url);
      })
      .catch(() => {
        // Küçük resim alınamazsa metin önizleme kalır.
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [callRemote, inView, item.id, item.kind, item.mimeType, thumbUrl]);

  return (
    <button
      ref={ref}
      type="button"
      className="ms-gallery-card"
      onClick={() => {
        triggerHaptic('light');
        props.onOpen();
      }}
    >
      <div className="ms-gallery-thumb">
        {item.kind === 'image' ? (
          thumbUrl ? (
            <img src={thumbUrl} alt={item.prompt} loading="lazy" decoding="async" />
          ) : (
            <div className="ms-gallery-placeholder">
              {loading ? <span className="spinner xs" /> : <SparklesIcon size={20} />}
            </div>
          )
        ) : (
          <div className="ms-gallery-video-poster">
            <span className="ms-gallery-play-badge">
              <PlayIcon size={18} />
            </span>
            {item.durationSec ? (
              <span className="ms-gallery-dur">{Math.round(item.durationSec)} sn</span>
            ) : null}
          </div>
        )}
        <span className="ms-gallery-kind-tag">{item.kind === 'video' ? 'Video' : 'Görsel'}</span>
      </div>
      <div className="ms-gallery-caption">
        <span className="ms-gallery-prompt">{item.prompt}</span>
        <span className="ms-gallery-meta">{props.presetLabel}</span>
      </div>
    </button>
  );
}

export function MediaStudioView(props: { api: RemoteApi; connected: boolean }) {
  const { api, connected } = props;

  const callRemote = useCallback(
    (path: string, input?: unknown) =>
      (api.call as (p: string, i: unknown) => Promise<unknown>)(path, input),
    [api]
  );

  const [tab, setTab] = useState<StudioTab>('generate');
  const [catalog, setCatalog] = useState<MediaStudioCatalog | null>(null);
  const [status, setStatus] = useState<MediaStudioStatus | null>(null);
  const [gallery, setGallery] = useState<MediaStudioGalleryItem[]>([]);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | undefined>(undefined);
  const [loadingInit, setLoadingInit] = useState(false);
  const [errorNote, setErrorNote] = useState<string | null>(null);
  const [okNote, setOkNote] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Üretim formu
  const [kind, setKind] = useState<StudioKind>('image');
  const [imagePresetId, setImagePresetId] = useState<MediaStudioPresetId>('flux2-dev-fp8');
  const [videoTier, setVideoTier] = useState<VideoTier>('full');
  const [prompt, setPrompt] = useState('');
  const [negativePrompt, setNegativePrompt] = useState('');
  const [imageAspect, setImageAspect] = useState('1:1');
  const [videoAspect, setVideoAspect] = useState('16:9');
  const [videoQuality, setVideoQuality] = useState<VideoQuality>('720p');
  const [durationSec, setDurationSec] = useState(5);
  const [fps, setFps] = useState(16);
  const [stepsText, setStepsText] = useState('');
  const [cfgText, setCfgText] = useState('');
  const [seedText, setSeedText] = useState('');
  const [useFastLora, setUseFastLora] = useState(false);
  const [refImages, setRefImages] = useState<MobileImagePayload[]>([]);
  const [startImage, setStartImage] = useState<MobileImagePayload | null>(null);
  const [latestOutput, setLatestOutput] = useState<MediaStudioGalleryItem | null>(null);
  const [latestOutputUrl, setLatestOutputUrl] = useState<string | null>(null);

  // Alt sayfalar
  const [modelsOpen, setModelsOpen] = useState(false);
  const [confirmDeletePresetId, setConfirmDeletePresetId] = useState<MediaStudioPresetId | null>(
    null
  );
  const [viewerItem, setViewerItem] = useState<MediaStudioGalleryItem | null>(null);
  const [viewerUrl, setViewerUrl] = useState<string | null>(null);
  const [viewerLoading, setViewerLoading] = useState(false);
  const [viewerProgressPct, setViewerProgressPct] = useState<number | null>(null);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [confirmDeleteItemId, setConfirmDeleteItemId] = useState<string | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastCompletedGenRef = useRef<string | null>(null);
  const defaultsBoundRef = useRef(false);

  const presets =
    catalog?.presets && catalog.presets.length > 0 ? catalog.presets : FALLBACK_PRESETS;
  const imagePresets = useMemo(() => presets.filter((p) => p.family === 'flux2'), [presets]);

  const activeMode: MediaStudioMode = useMemo(() => {
    if (kind === 'image') {
      return refImages.length > 0 ? 'flux2_edit' : 'flux2_txt2img';
    }
    if (videoTier === 'fast') return 'wan22_ti2v_5b';
    return startImage ? 'wan22_i2v' : 'wan22_t2v';
  }, [kind, refImages.length, startImage, videoTier]);

  const activePresetId: MediaStudioPresetId = useMemo(() => {
    if (kind === 'image') return imagePresetId;
    const tierInfo = VIDEO_TIERS.find((t) => t.tier === videoTier) ?? VIDEO_TIERS[0]!;
    return activeMode === 'wan22_t2v' ? tierInfo.textPreset : tierInfo.imagePreset;
  }, [activeMode, imagePresetId, kind, videoTier]);

  const activePresetSpec = useMemo(
    () => presets.find((p) => p.id === activePresetId) ?? presets[0]!,
    [activePresetId, presets]
  );

  const installedPresets = status?.installedPresets ?? [];
  const activePresetInstalled = installedPresets.includes(activePresetId);

  const loadGallery = useCallback(async () => {
    if (!connected) return;
    try {
      const raw = await callRemote('mediaStudio.listGallery', undefined);
      const unwrapped = unwrapResult(raw);
      if (Array.isArray(unwrapped)) {
        setGallery(unwrapped as MediaStudioGalleryItem[]);
      }
    } catch {
      // Galeri yüklenemezse mevcut listeyi koru.
    }
  }, [callRemote, connected]);

  const handleStatusUpdate = useCallback(
    (next: MediaStudioStatus) => {
      setStatus(next);
      const gen = next.activeGeneration;
      if (gen?.status === 'completed' && lastCompletedGenRef.current !== gen.jobId) {
        lastCompletedGenRef.current = gen.jobId;
        if (gen.output) {
          setLatestOutput(gen.output);
          setOkNote(gen.output.kind === 'video' ? 'Video üretimi tamamlandı.' : 'Görsel hazır.');
        }
        void loadGallery();
      }
    },
    [loadGallery]
  );

  const fetchStatus = useCallback(
    async (refresh = false, workspaceOverride?: string) => {
      if (!connected) return;
      try {
        const ws = workspaceOverride ?? selectedWorkspace;
        const payload =
          ws || refresh
            ? { ...(ws ? { workspace: ws } : {}), ...(refresh ? { refresh: true } : {}) }
            : undefined;
        const raw = await callRemote('mediaStudio.status', payload);
        const unwrapped = unwrapResult(raw);
        if (unwrapped && typeof unwrapped === 'object' && 'phase' in unwrapped) {
          handleStatusUpdate(unwrapped as MediaStudioStatus);
        }
      } catch (cause) {
        if (isUnsupportedProcedureError(cause)) {
          setErrorNote(MAC_UPDATE_REQUIRED_NOTE);
        }
      }
    },
    [callRemote, connected, handleStatusUpdate, selectedWorkspace]
  );

  useEffect(() => {
    if (!connected) return;
    let active = true;
    setLoadingInit(true);
    setErrorNote(null);
    void (async () => {
      try {
        const [catRaw, statusRaw, galleryRaw] = await Promise.all([
          callRemote('mediaStudio.catalog', undefined),
          callRemote('mediaStudio.status', { refresh: true }),
          callRemote('mediaStudio.listGallery', undefined),
        ]);
        if (!active) return;
        const cat = unwrapResult(catRaw) as MediaStudioCatalog | null;
        const st = unwrapResult(statusRaw) as MediaStudioStatus | null;
        const items = unwrapResult(galleryRaw);
        if (cat && Array.isArray(cat.presets)) setCatalog(cat);
        if (st && typeof st === 'object' && 'phase' in st) {
          if (st.activeGeneration?.status === 'completed') {
            lastCompletedGenRef.current = st.activeGeneration.jobId;
          }
          setStatus(st);
        }
        if (Array.isArray(items)) setGallery(items as MediaStudioGalleryItem[]);
      } catch (cause) {
        if (!active) return;
        setErrorNote(
          isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
        );
      } finally {
        if (active) setLoadingInit(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [callRemote, connected]);

  // Kurulu model varsa varsayılan olarak ilk kez seç
  useEffect(() => {
    if (!status || defaultsBoundRef.current) return;
    defaultsBoundRef.current = true;
    const installed = new Set(status.installedPresets);
    const bestImg =
      imagePresets.find((p) => installed.has(p.id) && p.recommended) ??
      imagePresets.find((p) => installed.has(p.id)) ??
      imagePresets.find((p) => p.recommended) ??
      imagePresets[0];
    if (bestImg) setImagePresetId(bestImg.id);

    const bestTier = VIDEO_TIERS.find(
      (t) => installed.has(t.textPreset) || installed.has(t.imagePreset)
    );
    if (bestTier) setVideoTier(bestTier.tier);
  }, [imagePresets, status]);

  // Canlı yoklama: üretim/indirme/kurulum varken 2 sn, hazırken 8 sn, kapalıyken 15 sn
  const phase = status?.phase;
  const genActive = isGenerationActive(status?.activeGeneration);
  const dlActive = isDownloadActive(status?.activeDownload);
  useEffect(() => {
    if (!connected) return;
    const fast = phase === 'bootstrapping' || genActive || dlActive;
    const intervalMs = fast ? 2_500 : phase === 'ready' ? 8_000 : 15_000;
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [connected, dlActive, fetchStatus, genActive, phase]);

  // Yeni biten çıktının önizlemesini yükle
  useEffect(() => {
    if (!latestOutput) {
      setLatestOutputUrl(null);
      return;
    }
    if (latestOutput.kind !== 'image') {
      setLatestOutputUrl(null);
      return;
    }
    let active = true;
    void fetchGalleryBlob(callRemote, latestOutput.id, latestOutput.mimeType)
      .then((res) => {
        if (active) setLatestOutputUrl(res.url);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [callRemote, latestOutput]);

  // Görüntüleyici açıldığında görseli veya videoyu yükle
  useEffect(() => {
    if (!viewerItem) {
      setViewerUrl(null);
      setViewerError(null);
      setViewerProgressPct(null);
      setConfirmDeleteItemId(null);
      setCopiedPrompt(false);
      return;
    }
    const cached = galleryMediaCache.get(viewerItem.id);
    if (cached) {
      setViewerUrl(cached.url);
      setViewerLoading(false);
      setViewerError(null);
      return;
    }
    let active = true;
    setViewerUrl(null);
    setViewerLoading(true);
    setViewerError(null);
    setViewerProgressPct(0);
    void fetchGalleryBlob(callRemote, viewerItem.id, viewerItem.mimeType, (loaded, total) => {
      if (active && total > 0) {
        setViewerProgressPct(Math.min(100, Math.round((loaded / total) * 100)));
      }
    })
      .then((res) => {
        if (active) {
          setViewerUrl(res.url);
          setViewerProgressPct(100);
        }
      })
      .catch((cause) => {
        if (active) setViewerError(describeCallError(cause));
      })
      .finally(() => {
        if (active) setViewerLoading(false);
      });
    return () => {
      active = false;
    };
  }, [callRemote, viewerItem]);

  const runAction = useCallback(async (key: string, fn: () => Promise<void>) => {
    triggerHaptic('light');
    setBusyAction(key);
    setErrorNote(null);
    setOkNote(null);
    try {
      await fn();
    } catch (cause) {
      setErrorNote(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setBusyAction(null);
    }
  }, []);

  const wsArg = selectedWorkspace ? { workspace: selectedWorkspace } : {};

  const handleBootstrap = () =>
    void runAction('bootstrap', async () => {
      const raw = await callRemote('mediaStudio.bootstrap', selectedWorkspace ? wsArg : undefined);
      const next = unwrapResult(raw) as MediaStudioStatus;
      if (next && 'phase' in next) handleStatusUpdate(next);
    });

  const handleStopServer = () =>
    void runAction('stop', async () => {
      const raw = await callRemote('mediaStudio.stopServer', selectedWorkspace ? wsArg : undefined);
      const next = unwrapResult(raw) as MediaStudioStatus;
      if (next && 'phase' in next) handleStatusUpdate(next);
      setOkNote('Medya Stüdyosu durduruldu.');
    });

  const handleAssignMain = () =>
    void runAction('assign_main', async () => {
      const raw = await callRemote('mediaStudio.assignMainMachine', { presetId: activePresetId });
      const next = unwrapResult(raw) as MediaStudioStatus;
      if (next && 'phase' in next) handleStatusUpdate(next);
      setSelectedWorkspace('main');
      setOkNote('Ana makine Medya Stüdyosuna atanıyor.');
    });

  const handleToggleAiOnMain = (action: 'pause' | 'resume') =>
    void runAction(`ai_${action}`, async () => {
      const raw = await callRemote('mediaStudio.toggleAiOnMain', { action });
      const next = unwrapResult(raw) as MediaStudioStatus;
      if (next && 'phase' in next) handleStatusUpdate(next);
      setOkNote(
        action === 'pause' ? 'Ana makinede AI duraklatıldı.' : 'Ana makinede AI devam ediyor.'
      );
    });

  const handleDownloadPreset = (presetId: MediaStudioPresetId, includeFastLora: boolean) =>
    void runAction(`dl:${presetId}`, async () => {
      await callRemote('mediaStudio.downloadPreset', {
        presetId,
        includeFastLora,
        ...wsArg,
      });
      setOkNote('Model indirmesi başlatıldı.');
      await fetchStatus(true);
    });

  const handleDeletePreset = (presetId: MediaStudioPresetId) =>
    void runAction(`rm:${presetId}`, async () => {
      const raw = await callRemote('mediaStudio.deletePreset', {
        presetId,
        ...wsArg,
      });
      const next = unwrapResult(raw) as MediaStudioStatus;
      if (next && 'phase' in next) handleStatusUpdate(next);
      setConfirmDeletePresetId(null);
      setOkNote('Model diskten silindi.');
    });

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    setErrorNote(null);
    try {
      if (kind === 'video') {
        const compressed = await compressImageFile(files[0]!);
        setStartImage(compressed);
      } else {
        const remaining = Math.max(0, 2 - refImages.length);
        const picked = Array.from(files).slice(0, remaining);
        const compressedList: MobileImagePayload[] = [];
        for (const f of picked) {
          compressedList.push(await compressImageFile(f));
        }
        setRefImages((prev) => [...prev, ...compressedList].slice(0, 2));
      }
    } catch (cause) {
      setErrorNote(describeCallError(cause));
    } finally {
      event.target.value = '';
    }
  };

  const handleGenerate = () => {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt || genActive) return;

    const aspectList = kind === 'image' ? IMAGE_ASPECTS : VIDEO_ASPECTS[videoQuality];
    const targetAspectId = kind === 'image' ? imageAspect : videoAspect;
    const dims = aspectList.find((a) => a.id === targetAspectId) ?? aspectList[0]!;

    const parsedSteps = stepsText.trim() ? Number(stepsText.trim()) : NaN;
    const parsedCfg = cfgText.trim() ? Number(cfgText.trim()) : NaN;
    const parsedSeed = seedText.trim() ? Number(seedText.trim()) : NaN;
    const fastLoraActive = Boolean(useFastLora && activePresetSpec.supportsFastLora);

    const steps = Number.isFinite(parsedSteps)
      ? Math.min(100, Math.max(1, Math.round(parsedSteps)))
      : fastLoraActive && activePresetSpec.fastLoraSteps
        ? activePresetSpec.fastLoraSteps
        : activePresetSpec.defaultSteps;
    const cfg = Number.isFinite(parsedCfg)
      ? Math.min(20, Math.max(0.5, parsedCfg))
      : fastLoraActive && activePresetSpec.fastLoraCfg !== undefined
        ? activePresetSpec.fastLoraCfg
        : activePresetSpec.defaultCfg;

    const cleanNegative = negativePrompt.trim();

    void runAction('generate', async () => {
      const payload: Record<string, unknown> = {
        mode: activeMode,
        presetId: activePresetId,
        prompt: cleanPrompt,
        ...(cleanNegative ? { negativePrompt: cleanNegative } : {}),
        width: dims.width,
        height: dims.height,
        steps,
        cfg,
        ...(Number.isFinite(parsedSeed) ? { seed: Math.round(parsedSeed) } : {}),
        useFastLora: fastLoraActive,
        ...(kind === 'video'
          ? {
              frames: framesForDuration(durationSec, fps),
              fps,
              ...(activePresetSpec.defaultShift !== undefined
                ? { shift: activePresetSpec.defaultShift }
                : {}),
            }
          : {}),
        ...(kind === 'image' && refImages.length > 0
          ? {
              mobileReferenceImages: refImages.map((img) => ({
                name: img.fileName,
                mimeType: img.mimeType,
                data: img.base64,
              })),
            }
          : {}),
        ...(kind === 'video' && startImage
          ? {
              mobileStartImage: {
                name: startImage.fileName,
                mimeType: startImage.mimeType,
                data: startImage.base64,
              },
            }
          : {}),
        ...wsArg,
      };
      unwrapResult(await callRemote('mediaStudio.generate', payload));
      setLatestOutput(null);
      await fetchStatus(false);
    });
  };

  const handleCancelGeneration = () => {
    const jobId = status?.activeGeneration?.jobId;
    void runAction('cancel_gen', async () => {
      const raw = await callRemote('mediaStudio.cancelGeneration', jobId ? { jobId } : undefined);
      const next = unwrapResult(raw) as MediaStudioStatus;
      if (next && 'phase' in next) handleStatusUpdate(next);
      setOkNote('Üretim iptal edildi.');
    });
  };

  const handleDeleteGalleryItem = (id: string) =>
    void runAction('delete_item', async () => {
      const res = unwrapResult(await callRemote('mediaStudio.deleteGalleryItem', { id })) as {
        deleted?: boolean;
      };
      if (res?.deleted !== false) {
        setGallery((prev) => prev.filter((item) => item.id !== id));
        const cached = galleryMediaCache.get(id);
        if (cached) {
          URL.revokeObjectURL(cached.url);
          galleryMediaCache.delete(id);
        }
        setViewerItem(null);
        setConfirmDeleteItemId(null);
      }
    });

  const handleReuseItem = (item: MediaStudioGalleryItem) => {
    setKind(item.kind);
    setPrompt(item.prompt);
    setNegativePrompt(item.negativePrompt ?? '');
    setStepsText(String(item.steps));
    setCfgText(String(item.cfg));
    setSeedText(String(item.seed));
    setUseFastLora(item.useFastLora);
    if (item.kind === 'image') {
      setImagePresetId(item.presetId);
    } else {
      const matchedTier = VIDEO_TIERS.find(
        (t) => t.textPreset === item.presetId || t.imagePreset === item.presetId
      );
      if (matchedTier) setVideoTier(matchedTier.tier);
      if (item.fps) setFps(item.fps >= 20 ? 24 : 16);
      if (item.durationSec) {
        setDurationSec(item.durationSec <= 4 ? 3 : item.durationSec >= 6 ? 7 : 5);
      }
    }
    setViewerItem(null);
    setTab('generate');
    setOkNote('Ayarlar üretim formuna aktarıldı.');
  };

  const handleCopyPrompt = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPrompt(true);
      triggerHaptic('light');
      window.setTimeout(() => setCopiedPrompt(false), 1800);
    } catch {
      // Pano erişimi kısıtlıysa sessizce yoksay.
    }
  };

  const galleryGroups = useMemo(() => groupGalleryByDay(gallery), [gallery]);

  const isReady = Boolean(status && (status.phase === 'ready' || status.comfyRunning));
  const isBootstrapping = status?.phase === 'bootstrapping';
  const vramSummary = useMemo(() => {
    if (!status) return null;
    const gpu = status.gpuName
      ? status.gpuName.replace(/^NVIDIA\s+/i, '').replace(/^Tesla\s+/i, '')
      : null;
    let vram: string | null = null;
    if (status.vramTotalMb && status.vramTotalMb > 0) {
      const total = Math.round(status.vramTotalMb / 1024);
      const used = status.vramUsedMb !== null ? Math.round(status.vramUsedMb / 1024) : 0;
      vram = `${used}/${total} GB`;
    }
    return [gpu, vram].filter(Boolean).join(' · ') || null;
  }, [status]);

  const statusTone = isReady
    ? 'is-ok'
    : isBootstrapping
      ? 'is-busy'
      : status?.phase === 'error'
        ? 'is-error'
        : '';

  const statusLabel = isReady
    ? 'ComfyUI Hazır'
    : isBootstrapping
      ? status?.stageLabel || 'Kuruluyor…'
      : status?.phase === 'error'
        ? 'Bağlantı Hatası'
        : 'Stüdyo Kapalı';

  const activeGen = genActive ? (status?.activeGeneration ?? null) : null;
  const genPct = activeGen
    ? activeGen.progressPct !== null
      ? Math.min(100, Math.max(0, Math.round(activeGen.progressPct)))
      : activeGen.step && activeGen.totalSteps
        ? Math.min(100, Math.round((activeGen.step / activeGen.totalSteps) * 100))
        : null
    : null;

  const activeDl = dlActive ? (status?.activeDownload ?? null) : null;
  const aspectOptions = kind === 'image' ? IMAGE_ASPECTS : VIDEO_ASPECTS[videoQuality];
  const currentAspect = kind === 'image' ? imageAspect : videoAspect;

  return (
    <div className="ms-root">
      {/* Üst Sekme Çipleri + Modeller & Sunucu */}
      <div className="ms-top-row">
        <div className="ms-seg" role="tablist" aria-label="Medya Stüdyosu görünümleri">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'generate'}
            className={`ms-seg-btn${tab === 'generate' ? ' is-active' : ''}`}
            onClick={() => {
              triggerHaptic('light');
              setTab('generate');
            }}
          >
            Üret
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'gallery'}
            className={`ms-seg-btn${tab === 'gallery' ? ' is-active' : ''}`}
            onClick={() => {
              triggerHaptic('light');
              setTab('gallery');
              void loadGallery();
            }}
          >
            Galeri ({gallery.length})
          </button>
        </div>

        <button
          type="button"
          className="ms-server-trigger"
          onClick={() => {
            triggerHaptic('light');
            setModelsOpen(true);
            void fetchStatus(true);
          }}
        >
          <ServerIcon size={15} />
          <span>Modeller</span>
        </button>
      </div>

      {/* Kompakt Durum Şeridi */}
      <div className={`ms-status-strip ${statusTone}`}>
        <div className="ms-status-info">
          <span className={`sv-colab-dot ${statusTone === 'is-ok' ? 'is-running' : statusTone}`} />
          <div className="ms-status-copy">
            <strong>{statusLabel}</strong>
            {vramSummary ? <span>{vramSummary}</span> : null}
          </div>
        </div>

        <div className="ms-status-actions">
          {!isReady && !isBootstrapping ? (
            <>
              <Button
                variant="primary"
                size="sm"
                busy={busyAction === 'bootstrap'}
                disabled={!connected || busyAction !== null}
                onClick={handleBootstrap}
              >
                Stüdyoyu Başlat
              </Button>
              {status &&
              status.mainRole !== 'media' &&
              status.workspaces.some((w) => w.isMain && w.active) ? (
                <Button
                  variant="secondary"
                  size="sm"
                  busy={busyAction === 'assign_main'}
                  disabled={!connected || busyAction !== null}
                  onClick={handleAssignMain}
                >
                  Ana Makineyi Ata
                </Button>
              ) : null}
            </>
          ) : (
            <IconButton
              label="Durumu yenile"
              disabled={!connected || busyAction !== null}
              onClick={() => void Promise.all([fetchStatus(true), loadGallery()])}
            >
              <RefreshIcon size={17} />
            </IconButton>
          )}
        </div>
      </div>

      <ErrorNote message={errorNote} />
      {okNote ? (
        <div className="ms-ok-note" role="status">
          <span>{okNote}</span>
          <button
            type="button"
            className="sv-colab-notice-x"
            aria-label="Kapat"
            onClick={() => setOkNote(null)}
          >
            <XIcon size={14} />
          </button>
        </div>
      ) : null}

      {loadingInit && !status ? <Loading label="Medya Stüdyosu bağlanıyor…" /> : null}

      {/* ÜRET SEKMESİ */}
      {tab === 'generate' ? (
        <div className="ms-form">
          {/* Tür Seçici */}
          <div className="ms-kind-seg" role="radiogroup" aria-label="Üretim türü">
            <button
              type="button"
              role="radio"
              aria-checked={kind === 'image'}
              className={`ms-seg-btn${kind === 'image' ? ' is-active' : ''}`}
              onClick={() => {
                triggerHaptic('light');
                setKind('image');
              }}
            >
              Görsel (FLUX.2)
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={kind === 'video'}
              className={`ms-seg-btn${kind === 'video' ? ' is-active' : ''}`}
              onClick={() => {
                triggerHaptic('light');
                setKind('video');
              }}
            >
              Video (Wan 2.2)
            </button>
          </div>

          {/* Model Seçici (Tek Satır Çip) */}
          <div className="ms-chip-strip">
            {kind === 'image'
              ? imagePresets.map((preset) => {
                  const installed = installedPresets.includes(preset.id);
                  return (
                    <Chip
                      key={preset.id}
                      selected={imagePresetId === preset.id}
                      leading={
                        installed ? (
                          <span className="ms-installed-dot" aria-hidden="true" />
                        ) : undefined
                      }
                      onClick={() => setImagePresetId(preset.id)}
                    >
                      {preset.shortLabel ?? preset.name}
                    </Chip>
                  );
                })
              : VIDEO_TIERS.map((tier) => {
                  const installed =
                    installedPresets.includes(tier.textPreset) ||
                    installedPresets.includes(tier.imagePreset);
                  return (
                    <Chip
                      key={tier.tier}
                      selected={videoTier === tier.tier}
                      leading={
                        installed ? (
                          <span className="ms-installed-dot" aria-hidden="true" />
                        ) : undefined
                      }
                      onClick={() => {
                        setVideoTier(tier.tier);
                        setFps(tier.tier === 'fast' ? 24 : 16);
                      }}
                    >
                      {tier.title}
                    </Chip>
                  );
                })}
          </div>

          {/* Model Kurulu Değilse Tek Tık İndirme Uyarısı */}
          {status && !activePresetInstalled ? (
            <div className="ms-install-banner">
              <div className="ms-install-copy">
                <strong>{activePresetSpec.shortLabel ?? activePresetSpec.name} kurulu değil</strong>
                <span>
                  ~{activePresetSpec.totalSizeGb} GB disk · en az {activePresetSpec.minVramGb} GB
                  VRAM
                </span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                leading={<DownloadIcon size={14} />}
                busy={busyAction === `dl:${activePresetId}` || dlActive}
                disabled={!connected || busyAction !== null || dlActive}
                onClick={() =>
                  handleDownloadPreset(activePresetId, activePresetSpec.supportsFastLora)
                }
              >
                İndir
              </Button>
            </div>
          ) : null}

          {/* Prompt Kutusu */}
          <div className="ms-prompt-box">
            <textarea
              className="sv-field ms-prompt-input"
              rows={4}
              value={prompt}
              placeholder={
                kind === 'image'
                  ? 'Nasıl bir görsel üretmek istersin? Ayrıntılı tarif et…'
                  : 'Sahneyi ve kamera hareketini tarif et…'
              }
              onChange={(event) => setPrompt(event.target.value)}
            />
          </div>

          {/* En-Boy Oranı Çipleri */}
          <div className="ms-aspect-row">
            <span className="ms-field-label">Oran</span>
            <div className="ms-aspect-chips">
              {aspectOptions.map((option) => (
                <Chip
                  key={option.id}
                  selected={currentAspect === option.id}
                  onClick={() =>
                    kind === 'image' ? setImageAspect(option.id) : setVideoAspect(option.id)
                  }
                >
                  {option.label}
                </Chip>
              ))}
            </div>
          </div>

          {/* Referans Görsel / Başlangıç Karesi */}
          <div className="ms-attach-block">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple={kind === 'image'}
              className="ms-file-hidden"
              onChange={(event) => void handleFileChange(event)}
            />

            <div className="ms-attach-header">
              <span className="ms-field-label">
                {kind === 'image'
                  ? `Referans Görsel (${refImages.length}/2)`
                  : 'Başlangıç Karesi (İsteğe Bağlı)'}
              </span>
              {(kind === 'image' && refImages.length < 2) || (kind === 'video' && !startImage) ? (
                <Button
                  variant="secondary"
                  size="sm"
                  leading={<PaperclipIcon size={14} />}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {kind === 'image' ? 'Görsel Ekle' : 'Kare Seç'}
                </Button>
              ) : null}
            </div>

            {kind === 'image' && refImages.length > 0 ? (
              <div className="ms-thumb-row">
                {refImages.map((img) => (
                  <div key={img.id} className="ms-thumb-chip">
                    <img src={img.dataUrl} alt={img.fileName} />
                    <span className="ms-thumb-size">{formatSizeMb(img.sizeBytes)}</span>
                    <button
                      type="button"
                      className="ms-thumb-remove"
                      aria-label="Referansı kaldır"
                      onClick={() =>
                        setRefImages((prev) => prev.filter((item) => item.id !== img.id))
                      }
                    >
                      <XIcon size={12} />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            {kind === 'video' && startImage ? (
              <div className="ms-thumb-row">
                <div className="ms-thumb-chip">
                  <img src={startImage.dataUrl} alt={startImage.fileName} />
                  <span className="ms-thumb-size">{formatSizeMb(startImage.sizeBytes)}</span>
                  <button
                    type="button"
                    className="ms-thumb-remove"
                    aria-label="Başlangıç karesini kaldır"
                    onClick={() => setStartImage(null)}
                  >
                    <XIcon size={12} />
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {/* Gelişmiş Ayarlar (Katlanabilir) */}
          <details className="ms-advanced">
            <summary>
              <span>Gelişmiş Ayarlar</span>
              <ChevronDownIcon size={16} className="sv-colab-fold-chev" />
            </summary>
            <div className="ms-advanced-body">
              <div>
                <label className="sv-label" htmlFor="ms-neg-prompt">
                  Negatif İstem
                </label>
                <textarea
                  id="ms-neg-prompt"
                  className="sv-field ms-neg-input"
                  rows={2}
                  value={negativePrompt}
                  placeholder="İstenmeyen öğeler (bulanıklık, bozuk eller…)"
                  onChange={(event) => setNegativePrompt(event.target.value)}
                />
              </div>

              <div className="ms-num-grid">
                <div>
                  <label className="sv-label" htmlFor="ms-steps">
                    Adım
                  </label>
                  <input
                    id="ms-steps"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={100}
                    className="sv-field"
                    value={stepsText}
                    placeholder={String(activePresetSpec.defaultSteps)}
                    onChange={(event) => setStepsText(event.target.value)}
                  />
                </div>
                <div>
                  <label className="sv-label" htmlFor="ms-cfg">
                    CFG
                  </label>
                  <input
                    id="ms-cfg"
                    type="number"
                    inputMode="decimal"
                    step="0.5"
                    min={0.5}
                    max={20}
                    className="sv-field"
                    value={cfgText}
                    placeholder={String(activePresetSpec.defaultCfg)}
                    onChange={(event) => setCfgText(event.target.value)}
                  />
                </div>
              </div>

              <div className="ms-seed-row">
                <div className="ms-seed-field">
                  <label className="sv-label" htmlFor="ms-seed">
                    Seed
                  </label>
                  <input
                    id="ms-seed"
                    type="number"
                    inputMode="numeric"
                    className="sv-field"
                    value={seedText}
                    placeholder="Rastgele"
                    onChange={(event) => setSeedText(event.target.value)}
                  />
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setSeedText(String(Math.floor(Math.random() * 2_147_483_646) + 1))}
                >
                  Rastgele
                </Button>
              </div>

              {activePresetSpec.supportsFastLora ? (
                <button
                  type="button"
                  role="switch"
                  aria-checked={useFastLora}
                  className="sv-colab-switch-row"
                  onClick={() => setUseFastLora((v) => !v)}
                >
                  <span className="sv-colab-switch-copy">
                    <strong>Hızlı LoRA (Fast LoRA)</strong>
                    <small>Daha az adımda hızlı üretim</small>
                  </span>
                  <span className={`sv-switch${useFastLora ? ' is-on' : ''}`}>
                    <span className="sv-switch-knob" />
                  </span>
                </button>
              ) : null}

              {kind === 'video' ? (
                <div className="ms-video-opts">
                  <div className="ms-aspect-row">
                    <span className="ms-field-label">Çözünürlük</span>
                    <div className="ms-aspect-chips">
                      {(['720p', '480p'] as const).map((q) => (
                        <Chip
                          key={q}
                          selected={videoQuality === q}
                          onClick={() => setVideoQuality(q)}
                        >
                          {q}
                        </Chip>
                      ))}
                    </div>
                  </div>
                  <div className="ms-aspect-row">
                    <span className="ms-field-label">Süre</span>
                    <div className="ms-aspect-chips">
                      {[3, 5, 7].map((sec) => (
                        <Chip
                          key={sec}
                          selected={durationSec === sec}
                          onClick={() => setDurationSec(sec)}
                        >
                          {sec} sn ({framesForDuration(sec, fps)} kare)
                        </Chip>
                      ))}
                    </div>
                  </div>
                  <div className="ms-aspect-row">
                    <span className="ms-field-label">FPS</span>
                    <div className="ms-aspect-chips">
                      {[16, 24].map((val) => (
                        <Chip key={val} selected={fps === val} onClick={() => setFps(val)}>
                          {val} fps
                        </Chip>
                      ))}
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          </details>

          {/* Canlı İlerleme veya Birincil Üret Düğmesi */}
          {activeGen ? (
            <div className="ms-progress-card">
              <div className="ms-progress-head">
                <div className="ms-progress-titles">
                  <strong>{activeGen.stageLabel || 'Üretiliyor…'}</strong>
                  <span>
                    {activeGen.step !== null && activeGen.totalSteps !== null
                      ? `Adım ${activeGen.step} / ${activeGen.totalSteps}`
                      : genPct !== null
                        ? `%${genPct}`
                        : 'Sırada'}
                  </span>
                </div>
                <Button
                  variant="danger"
                  size="sm"
                  leading={<SquareStopIcon size={12} />}
                  busy={busyAction === 'cancel_gen'}
                  onClick={handleCancelGeneration}
                >
                  İptal Et
                </Button>
              </div>
              <div className="sv-colab-bar-track">
                <span className="sv-colab-bar-fill is-ok" style={{ width: `${genPct ?? 12}%` }} />
              </div>
            </div>
          ) : (
            <Button
              variant="primary"
              size="lg"
              block
              leading={<SparklesIcon size={18} />}
              busy={busyAction === 'generate'}
              disabled={!connected || !prompt.trim() || !isReady || busyAction !== null}
              onClick={handleGenerate}
            >
              {kind === 'video' ? 'Video Üret' : 'Görsel Üret'}
            </Button>
          )}

          {/* Üretim Bitince Hemen Altta Önizleme Kartı */}
          {latestOutput ? (
            <button
              type="button"
              className="ms-latest-card"
              onClick={() => setViewerItem(latestOutput)}
            >
              {latestOutput.kind === 'image' && latestOutputUrl ? (
                <img src={latestOutputUrl} alt={latestOutput.prompt} className="ms-latest-img" />
              ) : (
                <div className="ms-latest-video-bar">
                  <PlayIcon size={18} />
                  <span>Yeni video hazır · oynatmak için dokun</span>
                </div>
              )}
              <div className="ms-latest-meta">
                <strong>{latestOutput.prompt}</strong>
                <span>{presetShortTitle(latestOutput.presetId, presets)}</span>
              </div>
            </button>
          ) : null}
        </div>
      ) : null}

      {/* GALERİ SEKMESİ */}
      {tab === 'gallery' ? (
        <div className="ms-gallery-wrap">
          {galleryGroups.length === 0 ? (
            <EmptyState icon={<SparklesIcon size={30} />} title="Henüz üretim yok">
              Ürettiğin görsel ve videolar gün gün burada sıralanır.
            </EmptyState>
          ) : (
            galleryGroups.map((group) => (
              <div key={group.key} className="ms-gallery-group">
                <h4 className="ms-gallery-day">{group.label}</h4>
                <div className="ms-gallery-grid">
                  {group.items.map((item) => (
                    <GalleryThumbCard
                      key={item.id}
                      item={item}
                      presetLabel={presetShortTitle(item.presetId, presets)}
                      callRemote={callRemote}
                      onOpen={() => setViewerItem(item)}
                    />
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
      ) : null}

      {/* TAM EKRAN GÖRÜNTÜLEYİCİ ALT SAYFASI */}
      <Sheet
        open={viewerItem !== null}
        onClose={() => setViewerItem(null)}
        size="full"
        title={viewerItem ? presetShortTitle(viewerItem.presetId, presets) : 'Önizleme'}
        subtitle={
          viewerItem
            ? [
                viewerItem.width && viewerItem.height
                  ? `${viewerItem.width}×${viewerItem.height}`
                  : null,
                viewerItem.durationSec ? `${Math.round(viewerItem.durationSec)} sn` : null,
                formatSizeMb(viewerItem.sizeBytes),
              ]
                .filter(Boolean)
                .join(' · ')
            : undefined
        }
      >
        {viewerItem ? (
          <div className="ms-viewer">
            <div className="ms-viewer-stage">
              {viewerError ? (
                <ErrorNote message={viewerError} />
              ) : viewerLoading || !viewerUrl ? (
                <div className="ms-viewer-loading">
                  <span className="spinner" />
                  <span>
                    {viewerProgressPct !== null && viewerProgressPct > 0
                      ? `Yükleniyor… %${viewerProgressPct}`
                      : 'Medya yükleniyor…'}
                  </span>
                </div>
              ) : viewerItem.kind === 'video' ? (
                <video src={viewerUrl} controls playsInline className="ms-viewer-media" />
              ) : (
                <img src={viewerUrl} alt={viewerItem.prompt} className="ms-viewer-media" />
              )}
            </div>

            <p className="ms-viewer-prompt">{viewerItem.prompt}</p>

            <div className="ms-viewer-tags">
              <span className="sv-colab-pill">Adım: {viewerItem.steps}</span>
              <span className="sv-colab-pill">CFG: {viewerItem.cfg}</span>
              <span className="sv-colab-pill">Seed: {viewerItem.seed}</span>
            </div>

            <div className="ms-viewer-actions">
              <Button
                variant="secondary"
                size="sm"
                leading={<CopyIcon size={14} />}
                onClick={() => void handleCopyPrompt(viewerItem.prompt)}
              >
                {copiedPrompt ? 'Kopyalandı' : 'İstemi Kopyala'}
              </Button>
              <Button
                variant="primary"
                size="sm"
                leading={<RotateCcwIcon size={14} />}
                onClick={() => handleReuseItem(viewerItem)}
              >
                Tekrar Üret
              </Button>
              {confirmDeleteItemId === viewerItem.id ? (
                <Button
                  variant="danger"
                  size="sm"
                  busy={busyAction === 'delete_item'}
                  leading={<TrashIcon size={14} />}
                  onClick={() => handleDeleteGalleryItem(viewerItem.id)}
                >
                  Emin misin? Sil
                </Button>
              ) : (
                <Button
                  variant="danger"
                  size="sm"
                  leading={<TrashIcon size={14} />}
                  onClick={() => setConfirmDeleteItemId(viewerItem.id)}
                >
                  Sil
                </Button>
              )}
            </div>
          </div>
        ) : null}
      </Sheet>

      {/* MODELLER & SUNUCU ALT SAYFASI */}
      <Sheet
        open={modelsOpen}
        onClose={() => {
          setModelsOpen(false);
          setConfirmDeletePresetId(null);
        }}
        title="Modeller & Sunucu"
        subtitle={vramSummary ?? statusLabel}
        size="full"
      >
        <div className="sv-colab-stack">
          {/* Hedef Colab Çalışma Alanı */}
          {status && status.workspaces.length > 0 ? (
            <section className="sv-colab-section">
              <span className="sv-colab-section-title">Hedef Colab Makinesi</span>
              <div className="sv-colab-chip-wrap">
                {status.workspaces.map((ws) => {
                  const isSelected = (selectedWorkspace ?? status.workspaceId) === ws.id;
                  return (
                    <Chip
                      key={ws.id}
                      selected={isSelected}
                      onClick={() => {
                        setSelectedWorkspace(ws.id);
                        void fetchStatus(true, ws.id);
                      }}
                    >
                      {ws.label}
                      {ws.gpuShort ? ` · ${ws.gpuShort}` : ''}
                    </Chip>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* Sunucu & Ana Makine AI Kontrolleri */}
          <section className="sv-colab-section">
            <span className="sv-colab-section-title">Sunucu Kontrolü</span>
            <div className="sv-colab-card">
              <div className="ms-server-btn-grid">
                {!isReady ? (
                  <Button
                    variant="primary"
                    size="sm"
                    busy={busyAction === 'bootstrap'}
                    disabled={!connected || busyAction !== null}
                    onClick={handleBootstrap}
                  >
                    ComfyUI Başlat
                  </Button>
                ) : (
                  <Button
                    variant="danger"
                    size="sm"
                    busy={busyAction === 'stop'}
                    disabled={!connected || busyAction !== null}
                    onClick={handleStopServer}
                  >
                    ComfyUI Durdur
                  </Button>
                )}

                <Button
                  variant="secondary"
                  size="sm"
                  busy={busyAction === 'assign_main'}
                  disabled={!connected || busyAction !== null}
                  onClick={handleAssignMain}
                >
                  Ana Makineyi Ata
                </Button>

                {status?.aiRunningOnTarget ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    busy={busyAction === 'ai_pause'}
                    disabled={!connected || busyAction !== null}
                    onClick={() => handleToggleAiOnMain('pause')}
                  >
                    AI Duraklat
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    busy={busyAction === 'ai_resume'}
                    disabled={!connected || busyAction !== null}
                    onClick={() => handleToggleAiOnMain('resume')}
                  >
                    AI Devam Et
                  </Button>
                )}
              </div>
            </div>
          </section>

          {/* Aktif Model İndirme Çubuğu */}
          {activeDl ? (
            <div className="ms-progress-card">
              <div className="ms-progress-head">
                <div className="ms-progress-titles">
                  <strong>{activeDl.label}</strong>
                  <span>{activeDl.currentFile || 'İndiriliyor…'}</span>
                </div>
                {activeDl.progressPct !== null ? (
                  <span className="sv-colab-pill">%{Math.round(activeDl.progressPct)}</span>
                ) : null}
              </div>
              <div className="sv-colab-bar-track">
                <span
                  className="sv-colab-bar-fill is-ok"
                  style={{ width: `${activeDl.progressPct ?? 15}%` }}
                />
              </div>
            </div>
          ) : null}

          {/* Tüm 9 Hazır Model */}
          <section className="sv-colab-section">
            <span className="sv-colab-section-title">Hazır Modeller ({presets.length})</span>
            <div className="ms-model-list">
              {presets.map((preset) => {
                const installed = installedPresets.includes(preset.id);
                const confirmingDel = confirmDeletePresetId === preset.id;
                return (
                  <article key={preset.id} className="ms-model-row">
                    <div className="ms-model-main">
                      <div className="ms-model-title-line">
                        <strong>{preset.shortLabel ?? preset.name}</strong>
                        {installed ? (
                          <span className="sv-colab-pill is-role-ai">Kurulu</span>
                        ) : null}
                      </div>
                      <span className="ms-model-desc">{preset.description}</span>
                      <span className="ms-model-specs">
                        {preset.totalSizeGb} GB · min {preset.minVramGb} GB VRAM ·{' '}
                        {preset.precision}
                      </span>
                    </div>

                    <div className="ms-model-act">
                      {installed ? (
                        confirmingDel ? (
                          <Button
                            variant="danger"
                            size="sm"
                            busy={busyAction === `rm:${preset.id}`}
                            disabled={busyAction !== null}
                            onClick={() => handleDeletePreset(preset.id)}
                          >
                            Sil?
                          </Button>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busyAction !== null}
                            onClick={() => setConfirmDeletePresetId(preset.id)}
                          >
                            Sil
                          </Button>
                        )
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          leading={<DownloadIcon size={14} />}
                          busy={busyAction === `dl:${preset.id}`}
                          disabled={!connected || busyAction !== null || dlActive}
                          onClick={() => handleDownloadPreset(preset.id, preset.supportsFastLora)}
                        >
                          İndir
                        </Button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        </div>
      </Sheet>
    </div>
  );
}
