import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { buildGlmSpawn } from '../glm/index';
import { buildClaudeSpawnEnv, CLAUDE_DEFAULT_CONTEXT_WINDOW } from './index';

/**
 * Upstream `@agentclientprotocol/claude-agent-acp` yalnızca model adında/açıklamasında açıkça
 * `1m` geçtiğinde 1M bağlam penceresi döndürüyor; aksi halde ilk tur bitip `result.modelUsage`
 * gelene kadar `200000` (200K) bildiriyor. Bu yüzden yeni Claude görevlerinde ilk tur sırasında
 * bağlam dolmuş gibi görünüyordu.
 *
 * Orkestra yaması:
 * 1. `buildClaudeSpawnEnv` yalnızca Claude oturumları için
 *    `ORKESTRA_CLAUDE_DEFAULT_CONTEXT_WINDOW=1000000` geçirir (GLM / Z.ai 200K kalır).
 * 2. `inferContextWindowFromModel` modern 1M Claude modellerini (`5.x`, `4.6+`) doğrudan 1M,
 *    eski 200K modelleri (`haiku-4-5`, `claude-3-*`, `glm-*`) ise 200K olarak tanır.
 */
describe('claude-agent-acp 1M default context window patch', () => {
  const require = createRequire(import.meta.url);
  const source = readFileSync(
    require.resolve('@agentclientprotocol/claude-agent-acp/dist/acp-agent.js'),
    'utf8'
  );

  function extractFunction<T extends (...args: never[]) => unknown>(fnName: string): T {
    const start = source.indexOf(`function ${fnName}(`);
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let bodyStart = -1;
    for (let i = start; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '{') {
        if (bodyStart === -1) bodyStart = i;
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0 && bodyStart !== -1) {
          const snippet = source.slice(start, i + 1);
          return runInNewContext(`(() => { ${snippet}; return ${fnName}; })()`) as T;
        }
      }
    }
    throw new Error(`Could not extract ${fnName}`);
  }

  it('passes ORKESTRA_CLAUDE_DEFAULT_CONTEXT_WINDOW=1000000 for Claude but not GLM', () => {
    const claudeEnv = buildClaudeSpawnEnv('/usr/local/bin/claude', {}, {});
    expect(claudeEnv.ORKESTRA_CLAUDE_DEFAULT_CONTEXT_WINDOW).toBe(
      String(CLAUDE_DEFAULT_CONTEXT_WINDOW)
    );
    expect(claudeEnv.ORKESTRA_CLAUDE_DEFAULT_CONTEXT_WINDOW).toBe('1000000');

    const overridden = buildClaudeSpawnEnv(
      '/usr/local/bin/claude',
      { ORKESTRA_CLAUDE_DEFAULT_CONTEXT_WINDOW: '200000' },
      {}
    );
    expect(overridden.ORKESTRA_CLAUDE_DEFAULT_CONTEXT_WINDOW).toBeUndefined();

    const glmSpawn = buildGlmSpawn({
      cli: '/usr/local/bin/claude',
      env: { ZAI_API_KEY: 'test-key' },
    } as never);
    expect(
      (glmSpawn.env as Record<string, string | undefined>).ORKESTRA_CLAUDE_DEFAULT_CONTEXT_WINDOW
    ).toBeUndefined();
  });

  it('resolves DEFAULT_CONTEXT_WINDOW from ORKESTRA_CLAUDE_DEFAULT_CONTEXT_WINDOW with 200k fallback', () => {
    expect(source).toContain(
      'const DEFAULT_CONTEXT_WINDOW = resolveDefaultContextWindow(process.env.ORKESTRA_CLAUDE_DEFAULT_CONTEXT_WINDOW);'
    );
    const resolveDefault = extractFunction<(raw?: string) => number>('resolveDefaultContextWindow');
    expect(resolveDefault('1000000')).toBe(1_000_000);
    expect(resolveDefault(undefined)).toBe(200_000);
    expect(resolveDefault('')).toBe(200_000);
    expect(resolveDefault('invalid')).toBe(200_000);
    expect(resolveDefault('0')).toBe(200_000);
  });

  it('infers 1M for modern Claude models and 200K for legacy/GLM models before turn 1 finishes', () => {
    const infer = extractFunction<(...texts: Array<string | null | undefined>) => number | null>(
      'inferContextWindowFromModel'
    );

    // Modern native-1M Claude models (without explicit "1m" token)
    expect(infer('claude-opus-5-6')).toBe(1_000_000);
    expect(infer('claude-opus-5-5')).toBe(1_000_000);
    expect(infer('claude-sonnet-5-5')).toBe(1_000_000);
    expect(infer('claude-haiku-5-5')).toBe(1_000_000);
    expect(infer('claude-fable-5-2')).toBe(1_000_000);
    expect(infer('claude-mythos-5-2')).toBe(1_000_000);
    expect(infer('claude-opus-5')).toBe(1_000_000);
    expect(infer('claude-opus-4-8')).toBe(1_000_000);
    expect(infer('claude-opus-4-7-20260401')).toBe(1_000_000);
    expect(infer('claude-opus-4-6')).toBe(1_000_000);
    expect(infer('claude-sonnet-4-6')).toBe(1_000_000);
    expect(infer('default', undefined, 'Default (recommended)', 'Opus 5.5')).toBe(1_000_000);
    expect(infer('claude-opus-5-6', undefined, 'Opus 5.6', 'Yeni nesil Opus modeli')).toBe(
      1_000_000
    );

    // Explicit 1M / 200K overrides always win
    expect(infer('claude-opus-4-5[1m]')).toBe(1_000_000);
    expect(infer('claude-opus-5-6 (200k)')).toBe(200_000);

    // Legacy 200K Claude and GLM models
    expect(infer('claude-haiku-4-5')).toBe(200_000);
    expect(infer('claude-haiku-4-5-20251001')).toBe(200_000);
    expect(infer('claude-sonnet-4-5-20250929')).toBe(200_000);
    expect(infer('claude-opus-4-1-20250805')).toBe(200_000);
    expect(infer('claude-opus-4-20250514')).toBe(200_000);
    expect(infer('claude-3-7-sonnet-20250219')).toBe(200_000);
    expect(infer('glm-5.3')).toBe(200_000);
    expect(infer('glm-5.3-flash')).toBe(200_000);

    // Opaque aliases fall through to DEFAULT_CONTEXT_WINDOW (1M for Claude via env, 200K for GLM)
    expect(infer('default')).toBeNull();
    expect(infer('opus')).toBeNull();
    expect(infer('sonnet')).toBeNull();
  });
});
