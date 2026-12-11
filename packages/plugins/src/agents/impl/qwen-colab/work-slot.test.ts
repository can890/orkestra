import './test-home';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getColabQwenStatus, getMainColabSession } from './runtime';
import { startColabToolbox } from './toolbox';
import type * as Toolbox from './toolbox';

// Araç kutusu gerçek makineye bağlanmasın; yalnız ne zaman başlatıldığı izlenir.
vi.mock('./toolbox', async (importOriginal) => ({
  ...(await importOriginal<typeof Toolbox>()),
  startColabToolbox: vi.fn(),
}));
import {
  findColabJobRecord,
  markColabJobMoved,
  readColabJobRecords,
  recordColabJob,
} from './job-registry';
import { migrateIdleDefaults } from './runtime';
import { resolveColabSshControlPath } from './ssh';
import {
  adoptMainMachineAsWorkSlot,
  dismissColabWorkSlot,
  getColabWorkSlotStatus,
  getDefaultColabWorkSlotId,
  listColabWorkSlots,
  resolveColabComputeTarget,
  resolveColabWorkspaceRef,
  returnWorkMachineToMain,
  setDefaultColabWorkSlot,
  settleStaleWorkStart,
  STALE_WORK_START_MS,
} from './work-slot';
import {
  nextColabWorkSlotId,
  readColabWorkSlots,
  resolveColabWorkSlotPath,
  writeColabWorkSlotStatus,
} from './work-slot-state';

const saved = {
  state: process.env.SOVRA_COLAB_STATE_FILE,
  work: process.env.SOVRA_COLAB_WORK_STATE_FILE,
};
const dirs: string[] = [];

