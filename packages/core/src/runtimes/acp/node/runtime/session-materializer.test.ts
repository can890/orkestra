import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScope, type Scope } from '@orkestra/shared/concurrency';
import { deferred } from '@orkestra/shared/testing';
import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  claudeLiveModelOptions,
  claudeModelConfigOption,
  makeAcpHarness,
  makeStartInput,
  recordedClaudeLiveModelOptions,
} from '#runtimes/acp/node/acp-test-support';
import type { AcpConnectionEntry, AcpConnectionSource } from '#runtimes/acp/node/connection/source';
import type { ConversationHandle } from './conversation-handle';
import type { ConfigDimension, ConfigOverrides, SessionRecord } from './conversation-types';
import {
  resolveOrkestraStateDir,
  SessionMaterializer,
  type SessionMaterializerCallbacks,
} from './session-materializer';

describe('SessionMaterializer', () => {
  it('preserves the existing session after a failed load and cleans up its provisional route', async () => {
    const h = makeAcpHarness();
    h.agent.loadSession.mockRejectedValueOnce(new Error('session file is gone'));
    const setup = materializerHarness(h, { effort: 'high', collaborationMode: 'plan' });
    const result = await setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );
    expect(result).toMatchObject({ success: false, error: { type: 'invalid_state' } });
    expect(h.agent.newSession).not.toHaveBeenCalled();
    expect(setup.entry.descriptor.sessionId).toBe('retained-session');
    expect(setup.entry.configOverrides).toEqual({ effort: 'high', collaborationMode: 'plan' });
    expect(setup.discarded).toHaveLength(1);
    expect(setup.loading).toEqual([]);
    await setup.scope.dispose();
    expect(setup.release).toHaveBeenCalledOnce();
  });

  it.each([
    [
      'Claude resource not found',
      Object.assign(new Error('Resource not found: retained-session'), { code: -32002 }),
    ],
    [
      'Codex missing rollout',
      Object.assign(new Error('Internal error'), {
        code: -32603,
        data: { details: 'no rollout found for thread id retained-session' },
      }),
    ],
    ['Kimi missing session', new Error('Session not found')],
    ['Grok missing session', new Error("Session 'retained-session' not found.")],
    ['Antigravity missing session', new Error('Antigravity oturumu bulunamadı.')],
  ])('replaces a never-prompted session the provider cannot find (%s)', async (_name, error) => {
    const h = makeAcpHarness();
    h.agent.loadSession.mockRejectedValueOnce(error);
    h.agent.newSession.mockResolvedValueOnce({ sessionId: 'fresh-session' });
    const setup = materializerHarness(h, {}, {}, { unpromptedSessionId: 'retained-session' });
    try {
      const result = await setup.materialize();

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data.record.cell.acpSessionId).toBe('fresh-session');
      expect(result.data.record.resumeOutcome).toBe('replaced-by-new');
      expect(setup.discarded).toHaveLength(1);
      expect(setup.loading).toEqual([]);
      expect(setup.routes).toContainEqual({
        processOwner: 'claude:/tmp/workspace:1',
        sessionId: 'fresh-session',
        conversationId: 'conv-materializer',
      });
    } finally {
      await setup.scope.dispose();
    }
  });

  it('replaces a never-prompted session when the agent cannot load sessions', async () => {
    const h = makeAcpHarness();
    h.agent.newSession.mockResolvedValueOnce({ sessionId: 'fresh-session' });
    const setup = materializerHarness(
      h,
      {},
      {},
      { unpromptedSessionId: 'retained-session', supportsLoadSession: false }
    );
    try {
      const result = await setup.materialize();

      expect(result).toMatchObject({ success: true });
      expect(h.agent.loadSession).not.toHaveBeenCalled();
      expect(result.success && result.data.record.resumeOutcome).toBe('replaced-by-new');
    } finally {
      await setup.scope.dispose();
    }
  });

  it('keeps refusing a session without the never-prompted proof when the agent cannot load it', async () => {
    const h = makeAcpHarness();
    const setup = materializerHarness(h, {}, {}, { supportsLoadSession: false });
    try {
      expect(await setup.materialize()).toMatchObject({
        success: false,
        error: { type: 'invalid_state' },
      });
      expect(h.agent.newSession).not.toHaveBeenCalled();
    } finally {
      await setup.scope.dispose();
    }
  });

  it('preserves a session that may hold a transcript when the provider cannot find it', async () => {
    const h = makeAcpHarness();
    h.agent.loadSession.mockRejectedValueOnce(
      Object.assign(new Error('Resource not found: retained-session'), { code: -32002 })
    );
    const setup = materializerHarness(h);
    try {
      expect(await setup.materialize()).toMatchObject({
        success: false,
        error: { type: 'invalid_state' },
      });
      expect(h.agent.newSession).not.toHaveBeenCalled();
      expect(setup.entry.descriptor.sessionId).toBe('retained-session');
    } finally {
      await setup.scope.dispose();
    }
  });

  it('logs the sanitized provider explanation carried in JSON-RPC error data', async () => {
    const h = makeAcpHarness();
    const warn = vi.fn();
    h.deps.logger = { ...h.deps.logger, warn };
    const secret = `ghp_${'a'.repeat(36)}`;
    h.agent.loadSession.mockRejectedValueOnce(
      Object.assign(new Error('Internal error'), {
        code: -32600,
        data: `no rollout found; token: ${secret}`,
      })
    );
    const setup = materializerHarness(h);
    try {
      await setup.materializer.materialize(
        setup.entry,
        setup.entry.descriptor,
        1,
        setup.scope,
        setup.controller.signal
      );
      expect(warn).toHaveBeenCalledWith(
        'SessionMaterializer: failed to restore existing session',
        expect.objectContaining({
          sessionId: 'retained-session',
          operation: 'loadSession',
          code: -32600,
          providerMessage: expect.stringContaining('no rollout found'),
        })
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    } finally {
      await setup.scope.dispose();
    }
  });

  it('loads an existing session without creating a replacement', async () => {
    const h = makeAcpHarness();
    h.agent.loadSession.mockResolvedValueOnce({});
    const setup = materializerHarness(h);

    const result = await setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.record.cell.acpSessionId).toBe('retained-session');
    expect(result.data.record.resumeOutcome).toBe('loaded');
    expect(h.agent.newSession).not.toHaveBeenCalled();
    expect(setup.loading).toEqual([]);
    expect(setup.routes).toContainEqual({
      processOwner: 'claude:/tmp/workspace:1',
      sessionId: 'retained-session',
      conversationId: 'conv-materializer',
    });

    await setup.scope.dispose();
  });

  it('rejects a late completion after the caller aborts and invalidates the conversation', async () => {
    const h = makeAcpHarness();
    h.agent.newSession = vi.fn(() => new Promise<never>(() => {}));
    const setup = materializerHarness(h, {}, { sessionId: null });

    const pending = setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );
    await vi.waitFor(() => expect(h.agent.newSession).toHaveBeenCalledTimes(1));
    setup.current.value = false;
    setup.controller.abort(new Error('conversation killed'));

    await expect(pending).resolves.toMatchObject({
      success: false,
      error: { type: 'conversation_not_found' },
    });
    await setup.scope.dispose();
  });

  it('serializes provider load handshakes on one process generation', async () => {
    const h = makeAcpHarness();
    const firstLoad = deferred<Record<string, never>>();
    const secondLoad = deferred<Record<string, never>>();
    h.agent.loadSession
      .mockImplementationOnce(async () => firstLoad.promise)
      .mockImplementationOnce(async () => secondLoad.promise);
    const setup = materializerHarness(h);
    const secondInput = makeStartInput({
      conversationId: 'conv-materializer-2',
      sessionId: 'retained-session-2',
    });
    const secondEntry = {
      conversationId: secondInput.conversationId,
      descriptor: secondInput,
      configOverrides: {},
    } as ConversationHandle;

    const first = setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );
    await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledTimes(1));
    const second = setup.materializer.materialize(
      secondEntry,
      secondEntry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );
    await Promise.resolve();

    expect(h.agent.loadSession).toHaveBeenCalledTimes(1);
    expect(setup.loading).toEqual(['conv-materializer']);
    firstLoad.resolve({});
    await first;
    await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledTimes(2));
    expect(setup.loading).toEqual(['conv-materializer-2']);
    secondLoad.resolve({});
    await second;
    await setup.scope.dispose();
  });

  it('does not serialize new-session requests that need no provisional routing', async () => {
    const h = makeAcpHarness();
    const firstNew = deferred<{ sessionId: string }>();
    const secondNew = deferred<{ sessionId: string }>();
    h.agent.newSession
      .mockImplementationOnce(async () => firstNew.promise)
      .mockImplementationOnce(async () => secondNew.promise);
    const setup = materializerHarness(h, {}, { sessionId: null });
    const secondInput = makeStartInput({
      conversationId: 'conv-materializer-2',
      sessionId: null,
    });
    const secondEntry = {
      conversationId: secondInput.conversationId,
      descriptor: secondInput,
      configOverrides: {},
    } as ConversationHandle;

    const first = setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );
    const second = setup.materializer.materialize(
      secondEntry,
      secondEntry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );

    await vi.waitFor(() => expect(h.agent.newSession).toHaveBeenCalledTimes(2));
    firstNew.resolve({ sessionId: 'new-session-1' });
    secondNew.resolve({ sessionId: 'new-session-2' });
    await Promise.all([first, second]);
    await setup.scope.dispose();
  });

  describe('retained Claude model selections', () => {
    // Model pickers store Claude catalog ids; Claude Code offers the same models under aliases.
    it.each([
      ['claude-sonnet-5-5', 'sonnet'],
      ['claude-opus-5-5', 'opus[1m]'],
      // The Orkestra conductor's automatic choice: the strongest current Claude model.
      ['claude-fable-5-1', 'fable'],
    ])('applies %s to a new session as its live option %s', async (requested, live) => {
      const h = makeAcpHarness();
      h.agent.newSession.mockResolvedValueOnce({
        sessionId: 'session-new',
        configOptions: [claudeModelConfigOption()],
      });
      const setup = materializerHarness(h, { model: requested }, { sessionId: null });
      try {
        const result = await setup.materialize();

        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(h.agent.setSessionConfigOption).toHaveBeenCalledExactlyOnceWith({
          sessionId: 'session-new',
          configId: 'model',
          value: live,
        });
        expect(result.data.record.clearedConfiguration).toEqual({});
        expect(result.data.record.resolvedConfiguration).toEqual({ model: live });
        expect(setup.entry.updateConfig).toHaveBeenCalledWith('model', live);
        expect(setup.entry.configOverrides).toEqual({ model: live });
      } finally {
        await setup.scope.dispose();
      }
    });

    it('applies Fable when the session lists it under its full id with a context hint', async () => {
      const h = makeAcpHarness();
      const options = claudeLiveModelOptions.map((option) =>
        option.id === 'fable' ? { ...option, id: 'claude-fable-5-1[1m]', name: 'Fable' } : option
      );
      h.agent.newSession.mockResolvedValueOnce({
        sessionId: 'session-new',
        configOptions: [claudeModelConfigOption(options)],
      });
      const setup = materializerHarness(h, { model: 'claude-fable-5-1' }, { sessionId: null });
      try {
        const result = await setup.materialize();

        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(h.agent.setSessionConfigOption).toHaveBeenCalledExactlyOnceWith({
          sessionId: 'session-new',
          configId: 'model',
          value: 'claude-fable-5-1[1m]',
        });
        expect(result.data.record.resolvedConfiguration).toEqual({
          model: 'claude-fable-5-1[1m]',
        });
      } finally {
        await setup.scope.dispose();
      }
    });

    it('applies the live option when an existing session is reopened', async () => {
      const h = makeAcpHarness();
      h.agent.loadSession.mockResolvedValueOnce({
        configOptions: [claudeModelConfigOption(claudeLiveModelOptions, 'opus[1m]')],
      });
      const setup = materializerHarness(h, { model: 'claude-sonnet-5-5', effort: 'high' });
      try {
        const result = await setup.materialize();

        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(h.agent.setSessionConfigOption).toHaveBeenCalledExactlyOnceWith({
          sessionId: 'retained-session',
          configId: 'model',
          value: 'sonnet',
        });
        // Effort has no catalog in this session: it is cleared, not resolved.
        expect(result.data.record.clearedConfiguration).toEqual({ effort: 'high' });
        expect(result.data.record.resolvedConfiguration).toEqual({ model: 'sonnet' });
      } finally {
        await setup.scope.dispose();
      }
    });

    it('applies an exact live option id unchanged', async () => {
      const h = makeAcpHarness();
      h.agent.newSession.mockResolvedValueOnce({
        sessionId: 'session-new',
        configOptions: [claudeModelConfigOption()],
      });
      const setup = materializerHarness(h, { model: 'opus[1m]' }, { sessionId: null });
      try {
        const result = await setup.materialize();

        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(h.agent.setSessionConfigOption).toHaveBeenCalledExactlyOnceWith({
          sessionId: 'session-new',
          configId: 'model',
          value: 'opus[1m]',
        });
        expect(result.data.record.resolvedConfiguration).toEqual({});
        expect(result.data.record.clearedConfiguration).toEqual({});
        expect(setup.entry.updateConfig).not.toHaveBeenCalled();
        expect(setup.entry.configOverrides).toEqual({ model: 'opus[1m]' });
      } finally {
        await setup.scope.dispose();
      }
    });

    it('reports a model the session does not offer as unsupported without failing', async () => {
      const h = makeAcpHarness();
      const warn = vi.fn();
      h.deps.logger = { ...h.deps.logger, warn };
      // The older session offers Sonnet 5 only: Sonnet 5.5 must not fall back to it.
      h.agent.newSession.mockResolvedValueOnce({
        sessionId: 'session-new',
        configOptions: [claudeModelConfigOption(recordedClaudeLiveModelOptions)],
      });
      const setup = materializerHarness(h, { model: 'claude-sonnet-5-5' }, { sessionId: null });
      try {
        const result = await setup.materialize();

        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(h.agent.setSessionConfigOption).not.toHaveBeenCalled();
        expect(result.data.record.clearedConfiguration).toEqual({ model: 'claude-sonnet-5-5' });
        expect(result.data.record.resolvedConfiguration).toEqual({});
        expect(setup.entry.clearConfig).toHaveBeenCalledWith('model');
        expect(warn).toHaveBeenCalledWith(
          'SessionMaterializer: retained selection is not offered, clearing',
          {
            conversationId: 'conv-materializer',
            providerId: 'claude',
            dimension: 'model',
            requested: 'claude-sonnet-5-5',
            available: ['default', 'opus[1m]', 'claude-fable-5[1m]', 'sonnet', 'haiku'],
          }
        );
      } finally {
        await setup.scope.dispose();
      }
    });
  });

  describe('lazy MCP hub routing and state dir isolation', () => {
    it('honors ORKESTRA_STATE_DIR and XDG_STATE_HOME precedence over default ~/.local/state/orkestra', () => {
      expect(
        resolveOrkestraStateDir({
          ORKESTRA_STATE_DIR: ' /custom/orkestra-state ',
          XDG_STATE_HOME: '/custom/xdg',
        })
      ).toBe('/custom/orkestra-state');
      expect(
        resolveOrkestraStateDir({
          ORKESTRA_STATE_DIR: '   ',
          XDG_STATE_HOME: '/custom/xdg',
        })
      ).toBe(join('/custom/xdg', 'orkestra'));
      expect(resolveOrkestraStateDir({})).toBe(join(homedir(), '.local', 'state', 'orkestra'));
    });

    it('routes cwd-sensitive servers with cwd and global servers without cwd, honoring ORKESTRA_STATE_DIR and XDG_STATE_HOME', async () => {
      const prevStateDir = process.env.ORKESTRA_STATE_DIR;
      const prevXdgState = process.env.XDG_STATE_HOME;
      const prevHubFile = process.env.ORKESTRA_LAZY_MCP_HUB_FILE;
      const registrations: Array<{
        name: string;
        command: string;
        args: string[];
        cwd?: string;
      }> = [];
      let regCounter = 0;

      const mockHub = createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/mcp/lazy/register') {
          let body = '';
          req.on('data', (chunk) => {
            body += String(chunk);
          });
          req.on('end', () => {
            const parsed = JSON.parse(body) as {
              name: string;
              command: string;
              args: string[];
              cwd?: string;
            };
            registrations.push(parsed);
            const id = ++regCounter;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                url: `http://127.0.0.1:1/mcp/lazy/${id}`,
                headers: { authorization: 'Bearer mock-hub-token' },
              })
            );
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
      const address = mockHub.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const tempRoot = await mkdtemp(join(tmpdir(), 'orkestra-session-mat-hub-'));

      try {
        delete process.env.ORKESTRA_LAZY_MCP_HUB_FILE;

        // 1) Discovery via ORKESTRA_STATE_DIR
        const explicitStateDir = join(tempRoot, 'explicit-state');
        await mkdir(explicitStateDir, { recursive: true });
        await writeFile(
          join(explicitStateDir, 'lazy-mcp-hub.json'),
          JSON.stringify({
            url: `http://127.0.0.1:${port}/mcp/lazy`,
            token: 'mock-hub-token',
            pid: process.pid,
          })
        );
        process.env.ORKESTRA_STATE_DIR = explicitStateDir;
        delete process.env.XDG_STATE_HOME;

        const h1 = makeAcpHarness();
        h1.agent.newSession.mockResolvedValueOnce({ sessionId: 'sess-proj-a' });
        h1.deps.agentHost.readMcpServers = vi.fn(async () => ({
          success: true as const,
          data: [
            {
              name: 'google_drive',
              transport: 'stdio' as const,
              command: 'uvx',
              args: ['workspace-mcp==2.0.0', '--tools', 'drive'],
              enabled: true,
            },
            {
              name: 'data-agent-kit-bq',
              transport: 'stdio' as const,
              command: 'node',
              args: ['/opt/plugin-packs/external/dak.mjs'],
              enabled: true,
            },
            {
              name: 'google-cloud-db-context-engineering',
              transport: 'stdio' as const,
              command: 'uvx',
              args: ['google-cloud-db-context-engineering@0.7.2'],
              enabled: true,
            },
            {
              name: 'local-uvx-tool',
              transport: 'stdio' as const,
              command: 'uvx',
              args: ['--from', './local-mcp', 'serve'],
              enabled: true,
            },
            {
              name: 'local-project-tool',
              transport: 'stdio' as const,
              command: 'node',
              args: ['/opt/local-tool/server.mjs'],
              enabled: true,
            },
          ],
        }));

        const setup1 = materializerHarness(
          h1,
          {},
          { sessionId: null, cwd: '/workspace/project-a' },
          { mcpCapabilities: { http: true, sse: false } }
        );
        try {
          const res1 = await setup1.materialize();
          expect(res1.success).toBe(true);
        } finally {
          await setup1.scope.dispose();
        }

        // 2) Discovery via XDG_STATE_HOME when ORKESTRA_STATE_DIR is unset
        delete process.env.ORKESTRA_STATE_DIR;
        const xdgRoot = join(tempRoot, 'xdg-state');
        await mkdir(join(xdgRoot, 'orkestra'), { recursive: true });
        await writeFile(
          join(xdgRoot, 'orkestra', 'lazy-mcp-hub.json'),
          JSON.stringify({
            url: `http://127.0.0.1:${port}/mcp/lazy`,
            token: 'mock-hub-token',
            pid: process.pid,
          })
        );
        process.env.XDG_STATE_HOME = xdgRoot;

        const h2 = makeAcpHarness();
        h2.agent.newSession.mockResolvedValueOnce({ sessionId: 'sess-proj-b' });
        h2.deps.agentHost.readMcpServers = vi.fn(async () => ({
          success: true as const,
          data: [
            {
              name: 'google_drive',
              transport: 'stdio' as const,
              command: 'uvx',
              args: ['workspace-mcp==2.0.0', '--tools', 'drive'],
              enabled: true,
            },
            {
              name: 'google-cloud-db-context-engineering',
              transport: 'stdio' as const,
              command: 'uvx',
              args: ['google-cloud-db-context-engineering@0.7.2'],
              enabled: true,
            },
            {
              name: 'local-uvx-tool',
              transport: 'stdio' as const,
              command: 'uvx',
              args: ['--from', './local-mcp', 'serve'],
              enabled: true,
            },
            {
              name: 'local-project-tool',
              transport: 'stdio' as const,
              command: 'node',
              args: ['/opt/local-tool/server.mjs'],
              enabled: true,
            },
          ],
        }));

        const setup2 = materializerHarness(
          h2,
          {},
          { sessionId: null, cwd: '/workspace/project-b' },
          { mcpCapabilities: { http: true, sse: false } }
        );
        try {
          const res2 = await setup2.materialize();
          expect(res2.success).toBe(true);
        } finally {
          await setup2.scope.dispose();
        }

        const driveRegs = registrations.filter((r) => r.name === 'google_drive');
        expect(driveRegs).toHaveLength(2);
        expect(driveRegs[0]!.cwd).toBeUndefined();
        expect(driveRegs[1]!.cwd).toBeUndefined();

        const dakReg = registrations.find((r) => r.name === 'data-agent-kit-bq');
        expect(dakReg).toBeDefined();
        expect(dakReg!.cwd).toBeUndefined();

        const dbContextRegs = registrations.filter(
          (r) => r.name === 'google-cloud-db-context-engineering'
        );
        expect(dbContextRegs).toHaveLength(2);
        expect(dbContextRegs[0]!.cwd).toBeUndefined();
        expect(dbContextRegs[1]!.cwd).toBeUndefined();

        const localUvxRegs = registrations.filter((r) => r.name === 'local-uvx-tool');
        expect(localUvxRegs).toHaveLength(2);
        expect(localUvxRegs[0]!.cwd).toBe('/workspace/project-a');
        expect(localUvxRegs[1]!.cwd).toBe('/workspace/project-b');

        const localRegs = registrations.filter((r) => r.name === 'local-project-tool');
        expect(localRegs).toHaveLength(2);
        expect(localRegs[0]!.cwd).toBe('/workspace/project-a');
        expect(localRegs[1]!.cwd).toBe('/workspace/project-b');

        const subagentRegs = registrations.filter((r) => r.name === 'orkestra-subagents');
        expect(subagentRegs).toHaveLength(2);
        expect(subagentRegs[0]!.cwd).toBe('/workspace/project-a');
        expect(subagentRegs[1]!.cwd).toBe('/workspace/project-b');
      } finally {
        if (prevStateDir === undefined) delete process.env.ORKESTRA_STATE_DIR;
        else process.env.ORKESTRA_STATE_DIR = prevStateDir;
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        if (prevHubFile === undefined) delete process.env.ORKESTRA_LAZY_MCP_HUB_FILE;
        else process.env.ORKESTRA_LAZY_MCP_HUB_FILE = prevHubFile;
        mockHub.closeAllConnections();
        await new Promise<void>((resolve) => mockHub.close(() => resolve()));
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });
});

