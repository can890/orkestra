import { defineContract, downloadFile, fallible, procedure, uploadFile } from '@orkestra/wire/rpc';
import { z } from 'zod';

// Sesli komut (dikte) ve sesli yanıt alanının Wire sözleşmesi. API anahtarı yalnızca ana
// süreçte, şifreli uygulama sırları deposunda yaşar; bu sözleşmenin hiçbir çıktısı anahtarı
// (ya da bir parçasını) taşımaz.

export const voiceDomain = 'voice' as const;

/** STT dil seçeneği: ISO-639-1/3 kodu ya da otomatik algılama. */
export const VOICE_AUTO_LANGUAGE = 'auto' as const;

/** ElevenLabs'ın hazır (premade) çok dilli sesi "George"; Türkçe dahil çok dilli modellerle çalışır. */
export const DEFAULT_TTS_VOICE_ID = 'JBFqnCBsd6RMkjVDRZzb';
export const DEFAULT_TTS_VOICE_NAME = 'George';

/** Gömülü Pocket TTS Türkçe varsayılan sesi (Kombina'daki sıcak kadın sesi) ve konuşma modu. */
export const DEFAULT_LOCAL_TTS_VOICE_ID = 'female_2';
export const DEFAULT_LOCAL_TTS_EMOTION = 'sakin' as const;

export const ttsModelIdSchema = z.enum(['eleven_multilingual_v2', 'eleven_flash_v2_5']);
export type TtsModelId = z.infer<typeof ttsModelIdSchema>;

export const ttsProviderSchema = z.enum(['auto', 'local-pocket', 'elevenlabs']);
export type TtsProvider = z.infer<typeof ttsProviderSchema>;

export const effectiveTtsProviderSchema = z.enum(['local-pocket', 'elevenlabs', 'none']);
export type EffectiveTtsProvider = z.infer<typeof effectiveTtsProviderSchema>;

export const ttsEmotionSchema = z.enum(['sakin', 'neutral', 'mutlu', 'şaşkın', 'üzgün', 'kızgın']);
export type TtsEmotion = z.infer<typeof ttsEmotionSchema>;

export type PocketTtsVoiceProfile = {
  readonly id: string;
  readonly name: string;
  readonly gender: 'female' | 'male';
  readonly description: string;
};

export const POCKET_TTS_VOICES: readonly PocketTtsVoiceProfile[] = [
  { id: 'female_2', name: 'Elif', gender: 'female', description: 'Sıcak ve akıcı kadın sesi' },
  { id: 'female_1', name: 'Defne', gender: 'female', description: 'Net ve berrak kadın sesi' },
  { id: 'female_3', name: 'Zeynep', gender: 'female', description: 'Yumuşak ve dingin kadın sesi' },
  { id: 'male_1', name: 'Emre', gender: 'male', description: 'Doğal ve dengeli erkek sesi' },
  { id: 'male_2', name: 'Kerem', gender: 'male', description: 'Tok ve güçlü erkek sesi' },
  { id: 'male_3', name: 'Mert', gender: 'male', description: 'Genç ve dinamik erkek sesi' },
] as const;

export type TtsEmotionOption = {
  readonly id: TtsEmotion;
  readonly label: string;
  readonly hint: string;
};

export const POCKET_TTS_EMOTIONS: readonly TtsEmotionOption[] = [
  { id: 'sakin', label: 'Sakin', hint: 'Dingin ve rahat ton' },
  { id: 'neutral', label: 'Doğal', hint: 'Nötr ve dengeli okuma' },
  { id: 'mutlu', label: 'Mutlu', hint: 'Enerjik ve pozitif ton' },
  { id: 'şaşkın', label: 'Şaşkın', hint: 'Meraklı ve vurgulu ton' },
  { id: 'üzgün', label: 'Üzgün', hint: 'Yumuşak ve duygusal ton' },
  { id: 'kızgın', label: 'Kızgın', hint: 'Sert ve kararlı ton' },
] as const;

