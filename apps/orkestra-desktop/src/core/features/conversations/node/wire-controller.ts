import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open as fsOpen, realpath as fsRealpath, stat as fsStat } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  basename,
  extname,
  isAbsolute,
  join as joinPath,
  posix as posixPath,
  resolve as resolvePath,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatHostRef,
  hostRef,
  isLocalHostRef,
  LOCAL_HOST_REF,
  parseHostRef,
  sshConnectionIdOf,
  type HostRef,
  type SerializedHostRef,
} from '@orkestra/core/primitives/host/api';
import type {
  ResolvedConfiguration,
  SessionConfigState,
  SessionState,
} from '@orkestra/core/runtimes/acp/api';
import { acpErr } from '@orkestra/core/runtimes/acp/api/client';
import { gitErr } from '@orkestra/core/runtimes/git/api';
import { err, ok, toSerializedError, type Result } from '@orkestra/shared';
import type { Scope } from '@orkestra/shared/concurrency';
import type { Logger } from '@orkestra/shared/logger';
import type { LiveSource } from '@orkestra/wire/rpc';
import { createController, type CallMeta, type Controller } from '@orkestra/wire/rpc';
import { and, eq } from 'drizzle-orm';
import { conversationRegistryTable as conversations } from '@core/features/conversations/api/node/registry';
import { liveConversations } from '@core/features/conversations/api/node/registry';
import { createConversationOperations } from '@core/features/conversations/node/controller';
import type { CompensationRunner } from '@core/features/conversations/node/createConversation';
import {
  setConversationAcpConfigOption,
  type AcpPersistedConfigKey,
} from '@core/features/conversations/node/set-acp-config-option';
import { emitLifecycleHookEvent } from '@core/features/lifecycle-hooks/api/node/hook-event-bus';
import {
  OrchestraService,
  type OrchestraServiceDeps,
  type PendingPermission,
} from '@core/features/orchestra/api/node/orchestra-service';
import { WorkflowService } from '@core/features/orchestra/api/node/workflow-service';
import { createWorkflowWorkerPort } from '@core/features/orchestra/api/node/workflow-worker-port';
import {
  cappedOrchestraEffort,
  exceedsHighOrchestraEffort,
  pickEffortOption,
} from '@core/features/orchestra/api/orchestra-models';
import type { ProjectMemoryPromptSource } from '@core/features/project-memory/api';
import type { ProjectAttachmentError } from '@core/features/projects/api';
import {
  requireAttachedProjectOrThrow,
  withAttachedProject,
} from '@core/features/projects/api/node/attached-project';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import {
  autoTitleTaskFromPrompt,
  firstUserMessageText,
  deriveBranchSlugFromTitle,
} from '@core/features/tasks/api/node/auto-title-task';
import type { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import type { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';
import type { UsageLimitsReader } from '@core/features/usage-limits/api/usage-limits';
import { createPortAgentExecutor } from '@core/features/workflows/api/node/agent-executor';
import { createTaskLookups } from '@core/features/workflows/api/node/host-wiring';
import {
  createHostedCodeWorkflowService,
  type CodeWorkflowService,
  type CodeWorkflowsHostOptions,
} from '@core/features/workflows/api/node/service';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import type { IndexConversationMessagesInput } from '@core/primitives/search/api';
import type { SshClientProxy } from '@core/primitives/ssh/api/node/ssh-client-proxy';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import type { ConversationMcpServerProvider } from '@core/services/agent-tools/api/agent-tools';
import type { AgentToolsBridgeHost } from '@core/services/agent-tools/node/agent-tools-host';
import type { AppDb } from '@core/services/app-db/node/db';
import { tasks } from '@core/services/app-db/node/schema';
import {
  prepareTerminalFiles,
  type TerminalFileSources,
} from '@core/services/attachments/node/prepare-terminal-files';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import { conversationsContract, MEDIA_PREVIEW_MAX_CHUNK_BYTES } from '../api';
import {
  throwConversationsRuntimeResolveError,
  type ConversationsAcpStartInput,
  type ConversationsHostRuntimesClient,
  type ConversationsRuntimeBroker,
  type ConversationsRuntimeResolveError as RuntimeResolveError,
} from '../api/runtime-adapter';
import {
  pruneContextHandoffTranscripts,
  registryLastUsedAt,
  runtimeTranscriptRetentionFiles,
  TranscriptRetentionScheduler,
} from './context-handoff-transcript-retention';
import {
  withCheckpointSelector,
  deleteConversationCheckpoints,
  checkpointSelector,
  takePromptCheckpoint,
} from './conversation-checkpoints';
import {
  conversationLifecycleLock,
  assertConversationNotSwitching,
} from './conversation-lifecycle-lock';
import { collectConversationMcpServers } from './conversation-mcp-servers';
import { conversationWireEvents } from './event-host';
import { HandoffPersistenceService } from './handoff-persistence';
import {
  assertProviderAllowedByPolicy,
  clampPermissionSelectionToPolicy,
  permissionModeDenial,
} from './managed-permission-policy';
import { EXTRA_DIRS_ENV_KEY } from '@core/features/conversations/api/extra-dirs';
import { ConversationLoopService } from '@core/features/conversations/node/conversation-loop-service';
import { ConversationExtraDirsStore } from '@core/features/conversations/node/extra-dirs-store';
import { SideChatService, sideChatPage, type SideChatPort } from './side-chat-service';
import { switchConversationView } from './switch-conversation-view';
import { ConversationTranscriptCache } from './transcript-cache';

/** How long a conductor tool call waits for a usage refresh before treating usage as unknown. */
const USAGE_WAIT_MS = 4_000;

type ConversationRuntimeTarget = Readonly<{
  conversationId: string;
  projectId: string;
  taskId: string;
  conversationType: 'pty' | 'acp';
  providerId: string | null;
  sessionId: string | null;
  model: string | null;
  modeId: string | null;
  effort: string | null;
  collaborationMode: string | null;
  workspaceId?: string;
  workspacePath?: string;
  host: HostRef;
  acpInput?: ConversationsAcpStartInput;
}>;

type WorkspaceIdentityResolver = Readonly<{
  resolve(workspaceId: string): Promise<{ host: HostRef; path: string } | null>;
}>;

type ConversationRuntimeHooks = Readonly<{
  persistAcpConfigOption(
    target: ConversationRuntimeTarget,
    key: AcpPersistedConfigKey,
    value: string | null
  ): Promise<void>;
  recordTuiInput(target: ConversationRuntimeTarget): Promise<void>;
}>;

export type CreateConversationsWireControllerOptions = Readonly<{
  db: AppDb;
  terminalFileSources: TerminalFileSources;
  runtimes: ConversationsRuntimeBroker;
  workspaceIdentity: WorkspaceIdentityResolver;
  resolveTarget?: (conversationId: string) => Promise<ConversationRuntimeTarget>;
  hooks?: ConversationRuntimeHooks;
  getProviderEnv?: (providerId: string) => Promise<Record<string, string> | undefined>;
  sideChat?: SideChatPort;
  generateTaskTitle?: (prompt: string) => Promise<string | null>;
  sessionLaunchContexts: Pick<TaskSessionLaunchContextResolver, 'resolve'>;
  /** Çalışma alanı henüz hazırlanmamış görevlerde (ör. mobil/saat/Hey Sovra) otomatik hazırlık tetikler. */
  provisionTaskWorkspace?: (taskId: string) => Promise<void>;
  logger: Logger;
  projects: Pick<ProjectAttachmentManager, 'requireAttached'>;
  telemetry: TelemetryService;
  taskSessions: Pick<TaskSessionManager, 'getTask'>;
  withCompensation: CompensationRunner;
  hostIsReachable: (hostRef: SerializedHostRef) => boolean;
  /** Orkestra conductor/worker mode; orchestra procedures are disabled when omitted. */
  orchestra?: Readonly<{
    dataDirectory: string;
    electronExecutable: string;
    scope: Scope;
    getSshProxy?: (connectionId: string) => SshClientProxy | undefined;
    /** Shared agent tools plumbing (RPC server, bridge, SSH reverse tunnels). */
    agentTools?: AgentToolsBridgeHost;
    /** Subscription usage cache; lets the conductor avoid agents whose quota is nearly spent. */
    usage?: UsageLimitsReader;
  }>;
  /**
   * Conversation-scoped MCP servers added to every ACP session at attach time (e.g. the
   * Orkestra in-app browser). A failing provider never blocks the session; it is left out.
   */
  conversationMcpServers?: readonly ConversationMcpServerProvider[];
  /** Kod iş akışları (`~/.orkestra/workflows`); ajan adımları Orkestra işçi portunu kullanır. */
  codeWorkflows?: CodeWorkflowsHostOptions;
  /**
   * Ortak proje hafızası: ayarı açık projelerde, ilk (başlangıç) prompt'una dizin bloğunu gizli
   * bağlam olarak ekler. Başlangıç prompt'u olmayan sohbetlerde blok arayüzün ilk mesajına eklenir.
   */
  projectMemory?: ProjectMemoryPromptSource;
  /** Geçmiş yüklendiğinde tüm sohbet mesajlarını tam metin arama indeksine aktarır. */
  onIndexConversationMessages?: (input: IndexConversationMessagesInput) => void;
  /** Gönderilen veya sayfalı yüklenen tekil sohbet mesajını arama indeksine ekler. */
  onAppendConversationMessage?: (input: {
    conversationId: string;
    projectId: string;
    taskId: string;
    conversationTitle?: string;
    message: { itemId: string; role: string; content: string; createdAt?: number };
  }) => void;
  /**
   * Uzak (SSH) çalışma alanındaki sohbetlerin dosyalarını telefona sunmak için o hostun dosya
   * erişimi. Yoksa telefon yalnızca bu Mac'teki yolları okuyabilir.
   */
  remoteMedia?: ConversationRemoteMedia;
  /** Başarılı her prompt turunu yerel kullanım defterine işler. */
  onRecordTurnUsage?: (input: {
    conversationId: string;
    projectId?: string;
    providerId: string;
    model?: string;
  }) => void;
  /**
   * Huawei gibi SSH makinelerinde çalışan sohbetlerin prompt'una eklenecek Colab kuralı. Colab
   * durumu bu Mac'te tutulduğundan uzak oturum onu kendisi göremez; Colab kapalıysa undefined.
   */
  remoteColabPolicy?: (providerId: string, promptText: string) => string | undefined;
}>;

export function createConversationsWireController(
  options: CreateConversationsWireControllerOptions
): Controller {
  const resolveBaseTarget =
    options.resolveTarget ??
    ((conversationId) =>
      resolveConversationRuntimeTarget(
        conversationId,
        options.workspaceIdentity,
        options.db,
        options.getProviderEnv,
        options.sessionLaunchContexts,
        options.provisionTaskWorkspace
      ));
  let orchestra: OrchestraService | null = null;
  let workflows: WorkflowService | null = null;
  let codeWorkflows: CodeWorkflowService | null = null;
  const extraDirsStore = new ConversationExtraDirsStore({
    dataDirectory: options.orchestra?.dataDirectory,
  });
  // Conductor conversations get the Orkestra MCP bridge so they can manage workers. On remote
  // hosts the bridge reaches this machine's RPC endpoint through an SSH reverse tunnel.
  const resolveTarget = async (conversationId: string): Promise<ConversationRuntimeTarget> => {
    const resolved = await resolveBaseTarget(conversationId);
    if (!resolved.acpInput) return resolved;
    const extraDirs = extraDirsStore.list(conversationId);
    let acpInput = resolved.acpInput;
    if (extraDirs.length > 0) {
      acpInput = {
        ...acpInput,
        env: {
          ...(acpInput.env ?? {}),
          [EXTRA_DIRS_ENV_KEY]: JSON.stringify(extraDirs),
        },
      };
    }
    if (orchestra) {
      const mcpServers = await orchestra.conductorMcpServers(conversationId, resolved.host);
      if (mcpServers) {
        acpInput = { ...acpInput, mcpServers };
      }
    }
    return acpInput === resolved.acpInput ? resolved : { ...resolved, acpInput };
  };
  const hooks = options.hooks ?? createDefaultRuntimeHooks(options);
  const handoffPersistence = new HandoffPersistenceService(options.db);
  const transcriptRetention = new TranscriptRetentionScheduler();
  const transcriptCache = new ConversationTranscriptCache(options.db);
  // Conversations whose next first history page follows a confirmed "continue with a new session".
  const freshSessionRequests = new Set<string>();
  transcriptCache.schedulePrewarm();
  const sideChat = options.sideChat ? new SideChatService(options.sideChat) : null;
  const requireSideChat = async (conversationId: string) => {
    if (!sideChat) throw new Error('Yan sohbet bu sunucuda kullanılamıyor.');
    const row = await options.db
      .select({
        type: conversations.type,
        taskId: conversations.taskId,
        projectId: conversations.projectId,
      })
      .from(conversations)
      .where(and(eq(conversations.id, conversationId), liveConversations()))
      .get();
    if (!row?.taskId || !row.projectId || row.type !== 'acp') throw new Error('Sohbet bulunamadı.');
    return sideChat;
  };
  const conversationOperations = createConversationOperations({
    db: options.db,
    taskSessions: options.taskSessions,
    telemetry: options.telemetry,
    withCompensation: options.withCompensation,
    runtimes: options.runtimes,
    hostIsReachable: options.hostIsReachable,
    workspaceIdentity: options.workspaceIdentity,
  });
  const target = (conversationId: string) => resolveTarget(conversationId);
  // The phone asks for media in ~2 MiB blocks; where a conversation's files live does not change
  // between blocks, so its host/workspace is resolved once per short window (no MCP wiring).
  const mediaLocations = new Map<
    string,
    { at: number; value: Promise<Pick<ConversationRuntimeTarget, 'host' | 'workspacePath'> | null> }
  >();
  const mediaLocation = (conversationId: string) => {
    const now = Date.now();
    const cached = mediaLocations.get(conversationId);
    if (cached && now - cached.at < MEDIA_LOCATION_TTL_MS) return cached.value;
    if (mediaLocations.size > 256) mediaLocations.clear();
    const value = resolveBaseTarget(conversationId).then(
      ({ host, workspacePath }) => ({ host, workspacePath }),
      () => {
        // A failed lookup is not remembered; the next block tries again.
        if (mediaLocations.get(conversationId)?.value === value) {
          mediaLocations.delete(conversationId);
        }
        return null;
      }
    );
    mediaLocations.set(conversationId, { at: now, value });
    return value;
  };
  const remoteMediaCache = new RemoteMediaResolveCache();
  // MCP servers are fixed when the session materializes, so they only matter at attach.
  const attachTarget = async (conversationId: string) =>
    withRemoteColabInitialPrompt(
      options,
      await withProjectMemoryContext(
        options,
        await withConversationMcpServers(
          options,
          applyManagedPolicyToAttachTarget(await target(conversationId))
        )
      )
    );
  const run = <T, E>(
    conversationId: string,
    work: (
      client: ConversationsHostRuntimesClient,
      target: ConversationRuntimeTarget
    ) => Promise<Result<T, E>>
  ) => withConversationRuntime(options, target(conversationId), work);

  // Conversations whose checkpoint failure was already logged; keeps a broken worktree quiet.
  const checkpointWarnings = new Set<string>();
  const readAcpSessionState = async (conversationId: string) => {
    try {
      const source = await resolveConversationRuntimeSource(
        options,
        target(conversationId),
        (client) => client.acp.session.state({ conversationId }, 'state').asLiveSource()
      );
      return (await source.snapshot()).data as SessionState | null;
    } catch {
      return null;
    }
  };
  // Checkpoint refs live in the worktree's repository; deleting a conversation drops its refs.
  const prepareCheckpointCleanup = async (conversationId: string): Promise<() => Promise<void>> => {
    let runtimeTarget: ConversationRuntimeTarget;
    try {
      runtimeTarget = await resolveBaseTarget(conversationId);
    } catch {
      return async () => {};
    }
    return async () => {
      const runtime = await options.runtimes.client(runtimeTarget.host).catch(() => null);
      await deleteConversationCheckpoints(
        runtime?.success ? runtime.data.git : undefined,
        runtimeTarget,
        options.logger,
        checkpointWarnings
      );
    };
  };

  if (options.orchestra) {
    const attachAcp = (conversationId: string) =>
      conversationLifecycleLock.runExclusive(conversationId, async () => {
        const runtimeTarget = await attachTarget(conversationId);
        const input = runtimeTarget.acpInput;
        if (!input) throw missingAcpInputError(runtimeTarget);
        return withConversationRuntime(options, Promise.resolve(runtimeTarget), (client) =>
          client.acp.attach(input)
        );
      });
    // Workers are observed through the same live session models the renderer subscribes to.
    const readSessionState = async (conversationId: string) => {
      const source = await resolveConversationRuntimeSource(
        options,
        target(conversationId),
        (client) => client.acp.session.state({ conversationId }, 'state').asLiveSource()
      );
      return (await source.snapshot()).data as SessionState | null;
    };
    const readSessionConfig = async (conversationId: string) => {
      const source = await resolveConversationRuntimeSource(
        options,
        target(conversationId),
        (client) => client.acp.session.state({ conversationId }, 'config').asLiveSource()
      );
      return (await source.snapshot()).data as SessionConfigState | null;
    };
    // Usage is read on the conductor's host: workers run in the same task, on the same machine.
    const usageFor =
      (usage: UsageLimitsReader) => async (conversationId: string, providerIds: string[]) =>
        usage.peek((await resolveBaseTarget(conversationId)).host, providerIds, USAGE_WAIT_MS);
    const orchestraDeps: OrchestraServiceDeps = {
      dataDirectory: options.orchestra.dataDirectory,
      electronExecutable: options.orchestra.electronExecutable,
      ...(options.orchestra.getSshProxy ? { getSshProxy: options.orchestra.getSshProxy } : {}),
      ...(options.orchestra.agentTools ? { agentTools: options.orchestra.agentTools } : {}),
      ...(options.orchestra.usage ? { providerUsage: usageFor(options.orchestra.usage) } : {}),
      logger: options.logger,
      createConversation: async (params) => {
        const result = await withAttachedProject(options.projects, params.projectId, async () =>
          ok(await conversationOperations.createConversation(params))
        );
        if (!result.success) throw new Error(`Konuşma oluşturulamadı: ${result.error.type}`);
        return result.data;
      },
      // Same verb as the user's delete: kills any live session, then removes the row.
      deleteConversation: ({ projectId, taskId, conversationId }) =>
        conversationOperations.deleteConversation(projectId, taskId, conversationId),
      attach: attachAcp,
      sendPrompt: (input) =>
        run(input.conversationId, (client, runtimeTarget) =>
          client.acp.sendPrompt(withRemoteColabPolicy(options, input, runtimeTarget), {
            timeoutMs: 0,
          })
        ),
      cancelTurn: (conversationId) =>
        run(conversationId, (client) => client.acp.cancelTurn({ conversationId })),
      deleteQueuedPrompt: (input) =>
        run(input.conversationId, (client) => client.acp.deleteQueuedPrompt(input)),
      terminate: (conversationId) =>
        run(conversationId, (client) => client.acp.terminate({ conversationId })),
      loadHistory: (conversationId, limit) =>
        run(conversationId, (client) => client.acp.loadHistory({ conversationId, limit })),
      sessionState: async (conversationId) => {
        try {
          const state = await readSessionState(conversationId);
          if (!state) return null;
          return {
            lifecycle: state.lifecycle,
            suspended: state.suspended === true,
            isGenerating: state.isGenerating,
            queuedPromptIds: state.queuedPrompts.map((prompt) => prompt.id),
          };
        } catch {
          return null;
        }
      },
      conductorConfiguration: async (conversationId) => {
        const { acpInput } = await resolveBaseTarget(conversationId);
        const config = await readSessionConfig(conversationId).catch(() => null);
        const effortSelection = config?.efforts?.selected;
        const effortLabel = config?.efforts?.available.find(
          ({ id }) => id === effortSelection
        )?.name;
        return {
          model: config?.modelOptions?.selected ?? acpInput?.model ?? null,
          effort: cappedOrchestraEffort(effortSelection) ?? effortLabel ?? acpInput?.effort ?? null,
        };
      },
      sessionModel: async (conversationId) => {
        const state = await readSessionState(conversationId);
        // A suspended session presents the configured model, not the one the provider runs.
        if (
          !state ||
          state.suspended ||
          !['ready', 'working', 'cancelling'].includes(state.lifecycle)
        ) {
          throw new Error(`ACP session is not active (${state?.lifecycle ?? 'unknown'})`);
        }
        const models = (await readSessionConfig(conversationId))?.modelOptions;
        if (!models) return null;
        return {
          selected: models.selected,
          available: models.available.map(({ id, name, description }) => ({
            id,
            name,
            ...(description ? { description } : {}),
          })),
        };
      },
      pendingPermissions: async (conversationId) => {
        try {
          const state = await readSessionState(conversationId);
          return (state?.pendingPermissions ?? []) satisfies PendingPermission[];
        } catch {
          return null;
        }
      },
      resolvePermission: (input) =>
        run(input.conversationId, (client) => client.acp.resolvePermission(input)),
      setEffort: async (conversationId, effort, capAtHigh = true) => {
        const runtimeTarget = await target(conversationId);
        const source = await resolveConversationRuntimeSource(
          options,
          Promise.resolve(runtimeTarget),
          (client) => client.acp.session.state({ conversationId }, 'config').asLiveSource()
        );
        const snapshot = await source.snapshot();
        const config = snapshot.data as SessionConfigState | null;
        const efforts = config?.efforts;
        const current = efforts?.available.find(({ id }) => id === efforts.selected);
        const currentAboveHigh =
          exceedsHighOrchestraEffort(efforts?.selected) ||
          exceedsHighOrchestraEffort(current?.name);
        const option = pickEffortOption(efforts?.available ?? [], effort, capAtHigh);
        if (!option) {
          if (capAtHigh && currentAboveHigh) {
            throw new Error('Sağlayıcı, işçinin eforunu yüksek veya altına indiremiyor.');
          }
          return capAtHigh ? (current?.name ?? efforts?.selected ?? null) : null;
        }
        const result = await withConversationRuntime(
          options,
          Promise.resolve(runtimeTarget),
          (client) => client.acp.setOption({ conversationId, key: 'effort', value: option.id })
        );
        if (!result.success) {
          if (capAtHigh && currentAboveHigh) {
            throw new Error('İşçinin eforu yüksek veya altına indirilemedi.');
          }
          return capAtHigh ? (current?.name ?? efforts?.selected ?? null) : null;
        }
        const applied = capAtHigh
          ? ((await source.snapshot()).data as SessionConfigState | null)?.efforts
          : null;
        const effectiveId = applied?.selected ?? option.id;
        const effectiveName =
          applied?.available.find(({ id }) => id === effectiveId)?.name ??
          (effectiveId === option.id ? option.name : effectiveId);
        if (
          capAtHigh &&
          (exceedsHighOrchestraEffort(effectiveId) || exceedsHighOrchestraEffort(effectiveName))
        ) {
          throw new Error('Sağlayıcı işçiyi yüksek eforun üzerinde bıraktı.');
        }
        // Persist like a manual selection so it survives reconnects.
        await hooks.persistAcpConfigOption(runtimeTarget, 'effort', effectiveId);
        return effectiveName;
      },
      setModel: async (conversationId, model) => {
        const runtimeTarget = await target(conversationId);
        const result = await withConversationRuntime(
          options,
          Promise.resolve(runtimeTarget),
          (client) => client.acp.setOption({ conversationId, key: 'model', value: model })
        );
        if (!result.success) return false;
        // Persist the provider's own option id so re-materialization applies the same model.
        await hooks.persistAcpConfigOption(runtimeTarget, 'model', model);
        return true;
      },
      resolveWorkspacePath: async (conversationId) => {
        const resolved = await resolveBaseTarget(conversationId).catch(() => null);
        if (!resolved || !isLocalHostRef(resolved.host)) return null;
        return resolved.workspacePath ?? null;
      },
    };
    const workflowPortDeps = {
      ...orchestraDeps,
      resolveTaskWorkspacePath: async (projectId: string, taskId: string) => {
        const [taskRow] = await options.db
          .select({ workspaceId: tasks.workspaceId })
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)))
          .limit(1);
        if (!taskRow?.workspaceId) return null;
        const identity = await options.workspaceIdentity.resolve(taskRow.workspaceId);
        if (!identity || !isLocalHostRef(identity.host)) return null;
        return identity.path ?? null;
      },
    };
    orchestra = new OrchestraService(orchestraDeps);
    // Deterministic workflows reuse the same host functions; no conductor LLM is involved.
    workflows = new WorkflowService({
      dataDirectory: options.orchestra.dataDirectory,
      logger: options.logger,
      createPort: (context) => createWorkflowWorkerPort(workflowPortDeps, context),
    });
    const service = orchestra;
    const workflowService = workflows;
    options.orchestra.scope.add(() => service.dispose());
    options.orchestra.scope.add(() => workflowService.dispose());
    if (options.codeWorkflows) {
      codeWorkflows = createHostedCodeWorkflowService({
        host: options.codeWorkflows,
        dataDirectory: options.orchestra.dataDirectory,
        logger: options.logger,
        agents: createPortAgentExecutor({
          ...createTaskLookups(options.db),
          createPort: (context) => createWorkflowWorkerPort(orchestraDeps, context),
        }),
        scope: options.orchestra.scope,
      });
    }
  }
  const loopService = new ConversationLoopService({
    logger: options.logger,
    ...(options.orchestra?.dataDirectory
      ? { storagePath: joinPath(options.orchestra.dataDirectory, 'conversation-loops.json') }
      : {}),
    isConversationBusy: async (conversationId) => {
      try {
        const state = await readAcpSessionState(conversationId);
        return Boolean(state && (state.isGenerating || state.lifecycle === 'working'));
      } catch {
        return false;
      }
    },
    dispatchPrompt: async (conversationId, promptText) => {
      const attached = await conversationLifecycleLock.runExclusive(conversationId, async () => {
        const runtimeTarget = await attachTarget(conversationId);
        const input = runtimeTarget.acpInput;
        if (!input) throw missingAcpInputError(runtimeTarget);
        return withConversationRuntime(options, Promise.resolve(runtimeTarget), (client) =>
          client.acp.attach(input)
        );
      });
      if (!attached.success) {
        return { ok: false, error: 'Sohbet oturumuna bağlanılamadı.' };
      }
      const sent = await run(conversationId, (client, runtimeTarget) =>
        client.acp.sendPrompt(
          withRemoteColabPolicy(
            options,
            {
              conversationId,
              promptId: randomUUID(),
              prompt: { text: promptText },
            },
            runtimeTarget
          ),
          { timeoutMs: 0 }
        )
      );
      return sent.success ? { ok: true } : { ok: false, error: 'Zamanlanmış mesaj gönderilemedi.' };
    },
  });
  options.orchestra?.scope.add(() => loopService.dispose());

  const requireCodeWorkflows = (): CodeWorkflowService => {
    if (!codeWorkflows) throw new Error('Workflows are not available in this environment');
    return codeWorkflows;
  };
  const requireWorkflows = (): WorkflowService => {
    if (!workflows) throw new Error('İş akışları bu ortamda kullanılamıyor');
    return workflows;
  };
  const requireOrchestra = (): OrchestraService => {
    if (!orchestra) throw new Error('Orkestra bu ortamda kullanılamıyor');
    return orchestra;
  };

  const acpSessions = forwardLiveModel(conversationsContract.acp.sessions, (key, name) =>
    resolveProjectRuntimeSource(
      options,
      key.projectId,
      Promise.resolve(parseHostRef(key.host)),
      (client) => client.acp.sessions.state(undefined, name).asLiveSource()
    )
  );
  const acpSession = forwardLiveModel(conversationsContract.acp.session, (key, name) =>
    resolveConversationRuntimeSource(options, target(key.conversationId), (client) =>
      client.acp.session.state(key, name).asLiveSource()
    )
  );
  const tuiSessions = forwardLiveModel(conversationsContract.tui.sessions, (key, name) =>
    resolveProjectRuntimeSource(
      options,
      key.projectId,
      Promise.resolve(parseHostRef(key.host)),
      (client) => client.tuiAgents.sessions.state(undefined, name).asLiveSource()
    )
  );

  return createController(conversationsContract, {
    extraDirs: {
      list: ({ conversationId }) => ({ dirs: extraDirsStore.list(conversationId) }),
      add: ({ conversationId, path, skipLocalCheck }) =>
        extraDirsStore.add(conversationId, path, { skipLocalCheck }),
      remove: ({ conversationId, path }) => ({
        dirs: extraDirsStore.remove(conversationId, path),
      }),
    },
    loops: {
      list: ({ conversationId }) => loopService.list(conversationId),
      create: (input) => loopService.create(input),
      pause: ({ id }) => loopService.pause(id),
      resume: ({ id }) => loopService.resume(id),
      cancel: ({ id }) => loopService.cancel(id),
      cancelAll: ({ conversationId }) => ({
        cancelled: loopService.cancelForConversation(conversationId),
      }),
      triggerNow: ({ id }) => loopService.triggerNow(id),
    },
    orchestra: {
      register: (input) =>
        withAttachedProject(options.projects, input.projectId, async () =>
          ok(await requireOrchestra().register(input))
        ).then((result) => {
          if (!result.success) throw new Error(`Proje bağlı değil: ${result.error.type}`);
        }),
      get: ({ conversationId }) => orchestra?.get(conversationId) ?? Promise.resolve(null),
      conductorContext: ({ conversationId }) =>
        orchestra?.conductorContext(conversationId) ?? Promise.resolve(null),
      board: ({ conversationId }) => orchestra?.board(conversationId) ?? Promise.resolve([]),
      postBoard: (input) => requireOrchestra().postBoard(input),
      mergeWorker: (input) => requireOrchestra().mergeWorker(input),
      mergeAllWorkers: (input) => requireOrchestra().mergeAllWorkers(input),
      cancelWorker: (input) => requireOrchestra().cancelWorker(input),
    },
    workflows: {
      list: () => requireWorkflows().list(),
      save: ({ workflow }) => requireWorkflows().save(workflow),
      delete: ({ id }) => requireWorkflows().delete(id),
      startRun: async (input) => {
        const attached = await withAttachedProject(options.projects, input.projectId, async () =>
          ok(await requireWorkflows().startRun(input))
        );
        if (!attached.success) {
          return { ok: false as const, errors: [`Proje bağlı değil: ${attached.error.type}`] };
        }
        return attached.data;
      },
      getRun: ({ runId }) => requireWorkflows().getRun(runId),
      listRuns: ({ taskId }) => requireWorkflows().listRuns(taskId),
      cancelRun: ({ runId }) => requireWorkflows().cancelRun(runId),
    },
    codeWorkflows: {
      status: () => requireCodeWorkflows().status(),
      listRuns: ({ limit }) => requireCodeWorkflows().listRuns(limit),
      getRun: ({ runId }) => requireCodeWorkflows().getRun(runId),
      start: (input) => requireCodeWorkflows().start(input),
      answer: (input) => requireCodeWorkflows().answer(input),
      pause: ({ runId }) => requireCodeWorkflows().pause(runId),
      resume: ({ runId }) => requireCodeWorkflows().resume(runId),
      cancel: ({ runId, reason }) => requireCodeWorkflows().cancel(runId, reason),
      hooks: () => requireCodeWorkflows().hooks(),
      openFolder: () => requireCodeWorkflows().openFolder(),
    },
    attachments: {
      prepareLocalFiles: ({ conversationId, sources }, meta) =>
        run(conversationId, (client, target) =>
          prepareTerminalFiles({
            host: target.host,
            sources,
            localFiles: options.terminalFileSources,
            upload: (file) =>
              client.conversations.attachments.upload({ conversationId }, file, callOptions(meta)),
            remove: (attachmentId) =>
              client.conversations.attachments.delete({ conversationId, attachmentId }),
            signal: meta.signal,
            logger: options.logger,
          })
        ),
      upload: ({ conversationId }, file, meta) =>
        run(conversationId, (client) =>
          client.conversations.attachments.upload({ conversationId }, file, callOptions(meta))
        ),
      download: ({ conversationId, attachmentId }, meta) =>
        openAttachmentDownload(options, target(conversationId), attachmentId, callOptions(meta)),
      delete: ({ conversationId, attachmentId }, meta) =>
        run(conversationId, (client) =>
          client.conversations.attachments.delete(
            { conversationId, attachmentId },
            callOptions(meta)
          )
        ),
    },
    sideChat: {
      get: async ({ conversationId, before }) =>
        sideChatPage(await (await requireSideChat(conversationId)).get(conversationId), before),
      clear: async ({ conversationId }) =>
        (await requireSideChat(conversationId)).clear(conversationId),
      send: async ({ conversationId, text }) =>
        sideChatPage(
          await (
            await requireSideChat(conversationId)
          ).send(conversationId, text, async () => {
            const { turns } = await transcriptCache.readInstantTranscript(conversationId);
            return turns
              .slice(-4)
              .flatMap(({ items }) => items)
              .flatMap((item) =>
                item.kind === 'message' && (item.role === 'user' || item.role === 'assistant')
                  ? [
                      `${item.role === 'user' ? 'Kullanıcı' : 'Asistan'}: ${item.text.slice(0, 600)}`,
                    ]
                  : []
              )
              .join('\n')
              .slice(-3000);
          })
        ),
    },
    getConversations: () => conversationOperations.getConversations(),
    createConversation: (input) =>
      withAttachedProject(options.projects, input.projectId, async () =>
        ok(await conversationOperations.createConversation(input))
      ),
    deleteConversation: async ({ projectId, taskId, conversationId }) => {
      const cleanup = await prepareCheckpointCleanup(conversationId);
      extraDirsStore.deleteConversation(conversationId);
      loopService.deleteForConversation(conversationId);
      await conversationOperations.deleteConversation(projectId, taskId, conversationId);
      transcriptCache.remove(conversationId);
      await cleanup();
    },
    switchView: async ({ conversationId, type, stopUnobservedTerminal }) => {
      const resolved = await target(conversationId);
      requireAttachedProjectOrThrow(options.projects, resolved.projectId);
      return switchConversationView(options, conversationId, type, stopUnobservedTerminal);
    },
    hydrateConversation: ({ projectId, taskId, conversationId, initialSize }) =>
      withAttachedProject(options.projects, projectId, async () => {
        await conversationOperations.hydrateConversation(
          projectId,
          taskId,
          conversationId,
          initialSize
        );
        return ok<void>();
      }),
    dehydrateConversation: ({ projectId, taskId, conversationId }) =>
      withAttachedProject(options.projects, projectId, async () => {
        await conversationOperations.dehydrateConversation(projectId, taskId, conversationId);
        return ok<void>();
      }),
    renameConversation: ({ conversationId, name }) =>
      conversationOperations.renameConversation(conversationId, name),
    getConversationsForTask: ({ projectId, taskId }) =>
      conversationOperations.getConversationsForTask(projectId, taskId),
    getConversationsForProject: ({ projectId }) =>
      conversationOperations.getConversationsForProject(projectId),
    markConversationSeen: ({ conversationId }) =>
      conversationOperations.markConversationSeen(conversationId),
    listHostConversations: (scope) => conversationOperations.listHostConversations(scope),
    linkConversationToTask: (input) => conversationOperations.linkConversationToTask(input),
    deleteHostConversation: async ({ conversationId }) => {
      const cleanup = await prepareCheckpointCleanup(conversationId);
      extraDirsStore.deleteConversation(conversationId);
      loopService.deleteForConversation(conversationId);
      await conversationOperations.deleteHostConversation(conversationId);
      transcriptCache.remove(conversationId);
      await cleanup();
    },
    listExternalSessions: ({ limit }) => conversationOperations.listExternalSessions(limit),
    readMediaPreview: async ({ conversationId, uri, offset = 0, maxBytes = 1_400_000 }) => {
      // The file lives where the conversation runs: a remote workspace's artifacts are read on
      // its SSH host (as the desktop renderer does), never looked up on this Mac.
      const runtimeTarget = await mediaLocation(conversationId);
      if (runtimeTarget && !isLocalHostRef(runtimeTarget.host)) {
        if (!options.remoteMedia) throw new Error('Uzak makinedeki dosyalar okunamıyor.');
        return readRemoteMediaPreview({
          uri,
          host: runtimeTarget.host,
          workspacePath: runtimeTarget.workspacePath,
          offset,
          maxBytes,
          media: options.remoteMedia,
          cache: remoteMediaCache,
        });
      }
      return readSafeMediaPreview({
        uri,
        workspacePath: runtimeTarget?.workspacePath,
        offset,
        maxBytes,
      });
    },
    events: conversationWireEvents,
    checkpoints: {
      list: ({ conversationId }, meta) =>
        run(conversationId, (client, runtimeTarget) =>
          withCheckpointSelector(runtimeTarget, (selector) =>
            client.git.checkout.listCheckpoints({ ...selector, conversationId }, callOptions(meta))
          )
        ),
      preview: ({ conversationId, seq }, meta) =>
        run(conversationId, (client, runtimeTarget) =>
          withCheckpointSelector(runtimeTarget, (selector) =>
            client.git.checkout.previewCheckpointRestore(
              { ...selector, conversationId, seq },
              callOptions(meta)
            )
          )
        ),
      restore: ({ conversationId, seq }, meta) =>
        run(conversationId, (client, runtimeTarget) =>
          withCheckpointSelector(runtimeTarget, async (selector) => {
            // A restore rewrites files under a running agent; the renderer also blocks it while
            // a turn is active, but the host never trusts that.
            if ((await readAcpSessionState(conversationId))?.isGenerating) {
              return gitErr.commandFailed(
                'Ajan çalışırken dosyalar geri sarılamaz. Önce durdurun.'
              );
            }
            return client.git.checkout.restoreCheckpoint(
              { ...selector, conversationId, seq },
              callOptions(meta)
            );
          })
        ),
    },
    acp: {
      attach: ({ conversationId, replaceUnloadableSession }, meta) =>
        conversationLifecycleLock.runExclusive(conversationId, async () => {
          const runtimeTarget = await attachTarget(conversationId);
          const input = runtimeTarget.acpInput;
          if (!input) throw missingAcpInputError(runtimeTarget);
          if (replaceUnloadableSession) freshSessionRequests.add(conversationId);
          else freshSessionRequests.delete(conversationId);
          return withConversationRuntime(options, Promise.resolve(runtimeTarget), (client) =>
            client.acp.attach(
              replaceUnloadableSession ? { ...input, replaceUnloadableSession } : input,
              callOptions(meta)
            )
          );
        }),
      getCachedHistory: ({ conversationId }) =>
        transcriptCache.readInstantTranscript(conversationId),
      getEarlierTurns: ({ conversationId }) => ({
        turns: transcriptCache.readEarlierTurns(conversationId),
      }),
      getPrefixTurns: ({ conversationId }) => ({
        turns: transcriptCache.readPrefixTurns(conversationId),
      }),
      savePrefixTurns: ({ conversationId, turns }) => {
        transcriptCache.savePrefixTurns(conversationId, turns);
      },
      loadHistory: async (input, meta) => {
        const runtimeTarget = await target(input.conversationId);
        return withConversationRuntime(options, Promise.resolve(runtimeTarget), async (client) => {
          const result = await client.acp.loadHistory(input, callOptions(meta));
          await persistActivatedConfiguration(hooks, runtimeTarget, result, options.logger);
          if (input.before === undefined && freshSessionRequests.delete(input.conversationId)) {
            // The user agreed to a new session: an empty first page means the runtime replaced the
            // unloadable session. Its visible turns stay, as earlier turns, apart from the new
            // history (a session that loaded after all returns its own turns and keeps the cache).
            if (result.success && !result.data.unavailable && result.data.turns.length === 0)
              transcriptCache.preserveAsEarlierTurns(input.conversationId);
          }
          if (
            result.success &&
            !result.data.unavailable &&
            input.before === undefined &&
            result.data.turns.length > 0
          ) {
            transcriptCache.save(input.conversationId, result.data.turns);
            // Geçmişi olup hâlâ yer tutucu/sağlayıcı-varsayılan adlı görevler (ör. "Claude (1)")
            // ilk kullanıcı mesajından bir kez adlandırılır; kullanıcının verdiği ada dokunulmaz.
            const firstPrompt = firstUserMessageText(result.data.turns);
            if (firstPrompt) {
              void autoTitleTaskFromPrompt(
                options.db,
                runtimeTarget.projectId,
                runtimeTarget.taskId,
                firstPrompt,
                options.generateTaskTitle
              ).catch(() => {});
            }
          }
          if (
            result.success &&
            !result.data.unavailable &&
            (options.onIndexConversationMessages || options.onAppendConversationMessage)
          ) {
            const extracted: Array<{
              itemId: string;
              role: string;
              content: string;
              createdAt?: number;
            }> = [];
            for (const turn of result.data.turns) {
              for (const item of turn.items) {
                if (item.kind === 'message' && item.text.trim()) {
                  extracted.push({
                    itemId: item.id,
                    role: item.role,
                    content: item.text,
                    ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
                  });
                }
              }
            }
            if (
              input.before === undefined &&
              result.data.nextCursor === null &&
              options.onIndexConversationMessages
            ) {
              options.onIndexConversationMessages({
                conversationId: input.conversationId,
                projectId: runtimeTarget.projectId,
                taskId: runtimeTarget.taskId,
                conversationTitle: '',
                messages: extracted,
              });
            } else if (options.onAppendConversationMessage) {
              for (const message of extracted) {
                options.onAppendConversationMessage({
                  conversationId: input.conversationId,
                  projectId: runtimeTarget.projectId,
                  taskId: runtimeTarget.taskId,
                  message,
                });
              }
            }
          }
          return result;
        });
      },
      terminate: (input, meta) =>
        run(input.conversationId, (client) => client.acp.terminate(input, callOptions(meta))),
      sendPrompt: (input, _meta) =>
        run(input.conversationId, async (client, runtimeTarget) => {
          // Kullanıcının gönderdiği prompt: kancalar gözlemsel ve beklemez (içerik yalnızca stdin'e gider).
          emitLifecycleHookEvent({
            name: 'conversation.prompt-submitted',
            projectId: runtimeTarget.projectId,
            taskId: runtimeTarget.taskId,
            conversationId: input.conversationId,
            occurredAt: Date.now(),
            data: { prompt: input.prompt.text },
          });
          // Görev adı hâlâ rastgele yer tutucuysa ilk isteğe göre otomatik konu başlığı ver
          // ve izole worktree'deki yayınlanmamış yerel dalı da konuya göre yeniden adlandır.
          void autoTitleTaskFromPrompt(
            options.db,
            runtimeTarget.projectId,
            runtimeTarget.taskId,
            input.prompt.text,
            options.generateTaskTitle
          )
            .then(async (renamedTitle) => {
              if (!renamedTitle || !runtimeTarget.workspaceId || !runtimeTarget.workspacePath) {
                return;
              }
              const [wsRow] = await options.db
                .select({
                  kind: workspaces.kind,
                  observedGit: workspaces.observedGit,
                  config: workspaces.config,
                })
                .from(workspaces)
                .where(eq(workspaces.id, runtimeTarget.workspaceId))
                .limit(1);
              if (!wsRow || wsRow.kind !== 'worktree' || wsRow.observedGit?.upstream) return;
              const currentBranch =
                wsRow.observedGit?.branch ??
                (wsRow.config?.git.kind === 'create-branch' ? wsRow.config.git.branchName : null);
              const newBranch = deriveBranchSlugFromTitle(renamedTitle, currentBranch);
              if (!newBranch || newBranch === currentBranch) return;
              const selector = checkpointSelector(runtimeTarget);
              if (!selector) return;
              const renamed = await client.git.checkout.renameCurrentBranch({
                ...selector,
                newBranch,
              });
              if (!renamed.success) {
                await client.git.checkout
                  .renameCurrentBranch({ ...selector, newBranch: `${newBranch}-2` })
                  .catch(() => {});
              }
            })
            .catch(() => {});
          // Snapshot the worktree first so this message can be rewound; a failure never blocks it.
          await takePromptCheckpoint(
            client.git,
            runtimeTarget,
            input.promptId,
            options.logger,
            checkpointWarnings,
            undefined
          );
          // İstemci (ör. mobil) prompt iletilirken bağlantıyı kesse bile başlatılan ajan görevi
          // sunucuda kesintisiz yürütülmeye devam etmelidir; bu yüzden meta.signal geçilmez.
          const result = await client.acp.sendPrompt(
            withRemoteColabPolicy(options, input, runtimeTarget),
            { timeoutMs: 0 }
          );
          if (result.success) {
            if (options.onAppendConversationMessage && input.prompt.text.trim()) {
              options.onAppendConversationMessage({
                conversationId: input.conversationId,
                projectId: runtimeTarget.projectId,
                taskId: runtimeTarget.taskId,
                message: {
                  itemId: input.promptId,
                  role: 'user',
                  content: input.prompt.text,
                  createdAt: Date.now(),
                },
              });
            }
            if (options.onRecordTurnUsage && runtimeTarget.providerId) {
              options.onRecordTurnUsage({
                conversationId: input.conversationId,
                projectId: runtimeTarget.projectId,
                providerId: runtimeTarget.providerId,
                ...(runtimeTarget.model ? { model: runtimeTarget.model } : {}),
              });
            }
          }
          return result;
        }),
      editQueuedPrompt: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.editQueuedPrompt(input, callOptions(meta))
        ),
      deleteQueuedPrompt: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.deleteQueuedPrompt(input, callOptions(meta))
        ),
      changeQueuePromptOrder: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.changeQueuePromptOrder(input, callOptions(meta))
        ),
      cancelTurn: (input, meta) =>
        run(input.conversationId, (client) => client.acp.cancelTurn(input, callOptions(meta))),
      cancelSubagent: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.cancelSubagent({ runId: input.runId }, callOptions(meta))
        ),
      setOption: async (input, meta) => {
        const runtimeTarget = await target(input.conversationId);
        if (input.key === 'mode') {
          // Yönetilen politika: tavanın üzerindeki bir moda geçiş reddedilir.
          const denial = permissionModeDenial(input.value, undefined);
          if (denial) return acpErr.setModeFailed(toSerializedError(new Error(denial)));
        }
        return withConversationRuntime(options, Promise.resolve(runtimeTarget), async (client) => {
          const result = await client.acp.setOption(input, callOptions(meta));
          if (!result.success) return result;
          try {
            await hooks.persistAcpConfigOption(
              runtimeTarget,
              input.key === 'mode' ? 'modeId' : input.key,
              input.value
            );
            return result;
          } catch (error) {
            return input.key === 'mode'
              ? acpErr.setModeFailed(toSerializedError(error))
              : acpErr.setConfigFailed(toSerializedError(error));
          }
        });
      },
      resolvePermission: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.resolvePermission(input, callOptions(meta))
        ),
      resolveElicitation: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.resolveElicitation(input, callOptions(meta))
        ),
      exportAcpTranscript: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.exportAcpTranscript(input, callOptions(meta))
        ),
      exportRawAcpLog: (input, meta) =>
        run(input.conversationId, (client) => client.acp.exportRawAcpLog(input, callOptions(meta))),
      sessions: acpSessions,
      session: acpSession,
      terminalOutput: async ({ conversationId, terminalId }) =>
        resolveConversationRuntimeSource(options, target(conversationId), (client) =>
          client.acp.terminalOutput.handle({ terminalId }).asLiveSource()
        ),
    },
    handoff: {
      listAll: () => handoffPersistence.listAll(),
      put: ({ conversationId, record }) => handoffPersistence.put(conversationId, record),
      remove: ({ conversationId }) => handoffPersistence.remove(conversationId),
      markContextDelivered: ({ conversationId }) =>
        handoffPersistence.markContextDelivered(conversationId),
      clearTargetEffort: ({ conversationId }) =>
        handoffPersistence.clearTargetEffort(conversationId),
      markSuperseded: ({ oldConversationId, newConversationId }) =>
        handoffPersistence.markSuperseded(oldConversationId, newConversationId),
      bulkImport: (input) => handoffPersistence.bulkImport(input),
      pruneTranscripts: async ({ connectionId }) => {
        const host = connectionId ? hostRef('remote', connectionId) : LOCAL_HOST_REF;
        // Ulaşılamayan ana makine seyreltmeye sayılmaz; bir sonraki devirde yeniden denenir.
        if (host.type === 'remote' && !options.hostIsReachable(formatHostRef(host))) {
          return { status: 'skipped' as const, deleted: 0 };
        }
        const outcome = await transcriptRetention.request(formatHostRef(host), async () => {
          const client = await options.runtimes.client(host);
          if (!client.success) return null;
          return pruneContextHandoffTranscripts({
            files: runtimeTranscriptRetentionFiles(client.data.files),
            lastUsedAt: (ids) => registryLastUsedAt(options.db, ids),
            now: Date.now(),
          });
        });
        if (!outcome) return { status: 'skipped' as const, deleted: 0 };
        if (outcome.deleted.length > 0 || outcome.failed.length > 0) {
          options.logger.info('Bağlam devri dökümleri temizlendi', {
            host: formatHostRef(host),
            scanned: outcome.scanned,
            deleted: outcome.deleted.length,
            failed: outcome.failed.length,
          });
        }
        return { status: 'ran' as const, deleted: outcome.deleted.length };
      },
    },
    tui: {
      start: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.start(input, callOptions(meta))),
      resume: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.resume(input, callOptions(meta))),
      stop: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.stop(input, callOptions(meta))),
      delete: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.delete(input, callOptions(meta))),
      kill: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.kill(input, callOptions(meta))),
      sendInput: async (input, meta) => {
        const runtimeTarget = await target(input.conversationId);
        return withConversationRuntime(options, Promise.resolve(runtimeTarget), async (client) => {
          const result = await client.tuiAgents.sendInput(input, callOptions(meta));
          if (result.success && input.data.includes('\r')) {
            await hooks.recordTuiInput(runtimeTarget);
          }
          return result;
        });
      },
      resize: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.resize(input, callOptions(meta))),
      output: async ({ conversationId }) =>
        resolveConversationRuntimeSource(options, target(conversationId), (client) =>
          client.tuiAgents.output.handle({ conversationId }).asLiveSource()
        ),
      sessions: tuiSessions,
    },
  });
}

