export const COMFYUI_TARGET_VERSION = 'v0.48.0';
export const COMFYUI_REPO_URL = 'https://github.com/Comfy-Org/ComfyUI.git';
export const COMFYUI_REMOTE_DIR = '/content/ComfyUI';
export const COMFYUI_REMOTE_PORT = 8188;
export const COMFYUI_LOCAL_PORT = 18188;

export const DEFAULT_WAN22_NEGATIVE_PROMPT =
  '色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走, blurry, low quality, distorted anatomy, watermark, text, static frame';

export type MediaStudioMode =
  | 'flux2_txt2img'
  | 'flux2_edit'
  | 'wan22_t2v'
  | 'wan22_i2v'
  | 'wan22_flf2v'
  | 'wan22_ti2v_5b';

export type MediaStudioFamily = 'flux2' | 'wan22';

export type MediaStudioPresetId =
  | 'flux2-dev-fp8'
  | 'flux2-dev-bf16'
  | 'flux2-klein-9b-uncensored'
  | 'flux2-klein-4b'
  | 'wan22-t2v-14b-fp16'
  | 'wan22-t2v-14b-fp8'
  | 'wan22-i2v-14b-fp16'
  | 'wan22-i2v-14b-fp8'
  | 'wan22-ti2v-5b-fp16';

export type MediaStudioModelFileRole =
  | 'diffusion_high'
  | 'diffusion_low'
  | 'diffusion'
  | 'text_encoder'
  | 'vae'
  | 'lora_fast_high'
  | 'lora_fast_low'
  | 'lora_fast';

export type MediaStudioModelSubdir = 'diffusion_models' | 'text_encoders' | 'vae' | 'loras';

export interface MediaStudioModelFileSpec {
  role: MediaStudioModelFileRole;
  repo: string;
  remotePath: string;
  targetSubdir: MediaStudioModelSubdir;
  localName: string;
  sizeGb: number;
  optional?: boolean;
}

export interface MediaStudioPresetSpec {
  id: MediaStudioPresetId;
  family: MediaStudioFamily;
  name: string;
  badge: string;
  description: string;
  supportedModes: MediaStudioMode[];
  precision: 'BF16' | 'FP16' | 'FP8';
  minVramGb: number;
  diskGb: number;
  defaultSteps: number;
  fastSteps?: number;
  defaultCfg: number;
  fastCfg?: number;
  defaultFps?: number;
  defaultWidth: number;
  defaultHeight: number;
  recommended?: boolean;
  uncensoredNote?: string;
  sourceRepo: string;
  files: MediaStudioModelFileSpec[];
}

