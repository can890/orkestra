import { LOCAL_HOST_REF } from '@orkestra/core/primitives/host/api';
import type { McpServer } from '@orkestra/core/primitives/mcp/api';
import type { RuntimeBroker } from '@orkestra/core/services/runtime-broker/api';
import type { Logger } from '@orkestra/shared/logger';
import type {
  DesktopAppConnectorSummary,
  DesktopAppConnectorToolSummary,
  DesktopAppsConnectorsAdapter,
} from '@core/features/desktop-apps/node/desktop-apps-service';
import {
  connectMcpServer,
  type McpAppConnection,
} from '@core/features/mcp-apps/node/mcp-apps-service';

const DEFAULT_PROVIDER_ORDER = ['claude', 'codex', 'antigravity', 'gemini'] as const;
const IDLE_CLOSE_MS = 5 * 60_000;

type CachedConn = {
  connection: Promise<McpAppConnection>;
  timer?: NodeJS.Timeout;
};

/**
 * Kurulu masaüstü uygulamalarının Sovra'daki yapılandırılmış MCP bağlayıcılarına
 * (Google, GitHub, Notion, yerel araçlar vb.) doğrudan bağlanmasını sağlar.
 */
export class DesktopAppConnectorsBridge implements DesktopAppsConnectorsAdapter {
  private readonly pool = new Map<string, CachedConn>();

  constructor(
    private readonly deps: {
      runtimes: RuntimeBroker;
      version: string;
      logger?: Logger;
    }
  ) {}

  private async resolveAllServers(): Promise<McpServer[]> {
    const runtime = await this.deps.runtimes.client(LOCAL_HOST_REF);
    if (!runtime.success) return [];

    const byName = new Map<string, McpServer>();
    for (const providerId of DEFAULT_PROVIDER_ORDER) {
      try {
        const listed = await runtime.data.agentConfig.listMcpForAgent({ providerId });
        if (!listed.success) continue;
        for (const server of listed.data.servers) {
          if (server.enabled === false) continue;
          if (!byName.has(server.name)) {
            byName.set(server.name, server);
          }
        }
      } catch {
        // Sağlayıcı kurulu değilse sonrakini dene.
      }
    }
    return [...byName.values()];
  }

  async listServers(): Promise<DesktopAppConnectorSummary[]> {
    const servers = await this.resolveAllServers();
    return servers.map((server) => ({
      name: server.name,
      transport: server.transport,
      enabled: server.enabled !== false,
    }));
  }

  private async getConnection(serverName: string): Promise<McpAppConnection> {
    const servers = await this.resolveAllServers();
    const found =
      servers.find((s) => s.name === serverName) ??
      servers.find((s) => s.name.toLowerCase() === serverName.toLowerCase());
    if (!found) {
      throw new Error(`"${serverName}" adlı MCP bağlayıcısı bulunamadı veya etkin değil.`);
    }

    const existing = this.pool.get(found.name);
    if (existing) {
      const conn = await existing.connection.catch(() => null);
      if (conn && !conn.isClosed) {
        this.touch(found.name, existing);
        return conn;
      }
      this.pool.delete(found.name);
    }

    const created: CachedConn = {
      connection: connectMcpServer(found, {
        name: 'sovra-desktop-app',
        version: this.deps.version,
      }),
    };
    created.connection.catch(() => {
      if (this.pool.get(found.name) === created) this.pool.delete(found.name);
    });
    this.pool.set(found.name, created);
    this.touch(found.name, created);
    return created.connection;
  }

  private touch(name: string, entry: CachedConn): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.pool.get(name) !== entry) return;
      this.pool.delete(name);
      void entry.connection.then((c) => c.close()).catch(() => undefined);
    }, IDLE_CLOSE_MS);
    entry.timer.unref?.();
  }

  async listTools(serverName: string): Promise<DesktopAppConnectorToolSummary[]> {
    const conn = await this.getConnection(serverName);
    const tools = await conn.listTools();
    return tools.map((t) => ({
      name: t.name,
      ...(typeof (t as { description?: unknown }).description === 'string'
        ? { description: (t as { description: string }).description }
        : {}),
      ...('inputSchema' in t ? { inputSchema: (t as { inputSchema?: unknown }).inputSchema } : {}),
    }));
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const conn = await this.getConnection(serverName);
    return conn.callTool(toolName, args);
  }

  async dispose(): Promise<void> {
    const entries = [...this.pool.values()];
    this.pool.clear();
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.timer) clearTimeout(entry.timer);
        const conn = await entry.connection.catch(() => null);
        await conn?.close().catch(() => undefined);
      })
    );
  }
}