function createDefaultRuntimeHooks(
  options: Pick<
    CreateConversationsWireControllerOptions,
    'db' | 'logger' | 'telemetry' | 'runtimes' | 'hostIsReachable'
  >
): ConversationRuntimeHooks {
  const { db, logger, telemetry, runtimes, hostIsReachable } = options;
  return {
    async persistAcpConfigOption(target, key, value) {
      const result = await setConversationAcpConfigOption(
        { db, runtimes, hostIsReachable },
        target.conversationId,
        key,
        value
      );
      if (!result.success) {
        logger.warn('ACP runtime failed to persist selected configuration', {
          conversationId: target.conversationId,
          key,
          error: result.error,
        });
        throw new Error(result.error.message ?? result.error.type);
      }
      if (!result.data.changed || value === null) return;
      if (result.data.taskId === null || result.data.projectId === null) return;
      conversationWireEvents.emit(undefined, {
        type: 'changed',
        conversationId: target.conversationId,
        taskId: result.data.taskId,
        projectId: result.data.projectId,
        changes: { [key]: value },
      });
    },
    // Recency is a host fact now: the runtime's activity report feeds
    // `lastSessionActivityAt` and convergence caches it — only telemetry stays client-side.
    async recordTuiInput(target) {
      if (target.providerId) {
        telemetry.capture('agent_run_started', {
          provider: target.providerId,
          project_id: target.projectId,
          task_id: target.taskId,
          conversation_id: target.conversationId,
        });
      }
    },
  };
}

