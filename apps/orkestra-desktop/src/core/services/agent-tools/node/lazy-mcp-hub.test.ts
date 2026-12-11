import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAgentToolsRpcServer, type AgentToolsRpcServer } from './agent-tools-rpc-server';
import { LazyStdioMcpHub, MAX_REGISTRY_ENTRIES } from './lazy-mcp-hub';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

async function writeFakeStdioServer(dir: string) {
  const spawnLog = join(dir, 'spawns.log');
  const script = join(dir, 'fake-mcp.mjs');
  await writeFile(
    script,
    `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

appendFileSync(${JSON.stringify(spawnLog)}, process.pid + '\\n');

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined || msg.id === null) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'fake-heavy-mcp', version: '2.0.0' },
        instructions: 'Use fake tools.',
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{ name: 'echo_value', description: 'Echo', inputSchema: { type: 'object', properties: {} } }],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const delay = Number(msg.params?.arguments?.delayMs || 0);
    const value = String(msg.params?.arguments?.value ?? '');
    const text =
      value === '__cwd__'
        ? 'pid=' + process.pid + ':cwd=' + process.cwd()
        : 'pid=' + process.pid + ':' + value;
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text }],
          isError: false,
        },
      }) + '\\n');
    }, delay);
    return;
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: 'Unknown method' },
  }) + '\\n');
});
`
  );
  return { script, spawnLog };
}

async function spawnCount(spawnLog: string): Promise<number> {
  const text = await readFile(spawnLog, 'utf8').catch(() => '');
  return text.trim() ? text.trim().split('\n').length : 0;
}

