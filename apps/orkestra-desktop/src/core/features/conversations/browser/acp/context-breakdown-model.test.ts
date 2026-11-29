import type { TranscriptTurn } from '@orkestra/core/runtimes/acp/api/client';
import { describe, expect, it } from 'vitest';
import {
  buildFocusedCompactCommand,
  computeContextBreakdown,
  isContextInspectSlashCommand,
} from './context-breakdown-model';

describe('context-breakdown-model', () => {
  it('computes live-usage reconciled breakdown and flags MCP/high-usage warnings', () => {
    const turns = [
      {
        turnIndex: 0,
        items: [
          { kind: 'message', role: 'user', text: 'Merhaba, şu dosyayı incele.' },
          { kind: 'message', role: 'assistant', text: 'İnceliyorum.' },
          { kind: 'tool_call', title: 'read_file', rawInput: { path: 'src/index.ts' } },
        ],
      },
    ] as unknown as TranscriptTurn[];

    const report = computeContextBreakdown({
      usage: { contextUsed: 160_000, contextSize: 200_000 },
      turns,
      mcpServerCount: 12,
      extraDirCount: 2,
    });

    expect(report.usedPercent).toBe(80);
    expect(report.remainingTokens).toBe(40_000);
    const segmentTotal = report.segments.reduce((sum, s) => sum + s.tokens, 0);
    expect(segmentTotal).toBe(160_000);
    expect(report.warnings.length).toBe(2);
  });

  it('formats focused compact commands and detects /context slash triggers', () => {
    expect(buildFocusedCompactCommand()).toBe('/compact');
    expect(buildFocusedCompactCommand('   ')).toBe('/compact');
    expect(buildFocusedCompactCommand('Kararları ve dosya yollarını koru')).toBe(
      '/compact Kararları ve dosya yollarını koru'
    );
    expect(isContextInspectSlashCommand('/context')).toBe(true);
    expect(isContextInspectSlashCommand('/bağlam')).toBe(true);
    expect(isContextInspectSlashCommand('/compact')).toBe(false);
  });
});
