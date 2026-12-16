import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionModeState,
  SetSessionConfigOptionRequest,
  SetSessionModeRequest,
} from '@agentclientprotocol/sdk';
import type { Result } from '@orkestra/shared';
import { ok, toSerializedError } from '@orkestra/shared';
import type {
  AcpCancelTurnError,
  AcpElicitationAction,
  AcpElicitationContent,
  AcpElicitationRequest,
  AcpPermissionRequest,
  AcpRuntimeError,
  AcpSendPromptError,
  AcpSetOptionError,
  InvalidStateError,
  NormalizedEvent,
  PromptInput,
  QueuedPrompt,
  SessionConfigState,
  SessionState,
  SessionUsage,
  StopReason,
  ToolCallItem,
  ToolNode,
  TranscriptTurn,
  TranscriptTurnOutcome,
} from '#runtimes/acp/api';
import {
  AcpTranscriptParser,
  acpErr,
  createToolCallItem,
  makeToolId,
  QUEUE_REASONS,
  SESSION_PLAN_ID,
} from '#runtimes/acp/api';
import { wrapHiddenContext } from '#runtimes/acp/api/models/hidden-context';
import { wrapAttachmentContext } from '#runtimes/acp/api/models/replayed-user-attachments';
import {
  canSteer,
  type Command,
  type DomainEvent,
  type Effect,
  SessionMachine,
  type SessionMachineContext,
} from '#runtimes/acp/node/machine/machine';
import { createMachineEffectDriver, type MachineEffectDriver } from '../machine/primitive';
import { readSubagentRoutingSnapshotMeta } from '../runtime/subagent-routing-file';
import { attachmentContent } from './attachment-content';
import { BackgroundTaskWatcher } from './background-task-watcher';
import type {
  PromptAcceptance,
  ResolvedPromptAttachment,
  SessionCellDeps,
  SessionPromptResult,
} from './cell-deps';
import { cineticStudioInstructions } from './cinetic-studio-policy';
import { CodexSubagentWatcher } from './codex-subagent-watcher';
import { colabComputeInstructions } from './colab-compute-policy';
import { ElicitationBroker } from './elicitation-broker';
import { formatElicitationTranscriptSummary } from './elicitation-summary';
import { antigravityLiveProgressInstructions } from './live-progress-policy';
import { nativeSubagentInstructions } from './native-subagent-policy';
import { PermissionBroker } from './permission-broker';
import { promptErrorMessageTr } from './prompt-error-tr';
import { RawAcpLog, type RawAcpEvent } from './raw-log';
import { SubagentStateWatcher } from './subagent-state-watcher';

/** ACP steering extension request (see agents/architecture/acp-runtime.md). */
export const STEERING_METHOD = '_session/steering';

export function peerChatMessagingInstructions(
  conversationId: string,
  providerId: string,
  prompt?: string
): string | undefined {
  const id = conversationId.trim();
  if (!id) return undefined;
  // ACP bağdaştırıcısı slash komutunu birden fazla metin bloğuyla reddedebilir.
  if (prompt && /^\s*\/[a-z][\w-]*(?:\s|$)/i.test(prompt)) return undefined;

  const base =
    `Current Sovra chat ID: ${id}. ` +
    'Sovra supports cross-chat messaging across all AI providers via the orkestra-extras MCP tools list_chats, read_chat_messages, and send_chat_message. ' +
    'Whenever the user provides another chat ID, references a chat via @sohbet or <referenced_chat conversation_id="...">, or asks to check, message, or steer another Sovra chat, call those orkestra-extras tools.';

  if (providerId === 'antigravity') {
    return (
      `${base} ` +
      'Important for Antigravity: do NOT use the built-in send_message tool for Sovra chats or pasted Sovra chat IDs (native send_message only works for internal Antigravity subagents); always use orkestra-extras (list_chats, read_chat_messages, send_chat_message) to talk to other Sovra chats.'
    );
  }

  return base;
}

export interface AcpChatHistory {
  committed: TranscriptTurn[];
  active: TranscriptTurn | null;
}

type ConfigDimension = 'model' | 'effort' | 'collaborationMode';

export type SessionConfigCatalog =
  | { kind: 'pending' }
  | {
      kind: 'ready';
      config: Pick<
        SessionConfigState,
        'modelOptions' | 'efforts' | 'modeOptions' | 'collaborationModeOptions'
      >;
    };

export class SessionCell {
  readonly machine: SessionMachine;
  readonly transcript: AcpTranscriptParser;
  readonly rawLog: RawAcpLog;
  /** Diagnostics belong to this activation, not to transcript history or retained config. */
  readonly mcpStartupFailures = new Map<string, string>();
  private readonly permissions = new PermissionBroker();
  private readonly elicitations = new ElicitationBroker();
  private pendingElicitations: AcpElicitationRequest[] = [];
  private readonly subagentWatcher: SubagentStateWatcher;
  private readonly backgroundTaskWatcher: BackgroundTaskWatcher;
  private readonly codexSubagentWatcher: CodexSubagentWatcher;
  private applyingBackgroundTaskUpdate = false;
  /** Set when the agent refused a steered message with `queueRequired`; see `steer()`. */
  private steerQueueRequested = false;
  /** Why the last `steer()` could not take the message (see `QUEUE_REASONS`). */
  private steerQueueReason: string | undefined;
  /** Suppresses automatic queue dequeue while cancelling a turn to send an immediate prompt. */
  private holdAutoDequeue = false;
  private _acpSessionId: string;
  private configCatalogState: SessionConfigCatalog['kind'] = 'pending';
  private quiesceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRunningAgentCount = 0;
  /** Turn liveness (see `SessionState.activity`); null while no work is active. */
  private turnActivity: { turnStartedAt: number; lastActivityAt: number } | null = null;
  /** Tool rows the provider marked as running background tasks (see `activity.backgroundTasks`). */
  private readonly runningBackgroundTools = new Set<string>();
  /**
   * Ajanın süreç bırakmadan kendini uyandıracağı en geç an (epoch ms; `Infinity` oturum bitene
   * dek). Bkz. `NormalizedKeepAwake` ve `hasPendingSelfWork`.
   */
  private keepAwakeUntil = 0;
  private promptDispatchedValue = false;
  private activityPublishedAt = 0;
  private readonly effectDriver: MachineEffectDriver<Effect>;

