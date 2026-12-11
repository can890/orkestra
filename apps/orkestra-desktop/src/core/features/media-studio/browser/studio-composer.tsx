import { Button, Popover, Switch } from '@orkestra/ui/react/primitives';
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  Clock,
  Dices,
  Download,
  Film,
  Image as ImageIcon,
  Loader2,
  Plus,
  Power,
  SlidersHorizontal,
  Square,
  X,
  Zap,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import type {
  MediaStudioCatalogDto,
  MediaStudioPresetIdDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';
import { cn } from '@core/primitives/styling/browser/cn';
import {
  actualDurationSec,
  assessPresetReadiness,
  clampPct,
  effectiveCfg,
  effectiveSteps,
  fileBaseName,
  findPreset,
  formatGb,
  formatSeconds,
  IMAGE_ASPECTS,
  isDownloadActive,
  isEngineReady,
  isGenerationActive,
  MAX_LORAS,
  MAX_REFERENCE_IMAGES,
  type ModelSwapPlan,
  planModelSwap,
  presetDisplay,
  presetTitles,
  randomSeed,
  resolveDimensions,
  resolveMode,
  resolvePresetId,
  type AspectOption,
  type StudioDraft,
  type StudioKind,
  VIDEO_ASPECTS,
  VIDEO_DURATIONS,
  VIDEO_FPS_OPTIONS,
  VIDEO_TIERS,
  videoTierInfo,
  type VideoTier,
} from './studio-helpers';
import { useMediaStreamUrl } from './use-media-stream-url';

export type ImageSlot = 'reference' | 'start' | 'end';

export interface StudioComposerProps {
  catalog: MediaStudioCatalogDto | null;
  status: MediaStudioStatusDto | null;
  draft: StudioDraft;
  busyAction: string | null;
  promptRef: React.RefObject<HTMLTextAreaElement | null>;
  onUpdateDraft: (patch: Partial<StudioDraft>) => void;
  onChangeKind: (kind: StudioKind) => void;
  onChangeVideoTier: (tier: VideoTier) => void;
  onPickImage: (slot: ImageSlot, index?: number) => void;
  onRemoveImage: (slot: ImageSlot, index?: number) => void;
  onGenerate: () => void;
  onCancel: () => void;
  onBootstrap: () => void;
  onDownloadPreset: (presetId: MediaStudioPresetIdDto, includeFastLora: boolean) => void;
  /** Ana makineyi Medya Stüdyosu'na atar (sohbet modeli silinir). */
  onAssignMain: () => void;
  onOpenModels: () => void;
  /** Önce `remove` modellerini siler, sonra `target` modelini indirir. */
  onSwapModel: (target: MediaStudioPresetIdDto, remove: MediaStudioPresetIdDto[]) => void;
}

// ── Küçük yapı taşları ──────────────────────────────────────────────────────

const pillClass =
  'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs text-foreground-muted outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-border-primary disabled:pointer-events-none disabled:opacity-45 data-[popup-open]:bg-foreground/[0.06] data-[popup-open]:text-foreground';

function MenuRow({
  selected,
  title,
  subtitle,
  trailing,
  onClick,
  disabled,
}: {
  selected: boolean;
  title: string;
  subtitle?: string;
  trailing?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors disabled:opacity-50',
        selected ? 'bg-foreground/[0.06]' : 'hover:bg-foreground/[0.04]'
      )}
    >
      <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
        {selected ? <Check className="size-3.5 text-foreground" /> : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-2">
          <span className="truncate text-[13px] font-medium text-foreground">{title}</span>
          {trailing ? <span className="shrink-0">{trailing}</span> : null}
        </span>
        {subtitle ? (
          <span className="mt-0.5 block text-xs leading-snug text-foreground-muted">
            {subtitle}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function InstallHint({ installed, sizeGb }: { installed: boolean; sizeGb: number | null }) {
  if (installed) {
    return <span className="text-[11px] text-foreground-success">Hazır</span>;
  }
  return (
    <span className="text-[11px] text-foreground-passive">
      {sizeGb !== null ? `İndirilecek · ${formatGb(sizeGb)}` : 'İndirilecek'}
    </span>
  );
}

function AspectGlyph({ option, active }: { option: AspectOption; active: boolean }) {
  const max = 18;
  const scale = max / Math.max(option.ratioW, option.ratioH);
  return (
    <span className="flex size-5 items-center justify-center">
      <span
        className={cn(
          'block rounded-[3px] border-[1.5px]',
          active ? 'border-foreground' : 'border-foreground-muted'
        )}
        style={{
          width: Math.round(option.ratioW * scale),
          height: Math.round(option.ratioH * scale),
        }}
      />
    </span>
  );
}

function AttachmentThumb({
  filePath,
  caption,
  onRemove,
  onReplace,
}: {
  filePath: string;
  caption?: string;
  onRemove: () => void;
  onReplace: () => void;
}) {
  const { url, loading } = useMediaStreamUrl(filePath);
  return (
    <div className="group relative flex shrink-0 flex-col items-center gap-1">
      <button
        type="button"
        onClick={onReplace}
        title={`${fileBaseName(filePath)} — değiştirmek için tıkla`}
        className="block size-14 overflow-hidden rounded-[10px] border border-border bg-background-2 outline-none focus-visible:ring-2 focus-visible:ring-border-primary"
      >
        {url ? (
          <img src={url} alt={fileBaseName(filePath)} className="size-full object-cover" />
        ) : (
          <span className="flex size-full items-center justify-center text-foreground-passive">
            {loading ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <ImageIcon className="size-4" />
            )}
          </span>
        )}
      </button>
      {caption ? (
        <span className="text-[10px] leading-none text-foreground-muted">{caption}</span>
      ) : null}
      <button
        type="button"
        onClick={onRemove}
        aria-label="Görseli kaldır"
        className="absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full bg-background text-foreground opacity-0 shadow-[0_0_0_1px_var(--color-border)] transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
      >
        <X className="size-2.5" />
      </button>
    </div>
  );
}

function EmptySlot({ caption, onClick }: { caption: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex shrink-0 flex-col items-center gap-1 outline-none"
    >
      <span className="flex size-14 items-center justify-center rounded-[10px] border border-dashed border-border text-foreground-passive transition-colors hover:border-border-1 hover:text-foreground">
        <Plus className="size-4" />
      </span>
      <span className="text-[10px] leading-none text-foreground-passive">{caption}</span>
    </button>
  );
}

function SwapConfirm({
  plan,
  sizeGb,
  blockedReason,
  onCancel,
  onConfirm,
}: {
  plan: ModelSwapPlan;
  sizeGb: number | null;
  blockedReason: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!plan.download) return null;
  const newName = presetDisplay(plan.download).title;
  const size = sizeGb !== null ? ` (${formatGb(sizeGb)})` : '';
  return (
    <div className="mx-1 mt-0.5 mb-1.5 rounded-lg border border-border bg-background px-3 py-2.5">
      <p className="text-xs leading-snug text-foreground">
        {plan.remove.length > 0 ? (
          <>
            Önce <span className="font-medium">{presetTitles(plan.remove)}</span> diskten silinecek,
            sonra <span className="font-medium">{newName}</span> indirilecek{size}.
          </>
        ) : (
          <>
            <span className="font-medium">{newName}</span> Colab makinesine indirilecek{size}.
          </>
        )}
      </p>
      {blockedReason ? (
        <p className="mt-1 text-[11px] leading-snug text-foreground-warning">{blockedReason}</p>
      ) : null}
      <div className="mt-2 flex justify-end gap-1.5">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          Vazgeç
        </Button>
        <Button size="xs" variant="primary" disabled={Boolean(blockedReason)} onClick={onConfirm}>
          {plan.remove.length > 0 ? 'Değiştir' : 'İndir'}
        </Button>
      </div>
    </div>
  );
}

// ── Üst bilgi bandı ─────────────────────────────────────────────────────────

type NoticeTone = 'neutral' | 'info' | 'warning' | 'error';

interface ComposerNotice {
  key: string;
  tone: NoticeTone;
  icon: ReactNode;
  text: ReactNode;
  progressPct?: number | null;
  action?: {
    label: string;
    icon?: ReactNode;
    onClick: () => void;
    disabled?: boolean;
  };
}

const noticeToneClass: Record<NoticeTone, string> = {
  neutral: 'border-border bg-background-secondary text-foreground-muted',
  info: 'border-border-info bg-background-info text-foreground-info',
  warning: 'border-border-warning bg-background-warning text-foreground-warning',
  error: 'border-border-destructive bg-background-destructive text-foreground-destructive',
};

function NoticeBand({ notice }: { notice: ComposerNotice }) {
  const pct = clampPct(notice.progressPct);
  return (
    <div
      className={cn(
        'relative overflow-hidden rounded-t-2xl border border-b-0 px-3.5 py-2 text-xs',
        noticeToneClass[notice.tone]
      )}
    >
      <div className="flex items-center gap-2">
        <span className="flex shrink-0 items-center">{notice.icon}</span>
        <span className="min-w-0 flex-1 leading-snug">{notice.text}</span>
        {notice.action ? (
          <Button
            size="xs"
            variant="secondary"
            disabled={notice.action.disabled}
            onClick={notice.action.onClick}
            className="shrink-0"
          >
            {notice.action.icon}
            <span>{notice.action.label}</span>
          </Button>
        ) : null}
      </div>
      {notice.progressPct !== undefined ? (
        <div className="absolute inset-x-0 bottom-0 h-0.5 bg-current/10">
          <div
            className={cn(
              'h-full bg-current transition-[width] duration-500',
              pct === null && 'w-1/3 animate-pulse'
            )}
            style={pct !== null ? { width: `${pct}%` } : undefined}
          />
        </div>
      ) : null}
    </div>
  );
}

// ── Ana bileşen ─────────────────────────────────────────────────────────────

export function StudioComposer({
  catalog,
  status,
  draft,
  busyAction,
  promptRef,
  onUpdateDraft,
  onChangeKind,
  onChangeVideoTier,
  onPickImage,
  onRemoveImage,
  onGenerate,
  onCancel,
  onBootstrap,
  onDownloadPreset,
  onAssignMain,
  onOpenModels,
  onSwapModel,
}: StudioComposerProps) {
  const [modelOpen, setModelOpen] = useState(false);
  const [swapKey, setSwapKey] = useState<string | null>(null);
  const [shapeOpen, setShapeOpen] = useState(false);

  const isVideo = draft.kind === 'video';
  const mode = resolveMode(draft);
  const presetId = resolvePresetId(draft);
  const preset = findPreset(catalog, presetId);
  const readiness = assessPresetReadiness(preset, status);
  const engineReady = isEngineReady(status);
  const generating = isGenerationActive(status?.activeGeneration);
  const submitting = busyAction === 'generate';
  const activeDownload = status?.activeDownload ?? null;
  const downloading = isDownloadActive(activeDownload);
  const downloadingThis = downloading && activeDownload?.presetId === presetId;
  const installedSet = new Set(status?.installedPresets ?? []);
  const allPresets = catalog?.presets ?? [];
  const installedList = status?.installedPresets ?? [];
  const currentTier = videoTierInfo(draft.videoTier);
  // Aynı video kademesinin diğer sürümü (yazıdan/görselden) silinmez.
  const keepForCurrent: MediaStudioPresetIdDto[] = isVideo
    ? [currentTier.textPreset, currentTier.imagePreset]
    : [];

  // Bilgi bandından model değiştirme: menüyü açıp ilgili satırın onayını gösterir.
  const openSwapConfirm = (key: string, plan: ModelSwapPlan, apply: () => void) => {
    if (plan.download === null) {
      apply();
      return;
    }
    setSwapKey(key);
    setModelOpen(true);
  };

  // Ana makine sohbete ayrılmışsa stüdyo orada çalışmaz; önce stüdyoya atanmalı.
  const targetIsMain = Boolean(
    status?.workspaces.find((ws) => ws.id === status.workspaceId)?.isMain
  );
  const mainNotMedia = targetIsMain && status?.mainRole !== 'media';
  const hasPrompt = draft.prompt.trim().length > 0;
  const missingImage = mode === 'flux2_edit' && draft.referenceImagePaths.length === 0;
  const canSubmit =
    engineReady &&
    readiness.installed &&
    !generating &&
    !submitting &&
    hasPrompt &&
    !missingImage &&
    !readiness.needsAiPause &&
    !mainNotMedia;

  // Yazı alanını içeriğe göre büyüt
  useEffect(() => {
    const el = promptRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(200, el.scrollHeight)}px`;
  }, [draft.prompt, promptRef]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (canSubmit) onGenerate();
    }
  };

  // ── Bilgi bandı önceliği ──
  const missingPlan =
    preset && !readiness.installed
      ? planModelSwap(allPresets, installedList, preset.id, keepForCurrent)
      : null;

  let notice: ComposerNotice | null = null;
  if (status) {
    if (status.phase === 'bootstrapping' || busyAction === 'bootstrap') {
      notice = {
        key: 'boot',
        tone: 'info',
        icon: <Loader2 className="size-3.5 animate-spin" />,
        text: status.stageLabel || 'Stüdyo hazırlanıyor…',
        progressPct: null,
      };
    } else if (busyAction === 'swap') {
      notice = {
        key: 'swap',
        tone: 'info',
        icon: <Loader2 className="size-3.5 animate-spin" />,
        text: 'Model değiştiriliyor: önce eski model siliniyor, ardından yenisi inecek…',
        progressPct: null,
      };
    } else if (mainNotMedia) {
      notice = {
        key: 'role',
        tone: 'warning',
        icon: <AlertTriangle className="size-3.5" />,
        text: 'Bu makine sohbet yapay zekâsına ayrılmış. Görsel ve video için stüdyoya ata; sohbet modelinin dosyaları silinir.',
        action: {
          label: busyAction === 'assign' ? 'Geçiliyor…' : 'Stüdyoya ata',
          icon: <ImageIcon className="size-3" />,
          disabled: busyAction === 'assign',
          onClick: onAssignMain,
        },
      };
    } else if (!engineReady) {
      notice =
        status.phase === 'error'
          ? {
              key: 'error',
              tone: 'error',
              icon: <AlertTriangle className="size-3.5" />,
              text: status.error ?? 'Stüdyo başlatılamadı.',
              action: {
                label: 'Tekrar dene',
                icon: <Power className="size-3" />,
                onClick: onBootstrap,
              },
            }
          : {
              key: 'stopped',
              tone: 'neutral',
              icon: <Power className="size-3.5" />,
              text: 'Stüdyo kapalı. Üretmek için Colab makinesinde başlat.',
              action: {
                label: 'Başlat',
                icon: <Power className="size-3" />,
                onClick: onBootstrap,
              },
            };
    } else if (preset && !readiness.installed) {
      const name = presetDisplay(preset.id).title;
      notice = downloadingThis
        ? {
            key: 'downloading',
            tone: 'info',
            icon: <Loader2 className="size-3.5 animate-spin" />,
            text: (
              <>
                {name} indiriliyor
                {clampPct(activeDownload?.progressPct) !== null
                  ? ` · %${clampPct(activeDownload?.progressPct)}`
                  : '…'}
              </>
            ),
            progressPct: activeDownload?.progressPct ?? null,
          }
        : readiness.diskWarning
          ? {
              key: 'disk',
              tone: 'error',
              icon: <AlertTriangle className="size-3.5" />,
              text: readiness.diskWarning,
              action: { label: 'Modeller', onClick: onOpenModels },
            }
          : missingPlan && missingPlan.remove.length > 0
            ? {
                key: 'missing-swap',
                tone: 'neutral',
                icon: <Download className="size-3.5" />,
                text: `${name} bu makinede yok. Önce ${presetTitles(missingPlan.remove)} silinip bu model indirilecek (${formatGb(preset.totalSizeGb)}).`,
                action: {
                  label: downloading ? 'Başka indirme sürüyor' : 'Değiştir',
                  icon: <Download className="size-3" />,
                  disabled: downloading || busyAction === 'download' || busyAction === 'swap',
                  onClick: () => onSwapModel(preset.id, missingPlan.remove),
                },
              }
            : {
                key: 'missing',
                tone: 'neutral',
                icon: <Download className="size-3.5" />,
                text: `${name} bu makinede yok. Bir kez indirmen yeterli (${formatGb(preset.totalSizeGb)}).`,
                action: {
                  label: downloading ? 'Başka indirme sürüyor' : 'İndir',
                  icon: <Download className="size-3" />,
                  disabled: downloading || busyAction === 'download' || busyAction === 'swap',
                  onClick: () => onDownloadPreset(preset.id, preset.supportsFastLora),
                },
              };
    } else if (readiness.needsAiPause) {
      notice = {
        key: 'ai',
        tone: 'warning',
        icon: <AlertTriangle className="size-3.5" />,
        text: readiness.vramWarning ?? 'Sohbet modeli ekran kartını kullanıyor.',
        action: {
          label: 'Stüdyoya ata',
          icon: <ImageIcon className="size-3" />,
          disabled: busyAction === 'assign',
          onClick: onAssignMain,
        },
      };
    } else if (readiness.vramWarning) {
      notice = {
        key: 'vram',
        tone: 'warning',
        icon: <AlertTriangle className="size-3.5" />,
        text: readiness.vramWarning,
        ...(isVideo && draft.videoTier === 'full'
          ? {
              action: {
                label: 'Dengeli modele geç',
                onClick: () => {
                  const balanced = videoTierInfo('balanced');
                  const target = draft.startImagePath ? balanced.imagePreset : balanced.textPreset;
                  openSwapConfirm(
                    'balanced',
                    planModelSwap(allPresets, installedList, target, [
                      balanced.textPreset,
                      balanced.imagePreset,
                    ]),
                    () => onChangeVideoTier('balanced')
                  );
                },
              },
            }
          : !isVideo && draft.imagePresetId === 'flux2-dev-bf16'
            ? {
                action: {
                  label: 'FLUX.2 Dev’e geç',
                  onClick: () =>
                    openSwapConfirm(
                      'flux2-dev-fp8',
                      planModelSwap(allPresets, installedList, 'flux2-dev-fp8'),
                      () =>
                        onUpdateDraft({
                          imagePresetId: 'flux2-dev-fp8',
                          stepsOverride: null,
                          cfgOverride: null,
                        })
                    ),
                },
              }
            : {}),
      };
    } else if (draft.useFastLora && preset?.supportsFastLora && !readiness.fastLoraInstalled) {
      notice = {
        key: 'fast',
        tone: 'neutral',
        icon: <Zap className="size-3.5" />,
        text: 'Hızlı mod dosyası yok; indirilene kadar normal hızda üretilir.',
        action: {
          label: 'İndir',
          icon: <Download className="size-3" />,
          disabled: downloading || busyAction === 'download',
          onClick: () => preset && onDownloadPreset(preset.id, true),
        },
      };
    }
  }

  // ── Görsel ekleri ──
  const showAttachments = isVideo
    ? Boolean(draft.startImagePath || draft.endImagePath)
    : draft.referenceImagePaths.length > 0;
  const canAddReference = !isVideo && draft.referenceImagePaths.length < MAX_REFERENCE_IMAGES;
  const allowEndFrame = isVideo && draft.videoTier !== 'fast';

  const handleAttachClick = () => {
    if (!isVideo) {
      if (canAddReference) onPickImage('reference');
      return;
    }
    if (!draft.startImagePath) {
      onPickImage('start');
    } else if (allowEndFrame && !draft.endImagePath) {
      onPickImage('end');
    } else {
      onPickImage('start');
    }
  };

  const attachTitle = isVideo
    ? !draft.startImagePath
      ? 'Başlangıç karesi ekle (görselden video)'
      : allowEndFrame && !draft.endImagePath
        ? 'Bitiş karesi ekle'
        : 'Başlangıç karesini değiştir'
    : canAddReference
      ? 'Düzenlemek için görsel ekle'
      : `En fazla ${MAX_REFERENCE_IMAGES} görsel eklenebilir`;

  const placeholder = isVideo
    ? draft.startImagePath
      ? 'Bu kare nasıl hareketlensin? Kamera, eylem, atmosfer…'
      : 'Nasıl bir video istersin? Sahne, kamera hareketi, ışık…'
    : draft.referenceImagePaths.length > 0
      ? 'Görselde neyi değiştireyim?'
      : 'Ne çizmemi istersin? Sahne, ışık, tarz, ayrıntılar…';

  // ── Seçici etiketleri ──
  const modelLabel = isVideo
    ? videoTierInfo(draft.videoTier).title
    : presetDisplay(draft.imagePresetId).title;
  const aspects = isVideo ? VIDEO_ASPECTS : IMAGE_ASPECTS;
  const aspectId = isVideo ? draft.videoAspect : draft.imageAspect;
  const aspect = aspects.find((item) => item.id === aspectId) ?? aspects[0]!;
  const dims = resolveDimensions(draft);
  const imagePresets = (catalog?.presets ?? []).filter((item) => item.family === 'flux2');
  const presetSize = (id: MediaStudioPresetIdDto) => findPreset(catalog, id)?.totalSizeGb ?? null;
  const machineAvailable = Boolean(
    status && (engineReady || status.workspaceId || status.workspaces.length > 0)
  );
  const swapBlockedReason = !machineAvailable
    ? 'Önce stüdyoyu başlat; model Colab makinesine iner.'
    : generating
      ? 'Üretim sürerken model değiştirilemez.'
      : downloading || busyAction === 'swap'
        ? 'Süren indirme bitince değiştirebilirsin.'
        : null;

  // Kurulu modele geçiş anında olur; kurulu değilse önce onay istenir.
  const chooseModel = (key: string, plan: ModelSwapPlan, apply: () => void) => {
    if (plan.download === null) {
      apply();
      setSwapKey(null);
      setModelOpen(false);
      return;
    }
    setSwapKey((prev) => (prev === key ? null : key));
  };

  const confirmSwap = (plan: ModelSwapPlan, apply: () => void) => {
    if (!plan.download || swapBlockedReason) return;
    apply();
    onSwapModel(plan.download, plan.remove);
    setSwapKey(null);
    setModelOpen(false);
  };

  const steps = effectiveSteps(draft, preset);
  const cfg = effectiveCfg(draft, preset);
  const installedLoras = status?.installedCustomLoras ?? [];
  const advancedChanged =
    draft.stepsOverride !== null ||
    draft.cfgOverride !== null ||
    draft.seed !== null ||
    draft.negativePrompt.trim().length > 0 ||
    draft.loras.length > 0;

  const toggleLora = (name: string) => {
    if (draft.loras.some((item) => item.name === name)) {
      onUpdateDraft({ loras: draft.loras.filter((item) => item.name !== name) });
    } else if (draft.loras.length < MAX_LORAS) {
      onUpdateDraft({ loras: [...draft.loras, { name, strength: 0.8 }] });
    }
  };

  const busySend = generating || submitting;

  return (
    <div className="w-full">
      {notice ? <NoticeBand notice={notice} /> : null}

      <div
        className={cn(
          'flex flex-col border border-border bg-background-1 shadow-[0_2px_10px_rgba(0,0,0,0.06)] transition-colors focus-within:border-border-1 hover:border-border-1',
          notice ? 'rounded-b-2xl' : 'rounded-2xl'
        )}
      >
        {/* Eklenen görseller */}
        {showAttachments ? (
          <div className="flex flex-wrap items-start gap-2.5 px-3 pt-3">
            {isVideo ? (
              <>
                {draft.startImagePath ? (
                  <AttachmentThumb
                    filePath={draft.startImagePath}
                    caption="İlk kare"
                    onReplace={() => onPickImage('start')}
                    onRemove={() => onRemoveImage('start')}
                  />
                ) : null}
                {allowEndFrame ? (
                  draft.endImagePath ? (
                    <AttachmentThumb
                      filePath={draft.endImagePath}
                      caption="Son kare"
                      onReplace={() => onPickImage('end')}
                      onRemove={() => onRemoveImage('end')}
                    />
                  ) : (
                    <EmptySlot caption="Son kare" onClick={() => onPickImage('end')} />
                  )
                ) : null}
              </>
            ) : (
              <>
                {draft.referenceImagePaths.map((path, index) => (
                  <AttachmentThumb
                    key={`${path}-${index}`}
                    filePath={path}
                    onReplace={() => onPickImage('reference', index)}
                    onRemove={() => onRemoveImage('reference', index)}
                  />
                ))}
              </>
            )}
          </div>
        ) : null}

        {/* Yazı satırı */}
        <div className="flex items-end gap-1.5 px-2 pt-2 pb-1">
          <button
            type="button"
            onClick={handleAttachClick}
            disabled={!isVideo && !canAddReference}
            title={attachTitle}
            aria-label={attachTitle}
            className="mb-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg text-foreground-muted transition-colors hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-45"
          >
            <Plus className="size-[18px]" />
          </button>
          <textarea
            ref={promptRef}
            rows={1}
            value={draft.prompt}
            onChange={(event) => onUpdateDraft({ prompt: event.target.value })}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            aria-label="İstem"
            className="max-h-[200px] min-h-[36px] flex-1 resize-none self-center bg-transparent py-2 text-sm leading-relaxed text-foreground outline-none placeholder:text-foreground-passive"
          />
        </div>

        {/* Alt seçici çubuğu */}
        <div className="flex items-center gap-1 px-2 pb-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5">
            {/* Görsel / Video */}
            <div className="mr-1 inline-flex shrink-0 rounded-lg bg-foreground/[0.06] p-0.5">
              {(
                [
                  { kind: 'image', label: 'Görsel', Icon: ImageIcon },
                  { kind: 'video', label: 'Video', Icon: Film },
                ] as const
              ).map(({ kind, label, Icon }) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => onChangeKind(kind)}
                  aria-pressed={draft.kind === kind}
                  className={cn(
                    'inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors',
                    draft.kind === kind
                      ? 'bg-background text-foreground shadow-xs'
                      : 'text-foreground-muted hover:text-foreground'
                  )}
                >
                  <Icon className="size-3.5" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {/* Model */}
            <Popover.Root
              open={modelOpen}
              onOpenChange={(open) => {
                setModelOpen(open);
                if (!open) setSwapKey(null);
              }}
            >
              <Popover.Trigger
                render={
                  <button type="button" className={pillClass} title="Model seç">
                    <span className="max-w-[160px] truncate">{modelLabel}</span>
                    <ChevronDown className="size-3 opacity-60" />
                  </button>
                }
              />
              <Popover.Content side="top" align="start" className="w-80 p-1.5">
                <div className="px-2.5 pt-1 pb-1.5 text-[11px] font-medium text-foreground-passive">
                  {isVideo ? 'Video modeli' : 'Görsel modeli'}
                </div>
                {isVideo
                  ? VIDEO_TIERS.map((tier) => {
                      const target =
                        tier.tier !== 'fast' && draft.startImagePath
                          ? tier.imagePreset
                          : tier.textPreset;
                      const plan = planModelSwap(allPresets, installedList, target, [
                        tier.textPreset,
                        tier.imagePreset,
                      ]);
                      const apply = () => onChangeVideoTier(tier.tier);
                      return (
                        <div key={tier.tier}>
                          <MenuRow
                            selected={draft.videoTier === tier.tier}
                            title={tier.title}
                            subtitle={tier.subtitle}
                            trailing={
                              <InstallHint
                                installed={installedSet.has(target)}
                                sizeGb={presetSize(target)}
                              />
                            }
                            onClick={() => chooseModel(tier.tier, plan, apply)}
                          />
                          {swapKey === tier.tier && plan.download ? (
                            <SwapConfirm
                              plan={plan}
                              sizeGb={presetSize(plan.download)}
                              blockedReason={swapBlockedReason}
                              onCancel={() => setSwapKey(null)}
                              onConfirm={() => confirmSwap(plan, apply)}
                            />
                          ) : null}
                        </div>
                      );
                    })
                  : imagePresets.map((item) => {
                      const display = presetDisplay(item.id);
                      const plan = planModelSwap(allPresets, installedList, item.id);
                      const apply = () =>
                        onUpdateDraft({
                          imagePresetId: item.id,
                          stepsOverride: null,
                          cfgOverride: null,
                        });
                      return (
                        <div key={item.id}>
                          <MenuRow
                            selected={draft.imagePresetId === item.id}
                            title={display.title}
                            subtitle={display.subtitle}
                            trailing={
                              <InstallHint
                                installed={installedSet.has(item.id)}
                                sizeGb={item.totalSizeGb}
                              />
                            }
                            onClick={() => chooseModel(item.id, plan, apply)}
                          />
                          {swapKey === item.id && plan.download ? (
                            <SwapConfirm
                              plan={plan}
                              sizeGb={item.totalSizeGb}
                              blockedReason={swapBlockedReason}
                              onCancel={() => setSwapKey(null)}
                              onConfirm={() => confirmSwap(plan, apply)}
                            />
                          ) : null}
                        </div>
                      );
                    })}
                <div className="mt-1 border-t border-border pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setModelOpen(false);
                      onOpenModels();
                    }}
                    className="w-full rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground-muted hover:bg-foreground/[0.04] hover:text-foreground"
                  >
                    Modelleri yönet…
                  </button>
                </div>
              </Popover.Content>
            </Popover.Root>

            {/* En-boy ve kalite */}
            <Popover.Root open={shapeOpen} onOpenChange={setShapeOpen}>
              <Popover.Trigger
                render={
                  <button type="button" className={pillClass} title="Boyut">
                    <AspectGlyph option={aspect} active={false} />
                    <span>{aspect.hint}</span>
                    {isVideo ? (
                      <span className="text-foreground-passive">{draft.videoQuality}</span>
                    ) : null}
                  </button>
                }
              />
              <Popover.Content side="top" align="start" className="w-64 p-2">
                <div className="px-1 pb-1.5 text-[11px] font-medium text-foreground-passive">
                  En-boy oranı
                </div>
                <div className={cn('grid gap-1', isVideo ? 'grid-cols-3' : 'grid-cols-5')}>
                  {aspects.map((option) => {
                    const active = option.id === aspect.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() =>
                          onUpdateDraft(
                            isVideo ? { videoAspect: option.id } : { imageAspect: option.id }
                          )
                        }
                        className={cn(
                          'flex flex-col items-center gap-1 rounded-lg py-2 text-[11px] transition-colors',
                          active
                            ? 'bg-foreground/[0.08] text-foreground'
                            : 'text-foreground-muted hover:bg-foreground/[0.04] hover:text-foreground'
                        )}
                        title={option.label}
                      >
                        <AspectGlyph option={option} active={active} />
                        <span>{option.hint}</span>
                      </button>
                    );
                  })}
                </div>
                {isVideo ? (
                  <>
                    <div className="px-1 pt-2.5 pb-1.5 text-[11px] font-medium text-foreground-passive">
                      Kalite
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {(
                        [
                          { id: '720p', hint: 'Net, daha yavaş' },
                          { id: '480p', hint: 'Hızlı deneme' },
                        ] as const
                      ).map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => onUpdateDraft({ videoQuality: item.id })}
                          className={cn(
                            'rounded-lg px-2 py-1.5 text-left transition-colors',
                            draft.videoQuality === item.id
                              ? 'bg-foreground/[0.08] text-foreground'
                              : 'text-foreground-muted hover:bg-foreground/[0.04] hover:text-foreground'
                          )}
                        >
                          <span className="block text-xs font-medium">{item.id}</span>
                          <span className="block text-[11px] opacity-75">{item.hint}</span>
                        </button>
                      ))}
                    </div>
                  </>
                ) : null}
                <div className="px-1 pt-2 text-[11px] text-foreground-passive tabular-nums">
                  {dims.width} × {dims.height} piksel
                </div>
              </Popover.Content>
            </Popover.Root>

            {/* Süre (video) */}
            {isVideo ? (
              <Popover.Root>
                <Popover.Trigger
                  render={
                    <button type="button" className={pillClass} title="Süre">
                      <Clock className="size-3.5" />
                      <span>{formatSeconds(actualDurationSec(draft.durationSec, draft.fps))}</span>
                    </button>
                  }
                />
                <Popover.Content side="top" align="start" className="w-56 p-2">
                  <div className="px-1 pb-1.5 text-[11px] font-medium text-foreground-passive">
                    Süre
                  </div>
                  <div className="grid grid-cols-3 gap-1">
                    {VIDEO_DURATIONS.map((sec) => (
                      <button
                        key={sec}
                        type="button"
                        onClick={() => onUpdateDraft({ durationSec: sec })}
                        className={cn(
                          'rounded-lg py-1.5 text-xs transition-colors',
                          draft.durationSec === sec
                            ? 'bg-foreground/[0.08] font-medium text-foreground'
                            : 'text-foreground-muted hover:bg-foreground/[0.04] hover:text-foreground'
                        )}
                      >
                        {sec} sn
                      </button>
                    ))}
                  </div>
                  <div className="px-1 pt-2.5 pb-1.5 text-[11px] font-medium text-foreground-passive">
                    Akıcılık
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    {VIDEO_FPS_OPTIONS.map((item) => (
                      <button
                        key={item.fps}
                        type="button"
                        onClick={() => onUpdateDraft({ fps: item.fps })}
                        className={cn(
                          'rounded-lg px-2 py-1.5 text-left transition-colors',
                          draft.fps === item.fps
                            ? 'bg-foreground/[0.08] text-foreground'
                            : 'text-foreground-muted hover:bg-foreground/[0.04] hover:text-foreground'
                        )}
                      >
                        <span className="block text-xs font-medium">{item.label}</span>
                        <span className="block text-[11px] opacity-75">{item.fps} kare/sn</span>
                      </button>
                    ))}
                  </div>
                </Popover.Content>
              </Popover.Root>
            ) : null}

            {/* Hızlı mod */}
            {preset?.supportsFastLora ? (
              <button
                type="button"
                aria-pressed={draft.useFastLora}
                onClick={() =>
                  onUpdateDraft({
                    useFastLora: !draft.useFastLora,
                    stepsOverride: null,
                    cfgOverride: null,
                  })
                }
                title={
                  preset.family === 'flux2'
                    ? `Hızlı mod: ${preset.fastLoraSteps ?? 8} adımda, yaklaşık 2,5 kat hızlı`
                    : `Hızlı mod: ${preset.fastLoraSteps ?? 4} adımda, yaklaşık 5 kat hızlı`
                }
                className={cn(
                  pillClass,
                  draft.useFastLora && 'bg-foreground/[0.08] text-foreground'
                )}
              >
                <Zap className={cn('size-3.5', draft.useFastLora && 'fill-current')} />
                <span>Hızlı</span>
              </button>
            ) : null}

            {/* Ayrıntılı ayarlar */}
            <Popover.Root>
              <Popover.Trigger
                render={
                  <button
                    type="button"
                    className={cn(pillClass, 'relative')}
                    title="Ayrıntılı ayarlar"
                    aria-label="Ayrıntılı ayarlar"
                  >
                    <SlidersHorizontal className="size-3.5" />
                    {advancedChanged ? (
                      <span className="absolute top-1 right-1 size-1.5 rounded-full bg-foreground" />
                    ) : null}
                  </button>
                }
              />
              <Popover.Content side="top" align="start" className="w-80 p-3">
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="ms-negative"
                      className="text-[11px] font-medium text-foreground-passive"
                    >
                      İstemediğin şeyler
                    </label>
                    <textarea
                      id="ms-negative"
                      rows={2}
                      value={draft.negativePrompt}
                      onChange={(event) => onUpdateDraft({ negativePrompt: event.target.value })}
                      placeholder={
                        isVideo
                          ? 'Boş bırakılırsa kalite için hazır liste kullanılır'
                          : 'Bulanıklık, yazı, filigran…'
                      }
                      className="w-full resize-none rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs leading-relaxed text-foreground outline-none placeholder:text-foreground-passive focus:border-border-1"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <NumberField
                      label="Adım"
                      hint="Fazlası daha ayrıntılı, daha yavaş"
                      value={steps}
                      min={1}
                      max={100}
                      step={1}
                      changed={draft.stepsOverride !== null}
                      onChange={(value) => onUpdateDraft({ stepsOverride: value })}
                      onReset={() => onUpdateDraft({ stepsOverride: null })}
                    />
                    <NumberField
                      label="İsteme bağlılık"
                      hint="Yüksek değer istemi daha sıkı izler"
                      value={cfg}
                      min={0.5}
                      max={20}
                      step={0.5}
                      changed={draft.cfgOverride !== null}
                      onChange={(value) => onUpdateDraft({ cfgOverride: value })}
                      onReset={() => onUpdateDraft({ cfgOverride: null })}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium text-foreground-passive">Tohum</span>
                      {draft.seed !== null ? (
                        <button
                          type="button"
                          onClick={() => onUpdateDraft({ seed: null })}
                          className="text-[11px] text-foreground-muted hover:text-foreground"
                        >
                          Her seferinde rastgele
                        </button>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        inputMode="numeric"
                        value={draft.seed ?? ''}
                        placeholder="Rastgele"
                        onChange={(event) => {
                          const raw = event.target.value.trim();
                          if (!raw) {
                            onUpdateDraft({ seed: null });
                            return;
                          }
                          const parsed = Number(raw);
                          if (Number.isFinite(parsed)) {
                            onUpdateDraft({ seed: Math.max(0, Math.round(parsed)) });
                          }
                        }}
                        className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground tabular-nums outline-none placeholder:text-foreground-passive focus:border-border-1"
                      />
                      <Button
                        size="xs"
                        variant="secondary"
                        icon
                        onClick={() => onUpdateDraft({ seed: randomSeed() })}
                        title="Yeni tohum"
                        aria-label="Yeni tohum"
                      >
                        <Dices className="size-3.5" />
                      </Button>
                    </div>
                    <p className="text-[11px] leading-snug text-foreground-passive">
                      Aynı tohum ve istem aynı sonucu verir.
                    </p>
                  </div>

                  <div className="space-y-1.5 border-t border-border pt-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium text-foreground-passive">
                        Stil eklentileri (LoRA)
                      </span>
                      <button
                        type="button"
                        onClick={onOpenModels}
                        className="text-[11px] text-foreground-muted hover:text-foreground"
                      >
                        Ekle
                      </button>
                    </div>
                    {installedLoras.length === 0 ? (
                      <p className="text-[11px] leading-snug text-foreground-passive">
                        Henüz eklenti yok. Modeller bölümünden bağlantıyla ekleyebilirsin.
                      </p>
                    ) : (
                      <div className="space-y-1">
                        {installedLoras.map((name) => {
                          const active = draft.loras.find((item) => item.name === name);
                          return (
                            <div key={name} className="rounded-lg px-1 py-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                                  {name}
                                </span>
                                <Switch
                                  size="sm"
                                  checked={Boolean(active)}
                                  onCheckedChange={() => toggleLora(name)}
                                />
                              </div>
                              {active ? (
                                <div className="mt-1.5 flex items-center gap-2">
                                  <input
                                    type="range"
                                    min={0.1}
                                    max={1.5}
                                    step={0.05}
                                    value={active.strength}
                                    onChange={(event) =>
                                      onUpdateDraft({
                                        loras: draft.loras.map((item) =>
                                          item.name === name
                                            ? { ...item, strength: Number(event.target.value) }
                                            : item
                                        ),
                                      })
                                    }
                                    className="h-1 flex-1 accent-foreground"
                                    aria-label={`${name} etkisi`}
                                  />
                                  <span className="w-8 text-right text-[11px] text-foreground-muted tabular-nums">
                                    {active.strength.toFixed(2)}
                                  </span>
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </Popover.Content>
            </Popover.Root>
          </div>

          {/* Gönder / durdur */}
          {generating ? (
            <button
              type="button"
              onClick={onCancel}
              disabled={busyAction === 'cancel'}
              title="Üretimi durdur"
              aria-label="Üretimi durdur"
              className="flex size-[30px] shrink-0 items-center justify-center rounded-lg border border-foreground/[0.12] bg-foreground/[0.11] text-foreground transition-colors hover:bg-foreground/[0.18]"
            >
              <Square className="size-3 fill-current" />
            </button>
          ) : (
            <Button
              variant="primary"
              size="xs"
              icon
              onClick={onGenerate}
              disabled={!canSubmit}
              aria-label={isVideo ? 'Video üret' : 'Görsel üret'}
              title={
                missingImage
                  ? 'Düzenlemek için görsel ekle'
                  : !hasPrompt
                    ? 'Önce ne istediğini yaz'
                    : isVideo
                      ? 'Video üret (Enter)'
                      : 'Görsel üret (Enter)'
              }
              className={cn(
                'size-[30px] shrink-0 rounded-[10px] transition-opacity',
                !hasPrompt && 'opacity-35'
              )}
            >
              {busySend ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <ArrowUp className="size-4" />
              )}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function NumberField({
  label,
  hint,
  value,
  min,
  max,
  step,
  changed,
  onChange,
  onReset,
}: {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  step: number;
  changed: boolean;
  onChange: (value: number) => void;
  onReset: () => void;
}) {
  return (
    <div className="space-y-1" title={hint}>
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-foreground-passive">{label}</span>
        {changed ? (
          <button
            type="button"
            onClick={onReset}
            className="text-[11px] text-foreground-muted hover:text-foreground"
          >
            Sıfırla
          </button>
        ) : null}
      </div>
      <input
        type="number"
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={(event) => {
          const parsed = Number(event.target.value);
          if (Number.isFinite(parsed)) {
            const rounded = step >= 1 ? Math.round(parsed) : parsed;
            onChange(Math.min(max, Math.max(min, rounded)));
          }
        }}
        className="h-7 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground tabular-nums outline-none focus:border-border-1"
      />
    </div>
  );
}