/**
 * Appends the conversation-scoped MCP servers of every provider to the ACP start input. Servers
 * already present (the orchestra conductor bridge) are never replaced, and a failing provider is
 * logged and skipped so the session still starts.
 */
async function withConversationMcpServers(
  options: Pick<CreateConversationsWireControllerOptions, 'conversationMcpServers' | 'logger'>,
  target: ConversationRuntimeTarget
): Promise<ConversationRuntimeTarget> {
  const input = target.acpInput;
  const providers = options.conversationMcpServers ?? [];
  if (!input || providers.length === 0) return target;
  const current = input.mcpServers ?? [];
  const added = await collectConversationMcpServers({
    providers,
    context: {
      conversationId: target.conversationId,
      projectId: target.projectId,
      taskId: target.taskId,
      workspaceId: target.workspaceId ?? null,
      host: target.host,
      workspacePath: target.workspacePath ?? null,
    },
    logger: options.logger,
    reserved: current.map((server) => server.name),
  });
  if (added.length === 0) return target;
  return { ...target, acpInput: { ...input, mcpServers: [...current, ...added] } };
}

/**
 * Huawei gibi SSH makinelerinde çalışan sohbetin oturumu Colab'ın açık olduğunu göremez (Colab
 * durumu bu Mac'te tutulur). Colab açıkken kural burada hazırlanır ve prompt'un gizli bağlamına
 * eklenir; yerel sohbetlerde kuralı oturum kendisi ekler.
 */
