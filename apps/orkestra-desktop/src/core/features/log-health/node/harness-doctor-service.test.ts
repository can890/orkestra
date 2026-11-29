import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runHarnessDoctor } from './harness-doctor-service';

describe('runHarnessDoctor', () => {
  it('inspects CLIs, broken MCP binaries, rule bloat, hooks, and disk space without exposing secrets', async () => {
    const home = mkdtempSync(join(tmpdir(), 'orkestra-doctor-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'kural '.repeat(5000), 'utf8');
      writeFileSync(
        join(home, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            brokenOne: { command: 'definitely-missing-mcp-bin-xyz', env: { SECRET_KEY: 'super-secret' } },
          },
        }),
        'utf8'
      );

      const report = await runHarnessDoctor({
        homeDirectory: home,
        env: { PATH: '/usr/bin:/bin' },
        probeBinaryVersion: async (bin) => (bin === 'claude' ? '2.1.332' : null),
        hooksState: () => ({
          status: 'ok',
          paused: false,
          hookCount: 1,
          guardCount: 2,
          postEditCount: 1,
        }),
        freeDiskBytes: () => 20 * 1024 * 1024 * 1024,
      });

      expect(report.checks.some((c) => c.id === 'agent:claude' && c.status === 'ok')).toBe(true);
      expect(report.checks.some((c) => c.id === 'mcp:broken-binaries' && c.status === 'error')).toBe(
        true
      );
      expect(report.checks.some((c) => c.id === 'rules:size' && c.status === 'warn')).toBe(true);
      expect(report.checks.some((c) => c.id === 'hooks:integrity' && c.status === 'ok')).toBe(true);
      expect(JSON.stringify(report)).not.toContain('super-secret');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
