import {
  DEFAULT_WAN22_NEGATIVE_PROMPT,
  getMediaStudioPreset,
  type MediaStudioMode,
  type MediaStudioModelFileRole,
  type MediaStudioModelFileSpec,
  type MediaStudioPresetId,
  type MediaStudioPresetSpec,
} from './catalog';

export interface MediaStudioLoraSelection {
  name: string;
  strengthModel: number;
}

export interface MediaStudioGenerateRequest {
  mode: MediaStudioMode;
  presetId: MediaStudioPresetId;
  prompt: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  seed?: number;
  frames?: number;
  fps?: number;
  useFastLora?: boolean;
  loras?: MediaStudioLoraSelection[];
  referenceImagePaths?: string[];
  startImagePath?: string;
  endImagePath?: string;
  workspace?: string;
}

export interface UploadedStudioImages {
  referenceNames?: string[];
  startName?: string;
  endName?: string;
}

export interface ComfyWorkflowNode {
  class_type: string;
  inputs: Record<string, unknown>;
}

export type ComfyWorkflowGraph = Record<string, ComfyWorkflowNode>;

export type ComfyNodeLink = [string, number];

export interface ResolvedWorkflowParams {
  seed: number;
  steps: number;
  cfg: number;
  width: number;
  height: number;
  frames?: number;
  fps?: number;
  useFastLora: boolean;
}

export function snapDimension(value: number, multiple = 16): number {
  const step = Number.isFinite(multiple) && multiple > 0 ? Math.round(multiple) : 16;
  const min = Math.ceil(256 / step) * step;
  const max = Math.floor(2048 / step) * step;
  if (!Number.isFinite(value)) return 1024;
  const clamped = Math.max(min, Math.min(max, value));
  const snapped = Math.round(clamped / step) * step;
  return Math.max(min, Math.min(max, snapped));
}

export function snapWanFrameCount(frames: number): number {
  if (!Number.isFinite(frames) || frames <= 0) return 81;
  const clamped = Math.max(17, Math.min(161, frames));
  const k = Math.round((clamped - 1) / 4);
  return Math.max(17, Math.min(161, k * 4 + 1));
}

export function resolveSeed(seed?: number): number {
  if (typeof seed === 'number' && Number.isFinite(seed) && seed >= 0) {
    return Math.floor(seed);
  }
  return Math.floor(Math.random() * 2_147_483_647) + 1;
}

function findPresetFile(
  preset: MediaStudioPresetSpec,
  role: MediaStudioModelFileRole
): MediaStudioModelFileSpec | undefined {
  return preset.files.find((file) => file.role === role);
}

function requirePresetFile(
  preset: MediaStudioPresetSpec,
  role: MediaStudioModelFileRole
): MediaStudioModelFileSpec {
  const file = findPresetFile(preset, role);
  if (!file) {
    throw new Error(`${preset.name} paketinde gerekli dosya rolü eksik: ${role}`);
  }
  return file;
}

class GraphBuilder {
  private nextId = 1;
  readonly graph: ComfyWorkflowGraph = {};

  add(classType: string, inputs: Record<string, unknown>): string {
    const id = String(this.nextId++);
    this.graph[id] = { class_type: classType, inputs };
    return id;
  }
}

function normalizeCustomLoras(loras?: MediaStudioLoraSelection[]): MediaStudioLoraSelection[] {
  if (!Array.isArray(loras)) return [];
  const out: MediaStudioLoraSelection[] = [];
  for (const item of loras) {
    const name = item?.name?.trim();
    if (!name) continue;
    const strength =
      typeof item.strengthModel === 'number' && Number.isFinite(item.strengthModel)
        ? Math.max(-2, Math.min(2, item.strengthModel))
        : 1.0;
    out.push({ name, strengthModel: strength });
  }
  return out;
}

function applyLoraChain(
  builder: GraphBuilder,
  initialModel: ComfyNodeLink,
  loras: MediaStudioLoraSelection[]
): ComfyNodeLink {
  let modelRef = initialModel;
  for (const lora of loras) {
    const id = builder.add('LoraLoaderModelOnly', {
      model: modelRef,
      lora_name: lora.name,
      strength_model: lora.strengthModel,
    });
    modelRef = [id, 0];
  }
  return modelRef;
}

