import { SEGMENTERS, UNIT_REGISTRY } from '@components/engine/unit-registry';
import type { SegmentCtx } from '@core/units';
import { describe, expect, it } from 'vitest';
import type { ChatItem, ChatMessage, ToolNode, TranscriptTurn } from '@/model';
import { flattenTier, type ItemNode } from './flatten';

const baseCtx: SegmentCtx = {
  caches: {} as SegmentCtx['caches'],
  expanded: () => false,
  active: false,
  plan: () => null,
  pendingToolCallIds: () => new Set<string>(),
  artifactVisible: () => true,
  terminalOutput: () => null,
};

function user(id: string, text = 'incele'): ChatMessage {
  return { kind: 'message', id, seq: 0, role: 'user', text };
}

function assistant(id: string, text: string): ChatMessage {
  return { kind: 'message', id, seq: 0, role: 'assistant', text };
}

function turn(id: string, providerId: string, ...items: ChatItem[]): TranscriptTurn {
  return {
    id,
    seq: 0,
    initiator: 'user',
    providerId,
    items: items as TranscriptTurn['items'],
  } as TranscriptTurn;
}

describe('compact activity folding for all AI providers', () => {
  it('merges alternating thinking, tool-groups, unknown tools, mcp tools, file edits, and plan updates into one live row', () => {
    for (const providerId of ['antigravity', 'claude', 'codex', 'gemini', 'kimi', 'grok']) {
      const sample = turn(
        `turn-${providerId}`,
        providerId,
        user('u1'),
        { kind: 'thinking', id: 'th1', status: 'done', text: 'Plan', startedAt: 1_700_000_000_000 },
        {
          kind: 'tool-group',
          id: 'grp1',
          seq: 1,
          label: '2 tools',
          groupKind: 'tool-run',
          status: 'done',
          children: [
            {
              kind: 'unknown-tool-call',
              id: 'u-read',
              seq: 1,
              toolCallId: 'c1',
              name: 'read_file',
              toolKind: 'other',
              title: 'read_file',
              status: 'done',
            },
            {
              kind: 'mcp-tool-call',
              id: 'm1',
              seq: 2,
              toolCallId: 'c2',
              server: 'orkestra-extras',
              tool: 'worktree_status',
              title: 'worktree_status',
              status: 'done',
            },
          ],
        },
        { kind: 'thinking', id: 'th2', status: 'done', text: 'Run', startedAt: 1_700_000_001_000 },
        {
          kind: 'unknown-tool-call',
          id: 'u-cmd',
          seq: 3,
          toolCallId: 'c3',
          name: 'run_command',
          toolKind: 'other',
          title: 'run_command',
          status: 'done',
        },
        {
          kind: 'plan',
          id: 'plan-1',
          entries: [{ content: 'Dosyaları kontrol et', status: 'in_progress', priority: 'medium' }],
        },
        { kind: 'thinking', id: 'th3', status: 'done', text: 'Edit', startedAt: 1_700_000_002_000 },
        {
          kind: 'modify-file-tool-call',
          id: 'mod1',
          seq: 4,
          toolCallId: 'c4',
          title: 'edit',
          path: '/app/a.ts',
          oldText: '1',
          newText: '2',
          status: 'done',
        }
      );

      const units = flattenTier(
        [sample],
        { ...baseCtx, active: true, compactActivity: true },
        SEGMENTERS,
        UNIT_REGISTRY
      );

      // Tek kullanıcı mesajı, tek plan kartı ve tek canlı aktivite satırı — alt alta yığılma yok.
      expect(units.map((u) => u.kind)).toEqual(['message', 'plan', 'tool-group']);
      const activity = units[2]!.data as ItemNode;
      expect(activity.headerState.active).toBe(true);
      expect((activity.item as { name?: string }).name).toBe('Düşünüyor');
      expect(activity.children.map(({ item }) => item.id)).toEqual([
        'th1',
        'u-read',
        'm1',
        'th2',
        'u-cmd',
        'th3',
        'mod1',
      ]);
    }
  });

  it('shows the live active tool label while running and settles to a single Turkish summary when done', () => {
    const runningCmd: ToolNode = {
      kind: 'unknown-tool-call',
      id: 'cmd-live',
      seq: 2,
      toolCallId: 'c-live',
      name: 'run_command',
      toolKind: 'other',
      title: 'run_command',
      status: 'running',
    };
    const runningTurn = turn(
      't-live',
      'claude',
      user('u1'),
      { kind: 'thinking', id: 'th1', status: 'done', text: 'Step', startedAt: 1_700_000_000_000 },
      runningCmd
    );

    const liveUnits = flattenTier(
      [runningTurn],
      { ...baseCtx, active: true, compactActivity: true },
      SEGMENTERS,
      UNIT_REGISTRY
    );
    expect(liveUnits.map((u) => u.kind)).toEqual(['message', 'tool-group']);
    expect((liveUnits[1]!.data as ItemNode).item).toMatchObject({
      name: 'Komut çalıştırılıyor',
      status: 'running',
    });

    const settledTurn = turn(
      't-done',
      'claude',
      user('u1'),
      { kind: 'thinking', id: 'th1', status: 'done', text: 'Step', startedAt: 1_700_000_000_000 },
      { ...runningCmd, status: 'done' },
      {
        kind: 'modify-file-tool-call',
        id: 'edit-1',
        seq: 3,
        toolCallId: 'c-edit',
        title: 'edit',
        path: '/app/x.ts',
        oldText: 'a',
        newText: 'b',
        status: 'done',
      },
      assistant('a1', 'Tamamlandı.')
    );
    const doneUnits = flattenTier(
      [settledTurn],
      { ...baseCtx, active: false, compactActivity: true },
      SEGMENTERS,
      UNIT_REGISTRY
    );
    expect(doneUnits.map((u) => u.kind)).toEqual(['message', 'tool-group', 'message']);
    expect((doneUnits[1]!.data as ItemNode).item).toMatchObject({
      name: 'Bir dosya düzenlendi, bir araç kullanıldı',
      status: 'done',
    });
  });

  it('keeps interactive mini-terminal cards standalone outside compact activity', () => {
    const t = turn(
      't-mini',
      'antigravity',
      user('u1'),
      { kind: 'thinking', id: 'th1', status: 'done', text: 'Step', startedAt: 1_700_000_000_000 },
      {
        kind: 'mcp-tool-call',
        id: 'mt-1',
        seq: 2,
        toolCallId: 'c-mt',
        server: 'orkestra-extras',
        tool: 'open_mini_terminal',
        status: 'done',
        miniTerminal: { title: 'Test', command: 'echo hi' },
      } as ToolNode
    );

    const units = flattenTier(
      [t],
      { ...baseCtx, active: false, compactActivity: true },
      SEGMENTERS,
      UNIT_REGISTRY
    );
    expect(units.map((u) => u.kind)).toEqual(['message', 'tool-group', 'mini-terminal']);
  });
});
