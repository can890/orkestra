import { Button, toast } from '@orkestra/ui/react/primitives';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  RotateCcw,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import type { MediaStudioGalleryItemDto } from '@core/features/media-studio/api/model';
import {
  dayLabel,
  formatBytes,
  formatSeconds,
  modeDisplayLabel,
  presetDisplay,
} from './studio-helpers';
import { useMediaStreamUrl } from './use-media-stream-url';

export interface StudioViewerProps {
  item: MediaStudioGalleryItemDto;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onToVideo: (item: MediaStudioGalleryItemDto) => void;
  onToEdit: (item: MediaStudioGalleryItemDto) => void;
  onReuse: (item: MediaStudioGalleryItemDto) => void;
  onReveal: (filePath: string) => void;
  onDelete: (id: string) => void;
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 text-xs">
      <span className="shrink-0 text-foreground-passive">{label}</span>
      <span className="min-w-0 truncate text-right text-foreground tabular-nums">{children}</span>
    </div>
  );
}

export function StudioViewer({
  item,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  onClose,
  onToVideo,
  onToEdit,
  onReuse,
  onReveal,
  onDelete,
}: StudioViewerProps) {
  const { url, loading, error } = useMediaStreamUrl(item.filePath);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const isVideo = item.kind === 'video';

  useEffect(() => {
    setConfirmDelete(false);
  }, [item.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowLeft' && hasPrev) {
        event.preventDefault();
        onPrev();
      } else if (event.key === 'ArrowRight' && hasNext) {
        event.preventDefault();
        onNext();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasNext, hasPrev, onClose, onNext, onPrev]);

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(item.prompt);
      toast.success('İstem kopyalandı');
    } catch {
      toast.error('İstem kopyalanamadı');
    }
  };

  const navButton =
    'absolute top-1/2 z-10 flex size-9 -translate-y-1/2 items-center justify-center rounded-full bg-background/70 text-foreground shadow-sm backdrop-blur-sm transition-opacity hover:bg-background disabled:pointer-events-none disabled:opacity-0';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Çıktı ayrıntısı"
      className="absolute inset-0 z-30 flex bg-background"
    >
      {/* Medya alanı */}
      <div className="relative flex min-w-0 flex-1 items-center justify-center bg-background-1 p-6">
        <button
          type="button"
          onClick={onPrev}
          disabled={!hasPrev}
          aria-label="Önceki"
          className={`${navButton} left-4`}
        >
          <ChevronLeft className="size-4" />
        </button>
        <button
          type="button"
          onClick={onNext}
          disabled={!hasNext}
          aria-label="Sonraki"
          className={`${navButton} right-4`}
        >
          <ChevronRight className="size-4" />
        </button>

        {url ? (
          isVideo ? (
            <video
              key={url}
              src={url}
              controls
              autoPlay
              loop
              playsInline
              className="max-h-full max-w-full rounded-lg bg-black object-contain shadow-lg"
            />
          ) : (
            <img
              src={url}
              alt={item.prompt}
              draggable={false}
              className="max-h-full max-w-full rounded-lg object-contain shadow-lg"
            />
          )
        ) : (
          <div className="flex flex-col items-center gap-2 text-xs text-foreground-muted">
            {loading ? (
              <Loader2 className="size-5 animate-spin" />
            ) : (
              <>
                <ImageIcon className="size-5" />
                <span>{error || 'Dosya açılamadı.'}</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Bilgi ve eylemler */}
      <aside className="flex w-[320px] shrink-0 flex-col border-l border-border">
        <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
          <span className="text-xs text-foreground-passive">
            {dayLabel(item.createdAt)} ·{' '}
            {new Date(item.createdAt).toLocaleTimeString('tr-TR', {
              hour: '2-digit',
              minute: '2-digit',
            })}
          </span>
          <Button
            size="xs"
            variant="ghost"
            icon
            onClick={onClose}
            aria-label="Kapat"
            title="Kapat (Esc)"
          >
            <X className="size-4" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 pb-4">
          <div className="space-y-2">
            <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-foreground">
              {item.prompt}
            </p>
            <button
              type="button"
              onClick={() => void copyPrompt()}
              className="inline-flex items-center gap-1.5 text-xs text-foreground-muted hover:text-foreground"
            >
              <Copy className="size-3.5" />
              İstemi kopyala
            </button>
          </div>

          <div className="space-y-1.5">
            {isVideo ? null : (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  className="w-full justify-start"
                  onClick={() => onToVideo(item)}
                >
                  <Film className="size-3.5" />
                  <span>Videoya dönüştür</span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  className="w-full justify-start"
                  onClick={() => onToEdit(item)}
                >
                  <Wand2 className="size-3.5" />
                  <span>Bu görseli düzenle</span>
                </Button>
              </>
            )}
            <Button
              variant="secondary"
              size="sm"
              className="w-full justify-start"
              onClick={() => onReuse(item)}
            >
              <RotateCcw className="size-3.5" />
              <span>Aynı ayarlarla yeniden üret</span>
            </Button>
          </div>

          <div className="divide-y divide-border/60 border-y border-border/60">
            <DetailRow label="Tür">{modeDisplayLabel(item.mode)}</DetailRow>
            <DetailRow label="Model">{presetDisplay(item.presetId).title}</DetailRow>
            {item.width && item.height ? (
              <DetailRow label="Boyut">
                {item.width} × {item.height}
              </DetailRow>
            ) : null}
            {isVideo && item.durationSec !== null ? (
              <DetailRow label="Süre">
                {formatSeconds(item.durationSec)}
                {item.fps ? ` · ${Math.round(item.fps)} kare/sn` : ''}
              </DetailRow>
            ) : null}
            <DetailRow label="Adım">
              {item.steps}
              {item.useFastLora ? ' · hızlı mod' : ''}
            </DetailRow>
            <DetailRow label="İsteme bağlılık">{item.cfg}</DetailRow>
            <DetailRow label="Tohum">{item.seed}</DetailRow>
            <DetailRow label="Dosya">{formatBytes(item.sizeBytes)}</DetailRow>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2.5">
          <Button size="xs" variant="ghost" onClick={() => onReveal(item.filePath)}>
            <FolderOpen className="size-3.5" />
            <span>Finder'da göster</span>
          </Button>
          {confirmDelete ? (
            <div className="flex items-center gap-1">
              <Button size="xs" variant="ghost" onClick={() => setConfirmDelete(false)}>
                Vazgeç
              </Button>
              <Button size="xs" variant="destructive" onClick={() => onDelete(item.id)}>
                Sil
              </Button>
            </div>
          ) : (
            <Button
              size="xs"
              variant="ghost"
              tone="destructive"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 className="size-3.5" />
              <span>Sil</span>
            </Button>
          )}
        </div>
      </aside>
    </div>
  );
}
