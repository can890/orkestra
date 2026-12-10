import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { NormalizedEvent } from '@orkestra/core/runtimes/acp/api';
import { AcpTranscriptParser } from '@orkestra/core/runtimes/acp/api';
import { describe, expect, it } from 'vitest';
import { enrichClaudeUpdate, parseTaskNotification } from './acp-transform';

// ── fixtures ──────────────────────────────────────────────────────────────────

function makeToolCall(
  overrides: Partial<NormalizedEvent & { kind: 'tool_call' }> = {}
): NormalizedEvent {
  return {
    kind: 'tool_call',
    toolCallId: 'tc-1',
    title: 'Run bash',
    toolKind: 'execute',
    status: 'in_progress',
    parentToolCallId: null,
    diffs: [],
    ...overrides,
    locations: overrides.locations ?? [],
  };
}

function makeToolUpdate(
  overrides: Partial<NormalizedEvent & { kind: 'tool_update' }> = {}
): NormalizedEvent {
  return {
    kind: 'tool_update',
    toolCallId: 'tc-1',
    title: null,
    toolKind: null,
    status: 'completed',
    parentToolCallId: null,
    diffs: [],
    ...overrides,
  };
}

function makeRaw(meta?: Record<string, unknown>): SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-1',
    title: 'Run bash',
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
}

// ── enrichClaudeUpdate ────────────────────────────────────────────────────────

