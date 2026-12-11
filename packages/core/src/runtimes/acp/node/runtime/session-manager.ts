import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  CreateTerminalRequest,
  CreateTerminalResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import type { Result, Serializable } from '@orkestra/shared';
import { err, ok, toSerializedError } from '@orkestra/shared';
import type { Scope } from '@orkestra/shared/concurrency';
import type { Logger } from '@orkestra/shared/logger';
import { systemClock, type Clock } from '@orkestra/shared/scheduling';
import type {
  AcpCancelTurnError,
  AcpChangeQueuePromptOrderError,
  AcpDeleteQueuedPromptError,
  AcpEditQueuedPromptError,
  AcpElicitationAction,
  AcpElicitationContent,
  AcpExportRawLogError,
  AcpExportTranscriptError,
  AcpTerminateError,
  AcpResolvePermissionError,
  AcpSendPromptError,
  AcpSetOptionError,
  AcpStartError,
  ClearedConfigurationKey,
  ClearedConfigurationValues,
  HistoryPage,
  NormalizedEvent,
  SessionState,
  TerminalState,
  TranscriptTurn,
} from '#runtimes/acp/api';
import { ACP_UNAMBIGUOUS_START_ERROR_TYPES, acpErr } from '#runtimes/acp/api';
import type { FsPort } from '#runtimes/acp/node/agent-ports/fs-port';
import type { AgentTerminalManager } from '#runtimes/acp/node/agent-ports/terminal-manager';
import type { TerminalPort } from '#runtimes/acp/node/agent-ports/terminal-port';
import type {
  AcpConnectionContext,
  AcpConnectionSource,
} from '#runtimes/acp/node/connection/source';
import type { AcpChatHistory, SessionCell } from '#runtimes/acp/node/session/cell';
import {
  closedSessionState,
  createAcpSessionLiveHost,
  createAcpSessionsLiveHost,
  emptyRetainedPresentation,
  suspendedSessionState,
  type AcpSessionLiveHost,
  type AcpSessionsLiveHost,
  type SessionLiveModels,
  type RetainedPresentation,
  type SessionsListModel,
} from '#runtimes/acp/node/state/live-models';
import type { SessionIntent } from '#services/session-intents/api';
import type {
  ActivityFields,
  ConversationSessionLifecycle,
  EvictOptions,
  SessionSnapshotJudgment,
} from '#services/session-lifecycle/api';
import { createSessionLifecycle } from '#services/session-lifecycle/node';
import { ConversationHandle } from './conversation-handle';
import type {
  ActivationStartError,
  ConfigDimension,
  ConfigOverrides,
  SessionRecord,
} from './conversation-types';
import { createLocalQuietAgentProbe, type QuietAgentProbe } from './quiet-agent-probe';
import { legacyRetainedIntentSchema, persistedIntentV1Schema } from './session-intent-schemas';
import { SessionMaterializer } from './session-materializer';
import { routeOwnerId, SessionRouter } from './session-router';
import { SessionsListProjector, type SuspendedIntentListEntry } from './sessions-list-projector';
import type { AcpRuntimeDeps, AcpStartInput, SendPromptInput } from './types';

const DEFAULT_ACTIVATION_DRAIN_TIMEOUT_MS = 5_000;
/** A process scan older than this (a missed or slow sweep) no longer proves a session quiet. */
const QUIET_SCAN_MAX_AGE_MS = 90_000;

export type AcpWakeFailure = {
  kind: 'wake-failed';
  error: AcpStartError;
};

export type AcpActivation = {
  sessionId: string;
  clearedConfiguration?: ClearedConfigurationKey[];
  clearedValues?: ClearedConfigurationValues;
  resolvedConfiguration?: ConfigOverrides;
};

export type SessionManagerInspection = {
  retained: string[];
  indexedSuspended: string[];
  running: string[];
  materializing: string[];
  pendingEvictions: string[];
};

export function isAcpWakeFailure(error: unknown): error is AcpWakeFailure {
  return (
    typeof error === 'object' &&
    error !== null &&
    'kind' in error &&
    error.kind === 'wake-failed' &&
    'error' in error
  );
}

type SuspendedIntentEntry = {
  descriptor: AcpStartInput;
  configOverrides: ConfigOverrides;
  retained: RetainedPresentation;
  unpromptedSessionId: string | null;
  summary: SuspendedIntentListEntry;
};

export class SessionManager {
  readonly sessionHost: AcpSessionLiveHost = createAcpSessionLiveHost();
  readonly sessionsHost: AcpSessionsLiveHost = createAcpSessionsLiveHost();
  readonly sessionsList: SessionsListModel = this.sessionsHost.model;
  readonly router: SessionRouter;
  private readonly retained = new Map<string, ConversationHandle>();
  private readonly promptReceipts = new Map<
    string,
    Promise<Result<{ queued: boolean; steered?: boolean }, AcpSendPromptError>>
  >();
  private readonly settledPromptReceipts = new Set<string>();
  private readonly suspendedIntents = new Map<string, SuspendedIntentEntry>();
  private readonly quietAgentProbe: QuietAgentProbe;
  /** Last sweep's quiet agent pids; trusted only while fresh (see `QUIET_SCAN_MAX_AGE_MS`). */
  private quietScan: { at: number; pids: ReadonlySet<number> } | null = null;
  private readonly clock: Clock;
  private readonly lifecycle: ConversationSessionLifecycle;
  private readonly listProjector: SessionsListProjector;
  private readonly materializer: SessionMaterializer;

