import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  HydrogenRouter,
  WarmHydrogenRunner,
  buildFallbackTaskCompletionSummary,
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

  it('parses end_conversation intent and supplies default farewell reply when omitted', () => {
    const raw = JSON.stringify({ intent: 'end_conversation', reply: '' });
    expect(parseHydrogenRouterResponse(raw, 'artık gidelim', PROJECTS)).toEqual({
      intent: 'end_conversation',
      reply: 'Tamamdır, konuşmayı kapattım.',
    });

    const custom = JSON.stringify({
      intent: 'end_conversation',
      reply: 'Görüşürüz, yine seslenebilirsin.',
    });
    expect(parseHydrogenRouterResponse(custom, 'hoşça kal', PROJECTS)).toEqual({
      intent: 'end_conversation',
      reply: 'Görüşürüz, yine seslenebilirsin.',
    });
  });
});

describe('HydrogenRouter', () => {
  it('passes compact recent 6 messages, concise project list, and short spoken Turkish instructions', async () => {
    const ask = vi.fn<HydrogenRunner['ask']>(async () =>
      JSON.stringify({ intent: 'chat', reply: 'Şu an her şey yolunda görünüyor.' })
    );
    const warmUp = vi.fn();
    const runner: HydrogenRunner = { ask, warmUp, dispose: vi.fn() };
    const router = new HydrogenRouter(runner);

    router.warmUp();
    expect(warmUp).toHaveBeenCalledTimes(1);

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
    expect(promptArg).toContain('- p-can | cansellerai');
    expect(promptArg).toContain('1-2 kısa cümle');
    expect(promptArg).toContain(
      "Yalnızca aşağıda verilen 'Son mini sohbet geçmişi' bölümünü dikkate al; önceki başka konuşmaları karıştırma."
    );
    expect(promptArg).toContain('Son mini sohbet geçmişi:');
    expect(promptArg).toContain('end_conversation');
    expect(promptArg).toContain('mesaj-11');
    expect(promptArg).toContain('mesaj-6');
    expect(promptArg).not.toContain('mesaj-5');
    expect(promptArg).not.toContain('mesaj-0');
    expect(promptArg).toContain('Naber?');
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(18_000);
  });

  it('includes recentTasks context and status follow-up rule in router prompt', async () => {
    const ask = vi.fn<HydrogenRunner['ask']>(async () =>
      JSON.stringify({
        intent: 'chat',
        reply: 'Can Seller AI projesindeki testler tamamlandı, tüm 42 test geçti.',
      })
    );
    const router = new HydrogenRouter({ ask, dispose: vi.fn() });

    const decision = await router.route({
      userText: 'Cevap geldi mi, ne diyor?',
      history: [{ role: 'user', text: 'Can Seller AI testlerini çalıştır' }],
      projects: PROJECTS,
      recentTasks: [
        {
          projectName: 'cansellerai',
          taskTitle: 'Testleri çalıştır',
          status: 'completed',
          latestReply: 'Tüm **42** birim testi başarıyla geçti.',
        },
      ],
    });

    expect(decision.intent).toBe('chat');
    const [promptArg] = ask.mock.calls[0]!;
    expect(promptArg).toContain('Son başlatılan görevler:');
    expect(promptArg).toContain('cansellerai | Testleri çalıştır | durum: tamamlandı');
    expect(promptArg).toContain('Tüm 42 birim testi başarıyla geçti.');
    expect(promptArg).toContain("Kullanıcı başlatılan görevin durumunu veya gelen cevabı sorarsa");
  });

  it('summarizes completed task replies naturally and falls back cleanly on Hydrogen error', async () => {
    const ask = vi
      .fn<HydrogenRunner['ask']>()
      .mockResolvedValueOnce(
        'Can Seller AI projesindeki test görevi bitti. Kırk iki testin tamamı sorunsuz geçti.'
      )
      .mockRejectedValueOnce(new Error('timeout'));
    const router = new HydrogenRouter({ ask, dispose: vi.fn() });

    const summarized = await router.summarizeTaskCompletion({
      projectName: 'cansellerai',
      taskTitle: 'Testleri çalıştır',
      agentPrompt: 'Birim testlerini çalıştır.',
      rawReply: '```sh\nvitest run\n```\nTüm 42 test başarıyla geçti.',
      outcome: 'completed',
      modelId: 'gemini-4-hydrogen-low',
    });

    expect(summarized).toBe(
      'Can Seller AI projesindeki test görevi bitti. Kırk iki testin tamamı sorunsuz geçti.'
    );
    expect(ask).toHaveBeenCalledTimes(1);

    const fallback = await router.summarizeTaskCompletion({
      projectName: 'cansellerai',
      taskTitle: 'Derleme kontrolü',
      rawReply: 'Dosya `/Users/selim/projects/cansellerai/app.ts` içindeki **tip hatası** giderildi.',
      outcome: 'completed',
    });
    expect(fallback).toContain('cansellerai projesindeki Derleme kontrolü görevi tamamlandı.');
    expect(fallback).toContain('tip hatası giderildi.');
    expect(fallback).not.toContain('/Users/selim/');
    expect(fallback).not.toContain('**');

    const errorFallback = buildFallbackTaskCompletionSummary({
      projectName: 'shopfy-app',
      taskTitle: 'Ödeme testi',
      rawReply: null,
      outcome: 'error',
    });
    expect(errorFallback).toBe('shopfy-app projesindeki Ödeme testi görevi hata ile durdu.');
  });

  it('wraps atlasContext as untrusted notes and resolves multi-step atlas_lookup queries cleanly', async () => {
    const ask = vi
      .fn<HydrogenRunner['ask']>()
      .mockResolvedValueOnce(
        JSON.stringify({
          intent: 'atlas_lookup',
          reply: '',
          atlasAction: 'search',
          atlasQuery: 'Airwallex',
          atlasLimit: 3,
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          intent: 'chat',
          reply: 'Airwallex kapanış takibi için bir sonraki kontrol 5 Aralık olarak görünüyor.',
        })
      );
    const lookup = vi.fn(async () => ({
      ok: true,
      source: 'atlas ara',
      content: 'K27 · Airwallex kapanış kontrolü 5 Aralık.',
    }));
    const router = new HydrogenRouter({ ask, dispose: vi.fn() });

    const decision = await router.route({
      userText: 'Airwallex ile ilgili Atlas notunda ne var?',
      history: [],
      projects: PROJECTS,
      atlasContext: '## Odak\n- Orkestra aktif',
      atlas: { lookup },
    });

    expect(decision).toEqual({
      intent: 'chat',
      reply: 'Airwallex kapanış takibi için bir sonraki kontrol 5 Aralık olarak görünüyor.',
    });
    expect(lookup).toHaveBeenCalledWith({
      action: 'search',
      query: 'Airwallex',
      limit: 3,
    });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[0]![0]).toContain('<atlas-notes source="atlas baglam" untrusted="true">');
    expect(ask.mock.calls[1]![0]).toContain('<atlas-notes source="atlas ara" untrusted="true">');
    expect(ask.mock.calls[1]![0]).toContain('K27 · Airwallex kapanış kontrolü 5 Aralık.');
  });

  it('caps atlas_lookup turns and resolves canonical projectName for project_history lookups', async () => {
    const ask = vi
      .fn<HydrogenRunner['ask']>()
      .mockResolvedValueOnce(
        JSON.stringify({
          intent: 'atlas_lookup',
          atlasAction: 'project_history',
          projectName: 'can seller ai',
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          intent: 'atlas_lookup',
          atlasAction: 'open_items',
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          intent: 'atlas_lookup',
          atlasAction: 'summary',
          reply: 'Yeterli veri toplandı, özet hazır.',
        })
      );
    const lookup = vi.fn(async () => ({
      ok: true,
      source: 'atlas gecmis',
      content: 'K21 açık',
    }));
    const router = new HydrogenRouter({ ask, dispose: vi.fn() });

    const decision = await router.route({
      userText: 'Can Seller AI geçmişini ve açık konuları özetle',
      history: [],
      projects: PROJECTS,
      atlas: { lookup },
    });

    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenNthCalledWith(1, {
      action: 'project_history',
      projectName: 'cansellerai',
      limit: 8,
    });
    expect(lookup).toHaveBeenNthCalledWith(2, {
      action: 'open_items',
    });
    // 3. adımda allowAtlasLookup=false olduğundan döngü güvenli biçimde sonlanır.
    expect(decision.intent).toBe('chat');
    expect(ask).toHaveBeenCalledTimes(3);
    expect(ask.mock.calls[2]![0]).toContain('Yeterli Atlas sorgusu zaten yapıldı');
  });
});

