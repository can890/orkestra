import { describe, expect, it } from 'vitest';
import {
  burstOrder,
  chooseExecution,
  commandWorkload,
  machineSpeed,
  type Workload,
} from './compute-speed';
import type { ColabGpuTier } from './ssh';

const mac = {
  level: 'healthy' as const,
  cpuModel: 'Apple M5',
  cpuCores: 10,
  availableMemGb: 8,
  loadPerCore: 0.15,
};
function worker(tier: ColabGpuTier, kind: Workload = 'build') {
  return { session: 'work', machine: tier, speed: machineSpeed(kind, tier) };
}

describe('adaptive routing', () => {
  it.each([
    ['xcodebuild -scheme Desktop', 'device'],
    ['pnpm exec electron-builder --mac', 'device'],
    ['git status && codesign -s - App', 'device'],
    ['rg CUDA docs', 'single'],
    ['pnpm exec jest --runInBand', 'single'],
    ['cargo build -j 1', 'single'],
    ['rtrace -I scene.oct', 'single'],
    ['rtrace -n 16 scene.oct', 'ray'],
    ['blender -b scene.blend -a', 'ray'],
    ['blender -b scene.blend -a -- --cycles-device OPTIX', 'gpu'],
    ['ffmpeg -i a.mp4 -c:v h264_nvenc b.mp4', 'gpu'],
    ['python train.py --device tpu', 'tpu'],
    ['python train.py', 'gpu'],
    ['pnpm run build', 'build'],
    ['pnpm vitest run', 'parallel'],
  ])('classifies %s as %s', (command, kind) => expect(commandWorkload(command)).toBe(kind));

  it('uses v6e for builds and CPU renders, never as a CUDA fallback', () => {
    expect(burstOrder('build').slice(0, 2)).toEqual(['G4', 'V6E1']);
    expect(burstOrder('ray').slice(0, 2)).toEqual(['G4', 'V6E1']);
    expect(burstOrder('gpu')).not.toContain('V6E1');
    expect(burstOrder('tpu')).toEqual(['V6E1', 'V5E1']);
    expect(machineSpeed('gpu', 'V5E1')).toBe(0);
    expect(machineSpeed('tpu', 'G4')).toBe(0);
  });

  it('compares project hardware, load, RAM and mode independently', () => {
    expect(chooseExecution('build', 'hybrid', mac, worker('V6E1')).target).toBe('colab');
    expect(chooseExecution('build', 'hybrid', mac, worker('L4')).target).toBe('local');
    expect(
      chooseExecution('build', 'hybrid', { ...mac, cpuModel: 'Apple M5 Ultra' }, worker('G4'))
        .target
    ).toBe('local');
    expect(
      chooseExecution('build', 'hybrid', { ...mac, cpuModel: 'Other', cpuCores: 2 }, worker('L4'))
        .target
    ).toBe('colab');
    expect(
      chooseExecution(
        'parallel',
        'hybrid',
        { ...mac, level: 'stressed' },
        worker('A100', 'parallel')
      ).target
    ).toBe('colab');
    expect(chooseExecution('build', 'hybrid', mac, undefined).target).toBe('local');
    expect(chooseExecution('gpu', 'hybrid', mac, undefined).target).toBe('wait');
    expect(chooseExecution('single', 'hybrid', mac, worker('G4', 'single')).target).toBe('local');
    expect(chooseExecution('build', 'hybrid', mac, undefined, { memoryGb: 16 }).target).toBe(
      'wait'
    );
    expect(chooseExecution('single', 'colab_all', mac, worker('G4', 'single')).target).toBe(
      'colab'
    );
    expect(chooseExecution('device', 'colab_all', mac, worker('G4')).target).toBe('local');
    expect(chooseExecution('build', 'off', mac, worker('G4')).target).toBe('local');
  });

  it('protects completed work and compares the remaining time to a complete restart with overhead', () => {
    const w = { ...worker('G4'), measuredSeconds: 40 };
    const plan = (remainingSeconds: number, overheadSeconds: number) =>
      chooseExecution('build', 'hybrid', mac, w, { remainingSeconds, overheadSeconds });
    expect(plan(60, 18)).toMatchObject({ target: 'local', remoteSeconds: 58 });
    expect(plan(80, 30).target).toBe('local');
    expect(plan(90, 32).target).toBe('colab');
    expect(plan(300, 10).target).toBe('colab');
    expect(
      chooseExecution('build', 'hybrid', mac, worker('G4'), { remainingSeconds: 120 }).target
    ).toBe('local');
    expect(
      chooseExecution('build', 'hybrid', mac, worker('G4'), {
        remainingSeconds: 25,
        localSeconds: 120,
      }).target
    ).toBe('local');
    expect(
      chooseExecution('build', 'hybrid', mac, worker('G4'), {
        localSeconds: 20,
        overheadSeconds: 15,
      }).target
    ).toBe('local');
  });
});
