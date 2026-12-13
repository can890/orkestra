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

describe('Huawei SSH projects with an authorized Mac', () => {
  const huawei = {
    ...mac,
    cpuCores: 18,
    cpuModel: 'Intel(R) Core(TM) Ultra 5 125H',
    availableMemGb: 5,
  };
  const desktop = { host: mac, running: 0 };
  const busy = { host: { ...mac, level: 'stressed' as const }, running: 0 };
  it.each([
    ['single', 'G4', 'mac', 'colab'],
    ['single', 'V6E1', 'mac', 'local'],
    ['single', 'L4', 'mac', 'local'],
    ['build', 'G4', 'colab', 'colab'],
    ['build', 'V6E1', 'colab', 'colab'],
    ['build', 'V5E1', 'mac', 'local'],
    ['parallel', 'G4', 'colab', 'colab'],
    ['parallel', 'H100', 'mac', 'colab'],
    ['parallel', 'A100_HM', 'mac', 'local'],
    ['ray', 'V5E1', 'colab', 'colab'],
    ['ray', 'A100', 'mac', 'local'],
    ['gpu', 'L4', 'colab', 'colab'],
    ['tpu', 'V6E1', 'colab', 'colab'],
  ] as const)('ranks %s on %s', (kind, tier, ready, stressed) => {
    const cloud = worker(tier, kind);
    expect(chooseExecution(kind, 'hybrid', huawei, cloud, {}, desktop).target).toBe(ready);
    expect(chooseExecution(kind, 'hybrid', huawei, cloud, {}, busy).target).toBe(stressed);
  });
  it('includes the Mac even with no Colab and leaves the source in control for special cases', () => {
    expect(chooseExecution('single', 'hybrid', huawei, undefined, {}, desktop).target).toBe('mac');
    expect(chooseExecution('single', 'hybrid', huawei, undefined, {}, busy).target).toBe('local');
    expect(
      chooseExecution('single', 'hybrid', huawei, undefined, {}, { ...desktop, running: 2 }).target
    ).toBe('local');
    expect(chooseExecution('build', 'off', huawei, worker('G4'), {}, desktop).target).toBe('local');
    expect(chooseExecution('device', 'hybrid', huawei, worker('G4'), {}, desktop).target).toBe(
      'local'
    );
    expect(chooseExecution('build', 'colab_all', huawei, undefined, {}, desktop).target).toBe(
      'wait'
    );
    expect(chooseExecution('tpu', 'hybrid', huawei, undefined, {}, desktop).target).toBe('wait');
    expect(
      chooseExecution('build', 'hybrid', huawei, undefined, { memoryGb: 12 }, desktop).target
    ).toBe('wait');
    expect(
      chooseExecution('build', 'hybrid', huawei, undefined, { memoryGb: 6 }, desktop).target
    ).toBe('mac');
  });
  it('picks a faster ready slot over a busy Mac and respects the source RAM floor', () => {
    expect(chooseExecution('build', 'hybrid', huawei, worker('H100'), {}, busy).target).toBe(
      'colab'
    );
    expect(
      chooseExecution('parallel', 'hybrid', huawei, worker('V5E1', 'parallel'), {}, busy).target
    ).toBe('colab');
    expect(
      chooseExecution('build', 'hybrid', huawei, worker('A100_HM'), { memoryGb: 12 }, desktop)
        .target
    ).toBe('colab');
  });

  it('still compares Huawei to ready workers when a Mac executable is missing', () => {
    const missing = { ...desktop, supported: false };
    expect(
      chooseExecution('single', 'hybrid', huawei, worker('G4', 'single'), {}, missing).target
    ).toBe('colab');
    expect(
      chooseExecution('single', 'hybrid', huawei, worker('L4', 'single'), {}, missing).target
    ).toBe('local');
  });

  it('uses actual timings and does not restart nearly finished work', () => {
    const fast = worker('G4');
    expect(
      chooseExecution(
        'build',
        'hybrid',
        huawei,
        fast,
        { localSeconds: 100, remainingSeconds: 14 },
        desktop
      ).target
    ).toBe('local');
    expect(
      chooseExecution(
        'build',
        'hybrid',
        huawei,
        fast,
        { localSeconds: 100, overheadSeconds: 80 },
        desktop
      ).target
    ).toBe('mac');
    expect(
      chooseExecution(
        'single',
        'hybrid',
        huawei,
        undefined,
        { localSeconds: 10 },
        { ...desktop, overheadSeconds: 8 }
      ).target
    ).toBe('local');
    expect(
      chooseExecution(
        'build',
        'hybrid',
        huawei,
        { ...fast, measuredSeconds: 95 },
        { localSeconds: 100 },
        { ...desktop, measuredSeconds: 40 }
      ).target
    ).toBe('mac');
  });
});
