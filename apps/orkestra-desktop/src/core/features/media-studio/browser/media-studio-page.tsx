import { toast } from '@orkestra/ui/react/primitives';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getMediaStudioClient } from '@core/features/media-studio/api/browser/client';
import type {
  MediaStudioCatalogDto,
  MediaStudioGalleryItemDto,
  MediaStudioPresetIdDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';
import { mediaStudioViewDef } from '@core/features/media-studio/contributions/views';
import { useCurrentViewParams } from '@core/primitives/navigation/browser/navigation-hooks';
import { StudioComposer, type ImageSlot } from './studio-composer';
import { StudioGallery } from './studio-gallery';
import {
  closestAspectId,
  createInitialDraft,
  effectiveCfg,
  effectiveSteps,
  findPreset,
  framesFor,
  groupGalleryByDay,
  IMAGE_ASPECTS,
  isDownloadActive,
  isGenerationActive,
  MAX_REFERENCE_IMAGES,
  pickDefaultImagePreset,
  pickDefaultVideoTier,
  presetDisplay,
  presetTitles,
  resolveDimensions,
  resolveMode,
  resolvePresetId,
  type StudioDraft,
  type StudioKind,
  VIDEO_ASPECTS,
  VIDEO_DURATIONS,
  videoTierOfPreset,
  type VideoTier,
} from './studio-helpers';
import { StudioModelsSheet } from './studio-models-sheet';
import { type GalleryFilter, StudioToolbar } from './studio-toolbar';
import { StudioViewer } from './studio-viewer';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function draftFromParams(mode: string | undefined): StudioDraft {
  if (mode?.startsWith('wan22')) {
    const draft = createInitialDraft('video');
    return mode === 'wan22_ti2v_5b' ? { ...draft, videoTier: 'fast', fps: 24 } : draft;
  }
  return createInitialDraft('image');
}

function defaultFpsForTier(tier: VideoTier): number {
  return tier === 'fast' ? 24 : 16;
}

export function MediaStudioPage() {
  const { params } = useCurrentViewParams(mediaStudioViewDef);
  const modeParam = params.mode;

  const [catalog, setCatalog] = useState<MediaStudioCatalogDto | null>(null);
  const [status, setStatus] = useState<MediaStudioStatusDto | null>(null);
  const [gallery, setGallery] = useState<MediaStudioGalleryItemDto[]>([]);
  const [draft, setDraft] = useState<StudioDraft>(() => draftFromParams(modeParam));
  const [filter, setFilter] = useState<GalleryFilter>('all');
  const [viewerId, setViewerId] = useState<string | null>(null);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | undefined>(undefined);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const lastCompletedGenIdRef = useRef<string | null>(null);
  const lastFailedGenIdRef = useRef<string | null>(null);
  const lastCompletedDlIdRef = useRef<string | null>(null);
  const lastFailedDlIdRef = useRef<string | null>(null);
  const defaultsBoundRef = useRef(false);

  const focusPrompt = useCallback(() => {
    window.requestAnimationFrame(() => {
      const el = promptRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, []);

  // ── Veri yükleme ──

  const loadGallery = useCallback(async () => {
    try {
      const client = await getMediaStudioClient();
      setGallery(await client.listGallery());
    } catch {
      // Galeri yüklenemezse mevcut listeyi koru.
    }
  }, []);

  const handleStatusUpdate = useCallback(
    (next: MediaStudioStatusDto) => {
      setStatus(next);

      const gen = next.activeGeneration;
      if (gen?.status === 'completed' && lastCompletedGenIdRef.current !== gen.jobId) {
        lastCompletedGenIdRef.current = gen.jobId;
        toast.success(gen.output?.kind === 'video' ? 'Video hazır' : 'Görsel hazır');
        void loadGallery();
      } else if (gen?.status === 'failed' && lastFailedGenIdRef.current !== gen.jobId) {
        lastFailedGenIdRef.current = gen.jobId;
        toast.error('Üretim tamamlanamadı', {
          description: gen.error ?? 'Bilinmeyen bir hata oluştu.',
        });
      }

      const dl = next.activeDownload;
      if (dl?.status === 'completed' && lastCompletedDlIdRef.current !== dl.jobId) {
        lastCompletedDlIdRef.current = dl.jobId;
        toast.success('İndirme tamamlandı', { description: dl.label });
      } else if (dl?.status === 'failed' && lastFailedDlIdRef.current !== dl.jobId) {
        lastFailedDlIdRef.current = dl.jobId;
        toast.error('İndirme başarısız', { description: dl.error ?? 'Dosya indirilemedi.' });
      }
    },
    [loadGallery]
  );

  const fetchStatus = useCallback(
    async (refresh = false, workspaceOverride?: string) => {
      try {
        const client = await getMediaStudioClient();
        const workspace = workspaceOverride ?? selectedWorkspace;
        const next = await client.status(
          workspace || refresh
            ? { ...(workspace ? { workspace } : {}), ...(refresh ? { refresh: true } : {}) }
            : undefined
        );
        handleStatusUpdate(next);
      } catch {
        // Bağlantı kesintisinde mevcut durumu koru.
      }
    },
    [handleStatusUpdate, selectedWorkspace]
  );

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const client = await getMediaStudioClient();
        const [cat, st, items] = await Promise.all([
          client.catalog(),
          client.status({ refresh: true }),
          client.listGallery(),
        ]);
        if (!active) return;
        // Açılışta eski işlerin yeniden bildirim basmasını engelle.
        if (st.activeGeneration?.status === 'completed') {
          lastCompletedGenIdRef.current = st.activeGeneration.jobId;
        }
        if (st.activeGeneration?.status === 'failed') {
          lastFailedGenIdRef.current = st.activeGeneration.jobId;
        }
        if (st.activeDownload?.status === 'completed') {
          lastCompletedDlIdRef.current = st.activeDownload.jobId;
        }
        if (st.activeDownload?.status === 'failed') {
          lastFailedDlIdRef.current = st.activeDownload.jobId;
        }
        setCatalog(cat);
        setStatus(st);
        setGallery(items);
      } catch (error) {
        if (!active) return;
        toast.error('Medya Stüdyosu açılamadı', { description: errorMessage(error) });
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Katalog ve kurulu modeller gelince varsayılan modelleri bir kez seç.
  useEffect(() => {
    if (!catalog || !status || defaultsBoundRef.current) return;
    defaultsBoundRef.current = true;
    const installed = status.installedPresets;
    setDraft((prev) => ({
      ...prev,
      imagePresetId: pickDefaultImagePreset(catalog.presets, installed),
      ...(modeParam === 'wan22_ti2v_5b' ? {} : { videoTier: pickDefaultVideoTier(installed) }),
    }));
  }, [catalog, modeParam, status]);

  // Uyarlamalı yoklama: iş sürerken 2 sn, hazırken 8 sn, kapalıyken 15 sn.
  const phase = status?.phase;
  const genActive = isGenerationActive(status?.activeGeneration);
  const dlActive = isDownloadActive(status?.activeDownload);
  useEffect(() => {
    const fast = phase === 'bootstrapping' || genActive || dlActive;
    const intervalMs = fast ? 2_000 : phase === 'ready' ? 8_000 : 15_000;
    const timer = window.setInterval(() => void fetchStatus(false), intervalMs);
    return () => window.clearInterval(timer);
  }, [dlActive, fetchStatus, genActive, phase]);

  // ── Eylem yardımcısı ──

  const runAction = useCallback(
    async (key: string, action: () => Promise<void>, failTitle: string): Promise<void> => {
      setBusyAction(key);
      try {
        await action();
      } catch (error) {
        toast.error(failTitle, { description: errorMessage(error) });
      } finally {
        setBusyAction(null);
      }
    },
    []
  );

  const workspaceArg = selectedWorkspace ? { workspace: selectedWorkspace } : {};

  const handleBootstrap = () =>
    void runAction(
      'bootstrap',
      async () => {
        const client = await getMediaStudioClient();
        handleStatusUpdate(await client.bootstrap(selectedWorkspace ? workspaceArg : undefined));
      },
      'Stüdyo başlatılamadı'
    );

  const handleSpawnDedicatedG4 = () =>
    void runAction(
      'spawn',
      async () => {
        const client = await getMediaStudioClient();
        const next = await client.bootstrap({ spawnDedicatedGpu: 'G4' });
        if (next.workspaceId) setSelectedWorkspace(next.workspaceId);
        handleStatusUpdate(next);
        toast.success('Ayrı G4 makinesi açılıyor');
      },
      'G4 makinesi açılamadı'
    );

  const handleStopServer = () =>
    void runAction(
      'stop',
      async () => {
        const client = await getMediaStudioClient();
        handleStatusUpdate(await client.stopServer(selectedWorkspace ? workspaceArg : undefined));
        toast.info('Stüdyo kapatıldı');
      },
      'Stüdyo kapatılamadı'
    );

  // Ana makineyi Medya Stüdyosu'na atar: sohbet modeli silinir, ComfyUI ve seçili model kurulur.
  const handleAssignMain = () =>
    void runAction(
      'assign',
      async () => {
        const client = await getMediaStudioClient();
        handleStatusUpdate(await client.assignMainMachine({ presetId: resolvePresetId(draft) }));
        setSelectedWorkspace('main');
        toast.success('Makine stüdyoya geçiyor', {
          description: 'Sohbet modeli silindi; stüdyo ve seçili model kuruluyor.',
        });
      },
      'Makine stüdyoya atanamadı'
    );

  const handleRefresh = () =>
    void runAction(
      'refresh',
      async () => {
        await Promise.all([fetchStatus(true), loadGallery()]);
      },
      'Yenilenemedi'
    );

  const handleSelectWorkspace = (workspaceId: string) => {
    setSelectedWorkspace(workspaceId);
    void fetchStatus(true, workspaceId);
  };

  const handleOpenComfyUi = (url: string) =>
    void runAction(
      'comfy',
      async () => {
        const client = await getMediaStudioClient();
        await client.openComfyUi({ url });
      },
      'ComfyUI açılamadı'
    );

  const handleDownloadPreset = (presetId: MediaStudioPresetIdDto, includeFastLora: boolean) =>
    void runAction(
      'download',
      async () => {
        const client = await getMediaStudioClient();
        const job = await client.downloadPreset({ presetId, includeFastLora, ...workspaceArg });
        toast.info('İndirme başladı', { description: job.label });
        await fetchStatus(true);
      },
      'İndirme başlatılamadı'
    );

  const handleDeletePreset = (presetId: MediaStudioPresetIdDto) =>
    void runAction(
      'deletePreset',
      async () => {
        const client = await getMediaStudioClient();
        handleStatusUpdate(await client.deletePreset({ presetId, ...workspaceArg }));
        toast.success('Model diskten silindi');
      },
      'Model silinemedi'
    );

  // Model menüsünden değiştirme: önce aynı türdeki eski modeller silinir, sonra yenisi iner.
  const handleSwapModel = (target: MediaStudioPresetIdDto, remove: MediaStudioPresetIdDto[]) => {
    const preset = findPreset(catalog, target);
    const newName = presetDisplay(target).title;
    void runAction(
      'swap',
      async () => {
        const client = await getMediaStudioClient();
        for (const presetId of remove) {
          handleStatusUpdate(
            await client.deletePreset({ presetId, keepFilesFor: [target], ...workspaceArg })
          );
        }
        await client.downloadPreset({
          presetId: target,
          includeFastLora: preset?.supportsFastLora ?? true,
          ...workspaceArg,
        });
        toast.success(remove.length > 0 ? `${presetTitles(remove)} silindi` : 'İndirme başladı', {
          description: `${newName} indiriliyor`,
        });
        await fetchStatus(true);
      },
      'Model değiştirilemedi'
    );
  };

  const handleDownloadCustomLora = (url: string, fileName?: string) =>
    void runAction(
      'downloadLora',
      async () => {
        const client = await getMediaStudioClient();
        const job = await client.downloadCustomLora({
          url,
          ...(fileName ? { fileName } : {}),
          ...workspaceArg,
        });
        toast.info('Eklenti indiriliyor', { description: job.label });
        await fetchStatus(true);
      },
      'Eklenti indirilemedi'
    );

  // ── Taslak ──

  const updateDraft = useCallback((patch: Partial<StudioDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleChangeKind = useCallback((kind: StudioKind) => {
    setDraft((prev) =>
      prev.kind === kind ? prev : { ...prev, kind, stepsOverride: null, cfgOverride: null }
    );
  }, []);

  const handleChangeVideoTier = useCallback((tier: VideoTier) => {
    setDraft((prev) => ({
      ...prev,
      videoTier: tier,
      fps: defaultFpsForTier(tier),
      stepsOverride: null,
      cfgOverride: null,
      // Hızlı model yalnızca başlangıç karesini destekler.
      ...(tier === 'fast' ? { endImagePath: null } : {}),
    }));
  }, []);

  const handlePickImage = useCallback(
    async (slot: ImageSlot, index?: number) => {
      try {
        const client = await getMediaStudioClient();
        const { path } = await client.pickImage();
        if (!path) return;
        setDraft((prev) => {
          if (slot === 'start') return { ...prev, startImagePath: path };
          if (slot === 'end') return { ...prev, endImagePath: path };
          if (index !== undefined && index < prev.referenceImagePaths.length) {
            const next = [...prev.referenceImagePaths];
            next[index] = path;
            return { ...prev, referenceImagePaths: next };
          }
          if (
            prev.referenceImagePaths.includes(path) ||
            prev.referenceImagePaths.length >= MAX_REFERENCE_IMAGES
          ) {
            return prev;
          }
          return { ...prev, referenceImagePaths: [...prev.referenceImagePaths, path] };
        });
        focusPrompt();
      } catch (error) {
        toast.error('Görsel seçilemedi', { description: errorMessage(error) });
      }
    },
    [focusPrompt]
  );

  const handleRemoveImage = useCallback((slot: ImageSlot, index?: number) => {
    setDraft((prev) => {
      if (slot === 'reference') {
        return {
          ...prev,
          referenceImagePaths: prev.referenceImagePaths.filter((_, idx) => idx !== index),
        };
      }
      if (slot === 'start') {
        // Bitiş karesi tek başına kalırsa başlangıç karesine kaydır.
        return prev.endImagePath
          ? { ...prev, startImagePath: prev.endImagePath, endImagePath: null }
          : { ...prev, startImagePath: null };
      }
      return { ...prev, endImagePath: null };
    });
  }, []);

  const handleGenerate = () => {
    const prompt = draft.prompt.trim();
    if (!prompt) return;
    const mode = resolveMode(draft);
    const presetId = resolvePresetId(draft);
    const preset = findPreset(catalog, presetId);
    const dims = resolveDimensions(draft);
    const video = draft.kind === 'video';
    const negative = draft.negativePrompt.trim();

    void runAction(
      'generate',
      async () => {
        const client = await getMediaStudioClient();
        await client.generate({
          mode,
          presetId,
          prompt,
          ...(negative ? { negativePrompt: negative } : {}),
          width: dims.width,
          height: dims.height,
          steps: effectiveSteps(draft, preset),
          cfg: effectiveCfg(draft, preset),
          ...(draft.seed !== null ? { seed: draft.seed } : {}),
          useFastLora: Boolean(draft.useFastLora && preset?.supportsFastLora),
          ...(video
            ? {
                frames: framesFor(draft.durationSec, draft.fps),
                fps: draft.fps,
                ...(preset?.defaultShift !== undefined ? { shift: preset.defaultShift } : {}),
              }
            : {}),
          ...(mode === 'flux2_edit' ? { referenceImagePaths: draft.referenceImagePaths } : {}),
          ...((mode === 'wan22_i2v' || mode === 'wan22_flf2v' || mode === 'wan22_ti2v_5b') &&
          draft.startImagePath
            ? { startImagePath: draft.startImagePath }
            : {}),
          ...(mode === 'wan22_flf2v' && draft.endImagePath
            ? { endImagePath: draft.endImagePath }
            : {}),
          ...(draft.loras.length > 0 ? { loras: draft.loras } : {}),
          ...workspaceArg,
        });
        setViewerId(null);
        if (filter !== 'all' && filter !== draft.kind) setFilter('all');
        await fetchStatus(false);
      },
      'Üretim başlatılamadı'
    );
  };

  const handleCancel = (jobId?: string) =>
    void runAction(
      'cancel',
      async () => {
        const client = await getMediaStudioClient();
        handleStatusUpdate(await client.cancelGeneration(jobId ? { jobId } : undefined));
        toast.info('Üretim durduruldu');
      },
      'Üretim durdurulamadı'
    );

  // ── Galeri ──

  const sortedGallery = useMemo(
    () => [...gallery].sort((a, b) => b.createdAt - a.createdAt),
    [gallery]
  );
  const visibleGallery = useMemo(
    () => (filter === 'all' ? sortedGallery : sortedGallery.filter((item) => item.kind === filter)),
    [filter, sortedGallery]
  );
  const groups = useMemo(() => groupGalleryByDay(visibleGallery), [visibleGallery]);
  const counts = useMemo(
    () => ({
      all: gallery.length,
      image: gallery.filter((item) => item.kind === 'image').length,
      video: gallery.filter((item) => item.kind === 'video').length,
    }),
    [gallery]
  );

  const viewerIndex = viewerId ? visibleGallery.findIndex((item) => item.id === viewerId) : -1;
  const viewerItem = viewerIndex >= 0 ? visibleGallery[viewerIndex]! : null;

  const handleToVideo = (item: MediaStudioGalleryItemDto) => {
    setDraft((prev) => ({
      ...prev,
      kind: 'video',
      startImagePath: item.filePath,
      endImagePath: null,
      prompt: item.prompt,
      videoAspect: closestAspectId(item.width, item.height, VIDEO_ASPECTS),
      stepsOverride: null,
      cfgOverride: null,
    }));
    setViewerId(null);
    focusPrompt();
  };

  const handleToEdit = (item: MediaStudioGalleryItemDto) => {
    setDraft((prev) => ({
      ...prev,
      kind: 'image',
      referenceImagePaths: [item.filePath],
      prompt: '',
      imageAspect: closestAspectId(item.width, item.height, IMAGE_ASPECTS),
      stepsOverride: null,
      cfgOverride: null,
    }));
    setViewerId(null);
    focusPrompt();
  };

  const handleReuse = (item: MediaStudioGalleryItemDto) => {
    setDraft((prev) => {
      const base: StudioDraft = {
        ...prev,
        kind: item.kind,
        prompt: item.prompt,
        negativePrompt: item.negativePrompt ?? '',
        seed: item.seed,
        stepsOverride: item.steps,
        cfgOverride: item.cfg,
        useFastLora: item.useFastLora,
      };
      if (item.kind === 'image') {
        return {
          ...base,
          imagePresetId: item.presetId,
          imageAspect: closestAspectId(item.width, item.height, IMAGE_ASPECTS),
        };
      }
      const fps = item.fps ? Math.round(item.fps) : prev.fps;
      const seconds = item.durationSec ?? 5;
      const durationSec = VIDEO_DURATIONS.reduce((best, sec) =>
        Math.abs(sec - seconds) < Math.abs(best - seconds) ? sec : best
      );
      return {
        ...base,
        videoTier: videoTierOfPreset(item.presetId) ?? prev.videoTier,
        videoAspect: closestAspectId(item.width, item.height, VIDEO_ASPECTS),
        videoQuality: Math.max(item.width ?? 0, item.height ?? 0) >= 960 ? '720p' : '480p',
        fps: fps === 24 ? 24 : 16,
        durationSec,
      };
    });
    setViewerId(null);
    focusPrompt();
    toast.info('Ayarlar üretim kutusuna aktarıldı');
  };

  const handleReveal = (filePath: string) =>
    void runAction(
      'reveal',
      async () => {
        const client = await getMediaStudioClient();
        await client.revealOutput({ filePath });
      },
      "Finder'da açılamadı"
    );

  const handleDelete = (id: string) => {
    const idx = visibleGallery.findIndex((item) => item.id === id);
    const nextItem = visibleGallery[idx + 1] ?? visibleGallery[idx - 1] ?? null;
    void runAction(
      'deleteItem',
      async () => {
        const client = await getMediaStudioClient();
        const res = await client.deleteGalleryItem({ id });
        if (res.deleted) {
          setGallery((prev) => prev.filter((item) => item.id !== id));
          setViewerId(nextItem?.id ?? null);
          toast.success('Silindi');
        }
      },
      'Silinemedi'
    );
  };

  const handleUseSuggestion = (kind: StudioKind, prompt: string) => {
    setDraft((prev) => ({ ...prev, kind, prompt }));
    focusPrompt();
  };

  const activeJob = genActive ? (status?.activeGeneration ?? null) : null;
  const filterLabel = filter === 'image' ? 'görsel' : filter === 'video' ? 'video' : null;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background text-foreground">
      <StudioToolbar
        status={status}
        selectedWorkspace={selectedWorkspace}
        busyAction={busyAction}
        filter={filter}
        counts={counts}
        onChangeFilter={setFilter}
        onSelectWorkspace={handleSelectWorkspace}
        onSpawnDedicatedG4={handleSpawnDedicatedG4}
        onBootstrap={handleBootstrap}
        onStopServer={handleStopServer}
        onAssignMain={handleAssignMain}
        onRefresh={handleRefresh}
        onOpenComfyUi={handleOpenComfyUi}
        onOpenModels={() => setModelsOpen(true)}
      />

      <div className="relative min-h-0 flex-1">
        <div className="absolute inset-0 overflow-y-auto">
          <StudioGallery
            groups={groups}
            totalCount={visibleGallery.length}
            filterLabel={filterLabel}
            activeJob={activeJob}
            cancelling={busyAction === 'cancel'}
            onOpenItem={setViewerId}
            onCancel={() => handleCancel(activeJob?.jobId)}
            onUseSuggestion={handleUseSuggestion}
          />
        </div>

        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-background from-40% to-transparent px-4 pt-14 pb-4">
          <div className="pointer-events-auto mx-auto w-full max-w-[760px]">
            <StudioComposer
              catalog={catalog}
              status={status}
              draft={draft}
              busyAction={busyAction}
              promptRef={promptRef}
              onUpdateDraft={updateDraft}
              onChangeKind={handleChangeKind}
              onChangeVideoTier={handleChangeVideoTier}
              onPickImage={(slot, index) => void handlePickImage(slot, index)}
              onRemoveImage={handleRemoveImage}
              onGenerate={handleGenerate}
              onCancel={() => handleCancel(activeJob?.jobId)}
              onBootstrap={handleBootstrap}
              onDownloadPreset={handleDownloadPreset}
              onAssignMain={handleAssignMain}
              onOpenModels={() => setModelsOpen(true)}
              onSwapModel={handleSwapModel}
            />
          </div>
        </div>

        {viewerItem ? (
          <StudioViewer
            item={viewerItem}
            hasPrev={viewerIndex > 0}
            hasNext={viewerIndex < visibleGallery.length - 1}
            onPrev={() => setViewerId(visibleGallery[viewerIndex - 1]?.id ?? viewerId)}
            onNext={() => setViewerId(visibleGallery[viewerIndex + 1]?.id ?? viewerId)}
            onClose={() => setViewerId(null)}
            onToVideo={handleToVideo}
            onToEdit={handleToEdit}
            onReuse={handleReuse}
            onReveal={handleReveal}
            onDelete={handleDelete}
          />
        ) : null}
      </div>

      <StudioModelsSheet
        open={modelsOpen}
        onOpenChange={setModelsOpen}
        catalog={catalog}
        status={status}
        busyAction={busyAction}
        onDownloadPreset={handleDownloadPreset}
        onDeletePreset={handleDeletePreset}
        onDownloadCustomLora={handleDownloadCustomLora}
      />
    </div>
  );
}
