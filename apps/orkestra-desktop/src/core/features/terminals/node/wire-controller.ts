import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { posix as posixPath } from 'node:path';
import type { GitCredentialsSessionSpec } from '@orkestra/core/primitives/git-credentials/api';
import { isLocalHostRef, sshConnectionIdOf, type HostRef } from '@orkestra/core/primitives/host/api';
import type { HostFileRef } from '@orkestra/core/primitives/path/api';
import type {
  TerminalShellAvailability,
  TerminalShellId,
} from '@orkestra/core/primitives/terminal-shell/api';
import { err, ok, type Result } from '@orkestra/shared';
import type { Logger } from '@orkestra/shared/logger';
import { type LiveSource } from '@orkestra/wire/rpc';
import { createController, type CallMeta, type Controller } from '@orkestra/wire/rpc';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { GitCredentialsService } from '@core/features/github/api/node/services/git-credentials-service';
import type { ProjectAttachmentError } from '@core/features/projects/api';
import {
  requireAttachedProjectOrThrow,
  withAttachedProject,
} from '@core/features/projects/api/node/attached-project';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import type { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import {
  terminalsContract,
  type TerminalCreateResult,
  type TerminalHydrateResult,
  type TerminalRuntimeKey,
  type TerminalSliceContextError,
} from '@core/features/terminals/api';
import {
  throwTerminalsRuntimeResolveError,
  type TerminalsHostRuntimesClient as HostRuntimesClient,
  type TerminalsRuntimeError as TerminalError,
  type TerminalsRuntimeBroker,
  type TerminalsRuntimeKey as TerminalKey,
  type TerminalsRuntimeResolveError as RuntimeResolveError,
  type TerminalsWorkspaceIdentity as WorkspaceIdentity,
  type TerminalsWorkspaceIdentityResolver,
} from '@core/features/terminals/api/runtime-adapter';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { makePtySessionId, parsePtySessionId } from '@core/primitives/pty/api';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import { lifecycleScriptNodeIdFromTerminalId, type Terminal } from '@core/primitives/terminals/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { tasks, terminals } from '@core/services/app-db/node/schema';
import {
  prepareTerminalFiles,
  type TerminalFileSources,
} from '@core/services/attachments/node/prepare-terminal-files';
import type { AppSettingsService } from '@core/services/settings/node';

export type CreateTerminalsWireControllerOptions = Readonly<{
  db: AppDb;
  terminalFileSources: TerminalFileSources;
  projects: Pick<ProjectAttachmentManager, 'requireAttached'>;
  runtimes: TerminalsRuntimeBroker;
  sessionLaunchContexts: Pick<TaskSessionLaunchContextResolver, 'resolve'>;
  settings: Pick<AppSettingsService, 'get'>;
  workspaceIdentity: TerminalsWorkspaceIdentityResolver;
  logger: Logger;
  telemetry: TelemetryService;
  terminalShell: {
    getColorEnv(): Promise<Record<string, string>>;
  };
  /**
   * Per-session git credential behavior from the project's "agent git
   * credentials" setting (spec: github-git-settings §4), applied through the
   * blessed terminal-env construction in the terminals runtime.
   */
  resolveSessionGitCredentials: GitCredentialsService['resolveSessionSpec'];
}>;

type TerminalContext = Readonly<{
  identity: WorkspaceIdentity;
  workspace: HostFileRef;
  key: TerminalKey;
  tmuxEnabled: boolean;
  shellSetup?: string;
  taskEnvVars: Record<string, string>;
  gitCredentials?: GitCredentialsSessionSpec;
}>;
type TerminalControllerError =
  | TerminalError
  | RuntimeResolveError
  | ProjectAttachmentError
  | TerminalSliceContextError;

const DEFAULT_TERMINAL_SIZE = { cols: 80, rows: 24 };

export function createTerminalsWireController(
  options: CreateTerminalsWireControllerOptions
): Controller {
  return createController(terminalsContract, {
    attachments: {
      prepareLocalFiles: ({ workspaceId, sources }, meta) =>
        withWorkspaceRuntime(options, workspaceId, (client, identity) =>
          prepareTerminalFiles({
            host: identity.host,
            sources,
            localFiles: options.terminalFileSources,
            upload: (file) =>
              client.workspaceRegistry.attachments.upload({ workspaceId }, file, callOptions(meta)),
            remove: (attachmentId) =>
              client.workspaceRegistry.attachments.delete({ workspaceId, attachmentId }),
            signal: meta.signal,
            logger: options.logger,
          })
        ),
      upload: ({ workspaceId }, file, meta) =>
        withWorkspaceRuntime(options, workspaceId, (client) =>
          client.workspaceRegistry.attachments.upload({ workspaceId }, file, callOptions(meta))
        ),
      delete: ({ workspaceId, attachmentId }, meta) =>
        withWorkspaceRuntime(options, workspaceId, (client) =>
          client.workspaceRegistry.attachments.delete(
            { workspaceId, attachmentId },
            callOptions(meta)
          )
        ),
    },
    list: (input) => listTerminals(options, input),
    create: (input) => createTerminal(options, input),
    delete: (input) => deleteTerminal(options, input),
    rename: (input) => renameTerminal(options, input),
    hydrate: (input) => hydrateTerminal(options, input),
    startMini: (input) => startMiniTerminal(options, input),
    inlineRun: (input) => startInlineCommand(options, input),
    inlineStatus: (input) => getInlineCommandStatus(input.runId),
    inlineSendInput: (input) => sendInlineCommandInput(input.runId, input.data),
    inlineStop: (input) => stopInlineCommand(input.runId),
    getShellAvailability: (input) => getShellAvailability(options, input),
    output: async (key) =>
      resolveRuntimeSource(options, key.workspaceId, (client, identity) =>
        client.terminals.output.handle(toTerminalKey(identity, key.terminalId)).asLiveSource()
      ),
    sendInput: (input, meta) =>
      withTerminalRuntime(options, input, (client, key) =>
        client.sendInput({ key, data: input.data }, callOptions(meta))
      ),
    resize: (input, meta) =>
      withTerminalRuntime(options, input, (client, key) =>
        client.resize({ key, cols: input.cols, rows: input.rows }, callOptions(meta))
      ),
    kill: (input, meta) =>
      withTerminalRuntime(options, input, (client, key) => client.kill({ key }, callOptions(meta))),
  });
}

async function listTerminals(
  options: CreateTerminalsWireControllerOptions,
  {
    projectId,
    taskId,
  }: {
    projectId: string;
    taskId: string;
  }
): Promise<Result<Terminal[], TerminalControllerError>> {
  const rows = await options.db
    .select()
    .from(terminals)
    .where(and(eq(terminals.projectId, projectId), eq(terminals.taskId, taskId)));
  return ok(rows.map(mapTerminalRowToTerminal));
}

async function createTerminal(
  options: CreateTerminalsWireControllerOptions,
  input: {
    id: string;
    projectId: string;
    taskId: string;
    name: string;
    shell?: TerminalShellId;
    initialSize?: { cols: number; rows: number };
  }
): Promise<Result<TerminalCreateResult, TerminalControllerError>> {
  const shell = input.shell ?? (await options.settings.get('terminal')).defaultShell;
  const [row] = await options.db
    .insert(terminals)
    .values({
      id: input.id,
      projectId: input.projectId,
      taskId: input.taskId,
      name: input.name,
      shellId: shell,
      ssh: 0,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    })
    .returning();

  const terminal = mapTerminalRowToTerminal(row);
  const hydrated = await startRuntimeTerminal(options, terminal, input.initialSize);
  if (!hydrated.success) {
    await options.db.delete(terminals).where(eq(terminals.id, input.id)).execute();
    return hydrated;
  }

  options.telemetry.capture('terminal_created', {
    terminal_id: input.id,
    project_id: input.projectId,
    task_id: input.taskId,
  });
  return ok({ terminal, key: hydrated.data.key });
}

async function deleteTerminal(
  options: CreateTerminalsWireControllerOptions,
  {
    projectId,
    taskId,
    terminalId,
  }: {
    projectId: string;
    taskId: string;
    terminalId: string;
  }
): Promise<Result<void, TerminalControllerError>> {
  const workspaceId = await resolveWorkspaceIdForTask(options.db, projectId, taskId);
  await options.db
    .delete(terminals)
    .where(
      and(
        eq(terminals.id, terminalId),
        eq(terminals.projectId, projectId),
        eq(terminals.taskId, taskId)
      )
    );

  if (workspaceId) {
    await withTerminalRuntime(
      options,
      {
        workspaceId,
        terminalId: makePtySessionId(projectId, taskId, terminalId),
      },
      (client, key) => client.kill({ key })
    ).catch(() => {});
  }

  options.telemetry.capture('terminal_deleted', {
    terminal_id: terminalId,
    project_id: projectId,
    task_id: taskId,
  });
  return ok(undefined);
}

async function renameTerminal(
  options: CreateTerminalsWireControllerOptions,
  input: {
    terminalId: string;
    name: string;
  }
): Promise<Result<void, TerminalControllerError>> {
  await options.db
    .update(terminals)
    .set({ name: input.name, updatedAt: sql`CURRENT_TIMESTAMP` })
    .where(eq(terminals.id, input.terminalId));
  return ok(undefined);
}

async function hydrateTerminal(
  options: CreateTerminalsWireControllerOptions,
  input: {
    projectId: string;
    taskId: string;
    terminalId: string;
    initialSize?: { cols: number; rows: number };
  }
): Promise<Result<TerminalHydrateResult, TerminalControllerError>> {
  const [row] = await options.db
    .select()
    .from(terminals)
    .where(
      and(
        eq(terminals.id, input.terminalId),
        eq(terminals.projectId, input.projectId),
        eq(terminals.taskId, input.taskId)
      )
    )
    .limit(1);
  if (!row) return err(terminalError('missing-terminal', `Terminal ${input.terminalId} not found`));
  return startRuntimeTerminal(options, mapTerminalRowToTerminal(row), input.initialSize);
}

/**
 * Sohbet içi mini terminaller için geçici (veritabanına yazılmayan, tmux'suz) canlı PTY başlatır.
 * Hem yerel Mac hem uzak SSH çalışma alanlarında aynı wire hattı üzerinden çalışır.
 */
async function startMiniTerminal(
  options: CreateTerminalsWireControllerOptions,
  input: {
    id: string;
    projectId: string;
    taskId: string;
    cwd?: string;
    shell?: TerminalShellId;
    initialSize?: { cols: number; rows: number };
  }
): Promise<Result<TerminalHydrateResult, TerminalControllerError>> {
  const shell = input.shell ?? (await options.settings.get('terminal')).defaultShell;
  const syntheticTerminal: Terminal = {
    id: `mini-${input.id}`,
    projectId: input.projectId,
    taskId: input.taskId,
    shellId: shell,
    name: 'Mini Terminal',
  };
  const context = await resolveTerminalContext(options, syntheticTerminal);
  if (!context.success) return context;

  const trimmedCwd = input.cwd?.trim();
  const resolvedCwd = trimmedCwd
    ? posixPath.isAbsolute(trimmedCwd)
      ? trimmedCwd
      : posixPath.resolve(context.data.identity.path, trimmedCwd)
    : context.data.identity.path;

  const size = input.initialSize ?? { cols: 88, rows: 16 };
  const colorEnv = await options.terminalShell.getColorEnv();
  const result = await withWorkspaceRuntime(options, context.data.identity.workspaceId, (client) =>
    client.terminals.start({
      key: context.data.key,
      spec: {
        cwd: resolvedCwd,
        shellIntent: shell,
        shellSetup: context.data.shellSetup,
        tmux: false,
        env: {
          ...context.data.taskEnvVars,
          ...colorEnv,
        },
        gitCredentials: context.data.gitCredentials,
        cols: size.cols,
        rows: size.rows,
      },
    })
  );
  if (!result.success) return result;
  return ok({
    key: {
      workspaceId: context.data.identity.workspaceId,
      terminalId: context.data.key.id,
    },
  });
}

const MAX_INLINE_OUTPUT_BYTES = 256 * 1024;

interface InlineRunRecord {
  child: ChildProcess | null;
  status: 'running' | 'done' | 'stopped' | 'error';
  exitCode: number | null;
  output: string;
  startedAt: number;
  finishedAt: number | null;
  stopped: boolean;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
}

const inlineRuns = new Map<string, InlineRunRecord>();

function appendInlineOutput(record: InlineRunRecord, chunk: string): void {
  if (!chunk) return;
  record.output += chunk;
  if (record.output.length > MAX_INLINE_OUTPUT_BYTES) {
    record.output = record.output.slice(-MAX_INLINE_OUTPUT_BYTES);
  }
}

function scheduleInlineCleanup(runId: string, record: InlineRunRecord): void {
  if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
  const timer = setTimeout(() => {
    if (inlineRuns.get(runId) === record) {
      inlineRuns.delete(runId);
    }
  }, 15 * 60_000);
  timer.unref();
  record.cleanupTimer = timer;
}

function killInlineProcess(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || child.killed) return;
  const pid = child.pid;
  try {
    if (pid && process.platform !== 'win32') {
      process.kill(-pid, 'SIGTERM');
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      /* process already exited */
    }
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode !== null) return;
    try {
      if (pid && process.platform !== 'win32') {
        process.kill(-pid, 'SIGKILL');
      } else {
        child.kill('SIGKILL');
      }
    } catch {
      /* ignore */
    }
  }, 1500);
  forceTimer.unref();
}