  constructor(
    private readonly deps: AcpRuntimeDeps & { logger: Logger },
    private readonly connections: AcpConnectionSource,
    private readonly terminals: AgentTerminalManager,
    private readonly ports: { fs: FsPort; terminals: TerminalPort }
  ) {
    this.clock = deps.clock ?? systemClock;
    this.quietAgentProbe = deps.lifecycle?.quietAgentProbe ?? createLocalQuietAgentProbe();
    this.router = new SessionRouter(
      {
        onSessionUpdate: (conversationId, connection, params, event) =>
          this.handleSessionUpdate(conversationId, connection, params, event),
        onPermissionRequest: (conversationId, connection, params) =>
          this.handlePermissionRequest(conversationId, connection, params),
        onCreateElicitation: (conversationId, connection, params) =>
          this.handleCreateElicitation(conversationId, connection, params),
        onCreateTerminal: (conversationId, connection, params) =>
          this.handleCreateTerminal(conversationId, connection, params),
      },
      deps.logger
    );
    this.listProjector = new SessionsListProjector(
      this.sessionsList,
      this.clock,
      (conversationId) => this.lifecycle.activity(conversationId)
    );
    this.materializer = new SessionMaterializer(deps, connections, {
      isCurrent: (entry, epoch) => entry.isEpochCurrent(epoch),
      onRecordCreated: (record, scope) => {
        record.conversation.attachProvisional(record);
        scope.add(() => this.teardownRecord(record));
      },
      onRecordChanged: (record) => record.conversation.syncRecord(record),
      onRecordClosed: (record) => {
        if (!record.conversation.isCurrentRecord(record)) return;
        void this.stop(record.input.conversationId, 'process-exited');
      },
      discardRecord: (record) => {
        record.conversation.discardProvisional(record);
        this.discardReplacedRecord(record);
      },
      registerRoute: (processOwner, acpSessionId, conversationId) =>
        this.router.register(processOwner, acpSessionId, conversationId),
      beginLoad: (processOwner, acpSessionId, conversationId) =>
        this.router.beginLoad(processOwner, acpSessionId, conversationId),
      onPromptDispatched: (record) => record.conversation.markPromptDispatched(),
    });
    this.lifecycle = createSessionLifecycle({
      name: 'SessionManager',
      logger: deps.logger,
      clock: this.clock,
      idlePolicy: deps.lifecycle?.session,
      sweepIntervalMs: deps.lifecycle?.sweepIntervalMs,
      beforeSweep: () => this.scanQuietAgents(),
      entries: () => this.runningConversationIds(),
      snapshot: (conversationId) => this.lifecycleSnapshot(conversationId),
      syncListEntry: (conversationId, activity) =>
        this.syncSessionActivity(conversationId, activity),
      deactivate: async (conversationId, cause) => {
        await this.stop(conversationId, cause);
      },
      evictSteps: [
        {
          name: 'activation',
          run: async (key) => {
            await this.retained.get(key)?.stopActivation();
          },
        },
      ],
      conversation: {
        intents: deps.intents,
        reports: deps.conversationReports,
        activePayload: (conversationId) => this.activeIntentPayload(conversationId),
      },
    });
  }

  async attach(withConsent: AcpStartInput): Promise<Result<void, AcpStartError>> {
    // The consent is a one-shot request, never part of the durable descriptor.
    const { replaceUnloadableSession, ...input } = withConsent;
    await this.retained.get(input.conversationId)?.waitForEviction();
    const existing = this.getOrRestoreHandle(input.conversationId);
    const entry =
      existing ??
      this.createHandle(input, {
        suspended: true,
        consumed: input.sessionId !== null,
        everMaterialized: input.sessionId !== null,
      });
    if (existing) entry.refreshDescriptor(input);
    if (replaceUnloadableSession) entry.consentToReplaceSession();
    else entry.clearReplaceConsent();
    entry.saveIntent();
    return ok();
  }

  async ensureActivation(conversationId: string): Promise<Result<AcpActivation, AcpStartError>> {
    const entry = this.retained.get(conversationId);
    if (!entry) return acpErr.invalidState(`ACP conversation '${conversationId}' is not attached`);
    await entry.waitForEviction();
    try {
      return await this.activateEntry(entry, false);
    } finally {
      // Consent answers one failed open; it never waits for a later, unrelated activation.
      entry.clearReplaceConsent();
    }
  }

  async launch(input: AcpStartInput): Promise<Result<AcpActivation, AcpStartError>> {
    await this.retained.get(input.conversationId)?.waitForEviction();
    const existing = this.retained.get(input.conversationId);
    const restored = existing ? null : this.getOrRestoreHandle(input.conversationId);
    const entry =
      existing ??
      restored ??
      this.createHandle(input, {
        suspended: false,
        everMaterialized: input.sessionId !== null,
      });
    if (restored) entry.refreshDescriptor(input);
    if (entry.descriptor.sessionId) entry.saveIntent();
    this.lifecycle.recordInput(input.conversationId);

    return this.activateEntry(entry, !existing);
  }

  private async activateEntry(
    entry: ConversationHandle,
    removeOnInitialFailure: boolean
  ): Promise<Result<AcpActivation, AcpStartError>> {
    const started = await entry.ensure();
    if (!started.success) {
      if (started.error.type === 'conversation_not_found') {
        return acpErr.invalidState('ACP conversation was deleted while starting');
      }
      if (removeOnInitialFailure && !entry.everMaterialized && entry.state !== 'killed') {
        entry.kill(started.error);
        await entry.forceRemove(started.error);
        this.removeHandle(entry);
        await this.evict(entry.conversationId, { intent: 'keep' });
      } else if (entry.state !== 'killed') {
        entry.suspend();
      }
      return err(started.error);
    }

    entry.saveIntent();
    const clearedValues = currentClearedConfiguration(entry, started.data);
    const resolvedConfiguration = currentResolvedConfiguration(entry, started.data);
    return ok({
      sessionId: started.data.cell.acpSessionId,
      ...(clearedValues && {
        clearedConfiguration: Object.keys(clearedValues) as ClearedConfigurationKey[],
        clearedValues,
      }),
      ...(resolvedConfiguration && { resolvedConfiguration }),
    });
  }

