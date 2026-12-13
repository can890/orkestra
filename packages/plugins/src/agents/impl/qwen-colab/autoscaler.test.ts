import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ColabAccountInfo } from './accounts';
import {
  AUTO_SCALE_IDLE_GRACE_MS,
  AUTO_SCALE_VM_GUARD_IDLE_MINUTES,
  bootstrapBurstProjectDepsIfNeeded,
  detectColabBottleneck,
  isHeavyColabCommand,
  needsNodeProjectDeps,
  pickAutoScaleAccount,
  reapIdleColabAutoScaledSlots,
  recordColabJobCount,
  resetColabAutoScalerForTests,
  resolveAutoScaledColabTarget,
  trackColabSessionOpEnd,
  trackColabSessionOpStart,
  triggerColabAutoScaleBurst,
} from './autoscaler';
import { deriveMeasuredMachineRates } from './runtime';
import type { ColabHardwareInfo } from './ssh';
import {
  defaultColabWorkSlotStatus,
  writeColabWorkSlotStatus,
  writeColabWorkSlots,
  type ColabWorkSlotStatus,
} from './work-slot-state';

const hw = (over: Partial<ColabHardwareInfo> = {}): ColabHardwareInfo => ({
  gpuName: 'Tesla T4',
  gpuShort: 'T4',
  vramTotalMb: 15360,
  vramUsedMb: 500,
  gpuUtilPct: 10,
  cpuCores: 8,
  ramGb: 51,
  ramUsedGb: 6,
  ramFreeGb: 45,
  diskTotalGb: 235,
  diskUsedGb: 30,
  diskFreeGb: 205,
  ...over,
});

const slot = (over: Partial<ColabWorkSlotStatus> = {}): ColabWorkSlotStatus => ({
  ...defaultColabWorkSlotStatus(over.id ?? 'sovra-is'),
  active: true,
  phase: 'running',
  machine: 'T4_HM',
  hardware: hw(),
  startedAt: 1_700_000_000_000,
  ...over,
});

describe('deriveMeasuredMachineRates', () => {
  it('learns real Google hourly rate for a standalone work slot (e.g. T4_HM = 2.17)', () => {
    const next = deriveMeasuredMachineRates(
      { G4: 12.35, L4: 2.73 },
      [{ activeAssignments: 1, usageRatePerHour: 2.17, machines: ['T4_HM'] }]
    );
    expect(next).toEqual({ G4: 12.35, L4: 2.73, T4_HM: 2.17 });
  });

  it('updates an existing rate when Google changes live rate for a single machine', () => {
    const next = deriveMeasuredMachineRates(
      { T4_HM: 1.3 },
      [{ activeAssignments: 1, usageRatePerHour: 2.174, machines: ['T4_HM'] }]
    );
    expect(next).toEqual({ T4_HM: 2.17 });
  });

  it('derives per-machine rate when multiple identical machines run on one account', () => {
    const next = deriveMeasuredMachineRates({}, [
      { activeAssignments: 2, usageRatePerHour: 5.46, machines: ['L4', 'L4'] },
    ]);
    expect(next).toEqual({ L4: 2.73 });
  });

  it('deduces one unknown machine rate on a mixed account without overwriting known rates', () => {
    const next = deriveMeasuredMachineRates({ T4_HM: 2.17 }, [
      { activeAssignments: 2, usageRatePerHour: 4.9, machines: ['T4_HM', 'L4'] },
    ]);
    expect(next).toEqual({ T4_HM: 2.17, L4: 2.73 });

    // İkisi de zaten biliniyorsa karma toplamdan mevcut değeri bozmaz.
    const unchanged = deriveMeasuredMachineRates({ T4_HM: 2.17, L4: 2.73 }, [
      { activeAssignments: 2, usageRatePerHour: 5.1, machines: ['T4_HM', 'L4'] },
    ]);
    expect(unchanged).toBeNull();
  });
});

