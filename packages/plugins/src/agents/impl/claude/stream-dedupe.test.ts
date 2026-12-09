import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

type StreamedBlock = { index: number; type: 'text' | 'thinking'; text: string };
type AssistantBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };

/**
 * Upstream `@agentclientprotocol/claude-agent-acp`, tek bir `assistant` SDK mesajı geldiğinde
 * `streamedBlocks.length = 0` ile tüm akış geçmişini siliyordu. `llama-server` (Qwen 4 Colab)
 * gibi ağ geçitleri düşünme bloğu (index 0) ile metin bloğunu (index 1) ardışık akıtıp iki
 * `content_block_stop` olayını sonda gönderdiğinde Claude Code blok başına ayrı `assistant`
 * mesajı üretiyor; ilk blok (`thinking`) diziyi sıfırladığı için ikinci blok (`text`) hiç
 * akıtılmamış gibi baştan tekrar gönderiliyordu.
 *
 * Orkestra yaması `dedupeStreamedAssistantBlocks` ile yalnızca eşleşen akış bloklarını çıkarır;
 * aynı API mesajının kardeş blokları korunur.
 */
describe('claude-agent-acp split-block stream deduplication patch', () => {
  const require = createRequire(import.meta.url);
  const source = readFileSync(
    require.resolve('@agentclientprotocol/claude-agent-acp/dist/acp-agent.js'),
    'utf8'
  );

  function extractDedupe(): (
    blocks: AssistantBlock[],
    streamedBlocks: StreamedBlock[],
    sameStreamedMessage: boolean
  ) => AssistantBlock[] {
    const start = source.indexOf('function dedupeStreamedAssistantBlocks(');
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let bodyStart = -1;
    for (let i = start; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '{') {
        if (bodyStart === -1) bodyStart = i;
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0 && bodyStart !== -1) {
          const snippet = source.slice(start, i + 1);
          return runInNewContext(`(() => { ${snippet}; return dedupeStreamedAssistantBlocks; })()`);
        }
      }
    }
    throw new Error('Could not extract dedupeStreamedAssistantBlocks');
  }

  it('wires dedupeStreamedAssistantBlocks into the top-level assistant handler', () => {
    expect(source).toContain(
      'content = dedupeStreamedAssistantBlocks(message.message.content, streamedBlocks, sameStreamedMessage);'
    );
  });

  it('prevents duplicate replies when thinking and text stream before separate per-block assistant events', () => {
    const dedupe = extractDedupe();
    const streamedBlocks: StreamedBlock[] = [
      { index: 0, type: 'thinking', text: 'Plan the reply in Turkish.' },
      { index: 1, type: 'text', text: 'Selim kanka, sistem çalışıyor.' },
    ];

    // apiBlockIndex: 0 (thinking)
    const first = dedupe(
      [{ type: 'thinking', thinking: 'Plan the reply in Turkish.' }],
      streamedBlocks,
      true
    );
    expect(first).toEqual([]);
    expect(streamedBlocks).toEqual([
      { index: 1, type: 'text', text: 'Selim kanka, sistem çalışıyor.' },
    ]);

    // apiBlockIndex: 1 (text) — must NOT re-emit already streamed reply
    const second = dedupe(
      [{ type: 'text', text: 'Selim kanka, sistem çalışıyor.' }],
      streamedBlocks,
      true
    );
    expect(second).toEqual([]);
    expect(streamedBlocks).toEqual([]);
  });

  it('handles out-of-order block completion and preserves tool_use blocks', () => {
    const dedupe = extractDedupe();
    const streamedBlocks: StreamedBlock[] = [
      { index: 0, type: 'thinking', text: 'Checking files.' },
      { index: 1, type: 'text', text: 'Hemen bakıyorum.' },
    ];

    const textFirst = dedupe(
      [
        { type: 'text', text: 'Hemen bakıyorum.' },
        { type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'a.ts' } },
      ],
      streamedBlocks,
      true
    );
    expect(textFirst).toEqual([
      { type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'a.ts' } },
    ]);
    expect(streamedBlocks).toEqual([{ index: 0, type: 'thinking', text: 'Checking files.' }]);

    const thinkingSecond = dedupe(
      [{ type: 'thinking', thinking: 'Checking files.' }],
      streamedBlocks,
      true
    );
    expect(thinkingSecond).toEqual([]);
    expect(streamedBlocks).toEqual([]);
  });

  it('forwards only the unstreamed tail when a stream is cut short mid-block', () => {
    const dedupe = extractDedupe();
    const streamedBlocks: StreamedBlock[] = [{ index: 0, type: 'text', text: 'Merhaba ' }];

    const kept = dedupe([{ type: 'text', text: 'Merhaba dünya!' }], streamedBlocks, true);
    expect(kept).toEqual([{ type: 'text', text: 'dünya!' }]);
    expect(streamedBlocks).toEqual([]);
  });

  it('resets stale streamed blocks when an assistant event belongs to a different API message', () => {
    const dedupe = extractDedupe();
    const streamedBlocks: StreamedBlock[] = [{ index: 0, type: 'text', text: 'Merhaba' }];

    const kept = dedupe([{ type: 'text', text: 'Merhaba' }], streamedBlocks, false);
    expect(kept).toEqual([{ type: 'text', text: 'Merhaba' }]);
    expect(streamedBlocks).toEqual([]);
  });
});