describe('enrichClaudeUpdate', () => {
  it('preserves start/update provenance and content continuity through Agent enrichment', () => {
    const p = new AcpTranscriptParser({
      conversationId: 'claude-stream',
      enrich: enrichClaudeUpdate,
    });
    const start: SessionUpdate = {
      sessionUpdate: 'tool_call',
      toolCallId: 'agent',
      title: 'Investigate',
      kind: 'other',
      status: 'in_progress',
      _meta: { claudeCode: { toolName: 'Agent' } },
    };
    const update: SessionUpdate = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'agent',
      status: 'completed',
      _meta: { claudeCode: { toolName: 'Agent' } },
    };
    expect(enrichClaudeUpdate(makeToolCall(), start)).toMatchObject({
      kind: 'subagent',
      operation: 'start',
    });
    expect(enrichClaudeUpdate(makeToolUpdate(), update)).toMatchObject({
      kind: 'subagent',
      operation: 'update',
    });
    p.push(start, 0);
    p.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hel' } }, 10);
    p.push(update, 20);
    p.push(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'child',
        title: 'Read',
        kind: 'read',
        _meta: { claudeCode: { parentToolUseId: 'agent' } },
      },
      25
    );
    p.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } }, 30);
    expect(
      p.activeTurn?.items.filter((item) => item.kind === 'message').map((item) => item.text)
    ).toEqual(['hello']);
    p.endTurn(40);
    p.push(update, 50);
    expect(p.activeTurn).toBeNull();
    expect(p.agents[0].launchTurnId).toBe(p.history[0].id);
  });

  it('is identity for message kind', () => {
    const update: NormalizedEvent = {
      kind: 'message',
      role: 'assistant',
      messageId: 'assistant',
      text: 'hello',
    };
    const raw = makeRaw({ claudeCode: { parentToolUseId: 'parent-1' } });
    expect(enrichClaudeUpdate(update, raw)).toBe(update);
  });

  it('is identity for thinking kind', () => {
    const update: NormalizedEvent = { kind: 'thinking', messageId: 'main', text: 'thinking...' };
    const raw = makeRaw({ claudeCode: { parentToolUseId: 'parent-1' } });
    expect(enrichClaudeUpdate(update, raw)).toBe(update);
  });

  it('is identity for ignored kind', () => {
    const update: NormalizedEvent = { kind: 'ignored' };
    const raw = makeRaw({ claudeCode: { parentToolUseId: 'parent-1' } });
    expect(enrichClaudeUpdate(update, raw)).toBe(update);
  });

  it('is identity for tool_call when _meta is absent', () => {
    const update = makeToolCall();
    const raw = makeRaw();
    expect(enrichClaudeUpdate(update, raw)).toBe(update);
  });

  it('is identity for tool_call when claudeCode is absent', () => {
    const update = makeToolCall();
    const raw = makeRaw({ other: 'value' });
    expect(enrichClaudeUpdate(update, raw)).toBe(update);
  });

  it('is identity for tool_call when parentToolUseId is absent', () => {
    const update = makeToolCall();
    const raw = makeRaw({ claudeCode: { toolName: 'Bash' } });
    expect(enrichClaudeUpdate(update, raw)).toBe(update);
  });

  it('is identity for tool_call when parentToolUseId is not a string', () => {
    const update = makeToolCall();
    const raw = makeRaw({ claudeCode: { parentToolUseId: 42 } });
    expect(enrichClaudeUpdate(update, raw)).toBe(update);
  });

  it('promotes parentToolUseId to parentToolCallId on tool_call', () => {
    const update = makeToolCall();
    const raw = makeRaw({ claudeCode: { parentToolUseId: 'parent-abc' } });
    const result = enrichClaudeUpdate(update, raw);
    expect(result).not.toBe(update);
    expect(result).toMatchObject({ kind: 'tool_call', parentToolCallId: 'parent-abc' });
  });

  it('promotes parentToolUseId to parentToolCallId on tool_update', () => {
    const update = makeToolUpdate();
    const raw = makeRaw({ claudeCode: { parentToolUseId: 'parent-xyz' } });
    const result = enrichClaudeUpdate(update, raw);
    expect(result).not.toBe(update);
    expect(result).toMatchObject({ kind: 'tool_update', parentToolCallId: 'parent-xyz' });
  });

  it('uses rawOutput as Claude execute output fallback when standard content is absent', () => {
    const update = makeToolUpdate();
    const raw = {
      ...makeRaw({ claudeCode: { toolName: 'Bash' } }),
      rawOutput: 'hello from raw output',
    } as unknown as SessionUpdate;

    expect(enrichClaudeUpdate(update, raw)).toMatchObject({
      kind: 'tool_update',
      outputText: 'hello from raw output',
    });
  });

  it('does not overwrite standard outputText with Claude rawOutput', () => {
    const update = makeToolUpdate({ outputText: 'standard output' });
    const raw = {
      ...makeRaw({ claudeCode: { toolName: 'Bash' } }),
      rawOutput: 'raw output',
    } as unknown as SessionUpdate;

    expect(enrichClaudeUpdate(update, raw)).toBe(update);
  });

  it('removes a description echoed by Claude command metadata', () => {
    const command = 'git rev-parse --abbrev-ref HEAD';
    const description = 'Get current branch name';
    const update = makeToolUpdate({
      title: command,
      toolKind: 'execute',
      status: null,
      inputSummary: description,
      outputText: description,
    });
    const raw = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      title: command,
      kind: 'execute',
      content: [{ type: 'content', content: { type: 'text', text: description } }],
      rawInput: { command, description },
    } as unknown as SessionUpdate;

    const result = enrichClaudeUpdate(update, raw);
    expect(result).toMatchObject({
      kind: 'tool_update',
      title: command,
      inputSummary: description,
    });
    expect(result).not.toHaveProperty('outputText');
  });

  it('preserves matching output outside Claude command metadata updates', () => {
    const description = 'Get current branch name';
    const update = makeToolUpdate({
      inputSummary: description,
      outputText: description,
    });
    const raw = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      title: null,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: description } }],
      rawInput: { description },
    } as unknown as SessionUpdate;

    expect(enrichClaudeUpdate(update, raw)).toBe(update);
  });

  it('preserves all other fields on tool_call when enriching', () => {
    const update = makeToolCall({ toolCallId: 'tc-99', title: 'Read file', toolKind: 'read' });
    const raw = makeRaw({ claudeCode: { parentToolUseId: 'parent-1' } });
    const result = enrichClaudeUpdate(update, raw);
    expect(result).toMatchObject({
      kind: 'tool_call',
      toolCallId: 'tc-99',
      title: 'Read file',
      toolKind: 'read',
    });
  });

  it('does not mutate the original update', () => {
    const update = makeToolCall();
    const raw = makeRaw({ claudeCode: { parentToolUseId: 'parent-42' } });
    enrichClaudeUpdate(update, raw);
    expect(update).toMatchObject({ kind: 'tool_call', parentToolCallId: null });
  });

  it('reclassifies Claude Agent tool calls as subagent events', () => {
    const update = makeToolCall({ title: 'Task', toolKind: 'think' });
    const raw = makeRaw({ claudeCode: { toolName: 'Agent' } });

    expect(enrichClaudeUpdate(update, raw)).toMatchObject({
      kind: 'subagent',
      toolCallId: 'tc-1',
      title: 'Task',
      status: 'in_progress',
      parentToolCallId: null,
    });
  });

  it('marks async-launched agents as running background subagents', () => {
    const update = makeToolUpdate({ title: null, status: 'completed' });
    const raw = makeRaw({
      claudeCode: {
        toolName: 'Agent',
        toolResponse: {
          isAsync: true,
          status: 'async_launched',
          agentId: 'agent-1',
          description: 'Find event parsing',
          outputFile: '/tmp/agent-1.output',
        },
      },
    });

    expect(enrichClaudeUpdate(update, raw)).toMatchObject({
      kind: 'subagent',
      agentId: 'agent-1',
      background: true,
      outputFile: '/tmp/agent-1.output',
      title: 'Find event parsing',
      status: 'in_progress',
    });
  });

  it('reclassifies task-notification user chunks as subagent updates', () => {
    const update: NormalizedEvent = {
      kind: 'message',
      role: 'user',
      messageId: 'u1',
      text: [
        '<task-notification>',
        '<task-id>agent-1</task-id>',
        '<tool-use-id>toolu_123</tool-use-id>',
        '<output-file>/tmp/agent-1.output</output-file>',
        '<status>completed</status>',
        '<summary>Agent "Find event parsing" finished</summary>',
        '</task-notification>',
      ].join('\n'),
    };

    expect(enrichClaudeUpdate(update, makeRaw())).toEqual({
      kind: 'subagent_update',
      agentId: 'agent-1',
      toolCallId: 'toolu_123',
      status: 'completed',
      summary: 'Agent "Find event parsing" finished',
      outputFile: '/tmp/agent-1.output',
    });
  });

  it('ignores local command pseudo-user chunks', () => {
    const update: NormalizedEvent = {
      kind: 'message',
      role: 'user',
      messageId: 'u1',
      text: '<command-name>/model</command-name>',
    };

    expect(enrichClaudeUpdate(update, makeRaw())).toEqual({ kind: 'ignored' });
  });
});