  private async startActivation(
    entry: ConversationHandle,
    scope: Scope
  ): Promise<Result<SessionRecord, ActivationStartError>> {
    const closed = await entry.waitForProviderClose();
    if (!closed.success) return closed;
    const materialization = entry.beginMaterialization();
    if (!materialization) return acpErr.conversationNotFound(entry.conversationId);
    const input = entry.materializationInput();

    const materialized = await this.materializer.materialize(
      entry,
      input,
      materialization.epoch,
      scope,
      materialization.signal
    );
    if (!materialized.success) return materialized;

    const { record } = materialized.data;
    entry.markMaterialized(record, materialized.data.initialQueueConsumed);
    return ok(record);
  }

  sendPrompt(
    input: SendPromptInput
  ): Promise<Result<{ queued: boolean; steered?: boolean }, AcpSendPromptError>> {
    const key = JSON.stringify([input.conversationId, input.promptId]);
    const existing = this.promptReceipts.get(key);
    if (existing) return existing;
    const receipt = new Promise<Result<{ queued: boolean; steered?: boolean }, AcpSendPromptError>>(
      (resolve, reject) => {
        void this.runPrompt(input, (accepted) => resolve(ok(accepted))).then(
          (result) => {
            if (result.success) resolve(result);
            else {
              const error = result.error;
              resolve(err(isAcpWakeFailure(error) ? error.error : error));
            }
          },
          (error: unknown) => {
            this.deps.logger.error('ACP prompt execution failed', {
              conversationId: input.conversationId,
              error,
            });
            reject(error);
          }
        );
      }
    );
    this.promptReceipts.set(key, receipt);
    const forget = () => {
      if (this.promptReceipts.get(key) === receipt) this.promptReceipts.delete(key);
    };
    void receipt.then((result) => {
      if (!result.success) {
        forget();
        return;
      }
      this.settledPromptReceipts.add(key);
      if (this.settledPromptReceipts.size > 4_096) {
        const oldest = this.settledPromptReceipts.values().next().value!;
        this.settledPromptReceipts.delete(oldest);
        this.promptReceipts.delete(oldest);
      }
    }, forget);
    return receipt;
  }

  private async runPrompt(
    input: SendPromptInput,
    onAccepted: (result: { queued: boolean; steered?: boolean }) => void
  ): Promise<Result<{ queued: boolean; steered?: boolean }, AcpSendPromptError | AcpWakeFailure>> {
    const entry = this.retained.get(input.conversationId);
    if (!entry || entry.deleted) return acpErr.conversationNotFound(input.conversationId);
    await entry.waitForEviction();
    if (!entry.isCurrent()) return acpErr.conversationNotFound(input.conversationId);

    const acquired = await entry.acquire();
    if (!acquired.success) return this.mapWakeError(acquired.error);
    const lease = acquired.data;
    try {
      const { cell } = lease.value;
      if (cell.sessionState.queuedPrompts.some((prompt) => prompt.id === input.promptId)) {
        return ok({ queued: true });
      }
      const hasPrompt = (turn: TranscriptTurn) =>
        turn.items.some((item) => item.kind === 'message' && item.promptId === input.promptId);
      if (
        cell.transcript.history.some(hasPrompt) ||
        (cell.transcript.activeTurn && hasPrompt(cell.transcript.activeTurn))
      ) {
        return ok({ queued: false });
      }
      let acceptance;
      if (
        !input.prompt.text.trim() &&
        !input.prompt.hiddenContext?.trim() &&
        !input.prompt.attachments?.length
      )
        return acpErr.invalidState('A prompt needs text or an attachment');
      try {
        acceptance = {
          id: input.promptId,
          onAccepted,
          resolvedAttachments: await Promise.all(
            (input.prompt.attachments ?? []).map((attachment) =>
              this.deps.resolveAttachment(input.conversationId, attachment)
            )
          ),
        };
      } catch (error) {
        return acpErr.promptFailed(toSerializedError(error));
      }
      if (!entry.isCurrent()) return acpErr.conversationNotFound(input.conversationId);
      this.lifecycle.recordInput(input.conversationId);
      if (input.placement === 'steer') {
        const steered = await lease.value.cell.steer(input.prompt, acceptance);
        if (steered) {
          onAccepted({ queued: false, steered: true });
          return ok({ queued: false, steered: true });
        }
        // Clear any steering refusal state from the attempt above.
        lease.value.cell.takeSteerQueueRequest();
        const reason = lease.value.cell.takeSteerQueueReason();
        const state = lease.value.cell.sessionState;
        const isBusy =
          state.lifecycle === 'working' ||
          state.lifecycle === 'cancelling' ||
          state.isGenerating ||
          state.agentTurnActive ||
          state.backgroundAgentCount > 0;
        if (isBusy) {
          // Live steering was unsupported or refused: cancel the active turn and send immediately
          // so the user's message is never held in a queue.
          const ready = await lease.value.cell.cancelAndWaitForPromptReady(15_000);
          if (!ready) {
            if (lease.value.cell.sessionState.lifecycle === 'closed') {
              return acpErr.invalidState("Cannot send a prompt while session is 'closed'");
            }
            const queued = lease.value.cell.queuePrompt(
              input.prompt,
              input.promptId,
              reason ? { priority: 'front', reason } : { priority: 'front' }
            );
            if (!queued.success) return queued;
            onAccepted({ queued: true });
            return ok({ queued: true });
          }
        }
      }
      if (input.placement === 'queue') {
        const state = lease.value.cell.sessionState;
        if (state.lifecycle !== 'ready' || state.isGenerating || state.queuedPrompts.length > 0) {
          const queued = lease.value.cell.queuePrompt(input.prompt, input.promptId);
          if (!queued.success) return queued;
          onAccepted({ queued: true });
          return ok({ queued: true });
        }
      }
      return await lease.value.cell.prompt(input.prompt, acceptance);
    } finally {
      await lease.release();
    }
  }