export const TTS_PLAYBACK_RATES = [0.9, 1, 1.15, 1.25, 1.5, 1.75, 2] as const;
export type TtsPlaybackRate = (typeof TTS_PLAYBACK_RATES)[number];

export function formatPlaybackRate(rate: number): string {
  return `${Number(rate.toFixed(2))}×`;
}

export function getPocketVoiceLabel(voiceId: string): string {
  return POCKET_TTS_VOICES.find((v) => v.id === voiceId)?.name ?? voiceId;
}

export function getTtsEmotionLabel(emotion: TtsEmotion): string {
  return POCKET_TTS_EMOTIONS.find((e) => e.id === emotion)?.label ?? emotion;
}

export const localTtsStatusSchema = z.object({
  available: z.boolean(),
  engine: z.literal('pocket-tts-turkish').optional(),
  pythonPath: z.string().optional(),
  modelPath: z.string().optional(),
  voices: z.array(z.string()),
  emotions: z.array(ttsEmotionSchema),
  installing: z.boolean().optional(),
  installProgress: z.string().optional(),
  reason: z.string().optional(),
});
export type LocalTtsStatus = z.infer<typeof localTtsStatusSchema>;

export const sttProviderSchema = z.enum([
  'auto',
  'local-streaming',
  'local',
  'openai-compatible',
  'elevenlabs',
]);
export type SttProvider = z.infer<typeof sttProviderSchema>;

export const effectiveSttProviderSchema = z.enum([
  'local-streaming',
  'local',
  'openai-compatible',
  'elevenlabs',
  'none',
]);
export type EffectiveSttProvider = z.infer<typeof effectiveSttProviderSchema>;

export const localSttEngineSchema = z.enum([
  'sherpa-turkish',
  'mlx-whisper',
  'faster-whisper',
  'whisper',
  'whisper-cli',
]);
export type LocalSttEngine = z.infer<typeof localSttEngineSchema>;

export const streamingSttStatusSchema = z.object({
  available: z.boolean(),
  engine: z.literal('sherpa-turkish').optional(),
  pythonPath: z.string().optional(),
  modelPath: z.string().optional(),
  modelId: z.string(),
  modelSizeMb: z.number().int(),
  damgaAvailable: z.boolean().optional(),
  installing: z.boolean().optional(),
  installProgress: z.string().optional(),
  reason: z.string().optional(),
});
export type StreamingSttStatus = z.infer<typeof streamingSttStatusSchema>;

export const localSttStatusSchema = z.object({
  available: z.boolean(),
  engine: localSttEngineSchema.optional(),
  pythonPath: z.string().optional(),
  ffmpegAvailable: z.boolean(),
  cachedModels: z.array(z.string()),
  recommendedModel: z.string().optional(),
  reason: z.string().optional(),
});
export type LocalSttStatus = z.infer<typeof localSttStatusSchema>;

export const DEFAULT_OPENAI_STT_BASE_URL = 'https://api.groq.com/openai/v1';
export const DEFAULT_OPENAI_STT_MODEL = 'whisper-large-v3-turbo';

