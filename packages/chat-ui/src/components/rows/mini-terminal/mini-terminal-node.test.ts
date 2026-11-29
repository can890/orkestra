import { describe, expect, it } from 'vitest';
import type { ToolNode } from '@/model';
import { isMiniTerminalNode, miniTerminalOfNode } from './mini-terminal-node';

describe('miniTerminalOfNode', () => {
  it('returns ChatMiniTerminal for completed open_mini_terminal calls', () => {
    const node: ToolNode = {
      kind: 'mcp-tool-call',
      id: 'turn-1:tool-1',
      seq: 1,
      toolCallId: 'tool-1',
      title: 'mcp__orkestra-extras__open_mini_terminal',
      server: 'orkestra-extras',
      tool: 'open_mini_terminal',
      status: 'done',
      miniTerminal: {
        title: 'Git Durumu',
        command: 'git status -sb',
        cwd: 'apps/orkestra-desktop',
      },
    };
    expect(isMiniTerminalNode(node)).toBe(true);
    expect(miniTerminalOfNode(node)).toEqual({
      kind: 'mini-terminal',
      id: 'turn-1:tool-1',
      title: 'Git Durumu',
      command: 'git status -sb',
      cwd: 'apps/orkestra-desktop',
    });
  });

  it('returns undefined while running or when miniTerminal payload is absent', () => {
    const runningNode: ToolNode = {
      kind: 'unknown-tool-call',
      id: 'turn-1:tool-2',
      seq: 2,
      toolCallId: 'tool-2',
      title: 'open_mini_terminal',
      name: 'open_mini_terminal',
      toolKind: null,
      status: 'running',
      miniTerminal: { title: 'Test' },
    };
    expect(miniTerminalOfNode(runningNode)).toBeUndefined();

    const agyWrappedNode: ToolNode = {
      kind: 'unknown-tool-call',
      id: 'turn-1:tool-3',
      seq: 3,
      toolCallId: 'tool-3',
      title: 'call_mcp_tool',
      name: 'call_mcp_tool',
      toolKind: null,
      status: 'done',
      miniTerminal: { title: 'Hızlı Test', command: 'date' },
    };
    expect(miniTerminalOfNode(agyWrappedNode)).toEqual({
      kind: 'mini-terminal',
      id: 'turn-1:tool-3',
      title: 'Hızlı Test',
      command: 'date',
    });
  });
});