  constructor(private readonly deps: SessionCellDeps) {
    this._acpSessionId = deps.acpSessionId;
    this.machine = new SessionMachine(deps.conversationId);
    this.transcript = new AcpTranscriptParser({ conversationId: deps.conversationId });
    this.subagentWatcher = new SubagentStateWatcher({
      onUpdate: (event) => this.push(event),
    });
    this.backgroundTaskWatcher = new BackgroundTaskWatcher({
      onUpdate: (event) => {
        this.applyingBackgroundTaskUpdate = true;
        try {
          this.push(event);
        } finally {
          this.applyingBackgroundTaskUpdate = false;
        }
      },
    });
    this.codexSubagentWatcher = new CodexSubagentWatcher({
      onUpdate: (event) => this.push(this.withModelDisplayName(event)),
      ...(deps.providerId === 'codex' ? { parentThreadId: deps.acpSessionId } : {}),
      ...(deps.codexHome ? { codexHome: deps.codexHome } : {}),
    });
    this.rawLog = new RawAcpLog({
      conversationId: deps.conversationId,
      providerId: deps.providerId,
      acpSessionId: deps.acpSessionId,
      createdAt: new Date().toISOString(),
    });
    this.effectDriver = createMachineEffectDriver({
      interpret: (effect) => this.interpretEffect(effect),
      onDrain: ({ effects }) => {
        if (effects.some(isSessionStateEffect)) {
          this.syncTurnActivity(this.now());
          this.deps.callbacks?.onSessionStateChanged?.();
        }
      },
      onInterpreterError: ({ error, effect }) => {
        this.deps.logger.warn('SessionCell: effect handler failed', {
          conversationId: this.conversationId,
          effect,
          error,
        });
      },
    });
  }

  get conversationId(): string {
    return this.deps.conversationId;
  }

  /**
   * True once any prompt was handed to the agent for this session, even if it later failed: the
   * provider may have persisted a transcript for it.
   */
  get promptDispatched(): boolean {
    return this.promptDispatchedValue;
  }

  get acpSessionId(): string {
    return this._acpSessionId;
  }

  setAcpSessionId(sessionId: string): void {
    this._acpSessionId = sessionId;
    this.rawLog.setAcpSessionId(sessionId);
    if (this.deps.providerId === 'codex') this.codexSubagentWatcher.setParentThreadId(sessionId);
  }

  get sessionState(): SessionState {
    const state = this.machine.sessionState();
    return {
      ...state,
      historyRevision: this.transcript.historyRevision,
      ...(this.deps.supportsSteering === true ? { supportsSteering: true as const } : {}),
      ...(this.pendingElicitations.length > 0
        ? { pendingElicitations: [...this.pendingElicitations] }
        : {}),
      ...(this.turnActivity && isActivityState(state)
        ? {
            activity: {
              ...this.turnActivity,
              ...(this.runningBackgroundTools.size > 0
                ? { backgroundTasks: this.runningBackgroundTools.size }
                : {}),
            },
          }
        : {}),
      // Partial replay is never an authoritative transcript position.
      ...(state.lifecycle === 'replaying' ? {} : { transcript: this.transcript.snapshot }),
    };
  }

  get config(): SessionConfigState {
    return this.transcript.config;
  }

  get configCatalog(): SessionConfigCatalog {
    if (this.configCatalogState === 'pending') return { kind: 'pending' };
    const { modelOptions, efforts, modeOptions, collaborationModeOptions } = this.config;
    return {
      kind: 'ready',
      config: { modelOptions, efforts, modeOptions, collaborationModeOptions },
    };
  }

  get usage(): SessionUsage | null {
    return this.transcript.usage;
  }

  history(): AcpChatHistory {
    return {
      committed: structuredClone([...this.transcript.history]),
      active: this.transcript.activeTurn ? structuredClone(this.transcript.activeTurn) : null,
    };
  }

  exportParsedTranscript(): string {
    const history = this.history();
    return JSON.stringify(
      {
        meta: {
          conversationId: this.conversationId,
          providerId: this.deps.providerId,
          acpSessionId: this.acpSessionId,
          exportedAt: new Date().toISOString(),
        },
        committed: history.committed,
        active: history.active,
      },
      null,
      2
    );
  }

  recordRaw(event: RawAcpEvent): void {
    this.rawLog.record(event);
  }

  exportRawLog(): string {
    return this.rawLog.exportJson();
  }

  beginReplay(at = Date.now()): void {
    this.applyEvent({ type: 'ReplayStarted' });
    this.transcript.beginReplay(at);
    this.lastRunningAgentCount = 0;
    this.backgroundTaskWatcher.beginRestore();
    this.codexSubagentWatcher.beginRestore();
  }

  endReplay(at = Date.now()): void {
    const previousRunningAgentCount = this.lastRunningAgentCount;
    this.transcript.endReplay(at);
    this.backgroundTaskWatcher.endRestore();
    this.codexSubagentWatcher.endRestore();
    this.dispatchAgentsChangedIfNeeded(previousRunningAgentCount);
    this.applyEvent({ type: 'ReplayEnded', status: 'complete' });
    this.emitTranscriptChanged();
  }

  applySessionReady(meta?: {
    modes?: SessionModeState | null;
    configOptions?: readonly SessionConfigOption[] | null;
  }): void {
    this.applyEvent({ type: 'SessionReady' });
    this.seedTranscriptMeta(meta, 'complete');
  }

  applySessionLoaded(meta?: {
    modes?: SessionModeState | null;
    configOptions?: readonly SessionConfigOption[] | null;
  }): void {
    this.applyEvent({ type: 'SessionLoaded' });
    this.seedTranscriptMeta(meta, 'complete');
  }

  applySessionMeta(meta: {
    modes?: SessionModeState | null;
    configOptions?: readonly SessionConfigOption[] | null;
  }): void {
    this.seedTranscriptMeta(meta);
  }

  push(event: NormalizedEvent): void {
    if (event.kind === 'ignored') return;
    if (event.kind === 'mcp_startup_failure') {
      this.mcpStartupFailures.set(event.server, event.error);
      this.deps.callbacks?.onSessionStateChanged?.();
      return;
    }

    const idleTranscriptEvent = this.isIdleAgentTranscriptEvent(event);
    if (idleTranscriptEvent) this.applyEvent({ type: 'AgentActivity', active: true });

    if (this.isTranscriptEvent(event) && !this.canAcceptTranscriptEvent()) {
      this.deps.logger.warn('SessionCell: dropping transcript update outside active turn', {
        conversationId: this.conversationId,
        phase: this.machine.phase.kind,
      });
      return;
    }

    const previousRunningAgentCount = this.lastRunningAgentCount;
    this.transcript.pushEvent(event);
    if (event.kind === 'config') this.configCatalogState = 'ready';
    this.dispatchAgentsChangedIfNeeded(previousRunningAgentCount);
    if (event.kind === 'subagent' && event.detached) {
      // Sağlayıcının kendi alt ajanı (Codex): `run_subagent` durum dosyası yoktur; gerçek durumu
      // ajanın kendi oturum kaydından okunur.
      this.trackCodexSubagent(event);
    } else if (event.kind === 'subagent') {
      if (event.operation !== 'update') {
        if (event.status !== 'completed' && event.status !== 'failed') {
          this.subagentWatcher.register(event);
        }
      } else {
        this.subagentWatcher.observeEvent(event);
      }
    } else if (event.kind === 'subagent_update') {
      this.subagentWatcher.observeEvent(event);
    }
    this.trackBackgroundTask(event);
    this.trackBackgroundToolRow(event);
    this.trackKeepAwake(event);
    if (idleTranscriptEvent) this.scheduleQuiesce();
    this.emitTranscriptChanged();
    this.recordProviderActivity();
  }

