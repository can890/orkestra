import type { TranscriptTurn } from '@orkestra/chat-ui';
import type { AgentState } from '@orkestra/core/runtimes/acp/api/client';
import { describe, expect, it } from 'vitest';
import type { OrchestraWorkerSummary } from '@core/features/orchestra/api/orchestra';
import {
  collectBoardWatchAgents,
  findMatchingWatchKey,
  formatCleanSubagentName,
  formatDifficultyLabel,
  formatModelLabel,
  formatSubagentMetaLine,
} from './board-subagent-watch-model';

describe('collectBoardWatchAgents', () => {
  it('alt ajan bilgilerini transkript düğümünden ve ana oturum bağlamından zenginleştirir', () => {
    const agents: AgentState[] = [
      {
        agentId: 'ag-1',
        toolCallId: 'tc-1',
        launchTurnId: 'turn-1',
        name: 'Agent',
        status: 'running',
        startedAt: 1_700_000_000_000,
      },
    ];
    const turns: TranscriptTurn[] = [
      {
        id: 'turn-1',
        seq: 1,
        initiator: 'user',
        items: [
          {
            kind: 'spawn-subagent-tool-call',
            id: 'item-1',
            seq: 1,
            toolCallId: 'tc-1',
            name: 'DNA purchase micro-animations',
            title: 'Agent',
            status: 'running',
            inputSummary: 'Satın alma akışındaki mikro animasyonları iyileştir',
            children: [
              {
                kind: 'read-tool-call',
                id: 'child-1',
                seq: 2,
                toolCallId: 'tc-child-1',
                title: 'Read pricing.tsx',
                status: 'done',
                locations: [{ path: 'src/pricing.tsx' }],
              },
            ],
          },
        ],
      },
    ];

    const result = collectBoardWatchAgents({
      agents,
      turns,
      parent: {
        providerId: 'claude',
        providerName: 'Claude Code',
        model: 'Claude Opus 4.6',
        effort: 'high',
      },
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      watchKey: 'tc-1',
      source: 'subagent',
      name: 'DNA purchase micro-animations',
      provider: 'claude',
      providerName: 'Claude Code',
      model: 'Claude Opus 4.6',
      effort: 'high',
      modelInherited: true,
      effortInherited: true,
      prompt: 'Satın alma akışındaki mikro animasyonları iyileştir',
    });
    expect(result[0]?.activities).toHaveLength(1);
    expect(result[0]?.activities?.[0]?.title).toBe('Read pricing.tsx');
  });

  it('alt ajanın kendi model ve eforu varsa ana oturumu ezmeden korur', () => {
    const agents: AgentState[] = [
      {
        agentId: 'ag-2',
        toolCallId: 'tc-2',
        launchTurnId: 'turn-1',
        name: 'Kod inceleyici',
        status: 'running',
        startedAt: 1_700_000_001_000,
        provider: 'codex',
        model: 'gpt-5.4',
        effort: 'xhigh',
        prompt: 'PR farklarını güvenlik açısından incele',
      },
    ];

    const result = collectBoardWatchAgents({
      agents,
      turns: [],
      parent: {
        providerId: 'claude',
        providerName: 'Claude Code',
        model: 'Claude Sonnet 4.6',
        effort: 'medium',
      },
    });

    expect(result[0]).toMatchObject({
      provider: 'codex',
      model: 'gpt-5.4',
      effort: 'xhigh',
      modelInherited: false,
      effortInherited: false,
      prompt: 'PR farklarını güvenlik açısından incele',
    });
    expect(result[0]?.providerName).toBeUndefined();
  });

  it('store.agents boş olsa bile transkriptteki spawn-subagent düğümünü izlenebilir yapar', () => {
    const turns: TranscriptTurn[] = [
      {
        id: 'turn-2',
        seq: 1,
        initiator: 'user',
        items: [
          {
            kind: 'spawn-subagent-tool-call',
            id: 'item-2',
            seq: 1,
            toolCallId: 'tc-orphan',
            name: 'DNA shared-chrome differentiation',
            title: 'Agent',
            status: 'running',
            background: true,
            inputSummary: 'Ortak üst şerit tasarım farklarını büyüt',
          },
        ],
      },
    ];

    const result = collectBoardWatchAgents({
      agents: [],
      turns,
      parent: {
        providerId: 'antigravity',
        providerName: 'Antigravity',
        model: 'Gemini 4 Neon',
        effort: 'high',
      },
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      watchKey: 'tc-orphan',
      name: 'DNA shared-chrome differentiation',
      status: 'running',
      provider: 'antigravity',
      model: 'Gemini 4 Neon',
      effort: 'high',
      prompt: 'Ortak üst şerit tasarım farklarını büyüt',
    });
  });

  it('Orkestra işçilerini sağlayıcı, model, efor, zorluk ve görev açıklamasıyla listeler ve çalışanları başa alır', () => {
    const worker: OrchestraWorkerSummary = {
      workerId: 'worker-conv-1',
      providerId: 'codex',
      agentName: 'Codex',
      model: 'gpt-5.4',
      modelName: 'GPT-5.4',
      title: 'Test yazıcı',
      role: 'engineer',
      createdAt: 1_700_000_005_000,
      reason: 'Pano birim testlerini yaz',
      difficulty: 'hard',
      effort: 'high',
      description: 'BoardStore ve mini izleyici testlerini ekle',
    };

    const turns: TranscriptTurn[] = [
      {
        id: 'turn-3',
        seq: 1,
        initiator: 'user',
        items: [
          {
            kind: 'mcp-tool-call',
            id: 'mcp-1',
            seq: 1,
            toolCallId: 'tc-worker-1',
            server: 'orkestra',
            tool: 'spawn_agent',
            title: 'spawn_agent',
            status: 'done',
            inputSummary: 'BoardStore testleri',
          },
        ],
      },
    ];

    const completedAgent: AgentState = {
      agentId: 'done-1',
      toolCallId: 'tc-done-1',
      launchTurnId: 'turn-1',
      name: 'Biten araştırma',
      status: 'completed',
      startedAt: 1_700_000_010_000,
      completedAt: 1_700_000_020_000,
    };

    const result = collectBoardWatchAgents({
      agents: [completedAgent],
      turns,
      parent: { providerId: 'claude', model: 'Opus', effort: 'medium' },
      orchestra: {
        workerFor: (id) => (id === 'tc-worker-1' ? worker : null),
        phaseFor: (id) => (id === 'tc-worker-1' ? 'running' : undefined),
      },
    });

    expect(result).toHaveLength(2);
    // Çalışan Orkestra işçisi, daha geç başlamış olsa bile tamamlananın üstünde yer alır
    expect(result[0]).toMatchObject({
      watchKey: 'tc-worker-1',
      source: 'orchestra-worker',
      workerId: 'worker-conv-1',
      provider: 'codex',
      providerName: 'Codex',
      model: 'GPT-5.4',
      effort: 'high',
      difficulty: 'hard',
      role: 'engineer',
      prompt: 'BoardStore ve mini izleyici testlerini ekle',
      status: 'running',
    });
    expect(result[1]?.watchKey).toBe('tc-done-1');
    expect(findMatchingWatchKey(result, 'worker-conv-1')).toBe('tc-worker-1');
    expect(findMatchingWatchKey(result, 'non-existent')).toBe('tc-worker-1');
    expect(formatDifficultyLabel('hard')).toBe('Zor');
  });

  it('includes agent team workers directly from orchestra.workers before transcript spawns appear', () => {
    const verifier: OrchestraWorkerSummary = {
      workerId: '11111111-2222-4333-8444-555555555555',
      providerId: 'claude',
      agentName: 'Claude Code',
      model: 'claude-sonnet-4-6',
      modelName: 'Sonnet 4.6',
      title: 'Trafik simülasyonu doğrulaması',
      role: 'reviewer',
      teamRole: 'verifier',
      createdAt: 1_700_000_050_000,
      effort: 'xhigh',
      description: 'Hesaplama doğruluğunu kanıtla',
      status: 'running',
    };

    const result = collectBoardWatchAgents({
      agents: [],
      turns: [],
      parent: { providerId: 'antigravity', model: 'Gemini 4 Neon', effort: 'xhigh' },
      orchestra: {
        workerFor: () => null,
        phaseFor: () => undefined,
        phaseForWorker: (id) => (id === verifier.workerId ? 'running' : undefined),
        workers: [verifier],
      },
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      watchKey: verifier.workerId,
      source: 'orchestra-worker',
      workerId: verifier.workerId,
      name: 'Müfettiş · Hesaplama doğruluğunu kanıtla',
      role: 'Müfettiş',
      provider: 'claude',
      model: 'Sonnet 4.6',
      effort: 'xhigh',
      status: 'running',
    });
  });
});