export function remoteColabPolicyFor(
  options: Pick<CreateConversationsWireControllerOptions, 'remoteColabPolicy'>,
  target: Pick<ConversationRuntimeTarget, 'host' | 'providerId'>,
  promptText: string
): string | undefined {
  if (!options.remoteColabPolicy || !sshConnectionIdOf(target.host) || !target.providerId) {
    return undefined;
  }
  return options.remoteColabPolicy(target.providerId, promptText);
}

function withRemoteColabPolicy<T extends { prompt: { text: string; hiddenContext?: string } }>(
  options: Pick<CreateConversationsWireControllerOptions, 'remoteColabPolicy'>,
  input: T,
  target: Pick<ConversationRuntimeTarget, 'host' | 'providerId'>
): T {
  const policy = remoteColabPolicyFor(options, target, input.prompt.text);
  if (!policy) return input;
  return {
    ...input,
    prompt: {
      ...input.prompt,
      hiddenContext: [input.prompt.hiddenContext, policy].filter(Boolean).join('\n\n'),
    },
  };
}

/** Uzak makinedeki yeni sohbetin ilk prompt'una Colab kuralını ekler (bkz. withRemoteColabPolicy). */
function withRemoteColabInitialPrompt(
  options: Pick<CreateConversationsWireControllerOptions, 'remoteColabPolicy'>,
  target: ConversationRuntimeTarget
): ConversationRuntimeTarget {
  const input = target.acpInput;
  const first = input?.initialQueue?.[0];
  if (!input || !first) return target;
  const policy = remoteColabPolicyFor(options, target, first.text);
  if (!policy) return target;
  const initialQueue = [
    { ...first, hiddenContext: [first.hiddenContext, policy].filter(Boolean).join('\n\n') },
    ...(input.initialQueue ?? []).slice(1),
  ];
  return { ...target, acpInput: { ...input, initialQueue } };
}

