/**
 * Decoder tests for tool-call input summaries, including the MCP payload shapes
 * of the two providers that run the Orkestra conductor:
 *
 *   Claude Code (claude-agent-acp): kind `other`, title `mcp__<server>__<tool>`,
 *     `rawInput` is the tool arguments.
 *   Codex (codex-acp 1.12): kind `execute`, title `mcp.<server>.<tool>`,
 *     `rawInput: { server, tool, arguments }`, `_meta.is_mcp_tool_call`.
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { wrapHiddenContext } from '../models/hidden-context';
import type { ToolNode, TranscriptItem } from '../models/turns';
import { decodeSessionUpdate } from './decode';
import { AcpTranscriptParser } from './parser';

const SPAWN_DESCRIPTION = 'Codex · GPT-6 Astra · standart — API testlerini yaz';

const spawnArguments = (description: string = SPAWN_DESCRIPTION) => ({
  agent: 'codex',
  task: 'Write integration tests for the HTTP API in src/api.',
  title: 'API testleri',
  difficulty: 'standard',
  reason: 'Test yazımında en hızlı ajan.',
  description,
});

/** codex-acp `createMcpToolCallUpdate` (item/started, and history replay with a final status). */
function codexMcpCall(
  toolCallId: string,
  tool: string,
  args: unknown,
  status: 'in_progress' | 'completed' | 'failed' = 'in_progress'
): SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    sessionId: 'sess-1',
    toolCallId,
    kind: 'execute',
    title: `mcp.orkestra.${tool}`,
    status,
    rawInput: { server: 'orkestra', tool, arguments: args },
    _meta: { is_mcp_tool_call: true },
  } as unknown as SessionUpdate;
}

/** codex-acp `completeItemEvent` for an `mcpToolCall` item (item/completed). */
function codexMcpCallCompleted(
  toolCallId: string,
  tool: string,
  args: unknown,
  status: 'completed' | 'failed' = 'completed'
): SessionUpdate {
  return {
    sessionUpdate: 'tool_call_update',
    sessionId: 'sess-1',
    toolCallId,
    status,
    rawInput: { server: 'orkestra', tool, arguments: args },
    rawOutput:
      status === 'completed'
        ? { result: { content: [{ type: 'text', text: '{"worker_id":"w-1"}' }] }, error: null }
        : { result: null, error: { message: 'unknown agent' } },
  } as unknown as SessionUpdate;
}

/** claude-agent-acp tool call for an MCP tool (`toolInfoFromToolUse` default branch). */
function claudeMcpCall(toolCallId: string, tool: string, input: unknown): SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    sessionId: 'sess-1',
    toolCallId,
    title: `mcp__orkestra__${tool}`,
    kind: 'other',
    status: 'pending',
    rawInput: input,
    content: [],
    _meta: { claudeCode: { toolName: `mcp__orkestra__${tool}` } },
  } as unknown as SessionUpdate;
}

function userChunk(messageId: string, text: string): SessionUpdate {
  return {
    sessionUpdate: 'user_message_chunk',
    sessionId: 'sess-1',
    messageId,
    content: { type: 'text', text },
  } as unknown as SessionUpdate;
}

function toolCall(rawInput: unknown): SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    sessionId: 'sess-1',
    toolCallId: 'tool-1',
    kind: 'execute',
    title: 'mcp.linear.create_issue',
    status: 'in_progress',
    rawInput,
  } as unknown as SessionUpdate;
}

function inputSummaryOf(update: SessionUpdate): string | undefined {
  const event = decodeSessionUpdate(update);
  if (event.kind !== 'tool_call' && event.kind !== 'tool_update') {
    throw new Error(`unexpected event kind ${event.kind}`);
  }
  return event.inputSummary;
}

function toolNodes(items: readonly TranscriptItem[] | undefined): ToolNode[] {
  const nodes: ToolNode[] = [];
  const visit = (node: ToolNode) => {
    nodes.push(node);
    for (const child of ('children' in node ? node.children : undefined) ?? []) visit(child);
  };
  for (const item of items ?? []) {
    if (item.kind !== 'message' && item.kind !== 'thinking') visit(item);
  }
  return nodes;
}