export const MEDIA_STUDIO_PRESETS: readonly MediaStudioPresetSpec[] = [
  {
    id: 'flux2-dev-fp8',
    family: 'flux2',
    name: 'FLUX.2 Dev 32B · Yüksek (FP8 Mixed)',
    badge: 'FP8 · Önerilen',
    description:
      'FLUX.2 Dev 32B dengeli FP8 karma hassasiyet paketi; metinden görsel ve çoklu referans düzenleme için yüksek kalite ve hız.',
    supportedModes: ['flux2_txt2img', 'flux2_edit'],
    precision: 'FP8',
    minVramGb: 40,
    diskGb: 54,
    defaultSteps: 20,
    fastSteps: 8,
    defaultCfg: 4,
    defaultWidth: 1024,
    defaultHeight: 1024,
    recommended: true,
    sourceRepo: 'Comfy-Org/flux2-dev',
    files: [
      {
        role: 'diffusion',
        repo: 'Comfy-Org/flux2-dev',
        remotePath: 'split_files/diffusion_models/flux2_dev_fp8mixed.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'flux2_dev_fp8mixed.safetensors',
        sizeGb: 35.46,
      },
      {
        role: 'text_encoder',
        repo: 'Comfy-Org/flux2-dev',
        remotePath: 'split_files/text_encoders/mistral_3_small_flux2_fp8.safetensors',
        targetSubdir: 'text_encoders',
        localName: 'mistral_3_small_flux2_fp8.safetensors',
        sizeGb: 18.03,
      },
      {
        role: 'vae',
        repo: 'Comfy-Org/flux2-dev',
        remotePath: 'split_files/vae/flux2-vae.safetensors',
        targetSubdir: 'vae',
        localName: 'flux2-vae.safetensors',
        sizeGb: 0.34,
      },
      {
        role: 'lora_fast',
        repo: 'Comfy-Org/flux2-dev',
        remotePath: 'split_files/loras/Flux2TurboComfyv2.safetensors',
        targetSubdir: 'loras',
        localName: 'Flux2TurboComfyv2.safetensors',
        sizeGb: 2.76,
        optional: true,
      },
    ],
  },
  {
    id: 'flux2-dev-bf16',
    family: 'flux2',
    name: 'FLUX.2 Dev 32B · Tam Kalite (BF16)',
    badge: 'BF16 · Stüdyo',
    description:
      'G4 Blackwell (96 GB VRAM) için tam hassasiyetli FLUX.2 Dev 32B BF16 paketi; en yüksek detay ve tipografi doğruluğu.',
    supportedModes: ['flux2_txt2img', 'flux2_edit'],
    precision: 'BF16',
    minVramGb: 88,
    diskGb: 101,
    defaultSteps: 24,
    fastSteps: 8,
    defaultCfg: 4,
    defaultWidth: 1024,
    defaultHeight: 1024,
    sourceRepo: 'unsloth/FLUX.2-dev',
    files: [
      {
        role: 'diffusion',
        repo: 'unsloth/FLUX.2-dev',
        remotePath: 'flux2-dev.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'flux2-dev.safetensors',
        sizeGb: 64.45,
      },
      {
        role: 'text_encoder',
        repo: 'Comfy-Org/flux2-dev',
        remotePath: 'split_files/text_encoders/mistral_3_small_flux2_bf16.safetensors',
        targetSubdir: 'text_encoders',
        localName: 'mistral_3_small_flux2_bf16.safetensors',
        sizeGb: 35.58,
      },
      {
        role: 'vae',
        repo: 'Comfy-Org/flux2-dev',
        remotePath: 'split_files/vae/flux2-vae.safetensors',
        targetSubdir: 'vae',
        localName: 'flux2-vae.safetensors',
        sizeGb: 0.34,
      },
      {
        role: 'lora_fast',
        repo: 'Comfy-Org/flux2-dev',
        remotePath: 'split_files/loras/Flux2TurboComfyv2.safetensors',
        targetSubdir: 'loras',
        localName: 'Flux2TurboComfyv2.safetensors',
        sizeGb: 2.76,
        optional: true,
      },
    ],
  },
  {
    id: 'flux2-klein-9b-uncensored',
    family: 'flux2',
    name: 'FLUX.2 Klein 9B · Sansürsüz',
    badge: 'Sansürsüz · 9B',
    description:
      'FLUX.2 Klein 9B tabanlı sansürsüz topluluk modeli; 24 GB ve üzeri GPU makinelerinde hızlı görsel üretimi ve düzenleme.',
    supportedModes: ['flux2_txt2img', 'flux2_edit'],
    precision: 'BF16',
    minVramGb: 24,
    diskGb: 35,
    defaultSteps: 20,
    defaultCfg: 4,
    defaultWidth: 1024,
    defaultHeight: 1024,
    uncensoredNote: 'Sansürsüz topluluk sürümü',
    sourceRepo: 'darknight9121/FLUX.2-klein-base-9B-bucket-uncensored',
    files: [
      {
        role: 'diffusion',
        repo: 'darknight9121/FLUX.2-klein-base-9B-bucket-uncensored',
        remotePath: 'flux-2-klein-base-9b.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'flux-2-klein-base-9b-uncensored.safetensors',
        sizeGb: 18.16,
      },
      {
        role: 'text_encoder',
        repo: 'darknight9121/FLUX.2-klein-base-9B-bucket-uncensored',
        remotePath: 'text_encoder/model.safetensors',
        targetSubdir: 'text_encoders',
        localName: 'flux2_klein_9b_uncensored_te.safetensors',
        sizeGb: 16.38,
      },
      {
        role: 'vae',
        repo: 'Comfy-Org/flux2-dev',
        remotePath: 'split_files/vae/flux2-vae.safetensors',
        targetSubdir: 'vae',
        localName: 'flux2-vae.safetensors',
        sizeGb: 0.34,
      },
    ],
  },
  {
    id: 'flux2-klein-4b',
    family: 'flux2',
    name: 'FLUX.2 Klein 4B · Ultra Hızlı (L4 Uyumlu)',
    badge: '4B · L4 Uyumlu',
    description:
      'Düşük VRAM ve disk kullanan kompakt FLUX.2 Klein 4B paketi; L4 ve daha küçük makinelerde saniyeler içinde görsel üretir.',
    supportedModes: ['flux2_txt2img', 'flux2_edit'],
    precision: 'FP16',
    minVramGb: 12,
    diskGb: 12,
    defaultSteps: 8,
    defaultCfg: 4,
    defaultWidth: 1024,
    defaultHeight: 1024,
    sourceRepo: 'Comfy-Org/flux2-klein',
    files: [
      {
        role: 'diffusion',
        repo: 'Comfy-Org/flux2-klein',
        remotePath: 'split_files/diffusion_models/flux-2-klein-4b.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'flux-2-klein-4b.safetensors',
        sizeGb: 7.75,
      },
      {
        role: 'text_encoder',
        repo: 'Comfy-Org/flux2-klein',
        remotePath: 'split_files/text_encoders/qwen_3_4b_fp4_flux2.safetensors',
        targetSubdir: 'text_encoders',
        localName: 'qwen_3_4b_fp4_flux2.safetensors',
        sizeGb: 3.85,
      },
      {
        role: 'vae',
        repo: 'Comfy-Org/flux2-klein',
        remotePath: 'split_files/vae/flux2-vae.safetensors',
        targetSubdir: 'vae',
        localName: 'flux2-vae.safetensors',
        sizeGb: 0.34,
      },
    ],
  },
  {
    id: 'wan22-t2v-14b-fp16',
    family: 'wan22',
    name: 'Wan 2.2 A14B MoE · Metinden Video Tam Kalite (FP16)',
    badge: 'FP16 · Önerilen',
    description:
      'Çift uzmanlı (High/Low Noise) Wan 2.2 A14B MoE tam kalite metinden video paketi; 720p sinematik hareket ve 4 adımlı LightX2V desteği.',
    supportedModes: ['wan22_t2v'],
    precision: 'FP16',
    minVramGb: 70,
    diskGb: 69,
    defaultSteps: 20,
    fastSteps: 4,
    defaultCfg: 3.5,
    fastCfg: 1,
    defaultFps: 16,
    defaultWidth: 1280,
    defaultHeight: 720,
    recommended: true,
    sourceRepo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
    files: [
      {
        role: 'diffusion_high',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp16.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'wan2.2_t2v_high_noise_14B_fp16.safetensors',
        sizeGb: 28.58,
      },
      {
        role: 'diffusion_low',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/diffusion_models/wan2.2_t2v_low_noise_14B_fp16.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'wan2.2_t2v_low_noise_14B_fp16.safetensors',
        sizeGb: 28.58,
      },
      {
        role: 'text_encoder',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/text_encoders/umt5_xxl_fp16.safetensors',
        targetSubdir: 'text_encoders',
        localName: 'umt5_xxl_fp16.safetensors',
        sizeGb: 11.37,
      },
      {
        role: 'vae',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/vae/wan_2.1_vae.safetensors',
        targetSubdir: 'vae',
        localName: 'wan_2.1_vae.safetensors',
        sizeGb: 0.25,
      },
      {
        role: 'lora_fast_high',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath:
          'split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors',
        targetSubdir: 'loras',
        localName: 'wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors',
        sizeGb: 1.23,
        optional: true,
      },
      {
        role: 'lora_fast_low',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath:
          'split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors',
        targetSubdir: 'loras',
        localName: 'wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors',
        sizeGb: 1.23,
        optional: true,
      },
    ],
  },
  {
    id: 'wan22-t2v-14b-fp8',
    family: 'wan22',
    name: 'Wan 2.2 A14B MoE · Metinden Video Yüksek (FP8 Scaled)',
    badge: 'FP8 · 32+ GB',
    description:
      'A100 40 GB ve benzeri makineler için ölçeklenmiş FP8 Wan 2.2 A14B MoE metinden video paketi; 4 adımlı LightX2V hızlandırma uyumlu.',
    supportedModes: ['wan22_t2v'],
    precision: 'FP8',
    minVramGb: 32,
    diskGb: 36,
    defaultSteps: 20,
    fastSteps: 4,
    defaultCfg: 3.5,
    fastCfg: 1,
    defaultFps: 16,
    defaultWidth: 832,
    defaultHeight: 480,
    sourceRepo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
    files: [
      {
        role: 'diffusion_high',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors',
        sizeGb: 14.29,
      },
      {
        role: 'diffusion_low',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors',
        sizeGb: 14.29,
      },
      {
        role: 'text_encoder',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        targetSubdir: 'text_encoders',
        localName: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        sizeGb: 6.74,
      },
      {
        role: 'vae',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/vae/wan_2.1_vae.safetensors',
        targetSubdir: 'vae',
        localName: 'wan_2.1_vae.safetensors',
        sizeGb: 0.25,
      },
      {
        role: 'lora_fast_high',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath:
          'split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors',
        targetSubdir: 'loras',
        localName: 'wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors',
        sizeGb: 1.23,
        optional: true,
      },
      {
        role: 'lora_fast_low',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath:
          'split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors',
        targetSubdir: 'loras',
        localName: 'wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors',
        sizeGb: 1.23,
        optional: true,
      },
    ],
  },
  {
    id: 'wan22-i2v-14b-fp16',
    family: 'wan22',
    name: 'Wan 2.2 A14B MoE · Görselden Video / İlk-Son Kare Tam Kalite (FP16)',
    badge: 'FP16 · Önerilen',
    description:
      'Görselden video ve ilk-son kare geçişleri için tam kalite Wan 2.2 A14B MoE FP16 paketi; 4 adımlı LightX2V LoRA uyumlu.',
    supportedModes: ['wan22_i2v', 'wan22_flf2v'],
    precision: 'FP16',
    minVramGb: 70,
    diskGb: 69,
    defaultSteps: 20,
    fastSteps: 4,
    defaultCfg: 3.5,
    fastCfg: 1,
    defaultFps: 16,
    defaultWidth: 1280,
    defaultHeight: 720,
    recommended: true,
    sourceRepo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
    files: [
      {
        role: 'diffusion_high',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp16.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'wan2.2_i2v_high_noise_14B_fp16.safetensors',
        sizeGb: 28.58,
      },
      {
        role: 'diffusion_low',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp16.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'wan2.2_i2v_low_noise_14B_fp16.safetensors',
        sizeGb: 28.58,
      },
      {
        role: 'text_encoder',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/text_encoders/umt5_xxl_fp16.safetensors',
        targetSubdir: 'text_encoders',
        localName: 'umt5_xxl_fp16.safetensors',
        sizeGb: 11.37,
      },
      {
        role: 'vae',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/vae/wan_2.1_vae.safetensors',
        targetSubdir: 'vae',
        localName: 'wan_2.1_vae.safetensors',
        sizeGb: 0.25,
      },
      {
        role: 'lora_fast_high',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors',
        targetSubdir: 'loras',
        localName: 'wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors',
        sizeGb: 1.23,
        optional: true,
      },
      {
        role: 'lora_fast_low',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors',
        targetSubdir: 'loras',
        localName: 'wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors',
        sizeGb: 1.23,
        optional: true,
      },
    ],
  },
  {
    id: 'wan22-i2v-14b-fp8',
    family: 'wan22',
    name: 'Wan 2.2 A14B MoE · Görselden Video / İlk-Son Kare Yüksek (FP8 Scaled)',
    badge: 'FP8 · 32+ GB',
    description:
      'A100 40 GB için ölçeklenmiş FP8 Wan 2.2 A14B MoE görselden video ve ilk-son kare paketi.',
    supportedModes: ['wan22_i2v', 'wan22_flf2v'],
    precision: 'FP8',
    minVramGb: 32,
    diskGb: 36,
    defaultSteps: 20,
    fastSteps: 4,
    defaultCfg: 3.5,
    fastCfg: 1,
    defaultFps: 16,
    defaultWidth: 832,
    defaultHeight: 480,
    sourceRepo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
    files: [
      {
        role: 'diffusion_high',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors',
        sizeGb: 14.29,
      },
      {
        role: 'diffusion_low',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors',
        sizeGb: 14.29,
      },
      {
        role: 'text_encoder',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        targetSubdir: 'text_encoders',
        localName: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        sizeGb: 6.74,
      },
      {
        role: 'vae',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/vae/wan_2.1_vae.safetensors',
        targetSubdir: 'vae',
        localName: 'wan_2.1_vae.safetensors',
        sizeGb: 0.25,
      },
      {
        role: 'lora_fast_high',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors',
        targetSubdir: 'loras',
        localName: 'wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors',
        sizeGb: 1.23,
        optional: true,
      },
      {
        role: 'lora_fast_low',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors',
        targetSubdir: 'loras',
        localName: 'wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors',
        sizeGb: 1.23,
        optional: true,
      },
    ],
  },
  {
    id: 'wan22-ti2v-5b-fp16',
    family: 'wan22',
    name: 'Wan 2.2 TI2V 5B · Hızlı Hibrit (L4 Uyumlu)',
    badge: '5B · L4 Uyumlu',
    description:
      'L4 24 GB makinelerde hem metinden hem görselden 24 FPS video üreten tek model Wan 2.2 5B hibrit paketi.',
    supportedModes: ['wan22_ti2v_5b'],
    precision: 'FP16',
    minVramGb: 18,
    diskGb: 19,
    defaultSteps: 20,
    defaultCfg: 5,
    defaultFps: 24,
    defaultWidth: 1280,
    defaultHeight: 704,
    sourceRepo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
    files: [
      {
        role: 'diffusion',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors',
        targetSubdir: 'diffusion_models',
        localName: 'wan2.2_ti2v_5B_fp16.safetensors',
        sizeGb: 10.0,
      },
      {
        role: 'text_encoder',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        targetSubdir: 'text_encoders',
        localName: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        sizeGb: 6.74,
      },
      {
        role: 'vae',
        repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
        remotePath: 'split_files/vae/wan2.2_vae.safetensors',
        targetSubdir: 'vae',
        localName: 'wan2.2_vae.safetensors',
        sizeGb: 1.41,
      },
    ],
  },
] as const;

