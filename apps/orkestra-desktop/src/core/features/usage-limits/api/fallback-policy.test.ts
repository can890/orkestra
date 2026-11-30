import { describe, expect, it } from 'vitest';
import {
  isRateLimitOrOverloadError,
  pickNextFallbackModel,
  type ModelFallbackEntry,
} from './fallback-policy';

describe('fallback-policy', () => {
  it('detects rate-limit, quota, and overload errors in English and Turkish', () => {
    expect(isRateLimitOrOverloadError('HTTP 429 Too Many Requests')).toBe(true);
    expect(isRateLimitOrOverloadError('HTTP 529 overloaded')).toBe(true);
    expect(isRateLimitOrOverloadError('gRPC RESOURCE_EXHAUSTED')).toBe(true);
    expect(isRateLimitOrOverloadError('Your usage limit has been reached')).toBe(true);
    expect(isRateLimitOrOverloadError('Model is currently overloaded')).toBe(true);
    expect(isRateLimitOrOverloadError('Kullanım kotanız doldu')).toBe(true);
    expect(isRateLimitOrOverloadError('SyntaxError: unexpected token')).toBe(false);
  });

  it('picks the next untried fallback entry skipping current model', () => {
    const chain: ModelFallbackEntry[] = [
      { providerId: 'claude', modelId: 'claude-opus-5-6' },
      { providerId: 'claude', modelId: 'claude-sonnet-5-5' },
      { providerId: 'codex', modelId: 'gpt-6.1-sol' },
    ];

    const first = pickNextFallbackModel(chain, 'claude', 'claude-opus-5-6');
    expect(first).toEqual({ providerId: 'claude', modelId: 'claude-sonnet-5-5' });

    const second = pickNextFallbackModel(
      chain,
      'claude',
      'claude-opus-5-6',
      new Set(['claude::claude-sonnet-5-5'])
    );
    expect(second).toEqual({ providerId: 'codex', modelId: 'gpt-6.1-sol' });
  });
});