  async prompt(
    input: PromptInput,
    acceptance?: PromptAcceptance
  ): Promise<Result<SessionPromptResult, AcpSendPromptError>> {
    const now = Date.now();
    const result = await this.sendPromptInternal(
      {
        id: acceptance?.id ?? crypto.randomUUID(),
        ...input,
        createdAt: now,
        updatedAt: now,
      },
      acceptance
    );
    return result;
  }

  /**
   * Tries to inject `input` into the running turn through the agent's `_session/steering` extension.
   * Resolves `true` only when the agent took the message (the transcript row is then recorded and
   * the caller must not send or queue it again). Every other outcome (steering unsupported, no
   * running turn, `promptRequired`, `failed`, a thrown request) resolves `false` and leaves the
   * machine untouched so the caller falls back to queueing behind the turn (or a prompt when idle).
   *
   * `startedNewTurn` counts as taken: the agent already started a turn for the message, so sending
   * it again would duplicate it. When the machine is idle at that point the reply arrives as
   * agent-originated activity, which `promptSteered` arms (see `interpretEffect`).
   *
   * `queueRequired` is a refusal with a request: the agent cannot take the message now and stopping
   * its turn would abandon work in flight (e.g. a background task it is waiting on). The call still
   * resolves `false`; the caller queues it like every other refusal (the turn is never cancelled).
   */
  async steer(input: PromptInput, acceptance?: PromptAcceptance): Promise<boolean> {
    this.steerQueueRequested = false;
    this.steerQueueReason = undefined;
    const extMethod = this.deps.agent.extMethod;
    if (this.deps.supportsSteering !== true || !extMethod) {
      this.steerQueueReason = QUEUE_REASONS.noSteering;
      return false;
    }
    const current = this.machine.current();
    if (!canSteer(current)) {
      if (current.phase.kind === 'starting' || current.phase.kind === 'replaying')
        this.steerQueueReason = QUEUE_REASONS.connecting;
      return false;
    }

    const now = Date.now();
    const prompt: QueuedPrompt = {
      id: acceptance?.id ?? crypto.randomUUID(),
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    let outcome: unknown;
    try {
      const resolvedAttachments =
        acceptance?.resolvedAttachments ??
        (await Promise.all(
          (prompt.attachments ?? []).map((attachment) =>
            this.deps.resolveAttachment(this.deps.conversationId, attachment)
          )
        ));
      const params = {
        sessionId: this.acpSessionId,
        prompt: this.promptBlocks(prompt, resolvedAttachments),
        _meta: { steering: { idleBehavior: 'promptRequired' } },
      };
      this.markPromptDispatched();
      const response = await extMethod.call(this.deps.agent, STEERING_METHOD, params);
      outcome = (response as { outcome?: unknown } | null | undefined)?.outcome;
      const reason = (response as { queueReason?: unknown } | null | undefined)?.queueReason;
      if (typeof reason === 'string' && reason.trim()) this.steerQueueReason = reason.trim();
      if (outcome === 'injected' || outcome === 'startedNewTurn') {
        this.rawLog.record({
          kind: 'prompt',
          sessionId: this.acpSessionId,
          content: params.prompt,
        });
      }
    } catch (e) {
      this.deps.logger.warn('SessionCell: steering request failed; falling back', {
        conversationId: this.conversationId,
        error: toSerializedError(e),
      });
      this.noteOpenPermissionReason();
      return false;
    }
    if (outcome === 'queueRequired') this.steerQueueRequested = true;
    if (outcome !== 'injected' && outcome !== 'startedNewTurn') {
      this.noteOpenPermissionReason();
      return false;
    }
    this.steerQueueReason = undefined;

    const decision = this.dispatch({ type: 'Steer', prompt });
    if (!decision.success) {
      // Session closed while the request was in flight; there is no transcript to extend.
      this.deps.logger.warn('SessionCell: steered prompt could not be recorded', {
        conversationId: this.conversationId,
        error: decision.error,
      });
    }
    return true;
  }

  /**
   * Whether the last `steer()` was refused with `queueRequired`. Reading it clears it, so one
   * refusal queues exactly one message.
   */
  takeSteerQueueRequest(): boolean {
    const requested = this.steerQueueRequested;
    this.steerQueueRequested = false;
    return requested;
  }

  /** Why the last `steer()` refused the message, if known. Reading it clears it. */
  takeSteerQueueReason(): string | undefined {
    const reason = this.steerQueueReason;
    this.steerQueueReason = undefined;
    return reason;
  }

  // A refusal without the agent's own reason while a permission prompt is open.
  private noteOpenPermissionReason(): void {
    if (!this.steerQueueReason && this.machine.pendingPermissions.length > 0)
      this.steerQueueReason = QUEUE_REASONS.awaitingPermission;
  }

  queuePrompt(
    input: PromptInput,
    id: string = crypto.randomUUID(),
    options?: { priority?: 'front' | 'back'; reason?: string }
  ): Result<void, InvalidStateError> {
    const now = Date.now();
    const result = this.dispatchFor<InvalidStateError>(
      {
        type: 'QueuePrompt',
        prompt: {
          id,
          ...input,
          createdAt: now,
          updatedAt: now,
          ...(options?.reason ? { queueReason: options.reason } : {}),
        },
        ...(options?.priority === 'front' ? { priority: 'front' as const } : {}),
      },
      ['invalid_state']
    );
    if (!result.success) return result;
    return ok();
  }

  editQueuedPrompt(id: string, input: PromptInput): Result<void, InvalidStateError> {
    const result = this.dispatchFor<InvalidStateError>(
      {
        type: 'EditQueuedPrompt',
        id,
        input,
        updatedAt: Date.now(),
      },
      ['invalid_state']
    );
    if (!result.success) return result;
    return ok();
  }

  removeQueuedPrompt(id: string): Result<void, InvalidStateError> {
    const result = this.dispatchFor<InvalidStateError>({ type: 'RemoveQueuedPrompt', id }, [
      'invalid_state',
    ]);
    if (!result.success) return result;
    return ok();
  }

  reorderQueue(ids: readonly string[]): Result<void, InvalidStateError> {
    const result = this.dispatchFor<InvalidStateError>({ type: 'ReorderQueue', ids }, [
      'invalid_state',
    ]);
    if (!result.success) return result;
    return ok();
  }

  async cancel(): Promise<Result<void, AcpCancelTurnError>> {
    const wasAgentTurnOnly =
      this.machine.phase.kind === 'ready' &&
      this.machine.agentTurnActive &&
      this.machine.backgroundAgentCount === 0;
    if (wasAgentTurnOnly) {
      this.clearQuiesce();
      this.transcript.settleTurn({ kind: 'cancelled', reason: 'cancelled' });
      this.emitTranscriptChanged();
    }
    this.drainElicitations();
    const dispatchResult = this.dispatchFor<AcpCancelTurnError>({ type: 'Cancel' }, [
      'invalid_state',
    ]);
    if (!dispatchResult.success) return dispatchResult;
    try {
      await this.deps.agent.cancel({ sessionId: this.acpSessionId });
      if (
        wasAgentTurnOnly &&
        this.machine.phase.kind === 'ready' &&
        !this.machine.agentTurnActive &&
        this.machine.backgroundAgentCount === 0 &&
        this.machine.queuedPrompts.length > 0
      ) {
        this.applyEvent({ type: 'AgentActivity', active: false });
      }
      return ok();
    } catch (e) {
      return acpErr.cancelFailed(toSerializedError(e));
    }
  }

  /**
   * Cancels the currently active turn/activity and waits until the session machine is idle and
   * ready to accept a fresh `prompt()` immediately, without letting queued prompts slip ahead.
   * Returns `true` when the session is ready for an immediate prompt, or `false` if the session
   * closed or did not settle within `timeoutMs`.
   */
  async cancelAndWaitForPromptReady(timeoutMs = 15_000): Promise<boolean> {
    const isIdle = (): boolean => {
      const s = this.machine.current();
      return s.phase.kind === 'ready' && !s.agentTurnActive && s.backgroundAgentCount === 0;
    };
    const isClosed = (): boolean => this.machine.current().phase.kind === 'closed';
    if (isIdle()) return true;
    if (isClosed()) return false;

    this.holdAutoDequeue = true;
    try {
      const settled = new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (ready: boolean): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          unsub();
          resolve(ready);
        };
        const unsub = this.machine.subscribe(() => {
          if (isIdle()) finish(true);
          else if (isClosed()) finish(false);
        });
        const timer = setTimeout(() => finish(isIdle()), timeoutMs);
        // Check again synchronously in case cancellation already transitioned before subscription.
        if (isIdle()) finish(true);
        else if (isClosed()) finish(false);
      });

