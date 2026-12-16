import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  CINETIC_CLI_TOOLS,
  CINETIC_GUIDE_KEYS,
  type CineticCliTool,
  type CineticGuideKey,
  type CineticSettings,
} from '@core/features/cinetic/api/cinetic-model';
import type {
  AgentToolCallResult,
  AgentToolsMcpServer,
  ConversationMcpServerProvider,
  ConversationToolContext,
} from '@core/services/agent-tools/api/agent-tools';
import { AGENT_TOOLS_BRIDGE_ENV } from '@core/services/agent-tools/node/agent-tools-bridge';
import type { AgentToolsBridgeHost } from '@core/services/agent-tools/node/agent-tools-host';
import { isLocalHostRef } from '@orkestra/core/primitives/host/api';
import type { Logger } from '@orkestra/shared/logger';
import type { CineticService } from './cinetic-service';
import {
  CINETIC_MCP_SERVER_NAME,
  CINETIC_TOOLS,
  CINETIC_TOOLS_INSTRUCTIONS,
  CINETIC_TOOLS_SERVER_ID,
} from './cinetic-tool-definitions';

const GUIDE_KEY_SET: ReadonlySet<string> = new Set(CINETIC_GUIDE_KEYS);
const CLI_TOOL_SET: ReadonlySet<string> = new Set(CINETIC_CLI_TOOLS);

export type CineticAgentToolsDeps = {
  tools: AgentToolsBridgeHost;
  cinetic: Pick<
    CineticService,
    'status' | 'ensureReady' | 'loadGuide' | 'suggestSound' | 'runTool'
  >;
  settings: () => Promise<CineticSettings>;
  logger: Pick<Logger, 'debug' | 'info' | 'warn' | 'error'>;
};

/**
 * Cinetic v3 etkinse yerel konuşmalara `orkestra-cinetic` MCP sunucusunu ekler.
 * Yönetilen Python sanal ortamı ve FFmpeg masaüstünde yaşadığı için uzak (SSH) konuşmalara eklenmez.
 */
export class CineticAgentTools implements ConversationMcpServerProvider {
  private readonly tokens = new Map<string, string>();
  private readonly conversationsByToken = new Map<string, string>();
  private readonly workspacePaths = new Map<string, string | null>();
  private readonly unregister: () => void;

  constructor(private readonly deps: CineticAgentToolsDeps) {
    this.unregister = deps.tools.register({
      id: CINETIC_TOOLS_SERVER_ID,
      authenticate: (token) => this.conversationsByToken.get(token) ?? null,
      handle: (conversationId, method, params) => this.handle(conversationId, method, params),
    });
  }

  async conversationMcpServers(context: ConversationToolContext): Promise<AgentToolsMcpServer[]> {
    if (!isLocalHostRef(context.host)) return [];
    const currentSettings = await this.deps.settings();
    if (!currentSettings.enabled) return [];

    this.workspacePaths.set(context.conversationId, context.workspacePath ?? null);

    const server = await this.deps.tools.bridgeServer({
      name: CINETIC_MCP_SERVER_NAME,
      host: context.host,
      token: this.tokenFor(context.conversationId),
      env: AGENT_TOOLS_BRIDGE_ENV,
      serverId: CINETIC_TOOLS_SERVER_ID,
    });
    return server ? [server] : [];
  }

  dispose(): void {
    this.unregister();
    this.tokens.clear();
    this.conversationsByToken.clear();
    this.workspacePaths.clear();
  }

  private tokenFor(conversationId: string): string {
    let token = this.tokens.get(conversationId);
    if (!token) {
      token = randomBytes(32).toString('hex');
      this.tokens.set(conversationId, token);
      this.conversationsByToken.set(token, conversationId);
    }
    return token;
  }

  private async handle(
    conversationId: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    if (method === 'describe') {
      return {
        name: CINETIC_MCP_SERVER_NAME,
        instructions: CINETIC_TOOLS_INSTRUCTIONS,
        tools: CINETIC_TOOLS,
      };
    }
    if (method !== 'call') throw new Error(`Unknown method: ${method}`);

    const tool = typeof params.name === 'string' ? params.name : '';
    const args =
      typeof params.arguments === 'object' && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {};
    this.deps.logger.debug('Orkestra Cinetic aracı çağrıldı', { conversationId, tool });
    return this.run(conversationId, tool, args);
  }

