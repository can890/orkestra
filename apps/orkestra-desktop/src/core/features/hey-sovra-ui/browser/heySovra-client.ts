import { defineContract, eventStream, procedure, type ContractClient } from '@orkestra/wire/rpc';
import { z } from 'zod';
import { domainClient } from '@core/primitives/wire/browser/connection';
import type {
  HeySovraContextCaptureOutput,
  HeySovraEvent,
  HeySovraProcessVoiceClipInput,
  HeySovraProcessVoiceClipOutput,
  HeySovraResolveAgentPermissionInput,
  HeySovraResolveConfirmationInput,
  HeySovraSendMessageInput,
  HeySovraSendMessageOutput,
  HeySovraSetSettingsInput,
  HeySovraState,
  HeySovraTranscribePartialInput,
  HeySovraTranscribePartialOutput,
  HeySovraTriggerWakeInput,
  HeySovraSmartHomeActionInput,
  HeySovraSmartHomeConnectResult,
  HeySovraSmartHomeProviderId,
  HeySovraSmartHomePublicState,
  HeySovraSmartHomeQrPollOutput,
  HeySovraSmartHomeQrStartOutput,
  HeySovraSmartHomeStartGoogleOAuthOutput,
  HeySovraVacuumActionInput,
  HeySovraVacuumActionOutput,
  HeySovraVacuumConfigSummary,
  HeySovraVacuumQrPollOutput,
  HeySovraVacuumQrStartOutput,
} from './types';

export const heySovraDomain = 'heySovra' as const;

const channelInputSchema = z
  .object({
    channel: z.enum(['desktop', 'mobile']).optional(),
  })
  .optional();

/**
 * Ortak wire kontratının arayüz tarafı tanımı.
 * Backend dilimiyle doğrudan dosya bağımlılığı kurmadan `heySovra.*` prosedürlerine
 * ve `heySovra.events` canlı olay akışına bağlanır.
 */