  editQueuedPrompt(
    conversationId: string,
    id: string,
    input: SendPromptInput['prompt']
  ): Result<void, AcpEditQueuedPromptError> {
    const retained = this.retained.get(conversationId);
    if (!retained && !this.suspendedIntents.has(conversationId)) {
      return acpErr.conversationNotFound(conversationId);
    }
    const record = this.readyRecord(conversationId);
    return record ? record.cell.editQueuedPrompt(id, input) : ok();
  }

  removeQueuedPrompt(conversationId: string, id: string): Result<void, AcpDeleteQueuedPromptError> {
    const retained = this.retained.get(conversationId);
    if (!retained && !this.suspendedIntents.has(conversationId)) {
      return acpErr.conversationNotFound(conversationId);
    }
    const record = this.readyRecord(conversationId);
    return record ? record.cell.removeQueuedPrompt(id) : ok();
  }

  reorderQueue(
    conversationId: string,
    ids: readonly string[]
  ): Result<void, AcpChangeQueuePromptOrderError> {
    const retained = this.retained.get(conversationId);
    if (!retained && !this.suspendedIntents.has(conversationId)) {
      return acpErr.conversationNotFound(conversationId);
    }
    const record = this.readyRecord(conversationId);
    return record ? record.cell.reorderQueue(ids) : ok();
  }

  async cancel(conversationId: string): Promise<Result<void, AcpCancelTurnError>> {
    const record = this.readyRecord(conversationId);
    return record ? record.cell.cancel() : ok();
  }

  async stop(conversationId: string, cause = 'user'): Promise<Result<void, never>> {
    await this.evict(conversationId, { cause, intent: 'suspend' });
    const entry = this.retained.get(conversationId);
    entry?.suspend();
    return ok();
  }

  async kill(conversationId: string): Promise<Result<void, AcpTerminateError>> {
    const entry = this.retained.get(conversationId);
    if (entry) {
      this.removeSuspendedIntentEntry(conversationId);
      const materializingRecord =
        entry.state === 'materializing' ? entry.currentRecord() : undefined;
      entry.kill();
      if (materializingRecord) await entry.interrupt(materializingRecord);
      await entry.waitForEviction();
      await entry.runEviction(() =>
        this.lifecycle.evict(conversationId, { cause: 'user', intent: 'remove' })
      );
      await entry.forceRemove('conversation killed');
      this.removeHandle(entry);
      return ok();
    }

    const indexed = this.suspendedIntents.get(conversationId);
    await this.lifecycle.evict(conversationId, {
      cause: 'user',
      intent: indexed ? 'keep' : 'remove',
    });
    if (indexed) {
      try {
        const removed = await this.deps.intents.remove(conversationId);
        if (!removed.success) {
          this.deps.logger.warn('SessionManager: failed to remove suspended session intent', {
            conversationId,
            error: removed.error,
          });
          return acpErr.intentPersistenceFailed(conversationId, {
            name: 'SessionIntentError',
            message: removed.error.message,
          });
        }
      } catch (error) {
        this.deps.logger.warn('SessionManager: failed to remove suspended session intent', {
          conversationId,
          error: String(error),
        });
        return acpErr.intentPersistenceFailed(conversationId, toSerializedError(error));
      }
    }
    if (indexed && this.suspendedIntents.get(conversationId) === indexed) {
      this.suspendedIntents.delete(conversationId);
      this.listProjector.removeSuspendedIntent(conversationId);
    }
    return ok();
  }

  resolvePermission(
    conversationId: string,
    requestId: string,
    optionId: string
  ): Result<void, AcpResolvePermissionError> {
    const retained = this.retained.get(conversationId);
    if (!retained && !this.suspendedIntents.has(conversationId)) {
      return acpErr.conversationNotFound(conversationId);
    }
    const record = this.readyRecord(conversationId);
    return record ? record.cell.resolvePermission(requestId, optionId) : ok();
  }

  resolveElicitation(
    conversationId: string,
    requestId: string,
    action: AcpElicitationAction,
    content?: AcpElicitationContent
  ): Result<void, AcpResolvePermissionError> {
    const retained = this.retained.get(conversationId);
    if (!retained && !this.suspendedIntents.has(conversationId)) {
      return acpErr.conversationNotFound(conversationId);
    }
    const record = this.readyRecord(conversationId);
    return record ? record.cell.resolveElicitation(requestId, action, content) : ok();
  }

  async setMode(
    conversationId: string,
    modeId: string
  ): Promise<Result<void, AcpSetOptionError | AcpWakeFailure>> {
    const entry = this.retained.get(conversationId);
    if (!entry) return acpErr.conversationNotFound(conversationId);
    await entry.waitForEviction();
    if (!entry.isCurrent()) return acpErr.conversationNotFound(conversationId);
    if (entry.state !== 'active') {
      entry.updateMode(modeId);
      entry.saveIntent();
      return ok();
    }
    const result = await entry.use((record) => record.cell.setMode(modeId));
    if (!result.success) {
      if (isUnambiguousStartError(result.error)) return this.mapWakeError(result.error);
      return result as Result<void, AcpSetOptionError>;
    }
    if (!entry.isCurrent()) return acpErr.conversationNotFound(conversationId);
    entry.updateMode(modeId);
    return ok();
  }