  private async run(
    conversationId: string,
    tool: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    switch (tool) {
      case 'cinetic_status': {
        const status = await this.deps.cinetic.status(args.refresh === true);
        return textResult(JSON.stringify(status, null, 2));
      }
      case 'cinetic_ensure_ready': {
        const result = await this.deps.cinetic.ensureReady({
          forceReinstall: args.force_reinstall === true,
        });
        return textResult(JSON.stringify(result, null, 2), !result.ok);
      }
      case 'cinetic_load_guide': {
        const guide = typeof args.guide === 'string' ? args.guide : '';
        if (!GUIDE_KEY_SET.has(guide)) {
          return textResult(
            `Invalid guide "${guide}". Expected one of: ${CINETIC_GUIDE_KEYS.join(', ')}.`,
            true
          );
        }
        const result = await this.deps.cinetic.loadGuide(guide as CineticGuideKey);
        if (!result.ok || result.content === null) {
          return textResult(result.error ?? 'Failed to load Cinetic guide.', true);
        }
        return textResult(`${result.runtimeHeader}\n\n${result.content}`);
      }
      case 'cinetic_suggest_sound': {
        const kind = args.kind;
        if (kind !== 'music' && kind !== 'fx') {
          return textResult('Invalid kind. Expected "music" or "fx".', true);
        }
        const avoid = Array.isArray(args.avoid)
          ? args.avoid.filter((item): item is string => typeof item === 'string')
          : undefined;
        const shortlist =
          typeof args.shortlist === 'number' && Number.isFinite(args.shortlist)
            ? args.shortlist
            : undefined;
        const result = await this.deps.cinetic.suggestSound({
          kind,
          query: typeof args.query === 'string' ? args.query : undefined,
          prefer: typeof args.prefer === 'string' ? args.prefer : undefined,
          match: typeof args.match === 'string' ? args.match : undefined,
          avoid,
          shortlist,
        });
        if (!result.ok) {
          return textResult(result.error ?? 'Sound lookup failed.', true);
        }
        return textResult(result.output);
      }
      case 'cinetic_run_tool': {
        const cliTool = typeof args.tool === 'string' ? args.tool : '';
        if (!CLI_TOOL_SET.has(cliTool)) {
          return textResult(
            `Invalid tool "${cliTool}". Expected one of: ${CINETIC_CLI_TOOLS.join(', ')}.`,
            true
          );
        }
        const rawArgs = args.args === undefined ? [] : args.args;
        if (!Array.isArray(rawArgs) || rawArgs.some((item) => typeof item !== 'string')) {
          return textResult('args must be an array of strings.', true);
        }

        const explicitCwd =
          typeof args.cwd === 'string' && args.cwd.trim().length > 0 ? args.cwd.trim() : null;
        const defaultCwd = this.workspacePaths.get(conversationId) ?? null;
        const cwd = explicitCwd ?? defaultCwd;
        if (!cwd) {
          return textResult(
            'No working directory available. Pass an absolute "cwd" path or run inside a workspace.',
            true
          );
        }
        if (cwd.includes('\0') || !isAbsolute(cwd)) {
          return textResult(`cwd must be an absolute path without null bytes: ${cwd}`, true);
        }

        const timeoutMs =
          typeof args.timeout_seconds === 'number' && Number.isFinite(args.timeout_seconds)
            ? Math.round(args.timeout_seconds * 1000)
            : undefined;

        const result = await this.deps.cinetic.runTool({
          tool: cliTool as CineticCliTool,
          args: rawArgs as string[],
          cwd,
          timeoutMs,
        });
        return textResult(JSON.stringify(result, null, 2), !result.ok);
      }
      default:
        return textResult(`Unknown tool: ${tool}`, true);
    }
  }
}

function textResult(text: string, isError = false): AgentToolCallResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}
