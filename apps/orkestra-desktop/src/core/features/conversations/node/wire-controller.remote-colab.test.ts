import { hostRef, LOCAL_HOST_REF } from '@orkestra/core/primitives/host/api';
import { describe, expect, it, vi } from 'vitest';
import { remoteColabPolicyFor } from './wire-controller';

describe('remoteColabPolicyFor', () => {
  const huawei = hostRef('remote', 'huawei-ssh');

  it('asks for the Colab rule only for conversations on SSH machines', () => {
    const remoteColabPolicy = vi.fn((providerId: string, text: string) =>
      text.startsWith('/') ? undefined : `RULE for ${providerId}`
    );
    const options = { remoteColabPolicy };

    expect(remoteColabPolicyFor(options, { host: huawei, providerId: 'codex' }, 'Run tests')).toBe(
      'RULE for codex'
    );
    expect(remoteColabPolicy).toHaveBeenCalledWith('codex', 'Run tests');

    // Yerel sohbetlerde kuralı oturum kendisi ekler.
    expect(remoteColabPolicyFor(options, { host: LOCAL_HOST_REF, providerId: 'codex' }, 'x')).toBe(
      undefined
    );
    expect(remoteColabPolicyFor(options, { host: huawei, providerId: null }, 'x')).toBeUndefined();
    expect(remoteColabPolicyFor(options, { host: huawei, providerId: 'claude' }, '/compact')).toBe(
      undefined
    );
    expect(remoteColabPolicy).toHaveBeenCalledTimes(2);
  });

  it('does nothing when no policy source is configured', () => {
    expect(remoteColabPolicyFor({}, { host: huawei, providerId: 'codex' }, 'x')).toBeUndefined();
  });
});
