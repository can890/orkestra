import type { SegmentCtx } from '@core/units';
import { describe, expect, it } from 'vitest';
import type { ToolNode } from '@/model';
import type { OrchestraToolCallNode } from './orchestra-tool';
import {
  cleanSubagentTitle,
  orchestraWorkerFromItem,
  subagentHeaderHFromLineHeight,
  subagentPhase,
} from './subagent.def';

const ctx = {
  pendingToolCallIds: () => new Set<string>(['call-pending']),
} as SegmentCtx;

/** Codex reports the conductor's `spawn_agent` MCP call as an execute call. */
const codexSpawn = (status: ToolNode['status'], inputSummary?: string): OrchestraToolCallNode => ({
  kind: 'execute-tool-call',
  id: 'item-1',
  seq: 0,
  toolCallId: 'call-1',
  title: 'mcp.orkestra.spawn_agent',
  command: 'mcp.orkestra.spawn_agent',
  status,
  ...(inputSummary !== undefined ? { inputSummary } : {}),
});

describe('orchestraWorkerFromItem', () => {
  it('maps a Codex spawn call to an Orkestra worker row named by its description', () => {
    expect(orchestraWorkerFromItem(codexSpawn('running', ' Codex — testler '), ctx)).toEqual({
      kind: 'subagent',
      id: 'item-1',
      name: 'Codex — testler',
      status: 'running',
      phase: 'spawning',
      awaitingPermission: false,
      toolCallId: 'call-1',
      source: 'orchestra-worker',
    });
  });

  it('derives the launch phase from the call status', () => {
    expect(orchestraWorkerFromItem(codexSpawn('done', 'x'), ctx).phase).toBe('running');
    expect(orchestraWorkerFromItem(codexSpawn('error', 'x'), ctx).phase).toBe('failed');
  });

  it('falls back to a generic name and reports pending permission', () => {
    const row = orchestraWorkerFromItem(
      { ...codexSpawn('running', '  '), toolCallId: 'call-pending' },
      ctx
    );
    expect(row).toMatchObject({ name: 'Orkestra işçisi', awaitingPermission: true });
  });
});

describe('subagentPhase', () => {
  it('reports an agent whose end was never reported as unknown, not completed', () => {
    expect(subagentPhase({ status: 'done', statusUnknown: true })).toBe('unknown');
    expect(subagentPhase({ status: 'done' })).toBe('completed');
    expect(subagentPhase({ status: 'running' })).toBe('running');
  });
});

describe('cleanSubagentTitle', () => {
  it('strips verbose agent, model and difficulty metadata prefixes before dashes', () => {
    expect(
      cleanSubagentTitle('Antigravity · Gemini 4 Neon (Yüksek) · hard — 24 saatlik konuşma geçmişi')
    ).toBe('24 saatlik konuşma geçmişi');
    expect(
      cleanSubagentTitle('Codex · GPT-6.2 Sol · critical – Çekirdek hata düzeltmesi')
    ).toBe('Çekirdek hata düzeltmesi');
    expect(
      cleanSubagentTitle('Antigravity · Gemini 4 Neon (Yüksek) — Sohbet satırı — sadeleştirme')
    ).toBe('Sohbet satırı — sadeleştirme');
    expect(cleanSubagentTitle('hard — Veritabanı şemasını onar')).toBe('Veritabanı şemasını onar');
    expect(cleanSubagentTitle('Codex (zor) — Rapor hazırla')).toBe('Rapor hazırla');
    expect(
      cleanSubagentTitle('antigravity · gemini-4-neon-high · hard · Canlı yansıtma geliştirici')
    ).toBe('Canlı yansıtma geliştirici');
  });

  it('preserves short intentional role and agent prefixes', () => {
    expect(cleanSubagentTitle('Müfettiş — kanıt kontrolü')).toBe('Müfettiş — kanıt kontrolü');
    expect(cleanSubagentTitle('Müfettiş · Kanıt kontrolü')).toBe('Müfettiş · Kanıt kontrolü');
    expect(cleanSubagentTitle('Yazman · Öğrenilen dersler')).toBe('Yazman · Öğrenilen dersler');
    expect(cleanSubagentTitle('Codex — testler')).toBe('Codex — testler');
  });

  it('handles blank strings and empty task suffixes safely', () => {
    expect(cleanSubagentTitle('   ')).toBe('');
    expect(cleanSubagentTitle('Antigravity · Gemini 4 Neon —   ')).toBe(
      'Antigravity · Gemini 4 Neon —'
    );
  });
});

describe('subagentHeaderHFromLineHeight', () => {
  it('includes vertical padding, row gap and compact status row height', () => {
    // 20 (lineHeight) + 2 (gap) + 18 (status row) + 8 (4px top + 4px bottom padding)
    expect(subagentHeaderHFromLineHeight(20)).toBe(48);
  });
});
