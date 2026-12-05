import { app, shell } from 'electron';
import { providerTokenRegistry } from '@core/features/account/api/node/provider-token-registry';
import type { OrkestraAccountService } from '@core/features/account/node/services/orkestra-account-service';
import { GitHubAuthServerAdapter } from '@core/features/github/node/accounts/github-auth-server-adapter';
import { getIntegrationConnectionService } from '@core/features/integrations/node/integration-connection-service';
import { provisionWorkspaceErrorToWorkspaceError } from '@core/features/workspaces/node/wire-controller';
import type { DesktopControllerContext } from '@core/manifests/node/controllers';
import { appOperations } from '@main/core/app/controller';
import { terminalFileSources } from '@main/core/app/persist-terminal-attachment';
import {
  createDependencyManagerResolver,
  ensureAgentDependenciesProbed,
} from '@main/core/dependencies/dependency-managers';
import { getTerminalColorEnv } from '@main/core/terminal-shell/color-env';
import { withCompensation } from '@main/core/utils/compensation';
import { legacyPortOperations } from '@main/db/legacy-port/controller';
import type { DesktopRuntimes } from '@main/gateway/desktop-runtimes';
import { createAcpRegistryOperations } from '@main/host/acp-registry/acp-registry-operations';
import { setBrowserCorsRelaxationSettings } from '@main/host/browser/browser-profile-session';
import { browserWebContentsRegistry } from '@main/host/browser/browser-webcontents-registry';
import { browserOperations } from '@main/host/browser/controller';
import { createDesktopChromeExtensionOperations } from '@main/host/chrome/chrome-extension-operations';
import { deepLinkCoordinator } from '@main/host/deep-link/deep-link-main';
import { createDeepLinkResolver } from '@main/host/deep-link/deep-link-resolver';
import { createDevPerfOperations } from '@main/host/dev-perf/controller-operations';
import { getLogFilePath, writeRendererLogEntry } from '@main/host/file-logger';
import { createOutsideAgentsService } from '@main/host/outside-agents/outside-agents-operations';
import { createRemoteAccessService } from '@main/host/remote-access/remote-access-operations';
import { encryptedAppSecretsStore } from '@main/host/secrets/encrypted-app-secrets-store';
import { setTrayVisible } from '@main/host/tray';
import { updateOperations } from '@main/host/updates/controller-operations';
import { createVoiceOperations } from '@main/host/voice/voice-operations';
import { applyNativeTheme } from '@main/host/window';
import { log } from '@main/lib/logger';
import { telemetryService } from '@main/lib/telemetry';
import { getUserShellEnv } from '@main/lib/userEnv';
import { appScope } from '../core/app-scope';
import type { DatabaseBundle } from './phases/database';
import type { ServicesBundle } from './phases/services';

export function wireAccountTelemetry(accountService: OrkestraAccountService): void {
  accountService.on('accountChanged', (username, userId, email) => {
    void telemetryService.identify(username, userId, email);
  });
  accountService.on('accountCleared', () => {
    telemetryService.clearIdentity();
  });
}

export function registerProviderTokenHandlers(): void {
  const githubAuthServerAdapter = new GitHubAuthServerAdapter(getIntegrationConnectionService());
  providerTokenRegistry.register('github', (payload) =>
    githubAuthServerAdapter.storeOAuthToken(payload)
  );
}

export type DesktopControllerOptions = Omit<
  DesktopControllerContext,
  'hosts' | 'runtimes' | 'scope' | 'ssh'
>;

