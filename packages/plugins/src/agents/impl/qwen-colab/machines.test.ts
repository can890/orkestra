import './test-home';
import { describe, expect, it } from 'vitest';
import {
  describeColabNewFailure,
  buildColabNewArgs,
  COLAB_MACHINE_IDS,
  isAiCapableColabMachine,
  parseColabSessionMachine,
  createColabSessionWhenAvailable,
  isColabCapacityFailure,
} from './machines';

describe('Colab machine catalogue', () => {
  it('builds colab new arguments for every machine type', () => {
    expect(buildColabNewArgs('qwen4', 'CPU')).toEqual(['new', '-s', 'qwen4']);
    expect(buildColabNewArgs('qwen4', 'CPU_HM')).toEqual(['new', '-s', 'qwen4', '--high-mem']);
    expect(buildColabNewArgs('qwen4', 'G4')).toEqual(['new', '-s', 'qwen4', '--gpu', 'G4']);
    expect(buildColabNewArgs('qwen4', 'A100_HM')).toEqual([
      'new',
      '-s',
      'qwen4',
      '--gpu',
      'A100',
      '--high-mem',
    ]);
    expect(buildColabNewArgs('qwen4', 'V6E1')).toEqual(['new', '-s', 'qwen4', '--tpu', 'V6E1']);
    for (const id of COLAB_MACHINE_IDS) {
      expect(buildColabNewArgs('qwen4', id).slice(0, 3)).toEqual(['new', '-s', 'qwen4']);
    }
  });

  it('reads the open machine from colab sessions output', () => {
    const out = [
      '[other] m-s-x | Hardware: CPU | Shape: Standard | Variant: DEFAULT',
      '[qwen4] gpu-g4-s-use5c2-1m8 | Hardware: G4 | Shape: Standard | Variant: GPU',
    ].join('\n');
    expect(parseColabSessionMachine(out, 'qwen4')).toBe('G4');
    expect(
      parseColabSessionMachine(
        '[qwen4] x | Hardware: A100 | Shape: High-RAM | Variant: GPU',
        'qwen4'
      )
    ).toBe('A100_HM');
    expect(
      parseColabSessionMachine(
        '[qwen4] x | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT',
        'qwen4'
      )
    ).toBe('CPU_HM');
    expect(
      parseColabSessionMachine(
        '[qwen4] x | Hardware: V5E1 | Shape: Standard | Variant: TPU',
        'qwen4'
      )
    ).toBe('V5E1');
    expect(parseColabSessionMachine('[colab] No active sessions found on server.', 'qwen4')).toBe(
      null
    );
  });

  it('only allows the AI engine on machines with enough GPU memory', () => {
    expect(isAiCapableColabMachine('G4')).toBe(true);
    expect(isAiCapableColabMachine('H100')).toBe(true);
    expect(isAiCapableColabMachine('A100_HM')).toBe(true);
    expect(isAiCapableColabMachine('T4')).toBe(false);
    expect(isAiCapableColabMachine('L4')).toBe(false);
    expect(isAiCapableColabMachine('V6E1')).toBe(false);
    expect(isAiCapableColabMachine('CPU')).toBe(false);
    expect(isAiCapableColabMachine(null)).toBe(true);
  });

  it('turns colab new failures into a clear reason', () => {
    const busy = describeColabNewFailure(
      {
        stdout: "[colab] Creating session 'sovra-ai'...",
        stderr:
          '[colab] Backend returned HTTP 503 while allocating G4. If this is a newly entitled...',
      },
      'G4',
      'İkinci hesap'
    );
    expect(busy).toContain('İkinci hesap için şu an G4 vermiyor');
    const timedOut = describeColabNewFailure(
      { stdout: "[colab] Creating session 'qwen4'...", stderr: '' },
      'H100'
    );
    expect(timedOut).toContain('4 dakika içinde veremedi');
    const other = describeColabNewFailure(
      { stdout: "[colab] Creating session 'x'...", stderr: '[colab] Unknown accelerator ZZ' },
      'T4'
    );
    expect(other).toBe('T4 açılamadı: Unknown accelerator ZZ');
  });
});