describe('Colab autoscaler heuristics & account selection', () => {
  it('classifies heavy commands and Node project runner commands accurately', () => {
    expect(isHeavyColabCommand('pnpm exec nx build @orkestra/plugins')).toBe(true);
    expect(isHeavyColabCommand('ffmpeg -i in.mp4 out.mp4')).toBe(true);
    expect(isHeavyColabCommand('git status && pnpm test')).toBe(true);
    expect(isHeavyColabCommand('python3 train.py')).toBe(true);
    expect(isHeavyColabCommand('rg -n foo packages/')).toBe(false);
    expect(isHeavyColabCommand('git status')).toBe(false);
    expect(isHeavyColabCommand('codesign --verify /Applications/Orkestra.app')).toBe(false);

    expect(needsNodeProjectDeps('pnpm exec vitest run')).toBe(true);
    expect(needsNodeProjectDeps('pnpm install --frozen-lockfile')).toBe(false);
    expect(needsNodeProjectDeps('ffmpeg -i a.mp4 b.mp4')).toBe(false);
  });

  it('detects bottlenecks on concurrency saturation, stacked heavy jobs, RAM/GPU pressure, or mux limits', () => {
    const now = 1_700_000_000_000;
    expect(
      detectColabBottleneck({
        inFlight: 0,
        inFlightHeavy: 0,
        incomingHeavy: false,
        hardware: hw(),
        lastMuxPressureAt: null,
        now,
      }).bottleneck
    ).toBe(false);

    expect(
      detectColabBottleneck({
        inFlight: 2,
        inFlightHeavy: 0,
        incomingHeavy: false,
        hardware: hw(),
        lastMuxPressureAt: null,
        now,
      }).bottleneck
    ).toBe(true);

    expect(
      detectColabBottleneck({
        inFlight: 1,
        inFlightHeavy: 1,
        incomingHeavy: true,
        hardware: hw(),
        lastMuxPressureAt: null,
        now,
      }).bottleneck
    ).toBe(true);

    expect(
      detectColabBottleneck({
        inFlight: 1,
        inFlightHeavy: 0,
        incomingHeavy: false,
        hardware: hw({ ramGb: 50, ramUsedGb: 43 }),
        lastMuxPressureAt: null,
        now,
      }).bottleneck
    ).toBe(true);

    expect(
      detectColabBottleneck({
        inFlight: 1,
        inFlightHeavy: 0,
        incomingHeavy: false,
        hardware: hw(),
        lastMuxPressureAt: now - 10_000,
        now,
      }).bottleneck
    ).toBe(true);
  });

  it('prefers an idle second account with healthy balance for burst scaling', () => {
    const accounts: ColabAccountInfo[] = [
      {
        id: 'ana',
        label: 'Ana hesap',
        balanceUnits: 2189,
        usageRatePerHour: 2.17,
        activeAssignments: 1,
        error: null,
      },
      {
        id: 'ikinci',
        label: 'İkinci hesap',
        balanceUnits: 2019,
        usageRatePerHour: 0,
        activeAssignments: 0,
        error: null,
      },
    ];
    expect(pickAutoScaleAccount(accounts, [slot({ account: null })], 'ana', false)).toBe('ikinci');

    // İkinci hesabın bakiyesi bittiyse ana hesaba düşer.
    const lowSecond: ColabAccountInfo[] = [
      accounts[0]!,
      { ...accounts[1]!, balanceUnits: 0.5 },
    ];
    expect(pickAutoScaleAccount(lowSecond, [slot({ account: null })], 'ana', false)).toBe('ana');

    // Tüm hesaplar bittiyse açılış denemez.
    const depleted: ColabAccountInfo[] = [
      { ...accounts[0]!, balanceUnits: 0.2 },
      { ...accounts[1]!, balanceUnits: 0 },
    ];
    expect(pickAutoScaleAccount(depleted, [], 'ana', false)).toBeNull();
  });
});

