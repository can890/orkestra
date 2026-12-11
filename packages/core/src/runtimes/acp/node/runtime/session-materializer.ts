import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  LoadSessionRequest,
  McpServer as AcpMcpServer,
  NewSessionRequest,
} from '@agentclientprotocol/sdk';
import type { Result } from '@orkestra/shared';
import { toSerializedError } from '@orkestra/shared';
import { acquireResourceAsResult } from '@orkestra/shared/concurrency';
import type { Scope } from '@orkestra/shared/concurrency';
import { redactSecrets, type Logger } from '@orkestra/shared/logger';
import type { McpServerRegistration } from '#primitives/mcp/api';
import type {
  AcpStartError,
  ClearedConfigurationKey,
  ConversationNotFoundError,
  InvalidStateError,
  LiveModelOption,
} from '#runtimes/acp/api';
import { acpErr, findLiveModelOption } from '#runtimes/acp/api';
import {
  isAcpConnectionError,
  type AcpConnectionEntry,
  type AcpConnectionKey,
  type AcpConnectionSource,
} from '#runtimes/acp/node/connection/source';
import { SessionCell } from '#runtimes/acp/node/session/cell';
import type { SessionCellCallbacks } from '#runtimes/acp/node/session/cell-deps';
import {
  createBuiltinSubagentsParentConfiguration,
  mergeWithBuiltinSubagentsMcp,
  resolveBuiltinSubagentsMcpRegistration,
  shareColabServerWithSubagents,
} from './builtin-subagents-mcp';
import type { ConversationHandle } from './conversation-handle';
import type { ConfigDimension, ConnectionLeaseState, SessionRecord } from './conversation-types';
import {
  registrationsToAcpMcpServers,
  summarizeAcpMcpServers,
  withConversationMcpServers,
} from './mcp-servers';
import { routeOwnerId } from './session-router';
import type { AcpRuntimeDeps, AcpStartInput } from './types';

export type MaterializationStartError = AcpStartError | ConversationNotFoundError;

export type MaterializedSession = {
  record: SessionRecord;
  initialQueueConsumed: true;
};

type UnsupportedSelection = {
  key: ClearedConfigurationKey;
  value: string;
};

type ResolvedSelection = {
  key: ConfigDimension;
  /** Stored value, typically a provider catalog id such as `claude-sonnet-5-5`. */
  requested: string;
  /** The provider's own option id that was applied, such as `sonnet`. */
  value: string;
};

type AppliedConfiguration = {
  unsupported: UnsupportedSelection[];
  resolved: ResolvedSelection[];
};

export interface SessionMaterializerCallbacks {
  isCurrent(entry: ConversationHandle, epoch: number): boolean;
  onRecordCreated(record: SessionRecord, scope: Scope): void;
  onRecordChanged(record: SessionRecord): void;
  onRecordClosed(record: SessionRecord): void;
  discardRecord(record: SessionRecord): void;
  registerRoute(processOwner: string, acpSessionId: string, conversationId: string): void;
  beginLoad(processOwner: string, acpSessionId: string, conversationId: string): () => void;
  onPromptDispatched(record: SessionRecord): void;
}

export class SessionMaterializer {
  private readonly handshakeTails = new Map<string, Promise<void>>();

  constructor(
    private readonly deps: Pick<AcpRuntimeDeps, 'agentHost' | 'resolveAttachment'> & {
      logger: Logger;
    },
    private readonly connections: AcpConnectionSource,
    private readonly callbacks: SessionMaterializerCallbacks
  ) {}

