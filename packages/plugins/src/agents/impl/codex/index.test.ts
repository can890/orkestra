import { describe, expect, it } from 'vitest';
import { plugin, provider } from './index';

const baseContext = {
  cli: 'codex',
  autoApprove: false,
  initialPrompt: undefined,
  sessionId: 'orkestra-session-id',
  providerSessionId: undefined,
  isResuming: false,
  model: '',
};

describe('codex provider', () => {
  it('registers GPT-6.3 Astra as the top selectable GPT model', () => {
    expect(plugin.capabilities.models.kind).toBe('selectable');
    if (plugin.capabilities.models.kind !== 'selectable') return;
    const modelIds = Object.keys(plugin.capabilities.models.modelOptions);
    expect(modelIds[0]).toBe('gpt-6.3-astra');
    expect(plugin.capabilities.models.modelOptions['gpt-6.3-astra']).toMatchObject({
      name: 'GPT-6.3 Astra',
      modelFeatures: { intelligence: 5, speed: 4 },
    });
  });

  it('passes unquoted config overrides when auto-approve is enabled', () => {
    const command = provider.behavior.prompt!.buildCommand({
      ...baseContext,
      autoApprove: true,
    });

    expect(command).toEqual({
      command: 'codex',
      args: [
        '-c',
        'approval_policy=never',
        '-c',
        'sandbox_mode=danger-full-access',
        '--dangerously-bypass-hook-trust',
      ],
      env: {},
    });
  });
});
