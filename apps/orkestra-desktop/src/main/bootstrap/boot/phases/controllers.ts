import type { Scope } from '@orkestra/shared/concurrency';
import type { Controller } from '@orkestra/wire/rpc';
import type { OutsideAgentsService } from '@core/features/outside-agents/node/outside-agents-service';
import type { RemoteAccessService } from '@core/features/remote-access/node/remote-access-service';
import {
  desktopNodeControllers,
  type DesktopControllerContext,
} from '@core/manifests/node/controllers';
import { desktopDomainContracts } from '@core/manifests/shared/domain-contracts';
import type { DesktopRuntimes } from '@main/gateway/desktop-runtimes';
import { appScope } from '../../core/app-scope';
import { createDesktopWireOptions } from '../wiring';
import type { DatabaseBundle } from './database';
import type { InfrastructureBundle } from './infrastructure';
import type { ServicesBundle } from './services';

export type ControllersBundle = {
  readonly controllers: Record<string, Controller>;
  /** Mobil uzak erişim servisi; açılışta `installGateway` başlatır. */
  readonly remoteAccess: RemoteAccessService;
  /** Dış ajan MCP sunucusu; açılışta `installGateway` başlatır. */
  readonly outsideAgents: OutsideAgentsService;
  readonly scope: Scope;
};

export async function bootControllers(
  database: DatabaseBundle,
  infrastructure: InfrastructureBundle,
  runtimes: DesktopRuntimes,
  services: ServicesBundle
): Promise<ControllersBundle> {
  if (import.meta.env.DEV) assertDomainKeyParity();
  const options = createDesktopWireOptions(database, services, runtimes);
  const scope = appScope.child('desktop-controllers');
  try {
    const entries = await Promise.all(
      Object.entries(desktopNodeControllers).map(async ([domain, contribution]) => {
        const controllerScope = scope.child(`controller:${domain}`);
        const context: DesktopControllerContext = {
          ...options,
          hosts: infrastructure.hosts,
          runtimes: runtimes.broker,
          scope: controllerScope,
          ssh: infrastructure.ssh,
        };
        const controller = await contribution.create(context);
        if (controller.dispose) controllerScope.add(() => controller.dispose?.());
        return [domain, controller] as const;
      })
    );
    const controllers = Object.fromEntries(entries);
    const conversationsController = controllers.conversations;
    if (conversationsController) {
      const assertRpcSuccess = (result: unknown, stepName: string) => {
        if (
          result &&
          typeof result === 'object' &&
          'success' in result &&
          (result as { success?: unknown }).success === false
        ) {
          const detail =
            'error' in result ? JSON.stringify((result as { error?: unknown }).error) : stepName;
          throw new Error(`ACP oturumu başlatılamadı (${stepName}): ${detail}`);
        }
      };
      services.heySovra.setDispatchedConversationStarter(async (conversationId) => {
        const attachResult = await conversationsController.call('acp.attach', { conversationId });
        assertRpcSuccess(attachResult, 'attach');
        // attach askıda kayıt oluşturur; loadHistory oturumu gerçekten uyandırıp ilk isteği çalıştırır.
        const loadResult = await conversationsController.call('acp.loadHistory', {
          conversationId,
          limit: 1,
        });
        assertRpcSuccess(loadResult, 'loadHistory');
      });
    }
    return {
      controllers,
      remoteAccess: options.remoteAccess,
      outsideAgents: options.outsideAgents,
      scope,
    };
  } catch (error) {
    await scope.dispose(error);
    throw error;
  }
}

function assertDomainKeyParity(): void {
  const contractDomains = Object.keys(desktopDomainContracts).sort();
  const controllerDomains = Object.keys(desktopNodeControllers).sort();
  if (
    contractDomains.length === controllerDomains.length &&
    contractDomains.every((domain, index) => domain === controllerDomains[index])
  ) {
    return;
  }

  const contractSet = new Set(contractDomains);
  const controllerSet = new Set(controllerDomains);
  const missingControllers = contractDomains.filter((domain) => !controllerSet.has(domain));
  const unknownControllers = controllerDomains.filter((domain) => !contractSet.has(domain));
  throw new Error(
    `Desktop Wire domain mismatch: missing controllers [${missingControllers.join(
      ', '
    )}], unknown controllers [${unknownControllers.join(', ')}]`
  );
}
