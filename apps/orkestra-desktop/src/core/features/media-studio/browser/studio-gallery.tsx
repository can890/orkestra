import { Film, Image as ImageIcon, Loader2, Play, Sparkles, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  MediaStudioGalleryItemDto,
  MediaStudioGenerationJobDto,
} from '@core/features/media-studio/api/model';
import { cn } from '@core/primitives/styling/browser/cn';
import {
  clampPct,
  formatDuration,
  formatSeconds,
  type GalleryDayGroup,
  isVideoMode,
  PROMPT_SUGGESTIONS,
  type StudioKind,
} from './studio-helpers';
import { useMediaStreamUrl } from './use-media-stream-url';

const GRID_CLASS = 'grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-2';

// ── Galeri karesi ───────────────────────────────────────────────────────────

function GalleryTile({ item, onOpen }: { item: MediaStudioGalleryItemDto; onOpen: () => void }) {
  const { url, loading } = useMediaStreamUrl(item.filePath);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const isVideo = item.kind === 'video';

  return (
    <button
      type="button"
      onClick={onOpen}
      onMouseEnter={() => {
        if (isVideo) void videoRef.current?.play().catch(() => undefined);
      }}
      onMouseLeave={() => {
        const video = videoRef.current;
        if (video) {
          video.pause();
          video.currentTime = 0;
        }
      }}
      className="group relative aspect-square overflow-hidden rounded-xl bg-background-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-border-primary"
      title={item.prompt}
    >
      {url ? (
        isVideo ? (
          <video
            ref={videoRef}
            src={url}
            muted
            loop
            playsInline
            preload="metadata"
            className="size-full object-cover"
          />
        ) : (
          <img
            src={url}
            alt={item.prompt}
            loading="lazy"
            draggable={false}
            className="size-full object-cover transition-transform duration-500 group-hover:scale-[1.02]"
          />
        )
      ) : (
        <span className="flex size-full items-center justify-center text-foreground-passive">
          {loading ? (
            <Loader2 className="size-4 animate-spin" />
          ) : isVideo ? (
            <Film className="size-5" />
          ) : (
            <ImageIcon className="size-5" />
          )}
        </span>
      )}

      {isVideo ? (
        <span className="absolute top-2 left-2 inline-flex items-center gap-1 rounded-md bg-black/55 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm">
          <Play className="size-2.5 fill-current" />
          {item.durationSec ? formatSeconds(item.durationSec) : 'Video'}
        </span>
      ) : null}

      <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/30 to-transparent px-2.5 pt-8 pb-2 opacity-0 transition-opacity duration-200 group-hover:opacity-100">
        <span className="line-clamp-2 text-[11px] leading-snug text-white/95">{item.prompt}</span>
      </span>
    </button>
  );
}

// ── Üretim sürerken görünen kare ────────────────────────────────────────────

