import { describe, expect, it } from 'vitest';
import { nativeSubagentInstructions } from './native-subagent-policy';

const config = (effort: string) => ({
  modelOptions: { configId: 'model', selected: 'provider/model', available: [] },
  efforts: { configId: 'thought_level', selected: effort, available: [] },
});

describe('native subagent instructions', () => {
  it.each(['high', 'xhigh', 'max', 'ultra'])('preserves exact Codex %s effort', (effort) => {
    expect(nativeSubagentInstructions('codex', config(effort), 'review')).toContain(
      `Use reasoning effort ${effort} (matching the parent session exactly).`
    );
  });

  it.each(['codex', 'claude', 'opencode'])('preserves a lower %s selection', (provider) => {
    const policy = nativeSubagentInstructions(provider, config('low'), 'review');
    expect(policy).toContain('the parent session model (provider/model)');
    expect(policy).toContain('Use reasoning effort low (matching the parent session exactly).');
  });

  it.each([
    ['codex', 'gpt-example[ultra]', 'gpt-example', 'ultra'],
    ['opencode', 'provider/model#xhigh', 'provider/model', 'xhigh'],
  ])('extracts model and exact effort from a composite %s option', (provider, id, model, effort) => {
    const policy = nativeSubagentInstructions(
      provider,
      {
        modelOptions: { configId: 'model', selected: id, available: [] },
        efforts: null,
      },
      'review'
    );
    expect(policy).toContain(`the parent session model (${model})`);
    expect(policy).toContain(`Use reasoning effort ${effort} (matching the parent session exactly).`);
  });

  it('uses general native guidance when the provider or selection is unknown', () => {
    expect(nativeSubagentInstructions('other-provider', config('max'), 'review')).toContain(
      'Use reasoning effort max (matching the parent session exactly).'
    );
    expect(
      nativeSubagentInstructions('other-provider', { modelOptions: null, efforts: null }, 'review')
    ).toContain('Inherit the parent session reasoning effort exactly when known.');
  });

  it('leaves slash commands alone', () => {
    expect(nativeSubagentInstructions('codex', config('max'), ' /review')).toBeUndefined();
  });

  it.each([
    'gemini-pro-orchestrator',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator-argon',
  ])('leaves the Antigravity Orchestrator selection %s alone', (model) => {
    const selection = {
      ...config('ultra'),
      modelOptions: { ...config('ultra').modelOptions, selected: model },
    };
    expect(nativeSubagentInstructions('antigravity', selection, 'review')).toBeUndefined();
    expect(
      nativeSubagentInstructions(
        'antigravity',
        {
          modelOptions: null,
          efforts: null,
          collaborationModeOptions: {
            configId: 'collaboration_mode',
            selected: model,
            available: [],
          },
        },
        'review'
      )
    ).toBeUndefined();
  });

  it('includes autonomous self-delegation and visibility rules by default', () => {
    const policy = nativeSubagentInstructions('antigravity', config('xhigh'), 'işi çöz');
    expect(policy).toContain('Autonomous sub-agent policy');
    expect(policy).toContain('ONLY when it will genuinely speed up the work');
    expect(policy).toContain('mode="self"');
    expect(policy).toContain('Visibility: whenever you run any sub-agent');
    expect(policy).toContain('Use reasoning effort xhigh (matching the parent session exactly).');

    const disabledAutonomous = nativeSubagentInstructions('antigravity', config('xhigh'), 'işi çöz', {
      allowAutonomousSelfDelegation: false,
    });
    expect(disabledAutonomous).not.toContain('Autonomous sub-agent policy');
  });

  it('waits for the Antigravity catalog when the model and mode are unknown', () => {
    expect(
      nativeSubagentInstructions('antigravity', { modelOptions: null, efforts: null }, 'review')
    ).toBeUndefined();
  });

  it('adds smart cross-provider routing guidance for explicit requests when smartRoutingEnabled is true', () => {
    const policy = nativeSubagentInstructions('antigravity', config('xhigh'), 'alt ajan çalıştır', {
      smartRoutingEnabled: true,
      thresholdPercent: 3,
    });
    expect(policy).toContain('Explicit user sub-agent routing (ON)');
    expect(policy).toContain('orkestra-subagents MCP tool run_subagent');
    expect(policy).toContain('under 3% remaining headroom');
  });
});