export function createDesktopWireOptions(
  database: DatabaseBundle,
  services: ServicesBundle,
  runtimes: DesktopRuntimes
): DesktopControllerOptions {
  const taskService = services.taskService;
  const github = services.github;
  const getDependencyManager = createDependencyManagerResolver(runtimes.clients.hostDependencies);
  return {
    terminalFileSources,
    accountService: services.account,
    acpRegistry: createAcpRegistryOperations(),
    agentTools: services.agentTools,
    agentDependencies: {
      ensureAgentDependenciesProbed,
      getDependencyManager,
    },
    appSettings: database.appSettings,
    automations: services.automations,
    automationWebhooks: services.automationWebhooks,
    browserOperations,
    chromeOperations: {
      getStatus: () => services.chromeBridge.getStatus(),
      configure: (patch) => services.chromeBridge.configure(patch),
      revealToken: () => services.chromeBridge.revealToken(),
      rotateToken: () => services.chromeBridge.rotateToken(),
      disconnect: () => services.chromeBridge.disconnect(),
      ...createDesktopChromeExtensionOperations(),
    },
    compensation: withCompensation,
    conversationMcpServers: services.conversationMcpServers,
    projectMemory: services.projectMemory,
    atlas: services.atlas,
    mediaProviders: services.mediaProviders,
    db: database.db,
    desktopApps: services.desktopApps,
    devPerfOperations: createDevPerfOperations(runtimes),
    editorBuffer: database.editorBuffer,
    github: {
      cliAccountImporter: github.cliImport,
      deviceFlowService: github.deviceFlow,
      repositoryService: github.repositories,
    },
    gitCredentials: services.gitCredentials,
    hostAvailability: runtimes.hostAvailability,
    hostOperations: {
      openExternal: ({ url }) => appOperations.openExternal(url),
      openPath: ({ ref }) => appOperations.openPath(ref),
      showPathInFolder: (input) => appOperations.showPathInFolder(input),
      showWorkspaceItemInFolder: (input) => appOperations.showWorkspaceItemInFolder(input),
      clipboardWriteText: ({ text }) => appOperations.clipboardWriteText(text),
      persistDroppedBlob: (input) => appOperations.persistDroppedBlob(input),
      persistClipboardImage: () => appOperations.persistClipboardImage(),
      showTerminalContextMenu: (input) => appOperations.showTerminalContextMenu(input),
      setMenuKeybindings: (input) => appOperations.setMenuKeybindings(input),
      quit: () => appOperations.quit(),
      resolveQuitConfirmation: (input) => appOperations.resolveQuitConfirmation(input),
      ackShutdownFlush: () => appOperations.ackShutdownFlush(),
      shutdownReady: () => appOperations.shutdownReady(),
      openIn: (input) => appOperations.openIn(input),
      checkInstalledApps: () => appOperations.checkInstalledApps(),
      listInstalledFonts: (input) => appOperations.listInstalledFonts(input),
      openSelectDirectoryDialog: (input) => appOperations.openSelectDirectoryDialog(input),
      openSelectFilesDialog: (input) => appOperations.openSelectFilesDialog(input),
      readPickedFile: ({ token }) => appOperations.readPickedFile(token),
      openSelectAudioFileDialog: (input) => appOperations.openSelectAudioFileDialog(input),
      saveTextFile: (input) => appOperations.saveTextFile(input),
      readAudioFileDataUrl: ({ filePath }) => appOperations.readAudioFileDataUrl(filePath),
      minimizeWindow: () => appOperations.minimizeWindow(),
      toggleMaximizeWindow: () => appOperations.toggleMaximizeWindow(),
      closeWindow: () => appOperations.closeWindow(),
      isWindowMaximized: () => appOperations.isWindowMaximized(),
      getAppVersion: () => appOperations.getAppVersion(),
      getElectronVersion: () => appOperations.getElectronVersion(),
      getPlatform: () => appOperations.getPlatform(),
      getPlatformDisplayName: () => appOperations.getPlatformDisplayName(),
      getDiagnosticLogAttachment: () => appOperations.getDiagnosticLogAttachment(),
      submitFeedback: (input) => appOperations.submitFeedback(input),
      takePendingDeepLinks: () =>
        deepLinkCoordinator.takePending(createDeepLinkResolver(database.db)),
    },
    computerUse: {
      state: services.computerUse,
      permissions: services.computerPermissions,
      openPermissionSettings: services.openComputerPermissionSettings,
    },
    hostIsReachable: services.hostIsReachable,
    issueProviders: services.issueProviders,
    legacyPortOperations,
    lifecycleHooksHost: {
      dataDirectory: app.getPath('userData'),
      secrets: encryptedAppSecretsStore,
      baseEnv: () => getUserShellEnv(),
    },
    logger: log,
    loggingOperations: {
      writeRendererLog: (input) => writeRendererLogEntry(input),
    },
    logHealthHost: {
      logFilePath: getLogFilePath,
      revealInFolder: (path) => shell.showItemInFolder(path),
    },
    notifications: services.notifications,
    previewServerAccess: services.previewServerAccess,
    projectDeletion: services.projectDeletion,
    promptLibrary: services.promptLibrary,
    projects: services.projects,
    projectSettings: services.projectSettings,
    providerSettings: services.providerSettings,
    reconcileSweep: services.reconcileSweep,
    remoteAccess: createRemoteAccessService(database.db, { phoneControl: services.phoneControl }),
    outsideAgents: createOutsideAgentsService(database.db),
    search: services.search,
    sessionLaunchContexts: services.sessionLaunchContexts,
    snapshot: services.snapshot,
    runtimeClients: {
      getMementosRuntimeClient: async () => runtimes.clients.mementos,
      getPullRequestsRuntimeClient: async () => runtimes.clients.pullRequests,
    },
    settingsRuntime: {
      setKeyboardSettings: (settings) => browserWebContentsRegistry.setKeyboardSettings(settings),
      setBrowserSettings: setBrowserCorsRelaxationSettings,
      setTheme: applyNativeTheme,
      setTrayVisible,
    },
    telemetry: telemetryService,
    textGeneration: services.textGeneration,
    taskService,
    taskSessions: services.taskSessions,
    terminalShell: {
      getColorEnv: getTerminalColorEnv,
    },
    updateOperations,
    voiceOperations: createVoiceOperations(database.db, appScope),
    workspaceIdentity: database.workspaceIdentity,
    workspacePlacement: services.workspacePlacement,
    workspaces: {
      async provisionTask(taskId, signal) {
        const result = await taskService.provisionWorkspace(taskId, signal);
        return result.success
          ? result
          : { success: false, error: provisionWorkspaceErrorToWorkspaceError(result.error) };
      },
      reprovisionWorkspace: (workspaceId, options) =>
        taskService.reprovisionWorkspace(workspaceId, options),
    },
  };
}
