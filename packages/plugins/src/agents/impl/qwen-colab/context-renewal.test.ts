import './test-home';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client, SessionNotification } from '@agentclientprotocol/sdk';
import type { AcpAgentApi } from '@orkestra/core/services/agent-plugins/api/plugins';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SessionRolloverStore,
  buildFreshContextContinuationPrompt,
  buildProjectContinuationSummary,
  detectRenewalTrigger,
  isContextOverflowErrorText,
  isSyntheticContextErrorChunk,
  readRecentJsonlDigest,
  shouldProactivelyRenewContext,
} from './context-renewal';
import { wrapColabAcpSession } from './index';
import type { ColabQwenStatus } from './runtime';

describe('context-renewal helpers', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'colab-renewal-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('recognizes context overflow errors, synthetic compaction failures, and high-context triggers', () => {
    expect(
      isContextOverflowErrorText(
        'Prompt is too long · automatic compaction failed: summarization produced empty response'
      )
    ).toBe(true);
    expect(
      isContextOverflowErrorText(
        'request (131230 tokens) exceeds the available context size (131072 tokens)'
      )
    ).toBe(true);
    expect(isContextOverflowErrorText('normal network glitch')).toBe(false);

    expect(
      isSyntheticContextErrorChunk(
        'Prompt is too long · automatic compaction failed: summarization produced empty response'
      )
    ).toBe(true);
    expect(isSyntheticContextErrorChunk('Proje basariyla derlendi.')).toBe(false);

    expect(shouldProactivelyRenewContext({ used: 112_000, size: 131_072 })).toBe(true);
    expect(shouldProactivelyRenewContext({ used: 80_000, size: 131_072 })).toBe(false);

    expect(
      detectRenewalTrigger({
        thrownError: null,
        syntheticContextError: 'Prompt is too long · automatic compaction failed',
        stopReason: 'end_turn',
        usage: { used: 131_000, size: 131_072 },
      })
    ).toBeTruthy();
    expect(
      detectRenewalTrigger({
        thrownError: new Error('ConnectionIdle: No data arrived within the connection idle limit'),
        syntheticContextError: null,
        stopReason: null,
        usage: { used: 115_000, size: 131_072 },
      })
    ).toBeTruthy();
    expect(
      detectRenewalTrigger({
        thrownError: new Error('ConnectionIdle: No data arrived within the connection idle limit'),
        syntheticContextError: null,
        stopReason: null,
        usage: { used: 20_000, size: 131_072 },
      })
    ).toBeNull();
    expect(
      detectRenewalTrigger({
        thrownError: null,
        syntheticContextError: null,
        stopReason: 'max_tokens',
        usage: { used: 110_000, size: 131_072 },
      })
    ).toBeTruthy();
  });

  it('persists and resolves multi-hop rollover chains across restarts', () => {
    const dir = makeTempDir();
    const mapFile = join(dir, 'rollover-map.json');
    const store1 = new SessionRolloverStore(mapFile);
    store1.set('sess-1', 'sess-2');
    store1.set('sess-1', 'sess-3');

    const store2 = new SessionRolloverStore(mapFile);
    expect(store2.resolve('sess-1')).toBe('sess-3');
    expect(store2.resolve('unknown')).toBe('unknown');
  });

  it('extracts digest from Claude Code jsonl starting at the latest compact_boundary', () => {
    const dir = makeTempDir();
    const projDir = join(dir, 'projects', '-Users-test-proj');
    mkdirSync(projDir, { recursive: true });
    const jsonl = [
      JSON.stringify({ type: 'user', message: { content: 'eski unutulabilir mesaj' } }),
      JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
      JSON.stringify({
        type: 'user',
        message: {
          content:
            'This session is being continued from a previous conversation that ran out of context. Summary: Sahne 1-3 tamamlandi.',
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Sahne 4 render ediliyor.' },
            { type: 'tool_use', name: 'Bash', input: { command: 'python3 render.py --scene 4' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        isApiErrorMessage: true,
        message: {
          content: [
            {
              type: 'text',
              text: 'Prompt is too long · automatic compaction failed: summarization produced empty response',
            },
          ],
        },
      }),
    ].join('\n');
    writeFileSync(join(projDir, 'sess-abc.jsonl'), `${jsonl}\n`, 'utf8');

    const digest = readRecentJsonlDigest('sess-abc', dir);
    expect(digest).not.toBeNull();
    expect(digest!.latestCompactSummary).toContain('Sahne 1-3 tamamlandi');
    expect(digest!.assistantMessages).toEqual(['Sahne 4 render ediliyor.']);
    expect(digest!.toolActions).toContain('Bash: python3 render.py --scene 4');
    // Eski compact_boundary öncesi mesaj dahil edilmez.
    expect(digest!.userMessages.join(' ')).not.toContain('eski unutulabilir');
  });

  it('uses LLM summary when available and falls back deterministically when gateway fails', async () => {
    const okSummary = await buildProjectContinuationSummary({
      tracked: undefined,
      jsonlDigest: {
        latestCompactSummary: '',
        userMessages: ['Hitler videosunu bitir'],
        assistantMessages: ['Sahne 2 hazir'],
        toolActions: ['Bash: ffmpeg -i out.mp4'],
      },
      latestUserText: 'devam et',
      model: 'deepseek-v4.1-1214',
      englishOnly: false,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: '### Devam Ozeti\nHitler videosu sahne 2 hazir, sahne 3 ve final montaj yapilacak.',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )) as unknown as typeof fetch,
    });
    expect(okSummary).toContain('sahne 3 ve final montaj');

    const fallbackSummary = await buildProjectContinuationSummary({
      tracked: undefined,
      jsonlDigest: {
        latestCompactSummary: '',
        userMessages: ['Hitler videosunu bitir'],
        assistantMessages: ['Sahne 2 hazir'],
        toolActions: ['Bash: ffmpeg -i out.mp4'],
      },
      latestUserText: 'devam et',
      model: 'deepseek-v4.1-1214',
      englishOnly: false,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    expect(fallbackSummary).toContain('Hitler videosunu bitir');
    expect(fallbackSummary).toContain('Sahne 2 hazir');

    const promptTr = buildFreshContextContinuationPrompt({
      summary: fallbackSummary,
      latestUserText: 'devam et',
      renewalNumber: 2,
      englishOnly: false,
    });
    expect(promptTr).toContain('Otomatik Taze Bağlam Geçişi #2');
    expect(promptTr).toContain('HEMEN kaldığın yerden projeye devam et');
  });
});

describe('wrapColabAcpSession automatic context renewal loop', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeStore(): { store: SessionRolloverStore; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'colab-acp-loop-'));
    tempDirs.push(dir);
    return { store: new SessionRolloverStore(join(dir, 'rollover-map.json')), dir };
  }

  function createHarness(options: {
    onPrompt: (
      req: { sessionId: string; promptText: string; callIndex: number },
      emit: (update: SessionNotification) => Promise<void>
    ) => Promise<{ stopReason: 'end_turn' | 'max_tokens' | 'cancelled' }>;
    slotUsage?: () => { contextUsed: number; contextSize: number; isProcessing: boolean } | null;
    store?: SessionRolloverStore;
    configDir?: string;
  }) {
    let client!: Client;
    const receivedUpdates: SessionNotification[] = [];
    const createdSessions: string[] = [];
    const loadedSessions: string[] = [];
    const closedSessions: string[] = [];
    const promptCalls: Array<{ sessionId: string; text: string }> = [];
    let sessionSeq = 0;

    const fakeAgent: AcpAgentApi = {
      initialize: async () => ({ protocolVersion: 1 }),
      newSession: async () => {
        sessionSeq += 1;
        const sessionId = `internal-${sessionSeq}`;
        createdSessions.push(sessionId);
        return { sessionId };
      },
      loadSession: async (p) => {
        loadedSessions.push(p.sessionId);
        return {};
      },
      prompt: async (p) => {
        const text = p.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
        promptCalls.push({ sessionId: p.sessionId, text });
        return await options.onPrompt(
          { sessionId: p.sessionId, promptText: text, callIndex: promptCalls.length },
          async (notification) => {
            await client.sessionUpdate(notification);
          }
        );
      },
      cancel: async () => {},
      closeSession: async (p) => {
        closedSessions.push(p.sessionId);
      },
      setSessionConfigOption: async () => ({ configOptions: [] }),
      setSessionMode: async () => ({}),
    };

    const rawClient: Client = {
      sessionUpdate: async (params) => {
        receivedUpdates.push(params);
      },
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    };

    const wrapped = wrapColabAcpSession(
      (wrapClient) => {
        client = wrapClient(rawClient);
        return fakeAgent;
      },
      {
        ensureReady: async () => ({ serverHealthy: true }),
        fetchSlotUsage: async () => options.slotUsage?.() ?? null,
        getStatus: () =>
          ({
            variant: 'original',
            family: 'deepseek41_1214',
          }) as ColabQwenStatus,
        recordActivity: () => {},
        isMainAssignedToMedia: () => false,
        rolloverStore: options.store,
        configDir: options.configDir,
        summarizeForRenewal: async ({ latestUserText, internalSessionId }) =>
          `Ozet (${internalSessionId}): ${latestUserText} gorevi yari yolda, devam et.`,
        usagePollIntervalMs: 60_000,
      }
    );

    return {
      wrapped,
      receivedUpdates,
      createdSessions,
      loadedSessions,
      closedSessions,
      promptCalls,
    };
  }

  it('intercepts synthetic compaction failure, rolls over through multiple fresh contexts, and finishes the project', async () => {
    const { store, dir } = makeStore();
    const h = createHarness({
      store,
      configDir: dir,
      onPrompt: async ({ sessionId, callIndex }, emit) => {
        if (callIndex === 1) {
          // 1. bağlam: biraz iş yapar, sonra Claude Code sentetik "Prompt is too long" hatası basar!
          await emit({
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-1',
              title: 'Sahne 1 render',
              status: 'completed',
            },
          });
          await emit({
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Prompt is too long · automatic compaction failed: summarization produced empty response',
              },
            },
          });
          return { stopReason: 'end_turn' };
        }
        if (callIndex === 2) {
          // 2. taze bağlam da çok çalışıp tekrar bağlam taşıyor (çoklu döngü testi!).
          await emit({
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-2',
              title: 'Sahne 2 render',
              status: 'completed',
            },
          });
          throw new Error('request (134000 tokens) exceeds the available context size (131072 tokens)');
        }
        // 3. taze bağlam projeyi tertemiz tamamlıyor!
        await emit({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Video projesi tamamen bitti!' },
          },
        });
        return { stopReason: 'end_turn' };
      },
    });

    const created = await h.wrapped.newSession({ cwd: '/tmp/proj', mcpServers: [] });
    expect(created.sessionId).toBe('internal-1');

    const res = await h.wrapped.prompt({
      sessionId: created.sessionId,
      prompt: [
        { type: 'text', text: '30 saniyelik Hitler videosunu tamamla' },
        { type: 'text', text: '<orkestra_context>gizli talimat</orkestra_context>' },
      ],
    });

    expect(res.stopReason).toBe('end_turn');
    // Toplam 3 oturum açıldı: ilk oturum + 2 taze bağlam yenilemesi.
    expect(h.createdSessions).toEqual(['internal-1', 'internal-2', 'internal-3']);
    expect(h.promptCalls.map((c) => c.sessionId)).toEqual(['internal-1', 'internal-2', 'internal-3']);
    // Yeni bağlamlara özet ve gizli orkestra_context bloğu aktarıldı.
    expect(h.promptCalls[1]?.text).toContain('Otomatik Taze Bağlam Geçişi #1');
    expect(h.promptCalls[1]?.text).toContain('<orkestra_context>gizli talimat</orkestra_context>');
    expect(h.promptCalls[2]?.text).toContain('Otomatik Taze Bağlam Geçişi #2');
    // Ham "Prompt is too long" hatası kullanıcıya asla gönderilmedi!
    const assistantMessages = h.receivedUpdates
      .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
      .map((u) =>
        u.update.sessionUpdate === 'agent_message_chunk' && u.update.content.type === 'text'
          ? u.update.content.text
          : ''
      );
    expect(assistantMessages.join(' ')).not.toContain('Prompt is too long');
    expect(assistantMessages).toContain('Video projesi tamamen bitti!');
    // Tüm güncellemeler Sovra'nın bildiği dış oturum kimliğine (internal-1) yönlendirildi.
    expect(h.receivedUpdates.every((u) => u.sessionId === 'internal-1')).toBe(true);
    // Yeniden yüklemede (loadSession) artık taşmış internal-1 değil en güncel internal-3 yüklenir!
    await h.wrapped.loadSession!({
      sessionId: 'internal-1',
      cwd: '/tmp/proj',
      mcpServers: [],
    });
    expect(h.loadedSessions).toEqual(['internal-3']);
  });

  it('proactively renews into a fresh context when usage is already >= 85% before the next prompt', async () => {
    const { store, dir } = makeStore();
    const h = createHarness({
      store,
      configDir: dir,
      onPrompt: async ({ sessionId, callIndex }, emit) => {
        if (callIndex === 1) {
          await emit({
            sessionId,
            update: { sessionUpdate: 'usage_update', used: 120_000, size: 131_072 },
          });
          await emit({
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Ilk adim tamam.' },
            },
          });
          return { stopReason: 'end_turn' };
        }
        await emit({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Taze baglamda devam edildi.' },
          },
        });
        return { stopReason: 'end_turn' };
      },
      slotUsage: () => ({ contextUsed: 120_000, contextSize: 131_072, isProcessing: false }),
    });

    const created = await h.wrapped.newSession({ cwd: '/tmp/proj', mcpServers: [] });
    await h.wrapped.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'Ilk gorev' }],
    });
    await h.wrapped.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'Ikinci goreve gec' }],
    });

    // İkinci kullanıcı mesajı daha eski taşmış oturuma gitmeden taze internal-2 oturumuna açıldı!
    expect(h.createdSessions).toEqual(['internal-1', 'internal-2']);
    expect(h.promptCalls[1]?.sessionId).toBe('internal-2');
    expect(h.promptCalls[1]?.text).toContain('Ikinci goreve gec');
  });

  it('stops safely after consecutive zero-progress overflow failures instead of looping forever', async () => {
    const { store, dir } = makeStore();
    const h = createHarness({
      store,
      configDir: dir,
      onPrompt: async () => {
        throw new Error('prompt is too long: 140000 tokens > 131072 maximum');
      },
    });

    const created = await h.wrapped.newSession({ cwd: '/tmp/proj', mcpServers: [] });
    await expect(
      h.wrapped.prompt({
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'Devam' }],
      })
    ).rejects.toThrow(/prompt is too long/);
    // İlk başarısızlıkta 1 kez taze bağlam dener; orada da sıfır ilerlemeyle taşarsa döngüyü keser.
    expect(h.createdSessions).toEqual(['internal-1', 'internal-2']);
    expect(h.promptCalls.length).toBe(2);
  });
});
