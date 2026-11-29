import { describe, expect, it } from 'vitest';
import {
  decideResetCreditPrompt,
  evaluateProviderCapacities,
  evaluateUsageCapacity,
  evaluateUsageExhaustion,
  windowAppliesToModel,
} from './usage-capacity';
import type { ProviderUsage } from './usage-limits';

const NOW = Date.parse('2026-10-06T12:00:00Z');
const MIN = 60_000;

function usage(
  windows: Array<[number, number | null]>,
  measuredAgoMs = 0,
  overrides: Partial<ProviderUsage> = {}
): ProviderUsage {
  return {
    providerId: 'claude',
    status: 'available',
    windows: windows.map(([usedPercent, resetInMs], index) => ({
      label: `w${index}`,
      usedPercent,
      ...(resetInMs === null ? {} : { resetsAt: new Date(NOW + resetInMs).toISOString() }),
    })),
    balances: [],
    source: 'test',
    measuredAt: new Date(NOW - measuredAgoMs).toISOString(),
    fetchedAt: NOW,
    ...overrides,
  };
}

describe('evaluateUsageCapacity', () => {
  it('is unknown without data or windows', () => {
    expect(evaluateUsageCapacity(null, NOW).status).toBe('unknown');
    expect(evaluateUsageCapacity(usage([]), NOW).status).toBe('unknown');
  });

  it('uses the fullest window as the binding one', () => {
    const capacity = evaluateUsageCapacity(
      usage([
        [12, 60 * MIN],
        [92, 3 * 24 * 60 * MIN],
      ]),
      NOW
    );
    expect(capacity.status).toBe('saturated');
    expect(capacity.window?.label).toBe('w1');
  });

  it('grades fresh readings as ok or tight', () => {
    expect(evaluateUsageCapacity(usage([[40, 60 * MIN]]), NOW).status).toBe('ok');
    expect(evaluateUsageCapacity(usage([[75, 60 * MIN]]), NOW).status).toBe('tight');
    expect(evaluateUsageCapacity(usage([[89.9, null]]), NOW).status).toBe('tight');
    expect(evaluateUsageCapacity(usage([[90, null]]), NOW).status).toBe('saturated');
  });

  it('ignores windows that already reset', () => {
    expect(evaluateUsageCapacity(usage([[99, -MIN]]), NOW).status).toBe('unknown');
    expect(
      evaluateUsageCapacity(
        usage([
          [99, -MIN],
          [30, 60 * MIN],
        ]),
        NOW
      ).status
    ).toBe('ok');
  });

  it('trusts stale readings only as proof of saturation', () => {
    const old = 3 * 60 * MIN;
    expect(evaluateUsageCapacity(usage([[30, 24 * 60 * MIN]], old), NOW).status).toBe('unknown');
    const saturated = evaluateUsageCapacity(usage([[98, 24 * 60 * MIN]], old), NOW);
    expect(saturated).toMatchObject({ status: 'saturated', stale: true });
  });
});

describe('evaluateUsageExhaustion / windowAppliesToModel', () => {
  it('applies general windows to all models and model-scoped windows only to matching models', () => {
    expect(windowAppliesToModel('Haftalık kota', 'claude-opus-5-5')).toBe(true);
    expect(windowAppliesToModel('5 saatlik kota', null)).toBe(true);
    expect(windowAppliesToModel('Fable · haftalık', 'claude-opus-5-5')).toBe(false);
    expect(windowAppliesToModel('Fable · haftalık', 'Opus 5.5')).toBe(false);
    expect(windowAppliesToModel('Fable · haftalık', 'claude-fable-5-2')).toBe(true);
    expect(windowAppliesToModel('Sonnet · haftalık', 'Sonnet 5.5')).toBe(true);
    expect(windowAppliesToModel('Fable · haftalık', null)).toBe(false);
  });

  it('marks exhausted only at 100% on an applicable active window', () => {
    const claudeUsage: ProviderUsage = {
      ...usage([]),
      windows: [
        { label: 'Haftalık kota', usedPercent: 86, resetsAt: new Date(NOW + 60 * MIN).toISOString() },
        { label: 'Fable · haftalık', usedPercent: 91, resetsAt: new Date(NOW + 60 * MIN).toISOString() },
      ],
    };
    expect(evaluateUsageExhaustion(claudeUsage, NOW, 'claude-opus-5-5 Opus 5.5').exhausted).toBe(
      false
    );

    const fableFull: ProviderUsage = {
      ...claudeUsage,
      windows: [
        { label: 'Haftalık kota', usedPercent: 86, resetsAt: new Date(NOW + 60 * MIN).toISOString() },
        { label: 'Fable · haftalık', usedPercent: 100, resetsAt: new Date(NOW + 60 * MIN).toISOString() },
      ],
    };
    expect(evaluateUsageExhaustion(fableFull, NOW, 'claude-opus-5-5 Opus 5.5').exhausted).toBe(
      false
    );
    expect(evaluateUsageExhaustion(fableFull, NOW, 'claude-fable-5-2').exhausted).toBe(true);

    const weeklyFull: ProviderUsage = {
      ...claudeUsage,
      windows: [
        { label: 'Haftalık kota', usedPercent: 100, resetsAt: new Date(NOW + 60 * MIN).toISOString() },
      ],
    };
    expect(evaluateUsageExhaustion(weeklyFull, NOW, 'claude-opus-5-5').exhausted).toBe(true);
  });
});