export const heySovraUiContract = defineContract({
  getState: procedure({
    input: channelInputSchema,
    output: z.custom<HeySovraState>(),
  }),
  sendMessage: procedure({
    input: z.custom<HeySovraSendMessageInput>(),
    output: z.custom<HeySovraSendMessageOutput>(),
  }),
  processVoiceClip: procedure({
    input: z.custom<HeySovraProcessVoiceClipInput>(),
    output: z.custom<HeySovraProcessVoiceClipOutput>(),
  }),
  transcribePartial: procedure({
    input: z.custom<HeySovraTranscribePartialInput>(),
    output: z.custom<HeySovraTranscribePartialOutput>(),
  }),
  clearHistory: procedure({
    input: channelInputSchema,
    output: z.custom<HeySovraState>(),
  }),
  newConversation: procedure({
    input: channelInputSchema,
    output: z.custom<HeySovraState>(),
  }),
  selectConversation: procedure({
    input: z.object({
      conversationId: z.string(),
      channel: z.enum(['desktop', 'mobile']).optional(),
    }),
    output: z.custom<HeySovraState>(),
  }),
  cancelListen: procedure({
    input: channelInputSchema,
    output: z.custom<HeySovraState>(),
  }),
  clearError: procedure({
    input: channelInputSchema,
    output: z.custom<HeySovraState>(),
  }),
  suppressDaemon: procedure({
    input: z.object({
      ms: z.number().int().min(500).max(60_000),
    }),
    output: z.object({
      suppressedUntilMs: z.number().int().nonnegative(),
    }),
  }),
  setSettings: procedure({
    input: z.custom<HeySovraSetSettingsInput>(),
    output: z.custom<HeySovraState>(),
  }),
  enrollSpeaker: procedure({
    input: z.object({ seconds: z.number().int().min(8).max(40).optional() }).optional(),
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      state: z.custom<HeySovraState>(),
    }),
  }),
  clearSpeakerProfile: procedure({
    input: z.undefined().optional(),
    output: z.custom<HeySovraState>(),
  }),
  verifySpeaker: procedure({
    input: z.object({
      pcm16Base64: z.string(),
      sampleRate: z.number().int().optional(),
    }),
    output: z.object({
      verified: z.boolean(),
      checked: z.boolean(),
      score: z.number().nullable(),
    }),
  }),
  triggerWake: procedure({
    input: z.custom<HeySovraTriggerWakeInput>(),
    output: z.custom<HeySovraState>(),
  }),
  resolveConfirmation: procedure({
    input: z.custom<HeySovraResolveConfirmationInput>(),
    output: z.custom<HeySovraState>(),
  }),
  resolveAgentPermission: procedure({
    input: z.custom<HeySovraResolveAgentPermissionInput>(),
    output: z.custom<HeySovraState>(),
  }),
  captureScreenContext: procedure({
    input: z.undefined().optional(),
    output: z.custom<HeySovraContextCaptureOutput>(),
  }),
  readClipboardContext: procedure({
    input: z.undefined().optional(),
    output: z.custom<HeySovraContextCaptureOutput>(),
  }),
  vacuumGetConfig: procedure({
    input: z.object({ scanLan: z.boolean().optional() }).optional(),
    output: z.custom<HeySovraVacuumConfigSummary>(),
  }),
  vacuumStartQrPairing: procedure({
    input: z.undefined().optional(),
    output: z.custom<HeySovraVacuumQrStartOutput>(),
  }),
  vacuumPollQrPairing: procedure({
    input: z.object({ sessionId: z.string() }),
    output: z.custom<HeySovraVacuumQrPollOutput>(),
  }),
  vacuumSelectDevice: procedure({
    input: z.object({ did: z.string() }),
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      config: z.custom<HeySovraVacuumConfigSummary>().optional(),
    }),
  }),
  vacuumSaveManualConfig: procedure({
    input: z.object({
      ip: z.string(),
      token: z.string(),
      name: z.string().optional(),
      model: z.string().optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      config: z.custom<HeySovraVacuumConfigSummary>().optional(),
    }),
  }),
  vacuumClearConfig: procedure({
    input: z.undefined().optional(),
    output: z.custom<HeySovraVacuumConfigSummary>(),
  }),
  vacuumAction: procedure({
    input: z.custom<HeySovraVacuumActionInput>(),
    output: z.custom<HeySovraVacuumActionOutput>(),
  }),
  smartHomeGetState: procedure({
    input: z.undefined().optional(),
    output: z.custom<HeySovraSmartHomePublicState>(),
  }),
  smartHomeStartXiaomiQr: procedure({
    input: z.undefined().optional(),
    output: z.custom<HeySovraSmartHomeQrStartOutput>(),
  }),
  smartHomeStartSmartLifeQr: procedure({
    input: z.object({ userCode: z.string() }),
    output: z.custom<HeySovraSmartHomeQrStartOutput>(),
  }),
  smartHomePollQr: procedure({
    input: z.object({ sessionId: z.string() }),
    output: z.custom<HeySovraSmartHomeQrPollOutput>(),
  }),
  smartHomeStartGoogleHomeOAuth: procedure({
    input: z.object({
      clientId: z.string(),
      clientSecret: z.string(),
      redirectPort: z.number().int().optional(),
    }),
    output: z.custom<HeySovraSmartHomeStartGoogleOAuthOutput>(),
  }),
  smartHomePollGoogleHomeOAuth: procedure({
    input: z.object({ sessionId: z.string() }),
    output: z.custom<HeySovraSmartHomeQrPollOutput>(),
  }),
  smartHomeConnectSmartThings: procedure({
    input: z.object({
      useCli: z.literal(true).optional(),
      accessToken: z.string().optional(),
      refreshToken: z.string().optional(),
      clientId: z.string().optional(),
      clientSecret: z.string().optional(),
    }),
    output: z.custom<HeySovraSmartHomeConnectResult>(),
  }),
  smartHomeConnectHaierHon: procedure({
    input: z.object({ email: z.string(), password: z.string() }),
    output: z.custom<HeySovraSmartHomeConnectResult>(),
  }),
  smartHomeConnectBekoHomeWhiz: procedure({
    input: z.object({ username: z.string(), password: z.string() }),
    output: z.custom<HeySovraSmartHomeConnectResult>(),
  }),
  smartHomeConfigureIcsee: procedure({
    input: z.object({
      enabled: z.boolean(),
      name: z.string().optional(),
      localIp: z.string().optional(),
      appPackage: z.string().optional(),
    }),
    output: z.custom<HeySovraSmartHomeConnectResult>(),
  }),
  smartHomeDisconnectProvider: procedure({
    input: z.object({ provider: z.custom<HeySovraSmartHomeProviderId>() }),
    output: z.custom<HeySovraSmartHomePublicState>(),
  }),
  smartHomeAction: procedure({
    input: z.custom<HeySovraSmartHomeActionInput>(),
    output: z.custom<HeySovraVacuumActionOutput>(),
  }),
  events: eventStream({
    key: z.void(),
    event: z.custom<HeySovraEvent>(),
  }),
});

export type HeySovraClient = ContractClient<typeof heySovraUiContract>;

export function getHeySovraClient(): Promise<HeySovraClient> {
  return domainClient<HeySovraClient>(heySovraDomain, heySovraUiContract);
}
