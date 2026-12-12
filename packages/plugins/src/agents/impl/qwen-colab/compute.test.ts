import './test-home';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as agentsRegistry from '../../registry';
import {
  assertActiveColabSession,
  assertValidColabSessionName,
  buildVmGuardianScript,
  parseColabHardwareOutput,
  parseRemoteComputeActivityOutput,
  resetActiveColabSessionCache,
} from './compute';
import {
  beginColabComputeJob,
  DEFAULT_AI_IDLE_MINUTES,
  DEFAULT_COMPUTE_IDLE_MINUTES,
  endColabComputeJob,
  evaluateColabIdlePolicy,
  getColabComputeConfig,
  getColabQwenStatus,
  isStopAiEngineIntent,
  isStopMachineIntent,
  noteRemoteBackgroundJobStarted,
  recordColabAiActivity,
  recordColabComputeActivity,
  refreshColabQwenStatus,
  resolveColabConfigPath,
  resolveSharedStatePath,
  setRemoteBackgroundJobCount,
  startColabAiEngine,
  startColabComputeVm,
  startColabWatchdog,
  stopColabAiEngine,
  updateColabComputeConfig,
} from './runtime';
import {
  buildColabMuxSshArgs,
  buildColabSshArgs,
  buildRaiseColabSshdMaxSessionsSnippet,
  COLAB_SSHD_MAX_SESSIONS,
  isColabSshMuxSessionLimitError,
  isRetryableColabSshTransportError,
  resolveColabSshControlPath,
  runColabSshCommand,
  wrapColabMuxRemoteCommand,
} from './ssh';
import { writeColabWorkSlotStatus } from './work-slot-state';

const MIN = 60_000;
const tempDirs: string[] = [];
const originalStateEnv = process.env.SOVRA_COLAB_STATE_FILE;
const originalColabCliEnv = process.env.COLAB_CLI_PATH;

function createIsolatedStateFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sovra-colab-test-'));
  tempDirs.push(dir);
  const statePath = join(dir, 'runtime-state.json');
  process.env.SOVRA_COLAB_STATE_FILE = statePath;
  return statePath;
}

function createFailingDummyColabCli(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sovra-colab-cli-'));
  tempDirs.push(dir);
  const binPath = join(dir, 'fake-colab');
  writeFileSync(binPath, '#!/bin/sh\nexit 1\n', 'utf8');
  chmodSync(binPath, 0o755);
  process.env.COLAB_CLI_PATH = binPath;
  return binPath;
}

afterEach(() => {
  vi.useRealTimers();
  if (originalStateEnv === undefined) {
    delete process.env.SOVRA_COLAB_STATE_FILE;
  } else {
    process.env.SOVRA_COLAB_STATE_FILE = originalStateEnv;
  }
  if (originalColabCliEnv === undefined) {
    delete process.env.COLAB_CLI_PATH;
  } else {
    process.env.COLAB_CLI_PATH = originalColabCliEnv;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('evaluateColabIdlePolicy', () => {
  const baseNow = 1_700_000_000_000;

  it('returns none with null countdowns when VM is stopped', () => {
    const result = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: false,
      aiRunning: false,
      aiBusy: false,
      activeComputeJobs: 0,
      lastComputeActivityAt: baseNow - 90 * MIN,
      lastAiActivityAt: baseNow - 90 * MIN,
      computeIdleTimeoutMinutes: 30,
      aiIdleTimeoutMinutes: 60,
    });
    expect(result).toEqual({
      action: 'none',
      reason: null,
      computeIdleRemainingSec: null,
      aiIdleRemainingSec: null,
    });
  });

  it('keeps compute-only VM alive under 30 min idle', () => {
    const result = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: true,
      aiRunning: false,
      aiBusy: false,
      activeComputeJobs: 0,
      lastComputeActivityAt: baseNow - 12 * MIN,
      lastAiActivityAt: null,
      computeIdleTimeoutMinutes: 30,
      aiIdleTimeoutMinutes: 60,
    });
    expect(result.action).toBe('none');
    expect(result.reason).toBeNull();
    expect(result.computeIdleRemainingSec).toBe(18 * 60);
    expect(result.aiIdleRemainingSec).toBeNull();
  });

  it('stops compute-only VM at or above 30 min idle', () => {
    const result = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: true,
      aiRunning: false,
      aiBusy: false,
      activeComputeJobs: 0,
      lastComputeActivityAt: baseNow - 30 * MIN,
      lastAiActivityAt: null,
      computeIdleTimeoutMinutes: 30,
      aiIdleTimeoutMinutes: 60,
    });
    expect(result.action).toBe('stop_vm');
    expect(result.reason).toContain('30 dakikadır');
    expect(result.computeIdleRemainingSec).toBe(0);
    expect(result.aiIdleRemainingSec).toBeNull();
  });

  it('keeps compute-only VM alive while an active compute job is running', () => {
    const result = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: true,
      aiRunning: false,
      aiBusy: false,
      activeComputeJobs: 2,
      lastComputeActivityAt: baseNow - 45 * MIN,
      lastAiActivityAt: null,
      computeIdleTimeoutMinutes: 30,
      aiIdleTimeoutMinutes: 60,
    });
    expect(result.action).toBe('none');
    expect(result.computeIdleRemainingSec).toBe(30 * 60);
    expect(result.aiIdleRemainingSec).toBeNull();
  });

  it('keeps AI running under 60 min idle', () => {
    const result = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: true,
      aiRunning: true,
      aiBusy: false,
      activeComputeJobs: 0,
      lastComputeActivityAt: baseNow - 40 * MIN,
      lastAiActivityAt: baseNow - 40 * MIN,
      computeIdleTimeoutMinutes: 30,
      aiIdleTimeoutMinutes: 60,
    });
    expect(result.action).toBe('none');
    expect(result.computeIdleRemainingSec).toBe(0);
    expect(result.aiIdleRemainingSec).toBe(20 * 60);
  });

  it('keeps AI running at 65 min if slot is actively processing', () => {
    const result = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: true,
      aiRunning: true,
      aiBusy: true,
      activeComputeJobs: 0,
      lastComputeActivityAt: baseNow - 65 * MIN,
      lastAiActivityAt: baseNow - 65 * MIN,
      computeIdleTimeoutMinutes: 30,
      aiIdleTimeoutMinutes: 60,
    });
    expect(result.action).toBe('none');
    expect(result.aiIdleRemainingSec).toBe(60 * 60);
  });

  it('stops entire VM when AI idle >= 60 min and no recent compute activity', () => {
    const result = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: true,
      aiRunning: true,
      aiBusy: false,
      activeComputeJobs: 0,
      lastComputeActivityAt: baseNow - 60 * MIN,
      lastAiActivityAt: baseNow - 60 * MIN,
      computeIdleTimeoutMinutes: 30,
      aiIdleTimeoutMinutes: 60,
    });
    expect(result.action).toBe('stop_vm');
    expect(result.reason).toContain('60 dakikadır boşta');
    expect(result.aiIdleRemainingSec).toBe(0);
  });

  it('stops ONLY AI engine when AI idle >= 60 min while a compute job is active', () => {
    const result = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: true,
      aiRunning: true,
      aiBusy: false,
      activeComputeJobs: 1,
      lastComputeActivityAt: baseNow - 65 * MIN,
      lastAiActivityAt: baseNow - 65 * MIN,
      computeIdleTimeoutMinutes: 30,
      aiIdleTimeoutMinutes: 60,
    });
    expect(result.action).toBe('stop_ai');
    expect(result.reason).toContain('VRAM boşaltılmak');
    expect(result.aiIdleRemainingSec).toBe(0);
    expect(result.computeIdleRemainingSec).toBe(30 * 60);
  });

  it('stops ONLY AI engine when AI idle >= 60 min while compute activity was recent', () => {
    const result = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: true,
      aiRunning: true,
      aiBusy: false,
      activeComputeJobs: 0,
      lastComputeActivityAt: baseNow - 10 * MIN,
      lastAiActivityAt: baseNow - 61 * MIN,
      computeIdleTimeoutMinutes: 30,
      aiIdleTimeoutMinutes: 60,
    });
    expect(result.action).toBe('stop_ai');
    expect(result.computeIdleRemainingSec).toBe(20 * 60);
    expect(result.aiIdleRemainingSec).toBe(0);
  });

  it('respects custom compute and AI idle timeouts', () => {
    const stopVmRes = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: true,
      aiRunning: false,
      aiBusy: false,
      activeComputeJobs: 0,
      lastComputeActivityAt: baseNow - 15 * MIN,
      lastAiActivityAt: null,
      computeIdleTimeoutMinutes: 15,
      aiIdleTimeoutMinutes: 45,
    });
    expect(stopVmRes.action).toBe('stop_vm');

    const stopAiRes = evaluateColabIdlePolicy({
      now: baseNow,
      activeSession: true,
      aiRunning: true,
      aiBusy: false,
      activeComputeJobs: 0,
      lastComputeActivityAt: baseNow - 5 * MIN,
      lastAiActivityAt: baseNow - 45 * MIN,
      computeIdleTimeoutMinutes: 15,
      aiIdleTimeoutMinutes: 45,
    });
    expect(stopAiRes.action).toBe('stop_ai');
    expect(stopAiRes.computeIdleRemainingSec).toBe(10 * 60);
  });
});