export const voicePreferencesSchema = z.object({
  /** STT dili: 'tr', 'en' … ya da 'auto'. */
  sttLanguage: z
    .string()
    .trim()
    .min(1)
    .max(8)
    .regex(/^[a-z]{2,3}$|^auto$/),
  ttsVoiceId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/),
  ttsVoiceName: z.string().max(200).optional(),
  ttsModelId: ttsModelIdSchema,
  removeFillerWords: z.boolean().default(true),
  preferredMicrophoneIds: z.array(z.string().max(256)).max(10).default([]),
  sttProvider: sttProviderSchema.default('auto'),
  localSttModel: z.string().trim().max(200).default('auto'),
  localSttPythonPath: z.string().trim().max(500).default(''),
  openAiSttBaseUrl: z.string().trim().max(500).default(DEFAULT_OPENAI_STT_BASE_URL),
  openAiSttModel: z.string().trim().max(200).default(DEFAULT_OPENAI_STT_MODEL),
  autoSendAfterDictation: z.boolean().default(false),
  /** Dikte çıktısında korunacak teknik terimler ve marka adları (Türkçe ek uyumlu). */
  customWords: z.array(z.string().trim().min(1).max(80)).max(200).default([]),
  /** Sesli okuma sağlayıcısı: otomatik (önce gömülü Pocket TTS), yerel Pocket TTS veya ElevenLabs. */
  ttsProvider: ttsProviderSchema.default('auto'),
  /** Gömülü Pocket TTS Türkçe sesi (ör. female_2, male_1). */
  localTtsVoice: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/)
    .default(DEFAULT_LOCAL_TTS_VOICE_ID),
  /** Gömülü Pocket TTS konuşma modu / duygusu. */
  localTtsEmotion: ttsEmotionSchema.default(DEFAULT_LOCAL_TTS_EMOTION),
  /** İsteğe bağlı özel Pocket TTS Python yolu (boşsa gömülü/otomatik ortam kullanılır). */
  localTtsPythonPath: z.string().trim().max(500).default(''),
  /** Sesli okuma hızı (0.75× – 2.5×; hazır seçenekler 0.9× – 2×). */
  ttsPlaybackRate: z.number().min(0.75).max(2.5).default(1),
  /** Açıkken tamamlanan her yeni asistan özeti kendiliğinden sesli okunur. */
  autoSpeakReplies: z.boolean().default(false),
});
export type VoicePreferences = z.infer<typeof voicePreferencesSchema>;

export const DEFAULT_VOICE_PREFERENCES: VoicePreferences = {
  sttLanguage: 'tr',
  ttsVoiceId: DEFAULT_TTS_VOICE_ID,
  ttsVoiceName: DEFAULT_TTS_VOICE_NAME,
  ttsModelId: 'eleven_multilingual_v2',
  removeFillerWords: true,
  preferredMicrophoneIds: [],
  sttProvider: 'auto',
  localSttModel: 'auto',
  localSttPythonPath: '',
  openAiSttBaseUrl: DEFAULT_OPENAI_STT_BASE_URL,
  openAiSttModel: DEFAULT_OPENAI_STT_MODEL,
  autoSendAfterDictation: false,
  customWords: [],
  ttsProvider: 'auto',
  localTtsVoice: DEFAULT_LOCAL_TTS_VOICE_ID,
  localTtsEmotion: DEFAULT_LOCAL_TTS_EMOTION,
  localTtsPythonPath: '',
  ttsPlaybackRate: 1,
  autoSpeakReplies: false,
};

export const voiceStatusSchema = z.object({
  /** Şifreli depoda bir ElevenLabs anahtarı kayıtlı mı? Anahtarın kendisi asla dönmez. */
  hasApiKey: z.boolean(),
  /** Şifreli depoda OpenAI uyumlu (Groq/OpenAI) STT anahtarı kayıtlı mı? */
  hasOpenAiSttApiKey: z.boolean(),
  /** Uygulama içine gömülü hafif anlık Türkçe dikte motoru (sherpa-onnx, ~71 MB). */
  streamingStt: streamingSttStatusSchema,
  /** Sistemde algılanan yerel çevrimdışı dikte motoru (Whisper). */
  localStt: localSttStatusSchema,
  /** Mevcut ayar ve kurulumla etkin olarak kullanılacak dikte sağlayıcısı. */
  effectiveSttProvider: effectiveSttProviderSchema,
  /** Uygulama içine gömülü / yerel Pocket TTS Türkçe motor durumu. */
  localTts: localTtsStatusSchema,
  /** Mevcut ayar ve kurulumla etkin olarak kullanılacak sesli okuma sağlayıcısı. */
  effectiveTtsProvider: effectiveTtsProviderSchema,
  /** Güvenli depolama (safeStorage) bu sistemde kullanılabilir mi? */
  secureStorageAvailable: z.boolean(),
  preferences: voicePreferencesSchema,
});
export type VoiceStatus = z.infer<typeof voiceStatusSchema>;

