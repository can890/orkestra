import { createController, type Controller } from '@orkestra/wire/rpc';
import { heySovraContract } from '../api/contract';
import type { HeySovraService } from './hey-sovra-service';

export function createHeySovraWireController(service: HeySovraService): Controller {
  return createController(heySovraContract, {
    getState: (input) => service.getState(input),
    sendMessage: (input) => service.sendMessage(input),
    processVoiceClip: (input) => service.processVoiceClip(input),
    clearHistory: (input) => service.clearHistory(input),
    newConversation: (input) => service.newConversation(input),
    selectConversation: (input) => service.selectConversation(input),
    cancelListen: (input) => service.cancelListen(input),
    setSettings: (input) => service.setSettings(input),
    triggerWake: (input) => service.triggerWake(input),
    events: service.eventHost,
  });
}
