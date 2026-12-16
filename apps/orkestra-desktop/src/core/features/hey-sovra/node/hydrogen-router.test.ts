import { EventEmitter } from 'node:events';
import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DESKTOP_IDLE_TIMEOUT_MS,
  DIRECT_REPLY_ACTIONS,
  HEADLESS_IDLE_TIMEOUT_MS,
  HydrogenRouter,
  WarmHydrogenRunner,
  buildFallbackTaskCompletionSummary,
  buildHeySovraAgentHiddenContext,
  ensureIsolatedGeminiDir,
  extractStreamingReplyFromJson,
  isDirectReplyActionCall,
  matchProjectByName,
  parseHydrogenRouterResponse,
  resolveDefaultHydrogenIdleTimeoutMs,
  shouldIncludeAtlasContext,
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
    expect(decision.reply).not.toContain('Başlatıyorum');
    expect(decision.reply).toContain('proje adını');
  });

  it('never lies with "hemen başlattım" when dispatch_project_task fails to match a project', () => {
    const raw = JSON.stringify({
      intent: 'dispatch_project_task',
      reply: 'Tamam, hemen başlattım!',
      projectName: 'hayali-proje',
      agentPrompt: 'Bir şey yap',
    });
    const decision = parseHydrogenRouterResponse(raw, 'hayali projede test çalıştır', PROJECTS);
    expect(decision.intent).toBe('clarify');
    expect(decision.projectId).toBeUndefined();
    expect(decision.reply).not.toContain('başlattım');
    expect(decision.reply).toContain('proje adını');
  });

  it('does not false-match vocative "Sovra" in userText to Orkestra-ana when project is unknown', () => {
    const raw = JSON.stringify({
      intent: 'dispatch_project_task',
      reply: 'Başlattım.',
      projectName: 'bilinmeyen-proje',
      agentPrompt: 'Hata çöz',
    });
    const decision = parseHydrogenRouterResponse(
      raw,
      'Hey Sovra, bilinmeyen projede hatayı düzelt',
      PROJECTS
    );
    expect(decision.intent).toBe('clarify');
    expect(decision.projectId).toBeUndefined();

    // Ancak kullanıcı açıkça "Sovra projesinde" derse Orkestra-ana ile eşleşir.
    const explicit = parseHydrogenRouterResponse(
      JSON.stringify({
        intent: 'dispatch_project_task',
        reply: 'Başlattım.',
        agentPrompt: 'Test çalıştır',
      }),
      'Sovra projesinde test çalıştır',
      PROJECTS
    );
    expect(explicit.intent).toBe('dispatch_project_task');
    expect(explicit.projectId).toBe('p-ork');
  });

  it('never speaks raw malformed JSON aloud when extractJsonObject fails', () => {
    const truncated = '{"intent":"chat","reply":"Merhaba, bunu kontrol ediy';
    const decision = parseHydrogenRouterResponse(truncated, 'selam', PROJECTS);
    expect(decision.intent).toBe('chat');
    expect(decision.reply).not.toContain('{');
    expect(decision.reply).not.toContain('"intent"');
  });

  it('returns a clean Turkish Atlas fallback instead of generic reply when atlas_lookup appears on final step', () => {
    const raw = JSON.stringify({
      intent: 'atlas_lookup',
      reply: '',
      atlasAction: 'search',
      atlasQuery: 'Prime',
    });
    const decision = parseHydrogenRouterResponse(raw, 'Prime durumu ne?', PROJECTS, {
      atlasLookups: [
        {
          request: { action: 'search', query: 'Prime' },
          result: { ok: true, source: 'atlas ara', content: 'K21 · Prime kargo yaması hazır.' },
        },
      ],
    });
    expect(decision.intent).toBe('chat');
    expect(decision.reply).not.toBe('Tamamdır, nasıl yardımcı olabilirim?');
    expect(decision.reply).toContain('K21');
  });

  it('includes [Mac] and [Huawei/SSH] tags in router prompt and disambiguates same-name projects by machine', async () => {
    const dualProjects: HydrogenProjectRef[] = [
      {
        id: 'p-can-mac',
        name: 'cansellerai',
        path: '/Users/selim/projects/cansellerai',
        machineType: 'local',
        hostName: 'Mac',
      },
      {
        id: 'p-can-huawei',
        name: 'cansellerai',
        path: '/opt/cansellerai',
        machineType: 'ssh',
        hostName: 'Huawei',
        sshConnectionId: 'ssh-huawei',
      },
    ];
    const ask = vi.fn<HydrogenRunner['ask']>(async () =>
      JSON.stringify({
        intent: 'dispatch_project_task',
        reply: 'Huawei üzerindeki Can Seller AI projesinde başlattım.',
        projectName: 'cansellerai',
        taskTitle: 'Logları kontrol et',
        agentPrompt: 'Son logları kontrol et',
      })
    );
    const router = new HydrogenRouter({ ask, dispose: vi.fn() });

    const huaweiRes = await router.route({
      userText: "Huawei'deki Can Seller AI loglarına bak",
      history: [],
      projects: dualProjects,
    });
    expect(ask.mock.calls[0]![0]).toContain('- p-can-mac | cansellerai [Mac]');
    expect(ask.mock.calls[0]![0]).toContain('- p-can-huawei | cansellerai [Huawei/SSH]');
    expect(huaweiRes.projectId).toBe('p-can-huawei');

    const macRes = await router.route({
      userText: "Mac'teki Can Seller AI testlerini koş",
      history: [],
      projects: dualProjects,
    });
    expect(macRes.projectId).toBe('p-can-mac');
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
      '--gemini-dir',
      expect.stringContaining('sovra-hey-gemini-dir'),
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

  it('shares one warm zero-MCP ACP process across desktop, mobile, summary, and vision scopes with isolated sessions per prompt', async () => {
    const children: FakeChildProcess[] = [];
    const requests: Array<Record<string, unknown>> = [];
    let sessionSeq = 0;
    const spawnProcess = vi.fn(() => {
      const child = new FakeChildProcess();
      children.push(child);
      child.stdin.on('data', (chunk: Buffer | string) => {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          const msg = JSON.parse(line) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
          };
          requests.push(msg);
          if (msg.method === 'initialize') {
            child.emitJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === 'session/new') {
            sessionSeq += 1;
            child.emitJson({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `sid-${sessionSeq}` },
            });
          } else if (msg.method === 'session/set_config_option') {
            child.emitJson({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt' && typeof msg.id === 'number') {
            const promptParts = (msg.params?.prompt as Array<{ text?: string }> | undefined) ?? [];
            const promptText = promptParts.map((p) => p.text ?? '').join('');
            child.emitJson({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params?.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `echo:${promptText}` },
                },
              },
            });
            child.emitJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        }
      });
      return child as unknown as ChildProcessWithoutNullStreams;
    });

    const runner = new WarmHydrogenRunner({
      resolveBinary: () => '/usr/local/bin/agy',
      spawnProcess,
      idleTimeoutMs: 60_000,
      hedgeDelayMs: 0,
    });

    // desktop + mobile ön ısıtmaları tek ortak süreci paylaşır.
    runner.warmUp('desktop');
    runner.warmUp('mobile');
    await new Promise((r) => setTimeout(r, 15));
    expect(spawnProcess).toHaveBeenCalledTimes(1);

    await expect(runner.ask('d1', { scope: 'desktop' })).resolves.toBe('echo:d1');
    await expect(runner.ask('m1', { scope: 'mobile' })).resolves.toBe('echo:m1');
    await expect(runner.ask('s1', { scope: 'summary' })).resolves.toBe('echo:s1');
    await expect(runner.ask('v1', { scope: 'vision' })).resolves.toBe('echo:v1');
    expect(spawnProcess).toHaveBeenCalledTimes(1);

    // Her kapsam kendi temiz ACP oturumunu (session/new) kullanır.
    const promptSessions = requests
      .filter((r) => r.method === 'session/prompt')
      .map((r) => (r.params as { sessionId?: string } | undefined)?.sessionId);
    expect(new Set(promptSessions).size).toBe(4);

    // resetSession ortak süreci temizler ve sonraki komut için yeniden ısıtır.
    runner.resetSession('desktop');
    expect(children[0]!.killed).toBe(true);

    await expect(runner.ask('d2', { scope: 'desktop' })).resolves.toBe('echo:d2');
    expect(spawnProcess).toHaveBeenCalledTimes(2);

    runner.dispose();
  });

  it('creates an isolated zero-MCP --gemini-dir with symlinks to existing auth/runtime entries and uses 3m desktop idle timeout', () => {
    const root = mkdtempSync(join(tmpdir(), 'sovra-gemini-dir-test-'));
    try {
      const fakeHomeGemini = join(root, 'home-gemini');
      const isolatedDir = join(root, 'isolated');
      mkdirSync(join(fakeHomeGemini, 'antigravity-cli'), { recursive: true });
      writeFileSync(join(fakeHomeGemini, 'settings.json'), '{"theme":"dark"}', 'utf8');
      writeFileSync(join(fakeHomeGemini, 'state.json'), '{}', 'utf8');

      const out = ensureIsolatedGeminiDir({
        baseDir: isolatedDir,
        sourceGeminiDir: fakeHomeGemini,
      });
      expect(out).toBe(isolatedDir);
      expect(JSON.parse(readFileSync(join(isolatedDir, 'config', 'mcp_config.json'), 'utf8'))).toEqual({
        mcpServers: {},
      });
      expect(readFileSync(join(isolatedDir, 'config', 'config.json'), 'utf8')).toBe('{}');

      expect(lstatSync(join(isolatedDir, 'antigravity-cli')).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(isolatedDir, 'antigravity-cli'))).toBe(
        join(fakeHomeGemini, 'antigravity-cli')
      );
      expect(lstatSync(join(isolatedDir, 'settings.json')).isSymbolicLink()).toBe(true);
      expect(lstatSync(join(isolatedDir, 'state.json')).isSymbolicLink()).toBe(true);

      // Desktop varsayılanı 3 dk, yalnızca SOVRA_HEADLESS=1 için 6 saat.
      expect(resolveDefaultHydrogenIdleTimeoutMs({})).toBe(DESKTOP_IDLE_TIMEOUT_MS);
      expect(DESKTOP_IDLE_TIMEOUT_MS).toBe(3 * 60_000);
      expect(resolveDefaultHydrogenIdleTimeoutMs({ SOVRA_HEADLESS: '1' })).toBe(
        HEADLESS_IDLE_TIMEOUT_MS
      );
      expect(HEADLESS_IDLE_TIMEOUT_MS).toBe(6 * 60 * 60_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('unlatches stream-json fallback after cooldown and enforces maxTurnsPerSession in stream-json mode', async () => {
    let now = 1_000;
    let acpShouldFail = true;
    const children: FakeChildProcess[] = [];
    const spawnArgs: Array<readonly string[]> = [];

    const spawnProcess = vi.fn((_cmd: string, args: readonly string[]) => {
      const child = new FakeChildProcess();
      children.push(child);
      spawnArgs.push(args);
      if (args.includes('acp')) {
        attachAcpAutoResponder(child, {
          failInit: acpShouldFail,
          onPrompt: (_promptText, id, proc) => {
            proc.emitJson({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'acp-recovered' },
                },
              },
            });
            proc.emitJson({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
          },
        });
      }
      return child as unknown as ChildProcessWithoutNullStreams;
    });

    const runner = new WarmHydrogenRunner({
      resolveBinary: () => '/usr/local/bin/agy',
      spawnProcess,
      idleTimeoutMs: 60_000,
      maxTurnsPerSession: 2,
      streamJsonFallbackCooldownMs: 300_000,
      now: () => now,
    });

    // 1. tur: ACP başarısız -> stream-json yedeğine düşer.
    const p1 = runner.ask('q1');
    await new Promise((r) => setTimeout(r, 15));
    children[1]!.emitJson({ event: 'result', result: { status: 'SUCCESS', response: 's1' } });
    await expect(p1).resolves.toBe('s1');

    // 2. tur: aynı stream-json sürecinde maxTurnsPerSession=2 dolunca süreç kapatılır.
    const p2 = runner.ask('q2');
    await Promise.resolve();
    children[1]!.emitJson({ event: 'result', result: { status: 'SUCCESS', response: 's2' } });
    await expect(p2).resolves.toBe('s2');
    expect(children[1]!.killed).toBe(true);

    // Cooldown süresi dolduktan sonra ACP yeniden denenir ve kurtarılır.
    acpShouldFail = false;
    now += 301_000;
    await expect(runner.ask('q3')).resolves.toBe('acp-recovered');
    expect(spawnArgs.at(-1)).toContain('acp');

    runner.dispose();
  });
});

