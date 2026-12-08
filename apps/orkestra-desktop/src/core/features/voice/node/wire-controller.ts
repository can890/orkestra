import { err, ok } from '@orkestra/shared';
import { createController, type Controller } from '@orkestra/wire/rpc';
import { MAX_REMOTE_TTS_AUDIO_BYTES, voiceContract } from '@core/features/voice/api/contract';
import type { VoiceService } from './voice-service';

// Ses alanının Wire denetleyicisi; tüm işi VoiceService'e devreder.

export type VoiceOperations = Pick<
  VoiceService,
  | 'getStatus'
  | 'setApiKey'
  | 'clearApiKey'
  | 'setOpenAiSttApiKey'
  | 'clearOpenAiSttApiKey'
  | 'testLocalStt'
  | 'testStreamingStt'
  | 'installStreamingStt'
  | 'startDictationStream'
  | 'pushDictationChunk'
  | 'finishDictationStream'
  | 'cancelDictationStream'
  | 'testLocalTts'
  | 'installLocalTts'
  | 'setPreferences'
  | 'listVoices'
  | 'testConnection'
  | 'transcribe'
  | 'synthesize'
  | 'getMicrophoneAccess'
  | 'requestMicrophoneAccess'
  | 'openMicrophoneSettings'
>;

export function createVoiceWireController(voice: VoiceOperations): Controller {
  return createController(voiceContract, {
    getStatus: () => voice.getStatus(),
    getRemoteStatus: async () => {
      const status = await voice.getStatus();
      return {
        effectiveTtsProvider: status.effectiveTtsProvider,
        localTts: {
          available: status.localTts.available,
          voices: status.localTts.voices,
          emotions: status.localTts.emotions,
          ...(status.localTts.installing !== undefined
            ? { installing: status.localTts.installing }
            : {}),
        },
        preferences: {
          localTtsVoice: status.preferences.localTtsVoice,
          localTtsEmotion: status.preferences.localTtsEmotion,
          ttsPlaybackRate: status.preferences.ttsPlaybackRate,
          autoSpeakReplies: status.preferences.autoSpeakReplies,
          ttsVoiceId: status.preferences.ttsVoiceId,
          ...(status.preferences.ttsVoiceName !== undefined
            ? { ttsVoiceName: status.preferences.ttsVoiceName }
            : {}),
        },
      };
    },
    setApiKey: ({ apiKey }) => voice.setApiKey(apiKey),
    clearApiKey: () => voice.clearApiKey(),
    setOpenAiSttApiKey: ({ apiKey }) => voice.setOpenAiSttApiKey(apiKey),
    clearOpenAiSttApiKey: () => voice.clearOpenAiSttApiKey(),
    testLocalStt: () => voice.testLocalStt(),
    testStreamingStt: () => voice.testStreamingStt(),
    installStreamingStt: () => voice.installStreamingStt(),
    startDictationStream: (input, meta) => voice.startDictationStream(input, meta.signal),
    pushDictationChunk: (input, meta) => voice.pushDictationChunk(input, meta.signal),
    finishDictationStream: ({ sessionId }, meta) =>
      voice.finishDictationStream(sessionId, meta.signal),
    cancelDictationStream: ({ sessionId }) => voice.cancelDictationStream(sessionId),
    testLocalTts: () => voice.testLocalTts(),
    installLocalTts: () => voice.installLocalTts(),
    setPreferences: (patch) => voice.setPreferences(patch),
    listVoices: (_input, meta) => voice.listVoices(meta.signal),
    testConnection: (_input, meta) => voice.testConnection(meta.signal),
    transcribe: async ({ language }, file, meta) => {
      const audio = new Blob([new Uint8Array(await file.bytes())], { type: file.mimeType });
      return voice.transcribe(
        { audio, fileName: file.name || 'dikte.webm', mimeType: file.mimeType, language },
        meta.signal
      );
    },
    synthesize: async ({ text, voiceId, emotion }, meta) => {
      const result = await voice.synthesize({ text, voiceId, emotion }, meta.signal);
      if (!result.success) return result;
      const { bytes, mimeType } = result.data;
      const ext = mimeType === 'audio/wav' ? 'wav' : 'mp3';
      return ok({
        meta: { name: `yanit.${ext}`, mimeType, size: bytes.byteLength },
        source: singleChunk(bytes),
      });
    },
    synthesizeRemote: async ({ text, voiceId, emotion }, meta) => {
      const result = await voice.synthesize({ text, voiceId, emotion }, meta.signal);
      if (!result.success) return result;
      const { bytes, mimeType } = result.data;
      if (bytes.byteLength > MAX_REMOTE_TTS_AUDIO_BYTES) {
        return err({
          type: 'local_tts_failed',
          message: 'Ses parçası uzak iletim sınırını aşıyor.',
        });
      }
      return ok({
        audioBase64: Buffer.from(bytes).toString('base64'),
        mimeType,
      });
    },
    getMicrophoneAccess: () => voice.getMicrophoneAccess(),
    requestMicrophoneAccess: () => voice.requestMicrophoneAccess(),
    openMicrophoneSettings: () => voice.openMicrophoneSettings(),
  });
}

async function* singleChunk(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}