export function modelFileRelativePath(
  file: Pick<MediaStudioModelFileSpec, 'targetSubdir' | 'localName'>
): string {
  return `${file.targetSubdir}/${file.localName}`;
}

function buildInstalledSet(installedFiles: Iterable<string>): Set<string> {
  const set = new Set<string>();
  for (const entry of installedFiles) {
    const trimmed = entry.trim().replace(/^\/+/, '');
    if (!trimmed) continue;
    set.add(trimmed);
    const slashIdx = trimmed.lastIndexOf('/');
    if (slashIdx >= 0) {
      set.add(trimmed.slice(slashIdx + 1));
    }
  }
  return set;
}

export function isModelFileInstalled(
  file: Pick<MediaStudioModelFileSpec, 'targetSubdir' | 'localName'>,
  installedFiles: Iterable<string>
): boolean {
  const set = installedFiles instanceof Set ? installedFiles : buildInstalledSet(installedFiles);
  return set.has(modelFileRelativePath(file)) || set.has(file.localName);
}

export function getMediaStudioPreset(
  id: MediaStudioPresetId | string
): MediaStudioPresetSpec | undefined {
  return MEDIA_STUDIO_PRESETS.find((preset) => preset.id === id);
}

export function isPresetInstalled(
  preset: MediaStudioPresetSpec,
  installedFiles: Iterable<string>
): boolean {
  const installed = buildInstalledSet(installedFiles);
  const requiredFiles = preset.files.filter((file) => !file.optional);
  if (requiredFiles.length === 0) return false;
  return requiredFiles.every((file) => isModelFileInstalled(file, installed));
}