describe('HydrogenRouter Wave 2A multi-step action_call & overrides', () => {
  it('parses per-utterance provider, model, effort, permissionMode and useAgentTeam overrides', () => {
    const raw = JSON.stringify({
      intent: 'dispatch_project_task',
      reply: 'Tamam, Claude ile plan modunda Ajan Takımını başlattım.',
      projectId: 'p-can',
      projectName: 'cansellerai',
      taskTitle: 'Mimari plan çıkar',
      agentPrompt: 'Prime kargo modülünün mimari planını hazırla.',
      provider: 'Claude',
      model: 'claude-sonnet-5-5',
      effort: 'High',
      permissionMode: 'plan',
      useAgentTeam: true,
      teamPresetId: 'cross-provider-elite',
    });
    expect(parseHydrogenRouterResponse(raw, 'Can SellerAI için plan yap', PROJECTS)).toEqual({
      intent: 'dispatch_project_task',
      reply: 'Tamam, Claude ile plan modunda Ajan Takımını başlattım.',
      projectId: 'p-can',
      projectName: 'cansellerai',
      taskTitle: 'Mimari plan çıkar',
      agentPrompt: 'Prime kargo modülünün mimari planını hazırla.',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      permissionMode: 'plan',
      useAgentTeam: true,
      teamPresetId: 'cross-provider-elite',
    });
  });

  it('executes multi-step action_call up to 3 steps and forwards captured screen image to next step', async () => {
    const ask = vi
      .fn()
      .mockResolvedValueOnce(
        JSON.stringify({
          intent: 'action_call',
          reply: '',
          action: 'capture_screen',
          args: {},
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          intent: 'action_call',
          reply: '',
          action: 'list_active_chats',
          args: {},
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          intent: 'chat',
          reply: 'Ekranda tip hatası görünüyor ve Can SellerAI sohbeti şu an çalışıyor.',
        })
      );

    const runner: HydrogenRunner = {
      ask,
      dispose: vi.fn(),
    };
    const router = new HydrogenRouter(runner);
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        summary: 'Mac ekran görüntüsü yakalandı.',
        imageAttachment: {
          filePath: '/tmp/sovra-hey-attachments/screen.jpg',
          mimeType: 'image/jpeg',
          dataBase64: 'AAAA',
          label: 'Mac ekranı',
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        summary: 'cansellerai çalışıyor.',
      });

    const decision = await router.route({
      userText: 'Ekranıma bak ve aktif sohbetleri söyle',
      history: [],
      projects: PROJECTS,
      actionPort: { execute },
      channel: 'desktop',
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(ask).toHaveBeenCalledTimes(3);
    // 2. ve 3. çağrıda yakalanan ekran görüntüsü modele iletilir
    expect(ask.mock.calls[1]?.[1]?.images).toEqual([
      expect.objectContaining({ mimeType: 'image/jpeg', dataBase64: 'AAAA' }),
    ]);
    expect(decision).toEqual({
      intent: 'chat',
      reply: 'Ekranda tip hatası görünüyor ve Can SellerAI sohbeti şu an çalışıyor.',
    });
  });

  it('short-circuits loop immediately when action_call returns stopLoop with pendingConfirmation or clientAction', async () => {
    const ask = vi.fn().mockResolvedValueOnce(
      JSON.stringify({
        intent: 'action_call',
        reply: '',
        action: 'phone_action',
        args: { phoneAction: 'open_app', appName: 'WhatsApp' },
      })
    );
    const router = new HydrogenRouter({ ask, dispose: vi.fn() });
    const decision = await router.route({
      userText: 'WhatsApp aç',
      history: [],
      projects: PROJECTS,
      channel: 'mobile',
      actionPort: {
        execute: async () => ({
          ok: true,
          summary: 'WhatsApp açılıyor.',
          clientAction: { type: 'open_app', params: { appName: 'WhatsApp' } },
          stopLoop: true,
        }),
      },
    });

    expect(ask).toHaveBeenCalledTimes(1);
    expect(decision.clientAction).toEqual({
      type: 'open_app',
      params: { appName: 'WhatsApp' },
    });
    expect(decision.reply).toBe('WhatsApp açılıyor.');
  });

  it('documents and executes Wave 3A ecosystem action calls (tv_control, system_cockpit, gmail_triage, atlas_note)', async () => {
    const ask = vi
      .fn<HydrogenRunner['ask']>()
      .mockResolvedValueOnce(
        JSON.stringify({
          intent: 'action_call',
          reply: '',
          action: 'system_cockpit',
          args: { target: 'all' },
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          intent: 'chat',
          reply: 'Huawei ayakta, disk yüzde 44 ve DropNio çalışıyor.',
        })
      );
    const execute = vi.fn(async () => ({
      ok: true,
      summary: 'Huawei ayakta, disk yüzde 44; DropNio yerelde çalışıyor.',
    }));

    const router = new HydrogenRouter({ ask, dispose: vi.fn() });
    const decision = await router.route({
      userText: 'Sunucu ve sistemler ne durumda?',
      history: [],
      projects: [],
      actionPort: { execute },
    });

    expect(ask.mock.calls[0]![0]).toContain('tv_control');
    expect(ask.mock.calls[0]![0]).toContain('system_cockpit');
    expect(ask.mock.calls[0]![0]).toContain('atlas_ruya_search');
    expect(ask.mock.calls[0]![0]).toContain('gmail_triage');
    expect(ask.mock.calls[0]![0]).toContain('media_generate');
    expect(ask.mock.calls[0]![0]).toContain('hermes_bridge');
    expect(ask.mock.calls[0]![0]).toContain('Telefon eylemi rehberi (phone_action)');
    expect(ask.mock.calls[0]![0]).toContain('{operation:"open_app", app}');
    expect(ask.mock.calls[0]![0]).toContain('{operation:"dial_contact", target, contact?}');
    expect(ask.mock.calls[0]![0]).toContain('{operation:"device_control", setting, control?, value}');
    expect(ask.mock.calls[0]![0]).toContain('{operation:"set_alarm", hour, minute?, label?}');
    expect(ask.mock.calls[0]![0]).toContain('{operation:"set_timer", minutes?, seconds?, label?}');
    expect(ask.mock.calls[0]![0]).toContain('{operation:"navigate", destination, mode?}');
    expect(execute).toHaveBeenCalledWith(
      { action: 'system_cockpit', args: { target: 'all' } },
      expect.objectContaining({ channel: 'desktop' })
    );
    expect(decision.intent).toBe('chat');
    expect(decision.reply).toContain('Huawei ayakta');
  });
});

describe('steer_task and create_project routing', () => {
  it('parses steer_task against recentTasks by conversationId, isTarget, or project/task name', () => {
    const recentTasks = [
      {
        conversationId: 'conv-dropnio-1',
        projectId: 'p-shop',
        projectName: 'shopfy-app',
        taskTitle: 'Giriş ekranı tasarımı',
        status: 'completed' as const,
        latestReply: 'Giriş ekranı tamamlandı.',
      },
      {
        conversationId: 'conv-can-2',
        projectId: 'p-can',
        projectName: 'cansellerai',
        taskTitle: 'Kargo modülü',
        status: 'running' as const,
        isTarget: true,
      },
    ];

    const byTarget = parseHydrogenRouterResponse(
      JSON.stringify({
        intent: 'steer_task',
        reply: 'Tamam, kargo modülü görevine ekledim.',
        agentPrompt: 'Buna uluslararası kargo filtresi de ekle.',
      }),
      'buna uluslararası kargo filtresi de ekle',
      PROJECTS,
      recentTasks
    );
    expect(byTarget).toEqual({
      intent: 'steer_task',
      reply: 'Tamam, kargo modülü görevine ekledim.',
      conversationId: 'conv-can-2',
      projectId: 'p-can',
      projectName: 'cansellerai',
      taskTitle: 'Kargo modülü',
      agentPrompt: 'Buna uluslararası kargo filtresi de ekle.',
    });

    const byId = parseHydrogenRouterResponse(
      JSON.stringify({
        intent: 'steer_task',
        conversationId: '[id:conv-dropnio-1]',
        agentPrompt: 'Karanlık mod desteği de ekle.',
      }),
      'giriş ekranı görevini geliştir',
      PROJECTS,
      recentTasks
    );
    expect(byId.intent).toBe('steer_task');
    expect(byId.conversationId).toBe('conv-dropnio-1');
    expect(byId.projectName).toBe('shopfy-app');
  });

  it('parses create_project with and without initial agentPrompt, and clarifies if name is missing', () => {
    const withTask = parseHydrogenRouterResponse(
      JSON.stringify({
        intent: 'create_project',
        newProjectName: 'Saat Notları',
        taskTitle: 'Temel not ekranını kur',
        agentPrompt: 'Sesle not kaydeden basit bir web uygulaması hazırla.',
      }),
      'yeni bir proje başlat adı Saat Notları olsun',
      PROJECTS
    );
    expect(withTask).toEqual({
      intent: 'create_project',
      reply: 'Tamam, Saat Notları projesini oluşturup ilk görevi hemen başlattım.',
      newProjectName: 'Saat Notları',
      taskTitle: 'Temel not ekranını kur',
      agentPrompt: 'Sesle not kaydeden basit bir web uygulaması hazırla.',
    });

    const missingName = parseHydrogenRouterResponse(
      JSON.stringify({ intent: 'create_project', newProjectName: '   ' }),
      'yeni bir proje başlat',
      PROJECTS
    );
    expect(missingName.intent).toBe('clarify');
  });
});

describe('Speed F1: streaming reply JSON extraction, direct-reply action skip, and smart Atlas gating', () => {
  it('decodes partially streamed JSON reply text safely including escapes and unicode', () => {
    expect(extractStreamingReplyFromJson('{"intent":"chat","reply":"Merh')).toEqual({
      intent: 'chat',
      reply: 'Merh',
      complete: false,
    });
    expect(
      extractStreamingReplyFromJson('```json\n{"intent":"chat","reply":"Sat\\u0131r 1\\n\\"Alıntı\\"')
    ).toEqual({
      intent: 'chat',
      reply: 'Satır 1\n"Alıntı"',
      complete: false,
    });
    // Yarım kaçış karakteri ve yarım unicode güvenli biçimde beklenir
    expect(extractStreamingReplyFromJson('{"intent":"chat","reply":"Selam\\')).toEqual({
      intent: 'chat',
      reply: 'Selam',
      complete: false,
    });
    expect(extractStreamingReplyFromJson('{"intent":"chat","reply":"Selam\\u01')).toEqual({
      intent: 'chat',
      reply: 'Selam',
      complete: false,
    });
    expect(
      extractStreamingReplyFromJson('{"intent":"chat","reply":"Tamamlandı."}')
    ).toEqual({
      intent: 'chat',
      reply: 'Tamamlandı.',
      complete: true,
    });
  });

  it('skips redundant 2nd LLM round-trip for self-sufficient DIRECT_REPLY_ACTIONS while keeping 2nd turn for read tools and failures', async () => {
    expect(DIRECT_REPLY_ACTIONS.has('tv_control')).toBe(true);
    expect(DIRECT_REPLY_ACTIONS.has('system_cockpit')).toBe(true);
    expect(isDirectReplyActionCall({ action: 'phone_action', args: { operation: 'open_app' } })).toBe(true);
    expect(isDirectReplyActionCall({ action: 'phone_action', args: { operation: 'screenshot' } })).toBe(false);
    expect(isDirectReplyActionCall({ action: 'phone_action', args: { operation: 'ui_tree' } })).toBe(false);
    expect(isDirectReplyActionCall({ action: 'read_chat', args: {} })).toBe(false);

    // Self-sufficient action -> only 1 LLM call!
    const askDirect = vi.fn<HydrogenRunner['ask']>().mockResolvedValueOnce(
      JSON.stringify({
        intent: 'action_call',
        reply: '',
        action: 'get_usage_limits',
        args: {},
      })
    );
    const routerDirect = new HydrogenRouter({ ask: askDirect, dispose: vi.fn() });
    const directRes = await routerDirect.route({
      userText: 'Kotalarım ne durumda?',
      history: [],
      projects: [],
      actionPort: {
        execute: async () => ({
          ok: true,
          summary: 'Güncel sağlayıcı kotaları: Claude yüzde 82 kalan.',
        }),
      },
    });
    expect(askDirect).toHaveBeenCalledTimes(1);
    expect(directRes).toEqual({
      intent: 'chat',
      reply: 'Güncel sağlayıcı kotaları: Claude yüzde 82 kalan.',
    });

    // Read tool (read_chat) -> MUST run 2nd LLM synthesis turn!
    const askRead = vi
      .fn<HydrogenRunner['ask']>()
      .mockResolvedValueOnce(
        JSON.stringify({ intent: 'action_call', reply: '', action: 'read_chat', args: {} })
      )
      .mockResolvedValueOnce(
        JSON.stringify({ intent: 'chat', reply: 'Son sohbette testlerin geçtiği yazıyor.' })
      );
    const routerRead = new HydrogenRouter({ ask: askRead, dispose: vi.fn() });
    const readRes = await routerRead.route({
      userText: 'Son sohbette ne yazıyor?',
      history: [],
      projects: [],
      actionPort: {
        execute: async () => ({ ok: true, summary: 'Ajan: 42 test geçti.' }),
      },
    });
    expect(askRead).toHaveBeenCalledTimes(2);
    expect(readRes.reply).toBe('Son sohbette testlerin geçtiği yazıyor.');
  });

  it('runs every action of a multi-request turn in order and answers with all results in one LLM call', async () => {
    const ask = vi.fn<HydrogenRunner['ask']>().mockResolvedValueOnce(
      JSON.stringify({
        intent: 'action_call',
        reply: '',
        actions: [
          { action: 'tv_control', args: { action: 'play' } },
          { action: 'tv_control', args: { action: 'volume_up' } },
        ],
      })
    );
    const executed: string[] = [];
    const router = new HydrogenRouter({ ask, dispose: vi.fn() });
    const res = await router.route({
      userText: 'Şu an video devam etmiyor. Videoyu devam ettir. Biraz da sesini yükselt',
      history: [],
      projects: [],
      actionPort: {
        execute: async (call) => {
          const what = String(call.args['action']);
          executed.push(what);
          return { ok: true, summary: what === 'play' ? 'Devam.' : 'Sesi açtım.' };
        },
      },
    });
    expect(executed).toEqual(['play', 'volume_up']);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ intent: 'chat', reply: 'Devam. Sesi açtım.' });
    expect(ask.mock.calls[0]![0]).toContain('"actions":[');
  });

  it('streams onReplyDelta chunks for chat replies and suppresses deltas for action_call', async () => {
    const deltas: Array<{ intent: string | null; replyText: string }> = [];
    const ask = vi.fn<HydrogenRunner['ask']>(async (_prompt, opts) => {
      const pieces = [
        '{"intent":"chat","reply":"',
        'İlk cümle hazır. ',
        'İkinci cümle de geliyor."}',
      ];
      let buf = '';
      for (const piece of pieces) {
        buf += piece;
        opts?.onChunk?.(piece, buf);
      }
      return buf;
    });
    const router = new HydrogenRouter({ ask, dispose: vi.fn() });
    const res = await router.route({
      userText: 'Bana kısa bir özet ver',
      history: [],
      projects: [],
      onReplyDelta: (d) => deltas.push(d),
    });
    expect(res.reply).toBe('İlk cümle hazır. İkinci cümle de geliyor.');
    expect(deltas.length).toBeGreaterThanOrEqual(2);
    expect(deltas[0]?.replyText).toBe('İlk cümle hazır. ');
    expect(deltas.at(-1)?.replyText).toBe('İlk cümle hazır. İkinci cümle de geliyor.');

    // action_call must NOT emit reply-delta
    const actionDeltas: Array<{ intent: string | null; replyText: string }> = [];
    const askAction = vi.fn<HydrogenRunner['ask']>(async (_prompt, opts) => {
      const buf = '{"intent":"action_call","reply":"dummy","action":"tv_control","args":{"action":"power_on"}}';
      opts?.onChunk?.(buf, buf);
      return buf;
    });
    const routerAction = new HydrogenRouter({ ask: askAction, dispose: vi.fn() });
    await routerAction.route({
      userText: 'Televizyonu açar mısın',
      history: [],
      projects: [],
      actionPort: {
        execute: async () => ({ ok: true, summary: 'TV açıldı.' }),
      },
      onReplyDelta: (d) => actionDeltas.push(d),
    });
    expect(actionDeltas).toHaveLength(0);
  });

  it('gates <atlas-notes> out of everyday non-Atlas prompts and trims to 1200 chars when included', async () => {
    expect(shouldIncludeAtlasContext('İstanbulda hava nasıl?')).toBe(false);
    expect(shouldIncludeAtlasContext('Atlas notlarında K21 ne durumda?')).toBe(true);

    const ask = vi.fn<HydrogenRunner['ask']>(async () =>
      JSON.stringify({ intent: 'chat', reply: 'Güneşli görünüyor.' })
    );
    const router = new HydrogenRouter({ ask, dispose: vi.fn() });
    const hugeAtlas = 'A'.repeat(2_500);

    await router.route({
      userText: 'İstanbulda hava nasıl?',
      history: [],
      projects: [],
      atlasContext: hugeAtlas,
    });
    expect(ask.mock.calls[0]![0]).not.toContain('<atlas-notes');

    await router.route({
      userText: 'Atlas notlarımda son karar neydi?',
      history: [],
      projects: [],
      atlasContext: hugeAtlas,
    });
    const atlasPrompt = ask.mock.calls[1]![0];
    expect(atlasPrompt).toContain('<atlas-notes source="atlas baglam" untrusted="true">');
    expect(atlasPrompt).not.toContain('A'.repeat(1_300));
  });

  it('always tells the router and summary prompt the user is Selim and Atlas notes are accessible', async () => {
    expect(shouldIncludeAtlasContext('Benim adım ne?')).toBe(true);
    expect(shouldIncludeAtlasContext('Atlas notlarıma erişimin var mı?')).toBe(true);
    expect(shouldIncludeAtlasContext('Kedimin adı neydi?')).toBe(true);
    expect(shouldIncludeAtlasContext('İstanbulda hava nasıl?')).toBe(false);

    const ask = vi.fn<HydrogenRunner['ask']>(async () =>
      JSON.stringify({ intent: 'chat', reply: 'Adın Selim ve Atlas notlarına erişimim var.' })
    );
    const router = new HydrogenRouter({ ask, dispose: vi.fn() });

    await router.route({
      userText: 'Selam',
      history: [],
      projects: [],
      atlas: {
        lookup: vi.fn(async () => ({ ok: true, source: 'atlas ara', content: '' })),
      },
    });
    const routerPrompt = ask.mock.calls[0]![0];
    expect(routerPrompt).toContain("Kullanıcının adı Selim'dir");
    expect(routerPrompt).toContain('Atlas notlarına erişimin var');
    expect(routerPrompt).toContain('asla "Atlas notlarına erişimim yok" deme');

    ask.mockResolvedValueOnce('Orkestra görevi tamamlandı, Selim.');
    await router.summarizeTaskCompletion({
      projectName: 'Orkestra-ana',
      taskTitle: 'Atlas kuralı',
      rawReply: 'Kural eklendi.',
      outcome: 'completed',
    });
    const summaryPrompt = ask.mock.calls[1]![0];
    expect(summaryPrompt).toContain("Kullanıcının adı Selim'dir");

    const withAtlas = buildHeySovraAgentHiddenContext({ atlasAccessEnabled: true });
    expect(withAtlas).toContain("Kullanıcının adı Selim'dir");
    expect(withAtlas).toContain('Atlas notlarına erişimin var');

    const withoutAtlas = buildHeySovraAgentHiddenContext({ atlasAccessEnabled: false });
    expect(withoutAtlas).toContain("Kullanıcının adı Selim'dir");
    expect(withoutAtlas).not.toContain('Atlas notlarına erişimin var');
  });
});

