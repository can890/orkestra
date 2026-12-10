import type { Client, McpCapabilities, SessionUpdate } from '@agentclientprotocol/sdk';
import type { Result } from '@orkestra/shared';
import { ok, toSerializedError } from '@orkestra/shared';
import type { Scope } from '@orkestra/shared/concurrency';
import { noopLogger, type Logger } from '@orkestra/shared/logger';
import type { InitializeFailedError, NormalizedEvent, SpawnFailedError } from '#runtimes/acp/api';
import { acpErr, decodeSessionUpdate } from '#runtimes/acp/api';
import type { AcpProcessHandle, AcpProcessHost } from '#runtimes/acp/api/transport';
import type {
  AcpAgentApi,
  AgentHostAcpSpawn,
  IAcpBehavior,
} from '#services/agent-plugins/api/plugins';
import { recoverCodexMedia } from './codex-media';
import { guardAcpStdout } from './session-update-guard';

type AcpAgentProcessHost = Pick<AcpProcessHost, 'spawn' | 'spawnTerminal'>;

type ProcessClosed =
  | {
      kind: 'exit';
      exitCode: number | null;
    }
  | {
      kind: 'error';
      error: Error;
      exitCode: number | null;
    };

export type AcpConnectionError = SpawnFailedError | InitializeFailedError;
export type AcpSessionUpdateNormalizer = (raw: SessionUpdate) => NormalizedEvent;

/** Live connection to one spawned agent process. */
export interface AcpAgentConnection {
  agent: AcpAgentApi;
  normalize: AcpSessionUpdateNormalizer;
  supportsLoadSession: boolean;
  supportsImages?: boolean;
  /** `_meta.steering.supported === true` in the initialize response; never inferred from provider. */
  supportsSteering?: boolean;
  mcpCapabilities: Required<Pick<McpCapabilities, 'http' | 'sse'>>;
  /** Local OS pid of the agent process; absent when the process runs elsewhere. */
  pid?: number;
}

/**
 * Reads the ACP steering extension advertisement (`InitializeResponse._meta.steering.supported`).
 * Anything other than a literal `true` (absent, malformed, truthy strings) means unsupported.
 */
export function readSteeringSupport(initialized: { _meta?: unknown }): boolean {
  const meta = initialized._meta;
  if (!meta || typeof meta !== 'object') return false;
  const steering = (meta as { steering?: unknown }).steering;
  if (!steering || typeof steering !== 'object') return false;
  return (steering as { supported?: unknown }).supported === true;
}

/**
 * Spin up an agent process, initialize it, and return a ready connection.
 * Setup failures are reported as Result errors; `onClosed` is reserved for
 * unexpected exits after the connection is ready.
 */
