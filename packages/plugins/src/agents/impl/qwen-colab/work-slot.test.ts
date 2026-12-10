import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getColabQwenStatus, getMainColabSession } from './runtime';
import { resolveColabSshControlPath } from './ssh';
import {
  adoptMainMachineAsWorkSlot,
  getColabWorkSlotStatus,
  resolveColabComputeTarget,
  returnWorkMachineToMain,
  settleStaleWorkStart,
  STALE_WORK_START_MS,
} from './work-slot';
import { writeColabWorkSlotStatus } from './work-slot-state';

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

    const work = adoptMainMachineAsWorkSlot();
    expect(work).toMatchObject({ active: true, session: 'qwen4', machine: 'G4', account: null });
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
    expect(adoptMainMachineAsWorkSlot()).toBeNull();
    expect(getColabQwenStatus().activeSession).toBe(true);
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
    expect(
      settleStaleWorkStart(stuck, stuck.updatedAt + STALE_WORK_START_MS + 1, true).phase
    ).toBe('starting');
    const settled = settleStaleWorkStart(stuck, stuck.updatedAt + STALE_WORK_START_MS + 1, false);
    expect(settled.phase).toBe('error');
    expect(settled.active).toBe(false);
    expect(settled.error).toContain('G4 bulunamadı');
    expect(getColabWorkSlotStatus().phase).toBe('error');
  });
});
