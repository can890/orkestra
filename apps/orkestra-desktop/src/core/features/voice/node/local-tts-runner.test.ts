import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalTtsRunner } from './local-tts-runner';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('LocalTtsRunner', () => {
  it('boş bir ortamda motor bulunamadığında temiz available=false döner', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'sovra-tts-empty-'));
    tempDirs.push(empty);

    const runner = new LocalTtsRunner({
      userDataDir: empty,
      resourcesPath: empty,
      hubDir: empty,
    });
    const status = await runner.detect({
      customPythonPath: join(empty, 'does-not-exist', 'python'),
      forceRefresh: true,
    });
    expect(status.available).toBe(false);
    expect(status.voices).toContain('female_2');
    expect(status.emotions).toContain('sakin');
    expect(status.emotions).toContain('mutlu');

    const res = await runner.synthesize({ text: '   ' });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe('invalid_input');
    runner.dispose();
  });

  it('yerel model klasöründeki ses dosyalarını tarar', async () => {
    const base = await mkdtemp(join(tmpdir(), 'sovra-tts-model-'));
    tempDirs.push(base);
    const modelDir = join(base, 'pocket-tts', 'model');
    await mkdir(join(modelDir, 'voices'), { recursive: true });
    await writeFile(join(modelDir, 'config.yaml'), 'test: true\n');
    await writeFile(join(modelDir, 'model.safetensors'), 'dummy');
    await writeFile(join(modelDir, 'voices', 'female_2.wav'), 'wav');
    await writeFile(join(modelDir, 'voices', 'male_1.wav'), 'wav');

    const runner = new LocalTtsRunner({
      userDataDir: base,
      resourcesPath: base,
      hubDir: base,
    });
    const status = await runner.detect({ forceRefresh: true });
    expect(status.modelPath).toBe(modelDir);
    runner.dispose();
  });
});
