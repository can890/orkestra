import { cineticContract } from '@core/features/cinetic/api/contract';
import { createController, type Controller } from '@orkestra/wire/rpc';
import type { CineticService } from './cinetic-service';

export function createCineticWireController(service: CineticService): Controller {
  return createController(cineticContract, {
    status: ({ refresh }) => service.status(refresh === true),
    ensureReady: ({ forceReinstall }) =>
      service.ensureReady({ forceReinstall: forceReinstall === true }),
    syncSkills: () => service.syncSkills(),
  });
}