function resolveLocalInlineShell(): { bin: string; argsFor: (cmd: string) => string[] } {
  if (process.platform === 'darwin' && existsSync('/bin/zsh')) {
    // `--no-banghist` disables zsh `!` history expansion so double-quoted exclamation marks
    // like `echo "Merhaba Sovra!"` never hang on `dquote>`.
    return { bin: '/bin/zsh', argsFor: (cmd) => ['--no-banghist', '-lc', cmd] };
  }
  if (existsSync('/bin/bash')) {
    return { bin: '/bin/bash', argsFor: (cmd) => ['-lc', cmd] };
  }
  return { bin: '/bin/sh', argsFor: (cmd) => ['-c', cmd] };
}

async function startInlineCommand(
  options: CreateTerminalsWireControllerOptions,
  input: {
    runId: string;
    projectId: string;
    taskId: string;
    command: string;
    cwd?: string;
  }
): Promise<Result<{ runId: string; mode: 'local' | 'pty' }, TerminalControllerError>> {
  const launchContext = await options.sessionLaunchContexts.resolve({
    projectId: input.projectId,
    taskId: input.taskId,
  });
  if (!launchContext.success) return launchContext;

  const identity = launchContext.data.workspace;
  if (!isLocalHostRef(identity.host)) {
    return ok({ runId: input.runId, mode: 'pty' });
  }

  // Stop any prior run sharing the same runId.
  const prev = inlineRuns.get(input.runId);
  if (prev) {
    prev.stopped = true;
    killInlineProcess(prev.child);
    if (prev.cleanupTimer) clearTimeout(prev.cleanupTimer);
    inlineRuns.delete(input.runId);
  }

  const trimmedCwd = input.cwd?.trim();
  const resolvedCwd = trimmedCwd
    ? posixPath.isAbsolute(trimmedCwd)
      ? trimmedCwd
      : posixPath.resolve(identity.path, trimmedCwd)
    : identity.path;

  const shell = resolveLocalInlineShell();
  const startedAt = Date.now();
  const record: InlineRunRecord = {
    child: null,
    status: 'running',
    exitCode: null,
    output: '',
    startedAt,
    finishedAt: null,
    stopped: false,
    cleanupTimer: null,
  };
  inlineRuns.set(input.runId, record);

  try {
    const child = spawn(shell.bin, shell.argsFor(input.command), {
      cwd: resolvedCwd,
      env: {
        ...process.env,
        ...launchContext.data.env,
        TERM: 'xterm-256color',
        FORCE_COLOR: '0',
      },
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    record.child = child;

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => appendInlineOutput(record, chunk));
    child.stderr?.on('data', (chunk: string) => appendInlineOutput(record, chunk));

    child.on('error', (error) => {
      record.finishedAt = Date.now();
      record.status = 'error';
      appendInlineOutput(record, `${error.message}\n`);
      record.child = null;
      scheduleInlineCleanup(input.runId, record);
    });

    child.on('close', (code) => {
      record.finishedAt = Date.now();
      record.exitCode = typeof code === 'number' ? code : null;
      record.status = record.stopped ? 'stopped' : 'done';
      record.child = null;
      scheduleInlineCleanup(input.runId, record);
    });
  } catch (error) {
    record.finishedAt = Date.now();
    record.status = 'error';
    appendInlineOutput(record, `${error instanceof Error ? error.message : String(error)}\n`);
    scheduleInlineCleanup(input.runId, record);
  }

  return ok({ runId: input.runId, mode: 'local' });
}

function getInlineCommandStatus(
  runId: string
): Result<
  { status: 'running' | 'done' | 'stopped' | 'error'; exitCode: number | null; output: string; durationMs: number },
  TerminalControllerError
> {
  const record = inlineRuns.get(runId);
  if (!record) {
    return err(terminalError('missing-terminal', `Inline terminal run ${runId} not found`));
  }
  const endTs = record.finishedAt ?? Date.now();
  return ok({
    status: record.status,
    exitCode: record.exitCode,
    output: record.output,
    durationMs: Math.max(0, endTs - record.startedAt),
  });
}

function sendInlineCommandInput(
  runId: string,
  data: string
): Result<void, TerminalControllerError> {
  const record = inlineRuns.get(runId);
  if (!record?.child?.stdin || !record.child.stdin.writable) {
    return ok(undefined);
  }
  if (data === '\x03') {
    record.stopped = true;
    killInlineProcess(record.child);
    return ok(undefined);
  }
  record.child.stdin.write(data);
  const printable = data.replace(/\r/g, '\n');
  if (printable.trim().length > 0) {
    appendInlineOutput(record, `${printable.endsWith('\n') ? printable : `${printable}\n`}`);
  }
  return ok(undefined);
}

function stopInlineCommand(runId: string): Result<void, TerminalControllerError> {
  const record = inlineRuns.get(runId);
  if (!record) return ok(undefined);
  record.stopped = true;
  killInlineProcess(record.child);
  record.status = 'stopped';
  record.finishedAt = Date.now();
  scheduleInlineCleanup(runId, record);
  return ok(undefined);
}

async function getShellAvailability(
  options: CreateTerminalsWireControllerOptions,
  input: { host: HostRef }
): Promise<Result<TerminalShellAvailability[], TerminalControllerError>> {
  const runtime = await options.runtimes.client(input.host);
  if (!runtime.success) return err(runtime.error);
  return runtime.data.terminals.getShellAvailability(undefined);
}

async function startRuntimeTerminal(
  options: CreateTerminalsWireControllerOptions,
  terminal: Terminal,
  initialSize: { cols: number; rows: number } = DEFAULT_TERMINAL_SIZE
): Promise<Result<TerminalHydrateResult, TerminalControllerError>> {
  const context = await resolveTerminalContext(options, terminal);
  if (!context.success) return context;

  const colorEnv = await options.terminalShell.getColorEnv();
  const result = await withWorkspaceRuntime(options, context.data.identity.workspaceId, (client) =>
    client.terminals.start({
      key: context.data.key,
      spec: {
        cwd: context.data.identity.path,
        shellIntent: terminal.shellId,
        shellSetup: context.data.shellSetup,
        tmux: context.data.tmuxEnabled,
        env: {
          ...context.data.taskEnvVars,
          ...colorEnv,
        },
        gitCredentials: context.data.gitCredentials,
        cols: initialSize.cols,
        rows: initialSize.rows,
      },
    })
  );
  if (!result.success) return result;
  return ok({
    key: {
      workspaceId: context.data.identity.workspaceId,
      terminalId: context.data.key.id,
    },
  });
}

async function resolveTerminalContext(
  options: CreateTerminalsWireControllerOptions,
  terminal: Terminal
): Promise<Result<TerminalContext, TerminalControllerError>> {
  const launchContext = await options.sessionLaunchContexts.resolve({
    projectId: terminal.projectId,
    taskId: terminal.taskId,
  });
  if (!launchContext.success) return launchContext;

  const identity = launchContext.data.workspace;
  const gitCredentials = await options.resolveSessionGitCredentials({
    projectId: terminal.projectId,
    host: identity.host,
  });
  return ok({
    identity,
    workspace: workspaceRef(identity),
    key: toTerminalKey(
      identity,
      makePtySessionId(terminal.projectId, terminal.taskId, terminal.id)
    ),
    tmuxEnabled: launchContext.data.tmux,
    shellSetup: launchContext.data.shellSetup,
    taskEnvVars: launchContext.data.env,
    gitCredentials,
  });
}

async function withTerminalRuntime<T, E>(
  options: CreateTerminalsWireControllerOptions,
  input: TerminalRuntimeKey,
  work: (client: HostRuntimesClient['terminals'], key: TerminalKey) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError | ProjectAttachmentError>> {
  return withWorkspaceRuntime(options, input.workspaceId, (client, identity) =>
    work(client.terminals, toTerminalKey(identity, input.terminalId))
  );
}

async function withWorkspaceRuntime<T, E>(
  options: CreateTerminalsWireControllerOptions,
  workspaceId: string,
  work: (client: HostRuntimesClient, identity: WorkspaceIdentity) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError | ProjectAttachmentError>> {
  const identity = await requireIdentity(options.workspaceIdentity.resolve(workspaceId));
  return withAttachedProject(options.projects, identity.projectId, async () => {
    const runtime = await options.runtimes.client(identity.host);
    if (!runtime.success) return err(runtime.error);
    return await work(runtime.data, identity);
  });
}

async function resolveRuntimeSource(
  options: CreateTerminalsWireControllerOptions,
  workspaceId: string,
  source: (client: HostRuntimesClient, identity: WorkspaceIdentity) => LiveSource
): Promise<LiveSource> {
  const identity = await requireIdentity(options.workspaceIdentity.resolve(workspaceId));
  requireAttachedProjectOrThrow(options.projects, identity.projectId);
  const runtime = await options.runtimes.client(identity.host);
  if (!runtime.success) throwTerminalsRuntimeResolveError(runtime.error);
  return source(runtime.data, identity);
}

async function resolveWorkspaceIdForTask(
  db: AppDb,
  projectId: string,
  taskId: string
): Promise<string | null> {
  const [row] = await db
    .select({ workspaceId: tasks.workspaceId })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId), isNull(tasks.deletedAt)))
    .limit(1);
  return row?.workspaceId ?? null;
}