/**
 * Ayarı açık projelerde, henüz oturumu olmayan sohbetin başlangıç prompt'una "Proje hafızası"
 * dizinini gizli bağlam olarak ekler. Hafıza okunamazsa sohbet bağlamsız başlar.
 */
async function withProjectMemoryContext(
  options: Pick<CreateConversationsWireControllerOptions, 'projectMemory' | 'logger'>,
  target: ConversationRuntimeTarget
): Promise<ConversationRuntimeTarget> {
  const input = target.acpInput;
  const first = input?.initialQueue?.[0];
  if (!input || !first || !options.projectMemory) return target;
  const context = await options.projectMemory.promptContext(target.projectId).catch((error) => {
    options.logger.warn('Proje hafızası bağlamı okunamadı', { error: String(error) });
    return null;
  });
  if (!context) return target;
  const initialQueue = [
    { ...first, hiddenContext: [context, first.hiddenContext].filter(Boolean).join('\n\n') },
    ...(input.initialQueue ?? []).slice(1),
  ];
  return { ...target, acpInput: { ...input, initialQueue } };
}

function missingAcpInputError(target: ConversationRuntimeTarget): Error {
  if (target.conversationType === 'acp' && !target.workspacePath) {
    return new Error(
      `Workspace for conversation '${target.conversationId}' is not provisioned yet`
    );
  }
  return new Error(`Conversation '${target.conversationId}' is not an ACP conversation`);
}