function materializerHarness(
  harness: ReturnType<typeof makeAcpHarness>,
  configOverrides: ConfigOverrides = {},
  inputOverrides: Parameters<typeof makeStartInput>[0] = {},
  options: {
    unpromptedSessionId?: string | null;
    supportsLoadSession?: boolean;
    mcpCapabilities?: { http: boolean; sse: boolean };
  } = {}
) {
  const input = makeStartInput({
    conversationId: 'conv-materializer',
    sessionId: 'retained-session',
    ...inputOverrides,
  });
  const entry = {
    conversationId: input.conversationId,
    descriptor: input,
    configOverrides,
    unpromptedSessionId: options.unpromptedSessionId ?? null,
    updateConfig: vi.fn((dimension: ConfigDimension, value: string) => {
      entry.configOverrides = { ...entry.configOverrides, [dimension]: value };
    }),
    clearConfig: vi.fn((dimension: ConfigDimension) => {
      const { [dimension]: _removed, ...remaining } = entry.configOverrides;
      entry.configOverrides = remaining;
    }),
    clearMode: vi.fn(),
  } as unknown as ConversationHandle & {
    updateConfig: Mock<ConversationHandle['updateConfig']>;
    clearConfig: Mock<ConversationHandle['clearConfig']>;
  };
  const connection: AcpConnectionEntry = {
    key: 'claude:/tmp/workspace',
    generation: 1,
    providerId: 'claude',
    cwd: '/tmp/workspace',
    env: input.env ?? {},
    normalize: (update) => update as never,
    agent: harness.agent,
    supportsLoadSession: options.supportsLoadSession ?? true,
    mcpCapabilities: options.mcpCapabilities ?? { http: false, sse: false },
  };
  const release = vi.fn(async () => {});
  const connections: AcpConnectionSource = {
    acquire: vi.fn(() => ({ ready: async () => connection, release })),
    peek: () => connection,
    invalidate: async () => {},
    dispose: async () => {},
  };
  const scope = createScope({ label: 'session-materializer-test' });
  const controller = new AbortController();
  const current = { value: true };
  const discarded: SessionRecord[] = [];
  const loading: string[] = [];
  const routes: Array<{
    processOwner: string;
    sessionId: string;
    conversationId: string;
  }> = [];
  const callbacks: SessionMaterializerCallbacks = {
    isCurrent: () => current.value,
    onRecordCreated: (record, recordScope) => ownRecord(record, recordScope),
    onRecordChanged: () => {},
    onRecordClosed: () => {},
    discardRecord: (record) => {
      discarded.push(record);
      record.cell.dispose();
    },
    registerRoute: (processOwner, sessionId, conversationId) => {
      routes.push({ processOwner, sessionId, conversationId });
    },
    beginLoad: (processOwner, sessionId, conversationId) => {
      routes.push({ processOwner, sessionId, conversationId });
      loading.push(conversationId);
      return () => {
        const index = loading.indexOf(conversationId);
        if (index >= 0) loading.splice(index, 1);
      };
    },
    onPromptDispatched: () => {},
  };
  const materializer = new SessionMaterializer(
    {
      agentHost: harness.deps.agentHost,
      resolveAttachment: harness.deps.resolveAttachment,
      logger: harness.deps.logger,
    },
    connections,
    callbacks
  );

  return {
    materializer,
    entry,
    scope,
    controller,
    current,
    discarded,
    loading,
    routes,
    release,
    materialize: () =>
      materializer.materialize(entry, entry.descriptor, 1, scope, controller.signal),
  };
}

function ownRecord(record: SessionRecord, scope: Scope): void {
  scope.add(() => {
    record.machineStateBinding.dispose();
    record.cell.dispose();
  });
}