describe('subagent display formatters', () => {
  it('formatCleanSubagentName strips verbose agent/model/difficulty prefixes', () => {
    expect(formatCleanSubagentName('Codex · GPT-6.1 Sol · zor — testler')).toBe('testler');
    expect(formatCleanSubagentName('Claude · Sonnet 5.5 – Panel sadeleştirme')).toBe(
      'Panel sadeleştirme'
    );
    expect(formatCleanSubagentName('hard — Fix UI')).toBe('Fix UI');
    expect(formatCleanSubagentName('kritik — Kilit sorunu')).toBe('Kilit sorunu');
    expect(formatCleanSubagentName('Müfettiş · Hesaplama doğruluğunu kanıtla')).toBe(
      'Müfettiş · Hesaplama doğruluğunu kanıtla'
    );
    expect(formatCleanSubagentName('Genel inceleme — özet')).toBe('Genel inceleme — özet');
  });

  it('formatModelLabel converts raw model slugs into readable labels without effort suffixes', () => {
    expect(formatModelLabel('gemini-4-neon-high')).toBe('Gemini 4 Neon');
    expect(formatModelLabel('claude-sonnet-5-5')).toBe('Claude Sonnet 5.5');
    expect(formatModelLabel('gpt-5.4-xhigh')).toBe('GPT 5.4');
    expect(formatModelLabel('GPT-5.4')).toBe('GPT-5.4');
    expect(formatModelLabel('Gemini 4 Neon')).toBe('Gemini 4 Neon');
    expect(formatModelLabel('opus')).toBe('Opus');
    expect(formatModelLabel('')).toBeNull();
  });

  it('formatSubagentMetaLine formats one crisp line without duplicating effort', () => {
    expect(formatSubagentMetaLine('antigravity', 'gemini-4-neon-high', 'high')).toBe(
      'Gemini 4 Neon · Yüksek'
    );
    expect(formatSubagentMetaLine('antigravity', 'gemini-4-neon-high')).toBe(
      'Gemini 4 Neon · Yüksek'
    );
    expect(formatSubagentMetaLine('antigravity', 'Gemini 4 Neon (Yüksek)', 'high')).toBe(
      'Gemini 4 Neon (Yüksek)'
    );
    expect(formatSubagentMetaLine('antigravity', 'Gemini 4 Neon (High)', 'high')).toBe(
      'Gemini 4 Neon (High)'
    );
    expect(formatSubagentMetaLine('claude', undefined, 'high')).toBe('Claude · Yüksek');
    expect(formatSubagentMetaLine('claude')).toBe('Claude');
  });
});
