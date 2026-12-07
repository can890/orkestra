import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StreamingSttRunner } from './streaming-stt-runner';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'orkestra-streaming-stt-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('StreamingSttRunner', () => {
  it('kurulu olmayan dizinde available=false ve anlaşılır neden döner', async () => {
    const root = await makeTempDir();
    const runner = new StreamingSttRunner({
      userDataDir: join(root, 'userData'),
      resourcesPath: join(root, 'resources'),
      hubDir: join(root, 'empty-hub'),
    });

    const status = await runner.detect({ forceRefresh: true });
    expect(status.available).toBe(false);
    expect(status.modelSizeMb).toBe(71);
    expect(status.reason).toContain('Ayarlar > Ses');
    runner.dispose();
  });

  it('sahte Python işçisiyle algılama, canlı parça akışı, bitiş, iptal ve öz-test döngüsünü yürütür', async () => {
    const root = await makeTempDir();
    const userDataDir = join(root, 'userData');
    const resourcesPath = join(root, 'resources');

    const venvBin = join(userDataDir, 'streaming-stt', 'venv', 'bin');
    const modelDir = join(userDataDir, 'streaming-stt', 'model');
    const workerDir = join(resourcesPath, 'streaming-stt');
    await mkdir(venvBin, { recursive: true });
    await mkdir(modelDir, { recursive: true });
    await mkdir(workerDir, { recursive: true });

    for (const file of [
      'tokens.txt',
      'encoder.int8.onnx',
      'decoder.int8.onnx',
      'joiner.int8.onnx',
    ]) {
      await writeFile(join(modelDir, file), 'stub');
    }

    // Worker betiği sahte Python'a geçirilir; sahte Python probe ve JSONL akışını taklit eder.
    await writeFile(join(workerDir, 'worker.py'), '# stub worker\n');

    const fakePythonPath = join(venvBin, 'python');
    const fakePython = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '-c') {
  process.stdout.write('1,1\\n');
  process.exit(0);
}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const sessions = new Map();
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const { id, action } = req;
  if (action === 'ping') {
    process.stdout.write(JSON.stringify({ id, ok: true, model: 'mihuai/turkish-stt-66m-v2', sampleRate: 16000, damgaAvailable: true }) + '\\n');
    return;
  }
  if (action === 'start_session') {
    sessions.set(req.sessionId, { chunks: 0 });
    process.stdout.write(JSON.stringify({ id, ok: true, sessionId: req.sessionId, sampleRate: 16000 }) + '\\n');
    return;
  }
  if (action === 'feed_pcm') {
    const s = sessions.get(req.sessionId);
    if (!s) {
      process.stdout.write(JSON.stringify({ id, ok: false, error: 'Oturum yok' }) + '\\n');
      return;
    }
    s.chunks += 1;
    const text = s.chunks === 1 ? 'Merhaba' : 'Merhaba dünya saat 14.30';
    process.stdout.write(JSON.stringify({ id, ok: true, text, partial: text, isEndpoint: s.chunks >= 2 }) + '\\n');
    return;
  }
  if (action === 'finish_session') {
    sessions.delete(req.sessionId);
    process.stdout.write(JSON.stringify({ id, ok: true, text: 'Merhaba dünya saat 14.30', language: 'tr' }) + '\\n');
    return;
  }
  if (action === 'cancel_session') {
    sessions.delete(req.sessionId);
    process.stdout.write(JSON.stringify({ id, ok: true }) + '\\n');
    return;
  }
  if (action === 'transcribe_pcm') {
    process.stdout.write(JSON.stringify({ id, ok: true, text: '', language: 'tr' }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ id, ok: false, error: 'Bilinmeyen eylem' }) + '\\n');
});
`;
    await writeFile(fakePythonPath, fakePython, 'utf8');
    await chmod(fakePythonPath, 0o755);

    const runner = new StreamingSttRunner({
      userDataDir,
      resourcesPath,
      hubDir: join(root, 'empty-hub'),
    });

    const status = await runner.detect({ forceRefresh: true });
    expect(status.available).toBe(true);
    expect(status.engine).toBe('sherpa-turkish');
    expect(status.damgaAvailable).toBe(true);

    const started = await runner.startSession({ hotwords: ['Sovra', 'GitHub'] });
    expect(started.success).toBe(true);
    if (!started.success) return;

    const pcm = Buffer.alloc(1600).toString('base64');
    const c1 = await runner.pushChunk({ sessionId: started.data.sessionId, pcm16Base64: pcm });
    expect(c1).toEqual({ success: true, data: { text: 'Merhaba', isEndpoint: false } });

    const c2 = await runner.pushChunk({ sessionId: started.data.sessionId, pcm16Base64: pcm });
    expect(c2).toEqual({
      success: true,
      data: { text: 'Merhaba dünya saat 14.30', isEndpoint: true },
    });

    const finished = await runner.finishSession(started.data.sessionId);
    expect(finished).toEqual({
      success: true,
      data: { text: 'Merhaba dünya saat 14.30', languageCode: 'tr' },
    });

    const selfTest = await runner.test();
    expect(selfTest.success).toBe(true);
    if (selfTest.success) {
      expect(selfTest.data.engine).toBe('sherpa-turkish');
      expect(selfTest.data.model).toBe('mihuai/turkish-stt-66m-v2');
    }

    await runner.cancelSession('non-existent');
    runner.dispose();
  });
});
