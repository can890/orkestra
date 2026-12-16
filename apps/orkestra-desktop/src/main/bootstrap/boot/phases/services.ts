import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hostRef,
  hostRefFromParts,
  isLocalHostRef,
  LOCAL_HOST_REF,
  type HostRef,
} from '@orkestra/core/primitives/host/api';
import {
  ensureColabAutoScaleReaperRunning,
  listColabWorkSlots,
  reapIdleColabAutoScaledSlots,
  startColabWatchdog,
  stopColabAutoScaleReaper,
} from '@orkestra/plugins/agents';
import { integrationPluginRegistry } from '@orkestra/plugins/integrations';
import { err, ok } from '@orkestra/shared';
import { runWithTimeout } from '@orkestra/shared/scheduling';
import { peek } from '@orkestra/wire/state';
import { and, desc, eq } from 'drizzle-orm';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  nativeImage,
  net,
  powerMonitor,
  shell,
  systemPreferences,
} from 'electron';
import { providerTokenRegistry } from '@core/features/account/api/node/provider-token-registry';
import { AccountAuthServerClient } from '@core/features/account/node/services/account-auth-server-client';
import { AccountOAuthClient } from '@core/features/account/node/services/account-oauth-client';
import type { AccountKVSchema } from '@core/features/account/node/services/account-session-store';
import { AccountCredentialStore } from '@core/features/account/node/services/credential-store';
import { createOrkestraAccountService } from '@core/features/account/node/services/orkestra-account-service';
import { ProviderTokenDispatcher } from '@core/features/account/node/services/provider-token-dispatcher';
import { createProjectChatActions } from '@core/features/agent-extensions/node/project-chat-actions';
import { getPluginMetadata } from '@core/features/agents/api/node/plugin-registry';
import { AtlasAgentTools } from '@core/features/atlas/node/atlas-agent-tools';
import type { AtlasService } from '@core/features/atlas/node/atlas-service';
import { createDesktopAtlasService } from '@core/features/atlas/node/desktop-atlas';
import { AutomationsService } from '@core/features/automations/api/node/automations-service';
import { buildAutomationDeployment } from '@core/features/automations/node/deployment-builder';
import { resolveAutomationRuntimeClient } from '@core/features/automations/node/runtime-client-resolver';
import { AutomationWebhookServer } from '@core/features/automations/node/webhook-server';
import { CineticAgentTools } from '@core/features/cinetic/node/cinetic-agent-tools';
import { CineticService } from '@core/features/cinetic/node/cinetic-service';
import {
  conversationRegistryTable,
  liveConversations,
} from '@core/features/conversations/api/node/registry';
import { collectConversationMcpServers } from '@core/features/conversations/node/conversation-mcp-servers';
import { createConversationDeletionSweepKind } from '@core/features/conversations/node/sweep/conversation-deletion-sweep';
import { ConversationBackfillService } from '@core/features/conversations/node/sync/conversation-backfill';
import { ConversationSyncService } from '@core/features/conversations/node/sync/conversation-sync-service';
import { ConversationTranscriptCache } from '@core/features/conversations/node/transcript-cache';
import { TuiConversationProvider } from '@core/features/conversations/node/tui-conversation-provider';
import { DesktopAppsService } from '@core/features/desktop-apps/node/desktop-apps-service';
import {
  createGitCredentialsService,
  type GitCredentialsService,
} from '@core/features/github/api/node/services/git-credentials-service';
import { createGitHubCredentialReader } from '@core/features/github/api/node/services/github-credentials';
import { githubRepositoryResolver } from '@core/features/github/api/node/services/github-repository-resolver';
import { GitHubCliAccountImportService } from '@core/features/github/node/accounts/github-cli-account-import';
import { GitHubLegacyTokenImportStep } from '@core/features/github/node/accounts/github-legacy-token-import-step';
import { githubEvents } from '@core/features/github/node/event-host';
import { GitCredentialServer } from '@core/features/github/node/services/git-credential-server';
import {
  defaultGitHubDeviceAuthFactory,
  GitHubDeviceFlowService,
} from '@core/features/github/node/services/github-device-flow-service';
import { githubIdentityClient } from '@core/features/github/node/services/github-identity-client';
import { LegacyGitHubTokenMigrationStore } from '@core/features/github/node/services/legacy-github-token-migration-store';
import { clearOctokitCache } from '@core/features/github/node/services/octokit-cache';
import { createGitHubRepositoryService } from '@core/features/github/node/services/repo-service';
import { DEFAULT_HEY_SOVRA_HOTKEY } from '@core/features/hey-sovra/api/contract';
import { attachEcosystemActions } from '@core/features/hey-sovra/node/command-hub';
import { createHeySovraCommandRefiner } from '@core/features/hey-sovra/node/command-refiner';
import { HeySovraDeviceActions } from '@core/features/hey-sovra/node/device-actions';
import { listDesktopHeySovraDispatchAgents } from '@core/features/hey-sovra/node/dispatch-agents';
import { HeySovraEcosystemActions } from '@core/features/hey-sovra/node/ecosystem-actions';
import { createHeySovraAtlasPort } from '@core/features/hey-sovra/node/hey-sovra-atlas';
import {
  createDbHeySovraStore,
  HeySovraService,
} from '@core/features/hey-sovra/node/hey-sovra-service';
import { HydrogenRouter, WarmHydrogenRunner } from '@core/features/hey-sovra/node/hydrogen-router';
import { MacWakeDaemonController } from '@core/features/hey-sovra/node/mac-wake-daemon';
import { createTekBeyinSyncStore } from '@core/features/hey-sovra/node/tek-beyin-sync';
import { createProjectIntegrationAccountResolver } from '@core/features/integrations/api/node/project-integration-account-resolver';
import { integrationsEvents } from '@core/features/integrations/node/event-host';
import { IntegrationAccountStore } from '@core/features/integrations/node/integration-account-store';
import { setIntegrationAccountStore } from '@core/features/integrations/node/integration-account-store-instance';
import {
  IntegrationConnectionService,
  setIntegrationConnectionService,
} from '@core/features/integrations/node/integration-connection-service';
import { migrateGitHubJsonCredentials } from '@core/features/integrations/node/migrations/github-json-credentials';
import { LegacyIntegrationAccountsMigration } from '@core/features/integrations/node/migrations/legacy-integration-accounts';
import { createIssueProviderRegistry } from '@core/features/issues/node/registry';
import {
  createPromptLibraryService,
  type PromptLibraryKV,
} from '@core/features/library/node/prompt-library-service';
import { installLifecycleHookEventBridge } from '@core/features/lifecycle-hooks/node/hook-event-bridge';
import { LocalSettingsSync } from '@core/features/machines/node/local-settings-sync';
import {
  MediaProvidersService,
  nodeMediaCliRunner,
} from '@core/features/media-providers/node/media-providers-service';
import { MediaStudioService } from '@core/features/media-studio/node/media-studio-service';
import { createKvPhoneControlStore } from '@core/features/phone-control/node/kv-persistence';
import { PhoneControlHub } from '@core/features/phone-control/node/phone-control-hub';
import { previewServerService } from '@core/features/preview-servers/api/node/preview-server-service-instance';
import { PreviewServerAccessService } from '@core/features/preview-servers/node/preview-server-access-service';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import {
  loadStoredGitSettings,
  loadStoredIntegrationAccounts,
} from '@core/features/projects/api/node/settings/effective-settings';
import { ProjectSettingsService } from '@core/features/projects/api/node/settings/project-settings-service';
import { createProject } from '@core/features/projects/node/operations/create-project';
import type { ProjectDeletionDependencies } from '@core/features/projects/node/operations/deleteProject';
import { ensureDefaultRepositoriesRoot } from '@core/features/projects/node/operations/ensure-default-repositories-root';
import { ensureFreeChatProject } from '@core/features/projects/node/operations/ensure-free-chat-project';
import {
  getProjectById,
  getProjectByPath,
  getProjects,
} from '@core/features/projects/node/operations/getProjects';
import { createProjectAttachmentAdapter } from '@core/features/projects/node/project-attachment-adapter';
import { createProjectAttachmentManager } from '@core/features/projects/node/project-attachment-manager';
import { migrateAppWorktreeRootToLocalHostDefault } from '@core/features/projects/node/settings/migrations/app-worktree-root';
import { createSearchService } from '@core/features/search/node/search-service';
import { sharedOnePasswordResolver } from '@core/features/secrets/node/onepassword-resolver';
import { SnapshotService } from '@core/features/snapshot/node/snapshot-service';
import { TaskService } from '@core/features/tasks/api/node/task-service';
import type { TaskSessionCleanup } from '@core/features/tasks/api/node/task-session-cleanup';
import { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';
import { installAutomationTelemetry } from '@core/features/telemetry/node/automation-telemetry';
import { installTaskTelemetry } from '@core/features/telemetry/node/task-telemetry';
import { createLocalCliTextGenerator } from '@core/features/text-generation/node/local-cli-text-generator';
import { TextGenerationService } from '@core/features/text-generation/node/text-generation-service';
import { INDICATOR_USAGE_PROVIDERS } from '@core/features/usage-limits/api/usage-limits';
import { usageLimitsServiceFor } from '@core/features/usage-limits/node/wire-controller';
import {
  buildStreamingHotwords,
  HEY_SOVRA_SPOKEN_PROJECT_ALIASES,
} from '@core/features/voice/api/custom-words';
import { createSilentWavBytes } from '@core/features/voice/node/local-stt-runner';
import { desktopHostEvents } from '@core/features/workbench/node/event-host';
import {
  createWorkspaceLifecycleParticipants,
  deactivateWorkspaceParticipants,
} from '@core/features/workspaces/api/node/lifecycle-participants';
import { WorkspacePlacementResolver } from '@core/features/workspaces/api/node/placement/workspace-placement-resolver';
import { WorkspaceCreations } from '@core/features/workspaces/api/node/registry-verbs';
import { acquireWorkspaceRuntime } from '@core/features/workspaces/api/node/runtime-access';
import type { TaskProviderOpts } from '@core/features/workspaces/api/node/workspace-factory';
import { createWorkspaceDeletionSweepKind } from '@core/features/workspaces/node/sweep/workspace-deletion-sweep';
import { WorkspaceRegistryBackfillService } from '@core/features/workspaces/node/sync/workspace-registry-backfill';
import { WorkspaceRegistrySyncService } from '@core/features/workspaces/node/sync/workspace-registry-sync-service';
import { DEEP_LINK_SCHEME } from '@core/primitives/app-identity/api/app-identity';
import { isGitHubAccountSummary } from '@core/primitives/github/api';
import { startPeriodicSweep } from '@core/primitives/periodic-sweep/node/periodic-sweep';
import { DEFAULT_AGENT_GIT_CREDENTIALS } from '@core/primitives/project-settings/api';
import { parseForgeRepositoryRef } from '@core/primitives/repository/api';
import type { HostReachabilityProbe } from '@core/primitives/ssh/api';
import type {
  ConversationMcpServerProvider,
  ConversationToolContext,
} from '@core/services/agent-tools/api/agent-tools';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import {
  projects as projectsTable,
  sshConnections,
  tasks as tasksTable,
} from '@core/services/app-db/node/schema';
import { createNotificationService } from '@core/services/notifications/node';
import { isBackgroundWorkerConversationTitle } from '@core/services/notifications/node/producers/agent-status-producer';
import { LegacyAccountImports } from '@core/services/provider-accounts/node/migrations/legacy-account-imports';
import { listProviderAccountSummaries } from '@core/services/provider-accounts/node/provider-account-service';
import {
  ProviderAccountService,
  setProviderAccountService,
} from '@core/services/provider-accounts/node/provider-account-service';
import {
  pullRequestProviderForRepositoryUrl,
  pullRequestProviderInfo,
} from '@core/services/pull-requests/api/provider';
import { selectForgeAccountForRepository } from '@core/services/pull-requests/node/forge-account';
import { PullRequestsRegistration } from '@core/services/pull-requests/node/pull-requests-registration';
import { bindPullRequestSyncIdentityResolver } from '@core/services/pull-requests/node/sync-identity';
import { ReconcileSweepService } from '@core/services/reconcile-sweep/node/reconcile-sweep-service';
import {
  createReconcileSweepTriggers,
  installReconcileSweepTriggers,
} from '@core/services/reconcile-sweep/node/reconcile-sweep-triggers';
import type { AppSettingsKey } from '@core/services/settings/api';
import { createProviderOverrideSettings } from '@core/services/settings/node/provider-settings-service';
import { createHostReachabilityProbe } from '@core/services/ssh/node/host-reachability';
import { agentStatusService } from '@main/core/agent-status/agent-status-service';
import { appService } from '@main/core/app/service';
import {
  createFileSearchRuntime,
  searchFileSearchRoot,
} from '@main/core/file-search/runtime-client';
import { GitRepositoryFetchService } from '@main/core/git/repository/fetch-service';
import { GitRepositoryService } from '@main/core/git/repository/service';
import { providerAccountRegistry } from '@main/core/provider-accounts/provider-account-registry-instance';
import { ensureAbsoluteDir } from '@main/core/runtime/files-helpers';
import {
  killLifecycleAcpSessions,
  killLifecycleTerminalSessions,
  resolveLifecycleSessionTargets,
  type SessionCleanupDependencies,
} from '@main/core/runtime/operations/session-cleanup';
import { sweepSessionHygiene } from '@main/core/runtime/operations/session-hygiene';
import { createDesktopSessionIntentStores } from '@main/core/runtime/session-intent-stores';
import { executeOAuthFlow } from '@main/core/shared/oauth-flow';
import { getTerminalColorEnv } from '@main/core/terminal-shell/color-env';
import { runLocalCommand } from '@main/core/utils/exec';
import { cleanupLegacyOperationsDatabases } from '@main/db/legacy-operations-cleanup';
import type { DesktopRuntimes } from '@main/gateway/desktop-runtimes';
import { createDesktopWorkspaceRuntimeAcquirer } from '@main/gateway/workspace-runtime';
import { setBrowserCorsRelaxationSettings } from '@main/host/browser/browser-profile-session';
import { browserWebContentsRegistry } from '@main/host/browser/browser-webcontents-registry';
import { createChromeBridgeService } from '@main/host/chrome/chrome-bridge-operations';
import {
  attachDesktopAppDeepLinkHandler,
  attachHeySovraDeepLinkHandler,
} from '@main/host/deep-link/deep-link-main';
import { DesktopAppConnectorsBridge } from '@main/host/desktop-apps/desktop-app-connectors';
import { ElectronDesktopAppsHost } from '@main/host/desktop-apps/desktop-app-host';
import {
  hideHeySovraOverlayWindow,
  isHeySovraOverlayVisible,
  registerHeySovraOverlayIpc,
  showHeySovraOverlayWindow,
} from '@main/host/hey-sovra-overlay-window';
import { HostAttachmentRegistry } from '@main/host/host-attachment-registry';
import { createSystemNotificationSink } from '@main/host/notifications/system-notification-sink';
import { encryptedAppSecretsStore } from '@main/host/secrets/encrypted-app-secrets-store';
import { toPlaintextSecretStore } from '@main/host/secrets/plaintext-secret-store';
import { setTrayHeySovraWakeHandler, setTrayVisible } from '@main/host/tray';
import { installUpdateNotifications } from '@main/host/updates/update-notifications';
import { createVoiceRuntime, isSecureStorageAvailable } from '@main/host/voice/voice-operations';
import { applyNativeTheme, getMainWindow, isAppFocused, showMainWindow } from '@main/host/window';
import { log } from '@main/lib/logger';
import { telemetryService } from '@main/lib/telemetry';
import { getUserShellEnv } from '@main/lib/userEnv';
import { appScope } from '../../core/app-scope';
import { step } from '../../core/phase';
import { setCoreServiceInstances } from '../../core/service-instances';
import { createAgentToolsServices, type AgentToolsServices } from '../agent-tools';
import { registerProviderTokenHandlers, wireAccountTelemetry } from '../wiring';
import type { DatabaseBundle } from './database';
import type { InfrastructureBundle } from './infrastructure';

export type ServicesBundle = {
  readonly account: ReturnType<typeof createOrkestraAccountService>;
  readonly agentTools: AgentToolsServices['agentTools'];
  readonly browserAgentTools: AgentToolsServices['browserAgentTools'];
  readonly chromeBridge: ReturnType<typeof createChromeBridgeService>;
  readonly projectMemory: AgentToolsServices['projectMemory'];
  /** Atlas bağlantısı: arama kaynağı ve oturum kartları (ikisi de varsayılan kapalı). */
  readonly atlas: AtlasService;
  /** Cinetic v3 hareket tasarımı stüdyosu çalışma zamanı ve yetenek eşitleme servisi. */
  readonly cinetic: CineticService;
  /** Higgsfield ve Flow medya CLI'ları (varsayılan kapalı). */
  readonly mediaProviders: MediaProvidersService;
  /** FLUX.2 ve Wan 2.2 yerel Colab Medya Stüdyosu servisi. */
  readonly mediaStudio: MediaStudioService;
  readonly computerAgentTools: AgentToolsServices['computerAgentTools'];
  readonly computerUse: AgentToolsServices['computerUse'];
  readonly computerPermissions: AgentToolsServices['computerPermissions'];
  readonly openComputerPermissionSettings: AgentToolsServices['openComputerPermissionSettings'];
  /** Telefon kontrolü merkezi (uzak erişimin `notifications` kanalı + "orkestra-phone" araçları). */
  readonly phoneControl: PhoneControlHub;
  /** Conversation-scoped tool servers for ACP conversations (TUI conversations get a subset). */
  readonly conversationMcpServers: readonly ConversationMcpServerProvider[];
  readonly automations: AutomationsService;
  readonly automationWebhooks: AutomationWebhookServer;
  readonly github: {
    cliImport: GitHubCliAccountImportService;
    deviceFlow: GitHubDeviceFlowService;
    legacyTokenImport: GitHubLegacyTokenImportStep;
    repositories: ReturnType<typeof createGitHubRepositoryService>;
  };
  readonly gitCredentials: GitCredentialsService;
  /** Hey Sovra sesli ve yazılı mini asistan servisi. */
  readonly heySovra: HeySovraService;
  /** macOS arka plan uyandırma LaunchAgent + yerel HTTP köprüsü. */
  readonly macWakeDaemon: MacWakeDaemonController;
  readonly voiceOperations: ReturnType<typeof createVoiceRuntime>['voiceOperations'];
  readonly issueProviders: ReturnType<typeof createIssueProviderRegistry>;
  readonly hostIsReachable: HostReachabilityProbe;
  readonly hostAttachments: HostAttachmentRegistry;
  readonly notifications: ReturnType<typeof createNotificationService>;
  readonly previewServerAccess: PreviewServerAccessService;
  readonly promptLibrary: ReturnType<typeof createPromptLibraryService>;
  readonly projectDeletion: ProjectDeletionDependencies;
  readonly projects: ProjectAttachmentManager;
  readonly projectSettings: ProjectSettingsService;
  readonly providerSettings: ReturnType<typeof createProviderOverrideSettings>;
  readonly pullRequestsRegistration: PullRequestsRegistration;
  readonly search: ReturnType<typeof createSearchService>;
  readonly sessionLaunchContexts: TaskSessionLaunchContextResolver;
  readonly snapshot: SnapshotService;
  readonly textGeneration: TextGenerationService;
  readonly taskService: TaskService;
  readonly taskSessions: TaskSessionManager;
  readonly t3AgentTools: AgentToolsServices['t3AgentTools'];
  readonly colabComputeAgentTools: AgentToolsServices['colabComputeAgentTools'];
  readonly workspacePlacement: WorkspacePlacementResolver;
  readonly conversationSync: ConversationSyncService;
  readonly desktopApps: DesktopAppsService;
  readonly reconcileSweep: ReconcileSweepService;
};

export async function bootServices(
  database: DatabaseBundle,
  infrastructure: InfrastructureBundle,
  desktopRuntimes: DesktopRuntimes
): Promise<ServicesBundle> {
  const { appSettings: appSettingsService, db, sqlite, workspaceIdentity } = database;
  const { clients, broker: runtimes } = desktopRuntimes;
  const getMementosRuntimeClient = async () => clients.mementos;
  const getPullRequestsRuntimeClient = async () => clients.pullRequests;
  const getTerminalsRuntimeClient = async () => clients.terminals;
  const getTuiAgentsRuntimeClient = async () => clients.tuiAgents;
  previewServerService.attachSshRuntime({
    getConnectionState: (connectionId) =>
      infrastructure.ssh.manager.getConnectionState(connectionId),
    getSshProxy: async (connectionId) => {
      await infrastructure.ssh.ssh.ensureConnected(connectionId);
      const proxy = infrastructure.ssh.manager.getProxy(connectionId);
      if (!proxy) throw new Error(`SSH connection ${connectionId} is not available`);
      return proxy;
    },
    inspectRemotePort: async (connectionId, remotePort) => {
      // Advisory only: rejections here mean "no hint" to the tunnel, which
      // then keeps its blind dual-family dial. The usability guard keeps the
      // probe from triggering workspace-server provisioning as a side effect.
      if (peek(infrastructure.hosts.availability(connectionId)).kind !== 'ready') {
        throw new Error(`No usable workspace server for SSH connection ${connectionId}`);
      }
      const host = infrastructure.hosts.get(hostRef('remote', connectionId));
      if (!host) throw new Error(`Host '${connectionId}' is not managed`);
      const connection = await host.runtime.client();
      const inspected = await runWithTimeout(
        () => connection.client.portForwards.inspect({ port: remotePort }),
        { timeoutMs: 2_000 }
      );
      if (!inspected.success) throw new Error(inspected.error.message);
      return inspected.data;
    },
  });
  const handleSshConnectionEvent = (
    event: Parameters<typeof previewServerService.handleSshConnectionEvent>[0]
  ) => {
    previewServerService.handleSshConnectionEvent(event);
  };
  infrastructure.ssh.manager.on('connection-event', handleSshConnectionEvent);
  appScope.add(() => {
    infrastructure.ssh.manager.off('connection-event', handleSshConnectionEvent);
  });
  const fileSearchRuntime = createFileSearchRuntime(runtimes, {
    getSearchExclusions: async () => (await appSettingsService.get('files')).searchExclude,
  });
  const handleFileSearchSettingsChanged = (key: AppSettingsKey) => {
    if (key === 'files') void fileSearchRuntime.refreshExclusions();
  };
  appSettingsService.on('app-settings:changed', handleFileSearchSettingsChanged);
  appScope.add(() => {
    appSettingsService.off('app-settings:changed', handleFileSearchSettingsChanged);
  });
  const providerOverrideSettings = createProviderOverrideSettings(db);
  const workspacePlacement = new WorkspacePlacementResolver({
    broker: runtimes,
    getSettings: () => appSettingsService,
    findProjectByPath: (host, projectPath) => getProjectByPath(db, host, projectPath),
    // Placement is record-only and must not depend on Host attachment.
    getStoredProjectWorktreeRoot: async (projectId) => {
      const stored = await loadStoredGitSettings(db, projectId);
      return stored.worktreeRoot;
    },
  });
  const lifecycleParticipants = createWorkspaceLifecycleParticipants({
    acquireFileSearchRoot: fileSearchRuntime.acquireRoot,
    releaseFileSearchRoot: fileSearchRuntime.releaseRoot,
    stopPreviewServers: (projectId, workspaceId) =>
      previewServerService.stopForWorkspace(projectId, workspaceId),
  });
  const taskSessionManager = new TaskSessionManager({
    db,
    runtimes,
    workspaceIdentity,
    deactivateWorkspaceParticipants: (identity) =>
      deactivateWorkspaceParticipants(lifecycleParticipants, identity),
  });
  const tuiConversationDependencies = {
    db,
    getProviderConfig: (providerId: string) => providerOverrideSettings.getItem(providerId),
    getTaskSettings: () => appSettingsService.get('tasks'),
    getTerminalColorEnv,
    // Late-bound: the git-credentials service is constructed further down in
    // this phase; sessions only call this after boot completes.
    resolveSessionGitCredentials: (params: { projectId: string; host: HostRef }) =>
      gitCredentials.resolveSessionSpec(params),
    // Late-bound like above: the agent tool servers are created further down in this phase.
    resolveConversationMcpServers: (context: ConversationToolContext) =>
      collectConversationMcpServers({ providers: conversationMcpServers, context, logger: log }),
    resolveEnvSecrets: async (env: Record<string, string>) => {
      const secretsSettings = await appSettingsService.get('secrets');
      return sharedOnePasswordResolver.resolveEnvSecrets(env, {
        enabled: secretsSettings.onePasswordEnabled,
        account: secretsSettings.onePasswordAccount,
        warn: (msg, ctx) => log.warn(msg, ctx),
      });
    },
  };
  const projectAttachmentAdapter = createProjectAttachmentAdapter({
    db,
    taskSessions: taskSessionManager,
    createGitRepository: (client, repository, resolveEffectiveSettings) =>
      new GitRepositoryService(client, repository, resolveEffectiveSettings),
    createGitRepositoryFetch: (client, repository, getBaseRemote) =>
      new GitRepositoryFetchService(client, repository, getBaseRemote),
    ensureAbsoluteDir: (client, rootPath, absolutePath, options) =>
      ensureAbsoluteDir(async () => client, rootPath, absolutePath, options),
    runtimes,
    getProjectDefaults: async () => ({
      tmuxByDefault: (await appSettingsService.get('project')).tmuxByDefault,
    }),
    migrateAppWorktreeRoot: async () => {
      const local = await runtimes.client(LOCAL_HOST_REF);
      if (!local.success) throw new Error('local host runtime unavailable');
      const hostSettings = local.data.hostSettings;
      await migrateAppWorktreeRootToLocalHostDefault({
        getAppDefaultWorktreeDirectoryOverride: async () => {
          const { overrides } = await appSettingsService.getWithMeta('localProject');
          return Object.hasOwn(overrides, 'defaultWorktreeDirectory')
            ? overrides.defaultWorktreeDirectory
            : undefined;
        },
        clearAppDefaultWorktreeDirectory: () =>
          appSettingsService.resetField('localProject', 'defaultWorktreeDirectory'),
        localHostSettings: {
          getWorktreeRoot: async () => {
            const state = await hostSettings.get();
            return state.success
              ? { success: true, worktreeRoot: state.data.settings.worktreeRoot }
              : { success: false };
          },
          setWorktreeRoot: async (worktreeRoot) => {
            const result = await hostSettings.update({ worktreeRoot });
            return { success: result.success };
          },
        },
      });
    },
  });
  const projectManager = createProjectAttachmentManager({
    scope: appScope,
    availability: desktopRuntimes.hostAvailability,
    adapter: projectAttachmentAdapter,
  });
  const sessionLaunchContexts = new TaskSessionLaunchContextResolver({
    db,
    projects: projectManager,
    runtimes,
    workspaceIdentity,
  });
  const previewServerAccess = new PreviewServerAccessService({
    projects: projectManager,
    previewServers: previewServerService,
  });
  appScope.add(
    projectEvents.on('project:deleted', (projectId) => {
      void projectMemory.removeProject(projectId).catch((error) => {
        log.warn('project memory cleanup failed', { projectId, error: String(error) });
      });
      previewServerAccess.forgetProject(projectId);
    })
  );
  // Telefon kontrolü: uzak erişim servisi (wiring) ve "orkestra-phone" araçları aynı merkezi paylaşır.
  const phoneControl = new PhoneControlHub({
    store: createKvPhoneControlStore(db),
    logger: log.child({ component: 'phone-control' }),
  });
  appScope.add(() => phoneControl.dispose());
  // Ajan araç sunucuları (şef ve uygulama içi tarayıcı) için paylaşılan altyapı.
  const projectChatActions = createProjectChatActions({
    placement: workspacePlacement,
    ensureDefaultRepositoriesRoot: (host) =>
      ensureDefaultRepositoriesRoot({ placement: workspacePlacement, runtimes }, host),
    createProject: (params) => createProject({ db, runtimes }, params),
    getProjectById: (projectId) => getProjectById(db, projectId),
    getProjectByPath: (host, projectPath) => getProjectByPath(db, host, projectPath),
    getProjects: () => getProjects(db),
    // Late-bound: taskService bu fazın hemen aşağısında kurulur; araç çağrıları açılış sonrası gelir.
    moveTaskToProject: (input) => taskService.moveTaskToProject(input),
  });
  const {
    agentTools,
    browserAgentTools,
    simulatorAgentTools,
    projectMemory,
    memoryAgentTools,
    computerAgentTools,
    computerUse,
    computerPermissions,
    openComputerPermissionSettings,
    widgetAgentTools,
    t3AgentTools,
    colabComputeAgentTools,
    phoneAgentTools,
  } = createAgentToolsServices({
    scope: appScope,
    getSshProxy: (connectionId) => infrastructure.ssh.manager.getProxy(connectionId),
    getMacWorkerEndpoint: async (connectionId) => {
      const [endpoint] = await db
        .select({
          id: sshConnections.id,
          host: sshConnections.host,
          port: sshConnections.port,
          username: sshConnections.username,
        })
        .from(sshConnections)
        .where(eq(sshConnections.id, connectionId))
        .limit(1);
      return endpoint;
    },
    previewServers: previewServerAccess,
    isComputerUseEnabled: async () => (await appSettingsService.get('computerUse')).enabled,
    isWidgetsEnabled: async () => (await appSettingsService.get('widgets')).enabled,
    logger: log,
    isSimulatorAgentToolsEnabled: async () =>
      (await appSettingsService.get('simulator')).agentToolsEnabled,
    phoneControl,
    projectChatActions,
  });
  void agentTools.ensureLazyMcpHub().catch((error: unknown) => {
    log.warn('lazy MCP hub initialization failed', { error: String(error) });
  });
  // Atlas: kart metni başlık/commit iletisiyle aynı metin üretimiyle yazılır; servis aşağıda kurulur.
  const atlas = createDesktopAtlasService({
    db,
    userDataDirectory: app.getPath('userData'),
    settings: () => appSettingsService.get('atlas'),
    baseEnv: () => getUserShellEnv(),
    readTranscript: async (conversationId) =>
      (await new ConversationTranscriptCache(db).readInstantTranscript(conversationId)).turns,
    generateText: async (input) => {
      const result = await textGeneration.generateText({ ...input, maxTokens: 700 });
      return result.success ? result.data.text : null;
    },
    notifications: { publish: (input) => notificationService.publish(input) },
    logger: log,
  });
  const atlasAgentTools = new AtlasAgentTools({ tools: agentTools, atlas, logger: log });
  const cinetic = new CineticService({
    settings: () => appSettingsService.get('cinetic'),
    env: () => getUserShellEnv(),
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    logger: log,
  });
  const cineticAgentTools = new CineticAgentTools({
    tools: agentTools,
    cinetic,
    settings: () => appSettingsService.get('cinetic'),
    logger: log,
  });
  if (process.env.NODE_ENV !== 'test' && process.env.CI !== 'true') {
    void cinetic.bootstrapInBackground();
  }
  const mediaProviders = new MediaProvidersService({
    settings: () => appSettingsService.get('mediaProviders'),
    run: nodeMediaCliRunner,
    env: () => getUserShellEnv(),
    adapterPath: resolveDesktopAdapterPath,
    nodeExecutable: process.execPath,
    tools: agentTools,
  });
  const mediaStudio = new MediaStudioService({
    pickImage: async () => {
      const win = getMainWindow();
      const options = {
        properties: ['openFile' as const],
        filters: [{ name: 'Görseller', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
      };
      const result = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0] ?? null;
    },
    showItemInFolder: (filePath) => shell.showItemInFolder(filePath),
    openExternal: (url) => shell.openExternal(url),
  });
  appScope.add(() => atlasAgentTools.dispose());
  appScope.add(() => cineticAgentTools.dispose());
  // Chrome köprüsü varsayılan kapalıdır; yalnızca açık ve uzantı bağlıyken araç sunar.
  const chromeBridge = createChromeBridgeService({ db, tools: agentTools, scope: appScope });
  const conversationMcpServers: readonly ConversationMcpServerProvider[] = [
    browserAgentTools,
    simulatorAgentTools,
    chromeBridge,
    memoryAgentTools,
    computerAgentTools,
    atlasAgentTools,
    mediaProviders,
    cineticAgentTools,
    t3AgentTools,
    colabComputeAgentTools,
  ];
  // Widget'lar yalnızca ACP transcript'inde çizilir; TUI (PTY) konuşmalarına eklenmez.
  // Telefon kontrolü de yalnızca ACP sohbetlerine eklenir (phone-control.md §1).
  const acpConversationMcpServers: readonly ConversationMcpServerProvider[] = [
    ...conversationMcpServers,
    widgetAgentTools,
    phoneAgentTools,
  ];
  const projectSettingsService = new ProjectSettingsService({
    db,
    projects: projectManager,
    workspaceIdentity,
  });
  const createConversationProvider = (options: TaskProviderOpts) =>
    new TuiConversationProvider(
      {
        projectId: options.projectId,
        taskId: options.taskId,
        taskPath: options.taskPath,
        workspaceId: options.workspaceId,
        host: options.host,
        tuiAgents: options.tuiAgents,
        launchContextSource: options.launchContextSource,
      },
      tuiConversationDependencies
    );
  const workspaceCreations = new WorkspaceCreations();
  const sessionCleanupDependencies: SessionCleanupDependencies = {
    getAcpRuntimeClient: async () => clients.acp,
    getProjectTerminals: (projectId: string) => {
      const attached = projectManager.requireAttached(projectId);
      return attached.success ? attached.data.terminals : undefined;
    },
    getTerminalsRuntimeClient,
    getTuiAgentsRuntimeClient,
  };
  const lifecycleSessions: TaskSessionCleanup = {
    resolve: (database, scope, context) =>
      resolveLifecycleSessionTargets(sessionCleanupDependencies, database, scope, context),
    killAcp: (database, scope, targets) =>
      killLifecycleAcpSessions(sessionCleanupDependencies, database, scope, targets),
    killTerminals: (database, scope, context, targets) =>
      killLifecycleTerminalSessions(sessionCleanupDependencies, database, scope, context, targets),
  };
  // Legacy consumers still read raw SSH reachability. Task/workspace mutations use
  // ProjectAttachmentManager.requireAttached instead.
  const hostIsReachable = createHostReachabilityProbe(infrastructure.ssh.manager);
  const taskService = new TaskService({
    db,
    projects: projectManager,
    sessions: taskSessionManager,
    workspacePlacement,
    runtimes,
    lifecycleParticipants,
    sessionLaunchContexts,
    createConversationProvider,
    workspaceIdentity,
    creations: workspaceCreations,
    // Plain task deletion (spec §3): no kernel submit; the host-artifact half rides
    // the workspace removal verbs and the reconcile-sweep tombstones.
    deletion: {
      db,
      runtimes,
      sessionCleanup: lifecycleSessions,
      getMementosRuntimeClient,
      telemetry: telemetryService,
      evictFileSearchRoot: fileSearchRuntime.evictRoot,
    },
  });
  const searchService = createSearchService({
    db,
    sqlite,
    acquireWorkspaceRuntime: (workspaceId) =>
      acquireWorkspaceRuntime(runtimes, workspaceIdentity, workspaceId),
    searchFileSearchRoot,
    getSearchExclusions: async () => (await appSettingsService.get('files')).searchExclude,
    tasks: taskService,
  });
  searchService.initialize();
  const automationRuntime = {
    runtimes,
    getProjectById: (projectId: string) => getProjectById(db, projectId),
  };
  const automationsService = new AutomationsService({
    db,
    runtime: automationRuntime,
    buildDeployment: (automation) =>
      buildAutomationDeployment(
        {
          db,
          getProjectById: (projectId) => getProjectById(db, projectId),
          getRepoFacts: async (project) => {
            const attached = projectManager.requireAttached(project.id);
            return attached.success ? attached.data.repoFacts.get() : null;
          },
          resolveWorkspace: (workspaceId) => workspaceIdentity.resolve(workspaceId),
          resolveWorktreePool: (project) => workspacePlacement.resolveWorktreePool(project),
        },
        automation
      ),
  });
  installAutomationTelemetry(telemetryService, automationsService);
  installTaskTelemetry(telemetryService, taskService, taskSessionManager);
  installLifecycleHookEventBridge({
    agentStatus: agentStatusService,
    onTaskCreated: (handler) => taskService.on('task:created', (task) => handler(task)),
    onTaskArchived: (handler) => taskService.on('task:archived', handler),
  });
  // Atlas otomatik kartı: arşivlemeyi bekletmez, hatası yalnızca durum satırına yazılır.
  appScope.add(
    taskService.on('task:archived', (taskId) => {
      void atlas.onTaskArchived(taskId).catch((error: unknown) => {
        log.warn('Atlas card on archive failed', { taskId, error: String(error) });
      });
    })
  );

  // Unmigrated string-typed consumers get the documented plaintext view over
  // the Secret-typed secrets store (see toPlaintextSecretStore).
  const plaintextSecrets = toPlaintextSecretStore(encryptedAppSecretsStore);
  const accountCredentials = new AccountCredentialStore(plaintextSecrets, log);
  const accountService = createOrkestraAccountService({
    authServerClient: new AccountAuthServerClient(),
    credentials: accountCredentials,
    keyValueStore: new AppDbKeyValueStore<AccountKVSchema>(db, 'account', log),
    oauthClient: new AccountOAuthClient(executeOAuthFlow),
    providerTokenDispatcher: new ProviderTokenDispatcher(providerTokenRegistry),
  });
  const promptLibraryService = createPromptLibraryService({
    db,
    keyValueStore: new AppDbKeyValueStore<PromptLibraryKV>(db, 'prompt-library', log),
  });
  const notificationService = createNotificationService({
    db,
    settings: appSettingsService,
    isAppFocused,
    onAgentEvent: (handler) => agentStatusService.on('agent:event', handler),
    resolveProviderName: (providerId) => {
      try {
        return getPluginMetadata(providerId).name;
      } catch {
        return providerId;
      }
    },
    logger: log,
    createSystemSink: createSystemNotificationSink,
  });
  const stopColabWatchdog = startColabWatchdog({
    deps: {
      reapAutoScaled: () => reapIdleColabAutoScaledSlots(),
    },
    onAutoStop: ({ kind, reason }) => {
      const isAiStop = kind === 'stop_ai';
      notificationService.publish({
        kind: isAiStop ? 'colab-ai-auto-stop' : 'colab-vm-auto-stop',
        groupKey: `colab-auto-stop:${isAiStop ? 'ai' : 'vm'}`,
        title: isAiStop ? 'Colab Yapay Zekâ Durduruldu' : 'Google Colab Otomatik Kapatıldı',
        body: reason,
        target: { kind: 'none' },
        source: { kind: 'app' },
        sound: 'needs_attention',
      });
    },
  });
  if (
    listColabWorkSlots().some((s) => s.autoScaled === true && (s.active || s.phase === 'starting'))
  ) {
    ensureColabAutoScaleReaperRunning();
  }
  appScope.add(() => {
    stopColabWatchdog();
    stopColabAutoScaleReaper();
  });
  const legacyAccountImports = new LegacyAccountImports(db, plaintextSecrets, log);
  const legacyIntegrationAccounts = new LegacyIntegrationAccountsMigration(
    db,
    providerAccountRegistry,
    plaintextSecrets,
    legacyAccountImports
  );
  await migrateGitHubJsonCredentials(providerAccountRegistry);
  const integrationAccountStore = new IntegrationAccountStore(providerAccountRegistry, (id) =>
    legacyIntegrationAccounts.run(id)
  );
  setIntegrationAccountStore(integrationAccountStore);
  const onIntegrationAccountsChanged = (providerId: string) => {
    integrationsEvents.emit(undefined, { type: 'accounts-changed', providerId });
  };
  const integrationConnections = new IntegrationConnectionService(
    providerAccountRegistry,
    integrationAccountStore,
    telemetryService,
    log,
    onIntegrationAccountsChanged
  );
  setIntegrationConnectionService(integrationConnections);
  const providerAccounts = new ProviderAccountService(providerAccountRegistry, {
    prepare: (providerId) => legacyIntegrationAccounts.run(providerId),
    onAccountsChanged: onIntegrationAccountsChanged,
    onRemoved: (account) => {
      if (account.providerId === 'github') clearOctokitCache(account.meta?.host, account.accountId);
      telemetryService.capture('integration_disconnected', { provider: account.providerId });
    },
  });
  setProviderAccountService(providerAccounts);
  const legacyGitHubTokens = new LegacyGitHubTokenMigrationStore(db, plaintextSecrets);
  const githubCliImporter = new GitHubCliAccountImportService(
    integrationConnections,
    runLocalCommand,
    githubIdentityClient
  );
  const readGitHubCredentials = createGitHubCredentialReader(
    integrationAccountStore,
    providerAccountRegistry
  );
  const resolveProjectIntegrationAccount = createProjectIntegrationAccountResolver({
    getStoredIntegrationAccounts: (projectId) => loadStoredIntegrationAccounts(db, projectId),
    listAccounts: (providerId) => providerAccounts.listAccounts(providerId),
    getProjectRepositoryContext: async (projectId) => {
      const project = await getProjectById(db, projectId);
      if (!project) throw new Error(`Project ${projectId} does not exist.`);
      const attached = projectManager.requireAttached(projectId);
      const [storedGitSettings, repoFacts] = await Promise.all([
        loadStoredGitSettings(db, projectId),
        attached.success ? attached.data.repoFacts.get() : null,
      ]);
      return { storedGitSettings, repoFacts };
    },
  });
  // Orkestra git credential helper (spec: github-git-settings §4): loopback
  // server holding tokens desktop-side plus the policy seam consumed by the
  // terminals/source-control controllers and TUI sessions.
  const gitCredentialServer = new GitCredentialServer({
    resolveProjectIntegrationAccount,
    listAccounts: async () =>
      (await listProviderAccountSummaries(providerAccountRegistry, 'github')).filter(
        isGitHubAccountSummary
      ),
    readCredentials: readGitHubCredentials,
    logger: log,
  });
  appScope.add(() => {
    gitCredentialServer.stop();
  });
  const gitCredentials = createGitCredentialsService({
    getAgentGitCredentialsSetting: async (projectId) => {
      const settings = await loadStoredGitSettings(db, projectId);
      return settings.agentGitCredentials ?? DEFAULT_AGENT_GIT_CREDENTIALS;
    },
    resolveProjectIntegrationAccount,
    listAccounts: async () =>
      (await listProviderAccountSummaries(providerAccountRegistry, 'github')).filter(
        isGitHubAccountSummary
      ),
    channels: gitCredentialServer,
    logger: log,
  });
  const issueProviders = createIssueProviderRegistry({ resolveProjectIntegrationAccount });
  const pullRequestsRegistration = new PullRequestsRegistration({
    getClient: getPullRequestsRuntimeClient,
    onResume: (handler) => {
      powerMonitor.on('resume', handler);
      return () => {
        powerMonitor.off('resume', handler);
      };
    },
    onWorkerReady: (handler) =>
      desktopRuntimes.workers.pullRequests.onStateChanged((state) => {
        if (state.kind === 'ready') handler();
      }),
    onProjectOpened: (handler) => projectManager.on('projectOpened', handler),
    onProjectClosed: (handler) => projectManager.on('projectClosed', handler),
    subscribeToProjectRemotes: (projectId, handler) => {
      const attached = projectManager.requireAttached(projectId);
      if (!attached.success || !attached.data.hasRepository) return undefined;
      return attached.data.gitRepository.subscribeRemotes(handler);
    },
    resolveProjectRepositoryUrls: async (projectId) => {
      const attached = projectManager.requireAttached(projectId);
      if (!attached.success || !attached.data.hasRepository) return [];
      const remotes = (
        await attached.data.git.repository.model
          .state(attached.data.repository, 'remotes')
          .snapshot()
      ).data.remotes;
      const resolved = await Promise.all(
        remotes.map(async (remote) => {
          // Bitbucket Cloud / Azure DevOps remotes are recognised locally; only other hosts are
          // probed as GitHub (github.com or GHES).
          const forge = parseForgeRepositoryRef(remote.url);
          if (forge) return [forge.repositoryUrl];
          const repository = await githubRepositoryResolver.resolve(remote.url);
          return repository.success ? [repository.data.repositoryUrl] : [];
        })
      );
      return [...new Set(resolved.flat())];
    },
    // Translates resolver provenance into the registration's structural
    // contract so per-sync identity fails closed with an honest status
    // (spec: github-git-settings §7/§8).
    resolveProjectAuthContext: async (projectId, repositoryUrl) => {
      const provider = pullRequestProviderForRepositoryUrl(repositoryUrl);
      const providerName = pullRequestProviderInfo(provider).name;
      const account = await resolveProjectIntegrationAccount(projectId, provider, {
        kind: 'project',
      });
      // Azure DevOps accounts differ by organization, not host: prefer the account of the
      // repository's organization unless the project pinned one explicitly.
      const selected =
        provider === 'github'
          ? account.value
          : await selectForgeAccountForRepository(repositoryUrl, account, async (accountId) => {
              const stored = await integrationAccountStore.getAccount(provider, accountId);
              const organizationUrl = (stored?.credentials as { organizationUrl?: unknown })
                ?.organizationUrl;
              return typeof organizationUrl === 'string' ? organizationUrl : null;
            });
      if (selected !== null) return ok({ accountId: selected.accountId });
      switch (account.provenance.kind) {
        case 'set':
          return err({
            type: 'disabled',
            message: `${providerName} is disabled for this project.`,
          });
        case 'unresolvable':
        case 'broken-setting':
          return err({
            type: 'account_selection_failed',
            message: `The selected ${providerName} account is no longer connected.`,
          });
        default:
          return err({
            type: 'unconfigured',
            message: `No ${providerName} account is configured for this project.`,
          });
      }
    },
  });
  // Answers the PR worker's per-sync "as whom" requests through the blessed
  // resolver (spec: github-git-settings §8); before this binding, identity
  // requests fail closed and the worker skips the sync.
  bindPullRequestSyncIdentityResolver((repositoryUrl) =>
    pullRequestsRegistration.resolveSyncIdentity(repositoryUrl)
  );
  const githubRepositories = createGitHubRepositoryService({
    listAccounts: () => providerAccounts.listAccounts('github'),
    readCredentials: readGitHubCredentials,
  });
  const githubAuthPlugin = integrationPluginRegistry.get('github');
  const githubDeviceMethod = githubAuthPlugin?.capabilities.auth.methods.find(
    (candidate) => candidate.kind === 'oauth-device'
  );
  if (!githubDeviceMethod || githubDeviceMethod.kind !== 'oauth-device') {
    throw new Error('GitHub integration plugin does not declare an oauth-device auth method.');
  }
  const githubDeviceFlow = new GitHubDeviceFlowService({
    connections: integrationConnections,
    identityClient: githubIdentityClient,
    publishEvent: (event) => githubEvents.emit(undefined, event),
    createDeviceAuth: defaultGitHubDeviceAuthFactory,
    config: {
      clientId: process.env.ORKESTRA_GITHUB_CLIENT_ID ?? githubDeviceMethod.clientId,
      scopes: githubDeviceMethod.scopes,
    },
  });
  // Run-once upgrade step (spec: github-git-settings §10): the legacy
  // single-token import lives behind an app-DB done-flag instead of a
  // recurring startup backfill. The KV github-account backfill retired into
  // Drizzle data migration 0046.
  const githubLegacyTokenImport = new GitHubLegacyTokenImportStep(
    legacyAccountImports,
    legacyGitHubTokens,
    githubIdentityClient
  );
  const githubServices = {
    cliImport: githubCliImporter,
    deviceFlow: githubDeviceFlow,
    legacyTokenImport: githubLegacyTokenImport,
    repositories: githubRepositories,
  };
  setCoreServiceInstances({
    account: accountService,
    appSettings: appSettingsService,
    notifications: notificationService,
    promptLibrary: promptLibraryService,
    providerSettings: providerOverrideSettings,
  });
  try {
    await step('services:telemetry-init', () =>
      telemetryService.initialize({
        appVersion: app.getVersion(),
        isPackaged: app.isPackaged,
        installSource: app.isPackaged ? 'dmg' : 'dev',
      })
    );
  } catch (error) {
    log.warn('telemetry init failed:', error);
  }

  wireAccountTelemetry(accountService);
  projectSettingsService.initialize();
  pullRequestsRegistration.initialize();
  appService.initialize({
    acquireWorkspaceRuntime: createDesktopWorkspaceRuntimeAcquirer(runtimes, workspaceIdentity),
    emitHostEvent: (event) => desktopHostEvents.emit(undefined, event),
  });
  await step('services:app-settings-init', () => appSettingsService.initialize());
  setTrayVisible((await appSettingsService.get('interface')).showTrayIcon);
  applyNativeTheme(await appSettingsService.get('theme'));
  await step('services:automations-init', () => automationsService.initialize());
  await step('services:notifications-init', () => notificationService.initialize());
  installUpdateNotifications(notificationService);
  browserWebContentsRegistry.setKeyboardSettings(await appSettingsService.get('keyboard'));
  setBrowserCorsRelaxationSettings(await appSettingsService.get('browser'));
  await step('services:prompt-library-init', () => promptLibraryService.initialize());
  // Plain project deletion (spec §3): the cascade reuses the task session cleanup and
  // the workspace removal verbs; nothing submits to the operations kernel.
  const projectDeletion: ProjectDeletionDependencies = {
    db,
    runtimes,
    automations: automationsService,
    getMementosRuntimeClient,
    logger: log,
    projects: projectManager,
    pullRequests: pullRequestsRegistration,
    sessionCleanup: lifecycleSessions,
    telemetry: telemetryService,
  };
  // Push-based mirror of each host's workspace registry (ADR 0005).
  const workspaceRegistrySync = new WorkspaceRegistrySyncService({
    db,
    runtimes,
    scope: appScope,
    onError: (context, error) => log.warn(context, { error }),
  });
  const workspaceRegistryBackfill = new WorkspaceRegistryBackfillService({
    db,
    runtimes,
    onError: (context, error) => log.warn(context, { error }),
  });
  const conversationSync = new ConversationSyncService({
    db,
    runtimes,
    scope: appScope,
    autoLinkAdopted: true,
    onError: (context, error) => log.warn(context, { error }),
  });
  const conversationBackfill = new ConversationBackfillService({
    db,
    runtimes,
    onError: (context, error) => log.warn(context, { error }),
  });
  // The operations kernel is gone (ADR 0006 demolition): best-effort cleanup of the
  // orphaned SQLite store older builds left next to the app database.
  cleanupLegacyOperationsDatabases(log);
  // The reconcile sweep (ADR 0006): tombstoned mirror rows are the durable deletion
  // queue; they converge whenever their host is reachable. Boot trigger: the local
  // host attaches once its registry sync is up; the service's internal 10-minute
  // backstop is the retry vehicle (per-item backoff, no separate scheduler).
  const reconcileSweep = new ReconcileSweepService({
    scope: appScope,
    onError: (context, error) => log.warn(context, { error: String(error) }),
  });
  reconcileSweep.registerKind(createWorkspaceDeletionSweepKind({ db, runtimes }));
  // Conversations sweep after workspaces: the same-host ordering heuristic lets a
  // workspace cascade's freshly written conversation tombstones converge in the same
  // pass; correctness never depends on the order (ADR 0006).
  reconcileSweep.registerKind(createConversationDeletionSweepKind({ db, runtimes }));
  const hostAttachments = new HostAttachmentRegistry({
    scope: appScope,
    hosts: infrastructure.hosts,
    logger: log,
  });
  // Registration order is the per-host convergence order. Backfills precede the
  // authoritative live subscription, and workspace convergence precedes deletion sweeps.
  hostAttachments.register({
    label: 'conversation-sync',
    async attach(host) {
      await conversationBackfill.backfillHost(host);
      await conversationSync.attachHost(host);
    },
    detach: (host) => conversationSync.detachHost(host),
  });
  hostAttachments.register({
    label: 'workspace-registry-sync',
    async attach(host) {
      const backfill = await workspaceRegistryBackfill.backfillHost(host);
      if (backfill.status !== 'complete') return;
      await workspaceRegistrySync.attachHost(host);
      reconcileSweep.attachHost(host);
    },
    detach(host) {
      workspaceRegistrySync.detachHost(host);
      reconcileSweep.detachHost(host);
    },
  });
  hostAttachments.register({
    label: 'automations-tombstone-sweep',
    attach: async (host) => {
      if (!isLocalHostRef(host)) await automationsService.sweepDeletionTombstones();
    },
    detach: () => {},
  });
  // "Sync local settings" (spec: release-code-prep §6): mirror the local
  // watcherExclude to hosts whose toggle is ON — on attach, on local change,
  // and when the toggle flips ON. Fire-and-forget so a slow host never blocks
  // the per-host attachment chain; failures are logged inside the service.
  const localSettingsSync = new LocalSettingsSync({
    runtimes,
    getWatcherExclude: async () => (await appSettingsService.get('files')).watcherExclude,
    isSyncEnabled: async (connectionId) => {
      const machines = await infrastructure.ssh.machines.getMachines();
      return machines.find((machine) => machine.id === connectionId)?.syncLocalSettings ?? false;
    },
    logger: log,
  });
  hostAttachments.register({
    label: 'local-settings-sync',
    attach: (host) => {
      void localSettingsSync.attachHost(host);
    },
    detach: (host) => localSettingsSync.detachHost(host),
  });
  const handleLocalSettingsSyncChanged = (key: AppSettingsKey) => {
    if (key === 'files') void localSettingsSync.handleLocalSettingsChanged();
  };
  appSettingsService.on('app-settings:changed', handleLocalSettingsSyncChanged);
  appScope.add(() => {
    appSettingsService.off('app-settings:changed', handleLocalSettingsSyncChanged);
  });
  appScope.add(
    infrastructure.ssh.machines.on('machine:sync-local-settings-changed', (event) => {
      void localSettingsSync.handleSyncToggled(event.connectionId, event.enabled);
    })
  );
  // Tombstoned-while-reachable trigger: constructed here (composition root) and
  // installed on the module bridge the tombstone write paths poke.
  const reconcileSweepTriggers = createReconcileSweepTriggers();
  installReconcileSweepTriggers(reconcileSweepTriggers);
  appScope.add(
    reconcileSweepTriggers.subscribe((host) => {
      void reconcileSweep.sweepHost(host);
    })
  );
  const sessionHygieneDependencies = {
    agentStatus: agentStatusService,
    createSessionIntentStores: createDesktopSessionIntentStores,
    logger: log,
  };
  const sessionHygieneSweep = startPeriodicSweep({
    scope: appScope,
    intervalMs: 10 * 60 * 1000,
    run: () => sweepSessionHygiene(db, sessionHygieneDependencies),
    onError: (error) => {
      log.warn('session hygiene sweep failed', { error: String(error) });
    },
  });
  void sessionHygieneSweep.runNow().catch((error) => {
    log.warn('session hygiene sweep failed', { error: String(error) });
  });
  registerProviderTokenHandlers();
  const localCliGenerator = createLocalCliTextGenerator(log);
  const textGeneration = new TextGenerationService({
    secrets: encryptedAppSecretsStore,
    getSettings: () => appSettingsService.get('textGeneration'),
    fetch: (url, init) => net.fetch(url, init),
    isSecureStorageAvailable,
    localCliGenerator,
    logger: log,
  });
  const desktopAppsHost = new ElectronDesktopAppsHost();
  const desktopAppsConnectors = new DesktopAppConnectorsBridge({
    runtimes,
    version: app.getVersion(),
    logger: log,
  });
  const desktopApps = new DesktopAppsService({
    rootDir: join(app.getPath('userData'), 'desktop-apps'),
    host: desktopAppsHost,
    connectors: desktopAppsConnectors,
    ai: {
      async complete(input) {
        const direct = await textGeneration.generateText(input);
        if (direct.success) return ok(direct.data);
        // Ayrı API anahtarı yapılandırılmadıysa oturumu açık yerel CLI modeliyle yanıtla.
        const cli = await localCliGenerator({
          prompt: input.prompt,
          systemPrompt: input.systemPrompt,
          timeoutMs: 30_000,
        });
        if (cli) return ok(cli);
        return err({ message: direct.error.message });
      },
    },
    logger: log,
  });
  desktopAppsHost.attachService(desktopApps);
  void desktopApps.ensureInitialized().catch((error) => {
    log.warn('desktop-apps initialization failed', { error: String(error) });
  });
  attachDesktopAppDeepLinkHandler((appId) => {
    void desktopApps.launch(appId).catch((error) => {
      log.warn('desktop-app deep-link launch failed', { appId, error: String(error) });
    });
  });
  appScope.add(() => desktopAppsConnectors.dispose());
  const snapshot = new SnapshotService({
    getSettings: () => appSettingsService.get('snapshot'),
    registerShortcut: (accelerator, callback) =>
      app.isReady() ? globalShortcut.register(accelerator, callback) : false,
    unregisterShortcut: (accelerator) => {
      if (app.isReady()) globalShortcut.unregister(accelerator);
    },
    isScreenPermissionGranted: () =>
      process.platform !== 'darwin' ||
      systemPreferences.getMediaAccessStatus('screen') === 'granted',
    focusMainWindow: () => {
      const win = getMainWindow();
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
    logger: log,
  });
  void snapshot.refreshShortcut();
  const handleSnapshotSettingsChanged = (key: AppSettingsKey) => {
    if (key === 'snapshot') void snapshot.refreshShortcut();
  };
  appSettingsService.on('app-settings:changed', handleSnapshotSettingsChanged);
  appScope.add(() => {
    appSettingsService.off('app-settings:changed', handleSnapshotSettingsChanged);
    snapshot.dispose();
  });
  const automationWebhooks = new AutomationWebhookServer({
    secrets: encryptedAppSecretsStore,
    logger: log,
    triggerAutomation: async ({ automationId }) => {
      const all = await automationsService.list();
      const automation = all.find((a) => a.id === automationId);
      if (!automation) return { ok: false, status: 404, error: 'Automation not found' };
      if (!automation.enabled) return { ok: false, status: 409, error: 'Automation is disabled' };
      const runtimeClient = await resolveAutomationRuntimeClient(
        { runtimes, getProjectById: (id) => getProjectById(db, id) },
        automation.projectId
      );
      const started = await runtimeClient.automations.startRun({ automationId });
      if (!started.success) {
        return { ok: false, status: 502, error: JSON.stringify(started.error) };
      }
      return { ok: true, runId: started.data.run.id };
    },
  });
  appScope.add(() => automationWebhooks.dispose());

  // Paylaşımlı ses katmanı + Hey Sovra mini asistan + macOS arka plan uyandırma servisi.
  const voiceRuntime = createVoiceRuntime(db, appScope);
  const hydrogenRunner = new WarmHydrogenRunner({ logger: log });
  const hydrogenRouter = new HydrogenRouter(hydrogenRunner);
  let heySovraRef: HeySovraService | null = null;
  // "Hey Sovra" komutlarını küçük akış modeli yerine Mac'teki yerel Whisper ile yeniden yazıya dök.
  const heySovraCommandRefiner = createHeySovraCommandRefiner({
    isAvailable: async () => {
      const prefs = await voiceRuntime.voiceOperations.getPreferences();
      const status = await voiceRuntime.localStt.detect({
        ...(prefs.localSttPythonPath ? { customPythonPath: prefs.localSttPythonPath } : {}),
      });
      return status.available;
    },
    transcribe: (input) => voiceRuntime.localStt.transcribe(input),
    getPreferences: () => voiceRuntime.voiceOperations.getPreferences(),
    readFile: async (path) => new Uint8Array(await readFile(path)),
    removeFile: (path) => unlink(path),
    silentWav: () => createSilentWavBytes(400, 16_000),
    logger: log,
  });
  const macWakeDaemon = new MacWakeDaemonController({
    userDataDir: app.getPath('userData'),
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    appVersion: app.getVersion(),
    deepLinkScheme: DEEP_LINK_SCHEME,
    onPartial: (text) => heySovraRef?.handleDaemonPartial(text),
    onWake: async (payload) => {
      if (!heySovraRef) return true;
      // Hakemlik sonucu Mac uyandırma servisine döner: kaybederse "duydum" sesi ve dinleme olmaz.
      const res = await heySovraRef.handleDaemonWake(
        {
          source: payload.source,
          commandText: payload.commandText,
          phase: payload.phase,
          daemonCapturing: payload.daemonCapturing,
          ...(payload.score !== undefined ? { score: payload.score } : {}),
        },
        payload.audioPath
          ? { path: payload.audioPath, hasWake: payload.audioHasWake === true }
          : undefined
      );
      return res.granted;
    },
    logger: log,
  });
  const heySovraDeviceActions = new HeySovraDeviceActions({
    openExternalUrl: (url) => shell.openExternal(url),
    clipboard: {
      readText: () => clipboard.readText(),
      readImagePngBase64: () => {
        const image = clipboard.readImage();
        if (image.isEmpty()) return null;
        return image.toPNG().toString('base64');
      },
    },
    chromeBridge,
    phoneControl,
    fetchFn: (input, init) => net.fetch(typeof input === 'string' ? input : input.toString(), init),
    logger: log,
  });
  const heySovraAtlasPort = createHeySovraAtlasPort(atlas, { logger: log });
  const heySovraEcosystemActions = new HeySovraEcosystemActions({
    atlas: heySovraAtlasPort,
    isAtlasAccessEnabled: async () =>
      heySovraRef ? (await heySovraRef.getState({ channel: 'desktop' })).atlasAccessEnabled : true,
    fetchFn: (input, init) => net.fetch(typeof input === 'string' ? input : input.toString(), init),
    // TV ekranını görme: ayrı, sıcak tutulan bir model oturumu (yeni sohbet açmaz).
    tvVision: {
      ask: (prompt, image) =>
        hydrogenRunner.ask(prompt, { images: [image], scope: 'vision', timeoutMs: 14_000 }),
      warmUp: () => hydrogenRunner.warmUp('vision'),
    },
    shrinkScreenshot: (png) => {
      const img = nativeImage.createFromBuffer(png);
      if (img.isEmpty()) return null;
      const small = img.getSize().width > 1024 ? img.resize({ width: 960, quality: 'good' }) : img;
      return { mimeType: 'image/jpeg', dataBase64: small.toJPEG(72).toString('base64') };
    },
    logger: log,
  });
  attachEcosystemActions(heySovraDeviceActions, heySovraEcosystemActions);
  const usageLimitsService = usageLimitsServiceFor({
    runtimes,
    providerSettings: providerOverrideSettings,
  });
  const localHostDisplayName = process.platform === 'darwin' ? 'Mac' : hostname();
  const isHeadless = process.env.SOVRA_HEADLESS === '1';
  const listHeySovraProjects = async () => {
    const [projects, machines] = await Promise.all([
      getProjects(db),
      infrastructure.ssh.machines.getMachines().catch(() => []),
    ]);
    const machineNameById = new Map<string, string>();
    for (const machine of machines) {
      const display = machine.name?.trim() || machine.host?.trim();
      if (display) {
        machineNameById.set(machine.id, display);
      }
    }
    return projects.map((project) =>
      project.type === 'ssh'
        ? {
            id: project.id,
            name: project.name,
            path: project.path,
            baseRef: project.baseRef,
            repositoryWorkspaceId: project.repositoryWorkspaceId,
            machineType: 'ssh' as const,
            sshConnectionId: project.connectionId || null,
            hostName: machineNameById.get(project.connectionId) ?? 'Huawei',
          }
        : {
            id: project.id,
            name: project.name,
            path: project.path,
            baseRef: project.baseRef,
            repositoryWorkspaceId: project.repositoryWorkspaceId,
            machineType: 'local' as const,
            sshConnectionId: null,
            hostName: localHostDisplayName,
          }
    );
  };
  const heySovra = new HeySovraService({
    store: createDbHeySovraStore(db, log),
    router: hydrogenRouter,
    prewarmVoice: () => {
      voiceRuntime.localTts.warmUp();
      if (isHeadless) {
        voiceRuntime.streamingStt.warmUp();
      }
    },
    commandRefiner: heySovraCommandRefiner,
    voice: {
      streamingStt: voiceRuntime.streamingStt,
      getCustomWords: () =>
        voiceRuntime.voiceOperations.getPreferences().then((p) => p.customWords ?? []),
      synthesize: (input) => voiceRuntime.voiceOperations.synthesize(input),
    },
    taskService,
    listProjects: listHeySovraProjects,
    createLocalProject: async ({ name }) => {
      const displayName = name.trim();
      if (!displayName) {
        return { ok: false, error: 'Proje adı boş olamaz.' };
      }
      const toLocalRecord = (project: {
        id: string;
        name: string;
        path: string;
        baseRef: string | null;
        repositoryWorkspaceId: string | null;
      }) => ({
        id: project.id,
        name: project.name,
        path: project.path,
        baseRef: project.baseRef,
        repositoryWorkspaceId: project.repositoryWorkspaceId,
        machineType: 'local' as const,
        sshConnectionId: null,
        hostName: localHostDisplayName,
      });
      try {
        const ensuredRoot = await ensureDefaultRepositoriesRoot(
          { placement: workspacePlacement, runtimes },
          LOCAL_HOST_REF
        );
        if (!ensuredRoot.success) {
          return { ok: false, error: ensuredRoot.error.message };
        }
        const dest = await workspacePlacement.resolveRepositoryDestination(
          LOCAL_HOST_REF,
          displayName
        );
        if (!dest.success) {
          return { ok: false, error: dest.error.message };
        }
        const targetPath = dest.data;
        const existing = await getProjectByPath(db, LOCAL_HOST_REF, targetPath);
        if (existing) {
          return { ok: true, project: toLocalRecord(existing), created: false };
        }
        await mkdir(targetPath, { recursive: true });
        const created = await createProject(
          { db, runtimes },
          {
            type: 'local',
            name: displayName,
            path: targetPath,
            initGitRepository: true,
          }
        );
        if (!created.success) {
          const fallback = await getProjectByPath(db, LOCAL_HOST_REF, targetPath);
          if (fallback) {
            return { ok: true, project: toLocalRecord(fallback), created: false };
          }
          const msg =
            'message' in created.error && typeof created.error.message === 'string'
              ? created.error.message
              : created.error.type;
          return { ok: false, error: msg };
        }
        return { ok: true, project: toLocalRecord(created.data), created: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    listRecentConversations: async () => {
      try {
        const rows = await db
          .select({
            id: conversationRegistryTable.id,
            projectId: conversationRegistryTable.projectId,
            taskId: conversationRegistryTable.taskId,
            title: conversationRegistryTable.title,
            provider: conversationRegistryTable.provider,
            agentStatus: conversationRegistryTable.agentStatus,
            updatedAt: conversationRegistryTable.updatedAt,
          })
          .from(conversationRegistryTable)
          .where(and(liveConversations(), eq(conversationRegistryTable.type, 'acp')))
          .orderBy(desc(conversationRegistryTable.updatedAt))
          .limit(8);
        if (rows.length === 0) return [];
        const allProjects = await getProjects(db).catch(() => []);
        const projectById = new Map(allProjects.map((p) => [p.id, p.name]));
        const out: Array<{
          conversationId: string;
          projectId: string;
          projectName: string;
          taskId: string;
          taskTitle: string;
          provider: string;
          isBackgroundWorker: boolean;
          updatedAt?: number;
          status: 'running' | 'completed' | 'error';
        }> = [];
        for (const row of rows) {
          if (!row.projectId || !row.taskId) continue;
          if (isBackgroundWorkerConversationTitle(row.title)) continue;
          const [taskRow] = await db
            .select({ name: tasksTable.name })
            .from(tasksTable)
            .where(eq(tasksTable.id, row.taskId))
            .limit(1);
          const updatedAtMs = row.updatedAt ? Date.parse(row.updatedAt) : NaN;
          const status: 'running' | 'completed' | 'error' =
            row.agentStatus === 'working'
              ? 'running'
              : row.agentStatus === 'error'
                ? 'error'
                : 'completed';
          out.push({
            conversationId: row.id,
            projectId: row.projectId,
            projectName: projectById.get(row.projectId)?.trim() || 'Proje',
            taskId: row.taskId,
            taskTitle: taskRow?.name?.trim() || row.title?.trim() || 'Görev',
            provider: row.provider?.trim() || 'antigravity',
            isBackgroundWorker: false,
            ...(Number.isFinite(updatedAtMs) ? { updatedAt: updatedAtMs } : {}),
            status,
          });
        }
        return out;
      } catch {
        return [];
      }
    },
    ensureFreeChatProject: async () => {
      const ensured = await ensureFreeChatProject({ db, runtimes });
      if (!ensured.success) return null;
      return {
        id: ensured.data.id,
        name: ensured.data.name,
        path: ensured.data.path,
        baseRef: ensured.data.baseRef,
        repositoryWorkspaceId: ensured.data.repositoryWorkspaceId,
        machineType: 'local' as const,
        sshConnectionId: null,
        hostName: localHostDisplayName,
      };
    },
    deviceActions: heySovraDeviceActions,
    commandHubPorts: {
      createLocalProject: async ({ name, initGitRepository }) => {
        const root = await ensureDefaultRepositoriesRoot(
          { placement: workspacePlacement, runtimes },
          LOCAL_HOST_REF
        );
        if (!root.success) {
          return { ok: false, error: 'Varsayılan proje klasörü çözümlenemedi.' };
        }
        const safeFolder = name
          .trim()
          .replace(/[^\p{L}\p{N}._-]+/gu, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 64);
        if (!safeFolder) {
          return { ok: false, error: 'Geçerli bir proje klasör adı üretilemedi.' };
        }
        const created = await createProject(
          { db, runtimes },
          {
            type: 'local',
            name: name.trim(),
            path: join(root.data, safeFolder),
            initGitRepository: initGitRepository !== false,
          }
        );
        if (!created.success) {
          const message =
            'message' in created.error && typeof created.error.message === 'string'
              ? created.error.message
              : created.error.type;
          return { ok: false, error: message };
        }
        return { ok: true, project: { id: created.data.id, name: created.data.name } };
      },
      createAutomation: async (input) => {
        const created = await automationsService.create({
          projectId: input.projectId,
          name: input.name,
          triggerConfig: { expr: input.cronExpr },
          conversationConfig: {
            prompt: input.prompt,
            provider: input.provider ?? 'antigravity',
            ...(input.model ? { model: input.model } : {}),
            autoApprove: true,
            type: 'acp',
          },
          taskConfig: {
            version: '1',
            taskConfig: { version: '1', name: input.name },
            workspaceConfig: {
              version: '2',
              git: { kind: 'none' },
              workspace: { kind: 'new-worktree' },
            },
          },
          enabled: true,
        });
        if (!created.success) {
          return { ok: false, error: created.error.message };
        }
        return { ok: true, automationId: created.data.id, name: created.data.name };
      },
      getUsageLimits: () =>
        usageLimitsService.peek(LOCAL_HOST_REF, INDICATOR_USAGE_PROVIDERS, 3_000),
    },
    onReminderNotification: (reminder) => {
      notificationService.publish({
        kind: 'hey-sovra-reminder',
        groupKey: `hey-sovra-reminder:${reminder.id}`,
        title: 'Hey Sovra Hatırlatma',
        body: reminder.text,
        target: { kind: 'none' },
        source: { kind: 'app' },
        sound: 'needs_attention',
        dedupeKey: `hey-sovra-reminder:${reminder.id}`,
      });
    },
    onTaskCompletionNotification: (notification) => {
      const hasTaskTarget = Boolean(notification.projectId && notification.taskId);
      const isError = notification.outcome === 'error';
      notificationService.publish({
        kind: isError ? 'hey-sovra-task-error' : 'hey-sovra-task-complete',
        groupKey: `conversation:${notification.conversationId}`,
        title: isError
          ? `Hey Sovra · Sorun: ${notification.projectName}`
          : `Hey Sovra · Tamamlandı: ${notification.projectName}`,
        body: notification.summaryText,
        target: hasTaskTarget
          ? {
              kind: 'task',
              projectId: notification.projectId,
              taskId: notification.taskId,
              conversationId: notification.conversationId,
            }
          : { kind: 'none' },
        source: hasTaskTarget
          ? {
              kind: 'conversation',
              projectId: notification.projectId,
              taskId: notification.taskId,
              conversationId: notification.conversationId,
            }
          : { kind: 'app' },
        sound: notification.voiceDelivered ? null : isError ? 'needs_attention' : 'task_complete',
        dedupeKey: `hey-sovra-task:${notification.turnKey}`,
      });
    },
    atlas: heySovraAtlasPort,
    tekBeyinSync: createTekBeyinSyncStore({
      userDataDir: app.getPath('userData'),
      logger: log,
    }),
    hostName: localHostDisplayName,
    listDispatchAgents: () => listDesktopHeySovraDispatchAgents(),
    resolveDefaultProvider: async () => {
      try {
        const [latest] = await db
          .select({ provider: conversationRegistryTable.provider })
          .from(conversationRegistryTable)
          .where(and(liveConversations(), eq(conversationRegistryTable.type, 'acp')))
          .orderBy(desc(conversationRegistryTable.updatedAt))
          .limit(1);
        return latest?.provider?.trim() || 'antigravity';
      } catch {
        return 'antigravity';
      }
    },
    readConversationLatestReply: async (conversationId) => {
      try {
        // SSH/Huawei sohbetlerinin canlı yanıtını kendi uzak hostundan oku; yerel sohbetlerde LOCAL_HOST_REF kullan.
        const [convRow] = await db
          .select({
            location: conversationRegistryTable.location,
            sshConnectionId: conversationRegistryTable.sshConnectionId,
          })
          .from(conversationRegistryTable)
          .where(eq(conversationRegistryTable.id, conversationId))
          .limit(1);
        const targetHost = convRow
          ? hostRefFromParts(convRow.location, convRow.sshConnectionId)
          : LOCAL_HOST_REF;
        const runtimeClient = await runtimes.client(targetHost);
        if (runtimeClient.success) {
          const history = await runtimeClient.data.acp.loadHistory({ conversationId, limit: 20 });
          if (history.success) {
            const fromLive = extractLatestAssistantTextFromTurns(history.data.turns);
            if (fromLive) return fromLive;
          }
        }
      } catch {
        // Yerel önbellek yedeğine düş
      }
      try {
        const instant = await new ConversationTranscriptCache(db).readInstantTranscript(
          conversationId
        );
        return extractLatestAssistantTextFromTurns(instant.turns);
      } catch {
        return null;
      }
    },
    resolveConversationMeta: async (conversationId) => {
      try {
        const [conv] = await db
          .select({
            projectId: conversationRegistryTable.projectId,
            taskId: conversationRegistryTable.taskId,
            title: conversationRegistryTable.title,
            provider: conversationRegistryTable.provider,
          })
          .from(conversationRegistryTable)
          .where(eq(conversationRegistryTable.id, conversationId))
          .limit(1);
        if (!conv?.projectId || !conv.taskId) return null;
        const [[project], [task]] = await Promise.all([
          db
            .select({ name: projectsTable.name })
            .from(projectsTable)
            .where(eq(projectsTable.id, conv.projectId))
            .limit(1),
          db
            .select({ name: tasksTable.name })
            .from(tasksTable)
            .where(eq(tasksTable.id, conv.taskId))
            .limit(1),
        ]);
        return {
          projectId: conv.projectId,
          projectName: project?.name?.trim() || 'Proje',
          taskId: conv.taskId,
          taskTitle: task?.name?.trim() || conv.title?.trim() || 'Görev',
          provider: conv.provider?.trim() || 'antigravity',
          isBackgroundWorker: isBackgroundWorkerConversationTitle(conv.title),
        };
      } catch {
        return null;
      }
    },
    hasDesktopWindowOpen: () =>
      BrowserWindow.getAllWindows().some(
        (w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized()
      ),
    playHostAudioFallback: async (audioBytes, mimeType) => {
      if (process.platform !== 'darwin' || audioBytes.byteLength === 0) return;
      const ext = mimeType.includes('mpeg') ? '.mp3' : '.wav';
      const filePath = join(tmpdir(), `sovra-announce-${randomUUID()}${ext}`);
      try {
        await writeFile(filePath, audioBytes);
        await new Promise<void>((resolve) => {
          execFile('afplay', [filePath], () => resolve());
        });
      } catch {
        // Ses çalma yedeği asla çökmemelidir.
      } finally {
        await unlink(filePath).catch(() => {});
      }
    },
    daemon: macWakeDaemon,
    showMainWindow,
    showOverlayWindow: showHeySovraOverlayWindow,
    hideOverlayWindow: hideHeySovraOverlayWindow,
    isOverlayWindowVisible: isHeySovraOverlayVisible,
    isMainWindowOnScreen: () => {
      const win = getMainWindow();
      return Boolean(
        win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused()
      );
    },
    hotkey: DEFAULT_HEY_SOVRA_HOTKEY,
    logger: log,
  });
  heySovraRef = heySovra;
  registerHeySovraOverlayIpc();
  const offHeySovraAgentEvents = agentStatusService.on('agent:event', (event) => {
    void heySovra.handleAgentEvent(event);
  });
  const offHeySovraAgentStatus = agentStatusService.on('status:changed', (change) => {
    heySovra.handleAgentStatusChange(change);
  });
  appScope.add(() => {
    offHeySovraAgentEvents();
    offHeySovraAgentStatus();
  });

  // İlk sesli komutta soğuk başlangıç beklemesi olmaması için Hydrogen ACP ön ısıtması.
  // Masaüstü Mac'te yalnızca paylaşımlı masaüstü yönlendiricisi ısıtılır; overlay ve ses işçileri
  // ilk uyandırmada tembel açılır. Huawei/başsız (SOVRA_HEADLESS=1) modda mobil yönlendirici ile
  // yerel TTS/STT işçileri önden ısıtılır.
  if (process.env.CI !== 'true' && process.env.NODE_ENV !== 'test') {
    let mobilePrewarmTimer: ReturnType<typeof setTimeout> | null = null;
    const prewarmTimer = setTimeout(() => {
      heySovra.startSmartHomeTracking();
      if (!isHeadless) {
        hydrogenRouter.warmUp('desktop');
      } else {
        // Başsız Huawei telefon/saat komutlarına yedek ana bilgisayar olarak cevap verir: soğuk
        // dikte (~4 sn) + seslendirme (~10 sn) yüklemesi ilk komutu 15-20 sn geciktiriyordu.
        voiceRuntime.localTts.warmUp();
        voiceRuntime.streamingStt.warmUp();
        mobilePrewarmTimer = setTimeout(() => {
          hydrogenRouter.warmUp('mobile');
        }, 1_500);
        mobilePrewarmTimer.unref();
      }
      if (process.platform === 'darwin') {
        void Promise.all([
          getProjects(db),
          voiceRuntime.voiceOperations
            .getPreferences()
            .then((p) => p.customWords ?? [])
            .catch(() => []),
        ])
          .then(([projects, customWords]) =>
            macWakeDaemon.updateBridgeMeta({
              hotwords: buildStreamingHotwords([
                ...customWords,
                ...HEY_SOVRA_SPOKEN_PROJECT_ALIASES,
                ...projects.map((p) => p.name),
              ]),
            })
          )
          .catch(() => {});
      }
    }, 2500);
    prewarmTimer.unref();
    appScope.add(() => {
      clearTimeout(prewarmTimer);
      if (mobilePrewarmTimer) clearTimeout(mobilePrewarmTimer);
    });
  }

  attachHeySovraDeepLinkHandler((link) => {
    void heySovra
      .triggerWake({ source: link.source, commandText: link.commandText })
      .catch((error) => {
        log.warn('hey-sovra deep-link wake failed', { error: String(error) });
      });
  });
  setTrayHeySovraWakeHandler(() => {
    void heySovra.triggerWake({ source: 'tray' });
  });

  let heySovraShortcutRegistered = false;
  if (app.isReady()) {
    try {
      heySovraShortcutRegistered = globalShortcut.register(DEFAULT_HEY_SOVRA_HOTKEY, () => {
        if (isHeySovraOverlayVisible()) {
          hideHeySovraOverlayWindow();
        } else {
          void heySovra.triggerWake({ source: 'shortcut' });
        }
      });
    } catch {
      heySovraShortcutRegistered = false;
    }
    if (!heySovraShortcutRegistered) {
      log.debug('Hey Sovra global kısayolu kaydedilemedi, sessizce devam ediliyor', {
        hotkey: DEFAULT_HEY_SOVRA_HOTKEY,
      });
    }
  }
  appScope.add(async () => {
    setTrayHeySovraWakeHandler(null);
    if (heySovraShortcutRegistered && app.isReady()) {
      globalShortcut.unregister(DEFAULT_HEY_SOVRA_HOTKEY);
    }
    heySovra.dispose();
    await macWakeDaemon.dispose();
  });

  return {
    account: accountService,
    agentTools,
    automations: automationsService,
    automationWebhooks,
    browserAgentTools,
    chromeBridge,
    projectMemory,
    atlas,
    cinetic,
    mediaProviders,
    mediaStudio,
    computerAgentTools,
    computerUse,
    computerPermissions,
    openComputerPermissionSettings,
    phoneControl,
    conversationMcpServers: acpConversationMcpServers,
    github: githubServices,
    gitCredentials,
    heySovra,
    macWakeDaemon,
    voiceOperations: voiceRuntime.voiceOperations,
    hostIsReachable,
    hostAttachments,
    issueProviders,
    notifications: notificationService,
    previewServerAccess,
    promptLibrary: promptLibraryService,
    projectDeletion,
    projects: projectManager,
    projectSettings: projectSettingsService,
    providerSettings: providerOverrideSettings,
    pullRequestsRegistration,
    search: searchService,
    sessionLaunchContexts,
    snapshot,
    taskService,
    textGeneration,
    taskSessions: taskSessionManager,
    t3AgentTools,
    colabComputeAgentTools,
    workspacePlacement,
    conversationSync,
    desktopApps,
    reconcileSweep,
  };
}

function extractLatestAssistantTextFromTurns(
  turns: ReadonlyArray<{ readonly items: ReadonlyArray<unknown> }>
): string | null {
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const items = turns[t]?.items;
    if (!Array.isArray(items)) continue;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i] as { kind?: unknown; role?: unknown; text?: unknown } | null;
      if (
        item &&
        item.kind === 'message' &&
        item.role === 'assistant' &&
        typeof item.text === 'string' &&
        item.text.trim()
      ) {
        return item.text.trim();
      }
    }
  }
  return null;
}

/**
 * Paketlenmiş eklenti köprüleri (`out/main/adapters`, asar dışına açılır). Ana süreç paketi
 * `out/main` ya da bir alt parça dizininden yüklenebilir; ikisi de denenir.
 */
function resolveDesktopAdapterPath(fileName: string): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    join(here, 'adapters', fileName),
    join(here, '..', 'adapters', fileName),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
