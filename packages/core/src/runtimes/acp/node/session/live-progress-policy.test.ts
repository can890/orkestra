import { describe, expect, it } from 'vitest';
import { antigravityLiveProgressInstructions, liveProgressInstructions } from './live-progress-policy';

const configWithModel = (selected: string) => ({
  modelOptions: { configId: 'model', selected, available: [] },
});

describe('live progress instructions', () => {
  it('enables live progress and checklist guidance across all AI providers', () => {
    const cases: Array<[string, string, string]> = [
      ['antigravity', 'gemini-4-neon-high', 'update_steps'],
      ['antigravity', 'gemini-pro-orchestrator-neon', 'update_steps'],
      ['claude', 'opus', 'TodoWrite'],
      ['codex', 'gpt-6.2-sol', 'update_plan'],
      ['grok', 'grok-4.7', 'orkestra-extras update_steps'],
      ['kimi', 'kimi-k2.5', 'SetTodoList'],
      ['opencode', 'default', 'todowrite'],
      ['glm', 'glm-5', 'TodoWrite'],
      ['gemini', 'gemini-2.5-pro', 'write_todos'],
      ['hermes', 'default', 'orkestra-extras update_steps'],
    ];
    for (const [provider, model, expectedToolHint] of cases) {
      const guidance = liveProgressInstructions(
        provider,
        configWithModel(model),
        'Bu hatayı incele ve düzelt'
      );
      expect(guidance).toContain('For multi-step or tool-using requests');
      expect(guidance).toContain('right before your first tool call');
      expect(guidance).toContain(expectedToolHint);
      expect(guidance).toContain('Writing style (STRICT, applies to BOTH live progress updates and final replies)');
      expect(guidance).toContain('NEVER scatter raw filenames');
    }
    expect(
      antigravityLiveProgressInstructions('codex', configWithModel('gpt-6.2-sol'), 'İncele')
    ).toContain('update_plan');
  });

  it('leaves slash commands and empty prompts alone', () => {
    expect(
      liveProgressInstructions(
        'antigravity',
        configWithModel('gemini-4-neon-high'),
        ' /plan yeni özellik'
      )
    ).toBeUndefined();
    expect(
      liveProgressInstructions('claude', configWithModel('opus'), '/compact')
    ).toBeUndefined();
    expect(
      liveProgressInstructions('codex', configWithModel('gpt-6.2-sol'), '/review')
    ).toBeUndefined();
    expect(liveProgressInstructions('grok', configWithModel('grok-4.7'), '   ')).toBeUndefined();
  });
});