/**
 * Bir paketi silerken hangi dosyaların gerçekten silineceğini hesaplar.
 * Kurulu başka bir paketin ya da `keepFilesFor` ile korunan (ör. hemen ardından
 * indirilecek) bir paketin de kullandığı ortak dosyalar diskte bırakılır.
 */
export function planPresetFileDeletion(
  preset: MediaStudioPresetSpec,
  installedFiles: Iterable<string>,
  keepFilesFor: readonly (MediaStudioPresetId | string)[] = []
): { toDelete: string[]; keptSharedFiles: string[] } {
  const installed = buildInstalledSet(installedFiles);
  const keepIds = new Set<string>(keepFilesFor);
  const protectedFiles = new Set<string>();
  for (const other of MEDIA_STUDIO_PRESETS) {
    if (other.id === preset.id) continue;
    if (!keepIds.has(other.id) && !isPresetInstalled(other, installed)) continue;
    for (const file of other.files) {
      protectedFiles.add(modelFileRelativePath(file));
    }
  }

  const toDelete: string[] = [];
  const keptSharedFiles: string[] = [];
  for (const file of preset.files) {
    if (!isModelFileInstalled(file, installed)) continue;
    const rel = modelFileRelativePath(file);
    if (protectedFiles.has(rel)) {
      keptSharedFiles.push(rel);
    } else {
      toDelete.push(rel);
    }
  }
  return { toDelete, keptSharedFiles };
}

