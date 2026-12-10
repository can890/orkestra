import { describe, expect, it } from 'vitest';
import type {
  MediaStudioGalleryItemDto,
  MediaStudioPresetSpecDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';
import {
  actualDurationSec,
  assessPresetReadiness,
  closestAspectId,
  createInitialDraft,
  effectiveCfg,
  effectiveSteps,
  fileBaseName,
  formatBytes,
  formatDuration,
  formatGb,
  formatSeconds,
  framesFor,
  groupGalleryByDay,
  IMAGE_ASPECTS,
  isDownloadActive,
  isGenerationActive,
  isVideoMode,
  modeDisplayLabel,
  pickDefaultImagePreset,
  pickDefaultVideoTier,
  planModelSwap,
  presetTitles,
  resolveDimensions,
  resolveMode,
  resolvePresetId,
  VIDEO_ASPECTS,
  videoTierOfPreset,
} from './studio-helpers';

const SAMPLE_PRESETS: MediaStudioPresetSpecDto[] = [
  {
    id: 'flux2-dev-fp8',
    family: 'flux2',
    modes: ['flux2_txt2img', 'flux2_edit'],
    name: 'FLUX.2 Dev 32B FP8',
    description: 'Dengeli hız ve yüksek kalite.',
    precision: 'FP8',
    minVramGb: 32,
    totalSizeGb: 36,
    defaultWidth: 1024,
    defaultHeight: 1024,
    defaultSteps: 28,
    defaultCfg: 3.5,
    supportsFastLora: true,
    fastLoraSteps: 8,
    fastLoraCfg: 2.5,
    recommended: true,
    files: [
      {
        folder: 'diffusion_models',
        filename: 'flux2_dev_fp8mixed.safetensors',
        url: 'https://huggingface.co/Comfy-Org/flux2-dev/resolve/main/flux2_dev_fp8mixed.safetensors',
        sizeGb: 32,
      },
    ],
  },
  {
    id: 'flux2-dev-bf16',
    family: 'flux2',
    modes: ['flux2_txt2img', 'flux2_edit'],
    name: 'FLUX.2 Dev 32B BF16',
    description: 'Tam hassasiyet.',
    precision: 'BF16',
    minVramGb: 64,
    totalSizeGb: 68,
    defaultWidth: 1024,
    defaultHeight: 1024,
    defaultSteps: 28,
    defaultCfg: 3.5,
    supportsFastLora: true,
    fastLoraSteps: 8,
    files: [
      {
        folder: 'diffusion_models',
        filename: 'flux2_dev_bf16.safetensors',
        url: 'https://huggingface.co/black-forest-labs/FLUX.2-dev/resolve/main/flux2_dev_bf16.safetensors',
        sizeGb: 64,
      },
    ],
  },
  {
    id: 'wan22-i2v-14b-fp16',
    family: 'wan22',
    modes: ['wan22_i2v', 'wan22_flf2v'],
    name: 'Wan 2.2 A14B I2V FP16',
    description: 'Sinematik görselden video.',
    precision: 'FP16',
    minVramGb: 48,
    totalSizeGb: 58,
    defaultWidth: 1280,
    defaultHeight: 720,
    defaultSteps: 20,
    defaultCfg: 3.5,
    defaultFrames: 81,
    defaultFps: 16,
    supportsFastLora: true,
    fastLoraSteps: 4,
    fastLoraCfg: 1,
    recommended: true,
    files: [
      {
        folder: 'diffusion_models',
        filename: 'wan22_i2v_high_noise.safetensors',
        url: 'https://github.com/Wan-Video/Wan2.2/releases/download/v2.2/wan22.safetensors',
        sizeGb: 28,
      },
    ],
  },
  {
    id: 'wan22-ti2v-5b-fp16',
    family: 'wan22',
    modes: ['wan22_ti2v_5b'],
    name: 'Wan 2.2 5B',
    description: 'Hızlı 720p video.',
    precision: 'FP16',
    minVramGb: 16,
    totalSizeGb: 14,
    defaultWidth: 1280,
    defaultHeight: 720,
    defaultSteps: 24,
    defaultCfg: 5,
    defaultFrames: 81,
    defaultFps: 24,
    supportsFastLora: false,
    files: [],
  },
];

function makeStatus(overrides: Partial<MediaStudioStatusDto> = {}): MediaStudioStatusDto {
  return {
    phase: 'ready',
    stageLabel: 'Hazır',
    error: null,
    workspaceId: 'main',
    session: 'main',
    workspaces: [],
    comfyInstalled: true,
    comfyRunning: true,
    comfyVersion: 'v0.48.0',
    comfyUrl: 'http://127.0.0.1:8188',
    localPort: 8188,
    gpuName: 'NVIDIA RTX PRO 6000 Blackwell',
    vramTotalMb: 97_887,
    vramUsedMb: 4_096,
    diskFreeGb: 180,
    diskTotalGb: 250,
    aiRunningOnTarget: false,
    installedPresets: ['flux2-dev-fp8'],
    installedFastLoras: ['flux2-dev-fp8'],
    installedCustomLoras: [],
    activeDownload: null,
    activeGeneration: null,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeItem(
  id: string,
  createdAt: number,
  kind: 'image' | 'video' = 'image'
): MediaStudioGalleryItemDto {
  return {
    id,
    kind,
    filePath: `/tmp/${id}.png`,
    fileName: `${id}.png`,
    mimeType: 'image/png',
    sizeBytes: 1024,
    width: 1024,
    height: 1024,
    durationSec: null,
    fps: null,
    mode: kind === 'video' ? 'wan22_t2v' : 'flux2_txt2img',
    presetId: kind === 'video' ? 'wan22-t2v-14b-fp16' : 'flux2-dev-fp8',
    prompt: id,
    negativePrompt: null,
    seed: 1,
    steps: 20,
    cfg: 4,
    useFastLora: false,
    createdAt,
  };
}

describe('studio-helpers', () => {
  describe('mode and preset resolution', () => {
    it('derives the ComfyUI mode from kind, attachments and video tier', () => {
      const image = createInitialDraft('image');
      expect(resolveMode(image)).toBe('flux2_txt2img');
      expect(resolveMode({ ...image, referenceImagePaths: ['/a.png'] })).toBe('flux2_edit');

      const video = createInitialDraft('video');
      expect(resolveMode(video)).toBe('wan22_t2v');
      expect(resolveMode({ ...video, startImagePath: '/a.png' })).toBe('wan22_i2v');
      expect(resolveMode({ ...video, startImagePath: '/a.png', endImagePath: '/b.png' })).toBe(
        'wan22_flf2v'
      );
      expect(resolveMode({ ...video, videoTier: 'fast', startImagePath: '/a.png' })).toBe(
        'wan22_ti2v_5b'
      );
      expect(resolveMode({ ...video, videoTier: 'fast' })).toBe('wan22_ti2v_5b');
    });

    it('maps video tiers to text or image presets', () => {
      const video = createInitialDraft('video');
      expect(resolvePresetId(video)).toBe('wan22-t2v-14b-fp16');
      expect(resolvePresetId({ ...video, startImagePath: '/a.png' })).toBe('wan22-i2v-14b-fp16');
      expect(resolvePresetId({ ...video, videoTier: 'balanced' })).toBe('wan22-t2v-14b-fp8');
      expect(resolvePresetId({ ...video, videoTier: 'balanced', startImagePath: '/a.png' })).toBe(
        'wan22-i2v-14b-fp8'
      );
      expect(resolvePresetId({ ...video, videoTier: 'fast', startImagePath: '/a.png' })).toBe(
        'wan22-ti2v-5b-fp16'
      );
      expect(
        resolvePresetId({ ...createInitialDraft('image'), imagePresetId: 'flux2-klein-4b' })
      ).toBe('flux2-klein-4b');
      expect(videoTierOfPreset('wan22-i2v-14b-fp8')).toBe('balanced');
      expect(videoTierOfPreset('wan22-ti2v-5b-fp16')).toBe('fast');
      expect(videoTierOfPreset('flux2-dev-fp8')).toBeNull();
    });

    it('picks installed defaults before recommended ones', () => {
      expect(pickDefaultImagePreset(SAMPLE_PRESETS, [])).toBe('flux2-dev-fp8');
      expect(pickDefaultImagePreset(SAMPLE_PRESETS, ['flux2-dev-bf16'])).toBe('flux2-dev-bf16');
      expect(pickDefaultImagePreset(SAMPLE_PRESETS, ['flux2-dev-bf16', 'flux2-dev-fp8'])).toBe(
        'flux2-dev-fp8'
      );
      expect(pickDefaultVideoTier([])).toBe('full');
      expect(pickDefaultVideoTier(['wan22-ti2v-5b-fp16'])).toBe('fast');
      expect(pickDefaultVideoTier(['wan22-i2v-14b-fp8', 'wan22-ti2v-5b-fp16'])).toBe('balanced');
      expect(pickDefaultVideoTier(['wan22-t2v-14b-fp16', 'wan22-ti2v-5b-fp16'])).toBe('full');
    });

    it('uses preset defaults unless the user overrides steps or guidance', () => {
      const preset = SAMPLE_PRESETS[0]!;
      const draft = createInitialDraft('image');
      expect(effectiveSteps(draft, preset)).toBe(28);
      expect(effectiveCfg(draft, preset)).toBe(3.5);
      expect(effectiveSteps({ ...draft, useFastLora: true }, preset)).toBe(8);
      expect(effectiveCfg({ ...draft, useFastLora: true }, preset)).toBe(2.5);
      expect(effectiveSteps({ ...draft, useFastLora: true, stepsOverride: 12 }, preset)).toBe(12);
      expect(effectiveCfg({ ...draft, cfgOverride: 6 }, preset)).toBe(6);
      // Hızlı mod desteklemeyen modelde hızlı anahtarı etkisizdir.
      expect(effectiveSteps({ ...draft, useFastLora: true }, SAMPLE_PRESETS[3]!)).toBe(24);
    });
  });

  describe('model swap planning', () => {
    it('only switches when the chosen model is already installed', () => {
      expect(
        planModelSwap(SAMPLE_PRESETS, ['flux2-dev-fp8', 'flux2-dev-bf16'], 'flux2-dev-bf16')
      ).toEqual({ download: null, remove: [] });
    });

    it('removes installed models of the same kind before downloading the new one', () => {
      const installed = ['flux2-dev-fp8', 'wan22-i2v-14b-fp16'] as const;
      expect(planModelSwap(SAMPLE_PRESETS, installed, 'flux2-dev-bf16')).toEqual({
        download: 'flux2-dev-bf16',
        remove: ['flux2-dev-fp8'],
      });
      expect(planModelSwap(SAMPLE_PRESETS, installed, 'wan22-ti2v-5b-fp16')).toEqual({
        download: 'wan22-ti2v-5b-fp16',
        remove: ['wan22-i2v-14b-fp16'],
      });
      // Aynı kademenin diğer sürümü korunur.
      expect(
        planModelSwap(SAMPLE_PRESETS, installed, 'wan22-ti2v-5b-fp16', ['wan22-i2v-14b-fp16'])
      ).toEqual({ download: 'wan22-ti2v-5b-fp16', remove: [] });
      expect(planModelSwap(SAMPLE_PRESETS, [], 'flux2-dev-bf16')).toEqual({
        download: 'flux2-dev-bf16',
        remove: [],
      });
    });

    it('lists unique friendly names for removed models', () => {
      expect(presetTitles(['wan22-t2v-14b-fp16', 'wan22-i2v-14b-fp16'])).toBe('Wan 2.2 Tam Kalite');
      expect(presetTitles(['flux2-dev-fp8', 'flux2-klein-4b'])).toBe('FLUX.2 Dev, FLUX.2 Klein 4B');
    });
  });

  describe('dimensions and durations', () => {
    it('resolves image and video dimensions from aspect and quality', () => {
      const image = createInitialDraft('image');
      expect(resolveDimensions(image)).toEqual({ width: 1024, height: 1024 });
      expect(resolveDimensions({ ...image, imageAspect: '9:16' })).toEqual({
        width: 768,
        height: 1344,
      });
      const video = createInitialDraft('video');
      expect(resolveDimensions(video)).toEqual({ width: 1280, height: 720 });
      expect(resolveDimensions({ ...video, videoAspect: '9:16', videoQuality: '480p' })).toEqual({
        width: 480,
        height: 832,
      });
      expect(resolveDimensions({ ...video, videoAspect: 'bilinmeyen' })).toEqual({
        width: 1280,
        height: 720,
      });
    });

    it('keeps Wan frame counts on the 4n+1 grid within limits', () => {
      expect(framesFor(3, 16)).toBe(49);
      expect(framesFor(5, 16)).toBe(81);
      expect(framesFor(7, 16)).toBe(113);
      expect(framesFor(5, 24)).toBe(121);
      expect(framesFor(7, 24)).toBe(161);
      expect(framesFor(0.5, 16)).toBe(17);
      for (const frames of [framesFor(3, 24), framesFor(5, 24), framesFor(7, 24)]) {
        expect((frames - 1) % 4).toBe(0);
      }
      expect(actualDurationSec(5, 16)).toBe(5);
      expect(actualDurationSec(7, 24)).toBeCloseTo(6.67, 1);
      expect(formatSeconds(5)).toBe('5 sn');
      expect(formatSeconds(6.666)).toBe('6,7 sn');
    });

    it('finds the closest aspect for an existing output', () => {
      expect(closestAspectId(1344, 768, IMAGE_ASPECTS)).toBe('16:9');
      expect(closestAspectId(900, 1200, IMAGE_ASPECTS)).toBe('3:4');
      expect(closestAspectId(1024, 1024, VIDEO_ASPECTS)).toBe('1:1');
      expect(closestAspectId(768, 1344, VIDEO_ASPECTS)).toBe('9:16');
      expect(closestAspectId(null, null, VIDEO_ASPECTS)).toBe('16:9');
    });
  });

  describe('gallery grouping', () => {
    it('groups newest first by day with Turkish labels', () => {
      const now = new Date(2026, 11, 11, 15, 0, 0).getTime();
      const groups = groupGalleryByDay(
        [
          makeItem('dun', new Date(2026, 11, 10, 22, 0).getTime()),
          makeItem('bugun-eski', new Date(2026, 11, 11, 9, 0).getTime()),
          makeItem('bugun-yeni', new Date(2026, 11, 11, 14, 0).getTime(), 'video'),
          makeItem('eski', new Date(2026, 10, 2, 12, 0).getTime()),
        ],
        now
      );
      expect(groups.map((group) => group.label)).toEqual(['Bugün', 'Dün', '2 Kasım']);
      expect(groups[0]!.items.map((item) => item.id)).toEqual(['bugun-yeni', 'bugun-eski']);
    });
  });

  describe('assessPresetReadiness', () => {
    it('reports ready state with zero warnings when installed and resources are sufficient', () => {
      const readiness = assessPresetReadiness(SAMPLE_PRESETS[0]!, makeStatus());
      expect(readiness.installed).toBe(true);
      expect(readiness.fastLoraInstalled).toBe(true);
      expect(readiness.needsAiPause).toBe(false);
      expect(readiness.vramWarning).toBeNull();
      expect(readiness.diskWarning).toBeNull();
    });

    it('detects when chat AI occupies VRAM and recommends pausing AI', () => {
      const status = makeStatus({
        vramTotalMb: 97_887,
        vramUsedMb: 76_000,
        aiRunningOnTarget: true,
      });
      const readiness = assessPresetReadiness(SAMPLE_PRESETS[2]!, status);
      expect(readiness.needsAiPause).toBe(true);
      expect(readiness.vramWarning).toContain('Sohbet modeli');
    });

    it('warns when total GPU memory is too small even without chat AI', () => {
      const status = makeStatus({
        vramTotalMb: 24 * 1024,
        vramUsedMb: 1 * 1024,
        aiRunningOnTarget: false,
      });
      const readiness = assessPresetReadiness(SAMPLE_PRESETS[1]!, status);
      expect(readiness.needsAiPause).toBe(false);
      expect(readiness.vramWarning).toContain('24 GB');
      expect(readiness.vramWarning).toContain('hafif');
    });

    it('warns on low disk space only when model is not yet installed', () => {
      const lowDiskNotInstalled = assessPresetReadiness(
        SAMPLE_PRESETS[1]!,
        makeStatus({ diskFreeGb: 20 })
      );
      expect(lowDiskNotInstalled.installed).toBe(false);
      expect(lowDiskNotInstalled.diskWarning).toContain('Diskte yer yok');

      const lowDiskInstalled = assessPresetReadiness(
        SAMPLE_PRESETS[0]!,
        makeStatus({ diskFreeGb: 10 })
      );
      expect(lowDiskInstalled.installed).toBe(true);
      expect(lowDiskInstalled.diskWarning).toBeNull();
    });
  });

  describe('formatting helpers', () => {
    it('formats sizes, durations and labels cleanly', () => {
      expect(formatGb(96)).toBe('96 GB');
      expect(formatGb(12.46)).toBe('12.5 GB');
      expect(formatGb(145.6)).toBe('146 GB');
      expect(formatGb(null)).toBe('—');

      expect(formatBytes(512)).toBe('512 B');
      expect(formatBytes(15 * 1024)).toBe('15 KB');
      expect(formatBytes(3.5 * 1024 * 1024)).toBe('3.5 MB');

      expect(formatDuration(42_000)).toBe('42 sn');
      expect(formatDuration(135_000)).toBe('2 dk 15 sn');
      expect(formatDuration(3_900_000)).toBe('1 sa 5 dk');
      expect(formatDuration(null)).toBe('—');

      expect(fileBaseName('/Users/selim/Pictures/hero.png')).toBe('hero.png');
      expect(modeDisplayLabel('wan22_flf2v')).toBe('İlk ve son kareden video');
      expect(isVideoMode('wan22_ti2v_5b')).toBe(true);
      expect(isVideoMode('flux2_edit')).toBe(false);
    });

    it('detects active generation and download job states', () => {
      const job = {
        jobId: '1',
        promptId: null,
        mode: 'flux2_txt2img' as const,
        presetId: 'flux2-dev-fp8' as const,
        prompt: 'test',
        progressPct: 40,
        step: 4,
        totalSteps: 10,
        stageLabel: 'Üretiliyor',
        error: null,
        output: null,
        startedAt: 0,
        finishedAt: null,
      };
      expect(isGenerationActive({ ...job, status: 'running' })).toBe(true);
      expect(isGenerationActive({ ...job, status: 'completed' })).toBe(false);
      expect(
        isDownloadActive({
          jobId: 'd1',
          presetId: 'flux2-dev-fp8',
          label: 'FLUX.2',
          status: 'queued',
          progressPct: null,
          currentFile: null,
          logTail: '',
          error: null,
          startedAt: 0,
          finishedAt: null,
        })
      ).toBe(true);
      expect(isDownloadActive(null)).toBe(false);
    });
  });
});
