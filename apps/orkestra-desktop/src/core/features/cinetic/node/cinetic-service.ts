import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  CINETIC_CLI_TOOLS,
  CINETIC_GUIDE_KEYS,
  CINETIC_REQUIRED_PYTHON_PACKAGES,
  CINETIC_SKILL_ID,
  CINETIC_VERSION,
  type CineticCliTool,
  type CineticGuideKey,
  type CineticRuntimeStatus,
  type CineticSettings,
  type CineticSetupResult,
  type CineticSyncResult,
} from '@core/features/cinetic/api/cinetic-model';
import type { Logger } from '@orkestra/shared/logger';

const STAMP_FILE_NAME = '.sovra-cinetic-stamp';
const STATE_FILE_NAME = 'state.json';
const MAX_TOOL_ARGS = 40;
const DEFAULT_TOOL_TIMEOUT_MS = 120_000;
const MIN_TOOL_TIMEOUT_MS = 5_000;
const MAX_TOOL_TIMEOUT_MS = 300_000;
const TOOL_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 10_000;
const VENV_CREATE_TIMEOUT_MS = 180_000;
const PIP_INSTALL_TIMEOUT_MS = 300_000;

const PYTHON_PROBE_SCRIPT = [
  'import importlib, json, sys',
  'mods = [("numpy", "numpy"), ("scipy", "scipy"), ("skia-python", "skia"), ("uharfbuzz", "uharfbuzz"), ("opencv-python-headless", "cv2")]',
  'installed = []',
  'for pkg, mod in mods:',
  '    try:',
  '        importlib.import_module(mod)',
  '        installed.append(pkg)',
  '    except Exception:',
  '        pass',
  'print(json.dumps({"version": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}", "ok": sys.version_info >= (3, 10), "installed": installed}))',
].join('\n');

const GUIDE_RELATIVE_PATHS: Record<CineticGuideKey, string> = {
  skill: 'SKILL.md',
  launch: join('references', 'launch.md'),
  effects: join('references', 'effects.md'),
  directing: join('references', 'directing.md'),
  'type-and-vfx': join('references', 'type-and-vfx.md'),
  tools: join('references', 'tools.md'),
};

const CLI_TOOL_SET: ReadonlySet<string> = new Set(CINETIC_CLI_TOOLS);
const GUIDE_KEY_SET: ReadonlySet<string> = new Set(CINETIC_GUIDE_KEYS);

type AgentSkillTarget = {
  agent: string;
  parentRoot: string | null;
  skillsRoot: string;
};

export type CineticExecOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBuffer?: number;
};

export type CineticExecResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export type CineticExecRunner = (
  file: string,
  args: readonly string[],
  options?: CineticExecOptions
) => Promise<CineticExecResult>;

export type CineticStateSnapshot = {
  version: string;
  enabled: boolean;
  autoTrigger: boolean;
  skillDir: string | null;
  scriptsDir: string | null;
  pythonPath: string | null;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  depsReady: boolean;
  missingPackages: string[];
  syncedAgents: string[];
  updatedAt: number;
};

export type CineticGuideResult = {
  ok: boolean;
  guide: string;
  path: string | null;
  content: string | null;
  runtimeHeader: string;
  error?: string;
};

export type CineticSoundSuggestInput = {
  kind: 'music' | 'fx';
  query?: string;
  prefer?: string;
  match?: string;
  avoid?: string[];
  shortlist?: number;
};

export type CineticSoundSuggestResult = {
  ok: boolean;
  output: string;
  error: string | null;
};

export type CineticRunToolInput = {
  tool: CineticCliTool;
  args: string[];
  cwd: string;
  timeoutMs?: number;
};

export type CineticRunToolResult = {
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  pythonPath: string | null;
  scriptPath: string | null;
  cwd: string;
};

export type CineticServiceDeps = {
  settings: () => Promise<CineticSettings>;
  exec?: CineticExecRunner;
  homeDir?: string;
  resourcesPath?: string | null;
  appPath?: string | null;
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  logger?: Pick<Logger, 'debug' | 'info' | 'warn' | 'error'>;
  now?: () => number;
  stateDir?: string;
  platform?: NodeJS.Platform;
  isExecutable?: (path: string) => Promise<boolean>;
};

export const nodeCineticExec: CineticExecRunner = (file, args, options) =>
  new Promise((resolvePromise) => {
    const child = execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        cwd: options?.cwd,
        env: options?.env,
        timeout: options?.timeoutMs ?? PROBE_TIMEOUT_MS,
        maxBuffer: options?.maxBuffer ?? TOOL_MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        const timedOut = failure?.killed === true;
        const exitCode = failure ? (typeof failure.code === 'number' ? failure.code : 1) : 0;
        resolvePromise({
          exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? (failure && !stderr ? failure.message : '')),
          timedOut,
        });
      }
    );
    child.stdin?.end();
  });

