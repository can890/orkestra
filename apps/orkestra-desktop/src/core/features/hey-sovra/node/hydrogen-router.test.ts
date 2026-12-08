import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  HydrogenRouter,
  WarmHydrogenRunner,
  matchProjectByName,
  parseHydrogenRouterResponse,
  type HydrogenProjectRef,
  type HydrogenRunner,
} from './hydrogen-router';

const PROJECTS: HydrogenProjectRef[] = [
  { id: 'p-can', name: 'cansellerai', path: '/Users/selim/projects/cansellerai' },
  { id: 'p-shop', name: 'shopfy-app', path: '/Users/selim/projects/shopfy-app' },
  { id: 'p-tv', name: 'tv-kontrol', path: '/Users/selim/projects/tv-kontrol' },
  { id: 'p-ork', name: 'Orkestra-ana', path: '/Users/selim/Developer/Orkestra-ana' },
];

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  writtenLines: string[] = [];

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString();
      for (const line of text.split('\n').filter(Boolean)) {
        this.writtenLines.push(line);
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    this.emit('close', 0, 'SIGTERM');
    return true;
  }

  emitJson(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }
}

describe('matchProjectByName', () => {
  it('matches Turkish phonetic and spaced project names accurately', () => {
    expect(matchProjectByName('can seller ai', PROJECTS)?.id).toBe('p-can');
    expect(matchProjectByName('şopify', PROJECTS)?.id).toBe('p-shop');
    expect(matchProjectByName('shopify app', PROJECTS)?.id).toBe('p-shop');
    expect(matchProjectByName('tv kontrol', PROJECTS)?.id).toBe('p-tv');
    expect(matchProjectByName('orkestra', PROJECTS)?.id).toBe('p-ork');
    expect(matchProjectByName('sovra', PROJECTS)?.id).toBe('p-ork');
  });

  it('returns null when no project matches closely', () => {
    expect(matchProjectByName('bambaska bir proje', PROJECTS)).toBeNull();
    expect(matchProjectByName('', PROJECTS)).toBeNull();
  });
});

describe('parseHydrogenRouterResponse', () => {
  it('parses fenced JSON chat replies cleanly', () => {
    const raw = '```json\n{"intent":"chat","reply":"Selam, bugün nasılsın?"}\n```';
    expect(parseHydrogenRouterResponse(raw, 'selam', PROJECTS)).toEqual({
      intent: 'chat',
      reply: 'Selam, bugün nasılsın?',
    });
  });

  it('resolves project by phonetic name when model omits projectId', () => {
    const raw = JSON.stringify({
      intent: 'dispatch_project_task',
      reply: 'Tamam, Can Seller AI projesinde başlattım.',
      projectName: 'can seller ai',
      taskTitle: 'Testleri çalıştır',
      agentPrompt: 'Birim testlerini çalıştır ve sonucu bildir.',
    });
    expect(parseHydrogenRouterResponse(raw, 'can seller ai testleri çalıştır', PROJECTS)).toEqual({
      intent: 'dispatch_project_task',
      reply: 'Tamam, Can Seller AI projesinde başlattım.',
      projectId: 'p-can',
      projectName: 'cansellerai',
      taskTitle: 'Testleri çalıştır',
      agentPrompt: 'Birim testlerini çalıştır ve sonucu bildir.',
    });
  });

  it('falls back to clarify when dispatch_project_task references an unknown project', () => {
    const raw = JSON.stringify({
      intent: 'dispatch_project_task',
      reply: 'Başlatıyorum.',
      projectId: 'unknown-id',
      projectName: 'olmayan proje',
      agentPrompt: 'Bir şeyler yap',
    });
    const decision = parseHydrogenRouterResponse(raw, 'bir şeyler yap', PROJECTS);
    expect(decision.intent).toBe('clarify');
    expect(decision.projectId).toBeUndefined();
  });

  it('handles broken JSON gracefully as chat reply', () => {
    const decision = parseHydrogenRouterResponse('Merhaba, elbette yardımcı olurum!', 'selam', PROJECTS);
    expect(decision).toEqual({
      intent: 'chat',
      reply: 'Merhaba, elbette yardımcı olurum!',
    });
  });
});

describe('HydrogenRouter', () => {
  it('passes recent 8 messages and project list to injected runner', async () => {
    const ask = vi.fn<HydrogenRunner['ask']>(async () =>
      JSON.stringify({ intent: 'chat', reply: 'Şu an her şey yolunda görünüyor.' })
    );
    const runner: HydrogenRunner = { ask, dispose: vi.fn() };
    const router = new HydrogenRouter(runner);

    const history = Array.from({ length: 12 }, (_, idx) => ({
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `mesaj-${idx}`,
    }));

    const result = await router.route({
      userText: 'Naber?',
      history,
      projects: PROJECTS,
      modelId: 'gemini-4-hydrogen-medium',
    });

    expect(result.intent).toBe('chat');
    expect(ask).toHaveBeenCalledTimes(1);
    const [promptArg, optsArg] = ask.mock.calls[0]!;
    expect(optsArg).toEqual({ modelId: 'gemini-4-hydrogen-medium', timeoutMs: undefined });
    expect(promptArg).toContain('cansellerai');
    expect(promptArg).toContain('mesaj-11');
    expect(promptArg).not.toContain('mesaj-0');
    expect(promptArg).toContain('Naber?');
  });
});

describe('WarmHydrogenRunner', () => {
  it('reuses a warm agy stream-json process across turns and retries once after a crash', async () => {
    const children: FakeChildProcess[] = [];
    const spawnProcess = vi.fn((_cmd: string, _args: readonly string[]) => {
      const child = new FakeChildProcess();
      children.push(child);
      return child as unknown as ChildProcessWithoutNullStreams;
    });

    const runner = new WarmHydrogenRunner({
      resolveBinary: () => '/usr/local/bin/agy',
      spawnProcess,
      idleTimeoutMs: 60_000,
    });

    // 1. tur
    const firstPromise = runner.ask('ilk soru');
    await Promise.resolve();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    expect(spawnProcess.mock.calls[0]?.[1]).toContain('--model');
    expect(spawnProcess.mock.calls[0]?.[1]).toContain('gemini-4-hydrogen-low');
    expect(spawnProcess.mock.calls[0]?.[1]).toContain('stream-json');

    children[0]!.emitJson({ event: 'result', result: { status: 'SUCCESS', response: 'yanit-1' } });
    await expect(firstPromise).resolves.toBe('yanit-1');

    // 2. tur: aynı sıcak süreç tekrar kullanılır
    const secondPromise = runner.ask('ikinci soru');
    await Promise.resolve();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    children[0]!.emitJson({ event: 'result', result: { status: 'SUCCESS', response: 'yanit-2' } });
    await expect(secondPromise).resolves.toBe('yanit-2');

    // 3. tur: süreç çökerse otomatik 1 kez yeniden dener
    const thirdPromise = runner.ask('ucuncu soru');
    await Promise.resolve();
    children[0]!.emit('close', 1, null);
    await new Promise((r) => setTimeout(r, 10));
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    children[1]!.emitJson({ event: 'result', result: { status: 'SUCCESS', response: 'yanit-3' } });
    await expect(thirdPromise).resolves.toBe('yanit-3');

    runner.dispose();
    expect(children[1]!.killed).toBe(true);
  });
});