describe('isStopAiEngineIntent', () => {
  it('matches natural Turkish and slash stop-AI intents', () => {
    expect(isStopAiEngineIntent('/ai-durdur')).toBe(true);
    expect(isStopAiEngineIntent('/qwen-durdur')).toBe(true);
    expect(isStopAiEngineIntent('yapay zekayı durdur')).toBe(true);
    expect(isStopAiEngineIntent('sansürsüz modeli durdur')).toBe(true);
    expect(isStopAiEngineIntent("qwen'i durdur")).toBe(true);
    expect(isStopAiEngineIntent('ai durdur')).toBe(true);
    expect(isStopAiEngineIntent('Sadece yapay zekayı durdur lütfen')).toBe(true);
    expect(isStopAiEngineIntent("Colab'daki Qwen'i kapat")).toBe(true);
  });

  it('avoids false positives on machine-stop or normal coding prompts', () => {
    expect(isStopAiEngineIntent('makineyi kapat')).toBe(false);
    expect(isStopMachineIntent('makineyi kapat')).toBe(true);
    expect(isStopAiEngineIntent('/colab-kapat')).toBe(false);
    expect(isStopAiEngineIntent('Bu dosyadaki yapay zeka durdurma kodunu incele')).toBe(false);
    expect(isStopAiEngineIntent("qwen'i durdurmak için hangi endpoint kullanılıyor?")).toBe(false);
    expect(isStopAiEngineIntent('')).toBe(false);
  });
});

describe('parseColabHardwareOutput', () => {
  it('parses labeled nvidia-smi + nproc + legacy single-value RAM output accurately', () => {
    const sample = [
      'GPU:NVIDIA RTX PRO 6000 Blackwell Server Edition, 97887, 12450, 18',
      'CPU:12',
      'RAM:188978561024',
    ].join('\n');
    expect(parseColabHardwareOutput(sample)).toEqual({
      gpuName: 'NVIDIA RTX PRO 6000 Blackwell Server Edition',
      gpuShort: 'G4',
      vramTotalMb: 97887,
      vramUsedMb: 12450,
      gpuUtilPct: 18,
      cpuCores: 12,
      ramGb: 176,
      ramUsedGb: null,
      ramFreeGb: null,
      diskTotalGb: null,
      diskUsedGb: null,
      diskFreeGb: null,
    });
  });

  it('parses labeled GPU, CPU, RAM (total/used/available), and DISK (total/used/available)', () => {
    const sample = [
      'GPU:NVIDIA L4, 23034, 4096, 32',
      'CPU:12',
      'RAM:56863293440,6341124096,50522169344',
      'DISK:253055008768,34994364416,218043867136',
    ].join('\n');
    expect(parseColabHardwareOutput(sample)).toEqual({
      gpuName: 'NVIDIA L4',
      gpuShort: 'L4',
      vramTotalMb: 23034,
      vramUsedMb: 4096,
      gpuUtilPct: 32,
      cpuCores: 12,
      ramGb: 53,
      ramUsedGb: 5.9,
      ramFreeGb: 47.1,
      diskTotalGb: 235.7,
      diskUsedGb: 32.6,
      diskFreeGb: 203.1,
    });
  });

  it('parses raw nvidia-smi, nproc, and free -b output', () => {
    const sample = [
      'NVIDIA H100 80GB HBM3, 81559, 41200, 64',
      '26',
      '               total        used        free      shared  buff/cache   available',
      'Mem:    179851567104  1234567890 100000000000    12345678 60000000000 160000000000',
    ].join('\n');
    expect(parseColabHardwareOutput(sample)).toEqual({
      gpuName: 'NVIDIA H100 80GB HBM3',
      gpuShort: 'H100',
      vramTotalMb: 81559,
      vramUsedMb: 41200,
      gpuUtilPct: 64,
      cpuCores: 26,
      ramGb: 167.5,
      ramUsedGb: 18.5,
      ramFreeGb: 149,
      diskTotalGb: null,
      diskUsedGb: null,
      diskFreeGb: null,
    });
  });

  it('parses CPU-only output and returns null for empty input', () => {
    expect(parseColabHardwareOutput('GPU:\nCPU:8\nRAM:54760833024\n')).toEqual({
      gpuName: null,
      gpuShort: 'CPU',
      vramTotalMb: null,
      vramUsedMb: null,
      gpuUtilPct: null,
      cpuCores: 8,
      ramGb: 51,
      ramUsedGb: null,
      ramFreeGb: null,
      diskTotalGb: null,
      diskUsedGb: null,
      diskFreeGb: null,
    });
    expect(parseColabHardwareOutput('   ')).toBeNull();
  });
});

