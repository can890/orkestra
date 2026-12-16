import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  CINETIC_GUIDE_KEYS,
  CINETIC_REQUIRED_PYTHON_PACKAGES,
  CINETIC_VERSION,
  DEFAULT_CINETIC_SETTINGS,
  type CineticCliTool,
  type CineticGuideKey,
  type CineticSettings,
} from '@core/features/cinetic/api/cinetic-model';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CineticService, type CineticExecOptions, type CineticExecRunner } from './cinetic-service';

async function createFakeBundledSkill(resourcesDir: string): Promise<string> {
  const skillDir = join(resourcesDir, 'cinetic-studio');
  await mkdir(join(skillDir, 'references'), { recursive: true });
  await mkdir(join(skillDir, 'scripts', '__pycache__'), { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), '# Cinetic v3 Skill\n', 'utf8');
  await writeFile(join(skillDir, 'references', 'launch.md'), '# Launch Guide\n', 'utf8');
  await writeFile(join(skillDir, 'references', 'effects.md'), '# Effects Guide\n', 'utf8');
  await writeFile(join(skillDir, 'references', 'directing.md'), '# Directing Guide\n', 'utf8');
  await writeFile(join(skillDir, 'references', 'type-and-vfx.md'), '# Type & VFX Guide\n', 'utf8');
  await writeFile(join(skillDir, 'references', 'tools.md'), '# Tools Guide\n', 'utf8');
  await writeFile(join(skillDir, 'scripts', 'sound.py'), 'print("sound")\n', 'utf8');
  await writeFile(join(skillDir, 'scripts', 'tempo.py'), 'print("tempo")\n', 'utf8');
  await writeFile(join(skillDir, 'scripts', 'review.py'), 'print("review")\n', 'utf8');
  await writeFile(
    join(skillDir, 'scripts', '__pycache__', 'sound.cpython-312.pyc'),
    'junk',
    'utf8'
  );
  await writeFile(join(skillDir, 'scripts', 'stale.pyc'), 'junk', 'utf8');
  return skillDir;
}

async function touchExecutable(filePath: string): Promise<void> {
  await mkdir(join(filePath, '..'), { recursive: true });
  await writeFile(filePath, '#!/bin/sh\nexit 0\n', 'utf8');
  await chmod(filePath, 0o755);
}