export function buildComfyWorkflow(
  request: MediaStudioGenerateRequest,
  uploaded?: UploadedStudioImages
): { graph: ComfyWorkflowGraph; resolved: ResolvedWorkflowParams } {
  const preset = getMediaStudioPreset(request.presetId);
  if (!preset) {
    throw new Error(`Bilinmeyen model paketi: ${request.presetId}`);
  }
  if (!preset.supportedModes.includes(request.mode)) {
    throw new Error(`${preset.name} paketi "${request.mode}" modunu desteklemiyor.`);
  }

  const promptText = request.prompt?.trim() ?? '';
  if (!promptText) {
    throw new Error('Üretim için boş olmayan bir istem (prompt) gereklidir.');
  }

  const spatialMultiple = request.mode === 'wan22_ti2v_5b' ? 32 : 16;
  const width = snapDimension(request.width ?? preset.defaultWidth, spatialMultiple);
  const height = snapDimension(request.height ?? preset.defaultHeight, spatialMultiple);
  const seed = resolveSeed(request.seed);
  const customLoras = normalizeCustomLoras(request.loras);
  const builder = new GraphBuilder();

  if (request.mode === 'flux2_txt2img' || request.mode === 'flux2_edit') {
    const diffusionFile = requirePresetFile(preset, 'diffusion');
    const textEncoderFile = requirePresetFile(preset, 'text_encoder');
    const vaeFile = requirePresetFile(preset, 'vae');
    const fastLoraFile = findPresetFile(preset, 'lora_fast');
    const useFastLora = Boolean(request.useFastLora && fastLoraFile);

    const steps = Math.max(
      1,
      Math.min(
        100,
        Math.round(
          request.steps ?? (useFastLora && preset.fastSteps ? preset.fastSteps : preset.defaultSteps)
        )
      )
    );
    const cfg =
      typeof request.cfg === 'number' && Number.isFinite(request.cfg)
        ? request.cfg
        : useFastLora && preset.fastCfg !== undefined
          ? preset.fastCfg
          : preset.defaultCfg;

    const unetId = builder.add('UNETLoader', {
      unet_name: diffusionFile.localName,
      weight_dtype: 'default',
    });

    const modelLoras: MediaStudioLoraSelection[] = [];
    if (useFastLora && fastLoraFile) {
      modelLoras.push({ name: fastLoraFile.localName, strengthModel: 1.0 });
    }
    modelLoras.push(...customLoras);
    const modelRef = applyLoraChain(builder, [unetId, 0], modelLoras);

    const clipId = builder.add('CLIPLoader', {
      clip_name: textEncoderFile.localName,
      type: 'flux2',
      device: 'default',
    });

    const vaeId = builder.add('VAELoader', {
      vae_name: vaeFile.localName,
    });

    const clipEncodeId = builder.add('CLIPTextEncode', {
      text: promptText,
      clip: [clipId, 0],
    });

    const guidanceId = builder.add('FluxGuidance', {
      guidance: cfg,
      conditioning: [clipEncodeId, 0],
    });

    let conditioningRef: ComfyNodeLink = [guidanceId, 0];

    if (request.mode === 'flux2_edit' && uploaded?.referenceNames?.length) {
      for (const refName of uploaded.referenceNames) {
        const cleanRef = refName.trim();
        if (!cleanRef) continue;
        const loadId = builder.add('LoadImage', { image: cleanRef });
        const scaleId = builder.add('ImageScaleToTotalPixels', {
          image: [loadId, 0],
          upscale_method: 'area',
          megapixels: 1,
          resolution_steps: 1,
        });
        const encodeId = builder.add('VAEEncode', {
          pixels: [scaleId, 0],
          vae: [vaeId, 0],
        });
        const refLatentId = builder.add('ReferenceLatent', {
          conditioning: conditioningRef,
          latent: [encodeId, 0],
        });
        conditioningRef = [refLatentId, 0];
      }
    }

    const guiderId = builder.add('BasicGuider', {
      model: modelRef,
      conditioning: conditioningRef,
    });

    const latentId = builder.add('EmptyFlux2LatentImage', {
      width,
      height,
      batch_size: 1,
    });

    const schedulerId = builder.add('Flux2Scheduler', {
      steps,
      width,
      height,
    });

    const noiseId = builder.add('RandomNoise', {
      noise_seed: seed,
    });

    const samplerSelectId = builder.add('KSamplerSelect', {
      sampler_name: 'euler',
    });

    const samplerId = builder.add('SamplerCustomAdvanced', {
      noise: [noiseId, 0],
      guider: [guiderId, 0],
      sampler: [samplerSelectId, 0],
      sigmas: [schedulerId, 0],
      latent_image: [latentId, 0],
    });

    const decodeId = builder.add('VAEDecode', {
      samples: [samplerId, 0],
      vae: [vaeId, 0],
    });

    builder.add('SaveImage', {
      images: [decodeId, 0],
      filename_prefix: 'sovra_flux2',
    });

    return {
      graph: builder.graph,
      resolved: {
        seed,
        steps,
        cfg,
        width,
        height,
        useFastLora,
      },
    };
  }

  const frames = snapWanFrameCount(request.frames ?? 81);
  const fps = Math.max(
    8,
    Math.min(60, Math.round(request.fps ?? preset.defaultFps ?? 16))
  );
  const negativePrompt = request.negativePrompt?.trim() || DEFAULT_WAN22_NEGATIVE_PROMPT;

  if (request.mode === 'wan22_ti2v_5b') {
    const diffusionFile = requirePresetFile(preset, 'diffusion');
    const textEncoderFile = requirePresetFile(preset, 'text_encoder');
    const vaeFile = requirePresetFile(preset, 'vae');

    const steps = Math.max(1, Math.min(100, Math.round(request.steps ?? preset.defaultSteps)));
    const cfg =
      typeof request.cfg === 'number' && Number.isFinite(request.cfg)
        ? request.cfg
        : preset.defaultCfg;

    const unetId = builder.add('UNETLoader', {
      unet_name: diffusionFile.localName,
      weight_dtype: 'default',
    });
    const modelAfterLoras = applyLoraChain(builder, [unetId, 0], customLoras);
    const sampledModelId = builder.add('ModelSamplingSD3', {
      model: modelAfterLoras,
      shift: 8,
    });

    const clipId = builder.add('CLIPLoader', {
      clip_name: textEncoderFile.localName,
      type: 'wan',
      device: 'default',
    });
    const vaeId = builder.add('VAELoader', {
      vae_name: vaeFile.localName,
    });

    const posId = builder.add('CLIPTextEncode', {
      text: promptText,
      clip: [clipId, 0],
    });
    const negId = builder.add('CLIPTextEncode', {
      text: negativePrompt,
      clip: [clipId, 0],
    });

    const latentInputs: Record<string, unknown> = {
      vae: [vaeId, 0],
      width,
      height,
      length: frames,
      batch_size: 1,
    };
    const startName = uploaded?.startName?.trim();
    if (startName) {
      const startLoadId = builder.add('LoadImage', { image: startName });
      latentInputs.start_image = [startLoadId, 0];
    }

    const latentId = builder.add('Wan22ImageToVideoLatent', latentInputs);

    const samplerId = builder.add('KSampler', {
      model: [sampledModelId, 0],
      positive: [posId, 0],
      negative: [negId, 0],
      latent_image: [latentId, 0],
      seed,
      steps,
      cfg,
      sampler_name: 'uni_pc',
      scheduler: 'simple',
      denoise: 1,
    });

    const decodeId = builder.add('VAEDecode', {
      samples: [samplerId, 0],
      vae: [vaeId, 0],
    });
    const videoId = builder.add('CreateVideo', {
      images: [decodeId, 0],
      fps,
    });
    builder.add('SaveVideo', {
      video: [videoId, 0],
      filename_prefix: 'video/sovra_wan22',
      format: 'mp4',
      codec: 'h264',
    });

    return {
      graph: builder.graph,
      resolved: {
        seed,
        steps,
        cfg,
        width,
        height,
        frames,
        fps,
        useFastLora: false,
      },
    };
  }

  // Wan 2.2 A14B MoE (T2V, I2V, FLF2V): çift High-Noise / Low-Noise uzman modeli.
  const highFile = requirePresetFile(preset, 'diffusion_high');
  const lowFile = requirePresetFile(preset, 'diffusion_low');
  const textEncoderFile = requirePresetFile(preset, 'text_encoder');
  const vaeFile = requirePresetFile(preset, 'vae');
  const fastHighFile = findPresetFile(preset, 'lora_fast_high');
  const fastLowFile = findPresetFile(preset, 'lora_fast_low');
  const useFastLora = Boolean(request.useFastLora && fastHighFile && fastLowFile);

  const steps = Math.max(
    2,
    Math.min(
      100,
      Math.round(
        request.steps ?? (useFastLora && preset.fastSteps ? preset.fastSteps : preset.defaultSteps)
      )
    )
  );
  const cfg =
    typeof request.cfg === 'number' && Number.isFinite(request.cfg)
      ? request.cfg
      : useFastLora && preset.fastCfg !== undefined
        ? preset.fastCfg
        : preset.defaultCfg;
  const shift = useFastLora ? 5.0 : 8.0;
  const splitStep = Math.max(1, Math.floor(steps / 2));

  const highUnetId = builder.add('UNETLoader', {
    unet_name: highFile.localName,
    weight_dtype: 'default',
  });
  const lowUnetId = builder.add('UNETLoader', {
    unet_name: lowFile.localName,
    weight_dtype: 'default',
  });

  const highLoras: MediaStudioLoraSelection[] = [];
  const lowLoras: MediaStudioLoraSelection[] = [];
  if (useFastLora && fastHighFile && fastLowFile) {
    highLoras.push({ name: fastHighFile.localName, strengthModel: 1.0 });
    lowLoras.push({ name: fastLowFile.localName, strengthModel: 1.0 });
  }
  highLoras.push(...customLoras);
  lowLoras.push(...customLoras);

  const highAfterLoras = applyLoraChain(builder, [highUnetId, 0], highLoras);
  const lowAfterLoras = applyLoraChain(builder, [lowUnetId, 0], lowLoras);

  const highSampledId = builder.add('ModelSamplingSD3', {
    model: highAfterLoras,
    shift,
  });
  const lowSampledId = builder.add('ModelSamplingSD3', {
    model: lowAfterLoras,
    shift,
  });

  const clipId = builder.add('CLIPLoader', {
    clip_name: textEncoderFile.localName,
    type: 'wan',
    device: 'default',
  });
  const vaeId = builder.add('VAELoader', {
    vae_name: vaeFile.localName,
  });

  const posEncodeId = builder.add('CLIPTextEncode', {
    text: promptText,
    clip: [clipId, 0],
  });
  const negEncodeId = builder.add('CLIPTextEncode', {
    text: negativePrompt,
    clip: [clipId, 0],
  });

  let positiveRef: ComfyNodeLink = [posEncodeId, 0];
  let negativeRef: ComfyNodeLink = [negEncodeId, 0];
  let latentRef: ComfyNodeLink;

  if (request.mode === 'wan22_t2v') {
    const emptyLatentId = builder.add('EmptyHunyuanLatentVideo', {
      width,
      height,
      length: frames,
      batch_size: 1,
    });
    latentRef = [emptyLatentId, 0];
  } else {
    const startName = uploaded?.startName?.trim();
    if (!startName) {
      throw new Error('Görselden video üretimi için başlangıç görseli yüklenmelidir.');
    }
    const startImgId = builder.add('LoadImage', { image: startName });
    const endName = uploaded?.endName?.trim();

    if (request.mode === 'wan22_flf2v' && endName) {
      const endImgId = builder.add('LoadImage', { image: endName });
      const flfId = builder.add('WanFirstLastFrameToVideo', {
        positive: positiveRef,
        negative: negativeRef,
        vae: [vaeId, 0],
        start_image: [startImgId, 0],
        end_image: [endImgId, 0],
        width,
        height,
        length: frames,
        batch_size: 1,
      });
      positiveRef = [flfId, 0];
      negativeRef = [flfId, 1];
      latentRef = [flfId, 2];
    } else {
      const i2vId = builder.add('WanImageToVideo', {
        positive: positiveRef,
        negative: negativeRef,
        vae: [vaeId, 0],
        start_image: [startImgId, 0],
        width,
        height,
        length: frames,
        batch_size: 1,
      });
      positiveRef = [i2vId, 0];
      negativeRef = [i2vId, 1];
      latentRef = [i2vId, 2];
    }
  }

  const highSamplerId = builder.add('KSamplerAdvanced', {
    model: [highSampledId, 0],
    add_noise: 'enable',
    noise_seed: seed,
    steps,
    cfg,
    sampler_name: 'euler',
    scheduler: 'simple',
    positive: positiveRef,
    negative: negativeRef,
    latent_image: latentRef,
    start_at_step: 0,
    end_at_step: splitStep,
    return_with_leftover_noise: 'enable',
  });

  const lowSamplerId = builder.add('KSamplerAdvanced', {
    model: [lowSampledId, 0],
    add_noise: 'disable',
    noise_seed: 0,
    steps,
    cfg,
    sampler_name: 'euler',
    scheduler: 'simple',
    positive: positiveRef,
    negative: negativeRef,
    latent_image: [highSamplerId, 0],
    start_at_step: splitStep,
    end_at_step: steps,
    return_with_leftover_noise: 'disable',
  });

  const decodeId = builder.add('VAEDecode', {
    samples: [lowSamplerId, 0],
    vae: [vaeId, 0],
  });
  const videoId = builder.add('CreateVideo', {
    images: [decodeId, 0],
    fps,
  });
  builder.add('SaveVideo', {
    video: [videoId, 0],
    filename_prefix: 'video/sovra_wan22',
    format: 'mp4',
    codec: 'h264',
  });

  return {
    graph: builder.graph,
    resolved: {
      seed,
      steps,
      cfg,
      width,
      height,
      frames,
      fps,
      useFastLora,
    },
  };
}