/** Uzak (mobil) istemciye dönen temizlenmiş ses durumu; API anahtarı, dosya yolu veya STT bilgisi içermez. */
export const remoteVoiceStatusSchema = z.object({
  effectiveTtsProvider: effectiveTtsProviderSchema,
  localTts: z.object({
    available: z.boolean(),
    voices: z.array(z.string()),
    emotions: z.array(ttsEmotionSchema),
    installing: z.boolean().optional(),
  }),
  preferences: z.object({
    localTtsVoice: z.string(),
    localTtsEmotion: ttsEmotionSchema,
    ttsPlaybackRate: z.number(),
    autoSpeakReplies: z.boolean(),
    ttsVoiceId: z.string(),
    ttsVoiceName: z.string().optional(),
  }),
});
export type RemoteVoiceStatus = z.infer<typeof remoteVoiceStatusSchema>;

export const voiceErrorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('missing_api_key') }),
  z.object({ type: z.literal('local_stt_unavailable'), message: z.string() }),
  z.object({ type: z.literal('local_stt_failed'), message: z.string() }),
  z.object({ type: z.literal('local_tts_unavailable'), message: z.string() }),
  z.object({ type: z.literal('local_tts_failed'), message: z.string() }),
  z.object({ type: z.literal('invalid_api_key'), message: z.string() }),
  z.object({ type: z.literal('quota_exceeded'), message: z.string() }),
  z.object({ type: z.literal('rate_limited'), message: z.string() }),
  z.object({ type: z.literal('invalid_input'), message: z.string() }),
  z.object({ type: z.literal('network'), message: z.string() }),
  z.object({ type: z.literal('http'), status: z.number().int(), message: z.string() }),
  z.object({ type: z.literal('storage_unavailable'), message: z.string() }),
]);
export type VoiceError = z.infer<typeof voiceErrorSchema>;

export const voiceSummarySchema = z.object({
  voiceId: z.string(),
  name: z.string(),
  category: z.string().optional(),
  /** Etiketlerden türetilmiş kısa açıklama (ör. "male · british"). */
  description: z.string().optional(),
  previewUrl: z.string().optional(),
});
export type VoiceSummary = z.infer<typeof voiceSummarySchema>;

export const transcriptionSchema = z.object({
  text: z.string(),
  languageCode: z.string().optional(),
});
export type Transcription = z.infer<typeof transcriptionSchema>;

export const microphoneAccessSchema = z.enum([
  'granted',
  'denied',
  'restricted',
  'not-determined',
  'unknown',
]);
export type MicrophoneAccess = z.infer<typeof microphoneAccessSchema>;

/** Kayıtların üst sınırı: 5 dk opus kaydı birkaç MB'dir; 25 MB bolca pay bırakır. */
export const MAX_DICTATION_AUDIO_BYTES = 25 * 1024 * 1024;
/** Tek bir sesli yanıt için okunacak en fazla karakter (yerel Pocket TTS ile uzun özetlere geniş pay). */
export const MAX_SPEECH_CHARACTERS = 4000;
/** Uzak WebSocket çerçeve bütçesini (4 MiB) aşmamak için ham ses parçası üst sınırı (2.5 MiB). */
export const MAX_REMOTE_TTS_AUDIO_BYTES = 2_621_440;