describe('createColabSessionWhenAvailable', () => {
  const busy = { code: 1, stdout: '', stderr: '[colab] Backend returned HTTP 503 while allocating G4.' };
  const ok = { code: 0, stdout: '[colab] Session READY.', stderr: '' };

  it('keeps asking until Google has a card, reporting each attempt', async () => {
    const answers = [busy, busy, ok];
    const labels: string[] = [];
    let clock = 0;
    const res = await createColabSessionWhenAvailable({
      bin: 'colab',
      session: 'sovra-is',
      machines: ['G4'],
      run: async () => {
        clock += 200_000;
        return answers.shift()!;
      },
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      onAttempt: ({ label }) => labels.push(label),
    });
    expect(res).toEqual({ ok: true, machine: 'G4', attempts: 3 });
    expect(labels[0]).toBe('G4 isteniyor...');
    expect(labels[2]).toMatch(/G4 için sırada · 3\. deneme · \d+ dk/);
  });

  it('tries every machine in order each round', async () => {
    const seen: string[] = [];
    const res = await createColabSessionWhenAvailable({
      bin: 'colab',
      session: 'qwen4',
      machines: ['G4', 'H100'],
      run: async (_bin, args) => {
        seen.push(args[args.indexOf('--gpu') + 1] ?? '');
        return seen.length === 3 ? ok : busy;
      },
      sleep: async () => undefined,
    });
    expect(seen).toEqual(['G4', 'H100', 'G4']);
    expect(res.ok && res.machine).toBe('G4');
  });

  it('tries the TPU host in the same round when G4 capacity or entitlement is missing', async () => {
    for (const error of [
      busy,
      { code: 1, stdout: '', stderr: 'GPU G4 not available for this subscription' },
    ]) {
      const calls: string[][] = [];
      const res = await createColabSessionWhenAvailable({
        bin: 'colab',
        session: 'worker',
        machines: ['G4', 'V6E1', 'L4'],
        run: async (_bin, args) => {
          calls.push(args);
          return calls.length === 1 ? error : ok;
        },
        sleep: async () => {
          throw new Error('Unnecessary queue');
        },
      });
      expect(res).toMatchObject({ ok: true, machine: 'V6E1', attempts: 2 });
      expect(calls[1]).toEqual(['new', '-s', 'worker', '--tpu', 'V6E1']);
    }
  });

  it('stops right away on errors that waiting cannot fix', async () => {
    let calls = 0;
    const res = await createColabSessionWhenAvailable({
      bin: 'colab',
      session: 'qwen4',
      machines: ['G4'],
      run: async () => {
        calls += 1;
        return { code: 1, stdout: '', stderr: 'Error: insufficient compute units' };
      },
      sleep: async () => undefined,
    });
    expect(calls).toBe(1);
    expect(res.ok).toBe(false);
  });

  it('can be cancelled while waiting and gives up after the maximum wait', async () => {
    const abort = new AbortController();
    const cancelled = await createColabSessionWhenAvailable({
      bin: 'colab',
      session: 'qwen4',
      machines: ['G4'],
      signal: abort.signal,
      run: async () => {
        abort.abort();
        return busy;
      },
      sleep: async () => undefined,
    });
    expect(cancelled).toMatchObject({ ok: false, cancelled: true });

    let clock = 0;
    const gaveUp = await createColabSessionWhenAvailable({
      bin: 'colab',
      session: 'qwen4',
      machines: ['G4'],
      maxWaitMs: 600_000,
      run: async () => {
        clock += 200_000;
        return busy;
      },
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    expect(gaveUp).toMatchObject({ ok: false, cancelled: false });
    expect(!gaveUp.ok && gaveUp.error).toContain('bulunamadı');
  });
});

describe('isColabCapacityFailure', () => {
  it('waits only when Google said there is no card or did not answer in time', () => {
    expect(isColabCapacityFailure({ code: 1, stdout: '', stderr: 'HTTP 503 while allocating G4' })).toBe(true);
    expect(isColabCapacityFailure({ code: 1, stdout: '', stderr: "[colab] Creating session 'x'..." })).toBe(true);
    expect(isColabCapacityFailure({ code: 1, stdout: '', stderr: '' })).toBe(false);
    expect(isColabCapacityFailure({ code: 1, stdout: '', stderr: 'not enough compute units' })).toBe(false);
  });
});

describe('queue notifications', () => {
  const busy = { code: 1, stdout: '', stderr: 'HTTP 503 while allocating' };
  const ok = { code: 0, stdout: '', stderr: '' };

  it('notifies only when the machine came after waiting in the queue', async () => {
    const sent: string[] = [];
    await createColabSessionWhenAvailable({
      bin: 'colab',
      session: 'qwen4',
      machines: ['G4'],
      purpose: 'Çalışma alanı',
      accountLabel: 'İkinci hesap',
      notify: (t) => sent.push(t),
      run: async () => ok,
      sleep: async () => undefined,
    });
    expect(sent).toEqual([]);

    const answers = [busy, ok];
    await createColabSessionWhenAvailable({
      bin: 'colab',
      session: 'qwen4',
      machines: ['G4'],
      purpose: 'Çalışma alanı',
      accountLabel: 'İkinci hesap',
      notify: (t) => sent.push(t),
      run: async () => answers.shift()!,
      sleep: async () => undefined,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('G4 açıldı');
    expect(sent[0]).toContain('İkinci hesap');
    expect(sent[0]).toContain('2. denemede');
  });
});