function PendingTile({
  job,
  onCancel,
  cancelling,
}: {
  job: MediaStudioGenerationJobDto;
  onCancel: () => void;
  cancelling: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const pct = clampPct(job.progressPct);
  const video = isVideoMode(job.mode);
  const elapsed = formatDuration(now - job.startedAt);

  return (
    <div className="group relative aspect-square overflow-hidden rounded-xl border border-border bg-background-1">
      <div className="absolute inset-0 animate-pulse bg-gradient-to-br from-transparent via-foreground/[0.05] to-transparent" />

      <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 px-4 pb-8">
        {pct !== null ? (
          <span className="text-2xl font-medium text-foreground tabular-nums">%{pct}</span>
        ) : (
          <Loader2 className="size-5 animate-spin text-foreground-muted" />
        )}
        <span className="max-w-full truncate text-[11px] text-foreground-muted">
          {job.stageLabel || (video ? 'Video üretiliyor…' : 'Görsel üretiliyor…')}
        </span>
      </div>

      <div className="absolute inset-x-0 bottom-0 space-y-1.5 px-3 pb-2.5">
        <div className="h-0.5 overflow-hidden rounded-full bg-foreground/[0.08]">
          <div
            className={cn(
              'h-full rounded-full bg-foreground transition-[width] duration-500',
              pct === null && 'w-1/3 animate-pulse'
            )}
            style={pct !== null ? { width: `${Math.max(3, pct)}%` } : undefined}
          />
        </div>
        <div className="flex items-center justify-between gap-2 text-[10px] text-foreground-passive tabular-nums">
          <span>
            {job.step !== null && job.totalSteps !== null
              ? `Adım ${job.step}/${job.totalSteps}`
              : video
                ? 'Video'
                : 'Görsel'}
          </span>
          <span>{elapsed}</span>
        </div>
      </div>

      <button
        type="button"
        onClick={onCancel}
        disabled={cancelling}
        title="Üretimi durdur"
        aria-label="Üretimi durdur"
        className="absolute top-2 right-2 flex size-6 items-center justify-center rounded-md bg-background/80 text-foreground-muted opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

// ── Boş durum ───────────────────────────────────────────────────────────────

function EmptyState({
  onUseSuggestion,
}: {
  onUseSuggestion: (kind: StudioKind, prompt: string) => void;
}) {
  return (
    <div className="flex min-h-full flex-col items-center justify-center px-6 pb-48 text-center">
      <div className="mb-4 flex size-11 items-center justify-center rounded-xl border border-border bg-background-1">
        <Sparkles className="size-5 text-foreground-muted" />
      </div>
      <h2 className="text-lg font-semibold text-foreground">Ne üretmek istersin?</h2>
      <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-foreground-muted">
        Aşağıya yaz; görseli FLUX.2, videoyu Wan 2.2 üretir. Hepsi kendi Colab makinende çalışır,
        çıktılar burada birikir.
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-1.5">
        {PROMPT_SUGGESTIONS.map((item) => (
          <button
            key={item.label}
            type="button"
            onClick={() => onUseSuggestion(item.kind, item.prompt)}
            className="inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-1.5 text-xs text-foreground-muted transition-colors hover:border-border-1 hover:bg-foreground/[0.04] hover:text-foreground"
          >
            {item.kind === 'video' ? (
              <Film className="size-3.5" />
            ) : (
              <ImageIcon className="size-3.5" />
            )}
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// ── Galeri akışı ────────────────────────────────────────────────────────────

export interface StudioGalleryProps {
  groups: GalleryDayGroup[];
  totalCount: number;
  filterLabel: string | null;
  activeJob: MediaStudioGenerationJobDto | null;
  cancelling: boolean;
  onOpenItem: (id: string) => void;
  onCancel: () => void;
  onUseSuggestion: (kind: StudioKind, prompt: string) => void;
}

export function StudioGallery({
  groups,
  totalCount,
  filterLabel,
  activeJob,
  cancelling,
  onOpenItem,
  onCancel,
  onUseSuggestion,
}: StudioGalleryProps) {
  if (!activeJob && totalCount === 0) {
    return <EmptyState onUseSuggestion={onUseSuggestion} />;
  }

  const pending = activeJob ? (
    <PendingTile
      key={activeJob.jobId}
      job={activeJob}
      onCancel={onCancel}
      cancelling={cancelling}
    />
  ) : null;

  const firstIsToday = groups[0]?.label === 'Bugün';

  return (
    <div className="mx-auto w-full max-w-[1400px] space-y-6 px-5 pt-4 pb-56">
      {pending && !firstIsToday ? (
        <section className="space-y-2">
          <h3 className="px-0.5 text-xs font-medium text-foreground-passive">Bugün</h3>
          <div className={GRID_CLASS}>{pending}</div>
        </section>
      ) : null}

      {groups.length === 0 && filterLabel ? (
        <p className="py-16 text-center text-[13px] text-foreground-muted">
          Henüz hiç {filterLabel} yok.
        </p>
      ) : null}

      {groups.map((group, index) => (
        <section key={group.key} className="space-y-2">
          <h3 className="px-0.5 text-xs font-medium text-foreground-passive">{group.label}</h3>
          <div className={GRID_CLASS}>
            {index === 0 && firstIsToday ? pending : null}
            {group.items.map((item) => (
              <GalleryTile key={item.id} item={item} onOpen={() => onOpenItem(item.id)} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
