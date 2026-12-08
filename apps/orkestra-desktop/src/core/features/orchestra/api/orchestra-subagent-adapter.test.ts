import type { TranscriptTurn } from '@orkestra/chat-ui';
import { describe, expect, it } from 'vitest';
import type { OrchestraWorkerSummary } from './orchestra';
import {
  formatOrchestraWorkerDisplayName,
  isAgentTeamWorkerTitle,
  orchestraWorkerToAgentState,
  resolveOrchestraWorkerPhase,
} from './orchestra-subagent-adapter';

describe('orchestra-subagent-adapter', () => {
  it('detects agent team worker conversation titles without matching regular chats', () => {
    expect(isAgentTeamWorkerTitle('⚡ İşçi Codex · GPT-5.4 · Fizik motoru')).toBe(true);
    expect(isAgentTeamWorkerTitle('🔍 Müfettiş Claude · Sonnet · Test kanıtı')).toBe(true);
    expect(isAgentTeamWorkerTitle('📝 Yazman Gemini · Flash · Özet')).toBe(true);
    expect(isAgentTeamWorkerTitle('🎼 Codex · Klasik işçi')).toBe(false);
    expect(isAgentTeamWorkerTitle('Yeni sohbet')).toBe(false);
  });

  it('prefixes verifier and scribe labels cleanly without duplicating them', () => {
    expect(
      formatOrchestraWorkerDisplayName({
        title: 'Kanıt kontrolü',
        description: null,
        teamRole: 'verifier',
      })
    ).toBe('Müfettiş · Kanıt kontrolü');
    expect(
      formatOrchestraWorkerDisplayName({
        title: 'Müfettiş — kanıt kontrolü',
        description: null,
        teamRole: 'verifier',
      })
    ).toBe('Müfettiş — kanıt kontrolü');
    expect(
      formatOrchestraWorkerDisplayName({
        title: 'Öğrenilen dersler',
        description: null,
        teamRole: 'scribe',
      })
    ).toBe('Yazman · Öğrenilen dersler');
  });

  it('strips verbose provider, model and difficulty metadata prefixes while keeping clean task titles', () => {
    expect(
      formatOrchestraWorkerDisplayName(
        {
          title: 'Görev',
          description: null,
          teamRole: 'worker',
        },
        'Antigravity · Gemini 4 Neon (Yüksek) · hard — 24 saatlik konuşma geçmişi'
      )
    ).toBe('24 saatlik konuşma geçmişi');

    expect(
      formatOrchestraWorkerDisplayName(
        {
          title: 'Görev',
          description: null,
          teamRole: 'verifier',
        },
        'Codex · GPT-6.2 Sol · standard — Birim test kanıtlarını doğrula'
      )
    ).toBe('Müfettiş · Birim test kanıtlarını doğrula');

    expect(
      formatOrchestraWorkerDisplayName(
        {
          title: 'Görev',
          description: null,
          teamRole: 'scribe',
        },
        'Claude · Sonnet 5.5 · kritik – Oturum notlarını özetle'
      )
    ).toBe('Yazman · Oturum notlarını özetle');

    expect(
      formatOrchestraWorkerDisplayName(
        {
          title: 'Görev',
          description: null,
          teamRole: 'worker',
        },
        'Codex — testler'
      )
    ).toBe('Codex — testler');
  });

  it('maps a live orchestra worker with transcript turns into a standard AgentState', () => {
    const worker: OrchestraWorkerSummary = {
      workerId: '22222222-3333-4444-8555-666666666666',
      providerId: 'codex',
      agentName: 'Codex',
      model: 'gpt-5.4',
      modelName: 'GPT-5.4',
      title: 'Simülasyon çekirdeği',
      role: 'engineer',
      teamRole: 'worker',
      createdAt: 1_700_000_000_000,
      effort: 'xhigh',
      description: 'Çekirdek fizik motorunu yaz',
      status: 'running',
    };

    const turns: TranscriptTurn[] = [
      {
        id: 't1',
        seq: 0,
        initiator: 'user',
        items: [
          {
            kind: 'execute-tool-call',
            id: 'cmd-1',
            seq: 1,
            toolCallId: 'c1',
            title: 'pnpm test',
            command: 'pnpm test',
            status: 'running',
          },
          {
            kind: 'message',
            id: 'm1',
            seq: 2,
            role: 'assistant',
            text: 'Çekirdek modülü derlendi, testler çalışıyor.',
          },
        ],
      },
    ];

    const state = orchestraWorkerToAgentState({
      worker,
      liveStatus: 'working',
      liveTurns: turns,
    });

    expect(state).toMatchObject({
      agentId: worker.workerId,
      toolCallId: worker.workerId,
      name: 'Çekirdek fizik motorunu yaz',
      status: 'running',
      provider: 'codex',
      model: 'GPT-5.4',
      effort: 'xhigh',
      role: 'İşçi',
      prompt: 'Çekirdek fizik motorunu yaz',
      summary: 'Çekirdek modülü derlendi, testler çalışıyor.',
    });
    expect(state.activities).toHaveLength(1);
    expect(state.activities?.[0]?.title).toBe('pnpm test');
  });

  it('marks cancelled workers as failed+interrupted and done workers as completed with report', () => {
    const cancelled: OrchestraWorkerSummary = {
      workerId: '33333333-3333-4444-8555-666666666666',
      providerId: 'claude',
      agentName: 'Claude Code',
      model: 'sonnet',
      title: 'İptal edilen görev',
      role: null,
      createdAt: 1_700_000_000_000,
      settledAt: 1_700_000_030_000,
      status: 'cancelled',
      report: 'Yarım kalan çıktı',
    };

    expect(resolveOrchestraWorkerPhase(cancelled)).toBe('failed');
    expect(orchestraWorkerToAgentState({ worker: cancelled })).toMatchObject({
      status: 'failed',
      interrupted: true,
      completedAt: 1_700_000_030_000,
      summary: 'Yarım kalan çıktı',
    });

    const completed: OrchestraWorkerSummary = {
      ...cancelled,
      status: 'done',
      report: 'Tüm testler geçti.',
    };
    expect(resolveOrchestraWorkerPhase(completed)).toBe('completed');
    expect(orchestraWorkerToAgentState({ worker: completed })).toMatchObject({
      status: 'completed',
      summary: 'Tüm testler geçti.',
    });
  });
});