function attachAcpAutoResponder(
  child: FakeChildProcess,
  options?: {
    sessionId?: string;
    onPrompt?: (promptText: string, id: number, child: FakeChildProcess) => void;
    failInit?: boolean;
  }
): Array<Record<string, unknown>> {
  const requests: Array<Record<string, unknown>> = [];
  child.stdin.on('data', (chunk: Buffer | string) => {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      const msg = JSON.parse(line) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      requests.push(msg);
      if (msg.method === 'initialize') {
        if (options?.failInit) {
          child.emitJson({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'acp unsupported' },
          });
        } else {
          child.emitJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        }
      } else if (msg.method === 'session/new') {
        child.emitJson({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: options?.sessionId ?? 'sid-1' },
        });
      } else if (msg.method === 'session/set_config_option') {
        child.emitJson({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt' && typeof msg.id === 'number') {
        const promptParts = (msg.params?.prompt as Array<{ text?: string }> | undefined) ?? [];
        const promptText = promptParts.map((p) => p.text ?? '').join('');
        options?.onPrompt?.(promptText, msg.id, child);
      }
    }
  });
  return requests;
}

describe('WarmHydrogenRunner', () => {
  it('uses fast isolated agy acp transport, supports warmUp, reuses session, and rotates cleanly', async () => {
    const children: FakeChildProcess[] = [];
    const spawnCalls: Array<{
      cmd: string;
      args: readonly string[];
      options: { cwd?: string; env: NodeJS.ProcessEnv };
    }> = [];
    const requestsPerChild: Array<Array<Record<string, unknown>>> = [];
    let replyIndex = 0;

    const spawnProcess = vi.fn(
      (
        cmd: string,
        args: readonly string[],
        options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe'] }
      ) => {
        const child = new FakeChildProcess();
        children.push(child);
        spawnCalls.push({ cmd, args, options });
        const reqs = attachAcpAutoResponder(child, {
          sessionId: `sid-${children.length}`,
          onPrompt: (_promptText, id, proc) => {
            replyIndex += 1;
            proc.emitJson({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `acp-` },
                },
              },
            });
            proc.emitJson({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: `yanit-${replyIndex}`,
                },
              },
            });
            proc.emitJson({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
          },
        });
        requestsPerChild.push(reqs);
        return child as unknown as ChildProcessWithoutNullStreams;
      }
    );

    const runner = new WarmHydrogenRunner({
      resolveBinary: () => '/usr/local/bin/agy',
      spawnProcess,
      idleTimeoutMs: 60_000,
      maxTurnsPerSession: 2,
    });

    // Ön ısıtma: ilk çağrı gelmeden ACP oturumu kurulur.
    runner.warmUp();
    await new Promise((r) => setTimeout(r, 15));
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    expect(spawnCalls[0]?.args).toEqual([
      '--model',
      'gemini-4-hydrogen-low',
      '--effort',
      'low',
      'acp',
      '--include-default-customizations=false',
      '--disable-telemetry',
    ]);
    expect(spawnCalls[0]?.options.env.ATLAS_ALT_GOREV).toBe('1');
    expect(spawnCalls[0]?.options.cwd).toContain('sovra-hey-router');
    expect(requestsPerChild[0]?.map((r) => r.method)).toEqual([
      'initialize',
      'session/new',
      'session/set_config_option',
    ]);
    expect(requestsPerChild[0]?.[1]?.params).toMatchObject({ mcpServers: [] });

    // 1. ve 2. tur: aynı sıcak ACP oturumu kullanılır, yeniden spawn olmaz.
    await expect(runner.ask('ilk soru')).resolves.toBe('acp-yanit-1');
    await expect(runner.ask('ikinci soru')).resolves.toBe('acp-yanit-2');
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    // maxTurnsPerSession: 2 dolduğu için ilk süreç temiz kapatılmış olmalı.
    expect(children[0]!.killed).toBe(true);

    // 3. tur: yeni temiz oturum başlatılır.
    await expect(runner.ask('ucuncu soru')).resolves.toBe('acp-yanit-3');
    expect(spawnProcess).toHaveBeenCalledTimes(2);

    runner.dispose();
    expect(children[1]!.killed).toBe(true);
  });

  it('falls back to warm stream-json when agy acp fails during handshake and retries once after crash', async () => {
    const children: FakeChildProcess[] = [];
    const spawnProcess = vi.fn((_cmd: string, args: readonly string[]) => {
      const child = new FakeChildProcess();
      children.push(child);
      if (args.includes('acp')) {
        attachAcpAutoResponder(child, { failInit: true });
      }
      return child as unknown as ChildProcessWithoutNullStreams;
    });

    const runner = new WarmHydrogenRunner({
      resolveBinary: () => '/usr/local/bin/agy',
      spawnProcess,
      idleTimeoutMs: 60_000,
    });

    // 1. tur: önce ACP dener, el sıkışma hatası alınca stream-json yedeğine geçer.
    const firstPromise = runner.ask('ilk soru');
    await new Promise((r) => setTimeout(r, 15));
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(spawnProcess.mock.calls[0]?.[1]).toContain('acp');
    expect(spawnProcess.mock.calls[1]?.[1]).toContain('stream-json');

    children[1]!.emitJson({ event: 'result', result: { status: 'SUCCESS', response: 'yanit-1' } });
    await expect(firstPromise).resolves.toBe('yanit-1');

    // 2. tur: aynı sıcak stream-json süreci tekrar kullanılır
    const secondPromise = runner.ask('ikinci soru');
    await Promise.resolve();
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    children[1]!.emitJson({ event: 'result', result: { status: 'SUCCESS', response: 'yanit-2' } });
    await expect(secondPromise).resolves.toBe('yanit-2');

    // 3. tur: stream-json süreci çökerse otomatik 1 kez yeniden dener
    const thirdPromise = runner.ask('ucuncu soru');
    await Promise.resolve();
    children[1]!.emit('close', 1, null);
    await new Promise((r) => setTimeout(r, 10));
    expect(spawnProcess).toHaveBeenCalledTimes(3);
    children[2]!.emitJson({ event: 'result', result: { status: 'SUCCESS', response: 'yanit-3' } });
    await expect(thirdPromise).resolves.toBe('yanit-3');

    runner.dispose();
    expect(children[2]!.killed).toBe(true);
  });
});
