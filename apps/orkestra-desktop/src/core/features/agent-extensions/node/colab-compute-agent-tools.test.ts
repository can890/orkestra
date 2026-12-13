import { hostRef, LOCAL_HOST_REF } from '@orkestra/core/primitives/host/api';
import { noopLogger } from '@orkestra/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import type { ReadColabHostLoad } from './colab-host-profile';

vi.mock('@orkestra/plugins/agents', () => ({
  getColabQwenStatus: vi.fn(),
  refreshColabQwenStatus: vi.fn(),
  ensureColabQwenReady: vi.fn(),
  stopColabQwenRuntime: vi.fn(),
  stopColabAiEngine: vi.fn(),
  startColabAiEngine: vi.fn(),
  startColabComputeVm: vi.fn(),
  updateColabComputeConfig: vi.fn(),
  execOnColab: vi.fn(),
  runProjectOnColab: vi.fn(),
  runMacProject: vi.fn(),
  supportsMacWorker: vi.fn(),
  startColabJob: vi.fn(),
  startColabWorkSlot: vi.fn(),
  stopColabWorkSlot: vi.fn(),
  getColabWorkSlotStatus: vi.fn(),
  getColabJobStatus: vi.fn(),
  stopColabJob: vi.fn(),
  uploadToColab: vi.fn(),
  downloadFromColab: vi.fn(),
  closeColabWorkspace: vi.fn(),
  getDefaultColabWorkSlotId: vi.fn(),
  getPrimaryColabWorkspaceId: vi.fn(),
  listColabWorkSlots: vi.fn(),
  listColabWorkspaceJobs: vi.fn(),
  resolveColabWorkspaceRef: vi.fn(),
  resolveAutoScaledColabTarget: vi.fn(),
  setDefaultColabWorkSlot: vi.fn(),
  uploadHostPathToColab: vi.fn(),
  downloadColabPathToHost: vi.fn(),
  ensureColabToolboxForWorkspace: vi.fn(),
}));

vi.mock('@orkestra/plugins/media-studio', () => ({
  getMediaStudioStatus: vi.fn(),
  startMediaStudioGeneration: vi.fn(),
}));

import {
  COLAB_MCP_SERVER_NAME,
  COLAB_TOOLS_SERVER_ID,
  ColabComputeAgentTools,
  type ColabComputeActions,
} from './colab-compute-agent-tools';

type BridgeHandler = (
  conversationId: string,
  method: string,
  params: Record<string, unknown>
) => Promise<unknown>;

type ToolCallOutput = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
};

const EXPECTED_TOOL_NAMES = [
  'colab_status',
  'colab_route',
  'colab_project_run',
  'colab_exec',
  'colab_job_start',
  'colab_job_status',
  'colab_job_stop',
  'colab_upload',
  'colab_download',
  'colab_ai_control',
  'colab_machine_control',
  'colab_studio_status',
  'colab_studio_generate',
];

function makeSampleStatus(overrides: Record<string, unknown> = {}) {
  return {
    phase: 'running',
    variant: 'original',
    stageLabel: 'Colab G4 · Orijinal',
    balanceUnits: 2388,
    usageRatePerHour: 12.4,
    activeSession: true,
    tunnelOpen: true,
    serverHealthy: true,
    error: null,
    updatedAt: 1_700_000_000_000,
    aiStatus: 'running',
    autoOffloadEnabled: true,
    computeIdleTimeoutMinutes: 30,
    aiIdleTimeoutMinutes: 60,
    lastComputeActivityAt: 1_700_000_000_000,
    lastAiActivityAt: 1_700_000_000_000,
    computeIdleRemainingSec: 1800,
    aiIdleRemainingSec: 3120,
    activeComputeJobs: 0,
    hardware: {
      gpuName: 'NVIDIA RTX PRO 6000',
      gpuShort: 'G4',
      vramTotalMb: 98304,
      vramUsedMb: 41984,
      gpuUtilPct: 14,
      cpuCores: 12,
      ramGb: 85,
    },
    vmGuardActive: true,
    autoStopNotice: null,
    machine: null,
    measuredRatesPerHour: {},
    sessionStartBalance: null,
    account: null,
    session: null,
    accounts: [],
    family: 'qwen',
    ...overrides,
  };
}

const WORK_SLOTS = [
  { id: 'sovra-is', session: 'sovra-is', active: true, machine: 'L4' },
  { id: 'sovra-is-2', session: 'sovra-is-2', active: true, machine: 'A100' },
];

function fakeSshProxy(connectionId: string, connected = true) {
  return {
    connectionId,
    isConnected: connected,
    client: {},
    execScript: vi.fn(async () => ({ exitCode: 0, stdout: 'huawei\n', stderr: '' })),
  };
}

const SAMPLE_HOST_LOAD = {
  level: 'healthy' as const,
  cpuCores: 10,
  load1m: 1.5,
  loadPerCore: 0.15,
  totalMemGb: 24,
  availableMemGb: 14.2,
  freeMemRatio: 0.59,
  summary: 'Host healthy (load 1.50/10, 14.2/24 GB free)',
  measuredAt: 1_700_000_000_000,
};

