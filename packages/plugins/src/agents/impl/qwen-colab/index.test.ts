import { describe, expect, it } from 'vitest';
import {
  buildQwenColabEnv,
  enrichQwenColabUpdate,
  localizeQwenColabOptions,
  plugin,
} from './index';
import {
  COLAB_QWEN_BASE_URL,
  COLAB_QWEN_ORIGINAL_MODEL_ID,
  COLAB_QWEN_UNCENSORED_MODEL_ID,
  isStopMachineIntent,
  parseColabUsage,
  patchQwen4ChatTemplate,
  resolveCachedChatTemplate,
  variantFromModelId,
} from './runtime';

describe('qwen-colab plugin', () => {
  it('registers isolated Claude config pointing to local Colab tunnel', () => {
    const env = buildQwenColabEnv({ HOME: '/tmp/test-home' });
    expect(env.CLAUDE_CONFIG_DIR).toBe('/tmp/test-home/.orkestra/qwen-colab-claude');
    expect(env.ANTHROPIC_BASE_URL).toBe(COLAB_QWEN_BASE_URL);
    expect(env.ANTHROPIC_MODEL).toBe(COLAB_QWEN_ORIGINAL_MODEL_ID);
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(COLAB_QWEN_UNCENSORED_MODEL_ID);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('');
    expect(env.ANTHROPIC_API_KEY).toBe('');
  });

  it('localizes model options to both Original and Heretic v2 Uncensored Qwen 4', () => {
    const mapped = localizeQwenColabOptions([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'sonnet',
        options: [{ value: 'sonnet', name: 'Sonnet' }],
      },
    ]);
    expect(mapped?.[0]?.type === 'select' && mapped[0].currentValue).toBe(
      COLAB_QWEN_ORIGINAL_MODEL_ID
    );
    expect(
      mapped?.[0]?.type === 'select' &&
        mapped[0].options.map((o) => ('value' in o ? o.value : ''))
    ).toEqual([
      COLAB_QWEN_ORIGINAL_MODEL_ID,
      COLAB_QWEN_UNCENSORED_MODEL_ID,
    ]);
    expect(variantFromModelId(COLAB_QWEN_ORIGINAL_MODEL_ID)).toBe('original');
    expect(variantFromModelId(COLAB_QWEN_UNCENSORED_MODEL_ID)).toBe('uncensored');
  });

  it('parses colab usage output reliably', () => {
    const parsed = parseColabUsage(
      'Current balance: 2486.24 compute units\nUsage rate: 12.35/hr\nActive assignments: 1\n'
    );
    expect(parsed).toEqual({
      balanceUnits: 2486.24,
      usageRatePerHour: 12.35,
      activeAssignments: 1,
    });
  });

  it('detects natural Turkish stop-machine commands without false positives', () => {
    expect(isStopMachineIntent('makineyi kapat')).toBe(true);
    expect(isStopMachineIntent('Colab makinesini kapat kanka')).toBe(true);
    expect(isStopMachineIntent('/colab-kapat')).toBe(true);
    expect(isStopMachineIntent('gpu kapat')).toBe(true);
    expect(isStopMachineIntent('Bu dosyadaki sunucu kapatma fonksiyonunu düzelt')).toBe(false);
  });

  it('patches Qwen 4 chat template so tool_reference content blocks never trigger 500 errors', () => {
    const sample =
      "{%- else -%}{{- raise_exception('Unexpected content part type ' ~ item.get('type') ~ '. Supported types are text, image, image_url, video, video_url, audio and audio_url.') -}}{%- endif -%}";
    const patched = patchQwen4ChatTemplate(sample);
    expect(patched).not.toContain('raise_exception');
    expect(patched).toContain("item.get('type') == 'tool_reference'");
    expect(patchQwen4ChatTemplate(patched)).toBe(patched);
    expect(resolveCachedChatTemplate({ HOME: '/tmp/test-home' })).toBe(
      '/tmp/test-home/.local/share/sovra-colab-qwen4/qwen4-chat-template.jinja'
    );
  });

  it('exposes expected metadata', () => {
    expect(plugin.metadata.id).toBe('qwen-colab');
    expect(plugin.metadata.name).toBe('Qwen 4 (Colab)');
    expect(typeof enrichQwenColabUpdate).toBe('function');
  });
});
