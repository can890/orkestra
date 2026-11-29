import { describe, expect, it } from 'vitest';
import {
  appendTerminalChunk,
  createAnsiLineBuffer,
  parseComposerBangCommand,
  snapshotLines,
} from './chat-mini-terminal-controller';

describe('ANSI line buffer', () => {
  it('strips ANSI CSI/OSC sequences and preserves readable lines', () => {
    const buf = createAnsiLineBuffer();
    appendTerminalChunk(buf, '\u001b]0;zsh\u0007\u001b[32mhello\u001b[0m world\r\nsecond line\r\n');
    expect(snapshotLines(buf)).toEqual(['hello world', 'second line']);
  });

  it('handles carriage return progress overwrites and backspaces', () => {
    const buf = createAnsiLineBuffer();
    appendTerminalChunk(buf, 'downloading 10%\rdownloading 100%\r\nabc\bd\r\n');
    expect(snapshotLines(buf)).toEqual(['downloading 100%', 'abd']);
  });
});

describe('parseComposerBangCommand', () => {
  it('parses Claude-style ! shell commands', () => {
    expect(parseComposerBangCommand('!git status -sb')).toEqual({
      openOnly: false,
      command: 'git status -sb',
    });
    expect(parseComposerBangCommand('!  ls -la ')).toEqual({
      openOnly: false,
      command: 'ls -la',
    });
    expect(parseComposerBangCommand('!')).toEqual({ openOnly: true });
  });

  it('ignores normal messages and double exclamation marks', () => {
    expect(parseComposerBangCommand('Merhaba!')).toBeNull();
    expect(parseComposerBangCommand('!!dikkat et')).toBeNull();
    expect(parseComposerBangCommand('')).toBeNull();
  });
});