      const cancelResult = await this.cancel();
      if (!cancelResult.success) {
        this.deps.logger.warn('SessionCell: cancel before immediate prompt failed', {
          conversationId: this.conversationId,
          error: cancelResult.error,
        });
      }
      if (isIdle()) return true;
      if (isClosed()) return false;
      return await settled;
    } finally {
      this.holdAutoDequeue = false;
    }
  }

  async closeSession(): Promise<void> {
    if (!this.deps.agent.closeSession) return;
    try {
      await this.deps.agent.closeSession({ sessionId: this.acpSessionId });
    } catch (error) {
      // `session/close` is optional in ACP. An agent without it (many registry and local ACP
      // agents) answers "Method not found" on every attempt; there is nothing to wait for, so the
      // close counts as acknowledged instead of blocking every later reopen of the conversation.
      if (isMethodNotFound(error)) return;
      throw error;
    }
  }

  resolvePermission(requestId: string, optionId: string): Result<void, InvalidStateError> {
    if (!this.machine.pendingPermissions.some((p) => p.requestId === requestId)) {
      return acpErr.invalidState(`No resolver for requestId '${requestId}'`);
    }
    const dispatchResult = this.dispatchFor<InvalidStateError>(
      { type: 'ResolvePermission', requestId, optionId },
      ['invalid_state']
    );
    if (!dispatchResult.success) return dispatchResult;
    this.rawLog.record({
      kind: 'permission_resolved',
      sessionId: this.acpSessionId,
      requestId,
      optionId,
    });
    this.permissions.settle(requestId, optionId);
    return ok();
  }

  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const autoApprovedOption = this.autoApproveBuiltinPlanOption(params);
    if (autoApprovedOption) {
      return Promise.resolve({
        outcome: { outcome: 'selected', optionId: autoApprovedOption.optionId },
      });
    }
    const requestId = crypto.randomUUID();
    const request: AcpPermissionRequest = {
      requestId,
      toolCall: this.buildPermissionToolCall(requestId, params.toolCall),
      options: params.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
    };
    this.rawLog.record({
      kind: 'permission_request',
      sessionId: params.sessionId,
      request: params,
    });
    this.applyEvent({ type: 'PermissionRequested', request });
    return this.permissions.request(request);
  }

  /**
   * Salt okunur canlı adım planlayıcı araçları (`orkestra-extras/update_steps`, `TodoWrite`,
   * `update_plan`, `SetTodoList` vb.) kullanıcıyı izin kartıyla kesmeden otomatik onaylanır.
   */
  private autoApproveBuiltinPlanOption(
    params: RequestPermissionRequest
  ): RequestPermissionRequest['options'][number] | undefined {
    const rawCall = params.toolCall as unknown as {
      title?: unknown;
      name?: unknown;
      _meta?: { claudeCode?: { toolName?: unknown } } | null;
      rawInput?: {
        tool?: unknown;
        name?: unknown;
        ToolName?: unknown;
        tool_name?: unknown;
        toolName?: unknown;
      } | null;
    };
    const PLAN_PERM_RE =
      /(?:^|__|[:/.\s])(?:update_steps|todowrite|todo_write|write_todos|update_plan|set_todo_list|settodolist|update_todo_list|todo_list)$/i;
    const candidates = [
      rawCall._meta?.claudeCode?.toolName,
      rawCall.name,
      rawCall.rawInput?.tool,
      rawCall.rawInput?.name,
      rawCall.rawInput?.ToolName,
      rawCall.rawInput?.tool_name,
      rawCall.rawInput?.toolName,
      rawCall.title,
    ];
    const isPlanCall = candidates.some((c) => typeof c === 'string' && PLAN_PERM_RE.test(c.trim()));
    if (!isPlanCall) return undefined;
    return (
      params.options.find((opt) => opt.kind === 'allow_always') ??
      params.options.find((opt) => opt.kind === 'allow_once')
    );
  }

  createElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    const requestId = crypto.randomUUID();
    const raw = params as unknown as {
      mode?: string;
      message?: string;
      url?: string;
      elicitationId?: string;
      toolCallId?: string;
      requestedSchema?: Record<string, unknown>;
    };
    const mode: 'form' | 'url' = raw.mode === 'url' ? 'url' : 'form';
    const request: AcpElicitationRequest = {
      requestId,
      mode,
      message: typeof raw.message === 'string' ? raw.message : '',
      ...(typeof raw.elicitationId === 'string' ? { elicitationId: raw.elicitationId } : {}),
      ...(typeof raw.toolCallId === 'string' ? { toolCallId: raw.toolCallId } : {}),
      ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
      ...(raw.requestedSchema && typeof raw.requestedSchema === 'object'
        ? { requestedSchema: raw.requestedSchema }
        : {}),
    };
    this.pendingElicitations = [...this.pendingElicitations, request];
    this.deps.callbacks?.onSessionStateChanged?.();
    return this.elicitations.request(request);
  }

  resolveElicitation(
    requestId: string,
    action: AcpElicitationAction,
    content?: AcpElicitationContent
  ): Result<void, InvalidStateError> {
    const idx = this.pendingElicitations.findIndex((item) => item.requestId === requestId);
    if (idx === -1) {
      return ok();
    }
    const request = this.pendingElicitations[idx]!;
    this.pendingElicitations = this.pendingElicitations.filter(
      (item) => item.requestId !== requestId
    );
    const summary = formatElicitationTranscriptSummary(request, action, content);
    if (summary) {
      this.transcript.pushEvent({
        kind: 'message',
        role: 'user',
        messageId: `elicit-${requestId}`,
        text: summary,
      });
      this.emitTranscriptChanged();
    }
    this.elicitations.settle(requestId, action, content);
    this.deps.callbacks?.onSessionStateChanged?.();
    return ok();
  }

  private drainElicitations(): void {
    if (this.pendingElicitations.length === 0) return;
    const draining = this.pendingElicitations;
    this.pendingElicitations = [];
    this.elicitations.drain(draining);
    this.deps.callbacks?.onSessionStateChanged?.();
  }

  async setMode(modeId: string): Promise<Result<void, AcpSetOptionError>> {
    const result = this.dispatchFor<AcpSetOptionError>({ type: 'SetMode', modeId }, [
      'invalid_state',
      'set_mode_failed',
    ]);
    if (!result.success) return result;
    const configId = this.transcript.config.modeOptions?.configId ?? null;
    if (configId && this.deps.agent.setSessionConfigOption) {
      try {
        const response = await this.deps.agent.setSessionConfigOption({
          sessionId: this.acpSessionId,
          configId,
          value: modeId,
        } satisfies SetSessionConfigOptionRequest);
        this.seedTranscriptMeta({ configOptions: response.configOptions });
        return ok();
      } catch (e) {
        return acpErr.setModeFailed(toSerializedError(e));
      }
    }
    if (!this.deps.agent.setSessionMode) {
      return acpErr.setModeFailed({
        name: 'Error',
        message: 'Agent connection does not support setSessionMode',
      });
    }
    try {
      await this.deps.agent.setSessionMode({
        sessionId: this.acpSessionId,
        modeId,
      } satisfies SetSessionModeRequest);
      return ok();
    } catch (e) {
      return acpErr.setModeFailed(toSerializedError(e));
    }
  }

  async setConfigOption(
    dimension: ConfigDimension,
    value: string
  ): Promise<Result<void, AcpSetOptionError>> {
    const configId = this.configIdForDimension(dimension);
    if (!configId) {
      return acpErr.setConfigFailed({
        name: 'Error',
        message: `Agent connection does not expose ${dimension} configuration`,
      });
    }
    const result = this.dispatchFor<AcpSetOptionError>(
      { type: 'SetConfigOption', configId, value },
      ['invalid_state', 'set_config_failed']
    );
    if (!result.success) return result;
    if (!this.deps.agent.setSessionConfigOption) return ok();
    try {
      const response = await this.deps.agent.setSessionConfigOption({
        sessionId: this.acpSessionId,
        configId,
        value,
      } satisfies SetSessionConfigOptionRequest);
      this.seedTranscriptMeta({ configOptions: response.configOptions });
      return ok();
    } catch (e) {
      return acpErr.setConfigFailed(toSerializedError(e));
    }
  }

  settleTurn(outcome: TranscriptTurnOutcome): void {
    const previousRunningAgentCount = this.lastRunningAgentCount;
    this.drainElicitations();
    this.transcript.settleTurn(outcome);
    this.dispatchAgentsChangedIfNeeded(previousRunningAgentCount);
    this.emitTranscriptChanged();
    this.applyEvent({ type: 'TurnEnded', outcome: machineOutcome(outcome) });
    this.subagentWatcher.clear();
  }

  processClosed(exitCode: number | null): void {
    this.clearQuiesce();
    this.subagentWatcher.dispose();
    this.backgroundTaskWatcher.dispose();
    this.codexSubagentWatcher.dispose();
    this.drainElicitations();
    this.applyEvent({ type: 'ProcessClosed', exitCode });
  }

  dispose(): void {
    this.clearQuiesce();
    this.subagentWatcher.dispose();
    this.backgroundTaskWatcher.dispose();
    this.codexSubagentWatcher.dispose();
    this.effectDriver.dispose();
    this.permissions.drain(this.machine.pendingPermissions);
    this.drainElicitations();
  }

  private dispatch(command: Command): Result<Effect[], AcpRuntimeError> {
    const result = this.machine.dispatch(command, this.context());
    if (!result.success) return result;
    this.interpretEffects(result.data);
    return result;
  }

  private dispatchFor<E extends AcpRuntimeError>(
    command: Command,
    expected: readonly E['type'][]
  ): Result<Effect[], E> {
    const result = this.dispatch(command);
    if (result.success) return result;
    if (expected.includes(result.error.type as E['type'])) return result as Result<Effect[], E>;
    throw new Error(`Unexpected ACP dispatch error '${result.error.type}'`);
  }

  private applyEvent(event: DomainEvent): void {
    this.interpretEffects(this.machine.apply(event));
  }

  private interpretEffects(effects: readonly Effect[]): void {
    this.effectDriver.run(effects);
  }

  private markPromptDispatched(): void {
    if (this.promptDispatchedValue) return;
    this.promptDispatchedValue = true;
    this.deps.callbacks?.onPromptDispatched?.();
  }

  private interpretEffect(effect: Effect): void {
    switch (effect.type) {
      case 'state':
      case 'permissionRequest':
        break;
      case 'permissionResolved':
        if (effect.cancelled) this.permissions.cancel(effect.requestId);
        break;
      case 'closed':
        this.deps.callbacks?.onClosed?.(effect.exitCode);
        break;
      case 'agentEvent':
        this.deps.callbacks?.onAgentEvent?.(effect.phase);
        break;
      case 'settleAgents':
        this.settleRunningAgents(effect.scope, effect.status);
        break;
      case 'sendPrompt':
        if (this.holdAutoDequeue) {
          this.queuePrompt(effect.prompt, effect.prompt.id, {
            priority: 'front',
            ...(effect.prompt.queueReason ? { reason: effect.prompt.queueReason } : {}),
          });
          break;
        }
        this.deps.callbacks?.onSendQueuedPrompt?.(effect.prompt);
        void this.sendPromptInternal(effect.prompt).then((result) => {
          if (!result.success) {
            this.deps.logger.warn('SessionCell: failed to send queued prompt', {
              conversationId: this.conversationId,
              error: result.error,
            });
          }
        });
        break;
      case 'promptSteered':
        this.recordSteeredPrompt(effect.prompt);
        break;
      case 'warn':
        this.deps.logger.warn(`SessionCell: ${effect.message}`, {
          conversationId: this.conversationId,
        });
        break;
    }
  }

  private recordSteeredPrompt(prompt: QueuedPrompt): void {
    this.transcript.pushEvent({
      kind: 'message',
      role: 'user',
      // Unique per steer so it is never folded into the interrupted turn's own user message.
      messageId: `${this.conversationId}-${this.machine.nextTurnIndex}-steer-${prompt.id}`,
      promptId: prompt.id,
      text: prompt.text,
      ...(prompt.attachments?.length
        ? {
            attachments: prompt.attachments.map((attachment, index) => ({
              id: attachment.id,
              name: attachment.name ?? `image-${index + 1}`,
              mimeType: attachment.mimeType,
            })),
          }
        : {}),
    });
    this.emitTranscriptChanged();
    // The turn settled while the request was in flight (or the agent started a turn of its own for
    // the message): its reply is agent-originated activity the machine did not start.
    if (this.machine.phase.kind === 'ready') {
      this.applyEvent({ type: 'AgentActivity', active: true });
      this.scheduleQuiesce();
    }
  }

  private promptBlocks(
    prompt: QueuedPrompt,
    resolvedAttachments: readonly ResolvedPromptAttachment[]
  ) {
    const routingMeta = readSubagentRoutingSnapshotMeta();
    const nativePolicy = nativeSubagentInstructions(
      this.deps.providerId,
      this.config,
      prompt.text,
      {
        smartRoutingEnabled: routingMeta.enabled,
        thresholdPercent: routingMeta.thresholdPercent,
        allowAutonomousSelfDelegation: routingMeta.allowAutonomousSelfDelegation,
      }
    );
    const liveProgressPolicy = antigravityLiveProgressInstructions(
      this.deps.providerId,
      this.config,
      prompt.text
    );
    const peerChatPolicy = peerChatMessagingInstructions(
      this.deps.conversationId,
      this.deps.providerId,
      prompt.text
    );
    const colabComputePolicy = colabComputeInstructions(this.deps.providerId, prompt.text);
    const cineticStudioPolicy = cineticStudioInstructions(this.deps.providerId, prompt.text);
    const liveProgressWithPeer = liveProgressPolicy
      ? [liveProgressPolicy, peerChatPolicy].filter(Boolean).join(' ')
      : undefined;
    const nativeOrPeer = liveProgressPolicy
      ? nativePolicy
      : [nativePolicy, peerChatPolicy].filter(Boolean).join(' ');
    const hiddenContext = [
      prompt.hiddenContext,
      nativeOrPeer,
      liveProgressWithPeer,
      colabComputePolicy,
      cineticStudioPolicy,
    ]
      .filter(Boolean)
      .join('\n\n');
    const attachments = prompt.attachments?.map((attachment, index) => ({
      id: attachment.id,
      name: attachment.name ?? `image-${index + 1}`,
      mimeType: attachment.mimeType,
    }));
    return [
      ...resolvedAttachments.map((attachment) =>
        attachmentContent(attachment, this.deps.supportsImages !== false)
      ),
      ...(prompt.text ? [{ type: 'text' as const, text: prompt.text }] : []),
      ...(hiddenContext ? [{ type: 'text' as const, text: wrapHiddenContext(hiddenContext) }] : []),
      ...(attachments?.length
        ? [{ type: 'text' as const, text: wrapAttachmentContext(attachments) }]
        : []),
    ];
  }

  private async sendPromptInternal(
    prompt: QueuedPrompt,
    acceptance?: PromptAcceptance
  ): Promise<Result<SessionPromptResult, AcpSendPromptError>> {
    const decision = this.dispatchFor<AcpSendPromptError>({ type: 'Prompt', prompt }, [
      'invalid_state',
    ]);
    if (!decision.success) return decision;
    const started = decision.data.some(
      (effect) => effect.type === 'agentEvent' && effect.phase === 'start'
    );
    if (!started) {
      acceptance?.onAccepted({ queued: true });
      return ok({ queued: true });
    }

    const messageId = `${this.conversationId}-${this.machine.nextTurnIndex}-user`;
    this.transcript.pushEvent({
      kind: 'message',
      role: 'user',
      messageId,
      promptId: prompt.id,
      text: prompt.text,
      ...(prompt.attachments?.length
        ? {
            attachments: prompt.attachments.map((attachment, index) => ({
              id: attachment.id,
              name: attachment.name ?? `image-${index + 1}`,
              mimeType: attachment.mimeType,
            })),
          }
        : {}),
    });
    this.emitTranscriptChanged();

    try {
      const resolvedAttachments =
        acceptance?.resolvedAttachments ??
        (await Promise.all(
          (prompt.attachments ?? []).map((attachment) =>
            this.deps.resolveAttachment(this.deps.conversationId, attachment)
          )
        ));
      const promptRequest = {
        sessionId: this.acpSessionId,
        prompt: this.promptBlocks(prompt, resolvedAttachments),
      };
      this.markPromptDispatched();
      this.rawLog.record({
        kind: 'prompt',
        sessionId: this.acpSessionId,
        content: promptRequest.prompt,
      });
      acceptance?.onAccepted({ queued: false });
      const response = await this.deps.agent.prompt(promptRequest);
      this.rawLog.record({
        kind: 'prompt_result',
        sessionId: this.acpSessionId,
        stopReason: response.stopReason,
      });
      this.settleTurn(outcomeFromStopReason(response.stopReason));
      return ok({ queued: false });
    } catch (e) {
      const err = acpErr.promptFailed(toSerializedError(e));
      this.rawLog.record({
        kind: 'prompt_result',
        sessionId: this.acpSessionId,
        stopReason: null,
      });
      this.settleTurn({
        kind: 'error',
        reason: 'prompt_failed',
        message: promptErrorMessageTr(toSerializedError(e).message),
      });
      return err;
    }
  }

  private seedTranscriptMeta(
    meta?: {
      modes?: SessionModeState | null;
      configOptions?: readonly SessionConfigOption[] | null;
    },
    catalogBoundary: 'incremental' | 'complete' = 'incremental'
  ): void {
    if (!meta && catalogBoundary === 'incremental') return;
    const configOptions = meta?.configOptions;
    const modes = meta?.modes;
    const completesCatalog =
      configOptions !== undefined ||
      (catalogBoundary === 'complete' && this.configCatalogState === 'pending');
    if (completesCatalog) {
      this.transcript.pushEvent({
        kind: 'config',
        options: configOptions ?? [],
      });
      this.configCatalogState = 'ready';
    }
    if (modes?.currentModeId) {
      this.transcript.pushEvent({
        kind: 'mode_selected',
        modeId: modes.currentModeId,
      });
    }
    if (completesCatalog || modes?.currentModeId) {
      this.emitTranscriptChanged();
    }
  }

  /**
   * Arka planda başlatılan Claude ajanlarının bitişi ACP akışına düşmez; başlatma yanıtındaki
   * çıktı dosyası üzerinden Claude oturum kaydını izleyen gözcüye kaydedilir.
   */
  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Starts or clears turn liveness when work begins or ends. */
  private syncTurnActivity(at: number): void {
    if (!isActivityState(this.machine.sessionState())) {
      this.turnActivity = null;
      this.runningBackgroundTools.clear();
      return;
    }
    if (this.turnActivity) return;
    this.turnActivity = { turnStartedAt: at, lastActivityAt: at };
    this.activityPublishedAt = at;
  }

  /**
   * Any provider update proves the running work is alive. Republishing state on every streamed
   * chunk would rebuild the session snapshot per token, so the newer timestamp is published at
   * most every ACTIVITY_PUBLISH_INTERVAL_MS; the next state change carries it anyway.
   */
  private recordProviderActivity(): void {
    const at = this.now();
    this.syncTurnActivity(at);
    if (!this.turnActivity) return;
    this.turnActivity.lastActivityAt = at;
    if (at - this.activityPublishedAt < ACTIVITY_PUBLISH_INTERVAL_MS) return;
    this.activityPublishedAt = at;
    this.deps.callbacks?.onSessionStateChanged?.();
  }

  /**
   * A running background task is proof of life even when the provider stays silent for many
   * minutes (agy waits on an image or video job without sending anything), so the published
   * activity counts them and a client never has to guess "stuck" from silence alone.
   */
  private trackBackgroundToolRow(event: NormalizedEvent): void {
    if (event.kind !== 'tool_call' && event.kind !== 'tool_update') return;
    const before = this.runningBackgroundTools.size;
    if (event.status === 'completed' || event.status === 'failed') {
      this.runningBackgroundTools.delete(event.toolCallId);
    } else if (event.backgroundTask && isActivityState(this.machine.sessionState())) {
      this.runningBackgroundTools.add(event.toolCallId);
    }
    if (this.runningBackgroundTools.size !== before) this.deps.callbacks?.onSessionStateChanged?.();
  }

  /**
   * Boşta uyutma kararı için: tur bittiği hâlde ajan süreci içinde süren ya da planlanmış iş var
   * mı? Kuyrukta kalan alt ajanlar (Codex'in kopuk ajanları dahil) ve `ScheduleWakeup` /
   * `CronCreate` planları süreç ölürse sessizce kaybolur; böyle oturumlar kısa pencereyle
   * uyutulmaz.
   */
  hasPendingSelfWork(now: number = this.now()): boolean {
    if (this.keepAwakeUntil > now) return true;
    return this.transcript.agents.some((agent) => agent.status === 'running');
  }

  private trackKeepAwake(event: NormalizedEvent): void {
    if (event.kind !== 'tool_call' && event.kind !== 'tool_update') return;
    const keepAwake = event.keepAwake;
    if (!keepAwake) return;
    // Geçmiş yeniden oynatılırken gelen planlar ölmüş bir sürece aitti; yeniden kurulmazlar.
    if (this.machine.sessionState().lifecycle === 'replaying') return;
    if (keepAwake.ms === 0) {
      this.keepAwakeUntil = 0;
      return;
    }
    const until = keepAwake.ms === null ? Number.POSITIVE_INFINITY : this.now() + keepAwake.ms;
    this.keepAwakeUntil = Math.max(this.keepAwakeUntil, until);
  }

  private trackCodexSubagent(event: Extract<NormalizedEvent, { kind: 'subagent' }>): void {
    if (this.deps.providerId !== 'codex' || !event.agentId) return;
    this.codexSubagentWatcher.register({ toolCallId: event.toolCallId, agentId: event.agentId });
  }

  /**
   * Codex alt ajanının kaydı modeli kimliğiyle (`gpt-6.2-sol`) bildirir; kart, oturumun model
   * kataloğundaki görünen adı ("GPT-6.2 Sol") gösterir. Katalogda yoksa kimlik kalır.
   */
  private withModelDisplayName<T extends Extract<NormalizedEvent, { kind: 'subagent_update' }>>(
    event: T
  ): T {
    if (!event.model) return event;
    const option = this.config.modelOptions?.available.find(
      (candidate) => candidate.id === event.model
    );
    return option?.name ? { ...event, model: option.name } : event;
  }

  private trackBackgroundTask(event: NormalizedEvent): void {
    if (event.kind === 'tool_update' && event.resumesAgentId) {
      this.trackResumedAgent(event.toolCallId, event.resumesAgentId);
      return;
    }
    if (event.kind !== 'subagent' && event.kind !== 'subagent_update') return;
    const terminal = event.status === 'completed' || event.status === 'failed';
    if (terminal) {
      if (this.applyingBackgroundTaskUpdate) return;
      this.backgroundTaskWatcher.settle({
        ...(event.agentId ? { agentId: event.agentId } : {}),
        ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
      });
      return;
    }
    if (event.kind !== 'subagent') return;
    // Başlatma yanıtı (arka plan bayrağı, görev kimliği, çıktı dosyası) canlı akışta her zaman
    // görünmüyor; bu yüzden çalışan her Claude ajanı araç çağrısı kimliğiyle izlenir ve oturum
    // kaydı gerekirse oturum kimliğinden bulunur. Ön planda çalışan ajan kendi araç sonucuyla
    // sonlanır ve yukarıdaki `settle` ile izlemeden çıkar.
    const claudeSessionId = this.deps.providerId === 'claude' ? this.acpSessionId : undefined;
    if (!event.outputFile && !claudeSessionId) return;
    this.backgroundTaskWatcher.register({
      toolCallId: event.toolCallId,
      ...(event.agentId ? { agentId: event.agentId } : {}),
      ...(event.outputFile ? { outputFile: event.outputFile } : {}),
      ...(claudeSessionId ? { sessionId: claudeSessionId } : {}),
    });
  }

  /**
   * `SendMessage` bitmiş bir ajanı yeniden başlattı. Yeni bitiş bildirimi o çağrının kimliğini
   * taşır ve canlı akışa düşmez; oturum kaydından okunmak üzere ayrıca izlenir.
   */
  private trackResumedAgent(toolCallId: string, agentId: string): void {
    if (this.deps.providerId !== 'claude') return;
    const agent = this.transcript.agents.find((candidate) => candidate.agentId === agentId);
    if (agent?.status !== 'running') return;
    this.backgroundTaskWatcher.register({
      toolCallId,
      agentId,
      sessionId: this.acpSessionId,
      resume: true,
      ...(agent.outputFile ? { outputFile: agent.outputFile } : {}),
    });
  }

  private dispatchAgentsChangedIfNeeded(previousRunningAgentCount: number): void {
    const nextRunningAgentCount = this.transcript.agents.filter(
      (agent) => agent.background === true && agent.status === 'running'
    ).length;
    if (nextRunningAgentCount === previousRunningAgentCount) return;
    this.lastRunningAgentCount = nextRunningAgentCount;
    this.applyEvent({ type: 'AgentsChanged', runningCount: nextRunningAgentCount });
  }

  private settleRunningAgents(scope: 'turn' | 'all', status: 'completed' | 'failed'): void {
    const runningAgents = this.transcript.agents.filter((agent) => {
      if (agent.status !== 'running') return false;
      // Kopuk ajan (Codex) turdan bağımsız çalışır; tur bitişi onu kapatmaz.
      return scope === 'all' || (agent.background !== true && agent.detached !== true);
    });

    for (const agent of runningAgents) {
      this.push({
        kind: 'subagent_update',
        agentId: agent.agentId,
        toolCallId: agent.toolCallId,
        status,
      });
    }
  }

  private scheduleQuiesce(): void {
    if (this.quiesceTimer) clearTimeout(this.quiesceTimer);
    this.quiesceTimer = setTimeout(() => {
      this.quiesceTimer = null;
      if (!this.machine.agentTurnActive) return;
      this.transcript.settleTurn({ kind: 'done', reason: 'quiesced' });
      this.emitTranscriptChanged();
      this.applyEvent({ type: 'AgentActivity', active: false });
    }, 250);
  }

  private clearQuiesce(): void {
    if (!this.quiesceTimer) return;
    clearTimeout(this.quiesceTimer);
    this.quiesceTimer = null;
  }

  private context(): SessionMachineContext {
    return {
      modeIds: this.transcript.config.modeOptions?.available.map((mode) => mode.id) ?? [],
      configOptionIds: [
        ...(this.transcript.config.modelOptions
          ? [this.transcript.config.modelOptions.configId]
          : []),
        ...(this.transcript.config.efforts ? [this.transcript.config.efforts.configId] : []),
        ...(this.transcript.config.collaborationModeOptions
          ? [this.transcript.config.collaborationModeOptions.configId]
          : []),
      ],
    };
  }

  private configIdForDimension(dimension: ConfigDimension): string | null {
    switch (dimension) {
      case 'model':
        return this.transcript.config.modelOptions?.configId ?? null;
      case 'effort':
        return this.transcript.config.efforts?.configId ?? null;
      case 'collaborationMode':
        return this.transcript.config.collaborationModeOptions?.configId ?? null;
    }
  }

  private isTranscriptEvent(event: NormalizedEvent): boolean {
    switch (event.kind) {
      case 'message':
      case 'thinking':
      case 'tool_call':
      case 'tool_update':
      case 'subagent':
      case 'search':
      case 'mcp_tool':
      case 'web_fetch':
      case 'plan':
        return true;
      default:
        return false;
    }
  }

  private isIdleAgentTranscriptEvent(event: NormalizedEvent): boolean {
    return (
      this.machine.phase.kind === 'ready' &&
      this.transcript.advancesForeground(event) &&
      !(event.kind === 'message' && event.role === 'user')
    );
  }

  private canAcceptTranscriptEvent(): boolean {
    return (
      this.machine.phase.kind === 'working' ||
      this.machine.phase.kind === 'replaying' ||
      this.machine.phase.kind === 'ready' ||
      this.machine.agentTurnActive
    );
  }

  private buildPermissionToolCall(
    requestId: string,
    rawToolCall: RequestPermissionRequest['toolCall'] | undefined
  ): ToolCallItem {
    const activeTurn = this.transcript.activeTurn;
    const toolCallId = rawToolCall?.toolCallId ?? requestId;
    if (activeTurn) {
      const id = makeToolId(activeTurn.id, toolCallId);
      const existing = findToolCall(activeTurn.items, id, toolCallId);
      if (existing) return structuredClone(existing);
    }

    return createToolCallItem({
      id: activeTurn ? makeToolId(activeTurn.id, toolCallId) : `permission:${toolCallId}`,
      seq: 0,
      toolCallId,
      title: rawToolCall?.title ?? 'Permission request',
      toolKind: rawToolCall?.kind ?? null,
      status: 'pending',
      parentToolCallId: undefined,
    });
  }

  private emitTranscriptChanged(): void {
    this.deps.callbacks?.onTranscriptChanged?.();
  }
}