describe('buildVmGuardianScript', () => {
  it('generates valid Python 3 syntax with required Colab unassign, retry, AI-activity cleanup & dual-idle markers', () => {
    const script = buildVmGuardianScript();
    expect(script).toContain('/proc/1/environ');
    expect(script).toContain('TBE_RUNTIME_ADDR');
    expect(script).toContain('/unassign');
    expect(script).toContain('llama-server');
    expect(script).toContain('compute_idle_minutes');
    expect(script).toContain('ai_idle_minutes');
    expect(script).toContain('google.colab');

    // Retries on failed unassign_colab_vm() instead of breaking unconditionally
    expect(script).toContain('if unassign_colab_vm():');
    expect(script).not.toMatch(/\n\s+unassign_colab_vm\(\)\n\s+break/);

    // Clears stale last_ai_activity on stop_ai
    expect(script).toContain('LAST_AI_ACTIVITY_PATH.unlink()');
    expect(script).toContain('FileNotFoundError');

    const dir = mkdtempSync(join(tmpdir(), 'sovra-guard-py-'));
    tempDirs.push(dir);
    const pyFile = join(dir, 'sovra-colab-guard.py');
    writeFileSync(pyFile, script, 'utf8');
    execFileSync('python3', ['-m', 'py_compile', pyFile], { stdio: 'pipe' });
    execFileSync(
      'python3',
      [
        '-c',
        'import sys; compile(open(sys.argv[1], encoding="utf-8").read(), sys.argv[1], "exec")',
        pyFile,
      ],
      { stdio: 'pipe' }
    );
  });
});

describe('assertValidColabSessionName and buildColabSshArgs quoting', () => {
  it('accepts valid session names, omits --force by default, and includes --force only when requested', () => {
    expect(assertValidColabSessionName('qwen4')).toBe('qwen4');
    expect(assertValidColabSessionName('colab_job-1.2')).toBe('colab_job-1.2');

    const defaultArgs = buildColabSshArgs('/Users/selim/My Tools/colab', 'qwen4');
    const defaultProxyOpt = defaultArgs.find((arg) => arg.startsWith('ProxyCommand='));
    expect(defaultProxyOpt).toBe(
      "ProxyCommand='/Users/selim/My Tools/colab' ssh --proxy-mode -s 'qwen4'"
    );
    expect(defaultProxyOpt).not.toContain('--force');

    const explicitNoForceArgs = buildColabSshArgs('/Users/selim/My Tools/colab', 'qwen4', [], {
      force: false,
    });
    expect(explicitNoForceArgs.find((arg) => arg.startsWith('ProxyCommand='))).toBe(
      "ProxyCommand='/Users/selim/My Tools/colab' ssh --proxy-mode -s 'qwen4'"
    );

    const forceArgs = buildColabSshArgs('/Users/selim/My Tools/colab', 'qwen4', ['-N'], {
      force: true,
    });
    const forceProxyOpt = forceArgs.find((arg) => arg.startsWith('ProxyCommand='));
    expect(forceProxyOpt).toBe(
      "ProxyCommand='/Users/selim/My Tools/colab' ssh --proxy-mode --force -s 'qwen4'"
    );
    expect(forceArgs).toContain('-N');
  });

  it('rejects shell metacharacters and whitespace in session names', () => {
    const invalidSessions = [
      'qwen4;rm -rf /',
      'qwen4 && whoami',
      '$(id)',
      'qwen4`uname`',
      'qwen 4',
      '',
      'qwen4/../../etc',
    ];
    for (const bad of invalidSessions) {
      expect(() => assertValidColabSessionName(bad)).toThrow(/Geçersiz Colab oturum adı/);
      expect(() => buildColabSshArgs('/usr/local/bin/colab', bad)).toThrow(
        /Geçersiz Colab oturum adı/
      );
    }
  });
});