export const voiceContract = defineContract({
  getStatus: procedure({ input: z.void(), output: voiceStatusSchema }),
  getRemoteStatus: procedure({ input: z.void(), output: remoteVoiceStatusSchema }),
  setApiKey: fallible({
    input: z.object({ apiKey: z.string().min(1).max(512) }),
    error: voiceErrorSchema,
  }),
  clearApiKey: fallible({ input: z.void(), error: voiceErrorSchema }),
  setOpenAiSttApiKey: fallible({
    input: z.object({ apiKey: z.string().min(1).max(512) }),
    error: voiceErrorSchema,
  }),
  clearOpenAiSttApiKey: fallible({ input: z.void(), error: voiceErrorSchema }),
  testLocalStt: fallible({
    input: z.void(),
    data: z.object({
      engine: localSttEngineSchema,
      model: z.string(),
      latencyMs: z.number(),
    }),
    error: voiceErrorSchema,
  }),
  testStreamingStt: fallible({
    input: z.void(),
    data: z.object({
      engine: z.literal('sherpa-turkish'),
      model: z.string(),
      latencyMs: z.number(),
    }),
    error: voiceErrorSchema,
  }),
  installStreamingStt: fallible({
    input: z.void(),
    data: streamingSttStatusSchema,
    error: voiceErrorSchema,
  }),
  startDictationStream: fallible({
    input: z.object({ language: z.string().max(8).optional() }),
    data: z.object({
      sessionId: z.string(),
      sampleRate: z.number().int(),
    }),
    error: voiceErrorSchema,
  }),
  pushDictationChunk: fallible({
    input: z.object({
      sessionId: z.string().min(1).max(128),
      pcm16Base64: z.string().max(512_000),
      sampleRate: z.number().int().min(8000).max(96000).optional(),
    }),
    data: z.object({
      text: z.string(),
      isEndpoint: z.boolean(),
    }),
    error: voiceErrorSchema,
  }),
  finishDictationStream: fallible({
    input: z.object({ sessionId: z.string().min(1).max(128) }),
    data: transcriptionSchema,
    error: voiceErrorSchema,
  }),
  cancelDictationStream: procedure({
    input: z.object({ sessionId: z.string().min(1).max(128) }),
    output: z.void(),
  }),
  testLocalTts: fallible({
    input: z.void(),
    data: z.object({
      engine: z.literal('pocket-tts-turkish'),
      voice: z.string(),
      emotion: ttsEmotionSchema,
      latencyMs: z.number(),
    }),
    error: voiceErrorSchema,
  }),
  installLocalTts: fallible({
    input: z.void(),
    data: localTtsStatusSchema,
    error: voiceErrorSchema,
  }),
  setPreferences: fallible({
    input: voicePreferencesSchema.partial(),
    data: voicePreferencesSchema,
    error: voiceErrorSchema,
  }),
  listVoices: fallible({
    input: z.void(),
    data: z.array(voiceSummarySchema),
    error: voiceErrorSchema,
  }),
  /** Kayıtlı anahtarı ElevenLabs'a karşı doğrular (ses listesini çeker). */
  testConnection: fallible({
    input: z.void(),
    data: z.object({ voiceCount: z.number().int() }),
    error: voiceErrorSchema,
  }),
  transcribe: uploadFile({
    input: z.object({ language: z.string().max(8).optional() }),
    maxSize: MAX_DICTATION_AUDIO_BYTES,
    result: transcriptionSchema,
    error: voiceErrorSchema,
  }),
  synthesize: downloadFile({
    input: z.object({
      text: z.string().min(1).max(MAX_SPEECH_CHARACTERS),
      voiceId: voicePreferencesSchema.shape.ttsVoiceId.optional(),
      emotion: ttsEmotionSchema.optional(),
    }),
    error: voiceErrorSchema,
  }),
  synthesizeRemote: fallible({
    input: z
      .object({
        text: z.string().trim().min(1).max(2000),
        voiceId: z.string().min(1).max(64).optional(),
        emotion: ttsEmotionSchema.optional(),
      })
      .strict(),
    data: z.object({
      audioBase64: z.string(),
      mimeType: z.string(),
    }),
    error: voiceErrorSchema,
  }),
  getMicrophoneAccess: procedure({ input: z.void(), output: microphoneAccessSchema }),
  /** macOS'ta henüz sorulmadıysa sistem iznini ister; diğer platformlarda durumu döner. */
  requestMicrophoneAccess: procedure({ input: z.void(), output: microphoneAccessSchema }),
  openMicrophoneSettings: procedure({ input: z.void(), output: z.void() }),
});

export type VoiceContract = typeof voiceContract;
