import './test-home';
import { describe, expect, it } from 'vitest';
import { resolveTelegramSender } from './notify';

describe('resolveTelegramSender', () => {
  it('runs the sender directly on Huawei and over SSH elsewhere', () => {
    expect(resolveTelegramSender({}, () => true)).toEqual({
      command: '/usr/local/bin/sovra-bildir',
      args: [],
    });
    const viaSsh = resolveTelegramSender({}, () => false);
    expect(viaSsh?.command).toBe('ssh');
    expect(viaSsh?.args).toContain('huawei');
    expect(resolveTelegramSender({ SOVRA_COLAB_TELEGRAM: '0' }, () => true)).toBeNull();
  });
});