describe('isRetryableColabSshTransportError and runColabSshCommand', () => {
  it('classifies retryable SSH transport/daemon errors vs non-retryable runtime/script failures accurately', () => {
    expect(
      isRetryableColabSshTransportError({ code: 0, stdout: 'Connection refused', stderr: '' })
    ).toBe(false);

    const retryableSamples = [
      { code: 1, stdout: '', stderr: 'HTTP 429 Too Many Requests' },
      {
        code: 255,
        stdout: '',
        stderr: 'kex_exchange_identification: Connection closed by remote host',
      },
      {
        code: 255,
        stdout: '',
        stderr: 'ssh_exchange_identification: read: Connection reset by peer',
      },
      { code: 255, stdout: '', stderr: 'ssh: connect to host colab: Connection refused' },
      { code: 255, stdout: '', stderr: 'client_loop: send disconnect: Broken pipe' },
      { code: 1, stdout: '', stderr: 'Error: ssh session qwen4 already active' },
      { code: 1, stdout: '', stderr: 'stale ssh daemon detected' },
      { code: 255, stdout: '', stderr: 'ssh: Could not resolve hostname colab' },
      { code: 255, stdout: '', stderr: 'ProxyCommand exited with status 1' },
    ];
    for (const sample of retryableSamples) {
      expect(isRetryableColabSshTransportError(sample)).toBe(true);
    }

    const nonRetryableSamples = [
      { code: 1, stdout: '', stderr: 'HTTP 404: endpoint not found' },
      { code: 1, stdout: '', stderr: 'session qwen4 not found' },
      { code: 1, stdout: '', stderr: 'ProxyCommand failed: 404 session not found' },
      { code: 1, stdout: '', stderr: 'HTTP 401 Unauthorized' },
      { code: 1, stdout: '', stderr: 'HTTP 403 Forbidden' },
      {
        code: 1,
        stdout: '',
        stderr: 'Traceback (most recent call last):\nZeroDivisionError: division by zero',
      },
      { code: 2, stdout: 'syntax error near unexpected token', stderr: '' },
    ];
    for (const sample of nonRetryableSamples) {
      expect(isRetryableColabSshTransportError(sample)).toBe(false);
    }
  });

  it('runs colab ssh without --force on the default happy path', async () => {
    const runCommand = vi.fn(async () => ({ stdout: 'hello\n', stderr: '', code: 0 }));

    const res = await runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['echo hello'], {
      timeoutMs: 12_000,
      input: 'stdin-data',
      runCommand,
    });

    expect(res).toEqual({ stdout: 'hello\n', stderr: '', code: 0 });
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(runCommand).toHaveBeenCalledWith(
      '/usr/local/bin/colab',
      ['ssh', '-s', 'qwen4', '--', 'echo hello'],
      { timeoutMs: 12_000, input: 'stdin-data' }
    );
  });

  it('does NOT retry with --force on normal remote script failure or missing/404 runtime', async () => {
    const scriptFailRunner = vi.fn(async (_file: string, _args: string[]) => ({
      stdout: '',
      stderr: 'ValueError: invalid input',
      code: 1,
    }));
    const scriptFailRes = await runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['bash'], {
      input: 'exit 1',
      runCommand: scriptFailRunner,
    });
    expect(scriptFailRes.code).toBe(1);
    expect(scriptFailRunner).toHaveBeenCalledTimes(1);
    expect(scriptFailRunner.mock.calls[0]?.[1]).toEqual(['ssh', '-s', 'qwen4', '--', 'bash']);

    const missingRuntimeRunner = vi.fn(async (_file: string, _args: string[]) => ({
      stdout: '',
      stderr: '404 endpoint not found: session qwen4 not found',
      code: 1,
    }));
    const missingRuntimeRes = await runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['bash'], {
      runCommand: missingRuntimeRunner,
    });
    expect(missingRuntimeRes.code).toBe(1);
    expect(missingRuntimeRunner).toHaveBeenCalledTimes(1);
    expect(missingRuntimeRunner.mock.calls[0]?.[1]).toEqual(['ssh', '-s', 'qwen4', '--', 'bash']);
  });

  it('retries ONCE with --force on retryable SSH transport error and returns recovered output', async () => {
    const runCommand = vi
      .fn()
      .mockResolvedValueOnce({
        stdout: '',
        stderr: 'kex_exchange_identification: Connection closed by remote host',
        code: 255,
      })
      .mockResolvedValueOnce({
        stdout: 'RECOVERED_OK\n',
        stderr: '',
        code: 0,
      });

    const res = await runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['bash'], {
      timeoutMs: 20_000,
      input: 'echo RECOVERED_OK',
      runCommand,
    });

    expect(res).toEqual({ stdout: 'RECOVERED_OK\n', stderr: '', code: 0 });
    expect(runCommand).toHaveBeenCalledTimes(2);
    expect(runCommand).toHaveBeenNthCalledWith(
      1,
      '/usr/local/bin/colab',
      ['ssh', '-s', 'qwen4', '--', 'bash'],
      { timeoutMs: 20_000, input: 'echo RECOVERED_OK' }
    );
    expect(runCommand).toHaveBeenNthCalledWith(
      2,
      '/usr/local/bin/colab',
      ['ssh', '--force', '-s', 'qwen4', '--', 'bash'],
      { timeoutMs: 20_000, input: 'echo RECOVERED_OK' }
    );
  });

  it('respects allowForceFallback: false even on retryable transport errors', async () => {
    const runCommand = vi.fn(async () => ({
      stdout: '',
      stderr: 'ssh: connect to host colab: Connection refused',
      code: 255,
    }));

    const res = await runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['echo hi'], {
      allowForceFallback: false,
      runCommand,
    });

    expect(res.code).toBe(255);
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent --force recoveries per session so simultaneous failures do not kill each other', async () => {
    let releaseForceCall!: () => void;
    const forceBarrier = new Promise<void>((resolve) => {
      releaseForceCall = resolve;
    });
    let initialAttempts = 0;
    let releaseInitialFailures!: () => void;
    const bothInitialFailed = new Promise<void>((resolve) => {
      releaseInitialFailures = resolve;
    });
    const recordedCalls: string[][] = [];

    const runCommand = vi.fn(async (_file: string, args: string[]) => {
      recordedCalls.push([...args]);
      const isForce = args.includes('--force');
      const cmd = args[args.length - 1] ?? '';

      if (isForce) {
        await forceBarrier;
        return { stdout: `FORCE_OK:${cmd}`, stderr: '', code: 0 };
      }

      if (initialAttempts < 2) {
        initialAttempts += 1;
        if (initialAttempts === 2) {
          releaseInitialFailures();
        }
        await bothInitialFailed;
        return { stdout: '', stderr: 'HTTP 429 Too Many Requests', code: 1 };
      }

      return { stdout: `RECOVERED_NON_FORCE:${cmd}`, stderr: '', code: 0 };
    });

    const p1 = runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['cmd-1'], { runCommand });
    const p2 = runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['cmd-2'], { runCommand });

    // Let both initial calls fail and enter recovery before releasing the single --force call.
    await bothInitialFailed;
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseForceCall();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ stdout: 'FORCE_OK:cmd-1', stderr: '', code: 0 });
    expect(r2).toEqual({ stdout: 'RECOVERED_NON_FORCE:cmd-2', stderr: '', code: 0 });

    const forceCalls = recordedCalls.filter((args) => args.includes('--force'));
    expect(forceCalls).toHaveLength(1);
    expect(recordedCalls).toHaveLength(4);
  });
});

describe('parseRemoteComputeActivityOutput', () => {
  it('parses alive remote job count and epoch seconds into milliseconds', () => {
    expect(parseRemoteComputeActivityOutput('ACTIVE_JOBS:3\nLAST_ACTIVITY:1700000123\n')).toEqual({
      activeJobs: 3,
      lastActivityAt: 1_700_000_123_000,
    });
  });

  it('handles zero jobs and missing timestamp cleanly', () => {
    expect(parseRemoteComputeActivityOutput('ACTIVE_JOBS:0\nLAST_ACTIVITY:\n')).toEqual({
      activeJobs: 0,
      lastActivityAt: null,
    });
  });

  it('returns null for empty or invalid output without ACTIVE_JOBS marker', () => {
    expect(parseRemoteComputeActivityOutput('')).toBeNull();
    expect(parseRemoteComputeActivityOutput('ssh: connection refused')).toBeNull();
  });
});