describe('SendMessage resumes', () => {
  const AGENT = 'a0000000000000abc';

  function sendMessageResult(payload: Record<string, unknown>, meta?: unknown): SessionUpdate {
    return {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'toolu_send',
      status: 'completed',
      rawOutput: [{ type: 'text', text: JSON.stringify(payload) }],
      _meta: { claudeCode: { toolName: 'SendMessage', ...(meta ? { toolResponse: meta } : {}) } },
    } as unknown as SessionUpdate;
  }

  it('tags a SendMessage that resumed a finished agent (replayed text result)', () => {
    const raw = sendMessageResult({
      success: true,
      message: `Resuming agent ${AGENT.slice(0, 7)}`,
      resumedAgentId: AGENT,
    });
    expect(enrichClaudeUpdate(makeToolUpdate({ toolCallId: 'toolu_send' }), raw)).toMatchObject({
      kind: 'tool_update',
      toolCallId: 'toolu_send',
      resumesAgentId: AGENT,
    });
  });

  it('reads the resumed agent from the live tool response', () => {
    const raw = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'toolu_send',
      status: 'completed',
      _meta: {
        claudeCode: {
          toolName: 'SendMessage',
          toolResponse: { success: true, message: 'Resuming agent a000000', resumedAgentId: AGENT },
        },
      },
    } as unknown as SessionUpdate;
    expect(enrichClaudeUpdate(makeToolUpdate({ toolCallId: 'toolu_send' }), raw)).toMatchObject({
      resumesAgentId: AGENT,
    });
  });

  it('does not tag a message queued to a still-running agent or a failed send', () => {
    const queued = sendMessageResult({
      success: true,
      message: `Message queued for delivery to ${AGENT} at its next tool round.`,
      pin: { id: AGENT, name: AGENT, ref: '000000' },
    });
    const failed = sendMessageResult({ success: false, resumedAgentId: AGENT });
    for (const raw of [queued, failed]) {
      expect(
        enrichClaudeUpdate(makeToolUpdate({ toolCallId: 'toolu_send' }), raw)
      ).not.toHaveProperty('resumesAgentId');
    }
  });

  it('closes the launch row when the completion carries the resuming SendMessage id', () => {
    const p = new AcpTranscriptParser({
      conversationId: 'claude-resume',
      enrich: enrichClaudeUpdate,
    });
    p.push(
      {
        sessionUpdate: 'user_message_chunk',
        messageId: 'u1',
        content: { type: 'text', text: 'başlat' },
      } as unknown as SessionUpdate,
      100
    );
    p.push(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'toolu_agent',
        title: 'Agent',
        kind: 'think',
        status: 'pending',
        rawInput: { description: 'lane', prompt: 'iş', run_in_background: true },
        _meta: { claudeCode: { toolName: 'Agent' } },
      } as unknown as SessionUpdate,
      110
    );
    p.push(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'toolu_agent',
        status: 'completed',
        rawOutput: [
          {
            type: 'text',
            text: `Async agent launched successfully.\nagentId: ${AGENT}\noutput_file: /tmp/x/tasks/${AGENT}.output`,
          },
        ],
        _meta: { claudeCode: { toolName: 'Agent' } },
      } as unknown as SessionUpdate,
      120
    );
    p.endTurn(130);
    p.push(
      {
        sessionUpdate: 'user_message_chunk',
        messageId: 'u2',
        content: { type: 'text', text: 'devam' },
      } as unknown as SessionUpdate,
      200
    );
    p.push(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'toolu_send',
        title: 'SendMessage',
        kind: 'other',
        status: 'pending',
        rawInput: { to: AGENT, message: 'düzelt' },
        _meta: { claudeCode: { toolName: 'SendMessage' } },
      } as unknown as SessionUpdate,
      210
    );
    p.push(
      sendMessageResult({
        success: true,
        message: 'Resuming agent a000000',
        resumedAgentId: AGENT,
      }),
      220
    );
    p.endTurn(230);
    expect(p.agents[0]).toMatchObject({ toolCallId: 'toolu_agent', status: 'running' });
    p.push(
      {
        sessionUpdate: 'user_message_chunk',
        messageId: 'u3',
        content: {
          type: 'text',
          text: `<task-notification>\n<task-id>${AGENT}</task-id>\n<tool-use-id>toolu_send</tool-use-id>\n<status>completed</status>\n<summary>bitti</summary>\n</task-notification>`,
        },
      } as unknown as SessionUpdate,
      300
    );
    const rows = p.history.flatMap((turn) =>
      turn.items.filter((item) => item.kind === 'spawn-subagent-tool-call')
    );
    expect(rows.map((row) => [row.toolCallId, row.status])).toEqual([['toolu_agent', 'done']]);
    expect(p.agents[0]).toMatchObject({ toolCallId: 'toolu_agent', status: 'completed' });
  });
});