describe('WarmHydrogenRunner latency guards', () => {
  type Req = { id?: number; method?: string; params?: Record<string, unknown> };

  function spawnWithResponder(
    onPrompt: (req: Req, child: FakeChildProcess, promptIndex: number) => void
  ) {
    const children: FakeChildProcess[] = [];
    const requests: Req[] = [];
    let sessionCounter = 0;
    let promptCounter = 0;
    const spawnProcess = vi.fn(() => {
      const child = new FakeChildProcess();
      children.push(child);
      child.stdin.on('data', (chunk: Buffer | string) => {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          const msg = JSON.parse(line) as Req;
          requests.push(msg);
          if (msg.method === 'initialize') {
            child.emitJson({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === 'session/new') {
            sessionCounter += 1;
            child.emitJson({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `s${sessionCounter}` } });
          } else if (msg.method === 'session/set_config_option') {
            child.emitJson({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt') {
            promptCounter += 1;
            onPrompt(msg, child, promptCounter);
          }
        }
      });
      return child as unknown as ChildProcessWithoutNullStreams;
    });
    return { children, requests, spawnProcess };
  }

  const say = (child: FakeChildProcess, req: Req, text: string) => {
    child.emitJson({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: req.params?.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      },
    });
    child.emitJson({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  };

  it('runs every question in a fresh ACP session of the same warm process', async () => {
    const { requests, spawnProcess } = spawnWithResponder((req, child, n) => say(child, req, `cevap-${n}`));
    const runner = new WarmHydrogenRunner({
      resolveBinary: () => '/usr/local/bin/agy',
      spawnProcess,
      hedgeDelayMs: 0,
    });
    await expect(runner.ask('bir')).resolves.toBe('cevap-1');
    await expect(runner.ask('iki')).resolves.toBe('cevap-2');
    await expect(runner.ask('üç')).resolves.toBe('cevap-3');
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    const promptSessions = requests
      .filter((r) => r.method === 'session/prompt')
      .map((r) => r.params?.sessionId);
    expect(new Set(promptSessions).size).toBe(3);
    runner.dispose();
  });

  it('fires a hedged second attempt when the first stays silent and cancels the loser without killing the process', async () => {
    const { children, requests, spawnProcess } = spawnWithResponder((req, child, n) => {
      // 1. deneme hiç konuşmaz (Gemini kuyruğunda takıldı); 2. deneme hemen cevaplar.
      if (n === 2) say(child, req, '{"intent":"chat","reply":"Hızlı cevap"}');
    });
    const runner = new WarmHydrogenRunner({
      resolveBinary: () => '/usr/local/bin/agy',
      spawnProcess,
      hedgeDelayMs: 20,
    });
    const chunks: string[] = [];
    const started = Date.now();
    const reply = await runner.ask('naber', {
      scope: 'mobile',
      onChunk: (chunk) => chunks.push(chunk),
    });
    expect(reply).toBe('{"intent":"chat","reply":"Hızlı cevap"}');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(chunks).toEqual(['{"intent":"chat","reply":"Hızlı cevap"}']);
    const prompts = requests.filter((r) => r.method === 'session/prompt');
    expect(prompts).toHaveLength(2);
    const cancels = requests.filter((r) => r.method === 'session/cancel');
    expect(cancels.map((r) => r.params?.sessionId)).toEqual([prompts[0]!.params?.sessionId]);
    expect(children[0]!.killed).toBe(false);
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    runner.dispose();
  });

  it('does not hedge background scopes like summary', async () => {
    const { requests, spawnProcess } = spawnWithResponder((req, child) => {
      setTimeout(() => say(child, req, 'özet'), 60);
    });
    const runner = new WarmHydrogenRunner({
      resolveBinary: () => '/usr/local/bin/agy',
      spawnProcess,
      hedgeDelayMs: 10,
    });
    await expect(runner.ask('özetle', { scope: 'summary' })).resolves.toBe('özet');
    expect(requests.filter((r) => r.method === 'session/prompt')).toHaveLength(1);
    runner.dispose();
  });

  it('cancels only the session on user abort so the next command stays warm', async () => {
    const { children, requests, spawnProcess } = spawnWithResponder((req, child, n) => {
      if (n >= 2) say(child, req, 'yeni cevap');
    });
    const runner = new WarmHydrogenRunner({
      resolveBinary: () => '/usr/local/bin/agy',
      spawnProcess,
      hedgeDelayMs: 0,
    });
    const controller = new AbortController();
    const first = runner.ask('uzun soru', { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 15));
    controller.abort();
    await expect(first).rejects.toThrow('iptal');
    expect(children[0]!.killed).toBe(false);
    expect(requests.some((r) => r.method === 'session/cancel')).toBe(true);

    await expect(runner.ask('yeni soru')).resolves.toBe('yeni cevap');
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    runner.dispose();
  });

  it('re-warms right after resetSession so the next wake does not cold start', async () => {
    const { children, spawnProcess } = spawnWithResponder((req, child) => say(child, req, 'ok'));
    const runner = new WarmHydrogenRunner({
      resolveBinary: () => '/usr/local/bin/agy',
      spawnProcess,
      hedgeDelayMs: 0,
    });
    await runner.ask('selam', { scope: 'mobile' });
    runner.resetSession('mobile');
    expect(children[0]!.killed).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    await expect(runner.ask('tekrar', { scope: 'mobile' })).resolves.toBe('ok');
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    runner.dispose();
  });
});

describe('isDirectReplyActionCall smart-home deep query handling', () => {
  it('allows second LLM synthesis turn for smart_home_control & vacuum_control deep queries while keeping direct controls 1-turn', () => {
    expect(isDirectReplyActionCall({ action: 'smart_home_control', args: { target: 'cat_litter_box', action: 'inspect' } })).toBe(false);
    expect(isDirectReplyActionCall({ action: 'smart_home_control', args: { target: 'refrigerator', action: 'history' } })).toBe(false);
    expect(isDirectReplyActionCall({ action: 'smart_home_control', args: { target: 'washer', action: 'maintenance' } })).toBe(false);
    expect(isDirectReplyActionCall({ action: 'smart_home_control', args: { target: 'washer', action: 'list_programs' } })).toBe(false);
    expect(isDirectReplyActionCall({ action: 'smart_home_control', args: { target: 'all', action: 'list_scenes' } })).toBe(false);
    expect(isDirectReplyActionCall({ action: 'vacuum_control', args: { action: 'inspect' } })).toBe(false);
    expect(isDirectReplyActionCall({ action: 'vacuum_control', args: { action: 'consumables' } })).toBe(false);
    expect(isDirectReplyActionCall({ action: 'vacuum_control', args: { action: 'history' } })).toBe(false);
    expect(isDirectReplyActionCall({ action: 'vacuum_control', args: { action: 'rooms' } })).toBe(false);

    expect(isDirectReplyActionCall({ action: 'smart_home_control', args: { target: 'air_purifier', action: 'turn_on' } })).toBe(true);
    expect(isDirectReplyActionCall({ action: 'smart_home_control', args: { target: 'refrigerator', action: 'status' } })).toBe(true);
    expect(isDirectReplyActionCall({ action: 'vacuum_control', args: { action: 'start' } })).toBe(true);
    expect(isDirectReplyActionCall({ action: 'vacuum_control', args: { action: 'set_volume', volume: 5 } })).toBe(true);
  });
});

