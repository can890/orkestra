import { describe, expect, it } from 'vitest';
import {
  evaluateGuardRules,
  formatPostEditFeedbackPrompt,
  GUARD_RULE_PRESETS,
  type GuardRule,
} from './active-hooks';

describe('active-hooks guard evaluator', () => {
  const rules: GuardRule[] = GUARD_RULE_PRESETS.map((preset, i) => ({
    ...preset,
    id: `preset-${i}`,
  }));

  it('blocks dangerous commands and secret file paths across providers', () => {
    const rmHit = evaluateGuardRules(rules, {
      command: 'rm -rf /tmp/something && echo ok',
    });
    expect(rmHit.matched).toBe(true);
    if (rmHit.matched) expect(rmHit.action).toBe('deny');

    const envHit = evaluateGuardRules(rules, {
      paths: ['/Users/selim/app/.env.production'],
    });
    expect(envHit.matched).toBe(true);
    if (envHit.matched) expect(envHit.action).toBe('deny');

    const safe = evaluateGuardRules(rules, {
      command: 'pnpm run typecheck',
      paths: ['/Users/selim/app/src/index.ts'],
    });
    expect(safe.matched).toBe(false);
  });

  it('respects paused state and project scoping', () => {
    const scoped: GuardRule[] = [
      {
        id: 'p1',
        name: 'Sadece proje A',
        enabled: true,
        target: 'command',
        pattern: 'deploy',
        action: 'deny',
        reason: 'Proje A deploy kilitli',
        projectIds: ['proj-a'],
      },
    ];
    expect(evaluateGuardRules(scoped, { projectId: 'proj-b', command: 'deploy' }).matched).toBe(false);
    expect(evaluateGuardRules(scoped, { projectId: 'proj-a', command: 'deploy' }).matched).toBe(true);
    expect(
      evaluateGuardRules(scoped, { projectId: 'proj-a', command: 'deploy' }, { paused: true }).matched
    ).toBe(false);
  });

  it('formats concise feedback prompt from post-edit check failures', () => {
    const text = formatPostEditFeedbackPrompt([
      {
        checkId: 'c1',
        checkName: 'Tip kontrolü',
        command: 'pnpm run typecheck',
        exitCode: 2,
        output: 'src/a.ts(10,2): error TS2322',
        autoFeedbackToAgent: true,
        maxAutoRetries: 2,
      },
    ]);
    expect(text).toContain('Tip kontrolü');
    expect(text).toContain('error TS2322');
  });
});
