import './test-home';
import { describe, expect, it } from 'vitest';
import { COLAB_AI_GATEWAY_URL } from './gateway';
import {
  COLAB_DS_ENGLISH_ONLY_INSTRUCTION,
  buildQwenColabEnv,
  colabRequestExtraFields,
  colabSystemInstruction,
  enrichQwenColabUpdate,
  localizeQwenColabOptions,
  normalizeQwenColabUsageUpdate,
  plugin,
} from './index';
import {
  COLAB_DS41_1214_ORIGINAL_MODEL_ID,
  COLAB_DS41_1214_UNCENSORED_MODEL_ID,
  COLAB_DS41_ORIGINAL_MODEL_ID,
  COLAB_QWEN_ORIGINAL_MODEL_ID,
  COLAB_QWEN_UNCENSORED_MODEL_ID,
  isStopMachineIntent,
  parseColabUsage,
  parseLiveColabSlotUsage,
  patchQwen4ChatTemplate,
  resolveCachedChatTemplate,
  variantFromModelId,
} from './runtime';

describe('qwen-colab plugin', () => {
  it('registers isolated Claude config pointing to local Colab tunnel', () => {
    const env = buildQwenColabEnv({ HOME: '/tmp/test-home' });
    expect(env.CLAUDE_CONFIG_DIR).toBe('/tmp/test-home/.orkestra/qwen-colab-claude');
    expect(env.ANTHROPIC_BASE_URL).toBe(COLAB_AI_GATEWAY_URL);
    expect(env.ANTHROPIC_MODEL).toBe(COLAB_QWEN_ORIGINAL_MODEL_ID);
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(COLAB_QWEN_UNCENSORED_MODEL_ID);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('');
    expect(env.ANTHROPIC_API_KEY).toBe('');
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('64000');
    // Claude Code Colab modellerini 1M pencereli sanmasın: özet gerçek 131k sınırından önce.
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('131072');
    expect(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('85');
  });

  it('tells legacy DeepSeek models to answer only in English but allows Turkish for 1214 and Qwen', () => {
    expect(colabSystemInstruction(COLAB_DS41_ORIGINAL_MODEL_ID)).toBe(
      COLAB_DS_ENGLISH_ONLY_INSTRUCTION
    );
    expect(colabSystemInstruction(COLAB_DS41_1214_ORIGINAL_MODEL_ID)).toBeNull();
    expect(colabSystemInstruction(COLAB_DS41_1214_UNCENSORED_MODEL_ID)).toBeNull();
    expect(COLAB_DS_ENGLISH_ONLY_INSTRUCTION).toMatch(/English only/);
    expect(colabSystemInstruction(COLAB_QWEN_ORIGINAL_MODEL_ID)).toBeNull();
    expect(colabSystemInstruction(COLAB_QWEN_UNCENSORED_MODEL_ID)).toBeNull();
    // Varsayılan (Qwen) durumda istek başına DeepSeek LoRA alanı gönderilmez.
    expect(colabRequestExtraFields(COLAB_DS41_1214_ORIGINAL_MODEL_ID)).toBeNull();
  });

  it('localizes model options to Qwen 4, DeepSeek V4, V4.1 Coder, and V4.1 1214', () => {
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
      mapped?.[0]?.type === 'select' && mapped[0].options.map((o) => ('value' in o ? o.value : ''))
    ).toEqual([
      COLAB_QWEN_ORIGINAL_MODEL_ID,
      COLAB_QWEN_UNCENSORED_MODEL_ID,
      'deepseek-v4-0731',
      'deepseek-v4-0731-uncensored',
      'deepseek-v4-flash',
      'deepseek-v4-flash-uncensored',
      'deepseek-v4.1-1214',
      'deepseek-v4.1-1214-uncensored',
    ]);
    expect(variantFromModelId(COLAB_QWEN_ORIGINAL_MODEL_ID)).toBe('original');
    expect(variantFromModelId(COLAB_QWEN_UNCENSORED_MODEL_ID)).toBe('uncensored');
    expect(variantFromModelId(COLAB_DS41_1214_ORIGINAL_MODEL_ID)).toBe('original');
    expect(variantFromModelId(COLAB_DS41_1214_UNCENSORED_MODEL_ID)).toBe('uncensored');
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

  it('parses live llama-server slot usage and normalizes usage_update against real context window', () => {
    const slot = parseLiveColabSlotUsage([
      {
        n_ctx: 262_144,
        is_processing: true,
        n_prompt_tokens: 66_000,
        n_prompt_tokens_cache: 62_000,
        next_token: [{ n_decoded: 4_000 }],
      },
    ]);
    expect(slot).toEqual({
      contextUsed: 70_000,
      contextSize: 262_144,
      isProcessing: true,
    });

    const normalized = normalizeQwenColabUsageUpdate(
      { sessionUpdate: 'usage_update', used: 66_000, size: 1_000_000 },
      262_144
    );
    expect(normalized).toEqual({
      sessionUpdate: 'usage_update',
      used: 66_000,
      size: 262_144,
    });
  });

  it('exposes expected metadata', () => {
    expect(plugin.metadata.id).toBe('qwen-colab');
    expect(plugin.metadata.name).toBe('Qwen 4 (Colab)');
    expect(typeof enrichQwenColabUpdate).toBe('function');
  });
});