export function isFastLoraInstalled(
  preset: MediaStudioPresetSpec,
  installedFiles: Iterable<string>
): boolean {
  const fastFiles = preset.files.filter(
    (file) =>
      file.role === 'lora_fast' ||
      file.role === 'lora_fast_high' ||
      file.role === 'lora_fast_low'
  );
  if (fastFiles.length === 0) return false;
  const installed = buildInstalledSet(installedFiles);
  return fastFiles.every((file) => isModelFileInstalled(file, installed));
}

export function presetRequiredDiskGb(
  preset: MediaStudioPresetSpec,
  installedFiles: Iterable<string> = [],
  includeFastLora = true
): number {
  const installed = buildInstalledSet(installedFiles);
  let total = 0;
  for (const file of preset.files) {
    if (file.optional && !includeFastLora) continue;
    if (!isModelFileInstalled(file, installed)) {
      total += file.sizeGb;
    }
  }
  return Math.round(total * 100) / 100;
}

export function recommendPresetForHardware(
  mode: MediaStudioMode,
  vramGb: number | null,
  freeDiskGb: number | null
): MediaStudioPresetSpec | undefined {
  const candidates = MEDIA_STUDIO_PRESETS.filter((preset) => {
    if (!preset.supportedModes.includes(mode)) return false;
    if (vramGb !== null && Number.isFinite(vramGb) && preset.minVramGb > vramGb) return false;
    if (freeDiskGb !== null && Number.isFinite(freeDiskGb) && preset.diskGb > freeDiskGb) {
      return false;
    }
    return true;
  });

  if (candidates.length === 0) return undefined;

  const sorted = [...candidates].sort((a, b) => {
    // 1. Donanıma sığan önerilen paketi öne al.
    const recDiff = Number(Boolean(b.recommended)) - Number(Boolean(a.recommended));
    if (recDiff !== 0) return recDiff;

    // 2. Sansürsüz topluluk varyantını otomatik öneride resmi paketlerin gerisinde tut.
    const uncensoredDiff = Number(Boolean(a.uncensoredNote)) - Number(Boolean(b.uncensoredNote));
    if (uncensoredDiff !== 0) return uncensoredDiff;

    // 3. Kalanlar arasında donanıma sığan en yüksek kalite (VRAM gereksinimi yüksek) olanı seç.
    return b.minVramGb - a.minVramGb;
  });

  return sorted[0];
}
