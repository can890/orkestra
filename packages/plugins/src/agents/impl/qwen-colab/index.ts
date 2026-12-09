import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Client, SessionConfigOption } from '@agentclientprotocol/sdk';
import type { EnrichHook } from '@orkestra/core/runtimes/acp/api';
import {
  definePlugin,
  registerPluginBehavior,
} from '@orkestra/core/services/agent-plugins/api/plugins';
import type {
  AcpAgentApi,
  AcpSpawnContext,
  CommandContext,
} from '@orkestra/core/services/agent-plugins/api/plugins';
import {
  buildStandardCommand,
  configRoots,
  homeConfigRoot,
  passthroughMcpAdapter,
} from '@orkestra/core/services/agent-plugins/api/plugins/helpers';
import { connectStdioAcp } from '../../helpers/acp-stdio';
import { resolveAdapterAsset } from '../../helpers/adapter-assets';
import { enrichRunSubagentUpdate } from '../../helpers/run-subagent';
import { enrichClaudeUpdate } from '../claude/acp-transform';
import { claudeAdapter } from '../claude/adapter';
import { buildClaudeHookConfig } from '../claude/hooks';
import { buildClaudeSessionMcp } from '../claude/session-mcp';
import { buildClaudeTrustBehavior } from '../claude/trust';
import {
  COLAB_QWEN_BASE_URL,
  COLAB_QWEN_ORIGINAL_MODEL_ID,
  COLAB_QWEN_UNCENSORED_MODEL_ID,
  ensureColabQwenReady,
  getColabQwenStatus,
  isStopMachineIntent,
  resolveColabBinary,
  stopColabQwenRuntime,
  variantFromModelId,
  type ColabQwenVariant,
} from './runtime';

const models = {
  [COLAB_QWEN_ORIGINAL_MODEL_ID]: {
    name: 'Qwen 4 35B Orijinal (Kodlama)',
    description:
      'Sıfır hasarlı resmi Qwen 4 35B; en keskin kodlama, en düzgün dil ve 128 bin bağlam (Colab G4/A100).',
    modelFeatures: { contextWindowSize: 131072, intelligence: 5, speed: 5 },
  },
  [COLAB_QWEN_UNCENSORED_MODEL_ID]: {
    name: 'Qwen 4 35B Sansürsüz (Heretic v2)',
    description:
      'Orijinal Qwen 4 üzerine zekâ korumalı cerrahi Heretic v2 yaması (KL 0,055); yüksek zekâ + sansürsüz.',
    modelFeatures: { contextWindowSize: 131072, intelligence: 4, speed: 5 },
  },
};

function visibleModel(id: string): string {
  return id === 'haiku' || id === COLAB_QWEN_UNCENSORED_MODEL_ID
    ? COLAB_QWEN_UNCENSORED_MODEL_ID
    : COLAB_QWEN_ORIGINAL_MODEL_ID;
}

function claudeModelAlias(id: string): string {
  return id === COLAB_QWEN_UNCENSORED_MODEL_ID ? 'haiku' : 'sonnet';
}

export function localizeQwenColabOptions(options: SessionConfigOption[] | null | undefined) {
  return options?.map((option) =>
    option.category === 'model' && option.type === 'select'
      ? {
          ...option,
          currentValue: visibleModel(option.currentValue),
          options: Object.entries(models).map(([value, model]) => ({
            value,
            name: model.name,
            description: model.description,
          })),
        }
      : option
  );
}

