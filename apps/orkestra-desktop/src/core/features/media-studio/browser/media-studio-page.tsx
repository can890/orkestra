import { toast } from '@orkestra/ui/react/primitives';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getMediaStudioClient } from '@core/features/media-studio/api/browser/client';
import type {
  MediaStudioCatalogDto,
  MediaStudioGalleryItemDto,
  MediaStudioModeDto,
  MediaStudioPresetIdDto,
  MediaStudioPresetSpecDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';
import { mediaStudioViewDef } from '@core/features/media-studio/contributions/views';
import { useCurrentViewParams } from '@core/primitives/navigation/browser/navigation-hooks';
import { StudioComposer, type StudioComposerDraft } from './studio-composer';
import { StudioHeader } from './studio-header';
import {
  isDownloadActive,
  isGenerationActive,
  isVideoMode,
  pickDefaultPreset,
} from './studio-helpers';
import { StudioStage, type StudioStageTab } from './studio-stage';

const VALID_MODES: ReadonlySet<string> = new Set<MediaStudioModeDto>([
  'flux2_txt2img',
  'flux2_edit',
  'wan22_t2v',
  'wan22_i2v',
  'wan22_flf2v',
  'wan22_ti2v_5b',
]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function initialDraftForMode(mode: MediaStudioModeDto): StudioComposerDraft {
  const video = isVideoMode(mode);
  return {
    mode,
    presetId: null,
    prompt: '',
    negativePrompt: '',
    width: video ? 1280 : 1024,
    height: video ? 720 : 1024,
    steps: video ? 20 : 28,
    cfg: video ? 3.5 : 3.5,
    seed: null,
    useFastLora: false,
    frames: 81,
    fps: 16,
    shift: 5,
    referenceImagePaths: [],
    startImagePath: null,
    endImagePath: null,
    loras: [],
  };
}

function applyPresetDefaults(
  prev: StudioComposerDraft,
  preset: MediaStudioPresetSpecDto
): StudioComposerDraft {
  const useFast = prev.useFastLora && preset.supportsFastLora;
  const steps = useFast
    ? (preset.fastLoraSteps ?? preset.defaultSteps)
    : preset.defaultSteps;
  const cfg = useFast ? (preset.fastLoraCfg ?? preset.defaultCfg) : preset.defaultCfg;
  return {
    ...prev,
    presetId: preset.id,
    useFastLora: useFast,
    width: preset.defaultWidth,
    height: preset.defaultHeight,
    steps,
    cfg,
    frames: preset.defaultFrames ?? prev.frames,
    fps: preset.defaultFps ?? prev.fps,
    shift: preset.defaultShift ?? prev.shift,
  };
}

export function MediaStudioPage() {
  const { params } = useCurrentViewParams(mediaStudioViewDef);
  const initialMode: MediaStudioModeDto =
    params.mode && VALID_MODES.has(params.mode)
      ? (params.mode as MediaStudioModeDto)
      : 'flux2_txt2img';

  const [catalog, setCatalog] = useState<MediaStudioCatalogDto | null>(null);
  const [status, setStatus] = useState<MediaStudioStatusDto | null>(null);
  const [gallery, setGallery] = useState<MediaStudioGalleryItemDto[]>([]);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | undefined>(undefined);
  const [stageTab, setStageTab] = useState<StudioStageTab>('stage');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [draft, setDraft] = useState<StudioComposerDraft>(() => initialDraftForMode(initialMode));

  const lastCompletedGenIdRef = useRef<string | null>(null);
  const lastFailedGenIdRef = useRef<string | null>(null);
  const lastCompletedDlIdRef = useRef<string | null>(null);
  const lastFailedDlIdRef = useRef<string | null>(null);
  const initialPresetBoundRef = useRef(false);

  const loadGallery = useCallback(async (selectId?: string | null) => {
    try {
      const client = await getMediaStudioClient();
      const items = await client.listGallery();
      setGallery(items);
      if (selectId) {
        setSelectedItemId(selectId);
      } else {
        setSelectedItemId((prev) =>
          prev && items.some((item) => item.id === prev) ? prev : (items[0]?.id ?? null)
        );
      }
    } catch {
      // Galeri yükleme hatasında mevcut listeyi koru.
    }
  }, []);

  const handleStatusUpdate = useCallback(
    (next: MediaStudioStatusDto) => {
      setStatus(next);

      const gen = next.activeGeneration;
      if (gen?.status === 'completed' && lastCompletedGenIdRef.current !== gen.jobId) {
        lastCompletedGenIdRef.current = gen.jobId;
        toast.success('Üretim tamamlandı', {
          description: gen.output?.fileName ?? 'Yeni çıktı galeriye eklendi.',
        });
        void loadGallery(gen.output?.id ?? null);
      } else if (gen?.status === 'failed' && lastFailedGenIdRef.current !== gen.jobId) {
        lastFailedGenIdRef.current = gen.jobId;
        toast.error('Üretim başarısız', {
          description: gen.error ?? 'Bilinmeyen bir hata oluştu.',
        });
      }

      const dl = next.activeDownload;
      if (dl?.status === 'completed' && lastCompletedDlIdRef.current !== dl.jobId) {
        lastCompletedDlIdRef.current = dl.jobId;
        toast.success('İndirme tamamlandı', { description: dl.label });
      } else if (dl?.status === 'failed' && lastFailedDlIdRef.current !== dl.jobId) {
        lastFailedDlIdRef.current = dl.jobId;
        toast.error('İndirme başarısız', {
          description: dl.error ?? 'Dosya indirilemedi.',
        });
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
        // Ağ veya RPC kesintisinde mevcut durumu koru.
      }
    },
    [handleStatusUpdate, selectedWorkspace]
  );

  // İlk yükleme: katalog, durum ve galeri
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
        setCatalog(cat);
        // İlk açılışta geçmiş tamamlanan işlerin tekrar bildirim basmasını engelle.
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
        setStatus(st);
        setGallery(items);
        setSelectedItemId(items[0]?.id ?? null);
      } catch (error) {
        if (!active) return;
        toast.error('Medya Stüdyosu yüklenemedi', { description: errorMessage(error) });
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Katalog ve kurulu modeller geldiğinde ilk varsayılan modeli seç
  useEffect(() => {
    if (!catalog || initialPresetBoundRef.current) return;
    const picked = pickDefaultPreset(
      catalog.presets,
      draft.mode,
      status?.installedPresets ?? []
    );
    if (picked) {
      initialPresetBoundRef.current = true;
      setDraft((prev) => applyPresetDefaults(prev, picked));
    }
  }, [catalog, draft.mode, status?.installedPresets]);

  // Uyarlamalı durum yoklaması: işlem sırasında 2 sn, hazırken 8 sn, kapalıyken 15 sn
  const phase = status?.phase;
  const activeGenStatus = status?.activeGeneration?.status;
  const activeDlStatus = status?.activeDownload?.status;

  useEffect(() => {
    const fast =
      phase === 'bootstrapping' ||
      isGenerationActive(status?.activeGeneration) ||
      isDownloadActive(status?.activeDownload);
    const intervalMs = fast ? 2_000 : phase === 'ready' ? 8_000 : 15_000;
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [activeDlStatus, activeGenStatus, fetchStatus, phase, status?.activeDownload, status?.activeGeneration]);

  const handleChangeMode = useCallback(
    (mode: MediaStudioModeDto) => {
      setDraft((prev) => {
        const picked = catalog
          ? pickDefaultPreset(catalog.presets, mode, status?.installedPresets ?? [])
          : null;
        const base: StudioComposerDraft = { ...prev, mode };
        return picked ? applyPresetDefaults(base, picked) : base;
      });
    },
    [catalog, status?.installedPresets]
  );

  const handleChangePreset = useCallback((preset: MediaStudioPresetSpecDto) => {
    setDraft((prev) => applyPresetDefaults(prev, preset));
  }, []);

  const handleUpdateDraft = useCallback((patch: Partial<StudioComposerDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleSelectWorkspace = useCallback(
    (workspaceId: string) => {
      setSelectedWorkspace(workspaceId);
      void fetchStatus(true, workspaceId);
    },
    [fetchStatus]
  );

  const handleBootstrap = useCallback(async () => {
    setBusyAction('bootstrap');
    try {
      const client = await getMediaStudioClient();
      const next = await client.bootstrap(
        selectedWorkspace ? { workspace: selectedWorkspace } : undefined
      );
      handleStatusUpdate(next);
      toast.success('Stüdyo başlatılıyor');
    } catch (error) {
      toast.error('Stüdyo başlatılamadı', { description: errorMessage(error) });
    } finally {
      setBusyAction(null);
    }
  }, [handleStatusUpdate, selectedWorkspace]);

  const handleSpawnDedicatedG4 = useCallback(async () => {
    setBusyAction('spawn');
    try {
      const client = await getMediaStudioClient();
      const next = await client.bootstrap({ spawnDedicatedGpu: 'G4' });
      if (next.workspaceId) setSelectedWorkspace(next.workspaceId);
      handleStatusUpdate(next);
      toast.success('Temiz G4 makinesi açılıyor');
    } catch (error) {
      toast.error('Temiz G4 açılamadı', { description: errorMessage(error) });
    } finally {
      setBusyAction(null);
    }
  }, [handleStatusUpdate]);

  const handleStopServer = useCallback(async () => {
    setBusyAction('stop');
    try {
      const client = await getMediaStudioClient();
      const next = await client.stopServer(
        selectedWorkspace ? { workspace: selectedWorkspace } : undefined
      );
      handleStatusUpdate(next);
      toast.info('ComfyUI motoru durduruldu');
    } catch (error) {
      toast.error('Motor durdurulamadı', { description: errorMessage(error) });
    } finally {
      setBusyAction(null);
    }
  }, [handleStatusUpdate, selectedWorkspace]);

  const handleToggleAi = useCallback(
    async (action: 'pause' | 'resume') => {
      setBusyAction('toggleAi');
      try {
        const client = await getMediaStudioClient();
        const next = await client.toggleAiOnMain({ action });
        handleStatusUpdate(next);
        toast.success(
          action === 'pause'
            ? 'Sohbet AI duraklatıldı — GPU belleği açıldı'
            : 'Sohbet AI yeniden başlatıldı'
        );
      } catch (error) {
        toast.error('Sohbet AI durumu değiştirilemedi', { description: errorMessage(error) });
      } finally {
        setBusyAction(null);
      }
    },
    [handleStatusUpdate]
  );

  const handleRefresh = useCallback(async () => {
    setBusyAction('refresh');
    try {
      await Promise.all([fetchStatus(true), loadGallery()]);
    } finally {
      setBusyAction(null);
    }
  }, [fetchStatus, loadGallery]);

  const handleOpenComfyUi = useCallback(async (url: string) => {
    try {
      const client = await getMediaStudioClient();
      await client.openComfyUi({ url });
    } catch (error) {
      toast.error('ComfyUI arayüzü açılamadı', { description: errorMessage(error) });
    }
  }, []);

  const handleDownloadPreset = useCallback(
    async (presetId: MediaStudioPresetIdDto, includeFastLora: boolean) => {
      setBusyAction('download');
      try {
        const client = await getMediaStudioClient();
        const job = await client.downloadPreset({
          presetId,
          includeFastLora,
          ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
        });
        toast.info('Model indiriliyor', { description: job.label });
        void fetchStatus(true);
      } catch (error) {
        toast.error('İndirme başlatılamadı', { description: errorMessage(error) });
      } finally {
        setBusyAction(null);
      }
    },
    [fetchStatus, selectedWorkspace]
  );

  const handleDeletePreset = useCallback(
    async (presetId: MediaStudioPresetIdDto) => {
      setBusyAction('deletePreset');
      try {
        const client = await getMediaStudioClient();
        const next = await client.deletePreset({
          presetId,
          ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
        });
        handleStatusUpdate(next);
        toast.success('Model dosyaları temizlendi');
      } catch (error) {
        toast.error('Model silinemedi', { description: errorMessage(error) });
      } finally {
        setBusyAction(null);
      }
    },
    [handleStatusUpdate, selectedWorkspace]
  );

  const handleDownloadCustomLora = useCallback(
    async (url: string, fileName?: string) => {
      setBusyAction('downloadLora');
      try {
        const client = await getMediaStudioClient();
        const job = await client.downloadCustomLora({
          url,
          ...(fileName ? { fileName } : {}),
          ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
        });
        toast.info('Özel LoRA indiriliyor', { description: job.label });
        void fetchStatus(true);
      } catch (error) {
        toast.error('LoRA indirilemedi', { description: errorMessage(error) });
      } finally {
        setBusyAction(null);
      }
    },
    [fetchStatus, selectedWorkspace]
  );

  const handlePickImage = useCallback(async (slot: 'reference' | 'start' | 'end') => {
    try {
      const client = await getMediaStudioClient();
      const { path } = await client.pickImage();
      if (!path) return;
      setDraft((prev) => {
        if (slot === 'start') return { ...prev, startImagePath: path };
        if (slot === 'end') return { ...prev, endImagePath: path };
        const nextRefs = prev.referenceImagePaths.includes(path)
          ? prev.referenceImagePaths
          : [...prev.referenceImagePaths.slice(0, 3), path];
        return { ...prev, referenceImagePaths: nextRefs };
      });
    } catch (error) {
      toast.error('Görsel seçilemedi', { description: errorMessage(error) });
    }
  }, []);

  const handleGenerate = useCallback(async () => {
    const presetId = draft.presetId;
    if (!presetId) {
      toast.error('Lütfen bir model seçin');
      return;
    }
    const prompt = draft.prompt.trim();
    if (!prompt) {
      toast.error('Lütfen bir istem (prompt) yazın');
      return;
    }

    setBusyAction('generate');
    try {
      const client = await getMediaStudioClient();
      const video = isVideoMode(draft.mode);
      await client.generate({
        mode: draft.mode,
        presetId,
        prompt,
        ...(draft.negativePrompt.trim() ? { negativePrompt: draft.negativePrompt.trim() } : {}),
        width: draft.width,
        height: draft.height,
        steps: draft.steps,
        cfg: draft.cfg,
        ...(draft.seed !== null ? { seed: draft.seed } : {}),
        useFastLora: draft.useFastLora,
        ...(video ? { frames: draft.frames, fps: draft.fps, shift: draft.shift } : {}),
        ...(draft.mode === 'flux2_edit' && draft.referenceImagePaths.length > 0
          ? { referenceImagePaths: draft.referenceImagePaths }
          : {}),
        ...((draft.mode === 'wan22_i2v' ||
          draft.mode === 'wan22_flf2v' ||
          draft.mode === 'wan22_ti2v_5b') &&
        draft.startImagePath
          ? { startImagePath: draft.startImagePath }
          : {}),
        ...(draft.mode === 'wan22_flf2v' && draft.endImagePath
          ? { endImagePath: draft.endImagePath }
          : {}),
        ...(draft.loras.length > 0 ? { loras: draft.loras } : {}),
        ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
      });
      setStageTab('stage');
      void fetchStatus(false);
    } catch (error) {
      toast.error('Üretim başlatılamadı', { description: errorMessage(error) });
    } finally {
      setBusyAction(null);
    }
  }, [draft, fetchStatus, selectedWorkspace]);

  const handleCancelGeneration = useCallback(
    async (jobId?: string) => {
      setBusyAction('cancel');
      try {
        const client = await getMediaStudioClient();
        const next = await client.cancelGeneration(jobId ? { jobId } : undefined);
        handleStatusUpdate(next);
        toast.info('Üretim iptal edildi');
      } catch (error) {
        toast.error('Üretim iptal edilemedi', { description: errorMessage(error) });
      } finally {
        setBusyAction(null);
      }
    },
    [handleStatusUpdate]
  );

  const handleRevealOutput = useCallback(async (filePath: string) => {
    try {
      const client = await getMediaStudioClient();
      await client.revealOutput({ filePath });
    } catch (error) {
      toast.error('Dosya konumunda açılamadı', { description: errorMessage(error) });
    }
  }, []);

  const handleDeleteGalleryItem = useCallback(
    async (id: string) => {
      try {
        const client = await getMediaStudioClient();
        const res = await client.deleteGalleryItem({ id });
        if (res.deleted) {
          toast.success('Çıktı silindi');
          void loadGallery();
        }
      } catch (error) {
        toast.error('Çıktı silinemedi', { description: errorMessage(error) });
      }
    },
    [loadGallery]
  );

  const handleImageToVideo = useCallback(
    (item: MediaStudioGalleryItemDto) => {
      const picked = catalog
        ? pickDefaultPreset(catalog.presets, 'wan22_i2v', status?.installedPresets ?? [])
        : null;
      setDraft((prev) => {
        const base: StudioComposerDraft = {
          ...prev,
          mode: 'wan22_i2v',
          startImagePath: item.filePath,
          prompt: item.prompt,
        };
        return picked ? applyPresetDefaults(base, picked) : base;
      });
      setStageTab('stage');
      toast.info('Görsel Wan 2.2 video formuna aktarıldı');
    },
    [catalog, status?.installedPresets]
  );

  const handleImageToEdit = useCallback(
    (item: MediaStudioGalleryItemDto) => {
      const picked = catalog
        ? pickDefaultPreset(catalog.presets, 'flux2_edit', status?.installedPresets ?? [])
        : null;
      setDraft((prev) => {
        const base: StudioComposerDraft = {
          ...prev,
          mode: 'flux2_edit',
          referenceImagePaths: [item.filePath],
          prompt: item.prompt,
        };
        return picked ? applyPresetDefaults(base, picked) : base;
      });
      setStageTab('stage');
      toast.info('Görsel FLUX.2 düzenleme formuna aktarıldı');
    },
    [catalog, status?.installedPresets]
  );

  const handleRestoreSettings = useCallback((item: MediaStudioGalleryItemDto) => {
    setDraft((prev) => ({
      ...prev,
      mode: item.mode,
      presetId: item.presetId,
      prompt: item.prompt,
      negativePrompt: item.negativePrompt ?? '',
      width: item.width ?? prev.width,
      height: item.height ?? prev.height,
      steps: item.steps,
      cfg: item.cfg,
      seed: item.seed,
      useFastLora: item.useFastLora,
      fps: item.fps ? Math.round(item.fps) : prev.fps,
    }));
    toast.info('Üretim ayarları forma aktarıldı');
  }, []);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background text-foreground">
      <StudioHeader
        status={status}
        catalog={catalog}
        selectedWorkspace={selectedWorkspace}
        busyAction={busyAction}
        onSelectWorkspace={handleSelectWorkspace}
        onSpawnDedicatedG4={() => void handleSpawnDedicatedG4()}
        onBootstrap={() => void handleBootstrap()}
        onStopServer={() => void handleStopServer()}
        onToggleAi={(action) => void handleToggleAi(action)}
        onRefresh={() => void handleRefresh()}
        onOpenComfyUi={(url) => void handleOpenComfyUi(url)}
      />

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
        <StudioComposer
          catalog={catalog}
          status={status}
          draft={draft}
          busyAction={busyAction}
          onChangeMode={handleChangeMode}
          onChangePreset={handleChangePreset}
          onUpdateDraft={handleUpdateDraft}
          onPickImage={(slot) => void handlePickImage(slot)}
          onGenerate={() => void handleGenerate()}
          onBootstrap={() => void handleBootstrap()}
          onDownloadPreset={(presetId, includeFastLora) =>
            void handleDownloadPreset(presetId, includeFastLora)
          }
          onPauseAi={() => void handleToggleAi('pause')}
          onOpenModelsTab={() => setStageTab('models')}
        />

        <StudioStage
          activeTab={stageTab}
          onChangeTab={setStageTab}
          catalog={catalog}
          status={status}
          gallery={gallery}
          selectedItemId={selectedItemId}
          busyAction={busyAction}
          onSelectItem={setSelectedItemId}
          onImageToVideo={handleImageToVideo}
          onImageToEdit={handleImageToEdit}
          onRestoreSettings={handleRestoreSettings}
          onRevealOutput={(filePath) => void handleRevealOutput(filePath)}
          onDeleteGalleryItem={(id) => void handleDeleteGalleryItem(id)}
          onCancelGeneration={(jobId) => void handleCancelGeneration(jobId)}
          onBootstrap={() => void handleBootstrap()}
          onDownloadPreset={(presetId, includeFastLora) =>
            void handleDownloadPreset(presetId, includeFastLora)
          }
          onDeletePreset={(presetId) => void handleDeletePreset(presetId)}
          onDownloadCustomLora={(url, fileName) =>
            void handleDownloadCustomLora(url, fileName)
          }
        />
      </div>
    </div>
  );
}