describe('decodeSessionUpdate – tool input summary', () => {
  it('reads the description from Codex MCP arguments on the initial tool_call', () => {
    expect(decodeSessionUpdate(codexMcpCall('call-1', 'spawn_agent', spawnArguments()))).toEqual(
      expect.objectContaining({
        kind: 'tool_call',
        toolCallId: 'call-1',
        title: 'mcp.orkestra.spawn_agent',
        toolKind: 'execute',
        status: 'in_progress',
        inputSummary: SPAWN_DESCRIPTION,
      })
    );
  });

  it('reads the description from Codex MCP arguments on the completion update', () => {
    const event = decodeSessionUpdate(
      codexMcpCallCompleted('call-1', 'spawn_agent', spawnArguments())
    );
    expect(event).toEqual(
      expect.objectContaining({
        kind: 'tool_update',
        toolCallId: 'call-1',
        status: 'completed',
        inputSummary: SPAWN_DESCRIPTION,
      })
    );
    expect(event).not.toHaveProperty('title');
    expect(event).not.toHaveProperty('toolKind');
  });

  it('keeps reading Claude Code MCP descriptions from rawInput itself', () => {
    expect(
      inputSummaryOf(claudeMcpCall('call-1', 'spawn_agent', spawnArguments('Claude — inceleme')))
    ).toBe('Claude — inceleme');
  });

  it('prefers a direct rawInput description over wrapped arguments', () => {
    expect(
      inputSummaryOf(toolCall({ description: 'outer', arguments: { description: 'inner' } }))
    ).toBe('outer');
  });

  it('ignores wrapped descriptions that are not a one-line summary', () => {
    expect(
      inputSummaryOf(toolCall({ arguments: { title: 'Bug', description: 'Steps:\n1. open' } }))
    ).toBeUndefined();
    expect(inputSummaryOf(toolCall({ arguments: { description: '   ' } }))).toBeUndefined();
    expect(inputSummaryOf(toolCall({ arguments: { description: 42 } }))).toBeUndefined();
    expect(inputSummaryOf(toolCall({ arguments: '{"description":"x"}' }))).toBeUndefined();
    expect(inputSummaryOf(toolCall({ arguments: [{ description: 'x' }] }))).toBeUndefined();
    expect(inputSummaryOf(toolCall({ arguments: null }))).toBeUndefined();
  });

  it('accepts a one-line wrapped description with surrounding whitespace', () => {
    expect(inputSummaryOf(toolCall({ arguments: { description: ' Gist notları\n' } }))).toBe(
      ' Gist notları\n'
    );
  });

  it('leaves Codex shell commands without a summary', () => {
    expect(inputSummaryOf(toolCall({ command: 'pnpm test', cwd: '/repo' }))).toBeUndefined();
  });
});

describe('decodeSessionUpdate – replayed user messages', () => {
  const textOf = (text: string) => {
    const event = decodeSessionUpdate(userChunk('u1', text));
    return event.kind === 'message' ? event.text : null;
  };

  it('drops a replayed hidden context block', () => {
    expect(textOf(wrapHiddenContext('<issue_context>body</issue_context>'))).toBeNull();
  });

  it('keeps the visible request when hidden context arrives in the same chunk', () => {
    expect(textOf(`naber kanka\n\n${wrapHiddenContext('private')}`)).toBe('naber kanka');
  });

  it('drops untagged artifact instructions replayed from older sessions', () => {
    expect(
      textOf(
        'Orkestra can display generated files directly in this conversation. Use the path on the current machine.'
      )
    ).toBeNull();
    expect(
      textOf(
        '<issue_context>body</issue_context>\n\nOrkestra can display generated files directly in this conversation. More.'
      )
    ).toBe('<issue_context>body</issue_context>');
  });

  it('leaves ordinary user text untouched', () => {
    expect(textOf('  Orkestra can display generated files?\n')).toBe(
      '  Orkestra can display generated files?\n'
    );
  });
});

describe('AcpTranscriptParser – Orkestra MCP calls', () => {
  it('keeps the Codex spawn description on the execute item through completion', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-1' });
    parser.push(userChunk('u1', 'Testleri işçilere dağıt'));
    parser.push(codexMcpCall('call-1', 'spawn_agent', spawnArguments()));

    expect(toolNodes(parser.activeTurn?.items)).toEqual([
      expect.objectContaining({
        kind: 'execute-tool-call',
        toolCallId: 'call-1',
        title: 'mcp.orkestra.spawn_agent',
        command: 'mcp.orkestra.spawn_agent',
        inputSummary: SPAWN_DESCRIPTION,
        status: 'running',
      }),
    ]);

    parser.push(codexMcpCallCompleted('call-1', 'spawn_agent', spawnArguments()));
    expect(toolNodes(parser.activeTurn?.items)).toEqual([
      expect.objectContaining({
        kind: 'execute-tool-call',
        inputSummary: SPAWN_DESCRIPTION,
        status: 'done',
      }),
    ]);
  });

  it('groups consecutive Codex spawns with their own descriptions', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-1' });
    parser.push(userChunk('u1', 'Dağıt'));
    parser.push(codexMcpCall('call-1', 'spawn_agent', spawnArguments('Codex — testler')));
    parser.push(codexMcpCall('call-2', 'spawn_agent', spawnArguments('Kimi — belgeler')));
    parser.push(
      codexMcpCallCompleted('call-2', 'spawn_agent', spawnArguments('Kimi — belgeler'), 'failed')
    );

    expect(parser.activeTurn?.items.map((item) => item.kind)).toEqual(['message', 'tool-group']);
    expect(
      toolNodes(parser.activeTurn?.items)
        .filter((node) => node.kind === 'execute-tool-call')
        .map((node) => [node.toolCallId, node.inputSummary, node.status])
    ).toEqual([
      ['call-1', 'Codex — testler', 'running'],
      ['call-2', 'Kimi — belgeler', 'error'],
    ]);
  });

  it('keeps the Claude Code spawn as an unknown tool with its description', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-1' });
    parser.push(userChunk('u1', 'Dağıt'));
    parser.push(claudeMcpCall('call-1', 'spawn_agent', spawnArguments('Claude — inceleme')));

    expect(toolNodes(parser.activeTurn?.items)).toEqual([
      expect.objectContaining({
        kind: 'unknown-tool-call',
        name: 'mcp__orkestra__spawn_agent',
        inputSummary: 'Claude — inceleme',
      }),
    ]);
  });
});

