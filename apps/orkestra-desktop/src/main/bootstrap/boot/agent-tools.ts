import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { evaluateHostLoad, readHostLoadSnapshot } from '@orkestra/core/runtimes/acp/node';
import { refreshInstalledGoogleWorkspaceBridges } from '@orkestra/core/runtimes/agent-config/node';
import type { Scope } from '@orkestra/shared/concurrency';
import type { Logger } from '@orkestra/shared/logger';
import { app, desktopCapturer, shell, systemPreferences } from 'electron';
import { ColabComputeAgentTools } from '@core/features/agent-extensions/node/colab-compute-agent-tools';
import type { PeerChatActions } from '@core/features/agent-extensions/node/peer-chat-actions';
import type { ProjectChatActions } from '@core/features/agent-extensions/node/project-chat-actions';
import { T3AgentTools } from '@core/features/agent-extensions/node/t3-agent-tools';
import { BrowserAgentTools } from '@core/features/browser/node/agent-tools/browser-agent-tools';
import type { LoopbackForwardBackend } from '@core/features/browser/node/agent-tools/loopback-forwarding';
import {
  ACCESSIBILITY_SETTINGS_URL,
  SCREEN_RECORDING_SETTINGS_URL,
  ComputerAgentTools,
} from '@core/features/computer-use/node/computer-agent-tools';
import { ComputerDesktop } from '@core/features/computer-use/node/computer-desktop';
import {
  nodeProcessRunner,
  tmpScratchFiles,
} from '@core/features/computer-use/node/computer-process';
import { ComputerUseState } from '@core/features/computer-use/node/computer-use-state';
import { PhoneAgentTools } from '@core/features/phone-control/node/phone-agent-tools';
import type { PhoneControlHub } from '@core/features/phone-control/node/phone-control-hub';
import { MemoryAgentTools } from '@core/features/project-memory/node/memory-agent-tools';
import { ProjectMemorySettingsStore } from '@core/features/project-memory/node/memory-settings';
import { ProjectMemoryStore } from '@core/features/project-memory/node/memory-store';
import { ProjectMemoryService } from '@core/features/project-memory/node/project-memory-service';
import { SimulatorAgentTools } from '@core/features/simulator/node/agent-tools/simulator-agent-tools';
import { SimulatorService } from '@core/features/simulator/node/simctl';
import { WidgetAgentTools } from '@core/features/widgets/node/widget-agent-tools';
import type { SshClientProxy } from '@core/primitives/ssh/api/node/ssh-client-proxy';
import { AgentToolsHost } from '@core/services/agent-tools/node/agent-tools-host';
import { workspaceServerLayout } from '@core/services/hosts/node/workspace-server/layout';
import { agentBrowserPort } from '@main/host/browser/agent-browser-port';

export type AgentToolsServices = {
  /** Şef ve tarayıcı araçlarının paylaştığı RPC sunucusu, köprü betiği ve SSH ters tünelleri. */
  readonly agentTools: AgentToolsHost;
  /** Her ACP konuşmasına eklenen "orkestra-browser" MCP sunucusu. */
  readonly browserAgentTools: BrowserAgentTools;
  /** "orkestra-simulator" MCP sunucusu; yalnızca macOS'ta ve ayar açıkken eklenir. */
  readonly simulatorAgentTools: SimulatorAgentTools;
  /** Proje başına ortak hafıza (userData altında); ayar kapalıyken araç sunucusu eklenmez. */
  readonly projectMemory: ProjectMemoryService;
  /** Ayarı açık projelerin konuşmalarına eklenen "orkestra-memory" MCP sunucusu. */
  readonly memoryAgentTools: MemoryAgentTools;
  /** "orkestra-computer" sunucusu (yalnızca macOS, çift kilit); kilitler ve etkinlik günlüğü. */
  readonly computerUse: ComputerUseState;
  readonly computerAgentTools: ComputerAgentTools;
  /** Sistem Ayarları'nda izin bölümünü açar; eksikse macOS izin listesine uygulamayı kaydeder. */
  readonly openComputerPermissionSettings: (
    pane: 'accessibility' | 'screen-recording'
  ) => Promise<void>;
  /** İzin durumu; sormak izin istemini tetiklemez. */
  readonly computerPermissions: () => { accessibility: boolean; screenRecording: boolean };
  /** Yalnızca ACP konuşmalarına eklenen "orkestra-widgets" MCP sunucusu. */
  readonly widgetAgentTools: WidgetAgentTools;
  /** Gizli değer istemi, worktree durumu ve PR/CI araçlarını sunan "orkestra-extras" MCP sunucusu. */
  readonly t3AgentTools: T3AgentTools;
  /** Her konuşmaya Google Colab uzak işlem gücü ve yapay zekâ kontrolünü sunan "orkestra-colab" MCP sunucusu. */
  readonly colabComputeAgentTools: ColabComputeAgentTools;
  /**
   * "orkestra-phone" MCP sunucusu: yalnızca yerel ACP sohbetlerine ve en az bir eşleşmiş telefon
   * kontrolü açık bildirmişse eklenir (bkz. `agents/architecture/phone-control.md`).
   */
  readonly phoneAgentTools: PhoneAgentTools;
};

function resolveOrkestraStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ORKESTRA_STATE_DIR?.trim();
  if (explicit) return explicit;
  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  if (xdgStateHome) return join(xdgStateHome, 'orkestra');
  return join(homedir(), '.local', 'state', 'orkestra');
}

/**
 * Ajanlara sunulan Orkestra araç sunucularını kurar. Konuşmalar denetleyicisi şefi aynı
 * altyapıyla çalıştırır ve tarayıcı araçlarını her ACP oturumuna bağlanırken ekler.
 */
export function createAgentToolsServices(deps: {
  scope: Scope;
  getSshProxy(connectionId: string): SshClientProxy | undefined;
  getMacWorkerEndpoint?(
    connectionId: string
  ): Promise<{ id: string; host: string; port: number; username: string } | undefined>;
  previewServers: LoopbackForwardBackend;
  /** Genel "Bilgisayar kullanımı" ayarı (varsayılan kapalı). */
  isComputerUseEnabled(): Promise<boolean>;
  /** "Sohbet widget'ları" ayarının güncel değeri. */
  isWidgetsEnabled(): Promise<boolean>;
  logger: Logger;
  /** "Ajanın iOS Simülatör'ü kullanmasına izin ver" ayarı. */
  isSimulatorAgentToolsEnabled(): Promise<boolean>;
  /** Telefon kontrolü merkezi; uzak erişim servisi de aynı örneği kullanır. */
  phoneControl: PhoneControlHub;
  /** Serbest sohbetten yeni proje oluşturup sohbeti otomatik taşıma eylemleri. */
  projectChatActions?: ProjectChatActions;
  /** Sohbetler arası listeleme, geçmiş okuma ve mesaj gönderme eylemleri. */
  peerChatActions?: PeerChatActions;
}): AgentToolsServices {
  const agentTools = new AgentToolsHost({
    localDirectory: join(app.getPath('userData'), 'agent-tools'),
    nodeExecutable: process.execPath,
    logger: deps.logger,
    remote: {
      getProxy: deps.getSshProxy,
      // Uzak köprü workspace-server ile gelen Node çalışma zamanıyla çalışır.
      nodePath: (home) => posix.join(workspaceServerLayout(home).currentLink, 'node'),
    },
    lazyMcpHub: {
      stateDir: resolveOrkestraStateDir(),
    },
  });
  if (process.env.NODE_ENV !== 'test' && process.env.CI !== 'true') {
    void refreshInstalledGoogleWorkspaceBridges(homedir()).catch(() => {});
  }
  // Ana süreçteki tarayıcı kaydı ve sayfa kontrolcüleri.
  const browser = agentBrowserPort;
  const browserAgentTools = new BrowserAgentTools({
    tools: agentTools,
    browser,
    previewServers: deps.previewServers,
    logger: deps.logger,
  });
  const simulatorAgentTools = new SimulatorAgentTools({
    tools: agentTools,
    simulator: new SimulatorService(),
    isEnabled: deps.isSimulatorAgentToolsEnabled,
    logger: deps.logger,
  });
  const memoryDirectory = join(app.getPath('userData'), 'project-memory');
  const projectMemory = new ProjectMemoryService(
    new ProjectMemoryStore({ rootDir: join(memoryDirectory, 'projects') }),
    new ProjectMemorySettingsStore(join(memoryDirectory, 'settings.json'))
  );
  const memoryAgentTools = new MemoryAgentTools({
    tools: agentTools,
    memory: projectMemory,
    logger: deps.logger,
  });
  const computerUse = new ComputerUseState({
    isGloballyEnabled: deps.isComputerUseEnabled,
    platform: process.platform,
  });
  const computerPermissions = () => ({
    // false: izin istemini tetikleme, yalnızca durumu oku.
    accessibility:
      process.platform === 'darwin' && systemPreferences.isTrustedAccessibilityClient(false),
    screenRecording:
      process.platform === 'darwin' &&
      systemPreferences.getMediaAccessStatus('screen') === 'granted',
  });
  const computerAgentTools = new ComputerAgentTools({
    tools: agentTools,
    state: computerUse,
    desktop: new ComputerDesktop({ run: nodeProcessRunner, scratch: tmpScratchFiles }),
    permissions: computerPermissions,
    logger: deps.logger,
  });
  const openComputerPermissionSettings = async (pane: 'accessibility' | 'screen-recording') => {
    if (process.platform === 'darwin') {
      if (
        pane === 'screen-recording' &&
        systemPreferences.getMediaAccessStatus('screen') !== 'granted'
      ) {
        // macOS'ta uygulama önce gerçek bir ekran yakalama isteği yapmazsa üstteki
        // "Ekran ve Sistem Sesi Kaydı" (kTCCServiceScreenCapture) listesinde görünmez.
        // Promise asılı kalmasın diye 1.5 sn zaman aşımıyla sınırla.
        await Promise.race([
          desktopCapturer
            .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
            .catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
        ]);
      } else if (
        pane === 'accessibility' &&
        !systemPreferences.isTrustedAccessibilityClient(false)
      ) {
        systemPreferences.isTrustedAccessibilityClient(true);
      }
    }
    await shell.openExternal(
      pane === 'accessibility' ? ACCESSIBILITY_SETTINGS_URL : SCREEN_RECORDING_SETTINGS_URL
    );
  };
  const widgetAgentTools = new WidgetAgentTools({
    tools: agentTools,
    isEnabled: deps.isWidgetsEnabled,
    logger: deps.logger,
  });
  const t3AgentTools = new T3AgentTools({
    tools: agentTools,
    secretsTmpDir: join(app.getPath('userData'), 'ephemeral-secrets'),
    logger: deps.logger,
    projectChatActions: deps.projectChatActions,
    peerChatActions: deps.peerChatActions,
  });
  const peerChatActions = deps.peerChatActions;
  const colabComputeAgentTools = new ColabComputeAgentTools({
    tools: agentTools,
    logger: deps.logger,
    // Huawei gibi SSH makinelerindeki projeler de Mac üzerinden Colab'a aktarılır.
    getSshProxy: deps.getSshProxy,
    // İzin Mac'te tutulur. Uzak sohbet adı, model beyanı veya komut parametresi yetki vermez.
    allowMacWorker: async (id) => {
      if (process.platform !== 'darwin' || !deps.getMacWorkerEndpoint) return false;
      try {
        const file = join(app.getPath('userData'), 'colab-mac-hosts.json');
        const info = await lstat(file);
        if (
          !info.isFile() ||
          info.uid !== process.getuid?.() ||
          (info.mode & 0o077) !== 0 ||
          info.size > 16384
        )
          return false;
        const allowed: unknown = JSON.parse(await readFile(file, 'utf8'));
        const endpoint = await deps.getMacWorkerEndpoint(id);
        if (!endpoint || !Array.isArray(allowed)) return false;
        const key = createHash('sha256')
          .update(JSON.stringify([endpoint.id, endpoint.host, endpoint.port, endpoint.username]))
          .digest('hex');
        return allowed.includes(key);
      } catch {
        return false;
      }
    },
    // Yerel ve SSH proje bilgisayarlarında aynı yük ölçütlerini kullan.
    readHostLoad: (remote) => (remote ? evaluateHostLoad(remote) : readHostLoadSnapshot()),
    // Colab modelinde çalışan sohbetin kendi motorunu kapatmasını engellemek için.
    ...(peerChatActions?.getConversationProvider
      ? {
          resolveConversationProvider: (conversationId: string) =>
            peerChatActions.getConversationProvider?.(conversationId) ?? Promise.resolve(null),
        }
      : {}),
  });
  const phoneAgentTools = new PhoneAgentTools({
    tools: agentTools,
    hub: deps.phoneControl,
    logger: deps.logger,
  });
  deps.scope.add(async () => {
    phoneAgentTools.dispose();
    colabComputeAgentTools.dispose();
    t3AgentTools.dispose();
    widgetAgentTools.dispose();
    computerAgentTools.dispose();
    memoryAgentTools.dispose();
    simulatorAgentTools.dispose();
    browserAgentTools.dispose();
    await agentTools.dispose();
  });
  return {
    agentTools,
    browserAgentTools,
    simulatorAgentTools,
    projectMemory,
    memoryAgentTools,
    computerUse,
    computerAgentTools,
    openComputerPermissionSettings,
    computerPermissions,
    widgetAgentTools,
    t3AgentTools,
    colabComputeAgentTools,
    phoneAgentTools,
  };
}
