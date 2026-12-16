import {
  CINETIC_VERSION,
  DEFAULT_CINETIC_SETTINGS,
  type CineticRuntimeStatus,
  type CineticSettings,
  type CineticSetupResult,
} from '@core/features/cinetic/api/cinetic-model';
import type {
  AgentToolCallResult,
  ConversationToolContext,
} from '@core/services/agent-tools/api/agent-tools';
import type {
  AgentToolServer,
  AgentToolsBridgeHost,
} from '@core/services/agent-tools/node/agent-tools-host';
import { hostRef, LOCAL_HOST_REF, type HostRef } from '@orkestra/core/primitives/host/api';
import { describe, expect, it, vi } from 'vitest';
import { CineticAgentTools } from './cinetic-agent-tools';
import type { CineticService } from './cinetic-service';
import {
  CINETIC_MCP_SERVER_NAME,
  type CINETIC_TOOLS,
  CINETIC_TOOLS_INSTRUCTIONS,
  CINETIC_TOOLS_SERVER_ID,
} from './cinetic-tool-definitions';

const sampleStatus: CineticRuntimeStatus = {
  version: CINETIC_VERSION,
  enabled: true,
  autoTrigger: true,
  autoSyncSkills: true,
  bundledAvailable: true,
  skillDir: '/app/resources/cinetic-studio',
  scriptsDir: '/app/resources/cinetic-studio/scripts',
  venvDir: '/home/user/.local/share/sovra-cinetic/venv',
  python: {
    available: true,
    path: '/home/user/.local/share/sovra-cinetic/venv/bin/python',
    version: '3.12.5',
    isManagedVenv: true,
  },
  ffmpeg: {
    available: true,
    path: '/opt/homebrew/bin/ffmpeg',
    ffprobePath: '/opt/homebrew/bin/ffprobe',
    version: 'ffmpeg version 7.1',
  },
  deps: {
    ready: true,
    installed: ['numpy', 'scipy', 'skia-python', 'uharfbuzz', 'opencv-python-headless'],
    missing: [],
  },
  syncedAgents: ['universal', 'claude'],
  ready: true,
  message: null,
  checkedAt: 1_734_000_000_000,
};

function createHarness(initialSettings: CineticSettings = { ...DEFAULT_CINETIC_SETTINGS }) {
  let settings = initialSettings;
  let registration: AgentToolServer | null = null;

  const tools: AgentToolsBridgeHost = {
    register: vi.fn((reg: AgentToolServer) => {
      registration = reg;
      return () => {
        registration = null;
      };
    }),
    bridgeServer: vi.fn(async ({ name, token, serverId }) => ({
      name,
      command: '/app/Orkestra',
      args: ['--bridge'],
      env: { TOKEN: token, SERVER_ID: serverId ?? '' },
    })),
  };

  const cinetic: Pick<
    CineticService,
    'status' | 'ensureReady' | 'loadGuide' | 'suggestSound' | 'runTool'
  > = {
    status: vi.fn(async () => sampleStatus),
    ensureReady: vi.fn(
      async (): Promise<CineticSetupResult> => ({
        ok: true,
        status: sampleStatus,
        installedPackages: ['numpy'],
        syncedAgents: ['universal'],
        message: 'Hazır',
      })
    ),
    loadGuide: vi.fn(async (guide) => ({
      ok: true,
      guide,
      path: `/app/resources/cinetic-studio/${guide}.md`,
      content: `# Guide ${guide}`,
      runtimeHeader: '[Cinetic v3 Runtime]\n- depsReady: true',
    })),
    suggestSound: vi.fn(async () => ({
      ok: true,
      output: 'Track 1 — Electronic Pulse',
      error: null,
    })),
    runTool: vi.fn(async ({ tool, cwd }) => ({
      ok: true,
      exitCode: 0,
      timedOut: false,
      stdout: `ran ${tool}`,
      stderr: '',
      pythonPath: sampleStatus.python.path,
      scriptPath: `/app/resources/cinetic-studio/scripts/${tool}.py`,
      cwd,
    })),
  };

  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  const agentTools = new CineticAgentTools({
    tools,
    cinetic,
    settings: async () => settings,
    logger,
  });

  const setSettings = (next: CineticSettings) => {
    settings = next;
  };

  const getRegistration = (): AgentToolServer => {
    if (!registration) throw new Error('Registration missing');
    return registration;
  };

  return { agentTools, tools, cinetic, setSettings, getRegistration };
}

function makeContext(
  host: HostRef = LOCAL_HOST_REF,
  workspacePath: string | null = '/Users/test/project'
): ConversationToolContext {
  return {
    conversationId: 'conv-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    workspaceId: 'ws-1',
    host,
    workspacePath,
  };
}