describe('AcpTranscriptParser – widget calls', () => {
  const widget = { title: 'Grafik', html: '<p>merhaba</p>' };
  const claudeWidget = (toolCallId: string, input: unknown): SessionUpdate =>
    ({
      sessionUpdate: 'tool_call',
      sessionId: 'sess-1',
      toolCallId,
      title: 'mcp__orkestra-widgets__show_widget',
      kind: 'other',
      status: 'pending',
      rawInput: input,
      content: [],
    }) as unknown as SessionUpdate;

  it('keeps the validated input on the widget tool call (Claude Code)', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-1' });
    parser.push(userChunk('u1', 'Çiz'));
    parser.push(claudeWidget('w-1', {}));
    parser.push({
      sessionUpdate: 'tool_call_update',
      sessionId: 'sess-1',
      toolCallId: 'w-1',
      status: 'completed',
      rawInput: widget,
    } as unknown as SessionUpdate);

    expect(toolNodes(parser.activeTurn?.items)).toEqual([
      expect.objectContaining({ toolCallId: 'w-1', widget, status: 'done' }),
    ]);
  });

  it('reads wrapped Codex arguments', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-1' });
    parser.push(userChunk('u1', 'Çiz'));
    parser.push({
      sessionUpdate: 'tool_call',
      sessionId: 'sess-1',
      toolCallId: 'w-2',
      kind: 'execute',
      title: 'mcp.orkestra-widgets.show_widget',
      status: 'in_progress',
      rawInput: { server: 'orkestra-widgets', tool: 'show_widget', arguments: widget },
    } as unknown as SessionUpdate);

    expect(toolNodes(parser.activeTurn?.items)[0]).toEqual(expect.objectContaining({ widget }));
  });

  it('keeps the validated input for Antigravity wrapped call_mcp_tool widget calls', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-1' });
    parser.push(userChunk('u1', 'Çiz'));
    parser.push({
      sessionUpdate: 'tool_call',
      sessionId: 'sess-1',
      toolCallId: 'w-agy',
      kind: 'other',
      title: 'call_mcp_tool',
      status: 'in_progress',
      rawInput: {
        ServerName: '"orkestra-widgets"',
        ToolName: '"show_widget"',
        Arguments: JSON.stringify(widget),
      },
      content: [],
    } as unknown as SessionUpdate);
    parser.push({
      sessionUpdate: 'tool_call_update',
      sessionId: 'sess-1',
      toolCallId: 'w-agy',
      status: 'completed',
    } as unknown as SessionUpdate);

    expect(toolNodes(parser.activeTurn?.items)[0]).toEqual(
      expect.objectContaining({
        toolCallId: 'w-agy',
        title: 'mcp__orkestra-widgets__show_widget',
        widget,
        status: 'done',
      })
    );
  });

  it('never stores the input of other tools, even when it has the same shape', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-1' });
    parser.push(userChunk('u1', 'Çiz'));
    parser.push({
      ...(claudeWidget('w-3', widget) as object),
      title: 'mcp__other__render_page',
    } as unknown as SessionUpdate);

    expect(toolNodes(parser.activeTurn?.items)[0]).not.toHaveProperty('widget');
  });

  it('does not store invalid widget input', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-1' });
    parser.push(userChunk('u1', 'Çiz'));
    parser.push(claudeWidget('w-4', { title: 'x', html: '<p/>', svg: '<svg/>' }));

    expect(toolNodes(parser.activeTurn?.items)[0]).not.toHaveProperty('widget');
  });
});

