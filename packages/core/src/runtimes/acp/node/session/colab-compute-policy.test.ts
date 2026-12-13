import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PromptRequest, PromptResponse } from '@agentclientprotocol/sdk';
import { noopLogger } from '@orkestra/shared/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeAcpAgent } from '#runtimes/acp/node/acp-test-support';
import { SessionCell } from './cell';
import {
  colabComputeInstructions,
  readColabComputeSnapshot,
  readColabWorkSlotActive,
  resetColabComputePolicyCache,
  resolveColabComputeStateFile,
} from './colab-compute-policy';
import { evaluateHostLoad } from './colab-host-load';

const tempDirs: string[] = [];
const originalColabStateFile = process.env.SOVRA_COLAB_STATE_FILE;

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sovra-colab-policy-'));
  tempDirs.push(dir);
  return dir;
}

function writeStateFile(filePath: string, payload: unknown, mtimeMs?: number): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
  if (typeof mtimeMs === 'number') {
    const time = new Date(mtimeMs);
    utimesSync(filePath, time, time);
  }
}

function makeActiveState(overrides: Record<string, unknown> = {}) {
  return {
    ownerPid: 4242,
    status: {
      activeSession: true,
      phase: 'running',
      aiStatus: 'running',
      variant: 'original',
      autoOffloadEnabled: true,
      computeIdleTimeoutMinutes: 30,
      aiIdleTimeoutMinutes: 60,
      hardware: {
        gpuShort: 'A100-40GB',
        gpuName: 'NVIDIA A100-SXM4-40GB',
        vramTotalMb: 40960,
        vramUsedMb: 12288,
        cpuCores: 12,
        ramGb: 83.5,
      },
      stageLabel: 'Colab hazır',
      updatedAt: 1_760_000_000_000,
      ...overrides,
    },
  };
}

function makeReadyCell(providerId: string, agent = new FakeAcpAgent()) {
  const cell = new SessionCell({
    conversationId: 'conv-colab-1',
    providerId,
    acpSessionId: 'session-colab-1',
    agent,
    resolveAttachment: vi.fn().mockResolvedValue({ data: '', mimeType: 'image/png' }),
    logger: noopLogger,
  });
  cell.applySessionReady();
  return { cell, agent };
}