describe('CineticAgentTools', () => {
  it('attaches orkestra-cinetic MCP server only for local hosts when enabled', async () => {
    const { agentTools, setSettings } = createHarness();

    const localEnabled = await agentTools.conversationMcpServers(makeContext(LOCAL_HOST_REF));
    expect(localEnabled).toHaveLength(1);
    expect(localEnabled[0].name).toBe(CINETIC_MCP_SERVER_NAME);
    expect(localEnabled[0].env?.SERVER_ID).toBe(CINETIC_TOOLS_SERVER_ID);

    const remoteHost = hostRef('remote', 'conn-1');
    expect(await agentTools.conversationMcpServers(makeContext(remoteHost))).toEqual([]);

    setSettings({ ...DEFAULT_CINETIC_SETTINGS, enabled: false });
    expect(await agentTools.conversationMcpServers(makeContext(LOCAL_HOST_REF))).toEqual([]);

    agentTools.dispose();
  });

  it('describes the MCP server and exposes all 5 Cinetic tools', async () => {
    const { agentTools, getRegistration } = createHarness();
    const servers = await agentTools.conversationMcpServers(makeContext());
    const token = servers[0].env?.TOKEN ?? '';
    const reg = getRegistration();

    expect(reg.authenticate(token)).toBe('conv-1');
    expect(reg.authenticate('invalid-token')).toBeNull();

    const described = (await reg.handle('conv-1', 'describe', {})) as {
      name: string;
      instructions: string;
      tools: typeof CINETIC_TOOLS;
    };
    expect(described.name).toBe(CINETIC_MCP_SERVER_NAME);
    expect(described.instructions).toBe(CINETIC_TOOLS_INSTRUCTIONS);
    expect(described.tools.map((t) => t.name)).toEqual([
      'cinetic_status',
      'cinetic_ensure_ready',
      'cinetic_load_guide',
      'cinetic_suggest_sound',
      'cinetic_run_tool',
    ]);
  });

  it('handles all 5 MCP tool calls and validates arguments', async () => {
    const { agentTools, cinetic, getRegistration } = createHarness();
    await agentTools.conversationMcpServers(makeContext(LOCAL_HOST_REF, '/Users/test/workspace'));
    const reg = getRegistration();

    // 1. cinetic_status
    const statusRes = (await reg.handle('conv-1', 'call', {
      name: 'cinetic_status',
      arguments: { refresh: true },
    })) as AgentToolCallResult;
    expect(cinetic.status).toHaveBeenCalledWith(true);
    expect(statusRes.isError).toBeUndefined();
    expect(statusRes.content[0].type === 'text' ? statusRes.content[0].text : '').toContain(
      '"ready": true'
    );

    // 2. cinetic_ensure_ready
    const readyRes = (await reg.handle('conv-1', 'call', {
      name: 'cinetic_ensure_ready',
      arguments: { force_reinstall: true },
    })) as AgentToolCallResult;
    expect(cinetic.ensureReady).toHaveBeenCalledWith({ forceReinstall: true });
    expect(readyRes.isError).toBeUndefined();

    // 3. cinetic_load_guide
    const guideRes = (await reg.handle('conv-1', 'call', {
      name: 'cinetic_load_guide',
      arguments: { guide: 'effects' },
    })) as AgentToolCallResult;
    expect(cinetic.loadGuide).toHaveBeenCalledWith('effects');
    expect(guideRes.isError).toBeUndefined();
    expect(guideRes.content[0].type === 'text' ? guideRes.content[0].text : '').toContain(
      '[Cinetic v3 Runtime]'
    );

    const invalidGuide = (await reg.handle('conv-1', 'call', {
      name: 'cinetic_load_guide',
      arguments: { guide: 'unknown' },
    })) as AgentToolCallResult;
    expect(invalidGuide.isError).toBe(true);

    // 4. cinetic_suggest_sound
    const soundRes = (await reg.handle('conv-1', 'call', {
      name: 'cinetic_suggest_sound',
      arguments: { kind: 'music', query: 'pulse', shortlist: 2, avoid: ['old'] },
    })) as AgentToolCallResult;
    expect(cinetic.suggestSound).toHaveBeenCalledWith({
      kind: 'music',
      query: 'pulse',
      prefer: undefined,
      match: undefined,
      avoid: ['old'],
      shortlist: 2,
    });
    expect(soundRes.isError).toBeUndefined();

    const invalidSound = (await reg.handle('conv-1', 'call', {
      name: 'cinetic_suggest_sound',
      arguments: { kind: 'voice' },
    })) as AgentToolCallResult;
    expect(invalidSound.isError).toBe(true);

    // 5. cinetic_run_tool (uses workspacePath default cwd and converts timeout_seconds)
    const runRes = (await reg.handle('conv-1', 'call', {
      name: 'cinetic_run_tool',
      arguments: { tool: 'tempo', args: ['cut.mp4'], timeout_seconds: 45 },
    })) as AgentToolCallResult;
    expect(cinetic.runTool).toHaveBeenCalledWith({
      tool: 'tempo',
      args: ['cut.mp4'],
      cwd: '/Users/test/workspace',
      timeoutMs: 45_000,
    });
    expect(runRes.isError).toBeUndefined();

    const badCwd = (await reg.handle('conv-1', 'call', {
      name: 'cinetic_run_tool',
      arguments: { tool: 'tempo', cwd: 'relative/dir' },
    })) as AgentToolCallResult;
    expect(badCwd.isError).toBe(true);

    const badTool = (await reg.handle('conv-1', 'call', {
      name: 'cinetic_run_tool',
      arguments: { tool: 'rm_rf' },
    })) as AgentToolCallResult;
    expect(badTool.isError).toBe(true);

    const unknownTool = (await reg.handle('conv-1', 'call', {
      name: 'cinetic_nonexistent',
      arguments: {},
    })) as AgentToolCallResult;
    expect(unknownTool.isError).toBe(true);

    await expect(reg.handle('conv-1', 'unsupported', {})).rejects.toThrow('Unknown method');
  });
});