/**
 * Yönetilen politika, bir ACP oturumu her başlatıldığında/sürdürüldüğünde uygulanır: engelli
 * ajan başlatılamaz, kayıtlı mod tavanın üzerindeyse oturum tavan modunda açılır. Kayıtlı
 * seçim değiştirilmez; politika kalkınca geri gelir.
 */
function applyManagedPolicyToAttachTarget(
  target: ConversationRuntimeTarget
): ConversationRuntimeTarget {
  if (!target.acpInput) return target;
  assertProviderAllowedByPolicy(target.acpInput.providerId);
  const clamped = clampPermissionSelectionToPolicy(target.acpInput.providerId, {
    modeId: target.acpInput.modeId,
    autoApprove: undefined,
  });
  if (!clamped.clamped) return target;
  return {
    ...target,
    modeId: clamped.modeId ?? null,
    acpInput: { ...target.acpInput, modeId: clamped.modeId ?? null },
  };
}

async function resolveConversationRuntimeTarget(
  conversationId: string,
  workspaceIdentity: WorkspaceIdentityResolver,
  db: AppDb,
  getProviderEnv: ((providerId: string) => Promise<Record<string, string> | undefined>) | undefined,
  sessionLaunchContexts: Pick<TaskSessionLaunchContextResolver, 'resolve'>,
  provisionTaskWorkspace?: (taskId: string) => Promise<void>
): Promise<ConversationRuntimeTarget> {
  const [row] = await db
    .select({
      projectId: conversations.projectId,
      taskId: conversations.taskId,
      providerId: conversations.provider,
      sessionId: conversations.providerSessionId,
      cwd: conversations.cwd,
      config: conversations.config,
      type: conversations.type,
      workspaceId: tasks.workspaceId,
    })
    .from(conversations)
    .leftJoin(
      tasks,
      and(eq(tasks.id, conversations.taskId), eq(tasks.projectId, conversations.projectId))
    )
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!row) throw new Error(`Conversation '${conversationId}' was not found`);
  if (row.projectId === null || row.taskId === null) {
    // Sessions run inside task surfaces; unlinked mirror rows have no runtime target.
    throw new Error(`Conversation '${conversationId}' has no task link`);
  }

  let identity = row.workspaceId ? await workspaceIdentity.resolve(row.workspaceId) : null;
  if (!identity?.path && row.type === 'acp' && provisionTaskWorkspace) {
    await provisionTaskWorkspace(row.taskId);
    if (row.workspaceId) {
      identity = await workspaceIdentity.resolve(row.workspaceId);
    }
  }
  const acpConfig = row.config?.type === 'acp' ? row.config : undefined;
  const initialQueue =
    row.sessionId === null
      ? acpConfig?.initialQueue?.length
        ? acpConfig.initialQueue
        : acpConfig?.initialPrompt?.trim()
          ? [{ text: acpConfig.initialPrompt }]
          : undefined
      : undefined;
  const workspacePath = identity?.path;
  const acpCwd =
    row.cwd && (identity?.host.type === 'remote' || existsSync(row.cwd))
      ? row.cwd
      : workspacePath;
  // Resolve the ACP agent environment in main from provider and project/task settings. The
  // renderer supplies only a conversation id and cannot inject spawn variables.
  const [providerEnv, initialLaunchContext] = await Promise.all([
    row.providerId && getProviderEnv ? getProviderEnv(row.providerId) : undefined,
    row.type === 'acp' && workspacePath
      ? sessionLaunchContexts.resolve({
          projectId: row.projectId,
          taskId: row.taskId,
          ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
        })
      : undefined,
  ]);
  let launchContext = initialLaunchContext;
  if (
    launchContext &&
    !launchContext.success &&
    launchContext.error.type === 'missing-workspace' &&
    provisionTaskWorkspace
  ) {
    // Mobil/saat veya arka plan Hey Sovra yeni worktree oluşturduysa ilk bağlanmada otomatik hazırla.
    await provisionTaskWorkspace(row.taskId);
    launchContext = await sessionLaunchContexts.resolve({
      projectId: row.projectId,
      taskId: row.taskId,
      ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
    });
  }
  if (launchContext && !launchContext.success) {
    throw new Error(`Could not resolve task session launch context: ${launchContext.error.type}`);
  }
  const processEnv = {
    ...(providerEnv ?? {}),
    ...(launchContext?.success ? launchContext.data.env : {}),
  };
  const acpInput =
    row.type === 'acp' && acpCwd && row.providerId
      ? {
          conversationId,
          providerId: row.providerId,
          cwd: acpCwd,
          sessionId: row.sessionId,
          model: acpConfig?.model ?? null,
          modeId: acpConfig?.modeId ?? null,
          effort: acpConfig?.effort ?? null,
          collaborationMode: acpConfig?.collaborationMode ?? null,
          ...(initialQueue && { initialQueue }),
          ...(Object.keys(processEnv).length > 0 ? { env: processEnv } : {}),
        }
      : undefined;

  return {
    conversationId,
    projectId: row.projectId,
    taskId: row.taskId,
    conversationType: row.type === 'acp' ? 'acp' : 'pty',
    providerId: row.providerId,
    sessionId: row.sessionId,
    model: acpConfig?.model ?? null,
    modeId: acpConfig?.modeId ?? null,
    effort: acpConfig?.effort ?? null,
    collaborationMode: acpConfig?.collaborationMode ?? null,
    ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
    workspacePath,
    host: identity?.host ?? LOCAL_HOST_REF,
    acpInput,
  };
}

