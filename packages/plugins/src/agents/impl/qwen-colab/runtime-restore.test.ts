import './test-home';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const savedState = process.env.SOVRA_COLAB_STATE_FILE;
const dirs: string[] = [];

afterEach(() => {
  if (savedState === undefined) delete process.env.SOVRA_COLAB_STATE_FILE;
  else process.env.SOVRA_COLAB_STATE_FILE = savedState;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
});

function writeState(status: Record<string, unknown>, ownerPid: number) {
  const dir = mkdtempSync(join(tmpdir(), 'sovra-colab-restore-'));
  dirs.push(dir);
  const file = join(dir, 'runtime-state.json');
  writeFileSync(file, JSON.stringify({ ownerPid, status: { updatedAt: 1000, ...status } }));
  process.env.SOVRA_COLAB_STATE_FILE = file;
}

describe('Colab state after an app restart', () => {
  it('remembers which account, session and machine the AI runs on', async () => {
    writeState(
      {
        phase: 'running',
        aiStatus: 'running',
        activeSession: true,
        serverHealthy: true,
        account: 'ikinci',
        session: 'sovra-ai',
        machine: 'A100',
        variant: 'uncensored',
      },
      999_999
    );
    vi.resetModules();
    const runtime = await import('./runtime');
    const status = runtime.getColabQwenStatus();
    expect(status).toMatchObject({
      account: 'ikinci',
      session: 'sovra-ai',
      machine: 'A100',
      variant: 'uncensored',
    });
    expect(runtime.getMainColabSession()).toBe('sovra-ai');
    expect(runtime.getMainColabAccount()).toBe('ikinci');
  });

  it('does not stay stuck in a half-finished setup left by a closed app', async () => {
    writeState(
      { phase: 'downloading_model', aiStatus: 'starting', activeSession: true, machine: 'G4' },
      999_999
    );
    vi.resetModules();
    const runtime = await import('./runtime');
    expect(runtime.getColabQwenStatus()).toMatchObject({
      phase: 'compute_only',
      aiStatus: 'stopped',
      machine: 'G4',
    });
  });
});

describe('Colab AI model families', () => {
  it('maps DeepSeek and Qwen model ids to family and variant', async () => {
    const runtime = await import('./runtime');
    // 1.2.214-215 sohbetlerindeki 'deepseek-v4-flash' V4.1 olarak kalır (kendiliğinden V4'e geçmez).
    expect(runtime.familyFromModelId('deepseek-v4-flash')).toBe('deepseek41');
    expect(runtime.familyFromModelId('deepseek-v4-flash-uncensored')).toBe('deepseek41');
    expect(runtime.familyFromModelId('deepseek-v4-0731')).toBe('deepseek');
    expect(runtime.familyFromModelId('deepseek-v4-0731-uncensored')).toBe('deepseek');
    expect(runtime.familyFromModelId('qwen4-original')).toBe('qwen');
    expect(runtime.variantFromModelId('deepseek-v4-0731-uncensored')).toBe('uncensored');
    expect(runtime.variantFromModelId('deepseek-v4-flash-uncensored')).toBe('uncensored');
    expect(runtime.aiModelId('deepseek', 'original')).toBe('deepseek-v4-0731');
    expect(runtime.aiModelId('deepseek41', 'uncensored')).toBe('deepseek-v4-flash-uncensored');
    expect(runtime.aiModelId('qwen', 'uncensored')).toBe('qwen4-uncensored');
    expect(runtime.familyVariantLabel('deepseek', 'uncensored')).toBe('DeepSeek V4 · Sansürsüz');
    expect(runtime.familyVariantLabel('deepseek41', 'original')).toBe('DeepSeek V4.1 · Orijinal');
    expect(runtime.isDeepSeekFamily('deepseek41')).toBe(true);
    expect(runtime.isDeepSeekFamily('qwen')).toBe(false);
  });
});
