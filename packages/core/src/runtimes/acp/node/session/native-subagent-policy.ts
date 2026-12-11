import type { SessionConfigState } from '#runtimes/acp/api';

const ANTIGRAVITY_ORCHESTRATOR_MODELS = new Set([
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator-argon',
]);
const VALID_EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'extra-high',
  'max',
  'ultra',
  'persistent',
]);
const providerControls = new Map([
  [
    'codex',
    'For Codex spawn_agent, use the native model and reasoning_effort arguments when available.',
  ],
  [
    'claude',
    'For Claude Code Agent, use the matching parent model alias if required and set the effort argument when supported.',
  ],
  ['copilot', 'For Copilot task, use per-call model and reasoning effort when supported.'],
  ['cursor', 'For Cursor Task, use the parent model or an inheriting subagent when supported.'],
  [
    'kimi',
    'For Kimi Agent, preserve model inheritance unless the configured model pool has a matching alias.',
  ],
  [
    'opencode',
    'For OpenCode Task, prefer a subagent that inherits the parent model and supports the requested effort.',
  ],
]);

export type NativeSubagentInstructionsOptions = {
  /** Akıllı çapraz-sağlayıcı alt ajan yönlendirmesi etkinse kullanıcı isteğinde `orkestra-subagents` yönlendirir. */
  smartRoutingEnabled?: boolean;
  /** Yönlendiricinin aktif alt limit eşiği (%). */
  thresholdPercent?: number;
  /** Kullanıcı istemeden gerçekten hız/verimlilik kazandıracaksa otonom öz-alt ajan izni (varsayılan true). */
  allowAutonomousSelfDelegation?: boolean;
};

export function nativeSubagentInstructions(
  providerId: string,
  config: Pick<SessionConfigState, 'modelOptions' | 'efforts' | 'collaborationModeOptions'>,
  prompt: string,
  options?: NativeSubagentInstructionsOptions
): string | undefined {
  // ACP bağdaştırıcısı slash komutunu birden fazla metin bloğuyla reddedebilir.
  if (/^\s*\/[a-z][\w-]*(?:\s|$)/i.test(prompt)) return undefined;

  const selectedModel = config.modelOptions?.selected?.trim() ?? '';
  if (providerId === 'antigravity') {
    const mode = config.collaborationModeOptions?.selected?.trim() ?? '';
    if (
      ANTIGRAVITY_ORCHESTRATOR_MODELS.has(mode) ||
      ANTIGRAVITY_ORCHESTRATOR_MODELS.has(selectedModel) ||
      (!selectedModel && mode !== 'standard')
    ) {
      return undefined;
    }
  }

  // Bazı ACP katalogları eforu ayrı bir seçenek yerine model kimliğine ekler.
  const modelAndEffort =
    providerId === 'codex'
      ? /^(.+)\[([^\]]+)\]$/.exec(selectedModel)
      : providerId === 'opencode'
        ? /^(.+)#([^#]+)$/.exec(selectedModel)
        : null;
  const model = modelAndEffort?.[1] ?? selectedModel;
  const modelTarget =
    !/^(auto|default|inherit)$/i.test(model) && /^[\w./:@-]+$/.test(model)
      ? `the parent session model (${model})`
      : 'the parent session model';
  const rawEffort = (config.efforts?.selected ?? modelAndEffort?.[2])?.toLowerCase();
  const normalizedEffort = rawEffort === 'extra-high' ? 'xhigh' : rawEffort;
  const effortTarget =
    normalizedEffort && VALID_EFFORTS.has(normalizedEffort)
      ? `Use reasoning effort ${normalizedEffort} (matching the parent session exactly).`
      : 'Inherit the parent session reasoning effort exactly when known.';

  const controls = providerControls.get(providerId);
  const autonomousGuidance =
    options?.allowAutonomousSelfDelegation !== false
      ? `Autonomous sub-agent policy: even when the user does not explicitly ask for sub-agents, you may decide on your own to spawn a sub-agent ONLY when it will genuinely speed up the work or meaningfully improve efficiency (such as independent parallel research/codebase scans, multi-module checks, or isolating heavy read work); do NOT spawn sub-agents for simple, small, single-step, or sequential tasks where doing it directly is faster. Whenever you autonomously choose to spawn a sub-agent, use ONLY your own provider, ${modelTarget}, and your exact active reasoning effort (never switch to another AI provider or downgrade your active effort — prefer your native subagent tool inheriting your session model and effort, or call orkestra-subagents run_subagent with mode="self").`
      : undefined;

  const smartGuidance = options?.smartRoutingEnabled
    ? (() => {
        const threshold =
          typeof options.thresholdPercent === 'number' && Number.isFinite(options.thresholdPercent)
            ? options.thresholdPercent
            : 3;
        return (
          'Explicit user sub-agent routing (ON): in contrast, when the user explicitly asks you to run sub-agents without naming a specific provider or model, ' +
          'do NOT lock yourself to your own provider or parent model — call the orkestra-subagents MCP tool run_subagent ' +
          'without provider or model (mode="auto", pass prompt and optionally a short role or tier). ' +
          'Sovra automatically chooses the best latest-generation model across all installed providers (upper-mid tier like Sonnet 5.5 / GPT-6.3 Astra / Gemini 4 Neon for standard work, ' +
          'or flagship tier like GPT-6.2 Sol / Claude Opus 5.5 / Gemini 4 Carbon for hard/architectural work), never picks legacy models, ' +
          `skips any provider with no quota or under ${threshold}% remaining headroom, and automatically fails over on runtime rate/quota errors.`
        );
      })()
    : undefined;

  return [
    `If you use a provider-native subagent tool, default to ${modelTarget} unless the user explicitly chose another child model. ${effortTarget}`,
    ...(controls ? [controls] : []),
    'Prefer inheritance so the child matches the parent session model and effort exactly.',
    'Visibility: whenever you run any sub-agent (whether autonomously or on user request), briefly inform the user in your progress update or reply that a sub-agent was used and what it handled — never hide sub-agent runs.',
    ...(autonomousGuidance ? [autonomousGuidance] : []),
    ...(smartGuidance ? [smartGuidance] : []),
  ].join(' ');
}