  async setConfigOption(
    conversationId: string,
    dimension: ConfigDimension,
    value: string
  ): Promise<Result<void, AcpSetOptionError | AcpWakeFailure>> {
    const entry = this.retained.get(conversationId);
    if (!entry) return acpErr.conversationNotFound(conversationId);
    await entry.waitForEviction();
    if (!entry.isCurrent()) return acpErr.conversationNotFound(conversationId);
    if (entry.state !== 'active') {
      entry.updateConfig(dimension, value);
      entry.saveIntent();
      return ok();
    }
    const result = await entry.use((record) => record.cell.setConfigOption(dimension, value));
    if (!result.success) {
      if (isUnambiguousStartError(result.error)) return this.mapWakeError(result.error);
      return result as Result<void, AcpSetOptionError>;
    }
    if (!entry.isCurrent()) return acpErr.conversationNotFound(conversationId);
    entry.updateConfig(dimension, value);
    return ok();
  }

  exportParsedTranscript(conversationId: string): Result<string, AcpExportTranscriptError> {
    const record = this.readyRecord(conversationId);
    return record
      ? ok(record.cell.exportParsedTranscript())
      : acpErr.conversationNotFound(conversationId);
  }

  exportRawAcpLog(conversationId: string): Result<string, AcpExportRawLogError> {
    const record = this.readyRecord(conversationId);
    return record ? ok(record.cell.exportRawLog()) : acpErr.conversationNotFound(conversationId);
  }

  getHistory(conversationId: string, before?: number, limit = 50): HistoryPage {
    if (
      (this.retained.has(conversationId) || this.suspendedIntents.has(conversationId)) &&
      !this.readyRecord(conversationId)
    ) {
      return { turns: [], nextCursor: null, unavailable: true };
    }
    const turns = this.getChatHistory(conversationId).committed;
    const filtered = before === undefined ? turns : turns.filter((turn) => turn.seq < before);
    const page = [...filtered].sort((a, b) => b.seq - a.seq).slice(0, limit);
    const nextCursor = page.length === limit ? page.at(-1)!.seq : null;
    return {
      turns: page.reverse(),
      nextCursor,
      position: this.readyRecord(conversationId)?.cell.transcript.position,
      coverage: { fromSeq: nextCursor, beforeSeq: before ?? null },
    };
  }

  getSessionState(conversationId: string): SessionState {
    return (
      this.retained.get(conversationId)?.sessionState() ??
      (this.suspendedIntents.has(conversationId) ? suspendedSessionState : closedSessionState)
    );
  }

  getTerminals(conversationId: string): TerminalState[] {
    return this.terminals.listByConversation(conversationId);
  }

  getLiveModels(conversationId: string): SessionLiveModels | null {
    return this.retained.get(conversationId)?.projection ?? null;
  }

  syncTerminals(conversationId: string): void {
    const record = this.recordForCallbacks(conversationId);
    if (record) record.conversation.syncRecord(record);
  }

  killAllTerminals(): Promise<void> {
    return this.terminals.killAll();
  }

  private handleSessionUpdate(
    conversationId: string,
    connection: AcpConnectionContext,
    params: SessionNotification,
    event: NormalizedEvent
  ): void {
    const record = this.recordForCallbacks(conversationId);
    if (!record) return;
    this.lifecycle.recordOutput(conversationId);
    if (record.cell.acpSessionId !== params.sessionId) {
      record.cell.setAcpSessionId(params.sessionId);
      this.router.register(
        routeOwnerId(connection.key, connection.generation),
        params.sessionId,
        conversationId
      );
      if (record.conversation.state === 'active') {
        record.conversation.updateProviderSessionId(params.sessionId);
        this.lifecycle.providerSessionId(conversationId, {
          conversationId,
          providerSessionId: params.sessionId,
        });
      }
    }
    record.cell.recordRaw({
      kind: 'session_update',
      sessionId: params.sessionId,
      update: params.update,
    });
    this.applyRawMeta(record.cell, params.update);
    record.cell.push(event);
    record.conversation.syncRecord(record);
  }

  private handlePermissionRequest(
    conversationId: string,
    _connection: AcpConnectionContext,
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    const record = this.recordForCallbacks(conversationId);
    if (!record) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    this.lifecycle.recordOutput(conversationId);
    const response = record.cell.requestPermission(params);
    record.conversation.syncRecord(record);
    return response;
  }

  private handleCreateElicitation(
    conversationId: string,
    _connection: AcpConnectionContext,
    params: CreateElicitationRequest
  ): Promise<CreateElicitationResponse> {
    const record = this.recordForCallbacks(conversationId);
    if (!record) return Promise.resolve({ action: 'cancel' });
    this.lifecycle.recordOutput(conversationId);
    const response = record.cell.createElicitation(params);
    record.conversation.syncRecord(record);
    return response;
  }

  private handleCreateTerminal(
    conversationId: string,
    connection: AcpConnectionContext,
    params: CreateTerminalRequest
  ): Promise<CreateTerminalResponse> {
    const cwd = this.recordForCallbacks(conversationId)?.input.cwd ?? connection.cwd;
    return this.ports.terminals.createTerminal(
      conversationId,
      cwd,
      connection.env,
      params,
      connection.terminalCommand?.(params)
    );
  }

  onProcessClosed(processKey: string, processGeneration: number, exitCode: number | null): void {
    this.router.invalidate(routeOwnerId(processKey, processGeneration));
    const records = new Set(
      [...this.retained.values()]
        .map((entry) => entry.currentRecord())
        .filter((record): record is SessionRecord => record !== undefined)
    );
    for (const record of records) {
      if (
        record.processKey !== processKey ||
        record.processGeneration !== processGeneration ||
        record.disposed
      ) {
        continue;
      }
      record.connectionLeaseState.release = false;
      record.cell.processClosed(exitCode);
      void this.stop(record.input.conversationId, 'process-exited');
    }
  }

