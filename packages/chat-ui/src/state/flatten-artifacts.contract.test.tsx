import { SEGMENTERS, UNIT_REGISTRY } from '@components/engine/unit-registry';
import type { RenderUnit, SegmentCtx } from '@core/units';
import { describe, expect, it } from 'vitest';
import type { ChatItem, ChatMessage, ToolNode, TranscriptTurn } from '@/model';
import { flattenTier, type ItemNode } from './flatten';

// Aynı turda hem araç çıktısında hem asistan yanıtında geçen dosya tek kart olarak görünmeli.

const segCtx: SegmentCtx = {
  caches: {} as SegmentCtx['caches'],
  expanded: () => false,
  active: false,
  plan: () => null,
  pendingToolCallIds: () => new Set<string>(),
  artifactVisible: () => true,
  terminalOutput: () => null,
};

function execute(id: string, outputText: string): ToolNode {
  return {
    kind: 'execute-tool-call',
    id,
    seq: 0,
    toolCallId: `call-${id}`,
    title: 'render',
    command: 'render',
    status: 'done',
    outputText,
  } satisfies Extract<ToolNode, { kind: 'execute-tool-call' }>;
}

function mediaGenTool(id: string, uris: string[]): ToolNode {
  return {
    kind: 'mcp-tool-call',
    id,
    seq: 0,
    toolCallId: `call-${id}`,
    server: 'gflow',
    tool: 'gflow_generate_image',
    title: 'gflow_generate_image',
    status: 'done',
    artifacts: uris.map((uri) => ({ uri, name: uri.split('/').pop() ?? 'out' })),
  };
}

function assistant(id: string, text: string): ChatMessage {
  return { kind: 'message', id, seq: 0, role: 'assistant', text };
}

function user(id: string, text = 'make it'): ChatMessage {
  return { kind: 'message', id, seq: 0, role: 'user', text };
}

function turn(id: string, ...items: ChatItem[]): TranscriptTurn {
  return { id, seq: 0, initiator: 'user', items: items as TranscriptTurn['items'] };
}

type ArtifactPayload = { itemId: string; items: { uri: string }[] };

function artifactCards(units: RenderUnit[]) {
  return units
    .filter((u) => u.kind === 'artifact')
    .map((u) => ({
      itemId: u.itemId,
      uris: (u.data as ArtifactPayload).items.map((a) => a.uri),
    }));
}

function flatten(turns: TranscriptTurn[], active = false) {
  return flattenTier(turns, { ...segCtx, active }, SEGMENTERS, UNIT_REGISTRY);
}