export async function createAcpAgentConnection(
  deps: {
    host: AcpAgentProcessHost;
    behavior: IAcpBehavior;
    logger?: Logger;
  },
  args: {
    providerId: string;
    spawn: AgentHostAcpSpawn;
    scope: Scope;
    /** Factory called once; the runtime passes its buildAgentClient result here. */
    buildClient: (agent: AcpAgentApi, normalize: AcpSessionUpdateNormalizer) => Client;
    /** Called when a ready process exits unexpectedly. */
    onClosed: (exitCode: number | null) => void;
  }
): Promise<Result<AcpAgentConnection, AcpConnectionError>> {
  const { providerId, spawn, scope, buildClient, onClosed } = args;
  const { host, behavior, logger = noopLogger } = deps;
  const connectionScope = scope.child(`acp-connection:${providerId}`);

  let handle: AcpProcessHandle;
  try {
    handle = await host.spawn({
      command: spawn.command,
      args: spawn.args,
      env: spawn.env,
      cwd: spawn.cwd,
    });
  } catch (e) {
    await connectionScope.dispose();
    return acpErr.spawnFailed(toSerializedError(e));
  }

  if (handle.stderr) {
    const onStderr = (data: Buffer): void => {
      logger.debug('createAcpAgentConnection: agent stderr', { text: data.toString().trim() });
    };
    handle.stderr.on('data', onStderr);
    connectionScope.add(() => {
      handle.stderr?.off?.('data', onStderr);
      handle.stderr?.removeListener?.('data', onStderr);
    });
  }

  connectionScope.add(async () => {
    try {
      await handle.kill('SIGTERM');
    } catch {
      // Ignore teardown errors; process may have already exited.
    }
  });

  const processClosed = onceProcessClosed(handle, logger);

  const normalize = (raw: SessionUpdate): NormalizedEvent => {
    const base = decodeSessionUpdate(raw);
    return behavior.enrich ? behavior.enrich(base, raw) : base;
  };

  let connection: AcpAgentApi;
  try {
    // The SDK rejects a whole session/update when one field is outside the ACP contract; the
    // guard repairs known cases (e.g. an Orkestra-only tool kind) and logs them once.
    const stdout = guardAcpStdout(
      handle.stdout,
      logger,
      providerId === 'codex' ? (line) => recoverCodexMedia(line, spawn.env?.CODEX_HOME) : undefined
    );
    connection = behavior.connect({ stdin: handle.stdin, stdout }, (agent) =>
      buildClient(agent, normalize)
    );
  } catch (e) {
    await connectionScope.dispose();
    return acpErr.initializeFailed(toSerializedError(e));
  }

  try {
    const initialized = await Promise.race([
      initializeAgent(connection, host),
      processClosed.then(failClosedBeforeReady),
    ]);
    const supportsLoadSession = initialized.agentCapabilities?.loadSession === true;
    const mcpCapabilities = {
      http: initialized.agentCapabilities?.mcpCapabilities?.http === true,
      sse: initialized.agentCapabilities?.mcpCapabilities?.sse === true,
    };
    logger.debug('createAcpAgentConnection: initialized', { supportsLoadSession, mcpCapabilities });
    void processClosed.then((closed) => {
      if (connectionScope.disposed) return;
      onClosed(exitCodeFromClosed(closed));
    });
    return ok({
      agent: connection,
      normalize,
      supportsLoadSession,
      mcpCapabilities,
      supportsImages: initialized.agentCapabilities?.promptCapabilities?.image === true,
      supportsSteering: readSteeringSupport(initialized),
      ...(typeof handle.pid === 'number' ? { pid: handle.pid } : {}),
    });
  } catch (e) {
    logger.error('createAcpAgentConnection: initialize failed', {
      error: e instanceof Error ? e.message : String(e),
    });
    await connectionScope.dispose();
    return acpErr.initializeFailed(toSerializedError(e));
  }
}

function onceProcessClosed(handle: AcpProcessHandle, logger: Logger): Promise<ProcessClosed> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (closed: ProcessClosed): void => {
      if (settled) return;
      settled = true;
      resolve(closed);
    };

    handle.onExit((exitCode) => {
      settle({ kind: 'exit', exitCode });
    });
    handle.onError((error) => {
      logger.error('createAcpAgentConnection: agent process error', { error: error.message });
      settle({ kind: 'error', error, exitCode: handle.exitCode });
    });
  });
}

function initializeAgent(agent: AcpAgentApi, host: AcpAgentProcessHost) {
  return agent.initialize({
    protocolVersion: 1,
    clientInfo: { name: 'orkestra', version: '1' },
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: typeof host.spawnTerminal === 'function',
      elicitation: { form: {} },
    },
  });
}

function failClosedBeforeReady(closed: ProcessClosed): never {
  if (closed.kind === 'error') throw closed.error;
  throw new Error(
    `ACP agent process exited before initialize completed (code ${closed.exitCode ?? 'null'})`
  );
}

function exitCodeFromClosed(closed: ProcessClosed): number | null {
  return closed.exitCode;
}