  async dispose(): Promise<void> {
    this.lifecycle.dispose();
    const entries = [...this.retained.values()];
    await Promise.all(entries.map((entry) => entry.dispose()));
    for (const entry of entries) this.removeHandle(entry);
    this.suspendedIntents.clear();
    await Promise.all([this.sessionHost.dispose(), this.sessionsHost.dispose()]);
  }

  async reconcile(): Promise<void> {
    const listed = await this.deps.intents.list();
    if (listed.success) {
      const suspended = new Map<string, SuspendedIntentEntry>();
      for (const intent of listed.data) {
        if (this.retained.has(intent.conversationId)) continue;
        const indexed = this.parseIntent(intent);
        if (!indexed) continue;
        suspended.set(intent.conversationId, indexed);
        await this.sanitizeIntent(intent, indexed);
      }
      this.suspendedIntents.clear();
      for (const [conversationId, entry] of suspended) {
        this.suspendedIntents.set(conversationId, entry);
      }
      this.listProjector.replaceSuspendedIntents(
        [...this.suspendedIntents.values()].map((entry) => entry.summary)
      );
    } else {
      this.deps.logger.warn('SessionManager: failed to restore suspended session intents', {
        error: listed.error,
      });
    }
  }

  /** Deterministic lifecycle sweep seam used by runtime tests. */
  sweepNow(): Promise<void> {
    return this.lifecycle.sweepNow();
  }

  /** Snapshot-style inspection seam for lifecycle ownership and leak assertions. */
  inspect(): SessionManagerInspection {
    const retained = [...this.retained.keys()];
    const indexedSuspended = [...this.suspendedIntents.keys()];
    const running: string[] = [];
    const materializing: string[] = [];
    const pendingEvictions: string[] = [];
    for (const [conversationId, entry] of this.retained) {
      if (entry.hasActivation()) running.push(conversationId);
      if (entry.state === 'materializing') materializing.push(conversationId);
      if (entry.pendingEviction()) pendingEvictions.push(conversationId);
    }
    return { retained, indexedSuspended, running, materializing, pendingEvictions };
  }

  private evict(conversationId: string, options: EvictOptions): Promise<void> {
    const entry = this.retained.get(conversationId);
    return entry
      ? entry.runEviction(() => this.lifecycle.evict(conversationId, options))
      : this.lifecycle.evict(conversationId, options);
  }

  private syncSessionActivity(conversationId: string, activity: ActivityFields): void {
    this.listProjector.syncActivity(conversationId, activity);
  }

  private lifecycleSnapshot(conversationId: string): SessionSnapshotJudgment | null {
    const record = this.readyRecord(conversationId);
    if (!record) return null;
    const state = record.cell.sessionState;
    const busy =
      state.isGenerating ||
      state.pendingPermissions.length > 0 ||
      state.queuedPrompts.length > 0 ||
      state.backgroundAgentCount > 0;
    return { running: true, busy, quiet: !busy && this.isQuiet(record) };
  }

  /**
   * A session may take the short idle window only when nothing would die with its agent process:
   * the last sweep saw no shell under it and the agent has no pending self-work.
   */
  private isQuiet(record: SessionRecord): boolean {
    const scan = this.quietScan;
    if (record.agentPid === undefined || !scan) return false;
    const now = this.clock.now();
    if (now - scan.at > QUIET_SCAN_MAX_AGE_MS) return false;
    return scan.pids.has(record.agentPid) && !record.cell.hasPendingSelfWork(now);
  }

  private async scanQuietAgents(): Promise<void> {
    const pids: number[] = [];
    for (const conversationId of this.runningConversationIds()) {
      const pid = this.readyRecord(conversationId)?.agentPid;
      if (pid !== undefined) pids.push(pid);
    }
    if (pids.length === 0) {
      this.quietScan = null;
      return;
    }
    const at = this.clock.now();
    try {
      const quiet = await this.quietAgentProbe(pids);
      this.quietScan = quiet ? { at, pids: quiet } : null;
    } catch (error) {
      this.quietScan = null;
      this.deps.logger.debug('SessionManager: quiet agent probe failed', { error: String(error) });
    }
  }