  async materialize(
    entry: ConversationHandle,
    input: AcpStartInput,
    epoch: number,
    scope: Scope,
    signal: AbortSignal
  ): Promise<Result<MaterializedSession, MaterializationStartError>> {
    const binding = this.deps.agentHost.resolveAcp(input.providerId);
    if (!binding) return acpErr.providerUnsupported(input.providerId);

    const connectionKey: AcpConnectionKey = {
      providerId: input.providerId,
      cwd: input.cwd,
      env: input.env,
    };
    const acquire = await acquireResourceAsResult(
      this.connections,
      connectionKey,
      isAcpConnectionError
    );
    if (!acquire.success) return acquire;

    const acquired = acquire.data;
    const connectionLeaseState: ConnectionLeaseState = { release: true };
    scope.add(async () => {
      if (connectionLeaseState.release) await acquired.release();
    });
    if (!this.callbacks.isCurrent(entry, epoch)) {
      return acpErr.conversationNotFound(entry.conversationId);
    }

    const connection = acquired.value;
    const parentConfiguration = this.createParentConfiguration(input, scope);
    // Colab açıkken alt ajanlar da sohbetin Colab araçlarını kullanabilsin; ardından ağır
    // yerel stdio MCP sunucuları ortak uyuyan HTTP geçidine yönlendirilir.
    const combinedMcpServers = shareColabServerWithSubagents(
      withConversationMcpServers(
        await this.resolveSessionMcpServers(
          input.providerId,
          connection,
          parentConfiguration?.path
        ),
        input.mcpServers,
        connection.mcpCapabilities
      )
    );
    const mcpServers = await this.routeHeavyStdioServersThroughLazyHub(
      combinedMcpServers,
      connection.mcpCapabilities.http,
      input.cwd
    );
    const mcpServerSummary = summarizeAcpMcpServers(mcpServers);
    const processOwner = routeOwnerId(connection.key, connection.generation);
    let record: SessionRecord | null = null;
    let resumeOutcome: SessionRecord['resumeOutcome'] = null;
    let applied: AppliedConfiguration = { unsupported: [], resolved: [] };
    // A saved session that provably never received a prompt holds no provider transcript, so
    // replacing it loses nothing. Every other saved session is protected from replacement.
    const replaceableSessionId =
      input.sessionId !== null && entry.unpromptedSessionId === input.sessionId
        ? input.sessionId
        : null;
    // The user confirmed a new session for this saved one; still only on a definite "not found".
    const consentedSessionId =
      input.sessionId !== null && entry.replaceableByConsent === input.sessionId
        ? input.sessionId
        : null;
    let replaceSavedSession = false;

    try {
      if (input.sessionId && (!connection.supportsLoadSession || !connection.agent.loadSession)) {
        if (!replaceableSessionId) {
          return acpErr.invalidState(
            'Bu ajan mevcut sohbeti yeniden açmayı desteklemiyor. Kayıtlı oturum korundu.'
          );
        }
        this.deps.logger.warn('SessionMaterializer: replacing never-prompted session', {
          conversationId: input.conversationId,
          sessionId: input.sessionId,
          reason: 'load-unsupported',
        });
        replaceSavedSession = true;
      }
      if (
        input.sessionId &&
        !replaceSavedSession &&
        connection.supportsLoadSession &&
        connection.agent.loadSession
      ) {
        let releaseHandshake: () => void;
        try {
          releaseHandshake = await this.acquireHandshake(processOwner, signal);
        } catch {
          return acpErr.conversationNotFound(entry.conversationId);
        }
        const loadRecord = this.createRecord(
          entry,
          input,
          connection,
          connectionLeaseState,
          input.sessionId,
          epoch,
          scope
        );
        record = loadRecord;
        let loaded = false;
        let endLoad = () => {};
        try {
          endLoad = this.callbacks.beginLoad(processOwner, input.sessionId, input.conversationId);
          record.cell.beginReplay();
          const additionalDirectories = this.parseAdditionalDirectories(input.env);
          const response = await abortable(
            connection.agent.loadSession(
              this.buildLoadSessionRequest(
                input.cwd,
                input.sessionId,
                mcpServers,
                additionalDirectories
              )
            ),
            signal
          );
          if (!this.callbacks.isCurrent(entry, epoch) || record.disposed) {
            return acpErr.conversationNotFound(entry.conversationId);
          }
          record.cell.applySessionLoaded({
            modes: response.modes,
            configOptions: response.configOptions,
          });
          applied = await this.applyDesiredConfiguration(
            record,
            entry,
            response.configOptions !== undefined
          );
          const queueResult = this.queueInitialPrompts(record, input);
          if (!queueResult.success) return queueResult;
          record.cell.endReplay();
          loaded = true;
          resumeOutcome = 'loaded';
        } catch (error) {
          if (!this.callbacks.isCurrent(entry, epoch)) {
            return acpErr.conversationNotFound(entry.conversationId);
          }
          if (isAuthRequiredError(error)) throw error;
          const notFound = isSessionNotFoundError(error);
          const replaceable =
            (replaceableSessionId !== null || consentedSessionId !== null) && notFound;
          this.deps.logger.warn(
            replaceable
              ? 'SessionMaterializer: replacing never-prompted session'
              : 'SessionMaterializer: failed to restore existing session',
            {
              conversationId: input.conversationId,
              sessionId: input.sessionId,
              operation: 'loadSession',
              ...(replaceable && {
                reason: 'session-not-found',
                consent: replaceableSessionId === null,
              }),
              error: toSerializedError(error),
              ...providerErrorDetails(error),
            }
          );
          if (!replaceable) {
            return notFound
              ? acpErr.invalidState(
                  'Sohbet yeniden açılamadı. Kayıtlı oturum korundu. Tekrar deneyin.',
                  'session_not_found'
                )
              : acpErr.invalidState(
                  'Sohbet yeniden açılamadı. Kayıtlı oturum korundu. Tekrar deneyin.'
                );
          }
          record = null;
          replaceSavedSession = true;
        } finally {
          endLoad();
          releaseHandshake();
          if (!loaded) this.callbacks.discardRecord(loadRecord);
        }
      }

      if (!record) {
        let response;
        try {
          const additionalDirectories = this.parseAdditionalDirectories(input.env);
          response = await abortable(
            connection.agent.newSession(
              this.buildNewSessionRequest(input.cwd, mcpServers, additionalDirectories)
            ),
            signal
          );
        } catch (error) {
          if (!this.callbacks.isCurrent(entry, epoch)) {
            return acpErr.conversationNotFound(entry.conversationId);
          }
          if (isAuthRequiredError(error)) throw error;
          return acpErr.newSessionFailed(toSerializedError(error));
        }
        if (!this.callbacks.isCurrent(entry, epoch)) {
          return acpErr.conversationNotFound(entry.conversationId);
        }
        record = this.createRecord(
          entry,
          input,
          connection,
          connectionLeaseState,
          response.sessionId,
          epoch,
          scope
        );
        record.cell.applySessionMeta({
          modes: response.modes,
          configOptions: response.configOptions,
        });
        // Route before the configuration round trips: agents announce a fresh session (for example
        // Claude's available commands) right after `newSession`, and an unrouted update is dropped.
        this.callbacks.registerRoute(processOwner, record.cell.acpSessionId, input.conversationId);
        if (replaceSavedSession) resumeOutcome = 'replaced-by-new';
        applied = await this.applyDesiredConfiguration(
          record,
          entry,
          response.configOptions !== undefined
        );
        const queueResult = this.queueInitialPrompts(record, input);
        if (!queueResult.success) return queueResult;
        record.cell.applySessionReady();
      }

      if (!this.callbacks.isCurrent(entry, epoch) || record.disposed) {
        return acpErr.conversationNotFound(entry.conversationId);
      }
      this.callbacks.registerRoute(
        routeOwnerId(connection.key, connection.generation),
        record.cell.acpSessionId,
        input.conversationId
      );
      record.mcpServers = mcpServerSummary;
      record.resumeOutcome = resumeOutcome;
      for (const { key, value } of applied.unsupported) {
        if (key === 'modeId') {
          if (entry.descriptor.modeId !== value) continue;
          entry.clearMode();
        } else {
          if (entry.configOverrides[key] !== value) continue;
          entry.clearConfig(key);
        }
        record.clearedConfiguration[key] = value;
      }
      // Keep the provider's own option id so later activations match its catalog exactly; a
      // selection changed while the session was starting wins.
      for (const { key, requested, value } of applied.resolved) {
        if (entry.configOverrides[key] !== requested) continue;
        entry.updateConfig(key, value);
        record.resolvedConfiguration[key] = value;
      }
      if (parentConfiguration) {
        const cell = record.cell;
        const publish = () => {
          const { modelOptions, efforts } = cell.config;
          try {
            parentConfiguration.update({
              model: modelOptions?.selected ?? entry.configOverrides.model ?? null,
              effort:
                efforts?.available.find((option) => option.id === efforts.selected)?.name ??
                efforts?.selected ??
                entry.configOverrides.effort ??
                null,
            });
          } catch (error) {
            this.deps.logger.warn('SessionMaterializer: failed to share subagent configuration', {
              error: toSerializedError(error),
            });
          }
        };
        publish();
        scope.add(cell.machine.subscribe(publish));
      }
      return { success: true, data: { record, initialQueueConsumed: true } };
    } catch (error) {
      if (isAuthRequiredError(error)) return acpErr.authRequired(toSerializedError(error));
      return acpErr.initializeFailed(toSerializedError(error));
    }
  }

