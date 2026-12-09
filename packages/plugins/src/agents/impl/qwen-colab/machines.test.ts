import { describe, expect, it } from 'vitest';
import {
  describeColabNewFailure,
  buildColabNewArgs,
  COLAB_MACHINE_IDS,
  isAiCapableColabMachine,
  parseColabSessionMachine,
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