const noopLogger: Pick<Logger, 'debug' | 'info' | 'warn' | 'error'> = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultIsExecutable(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

function shouldSkipSkillEntry(name: string): boolean {
  return (
    name === '__pycache__' ||
    name === '.DS_Store' ||
    name === STAMP_FILE_NAME ||
    name.endsWith('.pyc')
  );
}

async function collectRelativeFiles(rootDir: string, currentDir = rootDir): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files: string[] = [];
  for (const entry of entries) {
    if (shouldSkipSkillEntry(entry.name)) continue;
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectRelativeFiles(rootDir, fullPath)));
    } else if (entry.isFile()) {
      files.push(relative(rootDir, fullPath));
    }
  }
  return files;
}

async function computeDirectoryHash(rootDir: string): Promise<string> {
  const hash = createHash('sha256');
  hash.update(`cinetic:${CINETIC_VERSION}\n`);
  const relFiles = await collectRelativeFiles(rootDir);
  for (const relPath of relFiles) {
    hash.update(relPath.replaceAll('\\', '/'));
    hash.update('\0');
    hash.update(await readFile(join(rootDir, relPath)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function copySkillDirectory(
  sourceDir: string,
  targetDir: string,
  stamp: string
): Promise<void> {
  const parentDir = dirname(targetDir);
  await mkdir(parentDir, { recursive: true });
  const stageDir = join(
    parentDir,
    `.${CINETIC_SKILL_ID}-stage-${process.pid}-${randomBytes(4).toString('hex')}`
  );
  try {
    await mkdir(stageDir, { recursive: true });
    const relFiles = await collectRelativeFiles(sourceDir);
    for (const relPath of relFiles) {
      const destFile = join(stageDir, relPath);
      await mkdir(dirname(destFile), { recursive: true });
      await copyFile(join(sourceDir, relPath), destFile);
    }
    await writeFile(join(stageDir, STAMP_FILE_NAME), `${stamp}\n`, 'utf8');
    await rm(targetDir, { recursive: true, force: true });
    await rename(stageDir, targetDir);
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

type PythonProbeInfo = {
  path: string;
  version: string;
  ok: boolean;
  installed: string[];
  isManagedVenv: boolean;
};

function parsePythonProbeOutput(stdout: string): {
  version: string;
  ok: boolean;
  installed: string[];
} | null {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]) as {
        version?: unknown;
        ok?: unknown;
        installed?: unknown;
      };
      if (
        typeof parsed.version === 'string' &&
        typeof parsed.ok === 'boolean' &&
        Array.isArray(parsed.installed)
      ) {
        const installedSet = new Set(
          parsed.installed.filter((item): item is string => typeof item === 'string')
        );
        const installed = CINETIC_REQUIRED_PYTHON_PACKAGES.filter((pkg) => installedSet.has(pkg));
        return { version: parsed.version, ok: parsed.ok, installed };
      }
    } catch {
      // Sonraki satıra bak.
    }
  }
  return null;
}

function firstLine(text: string): string | null {
  const line = text
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean);
  return line ? line.slice(0, 120) : null;
}

function hasNullByte(value: string): boolean {
  return value.includes('\0');
}

export class CineticService {
  private readonly exec: CineticExecRunner;
  private readonly homeDir: string;
  private readonly logger: Pick<Logger, 'debug' | 'info' | 'warn' | 'error'>;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly checkExecutable: (path: string) => Promise<boolean>;
  private cachedStatus: CineticRuntimeStatus | null = null;
  private ensureReadyInFlight: Promise<CineticSetupResult> | null = null;

  constructor(private readonly deps: CineticServiceDeps) {
    this.exec = deps.exec ?? nodeCineticExec;
    this.homeDir = deps.homeDir ?? homedir();
    this.logger = deps.logger ?? noopLogger;
    this.now = deps.now ?? Date.now;
    this.platform = deps.platform ?? process.platform;
    this.checkExecutable = deps.isExecutable ?? defaultIsExecutable;
  }

  private readEnv(): NodeJS.ProcessEnv {
    if (!this.deps.env) return process.env;
    return typeof this.deps.env === 'function' ? this.deps.env() : this.deps.env;
  }

  getStateDir(): string {
    if (this.deps.stateDir) return this.deps.stateDir;
    const fromEnv = this.readEnv().SOVRA_CINETIC_STATE_DIR?.trim();
    if (fromEnv) return fromEnv;
    return join(this.homeDir, '.local', 'share', 'sovra-cinetic');
  }

  getStateFilePath(): string {
    return join(this.getStateDir(), STATE_FILE_NAME);
  }

  getVenvDir(): string {
    return join(this.getStateDir(), 'venv');
  }

  private getVenvPythonPath(): string {
    return this.platform === 'win32'
      ? join(this.getVenvDir(), 'Scripts', 'python.exe')
      : join(this.getVenvDir(), 'bin', 'python');
  }

  private agentSkillTargets(): AgentSkillTarget[] {
    return [
      {
        agent: 'universal',
        parentRoot: null,
        skillsRoot: join(this.homeDir, '.agents', 'skills'),
      },
      {
        agent: 'claude',
        parentRoot: join(this.homeDir, '.claude'),
        skillsRoot: join(this.homeDir, '.claude', 'skills'),
      },
      {
        agent: 'codex',
        parentRoot: join(this.homeDir, '.codex'),
        skillsRoot: join(this.homeDir, '.codex', 'skills'),
      },
      {
        agent: 'gemini',
        parentRoot: join(this.homeDir, '.gemini'),
        skillsRoot: join(this.homeDir, '.gemini', 'skills'),
      },
      {
        agent: 'antigravity',
        parentRoot: join(this.homeDir, '.gemini', 'config'),
        skillsRoot: join(this.homeDir, '.gemini', 'config', 'skills'),
      },
      {
        agent: 'antigravity',
        parentRoot: join(this.homeDir, '.gemini', 'antigravity'),
        skillsRoot: join(this.homeDir, '.gemini', 'antigravity', 'skills'),
      },
      {
        agent: 'kimi',
        parentRoot: join(this.homeDir, '.kimi'),
        skillsRoot: join(this.homeDir, '.kimi', 'skills'),
      },
    ];
  }

  private async resolveBundledSkillDir(): Promise<string | null> {
    const candidates = [
      this.deps.resourcesPath ? join(this.deps.resourcesPath, CINETIC_SKILL_ID) : null,
      this.deps.appPath ? join(this.deps.appPath, 'resources', CINETIC_SKILL_ID) : null,
    ].filter((candidate): candidate is string => Boolean(candidate));

    for (const candidate of candidates) {
      if (await pathExists(join(candidate, 'SKILL.md'))) {
        return candidate;
      }
    }
    return null;
  }

  private async resolveSkillDir(): Promise<{ skillDir: string | null; bundledAvailable: boolean }> {
    const bundled = await this.resolveBundledSkillDir();
    if (bundled) {
      return { skillDir: bundled, bundledAvailable: true };
    }
    const fallback = join(this.homeDir, '.agents', 'skills', CINETIC_SKILL_ID);
    if (await pathExists(join(fallback, 'SKILL.md'))) {
      return { skillDir: fallback, bundledAvailable: false };
    }
    return { skillDir: null, bundledAvailable: false };
  }

  private async detectSyncedAgents(): Promise<string[]> {
    const synced = new Set<string>();
    for (const target of this.agentSkillTargets()) {
      const skillFile = join(target.skillsRoot, CINETIC_SKILL_ID, 'SKILL.md');
      if (await pathExists(skillFile)) {
        synced.add(target.agent);
      }
    }
    return [...synced];
  }

  private searchPathDirs(): string[] {
    const envPath = this.readEnv().PATH ?? '';
    const fromEnv = envPath.split(delimiter).filter(Boolean);
    const extras = [join(this.homeDir, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
    return [...new Set([...extras, ...fromEnv])];
  }

  private async findBinary(name: string): Promise<string | null> {
    const exeName = this.platform === 'win32' && !name.endsWith('.exe') ? `${name}.exe` : name;
    for (const dir of this.searchPathDirs()) {
      const candidate = join(dir, exeName);
      if (await this.checkExecutable(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private async collectUvPythonCandidates(): Promise<string[]> {
    const uvPythonRoot = join(this.homeDir, '.local', 'share', 'uv', 'python');
    try {
      const entries = await readdir(uvPythonRoot, { withFileTypes: true });
      const dirNames = entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => b.localeCompare(a));
      const candidates: string[] = [];
      for (const dirName of dirNames) {
        if (this.platform === 'win32') {
          candidates.push(join(uvPythonRoot, dirName, 'python.exe'));
        } else {
          candidates.push(join(uvPythonRoot, dirName, 'bin', 'python3'));
          candidates.push(join(uvPythonRoot, dirName, 'bin', 'python'));
        }
      }
      return candidates;
    } catch {
      return [];
    }
  }

  private async collectPythonCandidates(includeManagedVenv: boolean): Promise<string[]> {
    const candidates: string[] = [];
    if (includeManagedVenv) {
      candidates.push(this.getVenvPythonPath());
    }
    candidates.push(...(await this.collectUvPythonCandidates()));

    const names =
      this.platform === 'win32'
        ? ['python.exe', 'python3.exe']
        : ['python3.13', 'python3.12', 'python3.11', 'python3.10', 'python3', 'python'];
    const dirs = [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      ...this.searchPathDirs().filter(
        (dir) => dir !== '/opt/homebrew/bin' && dir !== '/usr/local/bin'
      ),
    ];

    for (const dir of dirs) {
      for (const name of names) {
        candidates.push(join(dir, name));
      }
    }

    return [...new Set(candidates)];
  }

  private async probePythonCandidate(
    candidatePath: string,
    isManagedVenv: boolean
  ): Promise<PythonProbeInfo | null> {
    if (!(await this.checkExecutable(candidatePath))) return null;
    const result = await this.exec(candidatePath, ['-c', PYTHON_PROBE_SCRIPT], {
      env: this.childEnv(),
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (result.timedOut || result.exitCode !== 0) return null;
    const parsed = parsePythonProbeOutput(result.stdout);
    if (!parsed) return null;
    return {
      path: candidatePath,
      version: parsed.version,
      ok: parsed.ok,
      installed: parsed.installed,
      isManagedVenv,
    };
  }

  private async detectPython(): Promise<PythonProbeInfo | null> {
    const managedPath = this.getVenvPythonPath();
    const managedProbe = await this.probePythonCandidate(managedPath, true);
    if (managedProbe?.ok) {
      return managedProbe;
    }

    const candidates = await this.collectPythonCandidates(false);
    let fallback: PythonProbeInfo | null = null;
    for (const candidate of candidates) {
      if (candidate === managedPath) continue;
      const probe = await this.probePythonCandidate(candidate, false);
      if (!probe || !probe.ok) continue;
      if (probe.installed.length === CINETIC_REQUIRED_PYTHON_PACKAGES.length) {
        return probe;
      }
      if (!fallback) {
        fallback = probe;
      }
    }
    return fallback;
  }

  private async detectFfmpeg(): Promise<CineticRuntimeStatus['ffmpeg']> {
    const ffmpegPath = await this.findBinary('ffmpeg');
    const ffprobePath = await this.findBinary('ffprobe');
    if (!ffmpegPath) {
      return { available: false, path: null, ffprobePath, version: null };
    }
    const versionRes = await this.exec(ffmpegPath, ['-version'], {
      env: this.childEnv(),
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    const available = !versionRes.timedOut && versionRes.exitCode === 0;
    return {
      available,
      path: ffmpegPath,
      ffprobePath,
      version: available ? firstLine(versionRes.stdout) : null,
    };
  }

  private childEnv(extraPathDirs: string[] = []): NodeJS.ProcessEnv {
    const base = { ...this.readEnv() };
    delete base.ELECTRON_RUN_AS_NODE;
    const pathDirs = [...new Set([...extraPathDirs.filter(Boolean), ...this.searchPathDirs()])];
    return {
      ...base,
      PATH: pathDirs.join(delimiter),
      PYTHONUNBUFFERED: '1',
    };
  }

  private async writeStateSnapshot(status: CineticRuntimeStatus): Promise<void> {
    const snapshot: CineticStateSnapshot = {
      version: status.version,
      enabled: status.enabled,
      autoTrigger: status.autoTrigger,
      skillDir: status.skillDir,
      scriptsDir: status.scriptsDir,
      pythonPath: status.python.path,
      ffmpegPath: status.ffmpeg.path,
      ffprobePath: status.ffmpeg.ffprobePath,
      depsReady: status.deps.ready,
      missingPackages: status.deps.missing,
      syncedAgents: status.syncedAgents,
      updatedAt: status.checkedAt,
    };
    try {
      const stateDir = this.getStateDir();
      await mkdir(stateDir, { recursive: true });
      const tmpPath = join(stateDir, `.state.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
      await writeFile(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      await rename(tmpPath, this.getStateFilePath());
    } catch (error) {
      this.logger.warn('Cinetic durum dosyası yazılamadı', { error: String(error) });
    }
  }

  async syncSkills(): Promise<CineticSyncResult> {
    const sourceDir = await this.resolveBundledSkillDir();
    if (!sourceDir) {
      return {
        ok: false,
        syncedAgents: [],
        skippedAgents: [],
        skillDir: null,
        message: 'Paket içi Cinetic v3 yetenek klasörü bulunamadı.',
      };
    }

    const stamp = await computeDirectoryHash(sourceDir);
    const syncedSet = new Set<string>();
    const skippedSet = new Set<string>();
    const resolvedSource = resolve(sourceDir);

    for (const target of this.agentSkillTargets()) {
      if (target.parentRoot !== null && !(await isDirectory(target.parentRoot))) {
        skippedSet.add(target.agent);
        continue;
      }

      const destDir = join(target.skillsRoot, CINETIC_SKILL_ID);
      if (resolve(destDir) === resolvedSource) {
        syncedSet.add(target.agent);
        continue;
      }

      let upToDate = false;
      try {
        const [existingStamp, hasSkillMd] = await Promise.all([
          readFile(join(destDir, STAMP_FILE_NAME), 'utf8'),
          pathExists(join(destDir, 'SKILL.md')),
        ]);
        upToDate = hasSkillMd && existingStamp.trim() === stamp;
      } catch {
        upToDate = false;
      }

      if (!upToDate) {
        await copySkillDirectory(sourceDir, destDir, stamp);
      }
      syncedSet.add(target.agent);
    }

    for (const syncedAgent of syncedSet) {
      skippedSet.delete(syncedAgent);
    }

    const syncedAgents = [...syncedSet];
    const skippedAgents = [...skippedSet];

    await this.status(true).catch(() => {});

    return {
      ok: true,
      syncedAgents,
      skippedAgents,
      skillDir: sourceDir,
      message: `Cinetic v3 yeteneği ${syncedAgents.length} ajan dizinine eşitlendi (${syncedAgents.join(', ')}).`,
    };
  }

  async status(refresh = false): Promise<CineticRuntimeStatus> {
    const settings = await this.deps.settings();
    if (!refresh && this.cachedStatus) {
      const merged: CineticRuntimeStatus = {
        ...this.cachedStatus,
        enabled: settings.enabled,
        autoTrigger: settings.autoTrigger,
        autoSyncSkills: settings.autoSyncSkills,
      };
      this.cachedStatus = merged;
      return merged;
    }

    const [{ skillDir, bundledAvailable }, syncedAgents, pythonProbe, ffmpeg] = await Promise.all([
      this.resolveSkillDir(),
      this.detectSyncedAgents(),
      this.detectPython(),
      this.detectFfmpeg(),
    ]);

    const scriptsCandidate = skillDir ? join(skillDir, 'scripts') : null;
    const scriptsDir =
      scriptsCandidate && (await isDirectory(scriptsCandidate)) ? scriptsCandidate : null;

    const installed = pythonProbe?.installed ?? [];
    const installedSet = new Set(installed);
    const missing = CINETIC_REQUIRED_PYTHON_PACKAGES.filter((pkg) => !installedSet.has(pkg));
    const depsReady = Boolean(pythonProbe?.ok && missing.length === 0);

    const python: CineticRuntimeStatus['python'] = {
      available: Boolean(pythonProbe?.ok),
      path: pythonProbe?.ok ? pythonProbe.path : null,
      version: pythonProbe?.ok ? pythonProbe.version : null,
      isManagedVenv: Boolean(pythonProbe?.ok && pythonProbe.isManagedVenv),
    };

    const ready = Boolean(
      skillDir && scriptsDir && python.available && depsReady && ffmpeg.available
    );

    const issues: string[] = [];
    if (!skillDir || !scriptsDir) {
      issues.push('Cinetic v3 yetenek dosyaları bulunamadı.');
    }
    if (!python.available) {
      issues.push('Python 3.10+ bulunamadı; "Ortamı Hazırla / Onar" ile kurulum yapabilirsiniz.');
    } else if (!depsReady) {
      issues.push(
        `Eksik Python paketleri: ${missing.join(', ')}. "Ortamı Hazırla / Onar" ile kurabilirsiniz.`
      );
    }
    if (!ffmpeg.available) {
      issues.push('FFmpeg bulunamadı (ör. brew install ffmpeg ile kurabilirsiniz).');
    }

    const runtimeStatus: CineticRuntimeStatus = {
      version: CINETIC_VERSION,
      enabled: settings.enabled,
      autoTrigger: settings.autoTrigger,
      autoSyncSkills: settings.autoSyncSkills,
      bundledAvailable,
      skillDir,
      scriptsDir,
      venvDir: this.getVenvDir(),
      python,
      ffmpeg,
      deps: {
        ready: depsReady,
        installed,
        missing,
      },
      syncedAgents,
      ready,
      message: issues.length > 0 ? issues.join(' · ') : null,
      checkedAt: this.now(),
    };

    this.cachedStatus = runtimeStatus;
    await this.writeStateSnapshot(runtimeStatus);
    return runtimeStatus;
  }

  ensureReady(opts?: { forceReinstall?: boolean }): Promise<CineticSetupResult> {
    if (this.ensureReadyInFlight) {
      return this.ensureReadyInFlight;
    }
    const task = this.runEnsureReady(opts).finally(() => {
      if (this.ensureReadyInFlight === task) {
        this.ensureReadyInFlight = null;
      }
    });
    this.ensureReadyInFlight = task;
    return task;
  }

  private async runEnsureReady(opts?: { forceReinstall?: boolean }): Promise<CineticSetupResult> {
    const forceReinstall = opts?.forceReinstall === true;
    let syncedAgents: string[] = [];

    const bundled = await this.resolveBundledSkillDir();
    if (bundled) {
      const syncResult = await this.syncSkills();
      syncedAgents = syncResult.syncedAgents;
    }

    const current = await this.status(true);
    if (
      !forceReinstall &&
      current.python.isManagedVenv &&
      current.python.available &&
      current.deps.ready
    ) {
      return {
        ok: true,
        status: current,
        installedPackages: [],
        syncedAgents: syncedAgents.length > 0 ? syncedAgents : current.syncedAgents,
        message: current.ready
          ? 'Cinetic v3 çalışma ortamı zaten hazır.'
          : (current.message ?? 'Python ortamı hazır ancak FFmpeg eksik.'),
      };
    }

    const stateDir = this.getStateDir();
    const venvDir = this.getVenvDir();
    const venvPython = this.getVenvPythonPath();
    await mkdir(stateDir, { recursive: true });

    if (forceReinstall) {
      await rm(venvDir, { recursive: true, force: true });
    }

    const uvPath = await this.findBinary('uv');
    const env = this.childEnv();
    let installError: string | null = null;

    if (uvPath) {
      const hasVenvPython = !forceReinstall && (await this.checkExecutable(venvPython));
      if (!hasVenvPython) {
        let venvRes = await this.exec(uvPath, ['venv', '--python', '3.12', venvDir], {
          env,
          timeoutMs: VENV_CREATE_TIMEOUT_MS,
        });
        if (venvRes.timedOut || venvRes.exitCode !== 0) {
          venvRes = await this.exec(uvPath, ['venv', '--python', '>=3.10', venvDir], {
            env,
            timeoutMs: VENV_CREATE_TIMEOUT_MS,
          });
        }
        if (venvRes.timedOut || venvRes.exitCode !== 0) {
          installError =
            firstLine(venvRes.stderr) ??
            firstLine(venvRes.stdout) ??
            'uv ile Python sanal ortamı oluşturulamadı.';
        }
      }

      if (!installError) {
        const pipRes = await this.exec(
          uvPath,
          ['pip', 'install', '--python', venvPython, ...CINETIC_REQUIRED_PYTHON_PACKAGES],
          { env, timeoutMs: PIP_INSTALL_TIMEOUT_MS }
        );
        if (pipRes.timedOut || pipRes.exitCode !== 0) {
          installError =
            firstLine(pipRes.stderr) ??
            firstLine(pipRes.stdout) ??
            'uv pip ile Cinetic paketleri kurulamadı.';
        }
      }
    } else {
      const systemPython = await this.findSystemPythonForVenv();
      if (!systemPython) {
        const failedStatus = await this.status(true);
        return {
          ok: false,
          status: failedStatus,
          installedPackages: [],
          syncedAgents: syncedAgents.length > 0 ? syncedAgents : failedStatus.syncedAgents,
          message:
            'Python 3.10+ veya uv bulunamadı. Lütfen uv veya Python 3.10+ kurup tekrar deneyin.',
        };
      }

      const hasVenvPython = !forceReinstall && (await this.checkExecutable(venvPython));
      if (!hasVenvPython) {
        const venvRes = await this.exec(systemPython, ['-m', 'venv', venvDir], {
          env,
          timeoutMs: VENV_CREATE_TIMEOUT_MS,
        });
        if (venvRes.timedOut || venvRes.exitCode !== 0) {
          installError =
            firstLine(venvRes.stderr) ??
            firstLine(venvRes.stdout) ??
            'Python sanal ortamı oluşturulamadı.';
        }
      }

      if (!installError) {
        const pipRes = await this.exec(
          venvPython,
          ['-m', 'pip', 'install', ...CINETIC_REQUIRED_PYTHON_PACKAGES],
          { env, timeoutMs: PIP_INSTALL_TIMEOUT_MS }
        );
        if (pipRes.timedOut || pipRes.exitCode !== 0) {
          installError =
            firstLine(pipRes.stderr) ??
            firstLine(pipRes.stdout) ??
            'pip ile Cinetic paketleri kurulamadı.';
        }
      }
    }

    const updated = await this.status(true);
    const ok = !installError && updated.python.available && updated.deps.ready;
    const finalSynced = syncedAgents.length > 0 ? syncedAgents : updated.syncedAgents;

    let message: string;
    if (installError) {
      message = `Cinetic ortam kurulumu başarısız: ${installError}`;
    } else if (!updated.python.available || !updated.deps.ready) {
      message = updated.message ?? 'Cinetic Python paketleri doğrulanamadı.';
    } else if (!updated.ffmpeg.available) {
      message =
        'Python ortamı ve paketler kuruldu ancak FFmpeg bulunamadı (brew install ffmpeg ile kurabilirsiniz).';
    } else {
      message = 'Cinetic v3 çalışma ortamı başarıyla hazırlandı.';
    }

    return {
      ok,
      status: updated,
      installedPackages: ok ? [...updated.deps.installed] : [],
      syncedAgents: finalSynced,
      message,
    };
  }

  private async findSystemPythonForVenv(): Promise<string | null> {
    const managedPath = this.getVenvPythonPath();
    const candidates = await this.collectPythonCandidates(false);
    for (const candidate of candidates) {
      if (candidate === managedPath) continue;
      const probe = await this.probePythonCandidate(candidate, false);
      if (probe?.ok) {
        return probe.path;
      }
    }
    return null;
  }

  async bootstrapInBackground(): Promise<void> {
    try {
      const settings = await this.deps.settings();
      if (settings.enabled && settings.autoSyncSkills) {
        await this.syncSkills().catch((error) => {
          this.logger.warn('Cinetic yetenek eşitlemesi başlangıçta başarısız oldu', {
            error: String(error),
          });
        });
      }
      await this.status(true);
    } catch (error) {
      this.logger.warn('Cinetic arka plan başlatması başarısız oldu', { error: String(error) });
    }
  }

  async loadGuide(guide: CineticGuideKey): Promise<CineticGuideResult> {
    if (!GUIDE_KEY_SET.has(guide)) {
      return {
        ok: false,
        guide: String(guide),
        path: null,
        content: null,
        runtimeHeader: '',
        error: `Geçersiz kılavuz anahtarı: ${String(guide)}. Geçerli değerler: ${CINETIC_GUIDE_KEYS.join(', ')}.`,
      };
    }

    let current = await this.status(false);
    if (!current.skillDir) {
      current = await this.status(true);
    }

    const runtimeHeader = [
      '[Cinetic v3 Runtime]',
      `- version: ${current.version}`,
      `- pythonPath: ${current.python.path ?? 'missing'}`,
      `- scriptsDir: ${current.scriptsDir ?? 'missing'}`,
      `- ffmpegPath: ${current.ffmpeg.path ?? 'missing'}`,
      `- depsReady: ${String(current.deps.ready)}`,
    ].join('\n');

    if (!current.skillDir) {
      return {
        ok: false,
        guide,
        path: null,
        content: null,
        runtimeHeader,
        error: 'Cinetic v3 yetenek klasörü bulunamadı.',
      };
    }

    const relPath = GUIDE_RELATIVE_PATHS[guide];
    const filePath = join(current.skillDir, relPath);
    try {
      const content = await readFile(filePath, 'utf8');
      return {
        ok: true,
        guide,
        path: filePath,
        content,
        runtimeHeader,
      };
    } catch (error) {
      return {
        ok: false,
        guide,
        path: filePath,
        content: null,
        runtimeHeader,
        error: `Kılavuz dosyası okunamadı: ${String(error)}`,
      };
    }
  }

  async suggestSound(input: CineticSoundSuggestInput): Promise<CineticSoundSuggestResult> {
    if (input.kind !== 'music' && input.kind !== 'fx') {
      return {
        ok: false,
        output: '',
        error: 'Geçersiz ses türü; yalnızca "music" veya "fx" kullanılabilir.',
      };
    }

    let current = await this.status(false);
    if (!current.python.path || !current.scriptsDir) {
      current = await this.status(true);
    }
    if (!current.python.path || !current.scriptsDir) {
      return {
        ok: false,
        output: '',
        error: current.message ?? 'Python veya Cinetic betik dizini bulunamadı.',
      };
    }

    const scriptPath = join(current.scriptsDir, 'sound.py');
    if (!(await pathExists(scriptPath))) {
      return {
        ok: false,
        output: '',
        error: 'sound.py betiği bulunamadı.',
      };
    }

    const cliArgs: string[] = [scriptPath, 'suggest', input.kind];
    const combinedMatch = [input.match, input.query]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map((value) => value.trim())
      .join(' ')
      .trim();
    if (combinedMatch) {
      cliArgs.push('--match', combinedMatch);
    }
    if (typeof input.prefer === 'string' && input.prefer.trim().length > 0) {
      cliArgs.push('--prefer', input.prefer.trim());
    }
    if (Array.isArray(input.avoid)) {
      for (const term of input.avoid) {
        if (typeof term === 'string' && term.trim().length > 0) {
          cliArgs.push('--avoid', term.trim());
        }
      }
    }
    if (typeof input.shortlist === 'number' && Number.isFinite(input.shortlist)) {
      const clamped = Math.max(1, Math.min(20, Math.floor(input.shortlist)));
      cliArgs.push('--shortlist', String(clamped));
    }

    const res = await this.exec(current.python.path, cliArgs, {
      env: this.childEnv([
        dirname(current.python.path),
        current.ffmpeg.path ? dirname(current.ffmpeg.path) : '',
        current.ffmpeg.ffprobePath ? dirname(current.ffmpeg.ffprobePath) : '',
      ]),
      timeoutMs: 30_000,
      maxBuffer: TOOL_MAX_BUFFER_BYTES,
    });

    if (res.timedOut) {
      return { ok: false, output: res.stdout.trim(), error: 'sound.py zaman aşımına uğradı.' };
    }
    if (res.exitCode !== 0) {
      return {
        ok: false,
        output: res.stdout.trim(),
        error: res.stderr.trim() || res.stdout.trim() || `sound.py çıkış kodu: ${res.exitCode}`,
      };
    }
    return {
      ok: true,
      output: res.stdout.trim(),
      error: null,
    };
  }

  async runTool(input: CineticRunToolInput): Promise<CineticRunToolResult> {
    if (!CLI_TOOL_SET.has(input.tool)) {
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        stdout: '',
        stderr: `İzin verilmeyen Cinetic aracı: ${String(input.tool)}`,
        pythonPath: null,
        scriptPath: null,
        cwd: input.cwd,
      };
    }

    if (
      typeof input.cwd !== 'string' ||
      input.cwd.trim().length === 0 ||
      hasNullByte(input.cwd) ||
      !isAbsolute(input.cwd)
    ) {
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        stdout: '',
        stderr: 'Çalışma dizini (cwd) geçerli bir mutlak dizin yolu olmalıdır.',
        pythonPath: null,
        scriptPath: null,
        cwd: String(input.cwd ?? ''),
      };
    }

    const resolvedCwd = resolve(input.cwd);
    if (!(await isDirectory(resolvedCwd))) {
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        stdout: '',
        stderr: `Çalışma dizini bulunamadı veya bir klasör değil: ${resolvedCwd}`,
        pythonPath: null,
        scriptPath: null,
        cwd: resolvedCwd,
      };
    }

    if (
      !Array.isArray(input.args) ||
      input.args.length > MAX_TOOL_ARGS ||
      input.args.some((arg) => typeof arg !== 'string' || hasNullByte(arg))
    ) {
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        stdout: '',
        stderr: `Geçersiz argüman listesi (en fazla ${MAX_TOOL_ARGS} metin argümanı desteklenir).`,
        pythonPath: null,
        scriptPath: null,
        cwd: resolvedCwd,
      };
    }

    let current = await this.status(false);
    if (!current.python.path || !current.scriptsDir) {
      current = await this.status(true);
    }

    if (!current.python.path || !current.scriptsDir) {
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        stdout: '',
        stderr: current.message ?? 'Python veya Cinetic betik dizini hazır değil.',
        pythonPath: current.python.path,
        scriptPath: null,
        cwd: resolvedCwd,
      };
    }

    const scriptPath = join(current.scriptsDir, `${input.tool}.py`);
    if (!(await pathExists(scriptPath))) {
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        stdout: '',
        stderr: `Cinetic betiği bulunamadı: ${scriptPath}`,
        pythonPath: current.python.path,
        scriptPath,
        cwd: resolvedCwd,
      };
    }

    const rawTimeout =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
        ? Math.floor(input.timeoutMs)
        : DEFAULT_TOOL_TIMEOUT_MS;
    const timeoutMs = Math.max(MIN_TOOL_TIMEOUT_MS, Math.min(MAX_TOOL_TIMEOUT_MS, rawTimeout));

    const env = this.childEnv([
      current.ffmpeg.path ? dirname(current.ffmpeg.path) : '',
      current.ffmpeg.ffprobePath ? dirname(current.ffmpeg.ffprobePath) : '',
      dirname(current.python.path),
    ]);

    const res = await this.exec(current.python.path, [scriptPath, ...input.args], {
      cwd: resolvedCwd,
      env,
      timeoutMs,
      maxBuffer: TOOL_MAX_BUFFER_BYTES,
    });

    return {
      ok: res.exitCode === 0 && !res.timedOut,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      stdout: res.stdout,
      stderr: res.stderr,
      pythonPath: current.python.path,
      scriptPath,
      cwd: resolvedCwd,
    };
  }
}