describe('stopColabAiEngine on closed vs active VM', () => {
  it('stays stopped with activeSession=false when no VM session exists', async () => {
    createIsolatedStateFile();

    const status = await stopColabAiEngine({
      deps: {
        runCommand: vi.fn(async (_file: string, args: string[]) => {
          if (args[0] === 'usage') {
            return {
              stdout:
                'Current balance: 1500.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n',
              stderr: '',
              code: 0,
            };
          }
          if (args[0] === 'sessions') {
            return { stdout: 'No active sessions.\n', stderr: '', code: 0 };
          }
          if (args[0] === 'ssh') {
            return { stdout: '', stderr: 'session qwen4 not found', code: 1 };
          }
          return { stdout: '', stderr: '', code: 0 };
        }),
        inspectHardware: vi.fn(async () => null),
        deployGuardian: vi.fn(async () => false),
        inspectRemoteActivity: vi.fn(async () => null),
      },
    });

    expect(status.phase).toBe('stopped');
    expect(status.aiStatus).toBe('stopped');
    expect(status.activeSession).toBe(false);
    expect(status.tunnelOpen).toBe(false);
    expect(status.serverHealthy).toBe(false);
    expect(status.stageLabel).toBe('Colab makinesi kapalı');
    expect(status.computeIdleRemainingSec).toBeNull();
    expect(status.aiIdleRemainingSec).toBeNull();
  });

  it('transitions to compute_only when an active VM session exists', async () => {
    createIsolatedStateFile();

    const status = await stopColabAiEngine({
      deps: {
        runCommand: vi.fn(async (_file: string, args: string[]) => {
          if (args[0] === 'usage') {
            return {
              stdout:
                'Current balance: 1500.00 compute units\nUsage rate: 12.35/hr\nActive assignments: 1\n',
              stderr: '',
              code: 0,
            };
          }
          if (args[0] === 'sessions') {
            return { stdout: 'qwen4  G4  running\n', stderr: '', code: 0 };
          }
          return { stdout: '', stderr: '', code: 0 };
        }),
        inspectHardware: vi.fn(async () => ({
          gpuName: 'NVIDIA RTX PRO 6000 Blackwell Server Edition',
          gpuShort: 'G4',
          vramTotalMb: 97887,
          vramUsedMb: 1200,
          gpuUtilPct: 5,
          cpuCores: 12,
          ramGb: 176,
        })),
        deployGuardian: vi.fn(async () => true),
        inspectRemoteActivity: vi.fn(async () => ({
          activeJobs: 1,
          lastActivityAt: 1_700_000_500_000,
        })),
        now: () => 1_700_000_600_000,
      },
    });

    expect(status.phase).toBe('compute_only');
    expect(status.aiStatus).toBe('stopped');
    expect(status.activeSession).toBe(true);
    expect(status.tunnelOpen).toBe(false);
    expect(status.serverHealthy).toBe(false);
    expect(status.activeComputeJobs).toBe(1);
    expect(status.vmGuardActive).toBe(true);
  });
});

describe('remote background job tracking and host watchdog re-evaluation', () => {
  it('separates in-flight local compute ops from remote background jobs', () => {
    createIsolatedStateFile();
    const t0 = 1_700_000_000_000;

    expect(beginColabComputeJob(t0).activeComputeJobs).toBe(1);
    expect(noteRemoteBackgroundJobStarted(t0 + 1000).activeComputeJobs).toBe(2);
    expect(endColabComputeJob(t0 + 2000).activeComputeJobs).toBe(1);
    expect(setRemoteBackgroundJobCount(0, t0 + 3000).activeComputeJobs).toBe(0);
  });

  it('prevents premature stop_vm during active remote jobs, preserves state on transient probe failure, and triggers stop_vm once remote jobs drop to 0', async () => {
    vi.useFakeTimers();
    createIsolatedStateFile();

    let fakeNow = 1_700_000_000_000;
    const stopVmMock = vi.fn(async () => getColabQwenStatus());
    const stopAiMock = vi.fn(async () => getColabQwenStatus());
    const onAutoStop = vi.fn();

    // Seed active compute-only VM with initial activity at fakeNow
    await refreshColabQwenStatus({
      deps: {
        checkHealth: async () => false,
        runUsage: async () => ({
          stdout: 'Current balance: 1200\nUsage rate: 12.35/hr\nActive assignments: 1\n',
          stderr: '',
          code: 0,
        }),
        inspectRemoteActivity: async () => ({
          activeJobs: 1,
          lastActivityAt: fakeNow,
        }),
        now: () => fakeNow,
      },
    });
    expect(getColabQwenStatus().activeSession).toBe(true);
    expect(getColabQwenStatus().activeComputeJobs).toBe(1);

    let probeResult: { activeJobs: number; lastActivityAt: number | null } | null = {
      activeJobs: 1,
      lastActivityAt: fakeNow,
    };
    const inspectRemoteActivity = vi.fn(async () => probeResult);

    const stopWatchdog = startColabWatchdog({
      intervalMs: 1_000,
      refreshEveryTicks: 100,
      onAutoStop,
      deps: {
        inspectRemoteActivity,
        fetchSlotUsage: async () => null,
        ensureGuardian: async () => true,
        stopAiEngine: stopAiMock,
        stopVm: stopVmMock,
        now: () => fakeNow,
      },
    });

    try {
      // 1) 45 min later: remote training job is STILL running -> MUST NOT stop VM
      fakeNow += 45 * MIN;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(inspectRemoteActivity).toHaveBeenCalledTimes(1);
      expect(stopVmMock).not.toHaveBeenCalled();
      expect(getColabQwenStatus().activeComputeJobs).toBe(1);

      // 2) 40 min later: SSH probe transiently fails/times out -> MUST NOT falsely zero out known job
      fakeNow += 40 * MIN;
      probeResult = null;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stopVmMock).not.toHaveBeenCalled();
      expect(getColabQwenStatus().activeComputeJobs).toBe(1);

      // 3) Remote job finishes (activeJobs -> 0, lastActivityAt = fakeNow) -> activeComputeJobs drops to 0, still fresh so no stop yet
      probeResult = { activeJobs: 0, lastActivityAt: fakeNow };
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getColabQwenStatus().activeComputeJobs).toBe(0);
      expect(stopVmMock).not.toHaveBeenCalled();

      // 4) 121 min (default idle limit is 2 hours) after job finished with 0 active jobs ->
      //    watchdog cleanly triggers stop_vm
      fakeNow += 121 * MIN;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stopVmMock).toHaveBeenCalledTimes(1);
      expect(onAutoStop).toHaveBeenCalledWith(expect.objectContaining({ kind: 'stop_vm' }));
    } finally {
      stopWatchdog();
    }
  });

  it('invokes reapAutoScaled on every tick even when the main AI VM is stopped', async () => {
    vi.useFakeTimers();
    const stateFile = createIsolatedStateFile();
    writeFileSync(
      stateFile,
      JSON.stringify({
        ownerPid: process.pid,
        status: {
          phase: 'stopped',
          aiStatus: 'stopped',
          activeSession: false,
          serverHealthy: false,
          updatedAt: Date.now(),
        },
      }),
      'utf8'
    );
    expect(getColabQwenStatus().activeSession).toBe(false);

    const reapAutoScaled = vi.fn(async () => ['sovra-yedek-1']);
    const inspectRemoteActivity = vi.fn(async () => null);
    const stopWatchdog = startColabWatchdog({
      intervalMs: 1_000,
      deps: {
        reapAutoScaled,
        inspectRemoteActivity,
      },
    });

    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reapAutoScaled).toHaveBeenCalledTimes(1);
      expect(inspectRemoteActivity).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(reapAutoScaled).toHaveBeenCalledTimes(2);
    } finally {
      stopWatchdog();
    }
  });
});