  private createHandle(
    input: AcpStartInput,
    options: {
      suspended: boolean;
      configOverrides?: ConfigOverrides;
      consumed?: boolean;
      everMaterialized?: boolean;
      retained?: RetainedPresentation;
    } = { suspended: false }
  ): ConversationHandle {
    const projection = this.sessionHost.models(input.conversationId);
    const releaseProjection = this.sessionHost.models.retain(input.conversationId);
    const entry = new ConversationHandle(
      {
        projection,
        releaseProjection,
        listProjector: this.listProjector,
        terminals: this.terminals,
        saveIntent: () => this.lifecycle.saveIntent(input.conversationId),
        materialize: (scope) => this.startActivation(entry, scope),
        interruptRecord: (record) => this.interruptRecord(record),
        onActivated: (record) => {
          this.lifecycle.started(input.conversationId, {
            conversationId: input.conversationId,
            providerSessionId: record.cell.acpSessionId,
            resumeOutcome: record.resumeOutcome,
          });
        },
        activationDrainTimeoutMs:
          this.deps.lifecycle?.activationDrainTimeoutMs ?? DEFAULT_ACTIVATION_DRAIN_TIMEOUT_MS,
        onLeaseDrainTimeout: ({ leaseCount, timeoutMs }) => {
          this.deps.logger.warn('SessionManager: activation lease drain timed out', {
            conversationId: input.conversationId,
            leakedLeases: leaseCount,
            timeoutMs,
          });
        },
        onActivationObserverError: (error) => {
          this.deps.logger.warn('SessionManager: activation state observer failed', {
            conversationId: input.conversationId,
            error: String(error),
          });
        },
        now: () => this.clock.now(),
        clock: this.clock,
        isConnectionCurrent: (record) => {
          const connection = this.connections.peek({
            providerId: record.input.providerId,
            cwd: record.input.cwd,
            env: record.input.env,
          });
          return connection?.generation === record.processGeneration;
        },
      },
      input,
      options.configOverrides ??
        ({
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.collaborationMode ? { collaborationMode: input.collaborationMode } : {}),
        } satisfies ConfigOverrides),
      options.consumed ?? false,
      options.everMaterialized ?? (options.suspended || input.sessionId !== null),
      options.retained
    );
    this.retained.set(input.conversationId, entry);
    if (options.suspended) entry.initializeSuspended();
    this.removeSuspendedIntentEntry(input.conversationId);
    return entry;
  }

  private parseIntent(intent: SessionIntent): SuspendedIntentEntry | null {
    const parsedV1 = persistedIntentV1Schema.safeParse(intent.payload);
    let descriptor: AcpStartInput;
    let configOverrides: ConfigOverrides;
    let retained: RetainedPresentation;
    let unpromptedSessionId: string | null = null;
    if (parsedV1.success) {
      const configured = parsedV1.data.configured;
      descriptor = {
        conversationId: intent.conversationId,
        providerId: parsedV1.data.providerId,
        cwd: parsedV1.data.cwd,
        sessionId: intent.sessionId ?? parsedV1.data.sessionId,
        model: configured.model,
        modeId: configured.modeId,
        effort: configured.effort,
        collaborationMode: configured.collaborationMode ?? null,
      };
      configOverrides = configuredOverrides(configured);
      retained = stripPersistedPresentation({ ...parsedV1.data.presentation, configured });
      // The proof only covers the session it was recorded for.
      if (parsedV1.data.unpromptedSessionId === descriptor.sessionId) {
        unpromptedSessionId = parsedV1.data.unpromptedSessionId ?? null;
      }
    } else {
      const parsedLegacy = legacyRetainedIntentSchema.safeParse(intent.payload);
      if (!parsedLegacy.success) return null;
      const { configOverrides: legacyOverrides, ...legacy } = parsedLegacy.data;
      const configured = {
        model: legacyOverrides?.model ?? legacy.model ?? null,
        modeId: legacy.modeId ?? null,
        effort: legacyOverrides?.effort ?? legacy.effort ?? null,
        collaborationMode: legacyOverrides?.collaborationMode ?? legacy.collaborationMode ?? null,
      };
      descriptor = {
        conversationId: intent.conversationId,
        providerId: legacy.providerId,
        cwd: legacy.cwd,
        sessionId: intent.sessionId ?? legacy.sessionId,
        model: configured.model,
        modeId: configured.modeId,
        effort: configured.effort,
        collaborationMode: configured.collaborationMode,
      };
      configOverrides = configuredOverrides(configured);
      retained = emptyRetainedPresentation(configured);
    }
    return {
      descriptor,
      configOverrides,
      retained,
      unpromptedSessionId,
      summary: {
        conversationId: intent.conversationId,
        providerId: descriptor.providerId,
        cwd: descriptor.cwd,
        updatedAt: intent.updatedAt,
      },
    };
  }

  private getOrRestoreHandle(conversationId: string): ConversationHandle | null {
    const existing = this.retained.get(conversationId);
    if (existing) return existing;
    const indexed = this.suspendedIntents.get(conversationId);
    if (!indexed) return null;
    const entry = this.createHandle(indexed.descriptor, {
      suspended: true,
      configOverrides: indexed.configOverrides,
      consumed: true,
      everMaterialized: indexed.descriptor.sessionId !== null,
      retained: indexed.retained,
    });
    entry.restoreUnpromptedSessionId(indexed.unpromptedSessionId);
    return entry;
  }

  private removeSuspendedIntentEntry(conversationId: string): void {
    if (!this.suspendedIntents.delete(conversationId)) return;
    this.listProjector.removeSuspendedIntent(conversationId);
  }

  private activeIntentPayload(conversationId: string) {
    const intent = this.retained.get(conversationId)?.intentPayload();
    if (!intent) return null;
    const payload = intent.payload as { presentation?: RetainedPresentation } | null | undefined;
    if (!payload?.presentation?.lastKnownCapabilities?.availableCommands?.length) {
      return intent;
    }
    return {
      ...intent,
      payload: {
        ...payload,
        presentation: stripPersistedPresentation(payload.presentation),
      } as unknown as Serializable,
    };
  }

  private async sanitizeIntent(
    intent: SessionIntent,
    indexed: SuspendedIntentEntry
  ): Promise<void> {
    const payload = persistedIntentPayload(
      indexed.descriptor,
      indexed.retained,
      indexed.unpromptedSessionId
    );
    if (
      intent.status === 'suspended' &&
      JSON.stringify(intent.payload) === JSON.stringify(payload)
    ) {
      return;
    }
    try {
      const saved = await this.deps.intents.saveActive({
        conversationId: intent.conversationId,
        payload,
        sessionId: indexed.descriptor.sessionId,
      });
      if (!saved.success) throw new Error(saved.error.message);
      const suspended = await this.deps.intents.markSuspended(
        intent.conversationId,
        intent.suspendedCause ?? 'worker-restart'
      );
      if (!suspended.success) throw new Error(suspended.error.message);
    } catch (error) {
      this.deps.logger.warn('SessionManager: failed to sanitize persisted ACP intent', {
        conversationId: intent.conversationId,
        error: String(error),
      });
    }
  }

  private readyRecord(conversationId: string): SessionRecord | undefined {
    return this.retained.get(conversationId)?.readyRecord();
  }

  private getChatHistory(conversationId: string): AcpChatHistory {
    return this.readyRecord(conversationId)?.cell.history() ?? { committed: [], active: null };
  }

  private recordForCallbacks(conversationId: string): SessionRecord | undefined {
    return this.retained.get(conversationId)?.currentRecord();
  }

  private *runningConversationIds(): IterableIterator<string> {
    for (const [conversationId, entry] of this.retained) {
      if (entry.hasActivation()) yield conversationId;
    }
  }

  private removeHandle(entry: ConversationHandle): void {
    if (!entry.deleted && !entry.disposed) {
      throw new Error('SessionManager: conversation handle removed before kill or disposal');
    }
    if (this.retained.get(entry.conversationId) === entry) {
      this.retained.delete(entry.conversationId);
    }
  }

  private async interruptRecord(record: SessionRecord): Promise<void> {
    void record.cell
      .cancel()
      .then((result) => {
        if (result.success) return;
        this.deps.logger.warn('SessionManager: failed to cancel session during teardown', {
          conversationId: record.input.conversationId,
          error: result.error,
        });
      })
      .catch((error) => {
        this.deps.logger.warn('SessionManager: failed to cancel session during teardown', {
          conversationId: record.input.conversationId,
          error: String(error),
        });
      });
    try {
      await record.cell.closeSession();
    } catch (error) {
      this.deps.logger.warn('SessionManager: failed to close provider session during teardown', {
        conversationId: record.input.conversationId,
        error: String(error),
      });
      throw error;
    }
  }

  private async teardownRecord(record: SessionRecord): Promise<void> {
    if (record.disposed) return;
    record.disposed = true;
    record.cell.dispose();
    record.machineStateBinding.dispose();
    this.router.unregister(
      routeOwnerId(record.processKey, record.processGeneration),
      record.input.conversationId
    );
    record.conversation.clearRecord(record);
    await this.terminals.disposeConversation(record.input.conversationId);
  }

  private discardReplacedRecord(record: SessionRecord): void {
    void this.teardownRecord(record);
  }

  private mapWakeError<E>(error: ActivationStartError): Result<never, E | AcpWakeFailure> {
    if (error.type === 'conversation_not_found') return err(error) as Result<never, E>;
    return err({ kind: 'wake-failed', error });
  }

  private applyRawMeta(cell: SessionCell, update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'current_mode_update':
        cell.applySessionMeta({
          modes: {
            currentModeId: update.currentModeId,
            availableModes: cell.config.modeOptions?.available ?? [],
          },
        });
        break;
      case 'config_option_update':
        cell.applySessionMeta({ configOptions: update.configOptions });
        break;
      default:
        break;
    }
  }
}