afterEach(() => {
  for (const [key, value] of [
    ['SOVRA_COLAB_STATE_FILE', saved.state],
    ['SOVRA_COLAB_WORK_STATE_FILE', saved.work],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function isolate(mainStatus: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'sovra-work-slot-'));
  dirs.push(dir);
  const statePath = join(dir, 'runtime-state.json');
  writeFileSync(
    statePath,
    JSON.stringify({ ownerPid: process.pid, status: { updatedAt: Date.now(), ...mainStatus } })
  );
  process.env.SOVRA_COLAB_STATE_FILE = statePath;
  process.env.SOVRA_COLAB_WORK_STATE_FILE = join(dir, 'work-slot.json');
}

describe('work machine adoption', () => {
  it('keeps the open machine running and moves it from the AI role to the work role', () => {
    isolate({
      phase: 'compute_only',
      aiStatus: 'stopped',
      activeSession: true,
      serverHealthy: false,
      machine: 'G4',
      account: null,
      vmGuardActive: true,
      sessionStartBalance: 2350,
    });
    expect(getColabQwenStatus().activeSession).toBe(true);
    expect(getMainColabSession()).toBe('qwen4');

    vi.mocked(startColabToolbox).mockClear();
    const work = adoptMainMachineAsWorkSlot();
    expect(work).toMatchObject({ active: true, session: 'qwen4', machine: 'G4', account: null });
    // Yapay zekâ makinesi çalışma alanına çevrilince araç kurulumu o makinede başlar.
    expect(startColabToolbox).toHaveBeenCalledTimes(1);
    expect(vi.mocked(startColabToolbox).mock.calls[0]![1]).toBe('qwen4');
    // Yapay zekâ tarafı boşaldı ve bir sonraki makinesini başka adla açacak.
    expect(getColabQwenStatus().activeSession).toBe(false);
    expect(getMainColabSession()).toBe('sovra-ai');
    // Komutlar artık devredilen makineye gider.
    expect(resolveColabComputeTarget().session).toBe('qwen4');
    expect(getColabWorkSlotStatus().active).toBe(true);
    // İkinci kez devretme bir şey yapmaz.
    expect(adoptMainMachineAsWorkSlot()).toBeNull();

    // "Tek makine"ye dönüş: aynı makine kapanmadan yeniden ana makine olur.
    expect(returnWorkMachineToMain()).toBe(true);
    expect(getColabWorkSlotStatus().active).toBe(false);
    expect(getColabQwenStatus()).toMatchObject({ activeSession: true, machine: 'G4' });
    expect(getMainColabSession()).toBe('qwen4');
    expect(resolveColabComputeTarget().session).toBe('qwen4');
  });

  it('does not take the machine away while the AI is running on it', () => {
    isolate({
      phase: 'running',
      aiStatus: 'running',
      activeSession: true,
      serverHealthy: true,
      machine: 'G4',
    });
    vi.mocked(startColabToolbox).mockClear();
    expect(adoptMainMachineAsWorkSlot()).toBeNull();
    expect(getColabQwenStatus().activeSession).toBe(true);
    // Yalnız yapay zekâ olarak kalan makineye araç kurulmaz.
    expect(startColabToolbox).not.toHaveBeenCalled();
  });

  it('keeps SSH sockets of different accounts apart', () => {
    const env = { HOME: '/Users/t' };
    expect(resolveColabSshControlPath('qwen4', env, '/Users/t/.local/bin/colab')).toBe(
      '/Users/t/.local/share/sovra-colab-qwen4/mux-qwen4.sock'
    );
    expect(
      resolveColabSshControlPath(
        'qwen4',
        env,
        '/Users/t/.local/share/sovra-colab-qwen4/accounts/ikinci/colab'
      )
    ).toBe('/Users/t/.local/share/sovra-colab-qwen4/mux-qwen4-ikinci.sock');
  });
});

describe('stuck work machine start', () => {
  it('turns a start that never finished into a clear "not found" error', () => {
    isolate({ phase: 'stopped' });
    const stuck = writeColabWorkSlotStatus({
      phase: 'starting',
      account: 'ikinci',
      machine: 'G4',
      stageLabel: 'İkinci hesap · G4 açılıyor...',
    });
    // Süre dolmadan dokunmaz.
    expect(settleStaleWorkStart(stuck, stuck.updatedAt + 60_000, false).phase).toBe('starting');
    // Bu süreçte sürerken de dokunmaz.
    expect(settleStaleWorkStart(stuck, stuck.updatedAt + STALE_WORK_START_MS + 1, true).phase).toBe(
      'starting'
    );
    const settled = settleStaleWorkStart(stuck, stuck.updatedAt + STALE_WORK_START_MS + 1, false);
    expect(settled.phase).toBe('error');
    expect(settled.active).toBe(false);
    expect(settled.error).toContain('G4 bulunamadı');
    expect(getColabWorkSlotStatus().phase).toBe('error');
  });
});

function openSlot(id: string, machine: 'L4' | 'A100' | 'G4', account: string | null = null) {
  return writeColabWorkSlotStatus(
    { active: true, phase: 'running', session: id, machine, account, stageLabel: machine },
    id
  );
}

describe('several workspaces at once', () => {
  it('reads the old single-machine file as one workspace', () => {
    isolate({ phase: 'stopped' });
    writeFileSync(
      resolveColabWorkSlotPath(),
      JSON.stringify({ active: true, phase: 'running', session: 'sovra-is', machine: 'L4' })
    );
    const state = readColabWorkSlots();
    expect(state.slots).toHaveLength(1);
    expect(state.slots[0]).toMatchObject({ id: 'sovra-is', machine: 'L4', active: true });
    expect(resolveColabComputeTarget().session).toBe('sovra-is');
  });

  it('routes commands to the default workspace and to a named one on request', () => {
    isolate({ phase: 'stopped' });
    openSlot('sovra-is', 'L4');
    expect(nextColabWorkSlotId()).toBe('sovra-is-2');
    openSlot('sovra-is-2', 'A100');
    expect(listColabWorkSlots().map((s) => s.id)).toEqual(['sovra-is', 'sovra-is-2']);

    // Varsayılan seçilmemişken ilk açık alan.
    expect(getDefaultColabWorkSlotId()).toBe('sovra-is');
    expect(resolveColabComputeTarget().session).toBe('sovra-is');
    // İstenen alan kimliğiyle ya da makine adıyla.
    expect(resolveColabComputeTarget('sovra-is-2').session).toBe('sovra-is-2');
    const ref = resolveColabWorkspaceRef('a100');
    expect(ref?.kind === 'work' && ref.slot.id).toBe('sovra-is-2');
    expect(resolveColabWorkspaceRef('H100')).toBeNull();

    // Varsayılanı değiştir.
    expect(setDefaultColabWorkSlot('sovra-is-2')?.id).toBe('sovra-is-2');
    expect(resolveColabComputeTarget().session).toBe('sovra-is-2');
    expect(getColabWorkSlotStatus().machine).toBe('A100');

    // Varsayılan alan kapanınca komutlar açık kalan alana gider; kapanan ek alan listeden düşer.
    writeColabWorkSlotStatus({ active: false, phase: 'stopped' }, 'sovra-is-2');
    expect(listColabWorkSlots().map((s) => s.id)).toEqual(['sovra-is']);
    expect(resolveColabComputeTarget().session).toBe('sovra-is');

    // Hepsi kapanınca ana makineye döner.
    writeColabWorkSlotStatus({ active: false, phase: 'stopped' }, 'sovra-is');
    expect(resolveColabComputeTarget().session).toBe(getMainColabSession());
  });

  it('lets a failed start be dismissed', () => {
    isolate({ phase: 'stopped' });
    openSlot('sovra-is', 'L4');
    writeColabWorkSlotStatus(
      { active: false, phase: 'error', machine: 'A100', error: 'Kota yok' },
      'sovra-is-2'
    );
    expect(listColabWorkSlots().map((s) => s.phase)).toEqual(['running', 'error']);
    dismissColabWorkSlot('sovra-is-2');
    expect(listColabWorkSlots().map((s) => s.id)).toEqual(['sovra-is']);
  });
});

describe('job registry', () => {
  it('remembers where each job runs and how to restart it', () => {
    isolate({ phase: 'stopped' });
    recordColabJob({
      jobId: 'job-1',
      name: 'render',
      session: 'sovra-is',
      startedAt: Date.now(),
      spec: { cwd: '/content/projects/app-1', command: 'python render.py', localDir: '/tmp/app' },
    });
    expect(findColabJobRecord('job-1')?.session).toBe('sovra-is');
    markColabJobMoved('job-1', 'sovra-is-2');
    expect(findColabJobRecord('job-1')).toMatchObject({
      session: 'sovra-is-2',
      movedFrom: 'sovra-is',
      spec: { command: 'python render.py' },
    });
    expect(readColabJobRecords()).toHaveLength(1);
  });
});

describe('idle defaults', () => {
  it('moves untouched old defaults to the new 2-hour default but keeps user choices', () => {
    expect(
      migrateIdleDefaults({ computeIdleTimeoutMinutes: 30, aiIdleTimeoutMinutes: 60 })
    ).toEqual({});
    expect(
      migrateIdleDefaults({ computeIdleTimeoutMinutes: 45, aiIdleTimeoutMinutes: 60 })
    ).toEqual({ computeIdleTimeoutMinutes: 45 });
    // Yeni sürümde kaydedilen 30 dk kullanıcının seçimidir.
    expect(
      migrateIdleDefaults({
        computeIdleTimeoutMinutes: 30,
        aiIdleTimeoutMinutes: 60,
        idleDefaultsVersion: 2,
      })
    ).toEqual({ computeIdleTimeoutMinutes: 30, aiIdleTimeoutMinutes: 60 });
  });
});