export function buildQwenColabEnv(
  env: Record<string, string> | undefined
): Record<string, string> {
  return {
    CLAUDE_CONFIG_DIR: join(env?.HOME || homedir(), '.orkestra', 'qwen-colab-claude'),
    ANTHROPIC_BASE_URL: COLAB_QWEN_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: 'colab-local-qwen4',
    ANTHROPIC_API_KEY: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    ANTHROPIC_DEFAULT_OPUS_MODEL: COLAB_QWEN_ORIGINAL_MODEL_ID,
    ANTHROPIC_DEFAULT_SONNET_MODEL: COLAB_QWEN_ORIGINAL_MODEL_ID,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: COLAB_QWEN_UNCENSORED_MODEL_ID,
    ANTHROPIC_MODEL: COLAB_QWEN_ORIGINAL_MODEL_ID,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

export const enrichQwenColabUpdate: EnrichHook = (update, raw) => {
  const event = enrichClaudeUpdate(update, raw);
  if (event.kind !== 'subagent' || event.provider !== 'claude') return event;
  if (enrichRunSubagentUpdate(update, raw)) return event;
  return { ...event, provider: 'qwen-colab' };
};

export function buildQwenColabSpawn(ctx: AcpSpawnContext) {
  return {
    command: process.execPath,
    args: [resolveAdapterAsset(claudeAdapter)],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      CLAUDE_CODE_EXECUTABLE: ctx.cli,
      ...buildQwenColabEnv(ctx.env),
    },
  };
}

export function buildQwenColabCommand(ctx: CommandContext) {
  return buildStandardCommand(
    {
      ...ctx,
      model: ctx.model ? claudeModelAlias(ctx.model) : 'sonnet',
    },
    {
      autoApproveFlag: '--dangerously-skip-permissions',
      initialPromptFlag: '',
      resumeFlag: '--resume',
      sessionIdFlag: '--session-id',
      modelFlag: '--model',
      extraEnv: buildQwenColabEnv(ctx.env),
    }
  );
}

function extractPromptText(prompt: Parameters<AcpAgentApi['prompt']>[0]['prompt']): string {
  return prompt
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n')
    .trim();
}

export const plugin = definePlugin(
  {
    id: 'qwen-colab',
    name: 'Qwen 4 (Colab)',
    description:
      'Google AI Ultra Colab ekran kartında Orijinal (tam güç kodlama) veya Zekâ Korumalı Sansürsüz (Heretic v2) Qwen 4 35B.',
    websiteUrl: 'https://colab.research.google.com',
  },
  {
    acp: { kind: 'supported' },
    autoApprove: { kind: 'supported' },
    mcp: { kind: 'supported', scope: 'global', supportedTransports: ['stdio', 'http'] },
    auth: { kind: 'supported', methods: [] },
    models: { kind: 'selectable', modelOptions: models },
    hostDependency: {
      id: 'qwen-colab',
      binaryNames: ['claude'],
      installCommands: {
        macos: [{ method: 'curl', command: 'curl -fsSL https://claude.ai/install.sh | bash' }],
        linux: [{ method: 'curl', command: 'curl -fsSL https://claude.ai/install.sh | bash' }],
      },
    },
    hooks: {
      kind: 'config',
      scope: 'global',
      supportedEvents: ['start', 'notification', 'stop', 'session'],
    },
    prompt: { kind: 'argv', flag: '' },
    sessions: { kind: 'resumable' },
    trust: { kind: 'supported' },
  },
  {
    icon: {
      kind: 'svg',
      alt: 'Qwen 4 (Colab)',
      variants: [
        {
          minSize: 0,
          light:
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 3a8.5 8.5 0 1 0 5.45 15.02l2.27 2.27 1.77-1.77-2.27-2.27A8.5 8.5 0 0 0 12 3zm0 3a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11z" fill="currentColor"/><circle cx="12" cy="11.5" r="2" fill="currentColor"/></svg>',
        },
      ],
    },
  }
);

export const provider = registerPluginBehavior(plugin, {
  mcp: passthroughMcpAdapter('.orkestra/qwen-colab-claude/.claude.json'),
  hooks: buildClaudeHookConfig(configRoots(homeConfigRoot('.orkestra/qwen-colab-claude'))),
  trust: buildClaudeTrustBehavior('.orkestra/qwen-colab-claude/.claude.json'),
  prompt: {
    buildCommand: buildQwenColabCommand,
    buildSessionMcp: buildClaudeSessionMcp,
  },
  auth: {
    checkStatus: async (ctx) => {
      const colabBin = resolveColabBinary(ctx.env);
      if (colabBin !== 'colab' && existsSync(colabBin)) {
        return { kind: 'authenticated' };
      }
      return {
        kind: 'unauthenticated',
        message: 'Google Colab CLI kurulu değil (uv tool install google-colab-cli).',
      };
    },
  },
  acp: {
    buildSpawn: buildQwenColabSpawn,
    enrich: enrichQwenColabUpdate,
    connect(io, toClient) {
      let activeClient: Client | null = null;
      const sessionVariants = new Map<string, ColabQwenVariant>();

      const agent = connectStdioAcp(io, (raw) => {
        const client = toClient(raw);
        activeClient = client;
        return new Proxy(client, {
          get(target, key) {
            if (key === 'sessionUpdate')
              return (params: Parameters<typeof client.sessionUpdate>[0]) => {
                const update = params.update;
                return client.sessionUpdate({
                  ...params,
                  update:
                    update.sessionUpdate === 'config_option_update'
                      ? {
                          ...update,
                          configOptions: localizeQwenColabOptions(update.configOptions) ?? [],
                        }
                      : update,
                });
              };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });

      const sendTextUpdate = async (
        sessionId: string,
        kind: 'agent_thought_chunk' | 'agent_message_chunk',
        text: string
      ) => {
        if (!activeClient) return;
        try {
          await activeClient.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: kind,
              content: { type: 'text', text },
            },
          });
        } catch {
          // İstemci kapandıysa sessizce yoksay.
        }
      };

      const map = <T extends { configOptions?: SessionConfigOption[] | null }>(result: T): T => ({
        ...result,
        configOptions: localizeQwenColabOptions(result.configOptions),
      });

      const wrapped: AcpAgentApi = {
        initialize: (p) => agent.initialize(p),
        newSession: async (p) => map(await agent.newSession(p)),
        prompt: async (p) => {
          const text = extractPromptText(p.prompt);
          if (isStopMachineIntent(text)) {
            await sendTextUpdate(
              p.sessionId,
              'agent_thought_chunk',
              'Colab makinesi kapatılıyor...\n'
            );
            const stopped = await stopColabQwenRuntime();
            const balanceText =
              stopped.balanceUnits !== null
                ? ` Kalan bakiye: ${stopped.balanceUnits.toFixed(0)} birim.`
                : '';
            await sendTextUpdate(
              p.sessionId,
              'agent_message_chunk',
              `Colab makinesi kapatıldı ve güvenli bağlantı durduruldu; artık kredinden tüketim yapılmıyor.${balanceText}`
            );
            return { stopReason: 'end_turn' };
          }

          const preferredVariant =
            sessionVariants.get(p.sessionId) ?? getColabQwenStatus().variant;
          let lastLabel = '';
          await ensureColabQwenReady({
            variant: preferredVariant,
            onProgress: (status) => {
              if (status.phase === 'running' || status.stageLabel === lastLabel) return;
              lastLabel = status.stageLabel;
              void sendTextUpdate(p.sessionId, 'agent_thought_chunk', `${status.stageLabel}\n`);
            },
          });

          if (lastLabel) {
            await sendTextUpdate(
              p.sessionId,
              'agent_thought_chunk',
              'Colab makinesi hazır, görev başlatılıyor.\n'
            );
          }

          return await agent.prompt(p);
        },
        cancel: (p) => agent.cancel(p),
      };

      if (agent.loadSession) {
        wrapped.loadSession = async (p) => map(await agent.loadSession!(p));
      }
      if (agent.setSessionConfigOption) {
        wrapped.setSessionConfigOption = async (p) => {
          if (typeof p.value === 'string' && p.configId === 'model') {
            sessionVariants.set(p.sessionId, variantFromModelId(p.value));
          }
          return map(
            await agent.setSessionConfigOption!(
              typeof p.value === 'string' && p.configId === 'model'
                ? { ...p, value: claudeModelAlias(p.value) }
                : p
            )
          );
        };
      }
      if (agent.setSessionMode) wrapped.setSessionMode = (p) => agent.setSessionMode!(p);
      if (agent.closeSession) {
        wrapped.closeSession = async (p) => {
          sessionVariants.delete(p.sessionId);
          return await agent.closeSession!(p);
        };
      }
      if (agent.extMethod) {
        wrapped.extMethod = (method, params) => agent.extMethod!(method, params);
      }
      return wrapped;
    },
  },
});