function configuredOverrides(configured: RetainedPresentation['configured']): ConfigOverrides {
  return {
    ...(configured.model ? { model: configured.model } : {}),
    ...(configured.effort ? { effort: configured.effort } : {}),
    ...(configured.collaborationMode ? { collaborationMode: configured.collaborationMode } : {}),
  };
}

/**
 * Cleared selections the conversation still leaves unset. The record keeps its clearings for the
 * whole activation, but once the user chooses a new value a later activation report (for example
 * when the conversation is reopened) must not ask the host to clear that choice again.
 */
function currentClearedConfiguration(
  entry: ConversationHandle,
  record: SessionRecord
): ClearedConfigurationValues | undefined {
  const current: ClearedConfigurationValues = {};
  for (const [key, value] of Object.entries(record.clearedConfiguration) as Array<
    [ClearedConfigurationKey, string]
  >) {
    const desired = key === 'modeId' ? entry.descriptor.modeId : entry.configOverrides[key];
    if (!desired) current[key] = value;
  }
  return Object.keys(current).length > 0 ? current : undefined;
}

/**
 * Resolved selections that are still the conversation's desired configuration. A selection the
 * user changed after materialization must not be overwritten by a later activation report.
 */
function currentResolvedConfiguration(
  entry: ConversationHandle,
  record: SessionRecord
): ConfigOverrides | undefined {
  const current: ConfigOverrides = {};
  for (const [key, value] of Object.entries(record.resolvedConfiguration) as Array<
    [ConfigDimension, string]
  >) {
    if (entry.configOverrides[key] === value) current[key] = value;
  }
  return Object.keys(current).length > 0 ? current : undefined;
}

function stripPersistedPresentation(retained: RetainedPresentation): RetainedPresentation {
  if (retained.lastKnownCapabilities.availableCommands.length === 0) return retained;
  return {
    ...retained,
    lastKnownCapabilities: {
      ...retained.lastKnownCapabilities,
      availableCommands: [],
    },
  };
}

function persistedIntentPayload(
  descriptor: AcpStartInput,
  retained: RetainedPresentation,
  unpromptedSessionId: string | null
): Serializable {
  const presentation = stripPersistedPresentation(retained);
  return {
    version: '1',
    conversationId: descriptor.conversationId,
    providerId: descriptor.providerId,
    cwd: descriptor.cwd,
    sessionId: descriptor.sessionId,
    ...(unpromptedSessionId !== null && { unpromptedSessionId }),
    configured: presentation.configured,
    presentation,
  } as unknown as Serializable;
}

function isUnambiguousStartError(error: unknown): error is ActivationStartError {
  if (typeof error !== 'object' || error === null || !('type' in error)) return false;
  return ACP_UNAMBIGUOUS_START_ERROR_TYPES.includes(
    String(error.type) as (typeof ACP_UNAMBIGUOUS_START_ERROR_TYPES)[number]
  );
}