describe('immediate starting state on startColabComputeVm and startColabAiEngine', () => {
  it('immediately emits starting_vm before slow async CLI calls in startColabComputeVm', async () => {
    createIsolatedStateFile();
    createFailingDummyColabCli();

    const promise = startColabComputeVm({ gpu: 'G4' });
    const immediate = getColabQwenStatus();
    expect(immediate.phase).toBe('starting_vm');

    await expect(promise).rejects.toThrow();
  });

  it('immediately emits starting_server and aiStatus=starting before slow async CLI calls in startColabAiEngine', async () => {
    createIsolatedStateFile();
    createFailingDummyColabCli();

    const promise = startColabAiEngine({ variant: 'original' });
    const immediate = getColabQwenStatus();
    expect(immediate.phase).toBe('starting_server');
    expect(immediate.aiStatus).toBe('starting');

    await expect(promise).rejects.toThrow();
  });
});

describe('config persistence, clamping, and legacy state hydration', () => {
  it('hydrates older state files missing new fields safely', () => {
    const stateFile = createIsolatedStateFile();
    const legacyState = {
      ownerPid: 999_999,
      status: {
        phase: 'running',
        variant: 'uncensored',
        stageLabel: 'Colab G4 · Sansürsüz',
        balanceUnits: 1200,
        usageRatePerHour: 12.35,
        activeSession: true,
        tunnelOpen: true,
        serverHealthy: true,
        error: null,
        updatedAt: Date.now() + 10_000,
      },
    };
    writeFileSync(stateFile, JSON.stringify(legacyState), 'utf8');

    expect(resolveSharedStatePath()).toBe(stateFile);
    expect(resolveColabConfigPath()).toBe(join(join(stateFile, '..'), 'config.json'));

    const status = getColabQwenStatus();
    expect(status.phase).toBe('running');
    expect(status.aiStatus).toBe('running');
    expect(status.autoOffloadEnabled).toBe(true);
    expect(status.offloadMode).toBe('hybrid');
    expect(status.computeIdleTimeoutMinutes).toBe(DEFAULT_COMPUTE_IDLE_MINUTES);
    expect(status.aiIdleTimeoutMinutes).toBe(DEFAULT_AI_IDLE_MINUTES);
    expect(status.activeComputeJobs).toBe(0);
    expect(status.hardware).toBeNull();
    expect(status.vmGuardActive).toBe(false);
    expect(status.autoStopNotice).toBeNull();
  });

  it('clamps and persists compute config via updateColabComputeConfig', async () => {
    createIsolatedStateFile();
    const updated = await updateColabComputeConfig({
      autoOffloadEnabled: false,
      computeIdleTimeoutMinutes: 999,
      aiIdleTimeoutMinutes: 1,
    });

    expect(updated.autoOffloadEnabled).toBe(false);
    expect(updated.offloadMode).toBe('off');
    expect(updated.computeIdleTimeoutMinutes).toBe(720);
    expect(updated.aiIdleTimeoutMinutes).toBe(5);

    const configPath = resolveColabConfigPath();
    expect(existsSync(configPath)).toBe(true);
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(persisted).toEqual({
      autoOffloadEnabled: false,
      offloadMode: 'off',
      autoScaleEnabled: true,
      computeIdleTimeoutMinutes: 720,
      aiIdleTimeoutMinutes: 5,
      idleDefaultsVersion: 2,
    });
    expect(getColabComputeConfig()).toEqual({
      autoOffloadEnabled: false,
      offloadMode: 'off',
      autoScaleEnabled: true,
      computeIdleTimeoutMinutes: 720,
      aiIdleTimeoutMinutes: 5,
    });

    const lowClamped = await updateColabComputeConfig({
      computeIdleTimeoutMinutes: 2,
      aiIdleTimeoutMinutes: 5000,
    });
    expect(lowClamped.computeIdleTimeoutMinutes).toBe(5);
    expect(lowClamped.aiIdleTimeoutMinutes).toBe(720);
    expect(lowClamped.offloadMode).toBe('off');
  });

  it('persists 3-mode offloadMode cleanly and stays backward-compatible with autoOffloadEnabled patches', async () => {
    const stateFile = createIsolatedStateFile();
    const configPath = resolveColabConfigPath();

    // Varsayılan hibrit moddur.
    expect(getColabComputeConfig().offloadMode).toBe('hybrid');
    expect(getColabQwenStatus().offloadMode).toBe('hybrid');

    // colab_all modu autoOffloadEnabled=true olarak kaydedilir.
    const allMode = await updateColabComputeConfig({ offloadMode: 'colab_all' });
    expect(allMode.offloadMode).toBe('colab_all');
    expect(allMode.autoOffloadEnabled).toBe(true);
    expect(JSON.parse(readFileSync(configPath, 'utf8')).offloadMode).toBe('colab_all');
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).status.offloadMode).toBe('colab_all');

    // Eski boolean patch `autoOffloadEnabled: true` mevcut `colab_all` modunu korur.
    const keptAll = await updateColabComputeConfig({ autoOffloadEnabled: true });
    expect(keptAll.offloadMode).toBe('colab_all');
    expect(keptAll.autoOffloadEnabled).toBe(true);

    // Eski boolean patch `autoOffloadEnabled: false` modu `off` yapar.
    const offMode = await updateColabComputeConfig({ autoOffloadEnabled: false });
    expect(offMode.offloadMode).toBe('off');
    expect(offMode.autoOffloadEnabled).toBe(false);

    // `off` sonrası `autoOffloadEnabled: true` modu `hybrid`e döndürür.
    const backHybrid = await updateColabComputeConfig({ autoOffloadEnabled: true });
    expect(backHybrid.offloadMode).toBe('hybrid');
    expect(backHybrid.autoOffloadEnabled).toBe(true);

    // Diskte `offloadMode` olmayan eski config.json dosyası geriye uyumlu okunur.
    writeFileSync(
      configPath,
      JSON.stringify({
        autoOffloadEnabled: false,
        computeIdleTimeoutMinutes: 60,
        aiIdleTimeoutMinutes: 90,
        idleDefaultsVersion: 2,
      }),
      'utf8'
    );
    expect(getColabComputeConfig()).toMatchObject({
      autoOffloadEnabled: false,
      offloadMode: 'off',
    });
    expect(getColabQwenStatus()).toMatchObject({
      autoOffloadEnabled: false,
      offloadMode: 'off',
    });
  });

  it('caps computeIdleTimeoutMinutes at 10m for auto-scaled work slots while pushing full timeout to manual slots', async () => {
    const stateFile = createIsolatedStateFile();
    const workFile = join(join(stateFile, '..'), 'work-slot.json');
    const prevWorkFile = process.env.SOVRA_COLAB_WORK_STATE_FILE;
    process.env.SOVRA_COLAB_WORK_STATE_FILE = workFile;

    try {
      writeColabWorkSlotStatus(
        { active: true, phase: 'running', session: 'sovra-is', machine: 'T4_HM', autoScaled: false },
        'sovra-is'
      );
      writeColabWorkSlotStatus(
        {
          active: true,
          phase: 'running',
          session: 'sovra-yedek-1',
          machine: 'L4',
          autoScaled: true,
        },
        'sovra-yedek-1'
      );

      const pushGuardianConfig = vi.fn(async () => true);
      await updateColabComputeConfig(
        { computeIdleTimeoutMinutes: 120, aiIdleTimeoutMinutes: 180 },
        { pushGuardianConfig }
      );

      expect(pushGuardianConfig).toHaveBeenCalledWith(expect.any(String), 'sovra-is', {
        computeIdleTimeoutMinutes: 120,
        aiIdleTimeoutMinutes: 180,
      });
      expect(pushGuardianConfig).toHaveBeenCalledWith(expect.any(String), 'sovra-yedek-1', {
        computeIdleTimeoutMinutes: 10,
        aiIdleTimeoutMinutes: 180,
      });

      // Kullanıcı 10 dakikanın altında bir değer seçerse (ör. 5 dk) yedek makine de ona düşer.
      pushGuardianConfig.mockClear();
      await updateColabComputeConfig(
        { computeIdleTimeoutMinutes: 5, aiIdleTimeoutMinutes: 60 },
        { pushGuardianConfig }
      );
      expect(pushGuardianConfig).toHaveBeenCalledWith(expect.any(String), 'sovra-yedek-1', {
        computeIdleTimeoutMinutes: 5,
        aiIdleTimeoutMinutes: 60,
      });
    } finally {
      if (prevWorkFile === undefined) delete process.env.SOVRA_COLAB_WORK_STATE_FILE;
      else process.env.SOVRA_COLAB_WORK_STATE_FILE = prevWorkFile;
    }
  });

  it('tracks compute jobs and activity timestamps cleanly', () => {
    createIsolatedStateFile();
    const t1 = 1_700_000_100_000;
    const s1 = beginColabComputeJob(t1);
    expect(s1.activeComputeJobs).toBe(1);
    expect(s1.lastComputeActivityAt).toBe(t1);

    const s2 = endColabComputeJob(t1 + 5000);
    expect(s2.activeComputeJobs).toBe(0);
    expect(s2.lastComputeActivityAt).toBe(t1 + 5000);

    const s3 = recordColabAiActivity(t1 + 9000);
    expect(s3.lastAiActivityAt).toBe(t1 + 9000);
    expect(s3.lastComputeActivityAt).toBe(t1 + 9000);

    const s4 = recordColabComputeActivity(t1 + 12_000);
    expect(s4.lastComputeActivityAt).toBe(t1 + 12_000);
    expect(s4.lastAiActivityAt).toBe(t1 + 9000);
  });
});

