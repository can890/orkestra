import { describe, expect, it } from 'vitest';
import { isShellCommand, parseProcessCommands, quietRoots } from './quiet-agent-probe';

// macOS `ps -A -o pid=,ppid=,comm=` biçimi: komut tam yol ve boşluk içerebilir.
const SAMPLE = `
    1     0 /sbin/launchd
 2707   183 /Applications/Sovra.app/Contents/Frameworks/Sovra Helper.app/Contents/MacOS/Sovra Helper
 3434  2707 /Users/selim/.local/bin/claude
 4241  3434 /Users/selim/.local/bin/codebase-memory-mcp
 4243  3434 /Applications/Sovra.app/Contents/Frameworks/Sovra Helper.app/Contents/MacOS/Sovra Helper
 4341  4243 uv
 4364  4341 python
 9806  3434 /bin/zsh
 9807  9806 sleep
 2710   183 /Applications/Sovra.app/Contents/Frameworks/Sovra Helper.app/Contents/MacOS/Sovra Helper
15096  2710 /Users/selim/.local/bin/agy
15100 15096 /Applications/Sovra.app/Contents/MacOS/Sovra
15114 15096 node
`;

describe('quiet agent probe', () => {
  it('parses commands that contain spaces', () => {
    const rows = parseProcessCommands(SAMPLE);
    expect(rows.find((row) => row.pid === 2707)?.command).toBe(
      '/Applications/Sovra.app/Contents/Frameworks/Sovra Helper.app/Contents/MacOS/Sovra Helper'
    );
    expect(rows.find((row) => row.pid === 4341)).toEqual({ pid: 4341, ppid: 4243, command: 'uv' });
  });

  it('recognises shells by basename, including login shells', () => {
    expect(isShellCommand('/bin/zsh')).toBe(true);
    expect(isShellCommand('-zsh')).toBe(true);
    expect(isShellCommand('bash')).toBe(true);
    expect(isShellCommand('/usr/bin/python3')).toBe(false);
    expect(isShellCommand('/Applications/Sovra.app/Contents/MacOS/Sovra')).toBe(false);
  });

  it('marks an agent with a lingering shell as not quiet', () => {
    const quiet = quietRoots(parseProcessCommands(SAMPLE), [2707, 2710]);
    // 2707'nin altında arka planda süren bir zsh var; 2710'un altında yalnızca MCP sunucuları.
    expect([...quiet]).toEqual([2710]);
  });

  it('never reports a process that is not running as quiet', () => {
    expect([...quietRoots(parseProcessCommands(SAMPLE), [99999])]).toEqual([]);
  });
});