describe('parseTaskNotification', () => {
  it('accepts a notification wrapped in a system reminder and without a tool use id', () => {
    expect(
      parseTaskNotification(
        [
          '<system-reminder>',
          '[SYSTEM NOTIFICATION - NOT USER INPUT]',
          '<task-notification>',
          '<task-id>agent-2</task-id>',
          '<status>completed</status>',
          '<summary>Agent "Lane" finished</summary>',
          '</task-notification>',
          '</system-reminder>',
        ].join('\n')
      )
    ).toEqual({ taskId: 'agent-2', status: 'completed', summary: 'Agent "Lane" finished' });
  });

  it('treats a killed task as settled instead of still running', () => {
    expect(
      parseTaskNotification(
        [
          '<task-notification>',
          '<task-id>agent-3</task-id>',
          '<tool-use-id>toolu_9</tool-use-id>',
          '<status>killed</status>',
          '</task-notification>',
        ].join('\n')
      )
    ).toEqual({ taskId: 'agent-3', toolUseId: 'toolu_9', status: 'failed' });
  });

  it('ignores a user message that merely quotes the tag', () => {
    expect(
      parseTaskNotification('Bak şu etikete: <task-notification><task-id>x</task-id>')
    ).toBeNull();
  });

  it('extracts the stable notification fields without parsing the result body', () => {
    expect(
      parseTaskNotification(
        [
          '<task-notification>',
          '<task-id>agent-1</task-id>',
          '<tool-use-id>toolu_123</tool-use-id>',
          '<output-file>/tmp/agent-1.output</output-file>',
          '<status>completed</status>',
          '<summary>Background command "Search & report" completed</summary>',
          '<result>May contain <xml-like> text and markdown.</result>',
          '</task-notification>',
        ].join('\n')
      )
    ).toEqual({
      taskId: 'agent-1',
      toolUseId: 'toolu_123',
      outputFile: '/tmp/agent-1.output',
      status: 'completed',
      summary: 'Background command "Search & report" completed',
    });
  });
});

// ── keepAwake ─────────────────────────────────────────────────────────────────

describe('enrichClaudeUpdate keepAwake', () => {
  function rawTool(toolName: string, rawInput: Record<string, unknown>): SessionUpdate {
    return { ...makeRaw({ claudeCode: { toolName } }), rawInput } as SessionUpdate;
  }

  it('keeps the session awake until a scheduled wakeup fires (plus grace)', () => {
    const result = enrichClaudeUpdate(
      makeToolCall(),
      rawTool('ScheduleWakeup', { delaySeconds: 1200, prompt: 'x', reason: 'y' })
    );
    expect(result).toMatchObject({ keepAwake: { ms: 1200_000 + 120_000 } });
  });

  it('clears the hold when the loop stops', () => {
    const result = enrichClaudeUpdate(makeToolUpdate(), rawTool('ScheduleWakeup', { stop: true }));
    expect(result).toMatchObject({ keepAwake: { ms: 0 } });
  });

  it('keeps a session with an in-session cron awake indefinitely', () => {
    const result = enrichClaudeUpdate(
      makeToolCall(),
      rawTool('CronCreate', { cron: '*/5 * * * *' })
    );
    expect(result).toMatchObject({ keepAwake: { ms: null } });
  });

  it('adds nothing for ordinary tools', () => {
    const event = makeToolCall();
    expect(enrichClaudeUpdate(event, rawTool('Bash', { command: 'ls' }))).toBe(event);
  });
});