  private async acquireHandshake(processOwner: string, signal: AbortSignal): Promise<() => void> {
    const predecessor = this.handshakeTails.get(processOwner) ?? Promise.resolve();
    let releaseCurrent = () => {};
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = predecessor.catch(() => {}).then(() => current);
    this.handshakeTails.set(processOwner, tail);
    try {
      await abortable(
        predecessor.catch(() => {}),
        signal
      );
    } catch (error) {
      releaseCurrent();
      this.cleanupHandshake(processOwner, tail);
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseCurrent();
      this.cleanupHandshake(processOwner, tail);
    };
  }

  private cleanupHandshake(processOwner: string, tail: Promise<void>): void {
    void tail.then(() => {
      if (this.handshakeTails.get(processOwner) === tail) {
        this.handshakeTails.delete(processOwner);
      }
    });
  }

  private createRecord(
    conversation: ConversationHandle,
    input: AcpStartInput,
    connection: AcpConnectionEntry,
    connectionLeaseState: ConnectionLeaseState,
    acpSessionId: string,
    epoch: number,
    scope: Scope
  ): SessionRecord {
    const recordRef: { current?: SessionRecord } = {};
    const callbacks: SessionCellCallbacks = {
      onSessionStateChanged: () => {
        if (recordRef.current) this.callbacks.onRecordChanged(recordRef.current);
      },
      onTranscriptChanged: () => {
        if (recordRef.current) this.callbacks.onRecordChanged(recordRef.current);
      },
      onClosed: () => {
        if (recordRef.current) this.callbacks.onRecordClosed(recordRef.current);
      },
      onSendQueuedPrompt: () => {
        if (recordRef.current) this.callbacks.onRecordChanged(recordRef.current);
      },
      onPromptDispatched: () => {
        if (recordRef.current) this.callbacks.onPromptDispatched(recordRef.current);
      },
    };
    const cell = new SessionCell({
      conversationId: input.conversationId,
      providerId: input.providerId,
      acpSessionId,
      agent: connection.agent,
      supportsImages: connection.supportsImages,
      supportsSteering: connection.supportsSteering,
      resolveAttachment: this.deps.resolveAttachment,
      logger: this.deps.logger,
      callbacks,
      ...(input.env?.CODEX_HOME?.trim() ? { codexHome: input.env.CODEX_HOME.trim() } : {}),
    });
    const record: SessionRecord = {
      conversation,
      epoch,
      input,
      resumeOutcome: null,
      clearedConfiguration: {},
      resolvedConfiguration: {},
      processKey: connection.key,
      processGeneration: connection.generation,
      ...(connection.pid !== undefined ? { agentPid: connection.pid } : {}),
      connectionLeaseState,
      cell,
      mcpServers: [],
      machineStateBinding: {
        dispose: cell.machine.subscribe(() => {
          if (recordRef.current) this.callbacks.onRecordChanged(recordRef.current);
        }),
      },
      disposed: false,
    };
    recordRef.current = record;
    this.callbacks.onRecordCreated(record, scope);
    return record;
  }

