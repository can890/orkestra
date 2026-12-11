import { createController, type Controller } from '@orkestra/wire/rpc';
import { heySovraContract } from '../api/contract';
import type { HeySovraService } from './hey-sovra-service';

export function createHeySovraWireController(service: HeySovraService): Controller {
  return createController(heySovraContract, {
    getState: (input) => service.getState(input),
    sendMessage: (input) => service.sendMessage(input),
    processVoiceClip: (input) => service.processVoiceClip(input),
    transcribePartial: (input) => service.transcribePartial(input),
    clearHistory: (input) => service.clearHistory(input),
    newConversation: (input) => service.newConversation(input),
    selectConversation: (input) => service.selectConversation(input),
    cancelListen: (input) => service.cancelListen(input),
    clearError: (input) => service.clearError(input),
    setSettings: (input) => service.setSettings(input),
    triggerWake: (input) => service.triggerWake(input),
    claimWake: (input) => service.claimWake(input),
    suppressDaemon: (input) => service.suppressDaemon(input),
    enrollSpeaker: (input) => service.enrollSpeaker(input),
    clearSpeakerProfile: () => service.clearSpeakerProfile(),
    verifySpeaker: (input) => service.verifySpeaker(input),
    getSyncSnapshot: () => service.getSyncSnapshot(),
    mergeSyncSnapshot: (input) => service.mergeSyncSnapshot(input),
    resolveConfirmation: (input) => service.resolveConfirmation(input),
    resolveAgentPermission: (input) => service.resolveAgentPermission(input),
    captureScreenContext: () => service.captureScreenContext(),
    readClipboardContext: () => service.readClipboardContext(),
    vacuumGetConfig: (input) => service.vacuumGetConfig(input),
    vacuumStartQrPairing: () => service.vacuumStartQrPairing(),
    vacuumPollQrPairing: (input) => service.vacuumPollQrPairing(input),
    vacuumSelectDevice: (input) => service.vacuumSelectDevice(input),
    vacuumSaveManualConfig: (input) => service.vacuumSaveManualConfig(input),
    vacuumClearConfig: () => service.vacuumClearConfig(),
    vacuumAction: (input) => service.vacuumAction(input),
    events: service.eventHost,
  });
}