describe('CineticService', () => {
  let rootDir: string;
  let homeDir: string;
  let resourcesDir: string;
  let stateDir: string;
  let binDir: string;
  let projectDir: string;
  let settings: CineticSettings;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'orkestra-cinetic-service-'));
    homeDir = join(rootDir, 'home');
    resourcesDir = join(rootDir, 'resources');
    stateDir = join(rootDir, 'state');
    binDir = join(homeDir, '.local', 'bin');
    projectDir = join(rootDir, 'project');
    await mkdir(homeDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await createFakeBundledSkill(resourcesDir);
    settings = { ...DEFAULT_CINETIC_SETTINGS };
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('syncs bundled skills to universal and existing agent roots, skips cache files, and stays idempotent', async () => {
    await mkdir(join(homeDir, '.claude'), { recursive: true });
    await mkdir(join(homeDir, '.gemini', 'config'), { recursive: true });

    const service = new CineticService({
      settings: async () => settings,
      homeDir,
      resourcesPath: resourcesDir,
      stateDir,
      env: { PATH: binDir },
      exec: vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: '', timedOut: false })),
      now: () => 1_700_000_000_000,
    });

    const first = await service.syncSkills();
    expect(first.ok).toBe(true);
    expect(first.syncedAgents).toEqual(['universal', 'claude', 'gemini', 'antigravity']);
    expect(first.skippedAgents).toEqual(['codex', 'kimi']);

    const universalSkillMd = join(homeDir, '.agents', 'skills', 'cinetic-studio', 'SKILL.md');
    const claudeSkillMd = join(homeDir, '.claude', 'skills', 'cinetic-studio', 'SKILL.md');
    const antigravitySkillMd = join(
      homeDir,
      '.gemini',
      'config',
      'skills',
      'cinetic-studio',
      'SKILL.md'
    );
    expect(await readFile(universalSkillMd, 'utf8')).toBe('# Cinetic v3 Skill\n');
    expect(await readFile(claudeSkillMd, 'utf8')).toBe('# Cinetic v3 Skill\n');
    expect(await readFile(antigravitySkillMd, 'utf8')).toBe('# Cinetic v3 Skill\n');

    // __pycache__ and .pyc must not be copied
    await expect(
      stat(join(homeDir, '.agents', 'skills', 'cinetic-studio', 'scripts', '__pycache__'))
    ).rejects.toThrow();
    await expect(
      stat(join(homeDir, '.agents', 'skills', 'cinetic-studio', 'scripts', 'stale.pyc'))
    ).rejects.toThrow();

    // Stamp check: second sync should not rewrite unchanged files
    const stampPath = join(homeDir, '.agents', 'skills', 'cinetic-studio', '.sovra-cinetic-stamp');
    const mtimeBefore = (await stat(stampPath)).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));

    const second = await service.syncSkills();
    expect(second.ok).toBe(true);
    const mtimeAfter = (await stat(stampPath)).mtimeMs;
    expect(mtimeAfter).toBe(mtimeBefore);

    // Modifying a bundled file changes the stamp and re-syncs
    await writeFile(join(resourcesDir, 'cinetic-studio', 'SKILL.md'), '# Cinetic v3 Updated\n');
    const third = await service.syncSkills();
    expect(third.ok).toBe(true);
    expect(await readFile(universalSkillMd, 'utf8')).toBe('# Cinetic v3 Updated\n');
  });

  it('probes managed venv python, packages, and ffmpeg and writes atomic state.json', async () => {
    const venvPython = join(stateDir, 'venv', 'bin', 'python');
    const ffmpegPath = join(binDir, 'ffmpeg');
    const ffprobePath = join(binDir, 'ffprobe');
    await touchExecutable(venvPython);
    await touchExecutable(ffmpegPath);
    await touchExecutable(ffprobePath);

    const exec = vi.fn<CineticExecRunner>(async (file, args) => {
      if (file === venvPython && args[0] === '-c') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: '3.12.7',
            ok: true,
            installed: [...CINETIC_REQUIRED_PYTHON_PACKAGES],
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (file === ffmpegPath && args[0] === '-version') {
        return {
          exitCode: 0,
          stdout: 'ffmpeg version 7.1 Copyright (c) FFmpeg developers\n',
          stderr: '',
          timedOut: false,
        };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected', timedOut: false };
    });

    const service = new CineticService({
      settings: async () => settings,
      homeDir,
      resourcesPath: resourcesDir,
      stateDir,
      env: { PATH: binDir },
      exec,
      isExecutable: async (p) => p === venvPython || p === ffmpegPath || p === ffprobePath,
      now: () => 1_734_000_000_000,
    });

    const status = await service.status(true);
    expect(status.ready).toBe(true);
    expect(status.version).toBe(CINETIC_VERSION);
    expect(status.bundledAvailable).toBe(true);
    expect(status.python).toEqual({
      available: true,
      path: venvPython,
      version: '3.12.7',
      isManagedVenv: true,
    });
    expect(status.ffmpeg).toEqual({
      available: true,
      path: ffmpegPath,
      ffprobePath,
      version: 'ffmpeg version 7.1 Copyright (c) FFmpeg developers',
    });
    expect(status.deps).toEqual({
      ready: true,
      installed: [...CINETIC_REQUIRED_PYTHON_PACKAGES],
      missing: [],
    });
    expect(status.message).toBeNull();

    const snapshot = JSON.parse(await readFile(join(stateDir, 'state.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(snapshot).toEqual({
      version: CINETIC_VERSION,
      enabled: true,
      autoTrigger: true,
      skillDir: join(resourcesDir, 'cinetic-studio'),
      scriptsDir: join(resourcesDir, 'cinetic-studio', 'scripts'),
      pythonPath: venvPython,
      ffmpegPath,
      ffprobePath,
      depsReady: true,
      missingPackages: [],
      syncedAgents: [],
      updatedAt: 1_734_000_000_000,
    });
  });

  it('returns structured Turkish diagnostics without throwing when tools are missing', async () => {
    const service = new CineticService({
      settings: async () => settings,
      homeDir,
      resourcesPath: resourcesDir,
      stateDir,
      env: { PATH: '' },
      isExecutable: async () => false,
      exec: vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: '', timedOut: false })),
      now: () => 100,
    });

    const status = await service.status(true);
    expect(status.ready).toBe(false);
    expect(status.python.available).toBe(false);
    expect(status.ffmpeg.available).toBe(false);
    expect(status.deps.ready).toBe(false);
    expect(status.deps.missing).toEqual([...CINETIC_REQUIRED_PYTHON_PACKAGES]);
    expect(status.message).toContain('Python 3.10+ bulunamadı');
    expect(status.message).toContain('FFmpeg bulunamadı');
  });

  it('prepares venv via uv with fallback to >=3.10 and deduplicates concurrent ensureReady calls', async () => {
    const uvPath = join(binDir, 'uv');
    const ffmpegPath = join(binDir, 'ffmpeg');
    const venvPython = join(stateDir, 'venv', 'bin', 'python');
    let venvCreated = false;
    let packagesInstalled = false;
    const calls: Array<{ file: string; args: readonly string[] }> = [];

    const exec = vi.fn<CineticExecRunner>(async (file, args) => {
      calls.push({ file, args });
      if (file === uvPath && args[0] === 'venv') {
        await new Promise((r) => setTimeout(r, 15));
        if (args.includes('3.12')) {
          return { exitCode: 1, stdout: '', stderr: 'no 3.12', timedOut: false };
        }
        venvCreated = true;
        return { exitCode: 0, stdout: 'created venv', stderr: '', timedOut: false };
      }
      if (file === uvPath && args[0] === 'pip') {
        packagesInstalled = true;
        return { exitCode: 0, stdout: 'installed', stderr: '', timedOut: false };
      }
      if (file === venvPython && args[0] === '-c') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: '3.11.9',
            ok: true,
            installed: packagesInstalled ? [...CINETIC_REQUIRED_PYTHON_PACKAGES] : [],
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (file === ffmpegPath && args[0] === '-version') {
        return { exitCode: 0, stdout: 'ffmpeg version 7.0\n', stderr: '', timedOut: false };
      }
      return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
    });

    const service = new CineticService({
      settings: async () => settings,
      homeDir,
      resourcesPath: resourcesDir,
      stateDir,
      env: { PATH: binDir },
      isExecutable: async (p) =>
        p === uvPath || p === ffmpegPath || (venvCreated && p === venvPython),
      exec,
      now: () => 500,
    });

    const [resA, resB] = await Promise.all([service.ensureReady(), service.ensureReady()]);
    expect(resA).toBe(resB);
    expect(resA.ok).toBe(true);
    expect(resA.status.ready).toBe(true);
    expect(resA.installedPackages).toEqual([...CINETIC_REQUIRED_PYTHON_PACKAGES]);
    expect(resA.syncedAgents).toContain('universal');

    // Only one uv pip install call despite two concurrent callers
    const pipCalls = calls.filter((c) => c.file === uvPath && c.args[0] === 'pip');
    expect(pipCalls).toHaveLength(1);
    expect(pipCalls[0].args).toEqual([
      'pip',
      'install',
      '--python',
      venvPython,
      ...CINETIC_REQUIRED_PYTHON_PACKAGES,
    ]);
  });

  it('falls back to system python -m venv and pip when uv is unavailable', async () => {
    const sysPython = join(binDir, 'python3.12');
    const ffmpegPath = join(binDir, 'ffmpeg');
    const venvPython = join(stateDir, 'venv', 'bin', 'python');
    let venvCreated = false;
    let packagesInstalled = false;
    const calls: Array<{ file: string; args: readonly string[] }> = [];

    const exec = vi.fn<CineticExecRunner>(async (file, args) => {
      calls.push({ file, args });
      if (file === sysPython && args[0] === '-c') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ version: '3.12.2', ok: true, installed: [] }),
          stderr: '',
          timedOut: false,
        };
      }
      if (file === sysPython && args[0] === '-m' && args[1] === 'venv') {
        venvCreated = true;
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      }
      if (file === venvPython && args[0] === '-m' && args[1] === 'pip') {
        packagesInstalled = true;
        return { exitCode: 0, stdout: 'Successfully installed', stderr: '', timedOut: false };
      }
      if (file === venvPython && args[0] === '-c') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: '3.12.2',
            ok: true,
            installed: packagesInstalled ? [...CINETIC_REQUIRED_PYTHON_PACKAGES] : [],
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (file === ffmpegPath && args[0] === '-version') {
        return { exitCode: 0, stdout: 'ffmpeg version 7.0\n', stderr: '', timedOut: false };
      }
      return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
    });

    const service = new CineticService({
      settings: async () => settings,
      homeDir,
      resourcesPath: resourcesDir,
      stateDir,
      env: { PATH: binDir },
      isExecutable: async (p) =>
        p === sysPython || p === ffmpegPath || (venvCreated && p === venvPython),
      exec,
      now: () => 600,
    });

    const result = await service.ensureReady();
    expect(result.ok).toBe(true);
    expect(result.status.python.isManagedVenv).toBe(true);
    expect(calls.some((c) => c.file === sysPython && c.args[1] === 'venv')).toBe(true);
    expect(calls.some((c) => c.file === venvPython && c.args[1] === 'pip')).toBe(true);
  });

  it('loads all 6 allowlisted guides with runtime header and rejects unknown guide keys', async () => {
    const venvPython = join(stateDir, 'venv', 'bin', 'python');
    const ffmpegPath = join(binDir, 'ffmpeg');

    const service = new CineticService({
      settings: async () => settings,
      homeDir,
      resourcesPath: resourcesDir,
      stateDir,
      env: { PATH: binDir },
      isExecutable: async (p) => p === venvPython || p === ffmpegPath,
      exec: vi.fn(async (file, args) => {
        if (file === venvPython && args[0] === '-c') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              version: '3.12.0',
              ok: true,
              installed: [...CINETIC_REQUIRED_PYTHON_PACKAGES],
            }),
            stderr: '',
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: 'ffmpeg version 7.1\n', stderr: '', timedOut: false };
      }),
    });

    for (const key of CINETIC_GUIDE_KEYS) {
      const res = await service.loadGuide(key);
      expect(res.ok).toBe(true);
      expect(res.guide).toBe(key);
      expect(res.content).toContain('#');
      expect(res.runtimeHeader).toContain(`pythonPath: ${venvPython}`);
      expect(res.runtimeHeader).toContain(`ffmpegPath: ${ffmpegPath}`);
      expect(res.runtimeHeader).toContain('depsReady: true');
    }

    const bad = await service.loadGuide('../etc/passwd' as CineticGuideKey);
    expect(bad.ok).toBe(false);
    expect(bad.content).toBeNull();
  });

  it('suggests sound via sound.py with sanitized CLI flags and no shell', async () => {
    const venvPython = join(stateDir, 'venv', 'bin', 'python');
    const ffmpegPath = join(binDir, 'ffmpeg');
    let soundCallArgs: readonly string[] = [];

    const exec = vi.fn<CineticExecRunner>(async (file, args) => {
      if (file === venvPython && args[0] === '-c') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: '3.12.0',
            ok: true,
            installed: [...CINETIC_REQUIRED_PYTHON_PACKAGES],
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (file === venvPython && args[0].endsWith('sound.py')) {
        soundCallArgs = args;
        return {
          exitCode: 0,
          stdout: 'Suggested Track A\nSuggested Track B\n',
          stderr: '',
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: 'ffmpeg version 7.1\n', stderr: '', timedOut: false };
    });

    const service = new CineticService({
      settings: async () => settings,
      homeDir,
      resourcesPath: resourcesDir,
      stateDir,
      env: { PATH: binDir },
      isExecutable: async (p) => p === venvPython || p === ffmpegPath,
      exec,
    });

    const res = await service.suggestSound({
      kind: 'music',
      query: 'minimal',
      match: 'pulse',
      prefer: 'electronic crisp',
      avoid: ['Artist X', 'Track Y'],
      shortlist: 3,
    });

    expect(res.ok).toBe(true);
    expect(res.output).toContain('Suggested Track A');
    expect(soundCallArgs).toEqual([
      join(resourcesDir, 'cinetic-studio', 'scripts', 'sound.py'),
      'suggest',
      'music',
      '--match',
      'pulse minimal',
      '--prefer',
      'electronic crisp',
      '--avoid',
      'Artist X',
      '--avoid',
      'Track Y',
      '--shortlist',
      '3',
    ]);
  });

  it('enforces tool allowlist, cwd validation, and PATH/env setup in runTool', async () => {
    const venvPython = join(stateDir, 'venv', 'bin', 'python');
    const ffmpegDir = join(rootDir, 'custom-ffmpeg');
    const ffmpegPath = join(ffmpegDir, 'ffmpeg');
    let capturedOptions: CineticExecOptions | undefined;
    let capturedArgs: readonly string[] = [];

    const exec = vi.fn<CineticExecRunner>(async (file, args, options) => {
      if (file === venvPython && args[0] === '-c') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: '3.12.0',
            ok: true,
            installed: [...CINETIC_REQUIRED_PYTHON_PACKAGES],
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (file === ffmpegPath) {
        return { exitCode: 0, stdout: 'ffmpeg version 7.1\n', stderr: '', timedOut: false };
      }
      capturedArgs = args;
      capturedOptions = options;
      return { exitCode: 0, stdout: 'tempo ok', stderr: '', timedOut: false };
    });

    const service = new CineticService({
      settings: async () => settings,
      homeDir,
      resourcesPath: resourcesDir,
      stateDir,
      env: { PATH: `${ffmpegDir}${delimiter}${binDir}` },
      isExecutable: async (p) => p === venvPython || p === ffmpegPath,
      exec,
    });

    const disallowed = await service.runTool({
      tool: 'kinetic' as CineticCliTool,
      args: [],
      cwd: projectDir,
    });
    expect(disallowed.ok).toBe(false);
    expect(disallowed.stderr).toContain('İzin verilmeyen');

    const relativeCwd = await service.runTool({
      tool: 'tempo',
      args: [],
      cwd: 'relative/path',
    });
    expect(relativeCwd.ok).toBe(false);
    expect(relativeCwd.stderr).toContain('mutlak dizin');

    const missingCwd = await service.runTool({
      tool: 'tempo',
      args: [],
      cwd: join(rootDir, 'does-not-exist'),
    });
    expect(missingCwd.ok).toBe(false);
    expect(missingCwd.stderr).toContain('bulunamadı');

    const nullArg = await service.runTool({
      tool: 'tempo',
      args: ['bad\0arg'],
      cwd: projectDir,
    });
    expect(nullArg.ok).toBe(false);

    const valid = await service.runTool({
      tool: 'tempo',
      args: ['demo.mp4', '--json'],
      cwd: projectDir,
      timeoutMs: 999_999,
    });
    expect(valid.ok).toBe(true);
    expect(valid.stdout).toBe('tempo ok');
    expect(capturedArgs).toEqual([
      join(resourcesDir, 'cinetic-studio', 'scripts', 'tempo.py'),
      'demo.mp4',
      '--json',
    ]);
    expect(capturedOptions?.cwd).toBe(projectDir);
    expect(capturedOptions?.timeoutMs).toBe(300_000);
    expect(capturedOptions?.env?.PYTHONUNBUFFERED).toBe('1');
    expect(capturedOptions?.env?.PATH?.split(delimiter)[0]).toBe(ffmpegDir);
  });
});