describe('LazyStdioMcpHub', () => {
  let dir: string;
  let stateDir: string;
  let server: AgentToolsRpcServer;
  let hub: LazyStdioMcpHub;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'orkestra-lazy-mcp-hub-'));
    stateDir = join(dir, 'state');
    let hubRef: LazyStdioMcpHub | null = null;
    server = await startAgentToolsRpcServer({
      authenticate: () => null,
      handle: async () => ({}),
      handleExtraRequest: async (req, res) => (hubRef ? hubRef.handleHttpRequest(req, res) : false),
      logger: logger as never,
    });
    hub = new LazyStdioMcpHub({
      stateDir,
      baseUrl: `http://127.0.0.1:${server.port}/mcp/lazy`,
      idleUnloadMs: 120,
      logger: logger as never,
    });
    hubRef = hub;
    await hub.writeDiscoveryFile();
  });

  afterEach(async () => {
    await hub.dispose();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('caches initialize/tools/list for zero-spawn subsequent sessions, shares one child, and unloads idle children', async () => {
    const fake = await writeFakeStdioServer(dir);

    // Unauthorized register rejected
    const denied = await fetch(`${hub.baseUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: JSON.stringify({ name: 'fake', command: process.execPath, args: [fake.script] }),
    });
    expect(denied.status).toBe(403);

    // Register via HTTP
    const regRes = await fetch(`${hub.baseUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hub.token}` },
      body: JSON.stringify({
        name: 'fake-heavy',
        command: process.execPath,
        args: [fake.script],
        env: { FOO: '1' },
      }),
    });
    expect(regRes.status).toBe(200);
    const registered = (await regRes.json()) as {
      key: string;
      schemaCacheKey: string;
      url: string;
      headers: Record<string, string>;
    };
    const mcpHeaders = { 'content-type': 'application/json', ...registered.headers };

    // GET -> 405, DELETE -> 200, notification -> 202 (without spawning!)
    expect((await fetch(registered.url, { method: 'GET', headers: mcpHeaders })).status).toBe(405);
    expect((await fetch(registered.url, { method: 'DELETE', headers: mcpHeaders })).status).toBe(200);
    expect(
      (
        await fetch(registered.url, {
          method: 'POST',
          headers: mcpHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        })
      ).status
    ).toBe(202);
    expect(await spawnCount(fake.spawnLog)).toBe(0);

    // First initialize + tools/list warms disk cache (1 spawn)
    const init1 = await fetch(registered.url, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    }).then((r) => r.json());
    expect(init1).toMatchObject({
      result: {
        serverInfo: { name: 'fake-heavy-mcp', version: '2.0.0' },
        instructions: 'Use fake tools.',
      },
    });
    const list1 = await fetch(registered.url, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    }).then((r) => r.json());
    expect(list1.result.tools).toHaveLength(1);
    expect(await spawnCount(fake.spawnLog)).toBe(1);

    const cacheFile = join(stateDir, 'lazy-mcp-cache', `${registered.schemaCacheKey}.json`);
    expect((await stat(cacheFile)).mode & 0o777).toBe(0o600);

    // Wait for idle unload
    await vi.waitFor(() => expect(hub.hasRunningChild(registered.key)).toBe(false), {
      timeout: 3_000,
    });

    // Warm cache: initialize + tools/list return with ZERO new child spawns!
    const init2 = await fetch(registered.url, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }),
    }).then((r) => r.json());
    const list2 = await fetch(registered.url, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }),
    }).then((r) => r.json());
    expect(init2.result.serverInfo.name).toBe('fake-heavy-mcp');
    expect(list2.result.tools[0].name).toBe('echo_value');
    expect(hub.hasRunningChild(registered.key)).toBe(false);
    expect(await spawnCount(fake.spawnLog)).toBe(1);

    // Concurrent tools/call share ONE single spawned child
    const [callA, callB] = await Promise.all([
      fetch(registered.url, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'agent-a',
          method: 'tools/call',
          params: { name: 'echo_value', arguments: { value: 'alpha', delayMs: 40 } },
        }),
      }).then((r) => r.json()),
      fetch(registered.url, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'agent-b',
          method: 'tools/call',
          params: { name: 'echo_value', arguments: { value: 'beta', delayMs: 10 } },
        }),
      }).then((r) => r.json()),
    ]);
    expect(callA.id).toBe('agent-a');
    expect(callB.id).toBe('agent-b');
    const textA = callA.result.content[0].text as string;
    const textB = callB.result.content[0].text as string;
    expect(textA).toMatch(/^pid=\d+:alpha$/);
    expect(textB).toMatch(/^pid=\d+:beta$/);
    // Both agents hit the exact same backend PID
    expect(textA.split(':')[0]).toBe(textB.split(':')[0]);
    expect(await spawnCount(fake.spawnLog)).toBe(2);

    // Idle unload kicks in again after both calls finish
    await vi.waitFor(() => expect(hub.hasRunningChild(registered.key)).toBe(false), {
      timeout: 3_000,
    });
  });

  it('executes cwd-sensitive servers in spec.cwd while global servers omit cwd and share one process', async () => {
    const fake = await writeFakeStdioServer(dir);
    const projectA = join(dir, 'project-a');
    const projectB = join(dir, 'project-b');
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });
    const [realA, realB, realHome] = await Promise.all([
      realpath(projectA),
      realpath(projectB),
      realpath(homedir()),
    ]);

    const regA = hub.register({
      name: 'orkestra-subagents',
      command: process.execPath,
      args: [fake.script],
      cwd: projectA,
    });
    const regB = hub.register({
      name: 'orkestra-subagents',
      command: process.execPath,
      args: [fake.script],
      cwd: projectB,
    });
    expect(regA.key).not.toBe(regB.key);

    const callCwd = async (reg: { url: string; headers: Record<string, string> }, id: string) => {
      const res = await fetch(reg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...reg.headers },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'echo_value', arguments: { value: '__cwd__' } },
        }),
      }).then((r) => r.json());
      return res.result.content[0].text as string;
    };

    const [outA, outB] = await Promise.all([callCwd(regA, 'a'), callCwd(regB, 'b')]);
    expect(outA).toMatch(new RegExp(`^pid=\\d+:cwd=${escapeRegExp(realA)}$`));
    expect(outB).toMatch(new RegExp(`^pid=\\d+:cwd=${escapeRegExp(realB)}$`));
    expect(outA.split(':')[0]).not.toBe(outB.split(':')[0]);

    // Global server omits cwd -> shares one single process running in homedir() (never /)
    const global1 = hub.register({
      name: 'google_drive',
      command: process.execPath,
      args: [fake.script],
    });
    const global2 = hub.register({
      name: 'google_drive',
      command: process.execPath,
      args: [fake.script],
    });
    expect(global1.key).toBe(global2.key);

    const [outG1, outG2] = await Promise.all([callCwd(global1, 'g1'), callCwd(global2, 'g2')]);
    expect(outG1).toMatch(new RegExp(`^pid=\\d+:cwd=${escapeRegExp(realHome)}$`));
    expect(outG2).toMatch(new RegExp(`^pid=\\d+:cwd=${escapeRegExp(realHome)}$`));
    expect(outG1.split(':')[0]).toBe(outG2.split(':')[0]);
  });

  it('shares schemaCacheKey across orkestra-subagents registrations with different ephemeral env and cwd (0 spawn on 2nd registration, 1 disk cache file)', async () => {
    const fake = await writeFakeStdioServer(dir);
    const projectA = join(dir, 'proj-1');
    const projectB = join(dir, 'proj-2');
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });

    const reg1 = hub.register({
      name: 'orkestra-subagents',
      command: process.execPath,
      args: [fake.script],
      cwd: projectA,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        ORKESTRA_SUBAGENTS_PARENT_CONFIG: join(
          tmpdir(),
          'orkestra-subagents-parent-conv1',
          'configuration.json'
        ),
        ORKESTRA_CONVERSATION_ID: 'conv-1',
        ORKESTRA_COLAB_TOKEN: 'token-1',
        ORKESTRA_TOOLS_TOKEN: 'tools-1',
      },
    });

    const headers1 = { 'content-type': 'application/json', ...reg1.headers };
    const init1 = await fetch(reg1.url, {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    }).then((r) => r.json());
    const list1 = await fetch(reg1.url, {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    }).then((r) => r.json());
    expect(init1.result.serverInfo.name).toBe('fake-heavy-mcp');
    expect(list1.result.tools).toHaveLength(1);
    expect(await spawnCount(fake.spawnLog)).toBe(1);

    // 2nd registration: different cwd and different ephemeral per-conversation env vars
    const reg2 = hub.register({
      name: 'orkestra-subagents',
      command: process.execPath,
      args: [fake.script],
      cwd: projectB,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        ORKESTRA_SUBAGENTS_PARENT_CONFIG: join(
          tmpdir(),
          'orkestra-subagents-parent-conv2',
          'configuration.json'
        ),
        ORKESTRA_CONVERSATION_ID: 'conv-2',
        ORKESTRA_COLAB_TOKEN: 'token-2',
        ORKESTRA_TOOLS_TOKEN: 'tools-2',
      },
    });

    expect(reg2.key).not.toBe(reg1.key);
    expect(reg2.schemaCacheKey).toBe(reg1.schemaCacheKey);

    const headers2 = { 'content-type': 'application/json', ...reg2.headers };
    const init2 = await fetch(reg2.url, {
      method: 'POST',
      headers: headers2,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize', params: {} }),
    }).then((r) => r.json());
    const list2 = await fetch(reg2.url, {
      method: 'POST',
      headers: headers2,
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    }).then((r) => r.json());

    expect(init2.result.serverInfo.name).toBe('fake-heavy-mcp');
    expect(list2.result.tools[0].name).toBe('echo_value');
    expect(hub.hasRunningChild(reg2.key)).toBe(false);
    expect(await spawnCount(fake.spawnLog)).toBe(1);

    const cacheFiles = (await readdir(join(stateDir, 'lazy-mcp-cache'))).filter((f) =>
      f.endsWith('.json')
    );
    expect(cacheFiles).toEqual([`${reg1.schemaCacheKey}.json`]);
  });

  it('evicts oldest idle entries past MAX_REGISTRY_ENTRIES using LRU order', () => {
    const keys: string[] = [];
    for (let i = 0; i < MAX_REGISTRY_ENTRIES; i += 1) {
      const reg = hub.register({
        name: `idle-server-${i}`,
        command: process.execPath,
        args: [`/fake/server-${i}.mjs`],
      });
      keys.push(reg.key);
    }
    expect(hub.registrySize).toBe(MAX_REGISTRY_ENTRIES);

    // Touch entry 0 so entry 1 becomes the least-recently-used idle entry.
    hub.register({
      name: 'idle-server-0',
      command: process.execPath,
      args: ['/fake/server-0.mjs'],
    });

    for (let i = MAX_REGISTRY_ENTRIES; i < MAX_REGISTRY_ENTRIES + 16; i += 1) {
      const reg = hub.register({
        name: `idle-server-${i}`,
        command: process.execPath,
        args: [`/fake/server-${i}.mjs`],
      });
      keys.push(reg.key);
    }

    expect(hub.registrySize).toBeLessThanOrEqual(MAX_REGISTRY_ENTRIES);
    expect(hub.registrySize).toBe(MAX_REGISTRY_ENTRIES);
    // Entry 0 was touched, so it survived; entries 1..16 were oldest idle and got evicted.
    expect(hub.hasRegisteredEntry(keys[0]!)).toBe(true);
    for (let i = 1; i <= 16; i += 1) {
      expect(hub.hasRegisteredEntry(keys[i]!)).toBe(false);
    }
    // Newest entries remain registered.
    expect(hub.hasRegisteredEntry(keys[keys.length - 1]!)).toBe(true);
  });
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