  private queueInitialPrompts(
    record: SessionRecord,
    input: AcpStartInput
  ): Result<void, InvalidStateError> {
    for (const prompt of input.initialQueue ?? []) {
      const result = record.cell.queuePrompt(prompt);
      if (!result.success) return result;
    }
    return { success: true, data: undefined };
  }

  private async applyConfigOverrides(
    record: SessionRecord,
    entry: ConversationHandle,
    hasAuthoritativeCatalog: boolean
  ): Promise<AppliedConfiguration> {
    const applied: AppliedConfiguration = { unsupported: [], resolved: [] };
    for (const dimension of ['model', 'effort', 'collaborationMode'] as const) {
      const requested = entry.configOverrides[dimension];
      if (!requested) continue;
      const catalog =
        dimension === 'model'
          ? record.cell.config.modelOptions
          : dimension === 'effort'
            ? record.cell.config.efforts
            : record.cell.config.collaborationModeOptions;
      const value = catalog
        ? offeredOptionId(dimension, requested, catalog.available)
        : hasAuthoritativeCatalog
          ? null
          : requested;
      if (!value) {
        this.deps.logger.warn('SessionMaterializer: retained selection is not offered, clearing', {
          conversationId: entry.conversationId,
          providerId: entry.descriptor.providerId,
          dimension,
          requested,
          available: catalog?.available.map((option) => option.id) ?? [],
        });
        applied.unsupported.push({ key: dimension, value: requested });
        continue;
      }
      if (value !== requested) {
        this.deps.logger.debug(
          'SessionMaterializer: applying retained selection as provider option',
          {
            conversationId: entry.conversationId,
            providerId: entry.descriptor.providerId,
            dimension,
            requested,
            applied: value,
          }
        );
        applied.resolved.push({ key: dimension, requested, value });
      }
      const result = await record.cell.setConfigOption(dimension, value);
      if (!result.success) {
        this.deps.logger.warn('SessionMaterializer: failed to apply retained config option', {
          conversationId: entry.conversationId,
          providerId: entry.descriptor.providerId,
          dimension,
          error: result.error,
        });
      }
    }
    return applied;
  }