function createHarness(
  actionOverrides: Partial<ColabComputeActions> = {},
  providers: Record<string, string> = {},
  sshProxies: Record<string, ReturnType<typeof fakeSshProxy>> = {},
  readHostLoad: ReadColabHostLoad = (remote) =>
    remote
      ? {
          ...SAMPLE_HOST_LOAD,
          cpuCores: remote.cpuCores,
          totalMemGb: remote.totalMemBytes / 1024 ** 3,
        }
      : SAMPLE_HOST_LOAD,
  allowMacWorker?: (id: string) => Promise<boolean>
) {
  let registeredHandler: BridgeHandler | undefined;
  let registeredAuthenticate: ((token: string) => string | null) | undefined;
  const unregister = vi.fn();

  const toolsHost = {
    register: vi.fn(
      (spec: {
        id: string;
        authenticate: (token: string) => string | null;
        handle: BridgeHandler;
      }) => {
        registeredHandler = spec.handle;
        registeredAuthenticate = spec.authenticate;
        return unregister;
      }
    ),
    bridgeServer: vi.fn(
      async (opts: { name: string; host: unknown; token: string; serverId: string }) => ({
        name: opts.name,
        command: 'node',
        args: ['bridge.mjs'],
        env: { TOKEN: opts.token },
      })
    ),
  };

  const actions: ColabComputeActions = {
    getColabQwenStatus: vi.fn(() =>
      makeSampleStatus()
    ) as ColabComputeActions['getColabQwenStatus'],
    refreshColabQwenStatus: vi.fn(async () =>
      makeSampleStatus({ balanceUnits: 2380 })
    ) as ColabComputeActions['refreshColabQwenStatus'],
    ensureColabQwenReady: vi.fn(async (opts) =>
      makeSampleStatus({ variant: opts?.variant ?? 'original' })
    ) as ColabComputeActions['ensureColabQwenReady'],
    stopColabQwenRuntime: vi.fn(async () =>
      makeSampleStatus({
        phase: 'stopped',
        activeSession: false,
        aiStatus: 'stopped',
        tunnelOpen: false,
        serverHealthy: false,
      })
    ) as ColabComputeActions['stopColabQwenRuntime'],
    stopColabAiEngine: vi.fn(async () =>
      makeSampleStatus({ phase: 'compute_only', aiStatus: 'stopped', serverHealthy: false })
    ) as ColabComputeActions['stopColabAiEngine'],
    startColabAiEngine: vi.fn(async (opts) =>
      makeSampleStatus({
        phase: 'running',
        aiStatus: 'running',
        variant: opts?.variant ?? 'original',
      })
    ) as ColabComputeActions['startColabAiEngine'],
    startColabComputeVm: vi.fn(async () =>
      makeSampleStatus({ phase: 'compute_only', aiStatus: 'stopped', serverHealthy: false })
    ) as ColabComputeActions['startColabComputeVm'],
    updateColabComputeConfig: vi.fn((patch) =>
      makeSampleStatus({ ...patch })
    ) as ColabComputeActions['updateColabComputeConfig'],
    execOnColab: vi.fn(async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' })),
    supportsMacWorker: vi.fn(() => true),
    runMacProject: vi.fn(async () => ({
      sync: { uploadedFiles: 1, uploadedBytes: 8, durationMs: 1 },
      result: {
        ok: true,
        stdout: 'mac-ready',
        stderr: '',
        session: 'mac',
        durationMs: 40,
        exitCode: 0,
      },
      downloads: [],
    })),
    runProjectOnColab: vi.fn(async () => ({
      sync: { remoteDir: '/content/projects/app-1234abcd', uploadedFiles: 3 },
      result: { exitCode: 0, stdout: 'tests ok\n', stderr: '' },
    })) as unknown as ColabComputeActions['runProjectOnColab'],
    startColabJob: vi.fn(async () => ({ jobId: 'job-42', status: 'running' })),
    startColabWorkSlot: vi.fn(async (opts: { machine: string; account?: string }) => ({
      active: true,
      machine: opts.machine,
      account: opts.account ?? null,
    })),
    stopColabWorkSlot: vi.fn(async () => ({ active: false })),
    getColabWorkSlotStatus: vi.fn(() => ({ active: false, machine: null })),
    getColabJobStatus: vi.fn(async () => ({
      jobs: [{ jobId: 'job-42', status: 'running', tail: 'step 1/10' }],
    })),
    stopColabJob: vi.fn(async (jobId) => ({ jobId, stopped: true })),
    uploadToColab: vi.fn(async () => ({ remotePath: '/content/data.tar', bytes: 1024 })),
    downloadFromColab: vi.fn(async () => ({ localPath: '/tmp/out.mp4', bytes: 2048 })),
    uploadHostPathToColab: vi.fn(async (opts: { localPath: string }) => ({
      ok: true,
      localPath: opts.localPath,
      remotePath: '/content/work/clip.mp4',
      host: 'huawei',
    })),
    downloadColabPathToHost: vi.fn(async (opts: { localPath: string }) => ({
      ok: true,
      localPath: opts.localPath,
      host: 'huawei',
    })),
    ensureColabToolboxForWorkspace: vi.fn(async () => true),
    listColabWorkSlots: vi.fn(() => WORK_SLOTS),
    getDefaultColabWorkSlotId: vi.fn(() => 'sovra-is'),
    resolveAutoScaledColabTarget: vi.fn(() => ({
      session: 'sovra-is',
      autoRouted: false,
      autoScaledSlot: false,
      triggeredScale: false,
      bottleneckReason: null,
      route: { target: 'colab', session: 'sovra-is', kind: 'parallel', reason: 'ready' } as const,
    })),
    resolveColabWorkspaceRef: vi.fn((ref: string | null | undefined) => {
      const wanted = ref?.trim().toLowerCase();
      if (wanted === 'main') return { kind: 'main' as const, session: 'qwen4' };
      const slot = WORK_SLOTS.find((s) => s.id === ref || s.machine.toLowerCase() === wanted);
      return slot ? { kind: 'work' as const, slot: slot as never } : null;
    }) as unknown as ColabComputeActions['resolveColabWorkspaceRef'],
    setDefaultColabWorkSlot: vi.fn(() => null),
    closeColabWorkspace: vi.fn(
      async (slotId: string, options?: { moveJobsTo?: string | null }) => ({
        slotId,
        movedTo: options?.moveJobsTo ?? null,
        moved: [],
        failed: [],
      })
    ),
    listColabWorkspaceJobs: vi.fn(async () => [
      { workspaceId: 'sovra-is', label: 'L4', jobs: [{ jobId: 'job-1', name: 'render' }] },
    ]),
    getMediaStudioStatus: vi.fn(async () => ({
      phase: 'ready',
      comfyRunning: true,
      comfyVersion: 'v0.48.0',
      installedPresetIds: ['flux2-dev-fp8'],
      freeDiskGb: 160,
    })),
    startMediaStudioGeneration: vi.fn(async (req) => ({
      id: 'studio-job-1',
      mode: req.mode,
      presetId: req.presetId,
      status: 'queued',
    })),
    ...actionOverrides,
  };

  const service = new ColabComputeAgentTools({
    tools: toolsHost as never,
    logger: noopLogger,
    actions,
    resolveConversationProvider: async (conversationId) => providers[conversationId] ?? null,
    getSshProxy: (connectionId) => sshProxies[connectionId] as never,
    readHostLoad,
    ...(allowMacWorker ? { allowMacWorker } : {}),
  });

  const callTool = async (
    conversationId: string,
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<ToolCallOutput> =>
    (await registeredHandler!(conversationId, 'call', {
      name,
      arguments: args,
    })) as ToolCallOutput;

  return {
    service,
    toolsHost,
    actions,
    unregister,
    describe: (conversationId: string) =>
      registeredHandler!(conversationId, 'describe', {}) as Promise<{
        name: string;
        instructions: string;
        tools: Array<{ name: string }>;
      }>,
    authenticate: (token: string) => registeredAuthenticate!(token),
    callTool,
  };
}

describe('ColabComputeAgentTools', () => {
  it('registers orkestra-colab and exposes all compute tools for both local and remote SSH conversations', async () => {
    const {
      service,
      toolsHost,
      unregister,
      describe: describeServer,
      authenticate,
    } = createHarness();

    expect(toolsHost.register).toHaveBeenCalledWith(
      expect.objectContaining({ id: COLAB_TOOLS_SERVER_ID })
    );

    const localServers = await service.conversationMcpServers({
      conversationId: 'conv-local',
      projectId: 'proj-1',
      taskId: 'task-1',
      workspaceId: 'ws-1',
      host: LOCAL_HOST_REF,
      workspacePath: '/Users/test/repo',
    });
    expect(localServers).toHaveLength(1);
    expect(localServers[0]!.name).toBe(COLAB_MCP_SERVER_NAME);
    expect(authenticate(localServers[0]!.env!.TOKEN!)).toBe('conv-local');

    const remoteServers = await service.conversationMcpServers({
      conversationId: 'conv-remote',
      projectId: 'proj-2',
      taskId: 'task-2',
      workspaceId: 'ws-2',
      host: hostRef('remote', 'huawei-ssh'),
      workspacePath: '/home/selim/project',
    });
    expect(remoteServers).toHaveLength(1);
    expect(remoteServers[0]!.name).toBe(COLAB_MCP_SERVER_NAME);
    expect(authenticate(remoteServers[0]!.env!.TOKEN!)).toBe('conv-remote');

    for (const convId of ['conv-local', 'conv-remote']) {
      const desc = await describeServer(convId);
      expect(desc.name).toBe(COLAB_MCP_SERVER_NAME);
      expect(desc.tools.map((t) => t.name)).toEqual(EXPECTED_TOOL_NAMES);
      expect(desc.instructions).toContain('colab_exec');
      expect(desc.instructions).toContain('colab_project_run');
      expect(desc.instructions).toContain('HYBRID ROUTING DEFAULT');
      expect(desc.instructions).toContain('colab_all');
      expect(desc.instructions).toContain('hostLoad');
      expect(desc.instructions).toContain('PARALLEL EXECUTION (NO QUEUING)');
      expect(desc.instructions).toContain('closes it 10 min after its jobs finish');
      expect(desc.instructions).toContain('colab_ai_control');
      expect(desc.instructions).toContain('2 hours');
      expect(desc.instructions).toContain('up to 12 hours');
    }

    service.dispose();
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  it('routes project runs and file transfers of remote SSH conversations through that machine', async () => {
    const proxy = fakeSshProxy('huawei-ssh');
    const { service, actions, callTool } = createHarness({}, {}, { 'huawei-ssh': proxy });
    await service.conversationMcpServers({
      conversationId: 'conv-remote',
      projectId: 'proj-2',
      taskId: 'task-2',
      workspaceId: 'ws-2',
      host: hostRef('remote', 'huawei-ssh'),
      workspacePath: '/home/selim/project',
    });

    const run = await callTool('conv-remote', 'colab_project_run', {
      local_dir: '/home/selim/project',
      command: 'pnpm test',
    });
    expect(run.isError).toBeUndefined();
    const runArgs = vi.mocked(actions.runProjectOnColab).mock.calls[0]![0];
    expect(runArgs.localDir).toBe('/home/selim/project');
    expect(runArgs.host).toMatchObject({ id: 'ssh:huawei-ssh', label: 'huawei' });

    const up = await callTool('conv-remote', 'colab_upload', {
      local_path: '/home/selim/project/clip.mp4',
    });
    expect(up.isError).toBeUndefined();
    expect(actions.uploadHostPathToColab).toHaveBeenCalledWith(
      expect.objectContaining({ localPath: '/home/selim/project/clip.mp4' })
    );
    expect(actions.uploadToColab).not.toHaveBeenCalled();

    const down = await callTool('conv-remote', 'colab_download', {
      remote_path: '/content/out.mp4',
      local_path: '/home/selim/project/out.mp4',
    });
    expect(down.isError).toBeUndefined();
    expect(actions.downloadColabPathToHost).toHaveBeenCalledWith(
      expect.objectContaining({ remotePath: '/content/out.mp4' })
    );
    expect(actions.downloadFromColab).not.toHaveBeenCalled();
    // Makine adı bir kez, yük bilgisi yönlendirme öncesinde ayrıca sorulur.
    expect(proxy.execScript.mock.calls).toHaveLength(2);
    expect(proxy.execScript).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('/proc/meminfo'),
      expect.anything()
    );
    service.dispose();
  });

  it('keeps local conversations on the Mac paths and explains a disconnected remote machine', async () => {
    const { service, actions, callTool } = createHarness(
      {},
      {},
      { 'huawei-ssh': fakeSshProxy('huawei-ssh', false) }
    );
    await service.conversationMcpServers({
      conversationId: 'conv-local',
      projectId: 'proj-1',
      taskId: 'task-1',
      workspaceId: 'ws-1',
      host: LOCAL_HOST_REF,
      workspacePath: '/Users/test/repo',
    });
    await service.conversationMcpServers({
      conversationId: 'conv-remote',
      projectId: 'proj-2',
      taskId: 'task-2',
      workspaceId: 'ws-2',
      host: hostRef('remote', 'huawei-ssh'),
      workspacePath: '/home/selim/project',
    });

    await callTool('conv-local', 'colab_upload', { local_path: '/Users/test/repo/a.bin' });
    expect(actions.uploadToColab).toHaveBeenCalledTimes(1);
    await callTool('conv-local', 'colab_project_run', {
      local_dir: '/Users/test/repo',
      command: 'ls',
    });
    expect(vi.mocked(actions.runProjectOnColab).mock.calls[0]![0].host).toBeUndefined();

    const offline = await callTool('conv-remote', 'colab_project_run', {
      local_dir: '/home/selim/project',
      command: 'ls',
    });
    expect(offline.isError).toBe(true);
    expect(offline.content[0]!.text).toContain('not connected');
    expect(actions.runProjectOnColab).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('prepares the Colab toolbox on the targeted workspace before running commands', async () => {
    const { service, actions, callTool } = createHarness();
    await callTool('conv-1', 'colab_exec', { command: 'rg foo', workspace: 'A100' });
    expect(actions.ensureColabToolboxForWorkspace).toHaveBeenCalledWith('sovra-is-2');
    expect(actions.execOnColab).toHaveBeenCalledTimes(1);

    await callTool('conv-1', 'colab_job_start', { command: 'ffmpeg -i a.mp4 b.mp4' });
    await callTool('conv-1', 'colab_project_run', { local_dir: '/repo', command: 'pnpm test' });
    expect(actions.ensureColabToolboxForWorkspace).toHaveBeenCalledTimes(3);

    // Kurulum başarısız olsa da komut çalışır.
    vi.mocked(actions.ensureColabToolboxForWorkspace).mockResolvedValueOnce(false);
    const res = await callTool('conv-1', 'colab_exec', { command: 'echo hi' });
    expect(res.isError).toBeUndefined();
    expect(actions.execOnColab).toHaveBeenCalledTimes(2);
    service.dispose();
  });

  it('handles colab_status for both cached and live refresh reads', async () => {
    const { service, actions, callTool } = createHarness();

    const cached = await callTool('conv-1', 'colab_status', {});
    expect(cached.isError).toBeUndefined();
    expect(actions.getColabQwenStatus).toHaveBeenCalledTimes(1);
    expect(actions.refreshColabQwenStatus).not.toHaveBeenCalled();
    expect(JSON.parse(cached.content[0]!.text)).toMatchObject({
      balanceUnits: 2388,
      offloadMode: 'hybrid',
      hostLoad: {
        level: 'healthy',
        cpuCores: 10,
        load1m: 1.5,
      },
    });

    const live = await callTool('conv-1', 'colab_status', { refresh: true });
    expect(live.isError).toBeUndefined();
    expect(actions.refreshColabQwenStatus).toHaveBeenCalledTimes(1);
    expect(JSON.parse(live.content[0]!.text)).toMatchObject({
      balanceUnits: 2380,
      offloadMode: 'hybrid',
      hostLoad: { level: 'healthy' },
    });

    service.dispose();
  });

  it('derives offloadMode fallback in colab_status and safely returns null hostLoad on error', async () => {
    const { service, callTool } = createHarness(
      {
        getColabQwenStatus: vi.fn(() =>
          makeSampleStatus({ autoOffloadEnabled: false })
        ) as ColabComputeActions['getColabQwenStatus'],
      },
      {},
      {},
      () => {
        throw new Error('sensor unavailable');
      }
    );

    const res = await callTool('conv-1', 'colab_status', {});
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({
      offloadMode: 'off',
      hostLoad: null,
    });

    service.dispose();
  });

  it('plans on the SSH project computer and never syncs or runs commands for local decisions', async () => {
    const proxy = fakeSshProxy('remote');
    proxy.execScript
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'huawei', stderr: '' })
      .mockResolvedValue({
        exitCode: 0,
        stdout: '14\n2.0\n15728640\n7340032\nIntel Core Ultra 5\n',
        stderr: '',
      });
    const { service, callTool, actions } = createHarness({}, {}, { remote: proxy });
    await service.conversationMcpServers({
      conversationId: 'ssh',
      projectId: 'p',
      taskId: 't',
      workspaceId: 'w',
      host: hostRef('remote', 'remote'),
      workspacePath: '/home/app',
    });
    vi.mocked(actions.resolveAutoScaledColabTarget).mockReturnValue({
      session: 'l',
      autoRouted: false,
      autoScaledSlot: false,
      triggeredScale: true,
      bottleneckReason: null,
      route: { target: 'local', kind: 'build', reason: 'prepare' },
    });
    const result = await callTool('ssh', 'colab_project_run', {
      command: 'cargo build',
      local_dir: '/home/app',
    });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      executed: false,
      target: 'local',
      preparing: true,
    });
    expect(actions.resolveAutoScaledColabTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'cargo build',
        projectHost: expect.objectContaining({
          cpuCores: 14,
          cpuModel: 'Intel Core Ultra 5',
          totalMemGb: 15,
        }),
      })
    );
    expect(actions.runProjectOnColab).not.toHaveBeenCalled();
    expect(actions.ensureColabToolboxForWorkspace).not.toHaveBeenCalled();
    expect(proxy.execScript.mock.calls.flat().join(' ')).not.toContain('cargo build');
    const plan = await callTool('ssh', 'colab_route', {
      command: 'cargo build',
      local_dir: '/home/app',
      last_local_seconds: 90,
      remaining_seconds: 30,
      overhead_seconds: 20,
    });
    expect(JSON.parse(plan.content[0]!.text)).toMatchObject({ executed: false });
    expect(actions.resolveAutoScaledColabTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({
        triggerScale: false,
        timing: { localSeconds: 90, remainingSeconds: 30, overheadSeconds: 20 },
      })
    );
    const invalid = await callTool('ssh', 'colab_route', { command: 'pnpm build', memory_gb: -2 });
    expect(invalid.isError).toBe(true);
    const manual = await callTool('ssh', 'colab_project_run', {
      command: 'cargo build',
      local_dir: '/home/app',
      workspace: 'A100',
    });
    expect(manual.isError).toBeUndefined();
    expect(actions.runProjectOnColab).toHaveBeenCalledWith(
      expect.objectContaining({ session: 'sovra-is-2' })
    );
    service.dispose();
  });

  it('reserves concurrent project slots before sync and releases reservations on failure', async () => {
    const { service, actions, callTool } = createHarness();
    const counts: number[] = [];
    vi.mocked(actions.resolveAutoScaledColabTarget).mockImplementation((opts) => {
      const occupied = opts?.preparing?.get('g') ?? 0;
      counts.push(occupied);
      const session = occupied ? 'v' : 'g';
      return {
        session,
        autoRouted: true,
        autoScaledSlot: false,
        triggeredScale: false,
        bottleneckReason: null,
        route: { target: 'colab', session, kind: 'build', reason: 'test' },
      };
    });
    vi.mocked(actions.runProjectOnColab).mockRejectedValueOnce(new Error('sync failed'));
    const launch = () =>
      callTool('conv', 'colab_project_run', { local_dir: '/repo', command: 'pnpm build' });
    await Promise.all([launch(), launch()]);
    await launch();
    expect(counts).toEqual([0, 1, 0]);
    expect(
      vi.mocked(actions.ensureColabToolboxForWorkspace).mock.calls.map(([session]) => session)
    ).toEqual(['g', 'v', 'g']);
    service.dispose();
  });

  it('executes portable commands from an approved SSH workspace on the desktop, not on Colab', async () => {
    const proxy = fakeSshProxy('peer');
    proxy.execScript
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'huawei', stderr: '' })
      .mockResolvedValue({
        exitCode: 0,
        stdout: '18\n1.0\n15728640\n7340032\nIntel(R) Core(TM) Ultra 5 125H\n',
        stderr: '',
      });
    const approved = vi.fn(async (id: string) => id === 'peer');
    const { service, callTool, actions } = createHarness(
      {},
      {},
      { peer: proxy },
      undefined,
      approved
    );
    await service.conversationMcpServers({
      conversationId: 'one',
      projectId: 'p',
      taskId: 't',
      workspaceId: 'w',
      host: hostRef('remote', 'peer'),
      workspacePath: '/remote/work',
    });
    vi.mocked(actions.resolveAutoScaledColabTarget).mockImplementation((opts) => ({
      session: 'l',
      autoRouted: false,
      autoScaledSlot: false,
      triggeredScale: false,
      bottleneckReason: null,
      route: {
        target: opts?.mac && !opts.sourceOnly ? 'mac' : 'local',
        kind: 'single',
        reason: 'selected',
      },
    }));
    const args = { command: 'python3 check.py', local_dir: '/remote/work/sub' };
    const checked = await callTool('one', 'colab_route', args);
    expect(JSON.parse(checked.content[0]!.text)).toMatchObject({ target: 'mac', executed: false });
    expect(actions.runMacProject).not.toHaveBeenCalled();
    const result = await callTool('one', 'colab_project_run', args);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      routing: { target: 'mac' },
      result: { stdout: 'mac-ready' },
    });
    expect(actions.runMacProject).toHaveBeenCalledWith(
      expect.objectContaining({
        root: '/remote/work',
        localDir: args.local_dir,
        command: args.command,
      })
    );
    expect(actions.resolveAutoScaledColabTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        projectHost: expect.objectContaining({ cpuCores: 18 }),
        mac: expect.objectContaining({ host: expect.objectContaining({ cpuCores: 10 }) }),
      })
    );
    expect(actions.ensureColabToolboxForWorkspace).not.toHaveBeenCalled();
    expect(actions.runProjectOnColab).not.toHaveBeenCalled();
    for (const override of [
      { local_dir: '/remote/work-alt' },
      { local_dir: '/remote/work/../other' },
      { command: 'systemctl status demo' },
      { command: 'git status' },
    ]) {
      const denied = await callTool('one', 'colab_project_run', { ...args, ...override });
      expect(JSON.parse(denied.content[0]!.text)).toMatchObject({
        target: 'local',
        executed: false,
      });
    }
    approved.mockResolvedValue(false);
    await callTool('one', 'colab_project_run', args);
    expect(actions.runMacProject).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('keeps Mac background jobs scoped to the requesting conversation', async () => {
    const proxy = fakeSshProxy('remote');
    const { service, callTool, actions } = createHarness(
      {},
      {},
      { remote: proxy },
      undefined,
      async () => true
    );
    await service.conversationMcpServers({
      conversationId: 'a',
      projectId: 'p',
      taskId: 't',
      workspaceId: 'w',
      host: hostRef('remote', 'remote'),
      workspacePath: '/home/app',
    });
    vi.mocked(actions.resolveAutoScaledColabTarget).mockReturnValue({
      session: 'l',
      autoRouted: false,
      autoScaledSlot: false,
      triggeredScale: false,
      bottleneckReason: null,
      route: { target: 'mac', kind: 'build', reason: 'ready' },
    });
    vi.mocked(actions.runMacProject).mockImplementation(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        })
    );
    const launched = await callTool('a', 'colab_project_run', {
      command: 'make -j2',
      local_dir: '/home/app',
      background: true,
    });
    const { job } = JSON.parse(launched.content[0]!.text);
    expect(job.session).toBe('mac');
    const op = async (owner: string, name: string) =>
      JSON.parse((await callTool(owner, name, { job_id: job.jobId })).content[0]!.text);
    expect((await op('a', 'colab_job_status')).job.status).toBe('running');
    expect((await op('b', 'colab_job_status')).job).toBeNull();
    expect((await op('b', 'colab_job_stop')).stopped).toBe(false);
    expect((await op('a', 'colab_job_stop')).stopped).toBe(true);
    expect(actions.stopColabJob).not.toHaveBeenCalled();
    service.dispose();
  });

  it('validates and delegates colab_project_run', async () => {
    const { service, actions, callTool } = createHarness();

    const missingDir = await callTool('conv-1', 'colab_project_run', { command: 'pnpm test' });
    expect(missingDir.isError).toBe(true);
    const missingCmd = await callTool('conv-1', 'colab_project_run', { local_dir: '/repo' });
    expect(missingCmd.isError).toBe(true);
    const badDownload = await callTool('conv-1', 'colab_project_run', {
      local_dir: '/repo',
      command: 'make',
      download: 'dist',
    });
    expect(badDownload.isError).toBe(true);
    expect(actions.runProjectOnColab).not.toHaveBeenCalled();

    const res = await callTool('conv-1', 'colab_project_run', {
      local_dir: '/repo',
      command: 'pnpm test',
      timeout_seconds: 120,
      download: ['coverage'],
    });
    expect(res.isError).toBeUndefined();
    expect(actions.runProjectOnColab).toHaveBeenCalledWith({
      localDir: '/repo',
      command: 'pnpm test',
      session: 'sovra-is',
      download: ['coverage'],
      timeoutSec: 120,
    });
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({
      sync: { remoteDir: '/content/projects/app-1234abcd' },
    });

    service.dispose();
  });

  it('validates and delegates colab_exec', async () => {
    const { service, actions, callTool } = createHarness();

    const missing = await callTool('conv-1', 'colab_exec', {});
    expect(missing.isError).toBe(true);
    expect(actions.execOnColab).not.toHaveBeenCalled();

    const badMode = await callTool('conv-1', 'colab_exec', {
      command: 'nvidia-smi',
      mode: 'ruby',
    });
    expect(badMode.isError).toBe(true);

    const badEnv = await callTool('conv-1', 'colab_exec', {
      command: 'nvidia-smi',
      env: { NUM: 123 },
    });
    expect(badEnv.isError).toBe(true);

    const res = await callTool('conv-1', 'colab_exec', {
      script: 'import torch\nprint(torch.cuda.is_available())',
      mode: 'python',
      cwd: '/content/work',
      env: { CUDA_VISIBLE_DEVICES: '0' },
      timeout_seconds: 120,
    });
    expect(res.isError).toBeUndefined();
    expect(actions.execOnColab).toHaveBeenCalledWith({
      session: 'sovra-is',
      script: 'import torch\nprint(torch.cuda.is_available())',
      mode: 'python',
      cwd: '/content/work',
      env: { CUDA_VISIBLE_DEVICES: '0' },
      timeoutSec: 120,
    });
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ exitCode: 0, stdout: 'ok\n' });

    service.dispose();
  });

  it('handles colab_job_start, colab_job_status, and colab_job_stop', async () => {
    const { service, actions, callTool } = createHarness();

    const missingStart = await callTool('conv-1', 'colab_job_start', { label: 'empty' });
    expect(missingStart.isError).toBe(true);

    const started = await callTool('conv-1', 'colab_job_start', {
      command: 'python train.py',
      mode: 'shell',
      cwd: '/content/train',
      env: { EPOCHS: '5' },
      label: 'train-run',
    });
    expect(started.isError).toBeUndefined();
    expect(actions.startColabJob).toHaveBeenCalledWith({
      session: 'sovra-is',
      command: 'python train.py',
      mode: 'shell',
      cwd: '/content/train',
      env: { EPOCHS: '5' },
      label: 'train-run',
    });

    const statusOne = await callTool('conv-1', 'colab_job_status', {
      job_id: 'job-42',
      tail_lines: 50,
    });
    expect(statusOne.isError).toBeUndefined();
    expect(actions.getColabJobStatus).toHaveBeenCalledWith({ jobId: 'job-42', tailLines: 50 });

    const statusAll = await callTool('conv-1', 'colab_job_status', {});
    expect(statusAll.isError).toBeUndefined();
    expect(actions.getColabJobStatus).toHaveBeenCalledWith({});

    const badStop = await callTool('conv-1', 'colab_job_stop', { job_id: '' });
    expect(badStop.isError).toBe(true);

    const stopped = await callTool('conv-1', 'colab_job_stop', { job_id: 'job-42' });
    expect(stopped.isError).toBeUndefined();
    expect(actions.stopColabJob).toHaveBeenCalledWith('job-42');

    service.dispose();
  });

  it('handles colab_upload and colab_download with validation', async () => {
    const { service, actions, callTool } = createHarness();

    expect((await callTool('conv-1', 'colab_upload', {})).isError).toBe(true);
    expect(
      (await callTool('conv-1', 'colab_download', { remote_path: '/content/a' })).isError
    ).toBe(true);

    const up = await callTool('conv-1', 'colab_upload', {
      local_path: '/tmp/data.tar',
      remote_path: '/content/data.tar',
      timeout_seconds: 90,
    });
    expect(up.isError).toBeUndefined();
    expect(actions.uploadToColab).toHaveBeenCalledWith({
      localPath: '/tmp/data.tar',
      remotePath: '/content/data.tar',
      timeoutSec: 90,
    });

    const down = await callTool('conv-1', 'colab_download', {
      remote_path: '/content/out.mp4',
      local_path: '/tmp/out.mp4',
      timeout_seconds: 180,
    });
    expect(down.isError).toBeUndefined();
    expect(actions.downloadFromColab).toHaveBeenCalledWith({
      remotePath: '/content/out.mp4',
      localPath: '/tmp/out.mp4',
      timeoutSec: 180,
    });

    service.dispose();
  });

  it('handles colab_ai_control for stop, start, and switch', async () => {
    const { service, actions, callTool } = createHarness();

    const stopped = await callTool('conv-1', 'colab_ai_control', { action: 'stop' });
    expect(stopped.isError).toBeUndefined();
    expect(actions.stopColabAiEngine).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stopped.content[0]!.text)).toMatchObject({
      phase: 'compute_only',
      aiStatus: 'stopped',
    });

    const started = await callTool('conv-1', 'colab_ai_control', {
      action: 'start',
      variant: 'uncensored',
    });
    expect(started.isError).toBeUndefined();
    expect(actions.startColabAiEngine).toHaveBeenCalledWith({ variant: 'uncensored' });

    // Switch without explicit variant flips from current ('original' -> 'uncensored').
    const flipped = await callTool('conv-1', 'colab_ai_control', { action: 'switch' });
    expect(flipped.isError).toBeUndefined();
    expect(actions.startColabAiEngine).toHaveBeenLastCalledWith({ variant: 'uncensored' });

    const invalid = await callTool('conv-1', 'colab_ai_control', { action: 'restart' });
    expect(invalid.isError).toBe(true);

    service.dispose();
  });

  it('refuses to let a chat running on the Colab AI model stop its own engine or machine', async () => {
    const { service, actions, callTool } = createHarness({}, { 'ds-chat': 'qwen-colab' });

    for (const [tool, action] of [
      ['colab_ai_control', 'stop'],
      ['colab_ai_control', 'switch'],
      ['colab_machine_control', 'stop'],
    ] as const) {
      const refused = await callTool('ds-chat', tool, { action });
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain('runs on the Colab AI model');
    }
    expect(actions.stopColabAiEngine).not.toHaveBeenCalled();
    expect(actions.startColabAiEngine).not.toHaveBeenCalled();
    expect(actions.stopColabQwenRuntime).not.toHaveBeenCalled();

    // Motoru açmak ve iş çalıştırmak serbest.
    const started = await callTool('ds-chat', 'colab_ai_control', { action: 'start' });
    expect(started.isError).toBeUndefined();
    const exec = await callTool('ds-chat', 'colab_exec', { command: 'nvidia-smi' });
    expect(exec.isError).toBeUndefined();

    // Başka sağlayıcıdaki sohbet motoru durdurabilir.
    const other = await callTool('claude-chat', 'colab_ai_control', { action: 'stop' });
    expect(other.isError).toBeUndefined();
    expect(actions.stopColabAiEngine).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  it('runs commands on the requested workspace and manages several workspaces', async () => {
    const { service, actions, callTool } = createHarness();

    await callTool('conv-1', 'colab_exec', { command: 'nvidia-smi', workspace: 'A100' });
    expect(actions.execOnColab).toHaveBeenLastCalledWith(
      expect.objectContaining({ session: 'sovra-is-2' })
    );
    await callTool('conv-1', 'colab_job_start', { command: 'train', workspace: 'sovra-is' });
    expect(actions.startColabJob).toHaveBeenLastCalledWith(
      expect.objectContaining({ session: 'sovra-is' })
    );
    const unknown = await callTool('conv-1', 'colab_exec', { command: 'ls', workspace: 'H100' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]!.text).toContain('sovra-is, sovra-is-2');

    const all = await callTool('conv-1', 'colab_job_status', { workspace: 'all' });
    expect(JSON.parse(all.content[0]!.text)[0].jobs[0].name).toBe('render');

    await callTool('conv-1', 'colab_machine_control', {
      action: 'start_work',
      gpu: 'A100',
      add_workspace: true,
    });
    expect(actions.startColabWorkSlot).toHaveBeenLastCalledWith({ machine: 'A100', add: true });

    await callTool('conv-1', 'colab_machine_control', {
      action: 'stop_work',
      workspace: 'L4',
      move_jobs_to: 'A100',
    });
    expect(actions.closeColabWorkspace).toHaveBeenLastCalledWith('sovra-is', {
      moveJobsTo: 'A100',
    });

    await callTool('conv-1', 'colab_machine_control', {
      action: 'set_default_work',
      workspace: 'A100',
    });
    expect(actions.setDefaultColabWorkSlot).toHaveBeenLastCalledWith('sovra-is-2');

    // Yapay zekâ makinesi ortak kullanılıp birincil yapılabilir.
    const shared = await callTool('conv-1', 'colab_machine_control', {
      action: 'set_default_work',
      workspace: 'main',
    });
    expect(shared.isError).toBeUndefined();
    expect(actions.setDefaultColabWorkSlot).toHaveBeenLastCalledWith('main');
    expect(JSON.parse(shared.content[0]!.text).defaultWorkSlotId).toBe('main');

    const status = await callTool('conv-1', 'colab_status');
    expect(JSON.parse(status.content[0]!.text).workSlots).toHaveLength(2);

    service.dispose();
  });

  it('handles colab_machine_control for start (with/without AI), stop, and configure', async () => {
    const { service, actions, callTool } = createHarness();

    const startCompute = await callTool('conv-1', 'colab_machine_control', {
      action: 'start',
      with_ai: false,
      gpu: 'G4',
    });
    expect(startCompute.isError).toBeUndefined();
    expect(actions.startColabComputeVm).toHaveBeenCalledWith({ gpu: 'G4' });

    const startWithAi = await callTool('conv-1', 'colab_machine_control', {
      action: 'start',
      with_ai: true,
      variant: 'uncensored',
      gpu: 'A100',
    });
    expect(startWithAi.isError).toBeUndefined();
    expect(actions.ensureColabQwenReady).toHaveBeenCalledWith({
      variant: 'uncensored',
      gpu: 'A100',
    });

    const stopped = await callTool('conv-1', 'colab_machine_control', { action: 'stop' });
    expect(stopped.isError).toBeUndefined();
    expect(actions.stopColabQwenRuntime).toHaveBeenCalledTimes(1);

    const configured = await callTool('conv-1', 'colab_machine_control', {
      action: 'configure',
      auto_offload: false,
      auto_scale: false,
      compute_idle_minutes: 45,
      ai_idle_minutes: 90,
    });
    expect(configured.isError).toBeUndefined();
    expect(actions.updateColabComputeConfig).toHaveBeenCalledWith({
      autoOffloadEnabled: false,
      autoScaleEnabled: false,
      computeIdleTimeoutMinutes: 45,
      aiIdleTimeoutMinutes: 90,
    });

    for (const mode of ['hybrid', 'colab_all', 'off'] as const) {
      const modeRes = await callTool('conv-1', 'colab_machine_control', {
        action: 'configure',
        offload_mode: mode,
      });
      expect(modeRes.isError).toBeUndefined();
      expect(actions.updateColabComputeConfig).toHaveBeenLastCalledWith({
        offloadMode: mode,
      });
    }

    const invalidMode = await callTool('conv-1', 'colab_machine_control', {
      action: 'configure',
      offload_mode: 'turbo',
    });
    expect(invalidMode.isError).toBe(true);
    expect(invalidMode.content[0]!.text).toContain('offload_mode');

    const emptyConfig = await callTool('conv-1', 'colab_machine_control', {
      action: 'configure',
    });
    expect(emptyConfig.isError).toBe(true);
    expect(emptyConfig.content[0]!.text).toContain('offload_mode');

    const outOfRange = await callTool('conv-1', 'colab_machine_control', {
      action: 'configure',
      compute_idle_minutes: 999,
    });
    expect(outOfRange.isError).toBe(true);

    service.dispose();
  });

  it('returns structured errors for unknown tools or rejected actions', async () => {
    const { service, callTool } = createHarness({
      execOnColab: vi.fn(async () => {
        throw new Error('Colab VM is not running');
      }),
    });

    const unknown = await callTool('conv-1', 'colab_nonexistent', {});
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]!.text).toContain('Unknown tool');

    const failed = await callTool('conv-1', 'colab_exec', { command: 'ls' });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).toContain('Colab VM is not running');

    service.dispose();
  });

  it('handles colab_studio_status and colab_studio_generate with validation', async () => {
    const { service, actions, callTool } = createHarness();

    const statusRes = await callTool('conv-1', 'colab_studio_status', {
      workspace: 'sovra-is',
      refresh: true,
    });
    expect(statusRes.isError).toBeUndefined();
    expect(actions.getMediaStudioStatus).toHaveBeenCalledWith({
      workspace: 'sovra-is',
      refresh: true,
    });
    expect(JSON.parse(statusRes.content[0]!.text)).toMatchObject({
      phase: 'ready',
      comfyVersion: 'v0.48.0',
    });

    const badMode = await callTool('conv-1', 'colab_studio_generate', {
      mode: 'unknown_mode',
      preset_id: 'flux2-dev-fp8',
      prompt: 'test',
    });
    expect(badMode.isError).toBe(true);

    const badPreset = await callTool('conv-1', 'colab_studio_generate', {
      mode: 'flux2_txt2img',
      preset_id: 'bad-preset',
      prompt: 'test',
    });
    expect(badPreset.isError).toBe(true);

    const emptyPrompt = await callTool('conv-1', 'colab_studio_generate', {
      mode: 'flux2_txt2img',
      preset_id: 'flux2-dev-fp8',
      prompt: '   ',
    });
    expect(emptyPrompt.isError).toBe(true);

    const tooManyRefs = await callTool('conv-1', 'colab_studio_generate', {
      mode: 'flux2_edit',
      preset_id: 'flux2-dev-fp8',
      prompt: 'edit',
      reference_image_paths: ['/a.png', '/b.png', '/c.png', '/d.png', '/e.png'],
    });
    expect(tooManyRefs.isError).toBe(true);

    const genRes = await callTool('conv-1', 'colab_studio_generate', {
      mode: 'wan22_i2v',
      preset_id: 'wan22-i2v-14b-fp16',
      prompt: 'slow pan over sunlit Bosphorus',
      negative_prompt: 'blurry',
      width: 1280,
      height: 720,
      steps: 4,
      cfg: 1,
      seed: 12345,
      use_fast_lora: true,
      frames: 81,
      fps: 16,
      start_image_path: '/tmp/start.png',
      workspace: 'main',
    });
    expect(genRes.isError).toBeUndefined();
    expect(actions.startMediaStudioGeneration).toHaveBeenCalledWith({
      mode: 'wan22_i2v',
      presetId: 'wan22-i2v-14b-fp16',
      prompt: 'slow pan over sunlit Bosphorus',
      negativePrompt: 'blurry',
      width: 1280,
      height: 720,
      steps: 4,
      cfg: 1,
      seed: 12345,
      useFastLora: true,
      frames: 81,
      fps: 16,
      startImagePath: '/tmp/start.png',
      workspace: 'main',
    });
    expect(JSON.parse(genRes.content[0]!.text)).toMatchObject({
      id: 'studio-job-1',
      mode: 'wan22_i2v',
      presetId: 'wan22-i2v-14b-fp16',
    });

    service.dispose();
  });
});
