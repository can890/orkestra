import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logger } from '@orkestra/shared/logger';
import { AGENT_TOOLS_SERVER_HEADER } from './agent-tools-bridge';

export type AgentToolsRpcServer = {
  url: string;
  mcpUrl: string;
  port: number;
  close(): Promise<void>;
};

const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Yalnızca 127.0.0.1'e bağlanan RPC ve Streamable HTTP MCP uç noktası. Her istek bir konuşmaya
 * özel Bearer belirteci taşımalıdır. `/rpc` uzak SSH Unix soketi ve stdio köprüleri için korunur;
 * `/mcp` yerel ajanların doğrudan Streamable HTTP ile bağlanmasını sağlar (sıfır köprü süreci).
 */
export function startAgentToolsRpcServer<Principal>(options: {
  authenticate(token: string, claimedServer: string | null): Principal | null;
  handle(principal: Principal, method: string, params: Record<string, unknown>): Promise<unknown>;
  handleExtraRequest?: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;
  logger: Logger;
}): Promise<AgentToolsRpcServer> {
  const server = createServer((request, response) => {
    void serve(request, response).catch((error) => {
      options.logger.warn('Orkestra ajan araçları: RPC isteği başarısız', {
        error: String(error),
      });
      respond(response, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });

  function authenticateRequest(request: IncomingMessage): Principal | null {
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    const claim = request.headers[AGENT_TOOLS_SERVER_HEADER];
    const claimedServer = typeof claim === 'string' && claim.trim() ? claim.trim() : null;
    return token ? options.authenticate(token, claimedServer) : null;
  }

  async function handleMcpMessage(
    principal: Principal,
    raw: unknown
  ): Promise<Record<string, unknown> | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }
    const message = raw as { id?: unknown; method?: unknown; params?: unknown };
    // JSON-RPC bildirimlerinde (`notifications/initialized`, `notifications/cancelled` vb.) yanıt yok.
    if (message.id === undefined || message.id === null) {
      return null;
    }
    const id = message.id;
    const method = typeof message.method === 'string' ? message.method : '';
    const params =
      message.params && typeof message.params === 'object' && !Array.isArray(message.params)
        ? (message.params as Record<string, unknown>)
        : {};
    try {
      switch (method) {
        case 'initialize': {
          const info = (await options.handle(principal, 'describe', {})) as {
            name?: unknown;
            instructions?: unknown;
          };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion:
                typeof params.protocolVersion === 'string' && params.protocolVersion
                  ? params.protocolVersion
                  : '2025-06-18',
              capabilities: { tools: { listChanged: false } },
              serverInfo: {
                name: typeof info?.name === 'string' && info.name ? info.name : 'orkestra',
                version: '1.0.0',
              },
              ...(typeof info?.instructions === 'string' && info.instructions
                ? { instructions: info.instructions }
                : {}),
            },
          };
        }
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list': {
          const info = (await options.handle(principal, 'describe', {})) as { tools?: unknown };
          return {
            jsonrpc: '2.0',
            id,
            result: { tools: Array.isArray(info?.tools) ? info.tools : [] },
          };
        }
        case 'tools/call': {
          try {
            const callArgs =
              params.arguments &&
              typeof params.arguments === 'object' &&
              !Array.isArray(params.arguments)
                ? (params.arguments as Record<string, unknown>)
                : {};
            const res = (await options.handle(principal, 'call', {
              name: params.name,
              arguments: callArgs,
            })) as { content?: unknown; text?: unknown; isError?: unknown };
            const content = Array.isArray(res?.content)
              ? res.content
              : [{ type: 'text', text: String(res?.text ?? '') }];
            return {
              jsonrpc: '2.0',
              id,
              result: { content, isError: Boolean(res?.isError) },
            };
          } catch (error) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: errorText(error) }],
                isError: true,
              },
            };
          }
        }
        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          };
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: errorText(error) },
      };
    }
  }

  async function serveMcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === 'GET') {
      if (!response.headersSent) {
        response.writeHead(405, { allow: 'POST, DELETE' });
        response.end();
      }
      return;
    }
    if (request.method === 'DELETE') {
      const principal = authenticateRequest(request);
      if (principal === null) {
        respond(response, 403, { error: 'Forbidden' });
        return;
      }
      respond(response, 200, {});
      return;
    }
    if (request.method !== 'POST') {
      if (!response.headersSent) {
        response.writeHead(405, { allow: 'POST, DELETE' });
        response.end();
      }
      return;
    }
    const principal = authenticateRequest(request);
    if (principal === null) {
      respond(response, 403, { error: 'Forbidden' });
      return;
    }
    const body = await readBody(request);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      respond(response, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        respond(response, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }
      const results = (await Promise.all(parsed.map((item) => handleMcpMessage(principal, item)))).filter(
        (item): item is Record<string, unknown> => item !== null
      );
      if (results.length === 0) {
        if (!response.headersSent) {
          response.writeHead(202);
          response.end();
        }
        return;
      }
      respond(response, 200, results);
      return;
    }
    const result = await handleMcpMessage(principal, parsed);
    if (result === null) {
      if (!response.headersSent) {
        response.writeHead(202);
        response.end();
      }
      return;
    }
    respond(response, 200, result);
  }

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pathname = (request.url ?? '/').split('?')[0] || '/';
    if (pathname === '/mcp') {
      await serveMcp(request, response);
      return;
    }
    if (pathname === '/rpc') {
      if (request.method !== 'POST') {
        respond(response, 404, { error: 'Not found' });
        return;
      }
      const principal = authenticateRequest(request);
      if (principal === null) {
        respond(response, 403, { error: 'Forbidden' });
        return;
      }
      const body = await readBody(request);
      const parsed = JSON.parse(body) as { method?: unknown; params?: unknown };
      if (typeof parsed.method !== 'string') {
        respond(response, 400, { error: 'method is required' });
        return;
      }
      const params =
        parsed.params && typeof parsed.params === 'object'
          ? (parsed.params as Record<string, unknown>)
          : {};
      respond(response, 200, await options.handle(principal, parsed.method, params));
      return;
    }
    if (options.handleExtraRequest && (await options.handleExtraRequest(request, response))) {
      return;
    }
    respond(response, 404, { error: 'Not found' });
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      // Uzun bekleme çağrıları için Node'un varsayılan istek zaman aşımlarını kapat.
      server.requestTimeout = 0;
      server.headersTimeout = 60_000;
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/rpc`,
        mcpUrl: `http://127.0.0.1:${port}/mcp`,
        port,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body is too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function respond(response: ServerResponse, status: number, payload: unknown): void {
  if (response.headersSent) return;
  const body = JSON.stringify(payload ?? null);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}
