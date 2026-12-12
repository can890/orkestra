import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { McpServer } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import {
  buildBuiltinSubagentsMcpRegistration,
  createBuiltinSubagentsParentConfiguration,
  shareColabServerWithSubagents,
  SUBAGENTS_COLAB_MCP_ENV,
} from './builtin-subagents-mcp';

describe('shareColabServerWithSubagents', () => {
  const colab: McpServer = {
    name: 'orkestra-colab',
    command: '/Apps/Sovra',
    args: ['bridge.cjs'],
    env: [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'ORKESTRA_TOOLS_TOKEN', value: 'tok' },
    ],
  };
  const subagents: McpServer = {
    name: 'orkestra-subagents',
    command: '/Apps/Sovra',
    args: ['subagents.mjs'],
    env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }],
  };

  it('hands the conversation Colab server to the subagent bridge', () => {
    const out = shareColabServerWithSubagents([subagents, colab]);
    const bridge = out[0] as Extract<McpServer, { command: string }>;
    const shared = bridge.env.find((entry) => entry.name === SUBAGENTS_COLAB_MCP_ENV);
    expect(JSON.parse(shared!.value)).toEqual({
      command: '/Apps/Sovra',
      args: ['bridge.cjs'],
      env: { ELECTRON_RUN_AS_NODE: '1', ORKESTRA_TOOLS_TOKEN: 'tok' },
    });
    expect(out[1]).toBe(colab);
    // Tekrar uygulanınca değişken çoğalmaz.
    const again = shareColabServerWithSubagents(out)[0] as Extract<McpServer, { command: string }>;
    expect(again.env.filter((entry) => entry.name === SUBAGENTS_COLAB_MCP_ENV)).toHaveLength(1);
  });

  it('leaves the list unchanged when either server is missing', () => {
    expect(shareColabServerWithSubagents([subagents])).toEqual([subagents]);
    expect(shareColabServerWithSubagents([colab])).toEqual([colab]);
  });
});

it.skipIf(process.platform === 'win32')(
  'tells subagents that Colab is active and wires the Colab tools into Claude subagents',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'orkestra-subagent-colab-test-'));
    const home = join(directory, 'home');
    await mkdir(join(home, '.local', 'bin'), { recursive: true });
    // Sahte claude: aldığı argümanları ve bağlanan MCP dosyasını yanıt olarak döndürür.
    const cli = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const at = args.indexOf('--mcp-config');
