import { describe, expect, it } from 'vitest';
import {
  extractMiniTerminalInput,
  isMiniTerminalMcpCall,
  isMiniTerminalRawInput,
  isMiniTerminalToolName,
  MINI_TERMINAL_MAX_TITLE_LENGTH,
  validateMiniTerminalInput,
} from './mini-terminal';

describe('validateMiniTerminalInput', () => {
  it('accepts valid title with optional command, cwd, and description', () => {
    expect(
      validateMiniTerminalInput({
        title: '  Git Durumu  ',
        command: '  git status -sb  ',
        cwd: 'apps/orkestra-desktop',
        description: 'Çalışma ağacını gösterir',
      })
    ).toEqual({
      success: true,
      data: {
        title: 'Git Durumu',
        command: 'git status -sb',
        cwd: 'apps/orkestra-desktop',
        description: 'Çalışma ağacını gösterir',
      },
    });
  });

  it('allows title-only blank mini terminal prompt', () => {
    expect(validateMiniTerminalInput({ title: 'Hızlı Kabuk' })).toEqual({
      success: true,
      data: { title: 'Hızlı Kabuk' },
    });
  });

  it('rejects empty or oversized titles and invalid field types', () => {
    expect(validateMiniTerminalInput({ title: '   ' }).success).toBe(false);
    expect(
      validateMiniTerminalInput({ title: 'a'.repeat(MINI_TERMINAL_MAX_TITLE_LENGTH + 1) }).success
    ).toBe(false);
    expect(validateMiniTerminalInput({ title: 'Test', command: 123 }).success).toBe(false);
    expect(validateMiniTerminalInput(null).success).toBe(false);
  });
});

describe('isMiniTerminalToolName & isMiniTerminalMcpCall', () => {
  it('matches prefixed and bare tool names accurately', () => {
    expect(isMiniTerminalToolName('mcp__orkestra-extras__open_mini_terminal')).toBe(true);
    expect(isMiniTerminalToolName('mcp.orkestra-extras.open_mini_terminal')).toBe(true);
    expect(isMiniTerminalToolName('open_mini_terminal')).toBe(true);
    expect(isMiniTerminalToolName('other_tool')).toBe(false);
    expect(isMiniTerminalMcpCall({ server: 'orkestra-extras', tool: 'open_mini_terminal' })).toBe(
      true
    );
    expect(isMiniTerminalMcpCall({ server: 'other', tool: 'open_mini_terminal' })).toBe(false);
  });

  it('unwraps nested MCP arguments from rawInput including Antigravity call_mcp_tool format', () => {
    expect(
      extractMiniTerminalInput({
        server: 'orkestra-extras',
        tool: 'open_mini_terminal',
        arguments: { title: 'Testler', command: 'pnpm test' },
      })
    ).toEqual({ title: 'Testler', command: 'pnpm test' });

    const agyRaw = {
      ServerName: 'orkestra-extras',
      ToolName: 'open_mini_terminal',
      Arguments: { title: 'Hızlı Sistem Testi', command: 'date && pwd' },
    };
    expect(isMiniTerminalRawInput(agyRaw)).toBe(true);
    expect(extractMiniTerminalInput(agyRaw)).toEqual({
      title: 'Hızlı Sistem Testi',
      command: 'date && pwd',
    });
  });
});