describe('decodeSessionUpdate – Orkestra tool kind in _meta', () => {
  const subagentCall = (meta: unknown): SessionUpdate =>
    ({
      sessionUpdate: 'tool_call',
      toolCallId: 'agy-replay-1-0',
      title: 'hub · Gemini 4 Argon (Yüksek)',
      kind: 'other',
      status: 'completed',
      _meta: meta,
    }) as SessionUpdate;

  it('reads the sub-agent kind a contract-legal tool_call carries in _meta.orkestra', () => {
    expect(decodeSessionUpdate(subagentCall({ orkestra: { toolKind: 'subagent' } }))).toMatchObject(
      { kind: 'tool_call', toolKind: 'subagent' }
    );
  });

  it('reads it on tool_call_update too, and falls back to the ACP kind without it', () => {
    expect(
      decodeSessionUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'x',
        kind: 'other',
        _meta: { orkestra: { toolKind: 'subagent' } },
      } as SessionUpdate)
    ).toMatchObject({ kind: 'tool_update', toolKind: 'subagent' });
    expect(decodeSessionUpdate(subagentCall({ orkestra: { toolKind: '' } }))).toMatchObject({
      toolKind: 'other',
    });
    expect(decodeSessionUpdate(subagentCall(null))).toMatchObject({ toolKind: 'other' });
  });

  it('folds a replayed sub-agent row into a sub-agent item', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-1' });
    parser.push(userChunk('u1', 'ekibi kur'));
    parser.push(subagentCall({ orkestra: { toolKind: 'subagent' } }));
    expect(toolNodes(parser.activeTurn?.items)).toEqual([
      expect.objectContaining({ kind: 'spawn-subagent-tool-call', toolCallId: 'agy-replay-1-0' }),
    ]);
  });
});

describe('decodeSessionUpdate – background tasks in _meta.orkestra', () => {
  const backgroundUpdate = (state: string, status: string): SessionUpdate =>
    ({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'agy-2',
      title: 'sleep 37 && echo bg-finished',
      kind: 'execute',
      status,
      rawInput: {
        command: 'sleep 37 && echo bg-finished',
        description: 'Arka planda çalışıyor: Start background sleep task',
      },
      _meta: { orkestra: { backgroundTask: { taskId: 'conv/task-2', state } } },
    }) as SessionUpdate;

  it('marks tool events the provider calls a background task, and only those', () => {
    expect(decodeSessionUpdate(backgroundUpdate('running', 'in_progress'))).toMatchObject({
      kind: 'tool_update',
      toolKind: 'execute',
      backgroundTask: true,
    });
    expect(
      decodeSessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'x',
        title: 'ls',
        kind: 'execute',
        _meta: { orkestra: { toolKind: 'execute' } },
      } as SessionUpdate)
    ).not.toHaveProperty('backgroundTask');
  });

  const topLevel = (items: readonly TranscriptItem[] | undefined) =>
    (items ?? []).filter((item) => item.kind !== 'message' && item.kind !== 'thinking');

  it('turns the reported row into its own execute row that keeps the flag until it ends', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-1' });
    parser.push(userChunk('u1', 'videoları üret'));
    parser.push({
      sessionUpdate: 'tool_call',
      toolCallId: 'agy-1',
      title: 'write_file',
      kind: 'other',
      status: 'completed',
    } as SessionUpdate);
    // agy announces the step as an ordinary tool; the adapter reclassifies it once it is known
    // to run in the background.
    parser.push({
      sessionUpdate: 'tool_call',
      toolCallId: 'agy-2',
      title: 'run_command',
      kind: 'other',
      status: 'in_progress',
    } as SessionUpdate);
    expect(topLevel(parser.activeTurn?.items)).toEqual([
      expect.objectContaining({ kind: 'tool-group' }),
    ]);
    parser.push(backgroundUpdate('running', 'in_progress'));
    const running = topLevel(parser.activeTurn?.items);
    expect(running).toEqual([
      expect.objectContaining({ kind: 'unknown-tool-call', toolCallId: 'agy-1' }),
      expect.objectContaining({
        kind: 'execute-tool-call',
        toolCallId: 'agy-2',
        command: 'sleep 37 && echo bg-finished',
        inputSummary: 'Arka planda çalışıyor: Start background sleep task',
        status: 'running',
        backgroundTask: true,
      }),
    ]);
    parser.push({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'agy-2',
      content: [{ type: 'content', content: { type: 'text', text: 'frame 2/3' } }],
    } as SessionUpdate);
    parser.push(backgroundUpdate('completed', 'completed'));
    expect(topLevel(parser.activeTurn?.items)[1]).toMatchObject({
      kind: 'execute-tool-call',
      outputText: 'frame 2/3',
      status: 'done',
      backgroundTask: true,
    });
  });
});