describe('registry exports', () => {
  it('re-exports all Colab runtime, watchdog, and compute APIs', () => {
    const expectedFns = [
      'ensureColabQwenReady',
      'getColabQwenStatus',
      'refreshColabQwenStatus',
      'stopColabQwenRuntime',
      'subscribeColabQwenStatus',
      'isStopMachineIntent',
      'isStopAiEngineIntent',
      'stopColabAiEngine',
      'startColabAiEngine',
      'startColabComputeVm',
      'updateColabComputeConfig',
      'getColabComputeConfig',
      'evaluateColabIdlePolicy',
      'startColabWatchdog',
      'ensureColabVmGuardian',
      'buildVmGuardianScript',
      'resolveSharedStatePath',
      'resolveColabConfigPath',
      'recordColabAiActivity',
      'recordColabComputeActivity',
      'beginColabComputeJob',
      'endColabComputeJob',
      'execOnColab',
      'startColabJob',
      'getColabJobStatus',
      'stopColabJob',
      'uploadToColab',
      'downloadFromColab',
      'inspectColabHardware',
      'parseColabHardwareOutput',
      'classifyColabCommand',
      'invalidateProjectSyncSession',
    ] as const;

    for (const key of expectedFns) {
      expect(typeof agentsRegistry[key]).toBe('function');
    }
    expect(agentsRegistry.DEFAULT_COMPUTE_IDLE_MINUTES).toBe(120);
    expect(agentsRegistry.DEFAULT_AI_IDLE_MINUTES).toBe(120);
    expect(agentsRegistry.AUTO_SCALE_VM_GUARD_IDLE_MINUTES).toBe(10);
    expect(agentsRegistry.AUTO_SCALE_IDLE_GRACE_MS).toBe(10 * 60_000);
  });
});