describe('flatten — output files are shown once per turn', () => {
  it('keeps only the assistant-message card when a media tool produced the same file', () => {
    const units = flatten([
      turn(
        't1',
        user('u1'),
        mediaGenTool('x1', ['/work/out/clip.mp4']),
        assistant('a1', 'Done: [clip.mp4](/work/out/clip.mp4)')
      ),
    ]);

    expect(artifactCards(units)).toEqual([{ itemId: 'a1', uris: ['/work/out/clip.mp4'] }]);
  });

  it('applies the same rule to the streaming (active) turn', () => {
    const units = flatten(
      [
        turn(
          't1',
          user('u1'),
          mediaGenTool('x1', ['/work/a.png']),
          assistant('a1', 'Here it is: ![a](/work/a.png)')
        ),
      ],
      true
    );

    expect(artifactCards(units)).toEqual([{ itemId: 'a1', uris: ['/work/a.png'] }]);
  });

  it('keeps the other files of a media tool card and drops only the duplicate', () => {
    const units = flatten([
      turn(
        't1',
        user('u1'),
        mediaGenTool('x1', ['/work/a.png', '/work/b.png']),
        assistant('a1', 'The main one is ![a](/work/a.png)')
      ),
    ]);

    expect(artifactCards(units)).toEqual([
      { itemId: 'x1', uris: ['/work/b.png'] },
      { itemId: 'a1', uris: ['/work/a.png'] },
    ]);
  });

  it('treats a file:// link and the plain path as the same file', () => {
    const units = flatten([
      turn(
        't1',
        user('u1'),
        mediaGenTool('x1', ['/work/a_b.png']),
        assistant('a1', '![preview](file:///work/a_b.png)')
      ),
    ]);

    expect(artifactCards(units)).toEqual([{ itemId: 'a1', uris: ['file:///work/a_b.png'] }]);
  });

  it('shows a file once when two media tool calls of the turn return it and no reply mentions it', () => {
    const units = flatten([
      turn(
        't1',
        user('u1'),
        mediaGenTool('x1', ['/work/a.png']),
        mediaGenTool('x2', ['/work/a.png']),
        assistant('a1', 'All done.')
      ),
    ]);

    expect(artifactCards(units)).toEqual([{ itemId: 'x1', uris: ['/work/a.png'] }]);
  });

  it('lets a later turn show the same file again when explicitly embedded', () => {
    const units = flatten([
      turn('t1', user('u1'), assistant('a1', '![first](/work/a.png)')),
      turn('t2', user('u2', 'again?'), assistant('a2', '![second](/work/a.png)')),
    ]);

    expect(artifactCards(units)).toEqual([
      { itemId: 'a1', uris: ['/work/a.png'] },
      { itemId: 'a2', uris: ['/work/a.png'] },
    ]);
  });

  it('does not leak shell execute or unknown run_command/read_file image paths into chat cards', () => {
    const units = flatten([
      turn(
        't1',
        user('u1'),
        execute('x1', 'listed /work/a.png\n/work/b.png'),
        {
          kind: 'unknown-tool-call',
          id: 'u-cmd',
          seq: 1,
          toolCallId: 'call-u-cmd',
          name: 'run_command',
          toolKind: 'other',
          title: 'ls attachments',
          status: 'done',
          artifacts: [
            { uri: '/Users/selim/.local/state/orkestra/antigravity/attachments/x/1.png', name: '1.png' },
            { uri: '/work/c.png', name: 'c.png' },
          ],
        },
        assistant('a1', 'İnceledim, sadece gerekli sonucu gösteriyorum.')
      ),
    ]);

    expect(artifactCards(units)).toEqual([]);
  });

  it('resolves seams against the remaining units when a duplicate card is dropped', () => {
    const units = flatten([
      turn(
        't1',
        user('u1'),
        mediaGenTool('x1', ['/work/a.png']),
        assistant('a1', 'Done: ![a](/work/a.png)')
      ),
    ]);

    expect(units.map((u) => u.kind)).toEqual(['message', 'tool', 'message', 'artifact']);
    const reply = units[2];
    const withoutDuplicate = flatten([
      turn('t1', user('u1'), mediaGenTool('x1', []), assistant('a1', 'Done: ![a](/work/a.png)')),
    ])[2];
    expect(reply.gapBefore).toBe(withoutDuplicate.gapBefore);
  });
});

it('keeps Codex messages and media artifacts visible around compact activity, including failed tools', () => {
  const failed = { ...mediaGenTool('x1', ['/work/log.png']), status: 'error' as const };
  const active = { ...execute('x2', ''), status: 'running' as const };
  const codexTurn = turn(
    't1',
    assistant('progress', 'Checking the logs.'),
    { kind: 'thinking', id: 'thought', status: 'done', text: 'Inspect the error', startedAt: 1 },
    failed,
    active,
    assistant('answer', 'The run is still active.')
  );
  const units = flattenTier(
    [codexTurn],
    {
      ...segCtx,
      active: true,
      compactActivity: true,
      pendingToolCallIds: () => new Set(['call-x2']),
    },
    SEGMENTERS,
    UNIT_REGISTRY
  );

  expect(units.map((u) => u.kind)).toEqual(['message', 'tool-group', 'artifact', 'message']);
  const activity = units[1]!.data as ItemNode;
  expect(activity.children.map(({ item }) => item.id)).toEqual(['thought', 'x1', 'x2']);
  expect(activity.headerState).toMatchObject({ error: false, awaitingPermission: true });
  expect(activity.children[1]?.headerState.error).toBe(true);
  expect(artifactCards(units)).toEqual([{ itemId: 'x1', uris: ['/work/log.png'] }]);
  expect(flatten([codexTurn]).map((u) => u.kind)).toEqual([
    'message',
    'thinking',
    'tool',
    'artifact',
    'execute',
    'message',
  ]);
});