describe('Colab autoscaler routing, burst launch, project deps & idle reaper', () => {
  let tempDir: string;
  let origWorkPath: string | undefined;

  beforeEach(() => {
    resetColabAutoScalerForTests();
    tempDir = mkdtempSync(join(tmpdir(), 'sovra-autoscale-test-'));
    origWorkPath = process.env.SOVRA_COLAB_WORK_STATE_FILE;
    process.env.SOVRA_COLAB_WORK_STATE_FILE = join(tempDir, 'work-slot.json');
  });

  afterEach(() => {
    resetColabAutoScalerForTests();
    if (origWorkPath === undefined) delete process.env.SOVRA_COLAB_WORK_STATE_FILE;
    else process.env.SOVRA_COLAB_WORK_STATE_FILE = origWorkPath;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('triggers a compatible background burst on bottleneck and routes work to the burst worker once ready', () => {
    const primary = slot({ id: 'sovra-is', session: 'sovra-is', machine: 'T4_HM' });
    writeColabWorkSlots({ defaultId: 'sovra-is', slots: [primary] });

    const triggerBurst = vi.fn(async () => null);
    trackColabSessionOpStart('sovra-is', 'pnpm exec nx build @orkestra/plugins');

    const res = resolveAutoScaledColabTarget({
      command: 'pnpm exec vitest run',
      deps: {
        getMainStatus: () => ({ activeSession: false, hardware: null }) as never,
        getMainSession: () => 'sovra-ai',
        isMainShared: () => false,
        resolveDefaultTarget: () => ({ colabBin: 'colab', session: 'sovra-is' }),
        getMuxPressureAt: () => null,
        getComputeConfig: () => ({
          autoOffloadEnabled: true,
          autoScaleEnabled: true,
          computeIdleTimeoutMinutes: 120,
          aiIdleTimeoutMinutes: 120,
        }),
        triggerBurst,
      },
    });

    expect(res.session).toBe('sovra-is');
    expect(res.triggeredScale).toBe(true);
    expect(triggerBurst).toHaveBeenCalledTimes(1);

    // Yedek makine hazır olunca gelen yeni iş doğrudan ona yönlenir.
    const burst = slot({
      id: 'sovra-yedek-1',
      session: 'sovra-yedek-1',
      machine: 'L4',
      autoScaled: true,
    });
    writeColabWorkSlots({ defaultId: 'sovra-is', slots: [primary, burst] });

    const routed = resolveAutoScaledColabTarget({
      command: 'pnpm exec vitest run',
      deps: {
        getMainStatus: () => ({ activeSession: false, hardware: null }) as never,
        getMainSession: () => 'sovra-ai',
        isMainShared: () => false,
        resolveDefaultTarget: () => ({ colabBin: 'colab', session: 'sovra-is' }),
        getMuxPressureAt: () => null,
        getComputeConfig: () => ({
          autoOffloadEnabled: true,
          autoScaleEnabled: true,
          computeIdleTimeoutMinutes: 120,
          aiIdleTimeoutMinutes: 120,
        }),
        triggerBurst,
      },
    });
    expect(routed.session).toBe('sovra-yedek-1');
    expect(routed.autoRouted).toBe(true);
    expect(routed.autoScaledSlot).toBe(true);
    expect(routed.triggeredScale).toBe(false);
    trackColabSessionOpEnd('sovra-is', 'pnpm exec nx build @orkestra/plugins');
  });

  it('provisions burst worker with G4 -> V6E1 fallback, awaits toolbox, and uses short idle guard', async () => {
    const primary = slot({ id: 'sovra-is', session: 'sovra-is', account: null, machine: 'T4_HM' });
    writeColabWorkSlots({ defaultId: 'sovra-is', slots: [primary] });

    const startWorkSlot = vi.fn(async (opts) =>
      slot({
        id: opts.slotId ?? 'sovra-yedek-1',
        session: opts.slotId ?? 'sovra-yedek-1',
        account: opts.account ?? null,
        machine: 'L4',
        autoScaled: true,
      })
    );

    const started = await triggerColabAutoScaleBurst('yoğun iş', {
      getComputeConfig: () => ({
        autoOffloadEnabled: true,
        autoScaleEnabled: true,
        computeIdleTimeoutMinutes: 120,
        aiIdleTimeoutMinutes: 120,
      }),
      getMainStatus: () => ({ activeSession: false }) as never,
      getMainAccount: () => 'ana',
      listAccountIds: () => ['ana', 'ikinci'],
      readAccounts: async () => [
        {
          id: 'ana',
          label: 'Ana hesap',
          balanceUnits: 2100,
          usageRatePerHour: 2.17,
          activeAssignments: 1,
          error: null,
        },
        {
          id: 'ikinci',
          label: 'İkinci hesap',
          balanceUnits: 2000,
          usageRatePerHour: 0,
          activeAssignments: 0,
          error: null,
        },
      ],
      resolveBinary: () => 'colab',
      startWorkSlot,
      dismissSlot: vi.fn(),
    });

    expect(started?.id).toBe('sovra-yedek-1');
    expect(startWorkSlot).toHaveBeenCalledWith(
      expect.objectContaining({
        slotId: 'sovra-yedek-1',
        machine: 'G4',
        fallbackMachines: ['G4', 'V6E1', 'H100', 'V5E1', 'A100_HM', 'A100', 'L4'],
        account: 'ikinci',
        autoScaled: true,
        awaitToolbox: true,
        computeIdleTimeoutMinutes: AUTO_SCALE_VM_GUARD_IDLE_MINUTES,
      })
    );
  });

  it('selects G4 then v6e for new pieces without touching pinned sessions or replaying work', () => {
    const l4 = slot({ id: 'l', session: 'l', machine: 'L4' });
    const g4 = slot({ id: 'g', session: 'g', machine: 'G4', hardware: hw({ cpuCores: 48 }) });
    const v6 = slot({ id: 'v', session: 'v', machine: 'V6E1', hardware: hw({ cpuCores: 44 }) });
    let slots = [l4, v6, g4];
    const triggerBurst = vi.fn(async () => null);
    const deps = {
      readWorkSlots: () => ({ defaultId: 'l', slots }),
      getMainStatus: () => ({ activeSession: false }) as never,
      getMainSession: () => 'main',
      getMuxPressureAt: () => null,
      resolveDefaultTarget: (session?: string) => ({ session: session ?? 'l', colabBin: 'colab' }),
      getComputeConfig: () => ({
        autoOffloadEnabled: true,
        autoScaleEnabled: true,
        computeIdleTimeoutMinutes: 120,
        aiIdleTimeoutMinutes: 120,
      }),
      triggerBurst,
    };
    const projectHost = {
      level: 'healthy' as const,
      cpuCores: 10,
      cpuModel: 'Apple M5',
      loadPerCore: 0.2,
      availableMemGb: 8,
    };
    const resolve = (command: string) =>
      resolveAutoScaledColabTarget({ command, projectHost, deps });
    expect(resolve('cargo build').route).toMatchObject({ target: 'colab', session: 'g' });
    expect(resolve('cargo build -j1').route?.target).toBe('local');
    const byHistory = resolveAutoScaledColabTarget({
      projectHost,
      deps,
      command: 'cargo build',
      measured: (session) => (session === 'g' ? 90 : session === 'v' ? 25 : undefined),
      timing: { localSeconds: 60 },
    });
    expect(byHistory.route).toMatchObject({ target: 'colab', session: 'v', remoteSeconds: 25 });
    const off = resolveAutoScaledColabTarget({
      projectHost,
      command: 'cargo build',
      deps: {
        ...deps,
        getComputeConfig: () => ({ ...deps.getComputeConfig(), autoOffloadEnabled: false }),
      },
    });
    expect(off.route?.target).toBe('local');
    expect(triggerBurst).not.toHaveBeenCalled();
    expect(
      resolveAutoScaledColabTarget({ command: 'cargo build', explicitSession: 'l', deps }).session
    ).toBe('l');
    expect(
      resolveAutoScaledColabTarget({
        projectHost,
        command: 'cargo build',
        deps,
        preparing: new Map([['g', 1]]),
      }).route?.session
    ).toBe('v');
    recordColabJobCount('g', 2);
    expect(resolve('cargo build').route?.session).toBe('v');
    recordColabJobCount('g', 0);
    slots = [l4, { ...g4, phase: 'starting', active: false }, v6];
    expect(resolve('pnpm run build').route?.session).toBe('v');
    expect(resolve('nvidia-smi').route?.session).toBe('l');
    slots = [v6];
    expect(resolve('torchrun train.py').route?.target).toBe('wait');
    expect(triggerBurst.mock.calls[0]).not.toContainEqual(expect.arrayContaining(['V6E1']));
    slots = [l4];
    triggerBurst.mockClear();
    expect(
      resolveAutoScaledColabTarget({
        projectHost,
        command: 'cargo build',
        deps: {
          ...deps,
          getComputeConfig: () => ({ ...deps.getComputeConfig(), autoScaleEnabled: false }),
        },
      }).triggeredScale
    ).toBe(false);
    expect(triggerBurst).not.toHaveBeenCalled();
    expect(resolve('cargo build').route?.target).toBe('local');
    expect(triggerBurst).toHaveBeenCalledWith(expect.any(String), ['G4', 'V6E1']);
    slots = [g4];
    expect(resolve('cargo build').route?.session).toBe('g');
    expect(
      resolveAutoScaledColabTarget({
        projectHost,
        deps,
        command: 'cargo build',
        timing: { memoryGb: 80 },
      }).route?.target
    ).toBe('wait');
    slots = [];
    triggerBurst.mockClear();
    expect(resolve('cargo build').route?.target).toBe('local');
    expect(triggerBurst).not.toHaveBeenCalled();
  });

  it('can use a trusted Mac while waiting and never picks a TPU for a GPU task', () => {
    const l4 = slot({ id: 'l', session: 'l', machine: 'L4', hardware: hw({ cpuCores: 12 }) });
    const g4 = slot({ id: 'g', session: 'g', machine: 'G4', hardware: hw({ cpuCores: 48 }) });
    const v6 = slot({ id: 'v', session: 'v', machine: 'V6E1', hardware: hw({ cpuCores: 44 }) });
    let slots: ColabWorkSlotStatus[] = [];
    const deps = {
      readWorkSlots: () => ({ defaultId: 'l', slots }),
      getMainStatus: () => ({ activeSession: false }) as never,
      getMainSession: () => 'main',
      getMuxPressureAt: () => null,
      resolveDefaultTarget: () => ({ session: 'l', colabBin: 'colab' }),
      getComputeConfig: () => ({
        autoOffloadEnabled: true,
        autoScaleEnabled: false,
        computeIdleTimeoutMinutes: 120,
        aiIdleTimeoutMinutes: 120,
      }),
    };
    const projectHost = {
      level: 'healthy' as const,
      cpuCores: 18,
      cpuModel: 'Intel(R) Core(TM) Ultra 5 125H',
      loadPerCore: 0.2,
      availableMemGb: 5,
    };
    const mac = { host: { ...projectHost, cpuCores: 10, cpuModel: 'Apple M5' }, running: 0 };
    const route = (command: string) =>
      resolveAutoScaledColabTarget({ command, projectHost, mac, deps }).route;
    expect(route('python3 check.py')?.target).toBe('mac');
    slots = [l4, { ...g4, active: false, phase: 'starting' }];
    expect(route('cargo build')?.target).toBe('mac');
    slots = [l4, v6, g4];
    expect(route('pnpm build')).toMatchObject({ target: 'colab', session: 'g' });
    expect(route('cargo build -j1')?.target).toBe('mac');
    slots = [v6];
    expect(route('rtrace -n 16 scene.oct')?.session).toBe('v');
    expect(route('torchrun train.py')?.target).toBe('wait');
    expect(
      resolveAutoScaledColabTarget({
        command: 'git status',
        sourceOnly: true,
        projectHost,
        mac,
        deps,
      }).route?.target
    ).toBe('local');
  });

  it('installs project dependencies once on a fresh auto-scaled worker for JS commands only', async () => {
    writeColabWorkSlotStatus(
      slot({ id: 'sovra-yedek-1', session: 'sovra-yedek-1', autoScaled: true }),
      'sovra-yedek-1'
    );
    const runCommand = vi.fn(async () => ({
      stdout: 'SOVRA_DEPS_INSTALLED\n',
      stderr: '',
      code: 0,
    }));

    // JS dışı komutta kurulum yapılmaz.
    expect(
      await bootstrapBurstProjectDepsIfNeeded({
        session: 'sovra-yedek-1',
        remoteDir: '/content/projects/demo',
        command: 'rg foo src/',
        colabBin: 'colab',
        runCommand,
      })
    ).toBe(false);
    expect(runCommand).not.toHaveBeenCalled();

    // İlk JS komutunda bir kez kurulum yapılır, ikincide önbellekten geçilir.
    expect(
      await bootstrapBurstProjectDepsIfNeeded({
        session: 'sovra-yedek-1',
        remoteDir: '/content/projects/demo',
        command: 'pnpm exec vitest run',
        colabBin: 'colab',
        runCommand,
      })
    ).toBe(true);
    expect(runCommand).toHaveBeenCalledTimes(1);

    expect(
      await bootstrapBurstProjectDepsIfNeeded({
        session: 'sovra-yedek-1',
        remoteDir: '/content/projects/demo',
        command: 'pnpm exec oxlint',
        colabBin: 'colab',
        runCommand,
      })
    ).toBe(false);
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it('uses a single 10-minute post-job idle timeout for both local reaper and VM guardian', () => {
    expect(AUTO_SCALE_VM_GUARD_IDLE_MINUTES).toBe(10);
    expect(AUTO_SCALE_IDLE_GRACE_MS).toBe(10 * 60_000);
  });

  it('reaps idle auto-scaled slots only after all local and remote jobs finish and 10m grace expires, never manual slots', async () => {
    let clock = 1_700_000_000_000;
    const manual = slot({ id: 'sovra-is', session: 'sovra-is', autoScaled: false, startedAt: clock });
    const burst = slot({
      id: 'sovra-yedek-1',
      session: 'sovra-yedek-1',
      machine: 'L4',
      autoScaled: true,
      startedAt: clock,
    });
    writeColabWorkSlots({ defaultId: 'sovra-is', slots: [manual, burst] });

    const stopWorkSlot = vi.fn(async (id: string) => {
      writeColabWorkSlotStatus({ active: false, phase: 'stopped', autoScaled: false }, id);
      return defaultColabWorkSlotStatus(id);
    });
    const refreshStatus = vi.fn(async () => undefined);
    const refreshWorkSlots = vi.fn(async () => []);

    // 9 dakika boşta: 10 dk dolmadığı için henüz kapanmaz.
    clock += 9 * 60_000;
    expect(
      await reapIdleColabAutoScaledSlots({
        now: () => clock,
        inspectRemoteActivity: async () => ({ activeJobs: 0, lastActivityAt: clock - 9 * 60_000 }),
        stopWorkSlot,
        refreshWorkSlots,
        refreshStatus,
      })
    ).toEqual([]);
    expect(stopWorkSlot).not.toHaveBeenCalled();

    // Uzak arka plan işi sürerken 10 dk geçmiş olsa bile kapanmaz.
    clock += 2 * 60_000;
    expect(
      await reapIdleColabAutoScaledSlots({
        now: () => clock,
        inspectRemoteActivity: async () => ({ activeJobs: 1, lastActivityAt: clock }),
        stopWorkSlot,
        refreshWorkSlots,
        refreshStatus,
      })
    ).toEqual([]);
    expect(stopWorkSlot).not.toHaveBeenCalled();

    // Uzak iş bittikten 9 dakika sonra hâlâ kapanmaz.
    const finishedAt = clock;
    clock += 9 * 60_000;
    expect(
      await reapIdleColabAutoScaledSlots({
        now: () => clock,
        inspectRemoteActivity: async () => ({ activeJobs: 0, lastActivityAt: finishedAt }),
        stopWorkSlot,
        refreshWorkSlots,
        refreshStatus,
      })
    ).toEqual([]);
    expect(stopWorkSlot).not.toHaveBeenCalled();

    // Uzak iş bittikten >= 10 dakika sonra yalnız otomatik yedek makine kapanır; manuel kalır.
    clock += 60_000;
    const stopped = await reapIdleColabAutoScaledSlots({
      now: () => clock,
      inspectRemoteActivity: async () => ({ activeJobs: 0, lastActivityAt: finishedAt }),
      stopWorkSlot,
      refreshWorkSlots,
      refreshStatus,
    });
    expect(stopped).toEqual(['sovra-yedek-1']);
    expect(stopWorkSlot).toHaveBeenCalledTimes(1);
    expect(stopWorkSlot).toHaveBeenCalledWith('sovra-yedek-1');
    expect(refreshStatus).toHaveBeenCalledTimes(1);
  });

  it('preserves accumulated idleSince across temporary primary bottleneck pressure so burst worker reaps immediately once pressure clears', async () => {
    let clock = 1_700_000_000_000;
    const manual = slot({ id: 'sovra-is', session: 'sovra-is', autoScaled: false, startedAt: clock });
    const burst = slot({
      id: 'sovra-yedek-1',
      session: 'sovra-yedek-1',
      machine: 'L4',
      autoScaled: true,
      startedAt: clock,
    });
    writeColabWorkSlots({ defaultId: 'sovra-is', slots: [manual, burst] });

    const stopWorkSlot = vi.fn(async (id: string) => {
      writeColabWorkSlotStatus({ active: false, phase: 'stopped', autoScaled: false }, id);
      return defaultColabWorkSlotStatus(id);
    });
    const refreshStatus = vi.fn(async () => undefined);
    const refreshWorkSlots = vi.fn(async () => []);

    // İlk kontrolde uzak son aktivite null ise idleSince bu ana (t = 10 dk) kaydedilir.
    clock += AUTO_SCALE_IDLE_GRACE_MS;
    expect(
      await reapIdleColabAutoScaledSlots({
        now: () => clock,
        inspectRemoteActivity: async () => ({ activeJobs: 0, lastActivityAt: null }),
        stopWorkSlot,
        refreshWorkSlots,
        refreshStatus,
      })
    ).toEqual([]);
    expect(stopWorkSlot).not.toHaveBeenCalled();

    // Birincil makine geçici olarak darboğaza girer (2 ağır komut).
    trackColabSessionOpStart('sovra-is', 'pnpm exec nx build @orkestra/plugins', clock);
    trackColabSessionOpStart('sovra-is', 'pnpm exec vitest run', clock);

    clock += 6 * 60_000;
    expect(
      await reapIdleColabAutoScaledSlots({
        now: () => clock,
        inspectRemoteActivity: async () => ({ activeJobs: 0, lastActivityAt: null }),
        stopWorkSlot,
        refreshWorkSlots,
        refreshStatus,
      })
    ).toEqual([]);
    expect(stopWorkSlot).not.toHaveBeenCalled();

    // Birincil baskı kalkınca ve toplam boşta süresi >= 10 dk olunca yeniden 10 dk beklemeden anında kapanır.
    trackColabSessionOpEnd('sovra-is', 'pnpm exec nx build @orkestra/plugins', clock);
    trackColabSessionOpEnd('sovra-is', 'pnpm exec vitest run', clock);

    clock += 4 * 60_000;
    const stopped = await reapIdleColabAutoScaledSlots({
      now: () => clock,
      inspectRemoteActivity: async () => ({ activeJobs: 0, lastActivityAt: null }),
      stopWorkSlot,
      refreshWorkSlots,
      refreshStatus,
    });
    expect(stopped).toEqual(['sovra-yedek-1']);
    expect(stopWorkSlot).toHaveBeenCalledTimes(1);
  });

  it('reconciles work slots via refreshWorkSlots when SSH returns null after >= 10m idle without force-stopping a potentially live job', async () => {
    let clock = 1_700_000_000_000;
    const burst = slot({
      id: 'sovra-yedek-1',
      session: 'sovra-yedek-1',
      machine: 'L4',
      autoScaled: true,
      startedAt: clock,
    });
    writeColabWorkSlots({ defaultId: 'sovra-yedek-1', slots: [burst] });

    const stopWorkSlot = vi.fn(async (id: string) => defaultColabWorkSlotStatus(id));
    const refreshStatus = vi.fn(async () => undefined);
    const refreshWorkSlots = vi.fn(async () => {
      writeColabWorkSlotStatus({ active: false, phase: 'stopped', autoScaled: false }, 'sovra-yedek-1');
      return [];
    });

    // 10 dk dolmadan SSH sorgusu bile yapılmaz ve refreshWorkSlots tetiklenmez.
    clock += 9 * 60_000;
    expect(
      await reapIdleColabAutoScaledSlots({
        now: () => clock,
        inspectRemoteActivity: async () => null,
        stopWorkSlot,
        refreshWorkSlots,
        refreshStatus,
      })
    ).toEqual([]);
    expect(refreshWorkSlots).not.toHaveBeenCalled();
    expect(stopWorkSlot).not.toHaveBeenCalled();

    // >= 10 dk boşta kalınca SSH null dönerse (ör. VM içi 10 dk bekçisi zaten kapattıysa)
    // stopWorkSlot zorlamadan refreshWorkSlots ile durumu eşitler.
    clock += 60_000;
    expect(
      await reapIdleColabAutoScaledSlots({
        now: () => clock,
        inspectRemoteActivity: async () => null,
        stopWorkSlot,
        refreshWorkSlots,
        refreshStatus,
      })
    ).toEqual([]);
    expect(refreshWorkSlots).toHaveBeenCalledTimes(1);
    expect(stopWorkSlot).not.toHaveBeenCalled();
  });
});
