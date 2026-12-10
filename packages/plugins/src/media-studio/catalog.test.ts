import { describe, expect, it } from 'vitest';
import {
  COMFYUI_TARGET_VERSION,
  MEDIA_STUDIO_PRESETS,
  getMediaStudioPreset,
  isFastLoraInstalled,
  isPresetInstalled,
  modelFileRelativePath,
  planPresetFileDeletion,
  presetRequiredDiskGb,
  recommendPresetForHardware,
} from './catalog';

describe('media-studio catalog', () => {
  it('defines all 9 verified ungated presets with unique IDs and valid file specs', () => {
    expect(COMFYUI_TARGET_VERSION).toBe('v0.48.0');
    expect(MEDIA_STUDIO_PRESETS).toHaveLength(9);

    const ids = MEDIA_STUDIO_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const preset of MEDIA_STUDIO_PRESETS) {
      expect(getMediaStudioPreset(preset.id)).toBe(preset);
      expect(preset.files.length).toBeGreaterThanOrEqual(3);
      expect(preset.defaultWidth % 16).toBe(0);
      expect(preset.defaultHeight % 16).toBe(0);
      for (const file of preset.files) {
        expect(file.repo).toContain('/');
        expect(file.localName.endsWith('.safetensors')).toBe(true);
        expect(file.sizeGb).toBeGreaterThan(0);
      }
    }
  });

  it('recommends optimal presets across 96 GB G4, 40 GB A100, 23 GB L4, and low-disk hardware', () => {
    // 96 GB G4 + 200 GB disk -> recommended flagship presets
    expect(recommendPresetForHardware('flux2_txt2img', 96, 200)?.id).toBe('flux2-dev-fp8');
    expect(recommendPresetForHardware('wan22_t2v', 96, 200)?.id).toBe('wan22-t2v-14b-fp16');
    expect(recommendPresetForHardware('wan22_i2v', 96, 200)?.id).toBe('wan22-i2v-14b-fp16');
    expect(recommendPresetForHardware('wan22_flf2v', 96, 200)?.id).toBe('wan22-i2v-14b-fp16');

    // 40 GB A100 + 100 GB disk -> FP8 for Wan 2.2, FP8 Dev for FLUX.2
    expect(recommendPresetForHardware('flux2_txt2img', 40, 100)?.id).toBe('flux2-dev-fp8');
    expect(recommendPresetForHardware('wan22_t2v', 40, 100)?.id).toBe('wan22-t2v-14b-fp8');
    expect(recommendPresetForHardware('wan22_i2v', 40, 100)?.id).toBe('wan22-i2v-14b-fp8');

    // 23 GB L4 + 80 GB disk -> Klein 4B for FLUX.2, TI2V 5B for Wan 2.2 hybrid, undefined for 14B T2V
    expect(recommendPresetForHardware('flux2_txt2img', 23, 80)?.id).toBe('flux2-klein-4b');
    expect(recommendPresetForHardware('wan22_ti2v_5b', 23, 80)?.id).toBe('wan22-ti2v-5b-fp16');
    expect(recommendPresetForHardware('wan22_t2v', 23, 80)).toBeUndefined();

    // Low disk (20 GB free on 96 GB G4) -> falls back to compact presets that fit disk
    expect(recommendPresetForHardware('flux2_txt2img', 96, 20)?.id).toBe('flux2-klein-4b');
    expect(recommendPresetForHardware('wan22_ti2v_5b', 96, 20)?.id).toBe('wan22-ti2v-5b-fp16');
    expect(recommendPresetForHardware('flux2_txt2img', 96, 5)).toBeUndefined();
  });

  it('tracks installed files, fast LoRAs, and remaining required disk size accurately', () => {
    const fluxFp8 = getMediaStudioPreset('flux2-dev-fp8')!;
    const requiredOnly = fluxFp8.files.filter((f) => !f.optional).map(modelFileRelativePath);
    const allFiles = fluxFp8.files.map(modelFileRelativePath);

    expect(isPresetInstalled(fluxFp8, [])).toBe(false);
    expect(isPresetInstalled(fluxFp8, requiredOnly)).toBe(true);
    expect(isFastLoraInstalled(fluxFp8, requiredOnly)).toBe(false);
    expect(isFastLoraInstalled(fluxFp8, allFiles)).toBe(true);

    // Full download includes optional Turbo LoRA when includeFastLora=true
    expect(presetRequiredDiskGb(fluxFp8, [], true)).toBe(56.59);
    expect(presetRequiredDiskGb(fluxFp8, [], false)).toBe(53.83);
    // Only fast LoRA remaining if required files are already present
    expect(presetRequiredDiskGb(fluxFp8, requiredOnly, true)).toBe(2.76);
    expect(presetRequiredDiskGb(fluxFp8, requiredOnly, false)).toBe(0);
    expect(presetRequiredDiskGb(fluxFp8, allFiles, true)).toBe(0);

    // Dual fast LoRAs on Wan 2.2 14B T2V
    const wanT2v = getMediaStudioPreset('wan22-t2v-14b-fp16')!;
    const onlyHighLora = ['loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors'];
    const bothLoras = [
      'loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors',
      'loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors',
    ];
    expect(isFastLoraInstalled(wanT2v, onlyHighLora)).toBe(false);
    expect(isFastLoraInstalled(wanT2v, bothLoras)).toBe(true);
  });
  it('plans preset deletion while keeping files shared with installed or incoming presets', () => {
    const t2v = getMediaStudioPreset('wan22-t2v-14b-fp16')!;
    const i2v = getMediaStudioPreset('wan22-i2v-14b-fp16')!;
    const t2vFiles = t2v.files.map((file) => modelFileRelativePath(file));
    const i2vFiles = new Set(i2v.files.map((file) => modelFileRelativePath(file)));
    const shared = t2vFiles.filter((rel) => i2vFiles.has(rel));
    expect(shared.length).toBeGreaterThan(0);

    // Yalnızca silinecek paket kurulu: tüm dosyaları silinir.
    const alone = planPresetFileDeletion(t2v, t2vFiles);
    expect(alone.toDelete.sort()).toEqual([...t2vFiles].sort());
    expect(alone.keptSharedFiles).toEqual([]);

    // Ardından indirilecek paketin ortak dosyaları korunur.
    const keepIncoming = planPresetFileDeletion(t2v, t2vFiles, ['wan22-i2v-14b-fp16']);
    expect(keepIncoming.keptSharedFiles.sort()).toEqual([...shared].sort());
    expect(keepIncoming.toDelete.some((rel) => i2vFiles.has(rel))).toBe(false);
    expect(keepIncoming.toDelete.length + keepIncoming.keptSharedFiles.length).toBe(
      t2vFiles.length
    );

    // Kurulu başka paketin kullandığı dosyalar da korunur.
    const bothInstalled = planPresetFileDeletion(t2v, [...t2vFiles, ...i2vFiles]);
    expect(bothInstalled.keptSharedFiles.sort()).toEqual([...shared].sort());

    // Diskte olmayan dosyalar listeye girmez.
    expect(planPresetFileDeletion(t2v, [])).toEqual({ toDelete: [], keptSharedFiles: [] });
  });
});
