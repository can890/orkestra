import { createController, type Controller } from '@orkestra/wire/rpc';
import { heySovraContract } from '../api/contract';
import type { HeySovraService } from './hey-sovra-service';

export function createHeySovraWireController(service: HeySovraService): Controller {
  return createController(heySovraContract, {
    getState: () => service.getState(),
    sendMessage: (input) => service.sendMessage(input),
    processVoiceClip: (input) => service.processVoiceClip(input),
    clearHistory: () => service.clearHistory(),
    setSettings: (input) => service.setSettings(input),
    triggerWake: (input) => service.triggerWake(input),
    events: service.eventHost,
  });
}
