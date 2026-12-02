import { err, ok } from '@orkestra/shared';
import type { Scope } from '@orkestra/shared/concurrency';
import { createEventStreamHost } from '@orkestra/wire/live';
import { createController, type Controller } from '@orkestra/wire/rpc';
import { desktopAppsContract } from '../api';
import type { DesktopAppsService } from './desktop-apps-service';

export function createDesktopAppsWireController(
  service: DesktopAppsService,
  scope: Scope
): Controller {
  const eventsHost = createEventStreamHost(desktopAppsContract.events);
  const unsubscribe = service.subscribe((payload) => {
    eventsHost.emit(undefined, payload);
  });
  scope.add(async () => {
    unsubscribe();
    await service.dispose();
  });
  return createController(desktopAppsContract, {
    list: () => service.list(),
    get: async ({ id }) => {
      const result = await service.get(id);
      return result.success ? ok(result.data) : err(result.error);
    },
    findBySource: (query) => service.findBySource(query),
    install: async (input) => {
      const result = await service.install(input);
      return result.success ? ok(result.data) : err(result.error);
    },
    updateCode: async (input) => {
      const result = await service.updateCode(input);
      return result.success ? ok(result.data) : err(result.error);
    },
    updateSettings: async (input) => {
      const result = await service.updateSettings(input);
      return result.success ? ok(result.data) : err(result.error);
    },
    approveUpdate: async ({ id }) => {
      const result = await service.approveUpdate(id);
      return result.success ? ok(result.data) : err(result.error);
    },
    syncFromSource: async ({ id }) => {
      const result = await service.syncFromSource(id);
      return result.success ? ok(result.data) : err(result.error);
    },
    launch: async ({ id }) => {
      const result = await service.launch(id);
      return result.success ? ok(result.data) : err(result.error);
    },
    stop: async ({ id }) => {
      const result = await service.stop(id);
      return result.success ? ok(result.data) : err(result.error);
    },
    uninstall: async ({ id }) => {
      const result = await service.uninstall(id);
      return result.success ? ok(result.data) : err(result.error);
    },
    revealBundle: async ({ id }) => {
      const result = await service.revealBundle(id);
      return result.success ? ok(result.data) : err(result.error);
    },
    events: eventsHost,
  });
}