async function requireIdentity(
  identityPromise: Promise<WorkspaceIdentity | null>
): Promise<WorkspaceIdentity> {
  const identity = await identityPromise;
  if (!identity) throw new Error('Terminal workspace identity was not found');
  return identity;
}

function workspaceRef(identity: WorkspaceIdentity): HostFileRef {
  return hostFileRefFromNativePath(identity.path, sshConnectionIdOf(identity.host));
}

function toTerminalKey(identity: WorkspaceIdentity, terminalId: string): TerminalKey {
  return {
    workspace: workspaceRef(identity),
    id: runtimeTerminalId(terminalId),
  };
}

function runtimeTerminalId(terminalId: string): string {
  const parsed = parsePtySessionId(terminalId);
  if (!parsed) return terminalId;
  return lifecycleScriptNodeIdFromTerminalId(parsed.leafId) ?? terminalId;
}

function mapTerminalRowToTerminal(row: typeof terminals.$inferSelect): Terminal {
  return {
    id: row.id,
    taskId: row.taskId,
    ssh: row.ssh === 1,
    projectId: row.projectId,
    shellId: row.shellId,
    name: row.name,
  };
}

function terminalError(
  type: TerminalSliceContextError['type'],
  message: string
): TerminalSliceContextError {
  return { type, message };
}

function callOptions(meta: CallMeta): { signal?: AbortSignal } {
  return meta.signal ? { signal: meta.signal } : {};
}
