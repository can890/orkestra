import { describe, expect, it } from 'vitest';
import type {
  MediaStudioPresetSpecDto,
  MediaStudioStatusDto,
} from '@core/features/media-studio/api/model';
import {
  assessPresetReadiness,
  extractSourceRepoLabel,
  fileBaseName,
  FLUX2_RESOLUTION_PRESETS,
  formatBytes,
  formatDuration,
  formatGb,
  isDownloadActive,
  isGenerationActive,
  isVideoMode,
  modeDisplayLabel,
  pickDefaultPreset,
  presetsForMode,
  resolutionPresetsForMode,
  WAN22_DURATION_PRESETS,
  WAN22_RESOLUTION_PRESETS,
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

describe('studio-helpers', () => {
  describe('resolution and duration presets', () => {
    it('returns FLUX.2 presets for image modes and Wan 2.2 presets for video modes', () => {
      expect(isVideoMode('flux2_txt2img')).toBe(false);
      expect(isVideoMode('flux2_edit')).toBe(false);
      expect(isVideoMode('wan22_t2v')).toBe(true);
      expect(isVideoMode('wan22_i2v')).toBe(true);
      expect(isVideoMode('wan22_flf2v')).toBe(true);
      expect(isVideoMode('wan22_ti2v_5b')).toBe(true);

      expect(resolutionPresetsForMode('flux2_txt2img')).toEqual(FLUX2_RESOLUTION_PRESETS);
      expect(resolutionPresetsForMode('wan22_i2v')).toEqual(WAN22_RESOLUTION_PRESETS);
      expect(FLUX2_RESOLUTION_PRESETS.map((r) => `${r.width}x${r.height}`)).toEqual([
        '1024x1024',
        '1344x768',
        '768x1344',
        '1152x896',
        '896x1152',
      ]);
      expect(WAN22_DURATION_PRESETS.map((d) => d.frames)).toEqual([49, 81, 113]);
    });
  });

  describe('presetsForMode & pickDefaultPreset', () => {
    it('filters presets supporting the requested mode', () => {
      expect(presetsForMode(SAMPLE_PRESETS, 'flux2_edit').map((p) => p.id)).toEqual([
        'flux2-dev-fp8',
        'flux2-dev-bf16',
      ]);
      expect(presetsForMode(SAMPLE_PRESETS, 'wan22_flf2v').map((p) => p.id)).toEqual([
        'wan22-i2v-14b-fp16',
      ]);
      expect(presetsForMode(SAMPLE_PRESETS, 'wan22_t2v')).toEqual([]);
    });

    it('prefers installed preset, then recommended preset, then first matching', () => {
      expect(
        pickDefaultPreset(SAMPLE_PRESETS, 'flux2_txt2img', ['flux2-dev-bf16'])?.id
      ).toBe('flux2-dev-bf16');

      expect(
        pickDefaultPreset(SAMPLE_PRESETS, 'flux2_txt2img', [
          'flux2-dev-bf16',
          'flux2-dev-fp8',
        ])?.id
      ).toBe('flux2-dev-fp8');

      expect(pickDefaultPreset(SAMPLE_PRESETS, 'flux2_txt2img', [])?.id).toBe('flux2-dev-fp8');
      expect(pickDefaultPreset(SAMPLE_PRESETS, 'wan22_ti2v_5b', [])?.id).toBe(
        'wan22-ti2v-5b-fp16'
      );
      expect(pickDefaultPreset(SAMPLE_PRESETS, 'wan22_t2v', [])).toBeNull();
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
        vramUsedMb: 76_000, // ~21.4 GB free < 48 GB required
        aiRunningOnTarget: true,
      });
      const readiness = assessPresetReadiness(SAMPLE_PRESETS[2]!, status);
      expect(readiness.needsAiPause).toBe(true);
      expect(readiness.vramWarning).toContain('duraklat');
    });

    it('warns when total GPU VRAM is too small even without chat AI', () => {
      const status = makeStatus({
        vramTotalMb: 24 * 1024,
        vramUsedMb: 1 * 1024,
        aiRunningOnTarget: false,
      });
      const readiness = assessPresetReadiness(SAMPLE_PRESETS[1]!, status); // needs 64 GB
      expect(readiness.needsAiPause).toBe(false);
      expect(readiness.vramWarning).toContain('24 GB');
      expect(readiness.vramWarning).toContain('FP8');
    });

    it('warns on low disk space only when model is not yet installed', () => {
      const lowDiskNotInstalled = assessPresetReadiness(
        SAMPLE_PRESETS[1]!, // 68 GB, not installed
        makeStatus({ diskFreeGb: 20 })
      );
      expect(lowDiskNotInstalled.installed).toBe(false);
      expect(lowDiskNotInstalled.diskWarning).toContain('Yetersiz disk');

      const lowDiskInstalled = assessPresetReadiness(
        SAMPLE_PRESETS[0]!, // installed
        makeStatus({ diskFreeGb: 10 })
      );
      expect(lowDiskInstalled.installed).toBe(true);
      expect(lowDiskInstalled.diskWarning).toBeNull();
    });
  });

  describe('formatting and metadata helpers', () => {
    it('formats GB, bytes, durations, and source repos cleanly', () => {
      expect(formatGb(96)).toBe('96 GB');
      expect(formatGb(12.46)).toBe('12.5 GB');
      expect(formatGb(145.6)).toBe('146 GB');
      expect(formatGb(null)).toBe('—');

      expect(formatBytes(512)).toBe('512 B');
      expect(formatBytes(15 * 1024)).toBe('15 KB');
      expect(formatBytes(3.5 * 1024 * 1024)).toBe('3.5 MB');

      expect(formatDuration(42_000)).toBe('42 sn');
      expect(formatDuration(135_000)).toBe('2 dk 15 sn');
      expect(formatDuration(120_000)).toBe('2 dk');
      expect(formatDuration(3_900_000)).toBe('1 sa 5 dk');
      expect(formatDuration(null)).toBe('—');

      expect(extractSourceRepoLabel(SAMPLE_PRESETS[0]!)).toBe('Comfy-Org/flux2-dev');
      expect(extractSourceRepoLabel(SAMPLE_PRESETS[2]!)).toBe('Wan-Video/Wan2.2');
      expect(extractSourceRepoLabel(SAMPLE_PRESETS[3]!)).toBeNull();

      expect(fileBaseName('/Users/selim/Pictures/hero.png')).toBe('hero.png');
      expect(modeDisplayLabel('wan22_flf2v')).toBe('İlk–Son Kare (FLF2V)');
    });

    it('detects active generation and download job states', () => {
      expect(
        isGenerationActive({
          jobId: '1',
          promptId: null,
          mode: 'flux2_txt2img',
          presetId: 'flux2-dev-fp8',
          prompt: 'test',
          status: 'running',
          progressPct: 40,
          step: 4,
          totalSteps: 10,
          stageLabel: 'Üretiliyor',
          error: null,
          output: null,
          startedAt: 0,
          finishedAt: null,
        })
      ).toBe(true);
      expect(
        isGenerationActive({
          jobId: '1',
          promptId: null,
          mode: 'flux2_txt2img',
          presetId: 'flux2-dev-fp8',
          prompt: 'test',
          status: 'completed',
          progressPct: 100,
          step: 10,
          totalSteps: 10,
          stageLabel: 'Tamamlandı',
          error: null,
          output: null,
          startedAt: 0,
          finishedAt: 10,
        })
      ).toBe(false);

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