const mcp = at === -1 ? null : fs.readFileSync(args[at + 1], 'utf8');
console.log(JSON.stringify({ type: 'result', result: JSON.stringify({ args, mcp }) }));
`;
    await writeFile(join(home, '.local', 'bin', 'claude'), cli, { mode: 0o700 });
    const stateFile = join(directory, 'runtime-state.json');
    const registration = buildBuiltinSubagentsMcpRegistration({ stateDir: directory });
    const bridge = spawn(process.execPath, registration.args ?? [], {
      env: {
        ...process.env,
        ...registration.env,
        HOME: home,
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        ORKESTRA_SUBAGENTS_DIR: join(directory, 'runs'),
        ORKESTRA_SUBAGENTS_ROUTING_FILE: join(directory, 'missing-routing.json'),
        SOVRA_COLAB_STATE_FILE: stateFile,
        SOVRA_COLAB_WORK_STATE_FILE: join(directory, 'work-slot.json'),
        [SUBAGENTS_COLAB_MCP_ENV]: JSON.stringify({
          command: '/Apps/Sovra',
          args: ['bridge.cjs'],
          env: { ORKESTRA_TOOLS_TOKEN: 'tok', 'BAD KEY': 'x' },
        }),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
    async function run(id: number) {
      bridge.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'run_subagent',
            arguments: { prompt: 'Run the tests', cwd: directory, provider: 'claude' },
          },
        }) + '\n'
      );
      const line = await lines.next();
      if (line.done) throw new Error('The MCP bridge closed before responding');
      const result = JSON.parse(line.value).result;
      expect(result.isError, result.content[0]?.text).toBe(false);
      return JSON.parse(JSON.parse(result.content[0].text).response) as {
        args: string[];
        mcp: string | null;
      };
    }

    try {
      // Colab kapalı: alt ajan eskisi gibi çalışır.
      const idle = await run(1);
      expect(idle.args.at(-1)).toBe('Run the tests');
      expect(idle.mcp).toBeNull();

      await writeFile(
        stateFile,
        JSON.stringify({ status: { activeSession: true, phase: 'compute_only' } })
      );
      const active = await run(2);
      const prompt = active.args.at(-1)!;
      expect(prompt).toContain('[Sovra] Google Colab compute is ACTIVE (mode: hybrid)');
      expect(prompt).toContain('rg, grep, fd, find');
      expect(prompt).toContain('colab_project_run');
      expect(prompt.endsWith('Run the tests')).toBe(true);
      expect(JSON.parse(active.mcp!)).toEqual({
        mcpServers: {
          'orkestra-colab': {
            type: 'stdio',
            command: '/Apps/Sovra',
            args: ['bridge.cjs'],
            env: { ORKESTRA_TOOLS_TOKEN: 'tok' },
          },
        },
      });
      // Geçici MCP dosyası alt ajan bitince silinir.
      expect(existsSync(active.args[active.args.indexOf('--mcp-config') + 1]!)).toBe(false);

      await writeFile(
        stateFile,
        JSON.stringify({
          status: { activeSession: true, phase: 'compute_only', offloadMode: 'colab_all' },
        })
      );
      const strictAll = await run(3);
      const strictPrompt = strictAll.args.at(-1)!;
      expect(strictPrompt).toContain('[Sovra] Google Colab compute is ACTIVE (mode: colab_all)');
      expect(strictPrompt).toContain('Run EVERY shell command on Colab');
      expect(strictPrompt).toContain('colab_project_run');

      await writeFile(
        stateFile,
        JSON.stringify({
          status: { activeSession: true, phase: 'compute_only', offloadMode: 'off' },
        })
      );
      const offMode = await run(4);
      expect(offMode.args.at(-1)).toBe('Run the tests');
      expect(offMode.mcp).toBeNull();

      await writeFile(
        stateFile,
        JSON.stringify({
          status: { activeSession: true, phase: 'compute_only', autoOffloadEnabled: false },
        })
      );
      const paused = await run(5);
      expect(paused.args.at(-1)).toBe('Run the tests');
      expect(paused.mcp).toBeNull();
    } finally {
      bridge.kill();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform === 'win32')(
  'passes the current parent model and bounded effort to the delegated CLI',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'orkestra-subagent-bridge-test-'));
    const configuration = createBuiltinSubagentsParentConfiguration({
      model: 'gemini-4-neon-medium',
      effort: 'medium',
    });
    const cli = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('gemini-4-neon-medium\\tGemini Neon Medium\\ngemini-4-neon-xhigh\\tGemini Neon XHigh\\ngemini-4-carbon-xhigh\\tGemini Carbon XHigh\\ngemini-4-carbon-high\\tGemini Carbon High');
} else {
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: args.join('\\n') } }));
}
`;
    const executable = join(directory, 'agy');
    await writeFile(executable, cli, { mode: 0o700 });
    const registration = buildBuiltinSubagentsMcpRegistration({
      stateDir: directory,
      parentProvider: 'antigravity',
      parentConfigurationPath: configuration.path,
    });
    const bridge = spawn(process.execPath, registration.args ?? [], {
      env: {
        ...process.env,
        ...registration.env,
        ORKESTRA_AGY_EXECUTABLE: executable,
        ORKESTRA_SUBAGENTS_DIR: join(directory, 'runs'),
        ORKESTRA_SUBAGENTS_ROUTING_FILE: join(directory, 'missing-routing.json'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
    async function run(id: number, argumentsOverride: Record<string, unknown> = {}) {
      bridge.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'run_subagent',
            arguments: { prompt: 'Test delegation', cwd: directory, ...argumentsOverride },
          },
        }) + '\n'
      );
      const line = await lines.next();
      if (line.done) throw new Error('The MCP bridge closed before responding');
      const result = JSON.parse(line.value).result;
      expect(result.isError, result.content[0]?.text).toBe(false);
      return JSON.parse(result.content[0].text);
    }

    try {
      const medium = await run(1);
      expect(medium).toMatchObject({ modelSlug: 'gemini-4-neon-medium', effort: 'medium' });
      expect(medium.response).toContain('--effort\nmedium');

      configuration.update({ model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
      const xhigh = await run(2);
      expect(xhigh).toMatchObject({ modelSlug: 'gemini-4-neon-xhigh', effort: 'xhigh' });
      expect(xhigh.response).toContain('--effort\nxhigh');

      configuration.update({ model: 'gemini-pro-orchestrator-neon', effort: 'ultra' });
      const native = await run(3, {
        provider: 'antigravity',
        model: 'gemini-4-neon-medium',
        effort: 'max',
      });
      expect(native).toMatchObject({ modelSlug: 'gemini-4-neon-medium', effort: 'max' });
      expect(native.response).toContain('--effort\nmax');
    } finally {
      bridge.kill();
      configuration.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
