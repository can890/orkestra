import { validateMiniTerminalInput } from '@orkestra/core/runtimes/acp/api/client';
import type { ToolNode } from '@/model';

/** Unit payload for an interactive inline mini-terminal card in the chat transcript. */
export type ChatMiniTerminal = {
  kind: 'mini-terminal';
  id: string;
  title: string;
  command?: string;
  cwd?: string;
  description?: string;
};

/**
 * Extracts a validated `ChatMiniTerminal` unit payload from an `open_mini_terminal` tool call.
 */
export function miniTerminalOfNode(node: ToolNode): ChatMiniTerminal | undefined {
  if (node.kind === 'tool-group' || node.status !== 'done') return undefined;
  if (!node.miniTerminal) return undefined;
  // `node.miniTerminal` is attached by the reducer ONLY for validated `open_mini_terminal` calls
  // (including Antigravity's `call_mcp_tool` wrapper whose outer title may not include the inner tool name).
  const checked = validateMiniTerminalInput(node.miniTerminal);
  if (!checked.success) return undefined;
  const { title, command, cwd, description } = checked.data;
  return {
    kind: 'mini-terminal',
    id: node.id,
    title,
    ...(command !== undefined ? { command } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

export function isMiniTerminalNode(node: ToolNode): boolean {
  return miniTerminalOfNode(node) !== undefined;
}