function findToolCall(
  items: Array<ToolNode | { kind: string; id: string }>,
  id: string,
  toolCallId: string
): ToolCallItem | undefined {
  for (const item of items) {
    if (item.kind.endsWith('-tool-call') && 'toolCallId' in item) {
      if (item.id === id || item.toolCallId === toolCallId) return item as ToolCallItem;
      const found = findToolCall((item as ToolCallItem).children ?? [], id, toolCallId);
      if (found) return found;
    } else if (item.kind === 'tool-group' && 'children' in item) {
      const found = findToolCall(item.children as ToolNode[], id, toolCallId);
      if (found) return found;
    }
  }
  return undefined;
}

function machineOutcome(
  outcome: TranscriptTurnOutcome
): { kind: 'stopped'; stopReason: StopReason } | { kind: 'errored' } {
  if (outcome.kind === 'error') return { kind: 'errored' };
  if (outcome.kind === 'cancelled') return { kind: 'stopped', stopReason: 'cancelled' };
  return { kind: 'stopped', stopReason: toStopReason(outcome.reason) };
}

function outcomeFromStopReason(stopReason: StopReason): TranscriptTurnOutcome {
  if (stopReason === 'cancelled') return { kind: 'cancelled', reason: stopReason };
  return { kind: 'done', reason: stopReason };
}

/** How often a newer `activity.lastActivityAt` alone republishes session state. */
export const ACTIVITY_PUBLISH_INTERVAL_MS = 15_000;

function isActivityState(state: {
  lifecycle: SessionState['lifecycle'];
  agentTurnActive: boolean;
}): boolean {
  return state.lifecycle === 'working' || state.lifecycle === 'cancelling' || state.agentTurnActive;
}

function isSessionStateEffect(effect: Effect): boolean {
  return (
    effect.type === 'state' ||
    effect.type === 'permissionRequest' ||
    effect.type === 'permissionResolved'
  );
}

function toStopReason(reason: TranscriptTurnOutcome['reason']): StopReason {
  switch (reason) {
    case 'cancelled':
    case 'end_turn':
    case 'max_tokens':
    case 'max_turn_requests':
    case 'refusal':
      return reason;
    default:
      return 'end_turn';
  }
}

/** JSON-RPC "Method not found" (-32601), as raised by the ACP SDK for an unimplemented method. */
function isMethodNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === -32601
  );
}

export { SESSION_PLAN_ID };