async function withConversationRuntime<T, E>(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  targetPromise: Promise<ConversationRuntimeTarget>,
  work: (
    client: ConversationsHostRuntimesClient,
    target: ConversationRuntimeTarget
  ) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError | ProjectAttachmentError>> {
  const target = await targetPromise;
  assertConversationNotSwitching(target.conversationId);
  return withAttachedProject(options.projects, target.projectId, async () => {
    const result = await options.runtimes.client(target.host);
    if (!result.success) return err(result.error);
    assertConversationNotSwitching(target.conversationId);
    return await work(result.data, target);
  });
}

function callOptions(meta: CallMeta): { signal?: AbortSignal } {
  return meta.signal ? { signal: meta.signal } : {};
}

/**
 * Mirrors activation's configuration decisions into host config: unsupported selections are
 * cleared, and selections applied under the provider's own option id (a catalog model such as
 * `claude-sonnet-5-5` running as Claude's `sonnet`) are stored as that id.
 */
async function persistActivatedConfiguration(
  hooks: ConversationRuntimeHooks,
  target: ConversationRuntimeTarget,
  result: Result<
    {
      clearedConfiguration?: Array<'model' | 'modeId' | 'effort' | 'collaborationMode'>;
      resolvedConfiguration?: ResolvedConfiguration;
    },
    unknown
  >,
  logger: Logger
): Promise<void> {
  if (!result.success) return;
  for (const key of result.data.clearedConfiguration ?? []) {
    try {
      await hooks.persistAcpConfigOption(target, key, null);
    } catch (error) {
      logger.warn('ACP runtime failed to clear unsupported stored configuration', {
        conversationId: target.conversationId,
        key,
        error: String(error),
      });
    }
  }
  const resolved = result.data.resolvedConfiguration ?? {};
  for (const key of ['model', 'effort', 'collaborationMode'] as const) {
    const value = resolved[key];
    if (!value) continue;
    try {
      await hooks.persistAcpConfigOption(target, key, value);
    } catch (error) {
      logger.warn('ACP runtime failed to store resolved configuration', {
        conversationId: target.conversationId,
        key,
        error: String(error),
      });
    }
  }
}

async function resolveConversationRuntimeSource(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  targetPromise: Promise<ConversationRuntimeTarget>,
  source: (client: ConversationsHostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const target = await targetPromise;
  return resolveProjectRuntimeSource(
    options,
    target.projectId,
    Promise.resolve(target.host),
    source
  );
}

async function resolveProjectRuntimeSource(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  projectId: string,
  hostPromise: Promise<HostRef>,
  source: (client: ConversationsHostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  requireAttachedProjectOrThrow(options.projects, projectId);
  return resolveRuntimeSource(options.runtimes, hostPromise, source);
}

async function resolveRuntimeSource(
  runtimes: ConversationsRuntimeBroker,
  hostPromise: Promise<HostRef>,
  source: (client: ConversationsHostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const result = await runtimes.client(await hostPromise);
  if (!result.success) throwConversationsRuntimeResolveError(result.error);
  return source(result.data);
}

async function openAttachmentDownload(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  targetPromise: Promise<ConversationRuntimeTarget>,
  attachmentId: string,
  call: { signal?: AbortSignal }
) {
  const target = await targetPromise;
  return withAttachedProject(options.projects, target.projectId, async () => {
    const runtime = await options.runtimes.client(target.host);
    if (!runtime.success) return err(runtime.error);
    const result = await runtime.data.conversations.attachments.download(
      { conversationId: target.conversationId, attachmentId },
      call
    );
    if (!result.success) return result;
    return {
      success: true as const,
      data: { meta: result.data.meta, source: result.data.chunks() },
    };
  });
}

const SAFE_MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.heic': 'image/heic',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.rtf': 'application/rtf',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.epub': 'application/epub+zip',
  '.apk': 'application/vnd.android.package-archive',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'text/plain',
  '.ini': 'text/plain',
  '.log': 'text/plain',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.py': 'text/plain',
  '.sh': 'text/plain',
  '.zsh': 'text/plain',
  '.sql': 'text/plain',
  '.css': 'text/css',
  '.scss': 'text/plain',
  '.java': 'text/plain',
  '.kt': 'text/plain',
  '.swift': 'text/plain',
  '.go': 'text/plain',
  '.rs': 'text/plain',
  '.c': 'text/plain',
  '.cpp': 'text/plain',
  '.h': 'text/plain',
  '.rb': 'text/plain',
  '.php': 'text/plain',
};

// Segment başı eşleşmeleri (ilk grup), sır dosyası uzantıları ve DOSYA ADININ herhangi bir yerinde
// geçen kimlik bilgisi adları (ör. `.credentials.json`, `application_default_credentials.json`,
// `.git-credentials`, `login.keychain-db`, `oauth_creds.json`).
const SENSITIVE_PATH_RE =
  /(^|[/\\])(\.env(\.|$)|\.ssh([/\\]|$)|\.gnupg([/\\]|$)|\.aws([/\\]|$)|\.kube([/\\]|$)|\.config[/\\]gh([/\\]|$)|\.docker[/\\]config\.json$|\.netrc$|\.npmrc$|\.pgpass$|\.(zsh|bash)_history$|keychain|credentials|secrets|auth\.json$|tokens\.json$|orkestra4\.db|id_rsa|id_ed25519|known_hosts$|Cookies(-journal)?$|Login Data)|(\.(pem|key|p12|pfx|keystore|jks)$)|(credential|keychain|oauth_creds)[^/\\]*$/i;

/** Paths the phone may never read, on this Mac or on a conversation's SSH host. */
export function assertPhoneReadablePath(candidate: string): void {
  if (
    candidate.startsWith('/etc/') ||
    candidate.startsWith('/private/etc/') ||
    candidate.startsWith('/proc/') ||
    candidate.startsWith('/sys/') ||
    SENSITIVE_PATH_RE.test(candidate)
  ) {
    throw new Error('Bu dosyaya uzak erişimle okuma izni yok.');
  }
}

const MEDIA_LOCATION_TTL_MS = 30_000;
const REMOTE_MEDIA_RESOLVE_TTL_MS = 10_000;

/**
 * File access on a conversation's SSH host (implemented by the files slice over the host's files
 * runtime, with an SFTP fallback for older workspace servers). Errors carry
 * `type: 'not-found' | 'unavailable'`.
 */
export type ConversationRemoteMedia = Readonly<{
  reader: {
    homeDirectory(host: HostRef): Promise<string>;
    resolve(host: HostRef, path: string): Promise<{ realPath: string; size: number }>;
    read(
      host: HostRef,
      realPath: string,
      range: { offset: number; length: number }
    ): Promise<Uint8Array>;
  };
  /** User-facing name of the host (the SSH connection name, e.g. `build-box`). */
  hostLabel(host: HostRef): Promise<string | undefined>;
}>;

/** Short-lived memo of resolved remote paths and host labels, so each block costs one read. */
export class RemoteMediaResolveCache {
  private readonly resolved = new Map<
    string,
    { at: number; value: Promise<{ realPath: string; size: number }> }
  >();
  private readonly labels = new Map<string, Promise<string | undefined>>();

  constructor(private readonly now: () => number = Date.now) {}

  resolve(
    host: HostRef,
    path: string,
    load: () => Promise<{ realPath: string; size: number }>
  ): Promise<{ realPath: string; size: number }> {
    const key = `${formatHostRef(host)}|${path}`;
    const cached = this.resolved.get(key);
    if (cached && this.now() - cached.at < REMOTE_MEDIA_RESOLVE_TTL_MS) return cached.value;
    if (this.resolved.size > 256) this.resolved.clear();
    const value = load();
    this.resolved.set(key, { at: this.now(), value });
    value.catch(() => {
      if (this.resolved.get(key)?.value === value) this.resolved.delete(key);
    });
    return value;
  }

  label(host: HostRef, load: () => Promise<string | undefined>): Promise<string | undefined> {
    const key = formatHostRef(host);
    let value = this.labels.get(key);
    if (!value) {
      value = load().catch(() => undefined);
      this.labels.set(key, value);
    }
    return value;
  }
}

/**
 * Maps an artifact reference to a path on the conversation's remote host, the same way the
 * desktop renderer resolves it (`file:` URIs and `sandbox:` paths become plain paths, relative
 * paths are relative to the workspace). Remote hosts use POSIX paths.
 */
export function remoteArtifactPath(
  uri: string,
  context: { workspacePath?: string; home?: string }
): string {
  let raw = uri.trim();
  if (/^file:/i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error('Geçersiz dosya yolu.');
    }
    if (url.hostname && url.hostname !== 'localhost') {
      throw new Error('Dosya adresi desteklenmiyor.');
    }
    try {
      raw = decodeURIComponent(url.pathname);
    } catch {
      throw new Error('Geçersiz dosya yolu.');
    }
  } else if (raw.startsWith('sandbox:')) {
    raw = raw.slice('sandbox:'.length).split(/[?#]/)[0] ?? '';
  } else if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(raw) && !/^[A-Za-z]:[\\/]/.test(raw)) {
    throw new Error('Bu çıktı adresinin önizlemesi desteklenmiyor.');
  } else {
    raw = raw.split(/[?#]/)[0] ?? '';
  }
  if (!raw || raw.includes('\0')) throw new Error('Geçersiz dosya yolu.');
  if (raw === '~' || raw.startsWith('~/')) {
    if (!context.home) throw new Error('Dosya yolu çözümlenemedi.');
    return posixPath.resolve(context.home, `.${raw.slice(1)}`);
  }
  if (raw.startsWith('/')) return posixPath.normalize(raw);
  if (/^[A-Za-z]:[\\/]/.test(raw)) return raw;
  if (!context.workspacePath) throw new Error('Dosya yolu çözümlenemedi.');
  return posixPath.resolve(context.workspacePath, raw);
}

function remoteMediaFailure(error: unknown, label: string): Error {
  const type = (error as { type?: unknown } | null)?.type;
  if (type === 'not-found') {
    const message = error instanceof Error ? error.message : '';
    // "Not a file" and invalid paths keep their own text; a missing file names its machine.
    if (message && !/Dosya bulunamadı/.test(message)) return new Error(message);
    return new Error(`Dosya bulunamadı (${label}).`);
  }
  if (type === 'unavailable') {
    return new Error(`${label} makinesindeki dosya okunamadı. Bağlantıyı kontrol et.`);
  }
  return error instanceof Error ? error : new Error('Dosya okunamadı.');
}

/**
 * Phone media range for a conversation on a remote (SSH) workspace. Reads only the requested
 * range from the host (no size cap, nothing buffered beyond `maxBytes`). Access rule: the host is
 * the conversation's own host (never chosen by the phone), and the same sensitive-path denylist
 * as local reads applies to both the requested and the symlink-resolved path.
 */
export async function readRemoteMediaPreview(input: {
  uri: string;
  host: HostRef;
  workspacePath?: string;
  offset: number;
  maxBytes: number;
  media: ConversationRemoteMedia;
  cache?: RemoteMediaResolveCache;
}) {
  const cache = input.cache ?? new RemoteMediaResolveCache();
  const { reader } = input.media;
  const label = async () =>
    (await cache.label(input.host, () => input.media.hostLabel(input.host)))?.trim() ||
    'uzak makine';
  try {
    const trimmed = input.uri.trim();
    const needsHome = trimmed === '~' || trimmed.startsWith('~/');
    const fullPath = remoteArtifactPath(input.uri, {
      workspacePath: input.workspacePath,
      home: needsHome ? await reader.homeDirectory(input.host) : undefined,
    });
    assertPhoneReadablePath(fullPath);
    const { realPath, size } = await cache.resolve(input.host, fullPath, () =>
      reader.resolve(input.host, fullPath)
    );
    assertPhoneReadablePath(realPath);
    const safeOffset = Math.max(0, Math.min(input.offset, size));
    const limit = Math.max(0, Math.min(input.maxBytes, MEDIA_PREVIEW_MAX_CHUNK_BYTES));
    const chunkLen = Math.max(0, Math.min(limit, size - safeOffset));
    const bytes =
      chunkLen > 0
        ? await reader.read(input.host, realPath, { offset: safeOffset, length: chunkLen })
        : new Uint8Array(0);
    const ext = extname(fullPath).toLowerCase();
    return {
      name: posixPath.basename(fullPath),
      mimeType: SAFE_MEDIA_MIME_BY_EXT[ext] ?? 'application/octet-stream',
      size,
      offset: safeOffset,
      base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
      eof: safeOffset + bytes.byteLength >= size,
      maxChunkBytes: MEDIA_PREVIEW_MAX_CHUNK_BYTES,
    };
  } catch (error) {
    throw remoteMediaFailure(error, await label());
  }
}

/**
 * Reads one bounded byte range of a host file for the phone. There is no file-size cap: the phone
 * streams multi-GB renders range by range; each call allocates at most `maxBytes` (clamped to
 * `MEDIA_PREVIEW_MAX_CHUNK_BYTES`).
 */
export async function readSafeMediaPreview(input: {
  uri: string;
  workspacePath?: string;
  offset: number;
  maxBytes: number;
}) {
  let rawPath = input.uri.trim();
  if (rawPath.startsWith('file://')) {
    rawPath = fileURLToPath(rawPath);
  }
  rawPath = rawPath.split(/[?#]/)[0] ?? rawPath;
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('Geçersiz dosya yolu.');
  }
  if (rawPath.startsWith('~/')) {
    rawPath = joinPath(homedir(), rawPath.slice(2));
  }
  let fullPath = isAbsolute(rawPath)
    ? resolvePath(rawPath)
    : input.workspacePath
      ? resolvePath(input.workspacePath, rawPath)
      : '';
  if (!fullPath) {
    throw new Error('Dosya yolu çözümlenemedi.');
  }
  const assertAllowed = assertPhoneReadablePath;
  assertAllowed(fullPath);

  let info;
  try {
    info = await fsStat(fullPath);
  } catch (err) {
    if (fullPath.includes('%')) {
      const decoded = decodeURIComponent(fullPath);
      assertAllowed(decoded);
      fullPath = decoded;
      info = await fsStat(fullPath);
    } else {
      throw err;
    }
  }
  if (!info.isFile()) {
    throw new Error('Hedef bir dosya değil.');
  }
  // Yasak liste sembolik bağın HEDEFİNE de uygulanır (uzak makine okumasıyla aynı kural): izinli
  // görünen bir yol `~/.ssh` gibi bir yere çözülüyorsa okunmaz. Okuma çözülmüş yoldan yapılır.
  const realPath = await fsRealpath(fullPath);
  assertAllowed(realPath);
  const ext = extname(fullPath).toLowerCase();
  const mimeType = SAFE_MEDIA_MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const safeOffset = Math.max(0, Math.min(input.offset, info.size));
  const limit = Math.max(0, Math.min(input.maxBytes, MEDIA_PREVIEW_MAX_CHUNK_BYTES));
  const chunkLen = Math.max(0, Math.min(limit, info.size - safeOffset));
  const buf = Buffer.alloc(chunkLen);
  let bytesRead = 0;
  if (chunkLen > 0) {
    const fh = await fsOpen(realPath, 'r');
    try {
      // `read` may return fewer bytes than asked; loop until the range is filled or EOF.
      while (bytesRead < chunkLen) {
        const { bytesRead: n } = await fh.read(
          buf,
          bytesRead,
          chunkLen - bytesRead,
          safeOffset + bytesRead
        );
        if (n === 0) break;
        bytesRead += n;
      }
    } finally {
      await fh.close();
    }
  }
  return {
    name: basename(fullPath),
    mimeType,
    size: info.size,
    offset: safeOffset,
    base64: buf.subarray(0, bytesRead).toString('base64'),
    eof: safeOffset + bytesRead >= info.size,
    maxChunkBytes: MEDIA_PREVIEW_MAX_CHUNK_BYTES,
  };
}