it('groups Antigravity thinking and tools into compact activity while keeping live progress messages visible', () => {
  const antigravityTurn = {
    ...turn(
      't-agy',
      assistant('intro', 'Tamam kanka, hemen dosyaları kontrol ediyorum.'),
      { kind: 'thinking', id: 'th1', status: 'done', text: 'Plan inspection', startedAt: 1 },
      execute('x1', 'ok'),
      assistant('mid', 'Sebebini buldum, şimdi düzenliyorum.'),
      execute('x2', 'updated'),
      assistant('done', 'Hepsini tamamladım.')
    ),
    providerId: 'antigravity',
  };

  const units = flatten([antigravityTurn]);
  expect(units.map((u) => u.kind)).toEqual([
    'message',
    'tool-group',
    'message',
    'tool-group',
    'message',
  ]);
  const firstActivity = units[1]!.data as ItemNode;
  expect(firstActivity.children.map(({ item }) => item.id)).toEqual(['th1', 'x1']);
});

it('collapses interleaved thinking, unknown/mcp/file tools, and active plan updates into a single activity row for all providers', () => {
  const mixedTurn = {
    ...turn(
      't-claude',
      user('u1', 'Projeyi incele ve düzelt'),
      { kind: 'thinking', id: 'th1', status: 'done', text: 'Step 1', startedAt: 1_700_000_000_000 },
      {
        kind: 'tool-group',
        id: 'grp-1',
        seq: 1,
        label: '2 tools',
        groupKind: 'tool-run',
        status: 'done',
        children: [
          {
            kind: 'unknown-tool-call',
            id: 'unk-1',
            seq: 1,
            toolCallId: 'c1',
            name: 'read_file',
            toolKind: 'other',
            title: 'read_file',
            status: 'done',
          },
          {
            kind: 'mcp-tool-call',
            id: 'mcp-1',
            seq: 2,
            toolCallId: 'c2',
            server: 'orkestra-extras',
            tool: 'worktree_status',
            title: 'worktree_status',
            status: 'done',
          },
        ],
      },
      { kind: 'thinking', id: 'th2', status: 'done', text: 'Step 2', startedAt: 1_700_000_001_000 },
      {
        kind: 'unknown-tool-call',
        id: 'unk-run',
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
        entries: [{ content: 'Dosyaları incele', status: 'in_progress', priority: 'medium' }],
      },
      { kind: 'thinking', id: 'th3', status: 'done', text: 'Step 3', startedAt: 1_700_000_002_000 },
      {
        kind: 'modify-file-tool-call',
        id: 'mod-1',
        seq: 4,
        toolCallId: 'c4',
        title: 'edit',
        path: '/app/src/index.ts',
        oldText: 'a',
        newText: 'b',
        status: 'done',
      }
    ),
    providerId: 'claude',
  };

  // Aktif turda tüm düşünme + araç + ara plan güncellemeleri tek bir aktivite satırında toplanır
  // ve altına ikinci bir "working" satırı yığılmaz (tek canlı satır).
  const activeUnits = flattenTier(
    [mixedTurn],
    { ...segCtx, active: true, compactActivity: true },
    SEGMENTERS,
    UNIT_REGISTRY
  );
  expect(activeUnits.map((u) => u.kind)).toEqual(['message', 'plan', 'tool-group']);
  const liveActivity = activeUnits[2]!.data as ItemNode;
  expect(liveActivity.headerState.active).toBe(true);
  expect((liveActivity.item as { name?: string }).name).toBe('Düşünüyor');
  expect(liveActivity.children.map(({ item }) => item.id)).toEqual([
    'th1',
    'unk-1',
    'mcp-1',
    'th2',
    'unk-run',
    'th3',
    'mod-1',
  ]);
});