describe('evaluateProviderCapacities', () => {
  it('evaluates each provider and tolerates a missing snapshot', () => {
    expect(evaluateProviderCapacities(null, NOW)).toEqual({});
    const result = evaluateProviderCapacities(
      {
        providers: [
          usage([[95, 60 * MIN]], 0, { providerId: 'kimi' }),
          usage([[10, 60 * MIN]], 0, { providerId: 'claude' }),
        ],
      },
      NOW
    );
    expect(result.kimi?.status).toBe('saturated');
    expect(result.kimi?.window?.resetsAt).toBe(new Date(NOW + 60 * MIN).toISOString());
    expect(result.claude?.status).toBe('ok');
    expect(result.codex).toBeUndefined();
  });
});

describe('decideResetCreditPrompt', () => {
  const activeCredits = {
    availableCount: 2,
    canRedeem: true,
    credits: [
      {
        id: 'later',
        expiresAt: new Date(NOW + 20 * 24 * 60 * MIN).toISOString(),
        status: 'available' as const,
      },
      {
        id: 'sooner',
        expiresAt: new Date(NOW + 5 * 24 * 60 * MIN).toISOString(),
        status: 'available' as const,
      },
    ],
  };

  it('stays hidden when no reset credits exist or usage is below threshold', () => {
    expect(decideResetCreditPrompt({ usage: usage([[85, 60 * MIN]]), now: NOW })).toEqual({
      show: false,
    });
    expect(
      decideResetCreditPrompt({
        usage: usage([[79, 60 * MIN]], 0, { providerId: 'codex', resetCredits: activeCredits }),
        now: NOW,
      })
    ).toEqual({ show: false });
  });

  it('suggests resetting when usage approaches threshold and picks the earliest-expiring credit', () => {
    const decision = decideResetCreditPrompt({
      usage: usage([[84, 60 * MIN]], 0, { providerId: 'codex', resetCredits: activeCredits }),
      now: NOW,
    });
    expect(decision).toMatchObject({
      show: true,
      reason: 'approaching',
      usedPercent: 84,
      availableCount: 2,
      nextCreditId: 'sooner',
      nextExpiresAt: new Date(NOW + 5 * 24 * 60 * MIN).toISOString(),
    });
  });

  it('suggests resetting on saturation or turn limit error, and ignores expired credits', () => {
    const saturated = decideResetCreditPrompt({
      usage: usage([[95, 60 * MIN]], 0, { providerId: 'codex', resetCredits: activeCredits }),
      now: NOW,
    });
    expect(saturated).toMatchObject({ show: true, reason: 'saturated' });

    const turnErr = decideResetCreditPrompt({
      usage: usage([[20, 60 * MIN]], 0, { providerId: 'codex', resetCredits: activeCredits }),
      limitErrorTurnId: 'turn-42',
      now: NOW,
    });
    expect(turnErr).toMatchObject({
      show: true,
      reason: 'turn-error',
      dismissKey: 'reset-credit:turn-error:turn-42',
    });

    const expiredOnly = decideResetCreditPrompt({
      usage: usage([[92, 60 * MIN]], 0, {
        providerId: 'codex',
        resetCredits: {
          availableCount: 1,
          canRedeem: true,
          credits: [
            {
              id: 'expired',
              expiresAt: new Date(NOW - MIN).toISOString(),
              status: 'available',
            },
          ],
        },
      }),
      now: NOW,
    });
    expect(expiredOnly).toEqual({ show: false });
  });
});
