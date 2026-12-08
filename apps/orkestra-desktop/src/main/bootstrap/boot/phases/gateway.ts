import { createPeerChatActionsFromController } from '@core/features/agent-extensions/node/peer-chat-actions';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { conversationWireEvents } from '@core/features/conversations/node/event-host';
import { loadActiveAgentStatusConversationIds } from '@core/features/conversations/node/load-active-agent-status-conversation-ids';
import { applyAgentSessionTitle } from '@core/features/conversations/node/renameConversation';
import { getProjects } from '@core/features/projects/node/operations/getProjects';
import { acpAgentStatusBridge } from '@main/core/acp/agent-status-bridge';
import { setAgentStatusConversationEventPublisher } from '@main/core/agent-status/agent-status-service';
import { tuiAgentStatusBridge } from '@main/core/agent-status/tui-agent-status-bridge';
import type { DesktopRuntimes } from '@main/gateway/desktop-runtimes';
import { installDesktopWire, registerDesktopWireControllers } from '@main/gateway/desktop-wire';
import { createDesktopDevServerBridgeParticipant } from '@main/gateway/dev-server-bridge';
import { log } from '@main/lib/logger';
import { appScope } from '../../core/app-scope';
import { runInBackground } from '../../core/background';
import type { ControllersBundle } from './controllers';
import type { DatabaseBundle } from './database';
import type { ServicesBundle } from './services';

export function installGateway(
  controllers: ControllersBundle,
  database: DatabaseBundle,
  services: ServicesBundle,
  runtimes: DesktopRuntimes
): void {
  installDesktopWire();
  registerDesktopWireControllers(controllers);
  // Sohbetler arası mesajlaşma araçları (`list_chats`, `read_chat_messages`, `send_chat_message`)
  // denetleyiciler ayağa kalktıktan sonra `orkestra-extras` MCP sunucusuna bağlanır.
  const conversationsController = controllers.controllers.conversations;
  if (conversationsController) {
    services.t3AgentTools.setPeerChatActions(
      createPeerChatActionsFromController({
        conversationsController,
        getProjects: () => getProjects(database.db),
      })
    );
  }
  const devServerBridgeParticipant = createDesktopDevServerBridgeParticipant(
    runtimes.broker,
    database.workspaceIdentity
  );

  acpAgentStatusBridge.initialize(
    (handler) => conversationEvents.on('conversation:created', handler),
    {
      runtimes: runtimes.broker,
      onLocalWorkerStateChanged: runtimes.workers.acp.onStateChanged.bind(runtimes.workers.acp),
      loadActiveConversationIds: (host) =>
        loadActiveAgentStatusConversationIds(database.db, host, 'acp'),
      // Ajanın oturum başlığı devir/çatal başlıklarını ("… (devam)") ezmez.
      renameConversation: (conversationId, name) =>
        applyAgentSessionTitle(
          {
            db: database.db,
            runtimes: runtimes.broker,
            hostIsReachable: services.hostIsReachable,
          },
          conversationId,
          name
        ),
    }
  );
  const publishConversationEvent = (event: Parameters<typeof conversationWireEvents.emit>[1]) =>
    conversationWireEvents.emit(undefined, event);
  setAgentStatusConversationEventPublisher(publishConversationEvent);
  tuiAgentStatusBridge.initialize({
    runtimes: runtimes.broker,
    onLocalWorkerStateChanged: runtimes.workers.tuiAgents.onStateChanged.bind(
      runtimes.workers.tuiAgents
    ),
    loadActiveConversationIds: (host) =>
      loadActiveAgentStatusConversationIds(database.db, host, 'pty'),
  });
  appScope.add(services.hostAttachments.register(devServerBridgeParticipant));
  appScope.add(
    services.hostAttachments.register({
      label: 'acp-agent-status',
      attach: (host) => acpAgentStatusBridge.attachHost(host),
      detach: (host) => acpAgentStatusBridge.detachHost(host),
    })
  );
  appScope.add(
    services.hostAttachments.register({
      label: 'tui-agent-status',
      attach: (host) => tuiAgentStatusBridge.attachHost(host),
      detach: (host) => tuiAgentStatusBridge.detachHost(host),
    })
  );

  // Mobil uzak erişim varsayılan kapalıdır: ayar açık değilse hiçbir port dinlenmez.
  appScope.add(() => controllers.remoteAccess.dispose());
  runInBackground('remote-access', () => controllers.remoteAccess.start(controllers.controllers));
  // Dış ajan MCP sunucusu da varsayılan kapalıdır; yalnızca 127.0.0.1'e bağlanır.
  appScope.add(() => controllers.outsideAgents.dispose());
  runInBackground('outside-agents', () => controllers.outsideAgents.start(controllers.controllers));

  // Hey Sovra yerel uyandırma HTTP köprüsü (yalnızca macOS 127.0.0.1 + 32-bayt gizli jeton).
  if (process.platform === 'darwin') {
    runInBackground('hey-sovra-bridge', () => services.macWakeDaemon.startBridge());
  }

  runInBackground('account-session', async () => {
    const result = await services.account.initialize();
    if (!result.success) {
      log.warn('Failed to load account session token:', result.error);
    }
  });
}
