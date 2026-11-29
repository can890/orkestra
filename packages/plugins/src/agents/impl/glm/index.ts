import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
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

const models = {
  'glm-5.3': { name: 'GLM 5.3', description: 'Z.ai üzerinde gelişmiş kodlama ve analiz modeli.' },
  'glm-5.3-flash': { name: 'GLM 5.3 Flash', description: 'Z.ai üzerinde hızlı kodlama modeli.' },
};
const visibleModel = (id: string) =>
  id === 'haiku' || id === 'glm-5.3-flash' ? 'glm-5.3-flash' : 'glm-5.3';
const claudeModelAlias = (id: string) =>
  id === 'glm-5.3-flash' ? 'haiku' : id === 'glm-5.3' ? 'sonnet' : id;
export function localizeGlmOptions(options: SessionConfigOption[] | null | undefined) {
  return options?.map((option) =>
    option.category === 'model' && option.type === 'select'
      ? {
          ...option,
          currentValue: visibleModel(option.currentValue),
          options: Object.entries(models).map(([value, model]) => ({ value, ...model })),
        }
      : option
  );
}
export function buildGlmEnv(env: Record<string, string> | undefined): Record<string, string> {
  const apiKey = env?.ZAI_API_KEY?.trim();
  if (!apiKey)
    throw new Error(
      'GLM için sohbet başlangıcında Z.ai API anahtarınızı ekleyin veya Ajanlar > GLM / Z.ai > Gelişmiş ayarlar bölümünde ZAI_API_KEY tanımlayın.'
    );
  return {
    CLAUDE_CONFIG_DIR: join(env?.HOME || homedir(), '.orkestra', 'glm-claude'),
    ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
    ANTHROPIC_AUTH_TOKEN: apiKey,
    ANTHROPIC_API_KEY: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.3',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash',
    ANTHROPIC_MODEL: 'glm-5.3',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}
/**
 * GLM, Claude Code'u (claude-agent-acp) Z.ai üzerinde çalıştırır; satırları Claude'unkilerle aynı
 * biçimdedir. Claude dönüşümü uygulanır (alt ajanlar, iç içe araçlar, `run_subagent`); Claude'un
 * kendi Agent aracıyla başlatılan alt ajanın sağlayıcısı GLM olarak gösterilir.
 */
export const enrichGlmUpdate: EnrichHook = (update, raw) => {
  const event = enrichClaudeUpdate(update, raw);
  if (event.kind !== 'subagent' || event.provider !== 'claude') return event;
  // `run_subagent` ile Claude'a verilen iş gerçekten Claude'da çalışır; yalnızca Agent aracı GLM'dir.
  if (enrichRunSubagentUpdate(update, raw)) return event;
  return { ...event, provider: 'glm' };
};

export function buildGlmSpawn(ctx: AcpSpawnContext) {
  return {
    command: process.execPath,
    args: [resolveAdapterAsset(claudeAdapter)],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      CLAUDE_CODE_EXECUTABLE: ctx.cli,
      ...buildGlmEnv(ctx.env),
    },
  };
}
export function buildGlmCommand(ctx: CommandContext) {
  return buildStandardCommand(
    {
      ...ctx,
      model: ctx.model ? claudeModelAlias(ctx.model) : '',
    },
    {
      autoApproveFlag: '--dangerously-skip-permissions',
      initialPromptFlag: '',
      resumeFlag: '--resume',
      sessionIdFlag: '--session-id',
      modelFlag: '--model',
      extraEnv: buildGlmEnv(ctx.env),
    }
  );
}
export const plugin = definePlugin(
  {
    id: 'glm',
    name: 'GLM / Z.ai',
    description:
      'Z.ai GLM modelleriyle sohbet. Z.ai Coding Plan API anahtarı gerekir; Claude hesabınızı değiştirmez.',
    websiteUrl: 'https://docs.z.ai/devpack/tool/claude',
  },
  {
    acp: { kind: 'supported' },
    autoApprove: { kind: 'supported' },
    mcp: { kind: 'supported', scope: 'global', supportedTransports: ['stdio', 'http'] },
    auth: {
      kind: 'supported',
      methods: [
        {
          kind: 'api-key',
          id: 'zai-api-key',
          name: 'Z.ai API anahtarı',
          envVars: [{ name: 'ZAI_API_KEY', label: 'Z.ai API anahtarı' }],
          helpUrl: 'https://z.ai/manage-apikey/apikey-list',
        },
      ],
    },
    models: { kind: 'selectable', modelOptions: models },
    hostDependency: {
      id: 'glm',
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
      alt: 'GLM / Z.ai',
      variants: [
        {
          minSize: 0,
          light:
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 5h16v3L9 16h11v3H4v-3l11-8H4z" fill="currentColor"/></svg>',
        },
      ],
    },
  }
);
export const provider = registerPluginBehavior(plugin, {
  mcp: passthroughMcpAdapter('.orkestra/glm-claude/.claude.json'),
  hooks: buildClaudeHookConfig(configRoots(homeConfigRoot('.orkestra/glm-claude'))),
  trust: buildClaudeTrustBehavior('.orkestra/glm-claude/.claude.json'),
  prompt: {
    buildCommand: buildGlmCommand,
    buildSessionMcp: buildClaudeSessionMcp,
  },
  auth: {
    checkStatus: async (ctx) =>
      ctx.env.ZAI_API_KEY?.trim()
        ? { kind: 'authenticated' }
        : { kind: 'unauthenticated', message: 'Z.ai API anahtarınızı ekleyin.' },
  },
  acp: {
    buildSpawn: buildGlmSpawn,
    enrich: enrichGlmUpdate,
    connect(io, toClient) {
      const agent = connectStdioAcp(io, (raw) => {
        const client = toClient(raw);
        return new Proxy(client, {
          get(target, key) {
            if (key === 'sessionUpdate')
              return (params: Parameters<typeof client.sessionUpdate>[0]) => {
                const update = params.update;
                return client.sessionUpdate({
                  ...params,
                  update:
                    update.sessionUpdate === 'config_option_update'
                      ? { ...update, configOptions: localizeGlmOptions(update.configOptions) ?? [] }
                      : update,
                });
              };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });
      const map = <T extends { configOptions?: SessionConfigOption[] | null }>(result: T): T => ({
        ...result,
        configOptions: localizeGlmOptions(result.configOptions),
      });
      const wrapped: AcpAgentApi = {
        initialize: (p) => agent.initialize(p),
        newSession: async (p) => map(await agent.newSession(p)),
        prompt: (p) => agent.prompt(p),
        cancel: (p) => agent.cancel(p),
      };
      if (agent.loadSession) wrapped.loadSession = async (p) => map(await agent.loadSession!(p));
      if (agent.setSessionConfigOption)
        wrapped.setSessionConfigOption = async (p) =>
          map(
            await agent.setSessionConfigOption!(
              typeof p.value === 'string' && p.configId === 'model'
                ? {
                    ...p,
                    value: claudeModelAlias(p.value),
                  }
                : p
            )
          );
      if (agent.setSessionMode) wrapped.setSessionMode = (p) => agent.setSessionMode!(p);
      if (agent.closeSession) wrapped.closeSession = (p) => agent.closeSession!(p);
      if (agent.extMethod) {
        wrapped.extMethod = (method, params) => agent.extMethod!(method, params);
      }
      return wrapped;
    },
  },
});
