import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WAN22_NEGATIVE_PROMPT,
  type MediaStudioPresetId,
} from './catalog';
import {
  buildComfyWorkflow,
  resolveSeed,
  snapDimension,
  snapWanFrameCount,
  type ComfyWorkflowGraph,
} from './workflows';

function findNodes(graph: ComfyWorkflowGraph, classType: string) {
  return Object.entries(graph)
    .filter(([, node]) => node.class_type === classType)
    .map(([id, node]) => ({ id, ...node }));
}

describe('media-studio workflows', () => {
  it('snaps dimensions to multiples of 16 within [256, 2048]', () => {
    expect(snapDimension(1000)).toBe(1008);
    expect(snapDimension(1024)).toBe(1024);
    expect(snapDimension(100)).toBe(256);
    expect(snapDimension(9999)).toBe(2048);
    expect(snapDimension(Number.NaN)).toBe(1024);
    expect(snapDimension(1280) % 16).toBe(0);
    expect(snapDimension(704) % 16).toBe(0);
  });

  it('snaps Wan 2.2 frame counts to 4k + 1 within [17, 161]', () => {
    expect(snapWanFrameCount(81)).toBe(81);
    expect(snapWanFrameCount(80)).toBe(81);
    expect(snapWanFrameCount(82)).toBe(81);
    expect(snapWanFrameCount(83)).toBe(85);
    expect(snapWanFrameCount(5)).toBe(17);
    expect(snapWanFrameCount(500)).toBe(161);
    expect(snapWanFrameCount(Number.NaN)).toBe(81);
    for (const raw of [17, 25, 48, 60, 81, 100, 121, 161]) {
      const snapped = snapWanFrameCount(raw);
      expect((snapped - 1) % 4).toBe(0);
      expect(snapped).toBeGreaterThanOrEqual(17);
      expect(snapped).toBeLessThanOrEqual(161);
    }
  });

  it('resolves deterministic and random seeds safely', () => {
    expect(resolveSeed(42)).toBe(42);
    expect(resolveSeed(0)).toBe(0);
    expect(resolveSeed(99.9)).toBe(99);
    const randomSeed = resolveSeed(undefined);
    expect(Number.isInteger(randomSeed)).toBe(true);
    expect(randomSeed).toBeGreaterThan(0);
  });

  it('builds a valid FLUX.2 txt2img workflow with exact ComfyUI v0.48.0 nodes', () => {
    const { graph, resolved } = buildComfyWorkflow({
      mode: 'flux2_txt2img',
      presetId: 'flux2-dev-fp8',
      prompt: 'A neon cyberpunk street in Istanbul during rain',
      width: 1020,
      height: 1024,
      seed: 12345,
    });

    expect(resolved).toEqual({
      seed: 12345,
      steps: 20,
      cfg: 4,
      width: 1024,
      height: 1024,
      useFastLora: false,
    });

    const unets = findNodes(graph, 'UNETLoader');
    expect(unets).toHaveLength(1);
    expect(unets[0]?.inputs).toEqual({
      unet_name: 'flux2_dev_fp8mixed.safetensors',
      weight_dtype: 'default',
    });

    const clips = findNodes(graph, 'CLIPLoader');
    expect(clips).toHaveLength(1);
    expect(clips[0]?.inputs).toEqual({
      clip_name: 'mistral_3_small_flux2_fp8.safetensors',
      type: 'flux2',
      device: 'default',
    });

    const guidance = findNodes(graph, 'FluxGuidance')[0];
    expect(guidance?.inputs.guidance).toBe(4);

    const latent = findNodes(graph, 'EmptyFlux2LatentImage')[0];
    expect(latent?.inputs).toEqual({ width: 1024, height: 1024, batch_size: 1 });

    const scheduler = findNodes(graph, 'Flux2Scheduler')[0];
    expect(scheduler?.inputs).toEqual({ steps: 20, width: 1024, height: 1024 });

    const noise = findNodes(graph, 'RandomNoise')[0];
    expect(noise?.inputs).toEqual({ noise_seed: 12345 });

    expect(findNodes(graph, 'KSamplerSelect')[0]?.inputs).toEqual({ sampler_name: 'euler' });
    expect(findNodes(graph, 'SamplerCustomAdvanced')).toHaveLength(1);
    expect(findNodes(graph, 'BasicGuider')).toHaveLength(1);
    expect(findNodes(graph, 'VAEDecode')).toHaveLength(1);
    expect(findNodes(graph, 'SaveImage')[0]?.inputs.filename_prefix).toBe('sovra_flux2');
    expect(findNodes(graph, 'LoraLoaderModelOnly')).toHaveLength(0);
  });

  it('chains FLUX.2 multi-reference edit nodes (LoadImage -> ImageScaleToTotalPixels -> VAEEncode -> ReferenceLatent)', () => {
    const { graph } = buildComfyWorkflow(
      {
        mode: 'flux2_edit',
        presetId: 'flux2-dev-fp8',
        prompt: 'Combine the jacket from image 1 with the portrait in image 2',
        seed: 7,
      },
      { referenceNames: ['ref_one.png', 'ref_two.png'] }
    );

    const loaders = findNodes(graph, 'LoadImage');
    const scalers = findNodes(graph, 'ImageScaleToTotalPixels');
    const encoders = findNodes(graph, 'VAEEncode');
    const refLatents = findNodes(graph, 'ReferenceLatent');
    const guidance = findNodes(graph, 'FluxGuidance')[0]!;
    const guider = findNodes(graph, 'BasicGuider')[0]!;

    expect(loaders).toHaveLength(2);
    expect(scalers).toHaveLength(2);
    expect(encoders).toHaveLength(2);
    expect(refLatents).toHaveLength(2);

    // First ReferenceLatent takes conditioning from FluxGuidance; second chains from first.
    expect(refLatents[0]?.inputs.conditioning).toEqual([guidance.id, 0]);
    expect(refLatents[1]?.inputs.conditioning).toEqual([refLatents[0]!.id, 0]);
    expect(guider.inputs.conditioning).toEqual([refLatents[1]!.id, 0]);
  });

  it('chains FLUX.2 Turbo fast LoRA and custom LoRAs in order into BasicGuider', () => {
    const { graph, resolved } = buildComfyWorkflow({
      mode: 'flux2_txt2img',
      presetId: 'flux2-dev-bf16',
      prompt: 'Editorial studio photo',
      useFastLora: true,
      loras: [{ name: 'my_style.safetensors', strengthModel: 0.75 }],
      seed: 100,
    });

    expect(resolved.useFastLora).toBe(true);
    expect(resolved.steps).toBe(8);

    const unet = findNodes(graph, 'UNETLoader')[0]!;
    const loraNodes = findNodes(graph, 'LoraLoaderModelOnly');
    const guider = findNodes(graph, 'BasicGuider')[0]!;

    expect(loraNodes).toHaveLength(2);
    expect(loraNodes[0]?.inputs).toEqual({
      model: [unet.id, 0],
      lora_name: 'Flux2TurboComfyv2.safetensors',
      strength_model: 1,
    });
    expect(loraNodes[1]?.inputs).toEqual({
      model: [loraNodes[0]!.id, 0],
      lora_name: 'my_style.safetensors',
      strength_model: 0.75,
    });
    expect(guider.inputs.model).toEqual([loraNodes[1]!.id, 0]);
  });

  it('builds Wan 2.2 14B T2V standard (20 steps) and 4-step LightX2V Lightning workflows', () => {
    const std = buildComfyWorkflow({
      mode: 'wan22_t2v',
      presetId: 'wan22-t2v-14b-fp16',
      prompt: 'Ocean waves crashing onto volcanic cliffs at sunset, cinematic tracking shot',
      frames: 80,
      seed: 555,
    });

    expect(std.resolved.steps).toBe(20);
    expect(std.resolved.cfg).toBe(3.5);
    expect(std.resolved.frames).toBe(81);
    expect(std.resolved.fps).toBe(16);
    expect(std.resolved.useFastLora).toBe(false);

    const stdUnets = findNodes(std.graph, 'UNETLoader');
    expect(stdUnets).toHaveLength(2);
    expect(stdUnets.map((n) => n.inputs.unet_name)).toEqual([
      'wan2.2_t2v_high_noise_14B_fp16.safetensors',
      'wan2.2_t2v_low_noise_14B_fp16.safetensors',
    ]);

    const stdShifts = findNodes(std.graph, 'ModelSamplingSD3');
    expect(stdShifts).toHaveLength(2);
    expect(stdShifts.every((n) => n.inputs.shift === 8)).toBe(true);

    const stdSamplers = findNodes(std.graph, 'KSamplerAdvanced');
    expect(stdSamplers).toHaveLength(2);
    expect(stdSamplers[0]?.inputs).toMatchObject({
      add_noise: 'enable',
      noise_seed: 555,
      steps: 20,
      cfg: 3.5,
      start_at_step: 0,
      end_at_step: 10,
      return_with_leftover_noise: 'enable',
    });
    expect(stdSamplers[1]?.inputs).toMatchObject({
      add_noise: 'disable',
      noise_seed: 0,
      steps: 20,
      cfg: 3.5,
      start_at_step: 10,
      end_at_step: 20,
      return_with_leftover_noise: 'disable',
      latent_image: [stdSamplers[0]!.id, 0],
    });

    const negNode = findNodes(std.graph, 'CLIPTextEncode')[1];
    expect(negNode?.inputs.text).toBe(DEFAULT_WAN22_NEGATIVE_PROMPT);
    expect(findNodes(std.graph, 'EmptyHunyuanLatentVideo')[0]?.inputs.length).toBe(81);
    expect(findNodes(std.graph, 'CreateVideo')[0]?.inputs.fps).toBe(16);
    expect(findNodes(std.graph, 'SaveVideo')[0]?.inputs).toMatchObject({
      filename_prefix: 'video/sovra_wan22',
      format: 'mp4',
      codec: 'h264',
    });

    // 4-step LightX2V Lightning + custom LoRA applied to both high & low noise experts
    const fast = buildComfyWorkflow({
      mode: 'wan22_t2v',
      presetId: 'wan22-t2v-14b-fp8',
      prompt: 'A golden retriever running through snow',
      useFastLora: true,
      loras: [{ name: 'cinematic_motion.safetensors', strengthModel: 0.6 }],
      seed: 777,
    });

    expect(fast.resolved.useFastLora).toBe(true);
    expect(fast.resolved.steps).toBe(4);
    expect(fast.resolved.cfg).toBe(1);

    const fastShifts = findNodes(fast.graph, 'ModelSamplingSD3');
    expect(fastShifts.every((n) => n.inputs.shift === 5)).toBe(true);

    const fastLoras = findNodes(fast.graph, 'LoraLoaderModelOnly');
    // 2 LightX2V (high + low) + 2 custom (high + low) = 4
    expect(fastLoras).toHaveLength(4);
    expect(fastLoras.map((n) => n.inputs.lora_name)).toEqual([
      'wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors',
      'cinematic_motion.safetensors',
      'wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors',
      'cinematic_motion.safetensors',
    ]);

    const fastSamplers = findNodes(fast.graph, 'KSamplerAdvanced');
    expect(fastSamplers[0]?.inputs.start_at_step).toBe(0);
    expect(fastSamplers[0]?.inputs.end_at_step).toBe(2);
    expect(fastSamplers[1]?.inputs.start_at_step).toBe(2);
    expect(fastSamplers[1]?.inputs.end_at_step).toBe(4);
  });

  it('builds Wan 2.2 14B I2V and FLF2V workflows wired into dual KSamplerAdvanced passes', () => {
    const i2v = buildComfyWorkflow(
      {
        mode: 'wan22_i2v',
        presetId: 'wan22-i2v-14b-fp16',
        prompt: 'Camera slowly orbits around the subject',
        seed: 11,
      },
      { startName: 'start_frame.png' }
    );

    const i2vNode = findNodes(i2v.graph, 'WanImageToVideo')[0]!;
    expect(i2vNode).toBeDefined();
    expect(findNodes(i2v.graph, 'WanFirstLastFrameToVideo')).toHaveLength(0);

    const i2vSamplers = findNodes(i2v.graph, 'KSamplerAdvanced');
    expect(i2vSamplers[0]?.inputs.positive).toEqual([i2vNode.id, 0]);
    expect(i2vSamplers[0]?.inputs.negative).toEqual([i2vNode.id, 1]);
    expect(i2vSamplers[0]?.inputs.latent_image).toEqual([i2vNode.id, 2]);
    expect(i2vSamplers[1]?.inputs.positive).toEqual([i2vNode.id, 0]);
    expect(i2vSamplers[1]?.inputs.negative).toEqual([i2vNode.id, 1]);

    const flf = buildComfyWorkflow(
      {
        mode: 'wan22_flf2v',
        presetId: 'wan22-i2v-14b-fp8',
        prompt: 'Smooth daylight to dusk transition',
        useFastLora: true,
        seed: 22,
      },
      { startName: 'first.png', endName: 'last.png' }
    );

    const flfNode = findNodes(flf.graph, 'WanFirstLastFrameToVideo')[0]!;
    expect(flfNode).toBeDefined();
    expect(findNodes(flf.graph, 'LoadImage')).toHaveLength(2);
    const flfSamplers = findNodes(flf.graph, 'KSamplerAdvanced');
    expect(flfSamplers[0]?.inputs.positive).toEqual([flfNode.id, 0]);
    expect(flfSamplers[0]?.inputs.negative).toEqual([flfNode.id, 1]);
    expect(flfSamplers[0]?.inputs.latent_image).toEqual([flfNode.id, 2]);
  });

  it('builds Wan 2.2 5B TI2V hybrid workflow (with and without start_image)', () => {
    const t2v5b = buildComfyWorkflow({
      mode: 'wan22_ti2v_5b',
      presetId: 'wan22-ti2v-5b-fp16',
      prompt: 'Drone flyover of Cappadocia balloons at sunrise',
      seed: 33,
    });

    expect(t2v5b.resolved.fps).toBe(24);
    expect(t2v5b.resolved.width).toBe(1280);
    expect(t2v5b.resolved.height).toBe(704);
    expect(findNodes(t2v5b.graph, 'VAELoader')[0]?.inputs.vae_name).toBe('wan2.2_vae.safetensors');
    expect(findNodes(t2v5b.graph, 'Wan22ImageToVideoLatent')[0]?.inputs.start_image).toBeUndefined();
    expect(findNodes(t2v5b.graph, 'KSampler')[0]?.inputs).toMatchObject({
      sampler_name: 'uni_pc',
      scheduler: 'simple',
      denoise: 1,
      cfg: 5,
    });
    expect(findNodes(t2v5b.graph, 'CreateVideo')[0]?.inputs.fps).toBe(24);

    const i2v5b = buildComfyWorkflow(
      {
        mode: 'wan22_ti2v_5b',
        presetId: 'wan22-ti2v-5b-fp16',
        prompt: 'Gentle breeze through trees',
        seed: 44,
      },
      { startName: 'frame0.png' }
    );

    const startImg = findNodes(i2v5b.graph, 'LoadImage')[0]!;
    expect(findNodes(i2v5b.graph, 'Wan22ImageToVideoLatent')[0]?.inputs.start_image).toEqual([
      startImg.id,
      0,
    ]);
  });

  it('snaps Wan 2.2 5B TI2V dimensions to multiples of 32 (1280x720 -> 1280x736) while keeping 16-pixel snapping for other modes', () => {
    const ti2v = buildComfyWorkflow({
      mode: 'wan22_ti2v_5b',
      presetId: 'wan22-ti2v-5b-fp16',
      prompt: 'Coastal lighthouse in stormy sea',
      width: 1280,
      height: 720,
      seed: 99,
    });

    expect(ti2v.resolved.width % 32).toBe(0);
    expect(ti2v.resolved.height % 32).toBe(0);
    expect(ti2v.resolved.width).toBe(1280);
    expect(ti2v.resolved.height).toBe(736);

    const latentNode = findNodes(ti2v.graph, 'Wan22ImageToVideoLatent')[0]!;
    expect(latentNode.inputs.width).toBe(1280);
    expect(latentNode.inputs.height).toBe(736);

    const t2v14b = buildComfyWorkflow({
      mode: 'wan22_t2v',
      presetId: 'wan22-t2v-14b-fp16',
      prompt: 'Coastal lighthouse in stormy sea',
      width: 1280,
      height: 720,
      seed: 99,
    });
    expect(t2v14b.resolved.width).toBe(1280);
    expect(t2v14b.resolved.height).toBe(720);
  });

  it('rejects incompatible preset/mode combinations and missing start images cleanly', () => {
    expect(() =>
      buildComfyWorkflow({
        mode: 'wan22_t2v',
        presetId: 'flux2-dev-fp8',
        prompt: 'test',
      })
    ).toThrow(/desteklemiyor/i);

    expect(() =>
      buildComfyWorkflow({
        mode: 'wan22_i2v',
        presetId: 'wan22-i2v-14b-fp16',
        prompt: 'test',
      })
    ).toThrow(/başlangıç görseli/i);

    expect(() =>
      buildComfyWorkflow({
        mode: 'flux2_txt2img',
        presetId: 'non-existent-preset' as MediaStudioPresetId,
        prompt: 'test',
      })
    ).toThrow(/Bilinmeyen model paketi/i);
  });
});