afterEach(() => {
  resetColabComputePolicyCache();
  if (originalColabStateFile === undefined) {
    delete process.env.SOVRA_COLAB_STATE_FILE;
  } else {
    process.env.SOVRA_COLAB_STATE_FILE = originalColabStateFile;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('colabComputePolicy', () => {
  it('resolves explicit override path or default home state file path', () => {
    expect(
      resolveColabComputeStateFile({ SOVRA_COLAB_STATE_FILE: '  /custom/runtime-state.json  ' })
    ).toBe('/custom/runtime-state.json');

    expect(resolveColabComputeStateFile({ HOME: '/tmp/fake-home' })).toBe(
      join('/tmp/fake-home', '.local', 'share', 'sovra-colab-qwen4', 'runtime-state.json')
    );
  });

  it('returns null/undefined under VITEST when SOVRA_COLAB_STATE_FILE is unset even if home state exists', () => {
    const fakeHome = createTempDir();
    const homeStateFile = join(
      fakeHome,
      '.local',
      'share',
      'sovra-colab-qwen4',
      'runtime-state.json'
    );
    writeStateFile(homeStateFile, makeActiveState());

    const vitestEnv: NodeJS.ProcessEnv = {
      VITEST: 'true',
      HOME: fakeHome,
    };

    expect(readColabComputeSnapshot(vitestEnv)).toBeNull();
    expect(colabComputeInstructions('claude', 'Run training script', vitestEnv)).toBeUndefined();

    // Without VITEST, the same HOME state file is read normally.
    const prodEnv: NodeJS.ProcessEnv = { HOME: fakeHome };
    expect(readColabComputeSnapshot(prodEnv)?.active).toBe(true);
    expect(colabComputeInstructions('claude', 'Run training script', prodEnv)).toContain(
      'Google Colab compute server is ACTIVE'
    );
  });

  it('returns undefined when Colab is stopped, stopping, or error, when offloadMode is off or autoOffloadEnabled is false, or on slash commands', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'runtime-state.json');
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_COLAB_STATE_FILE: stateFile };

    for (const phase of ['stopped', 'stopping', 'error']) {
      writeStateFile(stateFile, makeActiveState({ activeSession: true, phase }));
      resetColabComputePolicyCache();
      expect(readColabComputeSnapshot(env)?.active).toBe(false);
      expect(colabComputeInstructions('claude', 'Build project', env)).toBeUndefined();
    }

    writeStateFile(
      stateFile,
      makeActiveState({ activeSession: true, phase: 'running', autoOffloadEnabled: false })
    );
    resetColabComputePolicyCache();
    expect(readColabComputeSnapshot(env)?.active).toBe(true);
    expect(readColabComputeSnapshot(env)?.offloadMode).toBe('off');
    expect(readColabComputeSnapshot(env)?.autoOffloadEnabled).toBe(false);
    expect(colabComputeInstructions('claude', 'Build project', env)).toBeUndefined();

    writeStateFile(
      stateFile,
      makeActiveState({ activeSession: true, phase: 'running', offloadMode: 'off' })
    );
    resetColabComputePolicyCache();
    expect(readColabComputeSnapshot(env)?.offloadMode).toBe('off');
    expect(readColabComputeSnapshot(env)?.autoOffloadEnabled).toBe(false);
    expect(colabComputeInstructions('claude', 'Build project', env)).toBeUndefined();

    writeStateFile(stateFile, makeActiveState({ activeSession: true, phase: 'running' }));
    resetColabComputePolicyCache();
    expect(colabComputeInstructions('claude', '/compact', env)).toBeUndefined();
    expect(colabComputeInstructions('codex', '  /plan migrate db', env)).toBeUndefined();
    expect(colabComputeInstructions('', 'Run whisper', env)).toBeUndefined();
  });

  it('adds the toolbox, media and sub-agent rules, plus the remote-machine and remote Huawei guard lines only for SSH conversations', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'runtime-state.json');
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_COLAB_STATE_FILE: stateFile };
    writeStateFile(stateFile, makeActiveState({ activeSession: true, phase: 'compute_only' }));

    const local = colabComputeInstructions('claude', 'Render the video', env)!;
    expect(local).toContain('faster-whisper');
    expect(local).toContain('Sub-agents you start');
    expect(local).not.toContain('REMOTE MACHINE');
    expect(local).not.toContain('REMOTE HOST PROTECTION');
    expect(local).not.toContain('null');

    const remote = colabComputeInstructions('codex', 'Run the tests', env, { remote: true })!;
    expect(remote).toContain('REMOTE MACHINE');
    expect(remote).toContain('REMOTE HOST PROTECTION');
    expect(remote).toContain('actual SSH project host load');
    expect(remote).toContain('colab_route');
    expect(remote).toContain("this machine's absolute paths");
    expect(colabComputeInstructions('codex', '/compact', env, { remote: true })).toBeUndefined();
  });

  it('defaults legacy state files without offloadMode to hybrid mode for every provider in both running and compute_only phases', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'runtime-state.json');
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_COLAB_STATE_FILE: stateFile };
    const providers = [
      'claude',
      'codex',
      'antigravity',
      'gemini',
      'kimi',
      'qwen-colab',
      'grok',
      'opencode',
      'glm',
    ];

    for (const phase of ['running', 'compute_only'] as const) {
      writeStateFile(
        stateFile,
        makeActiveState({
          activeSession: true,
          phase,
          aiStatus: phase === 'running' ? 'running' : 'stopped',
          variant: 'uncensored',
        })
      );
      resetColabComputePolicyCache();
      expect(readColabComputeSnapshot(env)?.offloadMode).toBe('hybrid');

      for (const provider of providers) {
        const guidance = colabComputeInstructions(provider, 'Transcribe this video', env);
        expect(guidance).toBeDefined();
        expect(guidance).toContain('Google Colab compute server is ACTIVE');
        expect(guidance).toContain('Routing: hybrid');
        expect(guidance).toContain('HYBRID OFFLOAD RULE (ADAPTIVE)');
        expect(guidance).toContain('FAST LOCAL');
        expect(guidance).toContain('OFFLOAD TO COLAB');
        expect(guidance).not.toContain('MANDATORY OFFLOAD RULE (COLAB-FIRST)');
        expect(guidance).toContain('PARALLEL EXECUTION (NO QUEUING)');
        expect(guidance).toContain('shuts it down 10 min after its jobs finish');
        expect(guidance).toContain('colab_project_run');
        expect(guidance).toContain('orkestra-colab');
        expect(guidance).toContain('colab_exec');
        expect(guidance).toContain('colab_job_start');
        expect(guidance).toContain('colab_job_status');
        expect(guidance).toContain('colab_upload');
        expect(guidance).toContain('colab_download');
        expect(guidance).toContain('colab_ai_control');
        expect(guidance).toContain(
          phase === 'running' ? 'AI engine: running (uncensored)' : 'AI engine: stopped/paused'
        );
      }
    }
  });

  it('supports strict colab_all mode and tightens hybrid mode when host load is stressed', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'runtime-state.json');
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_COLAB_STATE_FILE: stateFile };

    writeStateFile(
      stateFile,
      makeActiveState({ activeSession: true, phase: 'running', offloadMode: 'colab_all' })
    );
    resetColabComputePolicyCache();
    expect(readColabComputeSnapshot(env)?.offloadMode).toBe('colab_all');

    const strictGuidance = colabComputeInstructions('codex', 'Run tests', env)!;
    expect(strictGuidance).toContain('Routing: colab_all');
    expect(strictGuidance).toContain('MANDATORY OFFLOAD RULE (COLAB-FIRST)');
    expect(strictGuidance).toContain('Run EVERY shell command on Colab');
    expect(strictGuidance).not.toContain('HYBRID OFFLOAD RULE');

    writeStateFile(
      stateFile,
      makeActiveState({ activeSession: true, phase: 'running', offloadMode: 'hybrid' })
    );
    resetColabComputePolicyCache();

    const GB = 1024 ** 3;
    const healthyHost = evaluateHostLoad({
      cpuCores: 10,
      load1m: 3.0,
      totalMemBytes: 16 * GB,
      availableMemBytes: 9.5 * GB,
      measuredAt: 1000,
    });
    const stressedHost = evaluateHostLoad({
      cpuCores: 10,
      load1m: 9.2,
      totalMemBytes: 16 * GB,
      availableMemBytes: 2.1 * GB,
      measuredAt: 2000,
    });

    const healthyGuidance = colabComputeInstructions('claude', 'Edit file', env, {
      hostLoad: healthyHost,
    })!;
    expect(healthyGuidance).toContain('Routing: hybrid | Host: healthy (9.5/16.0 GB free, load 0.30/core)');
    expect(healthyGuidance).not.toContain('HOST PROTECTION ACTIVE');

    const stressedGuidance = colabComputeInstructions('claude', 'Edit file', env, {
      hostLoad: stressedHost,
    })!;
    expect(stressedGuidance).toContain('Routing: hybrid · HOST PROTECTION ACTIVE');
    expect(stressedGuidance).toContain('Host: STRESSED (2.1/16.0 GB free, load 0.92/core)');
    expect(stressedGuidance).toContain(
      'HOST PROTECTION ACTIVE (STRESSED (2.1/16.0 GB free, load 0.92/core)): this machine is under memory/CPU pressure'
    );
  });

  it('tells agents running on the Colab AI model never to stop their own engine', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'runtime-state.json');
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_COLAB_STATE_FILE: stateFile };
    writeStateFile(
      stateFile,
      makeActiveState({ activeSession: true, phase: 'running', aiStatus: 'running' })
    );
    resetColabComputePolicyCache();

    const self = colabComputeInstructions('qwen-colab', 'Render the video', env);
    expect(self).toContain('SELF-PRESERVATION');
    expect(self).toContain('NEVER call colab_ai_control');
    expect(self).not.toContain('use colab_ai_control(action="stop")');

    const other = colabComputeInstructions('claude', 'Render the video', env);
    expect(other).toContain('use colab_ai_control(action="stop")');
    expect(other).not.toContain('SELF-PRESERVATION');
  });

  it('reflects hardware summary, AI engine state, and custom idle timeouts in instructions', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'runtime-state.json');
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_COLAB_STATE_FILE: stateFile };

    writeStateFile(
      stateFile,
      makeActiveState({
        phase: 'running',
        aiStatus: 'running',
        variant: 'original',
        computeIdleTimeoutMinutes: 30,
        aiIdleTimeoutMinutes: 60,
        hardware: {
          gpuShort: 'L4',
          gpuName: 'NVIDIA L4',
          vramTotalMb: 24576,
          vramUsedMb: 6144,
          cpuCores: 8,
          ramGb: 53,
        },
      })
    );

    const runningGuidance = colabComputeInstructions('antigravity', 'Render ffmpeg clip', env);
    expect(runningGuidance).toContain('GPU: L4 (NVIDIA L4)');
    expect(runningGuidance).toContain('VRAM: 6 GB / 24 GB');
    expect(runningGuidance).toContain('CPU: 8 cores');
    expect(runningGuidance).toContain('RAM: 53 GB');
    expect(runningGuidance).toContain('AI engine: running (original)');
    expect(runningGuidance).toContain('30m compute / 60m AI max');
    expect(runningGuidance).toContain('30 min of compute inactivity');
    expect(runningGuidance).toContain('60 min max when AI is running');

    writeStateFile(
      stateFile,
      makeActiveState({
        phase: 'compute_only',
        aiStatus: 'stopped',
        computeIdleTimeoutMinutes: 15,
        aiIdleTimeoutMinutes: 45,
      }),
      Date.now() + 5000
    );

    const stoppedAiGuidance = colabComputeInstructions('codex', 'Run pytest', env);
    expect(stoppedAiGuidance).toContain('AI engine: stopped/paused');
    expect(stoppedAiGuidance).toContain('15m compute / 45m AI max');
    expect(stoppedAiGuidance).toContain('colab_ai_control(action="stop")');
  });

  it('defaults idle timeouts to 2 hours for compute and AI when omitted from the state file', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'runtime-state.json');
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_COLAB_STATE_FILE: stateFile };

    const stateWithoutTimeouts = makeActiveState();
    const {
      computeIdleTimeoutMinutes: _computeIdle,
      aiIdleTimeoutMinutes: _aiIdle,
      ...statusWithoutTimeouts
    } = stateWithoutTimeouts.status;

    writeStateFile(stateFile, {
      ownerPid: stateWithoutTimeouts.ownerPid,
      status: statusWithoutTimeouts,
    });

    const snapshot = readColabComputeSnapshot(env);
    expect(snapshot?.computeIdleTimeoutMinutes).toBe(120);
    expect(snapshot?.aiIdleTimeoutMinutes).toBe(120);

    const guidance = colabComputeInstructions('claude', 'Run training script', env);
    expect(guidance).toContain('120m compute / 120m AI max');
    expect(guidance).toContain('120 min of compute inactivity');
    expect(guidance).toContain('120 min max when AI is running');
  });

  it('lets hybrid work start on the host while only a pending slot exists', () => {
    const dir = createTempDir();
    const env = {
      VITEST: 'true',
      SOVRA_COLAB_STATE_FILE: join(dir, 'runtime-state.json'),
      SOVRA_COLAB_WORK_STATE_FILE: join(dir, 'work-slot.json'),
    };
    writeFileSync(
      env.SOVRA_COLAB_WORK_STATE_FILE,
      JSON.stringify({ slots: [{ phase: 'starting', machine: 'G4', active: false }] })
    );
    expect(colabComputeInstructions('codex', 'build', env)).toContain('workspace pending');
    writeStateFile(
      env.SOVRA_COLAB_STATE_FILE,
      makeActiveState({ activeSession: false, phase: 'stopped', offloadMode: 'off' })
    );
    resetColabComputePolicyCache();
    expect(colabComputeInstructions('codex', 'build', env)).toBeUndefined();
  });

  it('keeps authorized SSH projects eligible for Mac work without a Colab session', () => {
    const env = {
      VITEST: 'true',
      SOVRA_COLAB_STATE_FILE: join(createTempDir(), 'runtime-state.json'),
    };
    const rules = colabComputeInstructions('codex', 'compute', env, { remote: true });
    expect(rules).toContain('macWorkerAvailable');
    expect(rules).toContain('even single-threaded');
    expect(rules).not.toContain('server is ACTIVE');
    expect(colabComputeInstructions('codex', 'compute', env)).toBeUndefined();
    writeStateFile(
      env.SOVRA_COLAB_STATE_FILE,
      makeActiveState({ offloadMode: 'off', activeSession: false, phase: 'stopped' })
    );
    resetColabComputePolicyCache();
    expect(colabComputeInstructions('codex', 'compute', env, { remote: true })).toBeUndefined();
  });

  it('lists every open workspace and marks the default one', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'runtime-state.json');
    const workFile = join(dir, 'work-slot.json');
    const env: NodeJS.ProcessEnv = {
      VITEST: 'true',
      SOVRA_COLAB_STATE_FILE: stateFile,
      SOVRA_COLAB_WORK_STATE_FILE: workFile,
    };
    writeFileSync(
      workFile,
      JSON.stringify({
        version: 2,
        active: true,
        machine: 'A100',
        defaultId: 'sovra-is-2',
        slots: [
          { id: 'sovra-is', session: 'sovra-is', active: true, machine: 'L4' },
          { id: 'sovra-is-2', session: 'sovra-is-2', active: true, machine: 'A100' },
          { id: 'sovra-is-3', session: 'sovra-is-3', active: false, machine: 'H100' },
        ],
      })
    );
    resetColabComputePolicyCache();

    const work = readColabWorkSlotActive(env);
    expect(work.active).toBe(true);
    expect(work.machine).toBe('A100');
    expect(work.workspaces.map((w) => w.id)).toEqual(['sovra-is', 'sovra-is-2']);

    const guidance = colabComputeInstructions('claude', 'Train the model', env);
    expect(guidance).toContain('Routing: hybrid');
    expect(guidance).toContain('Separate work machines: L4 [workspace "sovra-is"]');
    expect(guidance).toContain('A100 [workspace "sovra-is-2", default]');
    expect(guidance).not.toContain('H100');

    // v1 (tek alan) dosyası da okunur.
    writeFileSync(workFile, JSON.stringify({ active: true, machine: 'L4', session: 'sovra-is' }));
    const legacy = readColabWorkSlotActive(env);
    expect(legacy.workspaces).toEqual([{ id: 'sovra-is', machine: 'L4', isDefault: true }]);
    expect(colabComputeInstructions('claude', 'Train', env)).toContain(
      'Separate work machine: L4 (available for compatible tasks)'
    );
  });

  it('updates cached snapshot when the state file changes on disk', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'runtime-state.json');
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_COLAB_STATE_FILE: stateFile };
    const t1 = 1_760_000_001_000;
    const t2 = 1_760_000_005_000;
    const t3 = 1_760_000_010_000;

    writeStateFile(
      stateFile,
      makeActiveState({ phase: 'running', aiStatus: 'running', variant: 'original' }),
      t1
    );
    const first = colabComputeInstructions('gemini', 'Train model', env);
    expect(first).toContain('AI engine: running (original)');

    // Second read at identical mtime hits the cache cleanly.
    expect(colabComputeInstructions('gemini', 'Train model', env)).toBe(first);

    // State transitions to stopped on disk with new mtime.
    writeStateFile(stateFile, makeActiveState({ activeSession: false, phase: 'stopped' }), t2);
    expect(colabComputeInstructions('gemini', 'Train model', env)).toBeUndefined();

    // State transitions to compute_only on disk with new mtime.
    writeStateFile(
      stateFile,
      makeActiveState({ activeSession: true, phase: 'compute_only', aiStatus: 'stopped' }),
      t3
    );
    const third = colabComputeInstructions('gemini', 'Train model', env);
    expect(third).toContain('Google Colab compute server is ACTIVE');
    expect(third).toContain('AI engine: stopped/paused');
  });

  it('injects Colab offload policy into SessionCell prompt hidden context when active and omits it when stopped', async () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'runtime-state.json');
    process.env.SOVRA_COLAB_STATE_FILE = stateFile;

    writeStateFile(
      stateFile,
      makeActiveState({
        phase: 'running',
        aiStatus: 'running',
        variant: 'uncensored',
        computeIdleTimeoutMinutes: 30,
        aiIdleTimeoutMinutes: 60,
      }),
      1_760_000_001_000
    );

    const { cell: activeCell, agent: activeAgent } = makeReadyCell('codex');
    const activePromptMock = vi
      .fn<(request: PromptRequest) => Promise<PromptResponse>>()
      .mockResolvedValue({ stopReason: 'end_turn' });
    activeAgent.prompt = activePromptMock;
    await activeCell.prompt({ text: 'Run Whisper transcription on interview.mp4' });

    const activeCall = activePromptMock.mock.calls[0]?.[0];
    const activeContextBlock = activeCall?.prompt.find(
      (block) => block.type === 'text' && block.text.includes('<orkestra_context>')
    );
    expect(activeContextBlock?.type).toBe('text');
    if (activeContextBlock?.type === 'text') {
      expect(activeContextBlock.text).toContain('Google Colab compute server is ACTIVE');
      expect(activeContextBlock.text).toContain('HYBRID OFFLOAD RULE (ADAPTIVE)');
      expect(activeContextBlock.text).toContain('AI engine: running (uncensored)');
      expect(activeContextBlock.text).toContain('30m compute / 60m AI max');
    }

    // Now stop Colab on disk and verify SessionCell omits the Colab policy.
    writeStateFile(
      stateFile,
      makeActiveState({ activeSession: false, phase: 'stopped' }),
      1_760_000_010_000
    );

    const { cell: stoppedCell, agent: stoppedAgent } = makeReadyCell('codex');
    const stoppedPromptMock = vi
      .fn<(request: PromptRequest) => Promise<PromptResponse>>()
      .mockResolvedValue({ stopReason: 'end_turn' });
    stoppedAgent.prompt = stoppedPromptMock;
    await stoppedCell.prompt({ text: 'Run Whisper transcription on interview.mp4' });

    const stoppedCall = stoppedPromptMock.mock.calls[0]?.[0];
    const stoppedContextBlock = stoppedCall?.prompt.find(
      (block) => block.type === 'text' && block.text.includes('<orkestra_context>')
    );
    expect(stoppedContextBlock?.type).toBe('text');
    if (stoppedContextBlock?.type === 'text') {
      expect(stoppedContextBlock.text).not.toContain('Google Colab compute server is ACTIVE');
      expect(stoppedContextBlock.text).not.toContain('HYBRID OFFLOAD RULE');
      expect(stoppedContextBlock.text).not.toContain('MANDATORY OFFLOAD RULE');
    }
  });
});