  private async applyDesiredConfiguration(
    record: SessionRecord,
    entry: ConversationHandle,
    hasAuthoritativeCatalog: boolean
  ): Promise<AppliedConfiguration> {
    let revision: number;
    let applied: AppliedConfiguration;
    do {
      revision = entry.desiredRevision;
      applied = await this.applyConfigOverrides(record, entry, hasAuthoritativeCatalog);
      const unsupportedMode = await this.applyInitialMode(record, entry);
      if (unsupportedMode) applied.unsupported.push({ key: 'modeId', value: unsupportedMode });
    } while (entry.desiredRevision !== revision);
    return applied;
  }

  private createParentConfiguration(input: AcpStartInput, scope: Scope) {
    try {
      const configuration = createBuiltinSubagentsParentConfiguration({
        model: input.model,
        effort: input.effort ?? null,
      });
      scope.add(configuration.dispose);
      return configuration;
    } catch (error) {
      this.deps.logger.warn('SessionMaterializer: failed to initialize subagent configuration', {
        error: toSerializedError(error),
      });
      return null;
    }
  }

  private async resolveSessionMcpServers(
    providerId: string,
    connection: AcpConnectionEntry,
    parentConfigurationPath?: string
  ) {
    let configuredServers: readonly McpServerRegistration[] = [];
    try {
      const result = await this.deps.agentHost.readMcpServers(providerId);
      if (result.success) {
        configuredServers = result.data;
      } else {
        this.deps.logger.warn('SessionMaterializer: failed to read MCP servers for session', {
          providerId,
          error: 'message' in result.error ? result.error.message : result.error.type,
        });
      }
    } catch (error) {
      this.deps.logger.warn('SessionMaterializer: failed to read MCP servers for session', {
        providerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    let registrations: readonly McpServerRegistration[] = configuredServers;
    try {
      const builtin = await resolveBuiltinSubagentsMcpRegistration({
        parentProvider: providerId,
        parentConfigurationPath,
      });
      registrations = mergeWithBuiltinSubagentsMcp(configuredServers, builtin);
    } catch {
      // Best-effort built-in subagents MCP resolution.
    }

    return registrationsToAcpMcpServers(registrations, connection.mcpCapabilities);
  }

  private async routeHeavyStdioServersThroughLazyHub(
    servers: readonly AcpMcpServer[],
    supportsHttp: boolean,
    cwd?: string
  ): Promise<AcpMcpServer[]> {
    if (!supportsHttp || servers.length === 0) return [...servers];
    const hub = await readActiveLazyMcpHub();
    if (!hub) return [...servers];
    const normalizedCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : undefined;
    return Promise.all(
      servers.map(async (server): Promise<AcpMcpServer> => {
        if (!isHeavyLocalStdioMcpServer(server)) return server;
        const serverCwd =
          normalizedCwd && !isGlobalHomeScopedMcpServer(server) ? normalizedCwd : undefined;
        try {
          const response = await fetch(`${hub.url}/register`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${hub.token}`,
            },
            body: JSON.stringify({
              name: server.name,
              command: server.command,
              args: server.args,
              env: Object.fromEntries(server.env.map((entry) => [entry.name, entry.value])),
              ...(serverCwd ? { cwd: serverCwd } : {}),
            }),
            signal: AbortSignal.timeout(2_000),
          });
          if (!response.ok) return server;
          const registered = (await response.json()) as {
            url?: unknown;
            headers?: Record<string, string>;
          };
          if (typeof registered.url !== 'string' || !registered.url) return server;
          return {
            type: 'http',
            name: server.name,
            url: registered.url,
            headers: Object.entries(registered.headers ?? {}).map(([name, value]) => ({
              name,
              value: String(value),
            })),
          };
        } catch {
          return server;
        }
      })
    );
  }

  private async applyInitialMode(
    record: SessionRecord,
    entry: ConversationHandle
  ): Promise<string | null> {
    const modeId = entry.descriptor.modeId;
    if (!modeId) return null;
    const modeOptions = record.cell.config.modeOptions;
    if (!modeOptions) return null;
    const resolvedModeId = resolveAvailableModeId(modeId, modeOptions.available);
    if (!resolvedModeId) {
      this.deps.logger.debug('SessionMaterializer: persisted mode not advertised, skipping', {
        conversationId: entry.conversationId,
        providerId: entry.descriptor.providerId,
        modeId,
      });
      return modeId;
    }
    if (modeOptions.selected === resolvedModeId) return null;
    const result = await record.cell.setMode(resolvedModeId);
    if (!result.success) {
      this.deps.logger.warn('SessionMaterializer: failed to apply initial mode', {
        conversationId: entry.conversationId,
        providerId: entry.descriptor.providerId,
        modeId: resolvedModeId,
        error: result.error,
      });
    }
    return null;
  }

  private parseAdditionalDirectories(env?: Record<string, string>): string[] | undefined {
    const raw = env?.ORKESTRA_EXTRA_DIRS?.trim();
    if (!raw) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return undefined;
      const dirs = parsed
        .filter(
          (item): item is string =>
            typeof item === 'string' && item.trim().length > 0 && !item.includes('\0')
        )
        .map((item) => item.trim());
      return dirs.length > 0 ? dirs : undefined;
    } catch {
      return undefined;
    }
  }

  private buildNewSessionRequest(
    cwd: string,
    mcpServers: NewSessionRequest['mcpServers'],
    additionalDirectories?: string[]
  ): NewSessionRequest {
    return {
      cwd,
      mcpServers,
      ...(additionalDirectories?.length ? { additionalDirectories } : {}),
    };
  }

  private buildLoadSessionRequest(
    cwd: string,
    sessionId: string,
    mcpServers: LoadSessionRequest['mcpServers'],
    additionalDirectories?: string[]
  ): LoadSessionRequest {
    return {
      cwd,
      sessionId,
      mcpServers,
      ...(additionalDirectories?.length ? { additionalDirectories } : {}),
    };
  }
}

const SEMANTIC_MODE_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  bypassPermissions: ['full-access', 'agent-full-access', 'always-approve', 'yolo', 'auto'],
  'full-access': ['bypassPermissions', 'agent-full-access', 'always-approve', 'yolo', 'auto'],
  'agent-full-access': ['bypassPermissions', 'full-access', 'always-approve', 'yolo', 'auto'],
  'always-approve': ['bypassPermissions', 'full-access', 'agent-full-access', 'yolo', 'auto'],
  yolo: ['bypassPermissions', 'full-access', 'agent-full-access', 'always-approve', 'auto'],
  acceptEdits: ['auto', 'always-approve'],
  auto: ['always-approve', 'full-access', 'agent-full-access'],
  plan: ['read-only'],
  default: ['ask'],
};

function resolveAvailableModeId(
  requested: string,
  available: readonly { id: string }[]
): string | null {
  if (available.some((mode) => mode.id === requested)) {
    return requested;
  }
  const fallbacks = SEMANTIC_MODE_FALLBACKS[requested];
  if (!fallbacks) return null;
  for (const candidate of fallbacks) {
    if (available.some((mode) => mode.id === candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * The session's option id for a retained selection, or null when the session does not offer it.
 * Models are matched alias-aware: providers can list a catalog model under their own id (Claude
 * Code offers `claude-sonnet-5-5` as `sonnet` and `claude-opus-5-5` as `opus[1m]`).
 */
function offeredOptionId(
  dimension: ConfigDimension,
  requested: string,
  available: readonly LiveModelOption[]
): string | null {
  if (available.some((option) => option.id === requested)) return requested;
  if (dimension !== 'model') return null;
  return findLiveModelOption({ id: requested }, available)?.id ?? null;
}

function isAuthRequiredError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const value = error as { code?: unknown; cause?: unknown };
  if (value.code === -32000) return true;
  return isAuthRequiredError(value.cause);
}

/**
 * The provider reports that the session does not exist: ACP `resourceNotFound` (-32002, Claude),
 * codex-acp's internal error whose `data.details` carries the app-server's "no rollout found for
 * thread id" / "thread not found", or a plain not-found message (Kimi "Session not found", Grok
 * "Session '<id>' not found.", Antigravity "oturumu bulunamadı").
 */
function isSessionNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const value = error as { code?: unknown; message?: unknown; data?: unknown; cause?: unknown };
  if (value.code === -32002) return true;
  const data = value.data as { message?: unknown; details?: unknown } | string | undefined;
  const texts = [
    value.message,
    typeof data === 'string' ? data : data?.message,
    typeof data === 'object' && data !== null ? data.details : undefined,
  ];
  if (texts.some((text) => typeof text === 'string' && SESSION_NOT_FOUND_PATTERN.test(text))) {
    return true;
  }
  return isSessionNotFoundError(value.cause);
}

const SESSION_NOT_FOUND_PATTERN =
  /resource not found|no rollout found|\b(?:session|thread)\b[^\n.]{0,60}?\bnot found\b|no such (?:session|thread)|unknown (?:session|thread)|oturum\S* bulunamad/i;

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function providerErrorDetails(error: unknown): { code?: number; providerMessage?: string } {
  if (!error || typeof error !== 'object') return {};
  const code = 'code' in error && typeof error.code === 'number' ? error.code : undefined;
  const data = 'data' in error ? error.data : undefined;
  const message =
    typeof data === 'string'
      ? data
      : data && typeof data === 'object' && 'message' in data && typeof data.message === 'string'
        ? data.message
        : undefined;
  return {
    ...(code !== undefined && { code }),
    ...(message !== undefined && { providerMessage: redactSecrets(message).slice(0, 2_000) }),
  };
}

type LazyHubDiscovery = { url: string; token: string; pid: number };

const HEAVY_STDIO_NAMES = new Set(['google_drive', 'google_gmail', 'google_calendar']);
const HEAVY_STDIO_BINARIES = new Set(['uvx', 'npx', 'python', 'python3', 'node', 'tsx', 'ts-node']);

export function resolveOrkestraStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ORKESTRA_STATE_DIR?.trim();
  if (explicit) return explicit;
  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  if (xdgStateHome) return join(xdgStateHome, 'orkestra');
  return join(homedir(), '.local', 'state', 'orkestra');
}

async function readActiveLazyMcpHub(): Promise<LazyHubDiscovery | null> {
  const filePath =
    process.env.ORKESTRA_LAZY_MCP_HUB_FILE?.trim() ||
    join(resolveOrkestraStateDir(), 'lazy-mcp-hub.json');
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LazyHubDiscovery>;
    if (
      typeof parsed.url !== 'string' ||
      !parsed.url.startsWith('http://127.0.0.1:') ||
      typeof parsed.token !== 'string' ||
      !parsed.token ||
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0
    ) {
      return null;
    }
    try {
      process.kill(parsed.pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EPERM') return null;
    }
    return {
      url: parsed.url.replace(/\/+$/, ''),
      token: parsed.token,
      pid: parsed.pid,
    };
  } catch {
    return null;
  }
}

type StdioAcpServer = Extract<AcpMcpServer, { command: string }>;

function isRelativePathToken(token: string): boolean {
  const normalized = token.trim().replace(/\\/g, '/');
  if (!normalized) return false;
  return (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('./') ||
    normalized.startsWith('../')
  );
}

function hasRelativePathArg(args: readonly string[]): boolean {
  return args.some((arg) => {
    if (isRelativePathToken(arg)) return true;
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0) {
      return isRelativePathToken(arg.slice(eqIdx + 1));
    }
    return false;
  });
}

function isGlobalHomeScopedMcpServer(server: StdioAcpServer): boolean {
  if (server.name === 'orkestra-subagents') return false;
  if (HEAVY_STDIO_NAMES.has(server.name) || server.name.startsWith('data-agent-kit')) {
    return true;
  }
  if (
    server.args.some((arg) => {
      const normalized = arg.replace(/\\/g, '/');
      return (
        normalized.includes('connections/') ||
        normalized.includes('plugin-packs/external') ||
        normalized.includes('workspace-mcp')
      );
    })
  ) {
    return true;
  }
  const cmdBase = basename(server.command).toLowerCase().replace(/\.exe$/, '');
  if (cmdBase === 'uvx' && server.args.length > 0 && !hasRelativePathArg(server.args)) {
    return true;
  }
  return false;
}

function isHeavyLocalStdioMcpServer(server: AcpMcpServer): server is StdioAcpServer {
  if ('type' in server && server.type !== 'acp') return false;
  if (!('command' in server) || typeof server.command !== 'string') return false;
  // Orkestra'nın kendi stdio köprü betiği (ör. SSH tünelleri) doğrudan kalır.
  if (server.args.some((arg) => arg.includes('orkestra-mcp-bridge-'))) return false;
  if (HEAVY_STDIO_NAMES.has(server.name) || server.name.startsWith('data-agent-kit')) {
    return true;
  }
  const cmdBase = basename(server.command).toLowerCase().replace(/\.exe$/, '');
  if (HEAVY_STDIO_BINARIES.has(cmdBase)) return true;
  if (
    server.args.some(
      (arg) =>
        arg.includes('plugin-packs/external') ||
        arg.includes('connections/') ||
        arg.includes('orkestra-subagents-mcp.mjs')
    )
  ) {
    return true;
  }
  if (server.env.some((entry) => entry.name === 'ELECTRON_RUN_AS_NODE' && entry.value === '1')) {
    return true;
  }
  return false;
}