describe('shared Colab SSH master (multiplexing)', () => {
  const env = { HOME: '/Users/tester' };

  it('places the control socket under the Sovra Colab state dir and rejects bad sessions', () => {
    expect(resolveColabSshControlPath('qwen4', env)).toBe(
      '/Users/tester/.local/share/sovra-colab-qwen4/mux-qwen4.sock'
    );
    expect(() => resolveColabSshControlPath('qwen4; rm -rf /', env)).toThrow(
      /Geçersiz Colab oturum adı/
    );
  });

  it('builds client args that reuse the master and never open a second connection by themselves', () => {
    const args = buildColabMuxSshArgs('/usr/local/bin/colab', 'qwen4', ['-O', 'check'], env);
    expect(args).toContain(
      'ControlPath=/Users/tester/.local/share/sovra-colab-qwen4/mux-qwen4.sock'
    );
    expect(args).toContain('ControlMaster=no');
    expect(args.join(' ')).not.toContain('--force');
    expect(args.join(' ')).toContain('--colab-internal-mode cmd');
    expect(args.slice(-2)).toEqual(['-O', 'check']);
  });

  it('uses the cmd bridge for the master so a missing session is never auto-created', () => {
    const masterArgs = buildColabSshArgs('/usr/local/bin/colab', 'qwen4', ['-M', '-N'], {
      cmdMode: true,
    });
    expect(masterArgs[1]).toBe(
      "ProxyCommand='/usr/local/bin/colab' ssh --proxy-mode -s 'qwen4' --colab-internal-mode cmd"
    );
  });

  it('starts remote commands in /content like colab ssh does', () => {
    expect(wrapColabMuxRemoteCommand('ls')).toBe('cd /content 2>/dev/null || true; ls');
  });

  it('runs commands over the shared master instead of a new colab ssh connection', async () => {
    const runCommand = vi.fn(async () => ({ stdout: 'ok\n', stderr: '', code: 0 }));
    const ensureMaster = vi.fn(async () => true);

    const res = await runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['bash'], {
      input: 'echo ok',
      runCommand,
      useMultiplex: true,
      ensureMaster,
    });

    expect(res.code).toBe(0);
    expect(ensureMaster).toHaveBeenCalledWith('/usr/local/bin/colab', 'qwen4');
    expect(runCommand).toHaveBeenCalledTimes(1);
    const [bin, args] = runCommand.mock.calls[0] as unknown as [string, string[]];
    expect(bin).toBe('ssh');
    expect(args).toContain('ControlMaster=no');
    expect(args.slice(-3)).toEqual(['root@colab', 'cd /content 2>/dev/null || true;', 'bash']);
  });

  it('re-establishes the master once when the mux client fails because the master died', async () => {
    const runCommand = vi
      .fn()
      .mockResolvedValueOnce({ stdout: '', stderr: 'mux_client_request_session: read', code: 255 })
      .mockResolvedValueOnce({ stdout: 'second\n', stderr: '', code: 0 });
    const ensureMaster = vi.fn(async () => true);
    const isMasterAlive = vi.fn(async () => false);

    const res = await runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['echo hi'], {
      runCommand,
      useMultiplex: true,
      ensureMaster,
      isMasterAlive,
    });

    expect(res).toEqual({ stdout: 'second\n', stderr: '', code: 0 });
    expect(ensureMaster).toHaveBeenCalledTimes(2);
    expect(runCommand).toHaveBeenCalledTimes(2);
  });

  it('does not retry a remote command that itself exited 255 while the master is alive', async () => {
    const runCommand = vi.fn(async () => ({ stdout: '', stderr: '', code: 255 }));
    const res = await runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['exit 255'], {
      runCommand,
      useMultiplex: true,
      ensureMaster: async () => true,
      isMasterAlive: async () => true,
    });
    expect(res.code).toBe(255);
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it('falls back to plain colab ssh when the shared master cannot be established', async () => {
    const runCommand = vi.fn(async () => ({ stdout: 'legacy\n', stderr: '', code: 0 }));
    const res = await runColabSshCommand('/usr/local/bin/colab', 'qwen4', ['echo legacy'], {
      runCommand,
      useMultiplex: true,
      ensureMaster: async () => false,
    });
    expect(res.stdout).toBe('legacy\n');
    expect(runCommand).toHaveBeenCalledWith(
      '/usr/local/bin/colab',
      ['ssh', '-s', 'qwen4', '--', 'echo legacy'],
      {}
    );
  });

  it('detects mux MaxSessions overflow and retries cleanly without killing the master', async () => {
    expect(
      isColabSshMuxSessionLimitError({
        code: 255,
        stdout: '',
        stderr: 'mux_client_request_session: session request failed: Session open refused by peer',
      })
    ).toBe(true);
    expect(isColabSshMuxSessionLimitError({ code: 255, stdout: '', stderr: '' })).toBe(false);
    expect(
      isColabSshMuxSessionLimitError({
        code: 1,
        stdout: '',
        stderr: 'Session open refused by peer',
      })
    ).toBe(false);

    const runCommand = vi
      .fn()
      .mockResolvedValueOnce({
        stdout: '',
        stderr: 'mux_client_request_session: session request failed: Session open refused by peer',
        code: 255,
      })
      .mockResolvedValueOnce({ stdout: 'parallel-ok\n', stderr: '', code: 0 });
    const ensureMaster = vi.fn(async () => true);
    const isMasterAlive = vi.fn(async () => true);
    const sleep = vi.fn(async () => undefined);

    const res = await runColabSshCommand('/usr/local/bin/colab', 'sovra-is', ['echo ok'], {
      runCommand,
      useMultiplex: true,
      ensureMaster,
      isMasterAlive,
      sleep,
    });

    expect(res).toEqual({ stdout: 'parallel-ok\n', stderr: '', code: 0 });
    expect(runCommand).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(isMasterAlive).not.toHaveBeenCalled();

    const snippet = buildRaiseColabSshdMaxSessionsSnippet('/content/.sovra-compute');
    expect(snippet).toContain(`MaxSessions ${COLAB_SSHD_MAX_SESSIONS}`);
    expect(snippet).toContain('sshd -t');
    expect(snippet).toContain('kill -HUP');
  });
});

describe('assertActiveColabSession work-slot fast path and probe coalescing', () => {
  const originalWorkEnv = process.env.SOVRA_COLAB_WORK_STATE_FILE;

  afterEach(() => {
    resetActiveColabSessionCache();
    if (originalWorkEnv === undefined) delete process.env.SOVRA_COLAB_WORK_STATE_FILE;
    else process.env.SOVRA_COLAB_WORK_STATE_FILE = originalWorkEnv;
  });

  it('skips colab sessions CLI when the target work slot is active in local state', async () => {
    const stateFile = createIsolatedStateFile();
    process.env.SOVRA_COLAB_WORK_STATE_FILE = join(stateFile, '..', 'work-slot.json');
    writeColabWorkSlotStatus(
      { active: true, phase: 'running', session: 'sovra-is', machine: 'T4_HM' },
      'sovra-is'
    );

    const runSessions = vi.fn(async () => ({ stdout: '[sovra-is]\n', stderr: '', code: 0 }));
    await assertActiveColabSession('colab', 'sovra-is', { runSessions });
    expect(runSessions).not.toHaveBeenCalled();
  });

  it('coalesces parallel colab sessions probes and caches verified sessions briefly', async () => {
    const stateFile = createIsolatedStateFile();
    process.env.SOVRA_COLAB_WORK_STATE_FILE = join(stateFile, '..', 'work-slot.json');
    let clock = 1_700_000_000_000;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const runSessions = vi.fn(async () => {
      await gate;
      return { stdout: '[custom-vm] Hardware: L4\n', stderr: '', code: 0 };
    });

    const p1 = assertActiveColabSession('colab', 'custom-vm', { runSessions, now: () => clock });
    const p2 = assertActiveColabSession('colab', 'custom-vm', { runSessions, now: () => clock });
    const p3 = assertActiveColabSession('colab', 'custom-vm', { runSessions, now: () => clock });
    release();
    await Promise.all([p1, p2, p3]);
    expect(runSessions).toHaveBeenCalledTimes(1);

    // Önbellek süresi içinde ikinci sorgu tekrar CLI çağırmaz.
    clock += 5_000;
    await assertActiveColabSession('colab', 'custom-vm', { runSessions, now: () => clock });
    expect(runSessions).toHaveBeenCalledTimes(1);
  });
});
