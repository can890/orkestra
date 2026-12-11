import { err, ok, secret, type Secret } from '@orkestra/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_VOICE_PREFERENCES,
  MAX_REMOTE_TTS_AUDIO_BYTES,
  type VoicePreferences,
} from '@core/features/voice/api/contract';
import type { SecretStore } from '@core/primitives/secrets/api/secret-store';
import {
  DESKTOP_TTS_IDLE_UNLOAD_MS,
  HEADLESS_TTS_IDLE_UNLOAD_MS,
  resolveLocalTtsIdleUnloadMs,
} from './local-tts-runner';
import {
  DESKTOP_STREAMING_STT_IDLE_UNLOAD_MS,
  HEADLESS_STREAMING_STT_IDLE_UNLOAD_MS,
  resolveStreamingSttIdleUnloadMs,
} from './streaming-stt-runner';
import {
  createVoiceService,
  ELEVENLABS_API_KEY_SECRET,
  OPENAI_STT_API_KEY_SECRET,
  type VoiceFetch,
  type VoiceServiceDeps,
} from './voice-service';
import { createVoiceWireController } from './wire-controller';

const API_KEY = 'sk_super_secret_value_1234';

function memorySecrets(initial?: string): SecretStore & { values: Map<string, Secret<string>> } {
  const values = new Map<string, Secret<string>>();
  if (initial) values.set(ELEVENLABS_API_KEY_SECRET, secret(initial));
  return {
    values,
    async getSecret(key: string) {
      return values.get(key) ?? null;
    },
    async setSecret(key: string, value: Secret<string>) {
      values.set(key, value);
    },
    async deleteSecret(key: string) {
      values.delete(key);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function setup(overrides: Partial<VoiceServiceDeps> & { apiKey?: string } = {}) {
  const { apiKey, ...depsOverrides } = overrides;
  const secrets = memorySecrets(apiKey);
  let stored: Partial<VoicePreferences> | null = null;
  const warn = vi.fn();
  const fetch = vi.fn<VoiceFetch>(async () => jsonResponse({ voices: [] }));
  const service = createVoiceService({
    secrets,
    preferences: {
      get: async () => stored,
      set: async (next) => {
        stored = next;
      },
    },
    fetch,
    isSecureStorageAvailable: () => true,
    microphone: {
      getAccess: () => 'granted',
      requestAccess: async () => 'granted',
      openSettings: async () => {},
    },
    logger: { warn },
    ...depsOverrides,
  });
  return { service, secrets, fetch, warn, getStored: () => stored };
}

describe('VoiceService anahtar yönetimi', () => {
  it('anahtar yokken ağ çağrısı yapmadan missing_api_key döner', async () => {
    const { service, fetch } = setup();
    expect(await service.listVoices()).toEqual({
      success: false,
      error: { type: 'missing_api_key' },
    });
    const audio = new Blob([new Uint8Array([1])], { type: 'audio/webm' });
    expect(await service.transcribe({ audio, fileName: 'a.webm', mimeType: 'audio/webm' })).toEqual(
      { success: false, error: { type: 'missing_api_key' } }
    );
    expect(await service.synthesize({ text: 'merhaba' })).toEqual({
      success: false,
      error: { type: 'missing_api_key' },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('anahtarı Secret olarak saklar; durum yalnızca varlığını bildirir', async () => {
    const { service, secrets } = setup();
    expect((await service.getStatus()).hasApiKey).toBe(false);
    expect(await service.setApiKey(`  ${API_KEY}  `)).toEqual({ success: true, data: undefined });
    const stored = secrets.values.get(ELEVENLABS_API_KEY_SECRET);
    expect(stored?.expose()).toBe(API_KEY);
    // Secret, JSON dönüşümünde değeri sızdırmaz.
    expect(JSON.stringify({ stored })).not.toContain(API_KEY);
    const status = await service.getStatus();
    expect(status.hasApiKey).toBe(true);
    expect(JSON.stringify(status)).not.toContain(API_KEY);

    expect((await service.clearApiKey()).success).toBe(true);
    expect((await service.getStatus()).hasApiKey).toBe(false);
  });

  it('boşluk içeren anahtarı ve güvensiz depolamayı reddeder', async () => {
    const { service } = setup();
    expect((await service.setApiKey('iki parça')).success).toBe(false);
    const insecure = setup({ isSecureStorageAvailable: () => false });
    const result = await insecure.service.setApiKey(API_KEY);
    expect(result).toMatchObject({ success: false, error: { type: 'storage_unavailable' } });
    expect(insecure.secrets.values.size).toBe(0);
  });

  it('anahtarı yalnızca xi-api-key başlığında gönderir, hata ve günlüklere sızdırmaz', async () => {
    const { service, fetch, warn } = setup({ apiKey: API_KEY });
    fetch.mockResolvedValueOnce(
      jsonResponse({ detail: { status: 'invalid_api_key', message: 'Invalid API key' } }, 401)
    );
    const result = await service.listVoices();
    expect(result).toEqual({
      success: false,
      error: { type: 'invalid_api_key', message: 'Invalid API key' },
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url).not.toContain(API_KEY);
    expect(init.headers['xi-api-key']).toBe(API_KEY);
    expect(JSON.stringify(result)).not.toContain(API_KEY);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(API_KEY);
  });

  it('ağ hatasını network olarak döner ve anahtarı günlüğe yazmaz', async () => {
    const { service, fetch, warn } = setup({ apiKey: API_KEY });
    fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await service.testConnection()).toEqual({
      success: false,
      error: { type: 'network', message: 'fetch failed' },
    });
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(API_KEY);
  });
});

describe('VoiceService istekleri', () => {
  it('ses listesini sayfalar halinde toplar', async () => {
    const { service, fetch } = setup({ apiKey: API_KEY });
    fetch
      .mockResolvedValueOnce(
        jsonResponse({
          voices: [{ voice_id: 'a', name: 'A' }],
          has_more: true,
          next_page_token: 'p2',
        })
      )
      .mockResolvedValueOnce(jsonResponse({ voices: [{ voice_id: 'b', name: 'B' }] }));
    const result = await service.listVoices();
    expect(result.success && result.data.map((voice) => voice.voiceId)).toEqual(['a', 'b']);
    expect(new URL(fetch.mock.calls[1][0]).searchParams.get('next_page_token')).toBe('p2');
  });

  it('dikteyi kayıtlı dil tercihiyle yazıya döker', async () => {
    const { service, fetch } = setup({ apiKey: API_KEY });
    await service.setPreferences({ sttLanguage: 'en' });
    fetch.mockResolvedValueOnce(jsonResponse({ text: 'hello there', language_code: 'en' }));
    const audio = new Blob([new Uint8Array([1, 2])], { type: 'audio/webm' });
    const result = await service.transcribe({
      audio,
      fileName: 'dikte.webm',
      mimeType: 'audio/webm',
    });
    expect(result).toEqual({ success: true, data: { text: 'hello there', languageCode: 'en' } });
    const form = fetch.mock.calls[0][1].body as FormData;
    expect(form.get('language_code')).toBe('en');
  });

  it('ses dışı dosyaları reddeder', async () => {
    const { service, fetch } = setup({ apiKey: API_KEY });
    const result = await service.transcribe({
      audio: new Blob(['x']),
      fileName: 'a.txt',
      mimeType: 'text/plain',
    });
    expect(result).toMatchObject({ success: false, error: { type: 'invalid_input' } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sesli yanıtı tercih edilen sesle üretir', async () => {
    const { service, fetch } = setup({ apiKey: API_KEY });
    fetch.mockResolvedValueOnce(
      new Response(new Uint8Array([9, 8, 7]), { headers: { 'content-type': 'audio/mpeg' } })
    );
    const result = await service.synthesize({ text: '  Merhaba  ' });
    expect(result.success && Array.from(result.data.bytes)).toEqual([9, 8, 7]);
    expect(result.success && result.data.mimeType).toBe('audio/mpeg');
    const [url, init] = fetch.mock.calls[0];
    expect(new URL(url).pathname).toBe(
      `/v1/text-to-speech/${DEFAULT_VOICE_PREFERENCES.ttsVoiceId}`
    );
    expect(JSON.parse(init.body as string)).toMatchObject({ text: 'Merhaba' });
  });

  it('geçersiz tercihleri saklamaz, eksik tercihleri varsayılanla tamamlar', async () => {
    const { service, getStored } = setup();
    expect((await service.setPreferences({ sttLanguage: 'türkçe!' })).success).toBe(false);
    expect(getStored()).toBeNull();
    expect(await service.getPreferences()).toEqual(DEFAULT_VOICE_PREFERENCES);
    const saved = await service.setPreferences({ ttsModelId: 'eleven_flash_v2_5' });
    expect(saved).toEqual({
      success: true,
      data: { ...DEFAULT_VOICE_PREFERENCES, ttsModelId: 'eleven_flash_v2_5' },
    });
  });
});

describe('VoiceService çoklu dikte motorları (yerel ve OpenAI uyumlu)', () => {
  it('auto kipinde hazır yerel motoru ElevenLabs ve Groq anahtarlarına tercih eder', async () => {
    const localTranscribe = vi.fn(async () => ok({ text: 'yerel metin', languageCode: 'tr' }));
    const localDetect = vi.fn(async () => ({
      available: true,
      engine: 'mlx-whisper' as const,
      pythonPath: '/opt/venv/bin/python3',
      ffmpegAvailable: true,
      cachedModels: ['mlx-community/whisper-large-v3-turbo'],
      recommendedModel: 'mlx-community/whisper-large-v3-turbo',
    }));
    const { service, fetch } = setup({
      apiKey: API_KEY,
      localStt: {
        detect: localDetect,
        transcribe: localTranscribe,
        test: vi.fn(async () =>
          ok({
            engine: 'mlx-whisper' as const,
            model: 'mlx-community/whisper-large-v3-turbo',
            latencyMs: 120,
          })
        ),
        dispose: vi.fn(),
      },
    });

    const status = await service.getStatus();
    expect(status.effectiveSttProvider).toBe('local');
    expect(status.localStt.available).toBe(true);

    const audio = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' });
    const result = await service.transcribe({
      audio,
      fileName: 'dikte.webm',
      mimeType: 'audio/webm',
    });
    expect(result).toEqual(ok({ text: 'yerel metin', languageCode: 'tr' }));
    expect(localTranscribe).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();

    const testResult = await service.testLocalStt();
    expect(testResult).toEqual(
      ok({
        engine: 'mlx-whisper',
        model: 'mlx-community/whisper-large-v3-turbo',
        latencyMs: 120,
      })
    );
  });

  it('openai-compatible /audio/transcriptions isteğini Bearer anahtarı ve localhost anahtarsız modla gönderir', async () => {
    const { service, secrets, fetch } = setup();
    await service.setPreferences({
      sttProvider: 'openai-compatible',
      openAiSttBaseUrl: 'https://api.groq.com/openai/v1',
      openAiSttModel: 'whisper-large-v3-turbo',
      sttLanguage: 'tr',
    });
    expect(await service.setOpenAiSttApiKey('  gsk_secret_987  ')).toEqual({
      success: true,
      data: undefined,
    });
    expect(secrets.values.get(OPENAI_STT_API_KEY_SECRET)).toBeDefined();

    const status = await service.getStatus();
    expect(status.hasOpenAiSttApiKey).toBe(true);
    expect(status.effectiveSttProvider).toBe('openai-compatible');

    fetch.mockResolvedValueOnce(jsonResponse({ text: 'groq ses çıktısı', language: 'tr' }));
    const audio = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' });
    const res = await service.transcribe({ audio, fileName: 'dikte.webm', mimeType: 'audio/webm' });
    expect(res).toEqual(ok({ text: 'groq ses çıktısı' }));

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(init?.headers).toEqual({ Authorization: 'Bearer gsk_secret_987' });
    const form = init?.body as FormData;
    expect(form.get('model')).toBe('whisper-large-v3-turbo');
    expect(form.get('language')).toBe('tr');
    expect(form.get('file')).toBeTruthy();

    // Loopback HTTP sunucusu (ör. whisper.cpp server) anahtarsız da etkin olmalıdır.
    await service.clearOpenAiSttApiKey();
    await service.setPreferences({ openAiSttBaseUrl: 'http://127.0.0.1:8080/v1' });
    expect((await service.getStatus()).effectiveSttProvider).toBe('openai-compatible');

    fetch.mockResolvedValueOnce(jsonResponse({ text: 'yerel http çıktısı' }));
    const resLocalHttp = await service.transcribe({
      audio,
      fileName: 'dikte.webm',
      mimeType: 'audio/webm',
    });
    expect(resLocalHttp).toEqual(ok({ text: 'yerel http çıktısı' }));
    const [loopUrl, loopInit] = fetch.mock.calls[1]!;
    expect(loopUrl).toBe('http://127.0.0.1:8080/v1/audio/transcriptions');
    expect(loopInit?.headers).toEqual({});
  });

  it('yerel kip seçiliyken motor yoksa ağ çağrısı yapmadan local_stt_unavailable döner', async () => {
    const { service, fetch } = setup({
      apiKey: API_KEY,
      localStt: {
        detect: async () => ({
          available: false,
          ffmpegAvailable: true,
          cachedModels: [],
          reason: 'mlx_whisper bulunamadı.',
        }),
        transcribe: vi.fn(async () => err({ type: 'local_stt_failed' as const, message: 'hata' })),
        test: vi.fn(async () => err({ type: 'local_stt_unavailable' as const, message: 'yok' })),
        dispose: vi.fn(),
      },
    });
    await service.setPreferences({ sttProvider: 'local' });
    const status = await service.getStatus();
    expect(status.effectiveSttProvider).toBe('none');

    const audio = new Blob([new Uint8Array([1, 2])], { type: 'audio/webm' });
    const result = await service.transcribe({
      audio,
      fileName: 'dikte.webm',
      mimeType: 'audio/webm',
    });
    expect(result).toEqual(
      err({ type: 'local_stt_unavailable', message: 'mlx_whisper bulunamadı.' })
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('VoiceService gömülü Pocket TTS Türkçe motoru', () => {
  it('auto kipinde hazır yerel Pocket TTS motorunu ElevenLabs anahtarına tercih eder ve ses+mod iletir', async () => {
    const localSynth = vi.fn(async () =>
      ok({
        bytes: new Uint8Array([11, 22, 33]),
        mimeType: 'audio/mpeg',
        voice: 'male_2',
        emotion: 'mutlu' as const,
        durationMs: 920,
      })
    );
    const { service, fetch } = setup({
      apiKey: API_KEY,
      localTts: {
        detect: async () => ({
          available: true,
          engine: 'pocket-tts-turkish',
          pythonPath: '/app/pocket-tts/venv/bin/python',
          modelPath: '/app/pocket-tts/model',
          voices: ['female_2', 'female_1', 'male_2'],
          emotions: ['sakin', 'neutral', 'mutlu', 'şaşkın', 'üzgün', 'kızgın'],
        }),
        synthesize: localSynth,
        test: vi.fn(async () =>
          ok({
            engine: 'pocket-tts-turkish' as const,
            voice: 'female_2',
            emotion: 'sakin' as const,
            latencyMs: 280,
          })
        ),
        install: vi.fn(async () =>
          ok({
            available: true,
            engine: 'pocket-tts-turkish' as const,
            voices: ['female_2'],
            emotions: ['sakin' as const],
          })
        ),
        dispose: vi.fn(),
      },
    });

    const status = await service.getStatus();
    expect(status.effectiveTtsProvider).toBe('local-pocket');
    expect(status.localTts.available).toBe(true);

    await service.setPreferences({
      localTtsVoice: 'male_2',
      localTtsEmotion: 'mutlu',
      ttsPlaybackRate: 2,
      autoSpeakReplies: true,
    });
    const savedPrefs = await service.getPreferences();
    expect(savedPrefs.ttsPlaybackRate).toBe(2);
    expect(savedPrefs.autoSpeakReplies).toBe(true);

    const res = await service.synthesize({ text: 'Son özet hazır.' });
    expect(res.success && Array.from(res.data.bytes)).toEqual([11, 22, 33]);
    expect(localSynth).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Son özet hazır.',
        voice: 'male_2',
        emotion: 'mutlu',
      })
    );
    expect(fetch).not.toHaveBeenCalled();

    // İstek bazında ses ve mod geçersiz kılınabilir.
    await service.synthesize({ text: 'Selam', voiceId: 'female_1', emotion: 'şaşkın' });
    expect(localSynth).toHaveBeenLastCalledWith(
      expect.objectContaining({
        voice: 'female_1',
        emotion: 'şaşkın',
      })
    );

    const testRes = await service.testLocalTts();
    expect(testRes).toEqual(
      ok({
        engine: 'pocket-tts-turkish',
        voice: 'female_2',
        emotion: 'sakin',
        latencyMs: 280,
      })
    );
  });

  it('local-pocket seçiliyken motor kurulu değilse local_tts_unavailable döner ve ağ çağrısı yapmaz', async () => {
    const { service, fetch } = setup({
      apiKey: API_KEY,
      localTts: {
        detect: async () => ({
          available: false,
          voices: ['female_2'],
          emotions: ['sakin'],
          reason: 'Pocket TTS henüz kurulmadı.',
        }),
        synthesize: vi.fn(async () => err({ type: 'local_tts_failed' as const, message: 'hata' })),
        test: vi.fn(async () => err({ type: 'local_tts_unavailable' as const, message: 'yok' })),
        install: vi.fn(async () => err({ type: 'local_tts_failed' as const, message: 'yok' })),
        dispose: vi.fn(),
      },
    });
    await service.setPreferences({ ttsProvider: 'local-pocket' });
    expect((await service.getStatus()).effectiveTtsProvider).toBe('none');
    expect(await service.synthesize({ text: 'Deneme' })).toEqual(
      err({ type: 'local_tts_unavailable', message: 'Pocket TTS henüz kurulmadı.' })
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('VoiceService anlık Türkçe akışlı dikte (streamingStt)', () => {
  it('auto kipinde Türkçe için hafif anlık motoru önceliklendirir, fonetik + özel sözlüğü canlı uygular ve İngilizcede Whisper/buluta düşer', async () => {
    const startSession = vi.fn(async () => ok({ sessionId: 'sess-1', sampleRate: 16_000 }));
    const pushChunk = vi.fn(async () =>
      ok({ text: 'Bunu git hop ve typescript ile sovra projesine at', isEndpoint: false })
    );
    const finishSession = vi.fn(async () =>
      ok({ text: 'Bunu git hop ve typescript ile sovra projesine at.', languageCode: 'tr' })
    );
    const cancelSession = vi.fn(async () => undefined);

    const { service } = setup({
      apiKey: API_KEY,
      streamingStt: {
        detect: async () => ({
          available: true,
          engine: 'sherpa-turkish',
          pythonPath: '/app/streaming-stt/venv/bin/python',
          modelPath: '/app/streaming-stt/model',
          modelId: 'mihuai/turkish-stt-66m-v2',
          modelSizeMb: 71,
          damgaAvailable: true,
        }),
        startSession,
        pushChunk,
        finishSession,
        cancelSession,
        test: vi.fn(async () =>
          ok({
            engine: 'sherpa-turkish' as const,
            model: 'mihuai/turkish-stt-66m-v2',
            latencyMs: 14,
          })
        ),
        install: vi.fn(async () =>
          ok({
            available: true,
            engine: 'sherpa-turkish' as const,
            modelId: 'mihuai/turkish-stt-66m-v2',
            modelSizeMb: 71,
          })
        ),
        dispose: vi.fn(),
      },
    });

    await service.setPreferences({ customWords: ['Sovra'] });

    // Türkçe varsayılan dilde effectiveSttProvider local-streaming olur.
    const trStatus = await service.getStatus();
    expect(trStatus.effectiveSttProvider).toBe('local-streaming');
    expect(trStatus.streamingStt.available).toBe(true);

    const started = await service.startDictationStream();
    expect(started).toEqual(ok({ sessionId: 'sess-1', sampleRate: 16_000 }));
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({
        hotwords: expect.arrayContaining(['Sovra', 'GitHub', 'TypeScript']),
      })
    );

    const chunk = await service.pushDictationChunk({
      sessionId: 'sess-1',
      pcm16Base64: 'AAAA',
    });
    expect(chunk).toEqual(
      ok({
        text: 'Bunu GitHub ve TypeScript ile Sovra projesine at',
        isEndpoint: false,
      })
    );

    const finalRes = await service.finishDictationStream('sess-1');
    expect(finalRes).toEqual(
      ok({
        text: 'Bunu GitHub ve TypeScript ile Sovra projesine at.',
        languageCode: 'tr',
      })
    );

    // Kullanıcı İngilizce seçtiğinde otomatik olarak çok dilli sağlayıcıya (ElevenLabs) düşer.
    await service.setPreferences({ sttLanguage: 'en' });
    expect((await service.getStatus()).effectiveSttProvider).toBe('elevenlabs');
  });
});

describe('VoiceWireController uzak TTS uç noktaları', () => {
  it('getRemoteStatus yerel yolları, anahtar durumunu ve STT bilgilerini temizler', async () => {
    const { service } = setup({
      apiKey: API_KEY,
      localTts: {
        detect: async () => ({
          available: true,
          engine: 'pocket-tts-turkish',
          pythonPath: '/Users/secret/pocket/venv/bin/python',
          modelPath: '/Users/secret/pocket/model',
          voices: ['female_2', 'male_1'],
          emotions: ['sakin', 'neutral', 'mutlu'],
          installing: false,
          reason: 'internal-only',
        }),
        synthesize: vi.fn(async () =>
          ok({
            bytes: new Uint8Array([1, 2, 3]),
            mimeType: 'audio/wav',
            voice: 'female_2',
            emotion: 'sakin' as const,
            durationMs: 120,
          })
        ),
        test: vi.fn(async () =>
          ok({
            engine: 'pocket-tts-turkish' as const,
            voice: 'female_2',
            emotion: 'sakin' as const,
            latencyMs: 100,
          })
        ),
        install: vi.fn(async () =>
          ok({
            available: true,
            engine: 'pocket-tts-turkish' as const,
            voices: ['female_2'],
            emotions: ['sakin' as const],
          })
        ),
        dispose: vi.fn(),
      },
    });
    await service.setPreferences({
      localTtsVoice: 'male_1',
      localTtsEmotion: 'mutlu',
      ttsPlaybackRate: 1.5,
      autoSpeakReplies: true,
      localTtsPythonPath: '/Users/secret/custom-python',
      localSttPythonPath: '/Users/secret/stt-python',
      openAiSttBaseUrl: 'https://private.internal/v1',
    });

    const controller = createVoiceWireController(service);
    const remoteStatus = await controller.call('getRemoteStatus', undefined);

    expect(remoteStatus).toEqual({
      effectiveTtsProvider: 'local-pocket',
      localTts: {
        available: true,
        voices: ['female_2', 'male_1'],
        emotions: ['sakin', 'neutral', 'mutlu'],
        installing: false,
      },
      preferences: {
        localTtsVoice: 'male_1',
        localTtsEmotion: 'mutlu',
        ttsPlaybackRate: 1.5,
        autoSpeakReplies: true,
        ttsVoiceId: DEFAULT_VOICE_PREFERENCES.ttsVoiceId,
        ttsVoiceName: DEFAULT_VOICE_PREFERENCES.ttsVoiceName,
      },
    });
    const serialized = JSON.stringify(remoteStatus);
    expect(serialized).not.toContain('pythonPath');
    expect(serialized).not.toContain('modelPath');
    expect(serialized).not.toContain('/Users/secret');
    expect(serialized).not.toContain('hasApiKey');
    expect(serialized).not.toContain('openAiSttBaseUrl');
    expect(serialized).not.toContain(API_KEY);
  });

  it('synthesizeRemote sesi base64 olarak kodlar ve 2.5 MiB sınırını aşan çıktıyı reddeder', async () => {
    const sampleBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02]);
    const localSynth = vi.fn(async () =>
      ok({
        bytes: sampleBytes,
        mimeType: 'audio/wav',
        voice: 'female_2',
        emotion: 'sakin' as const,
        durationMs: 250,
      })
    );
    const { service } = setup({
      localTts: {
        detect: async () => ({
          available: true,
          engine: 'pocket-tts-turkish',
          voices: ['female_2'],
          emotions: ['sakin', 'mutlu'],
        }),
        synthesize: localSynth,
        test: vi.fn(async () =>
          ok({
            engine: 'pocket-tts-turkish' as const,
            voice: 'female_2',
            emotion: 'sakin' as const,
            latencyMs: 100,
          })
        ),
        install: vi.fn(async () =>
          ok({
            available: true,
            engine: 'pocket-tts-turkish' as const,
            voices: ['female_2'],
            emotions: ['sakin' as const],
          })
        ),
        dispose: vi.fn(),
      },
    });

    const controller = createVoiceWireController(service);
    const result = await controller.call('synthesizeRemote', {
      text: '  Merhaba Sovra  ',
      voiceId: 'female_2',
      emotion: 'mutlu',
    });
    expect(result).toEqual(
      ok({
        audioBase64: Buffer.from(sampleBytes).toString('base64'),
        mimeType: 'audio/wav',
      })
    );
    expect(localSynth).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Merhaba Sovra',
        voice: 'female_2',
        emotion: 'mutlu',
      })
    );

    localSynth.mockResolvedValueOnce(
      ok({
        bytes: new Uint8Array(MAX_REMOTE_TTS_AUDIO_BYTES + 1),
        mimeType: 'audio/wav',
        voice: 'female_2',
        emotion: 'sakin' as const,
        durationMs: 9000,
      })
    );
    const oversized = await controller.call('synthesizeRemote', { text: 'Çok uzun ses' });
    expect(oversized).toEqual(
      err({
        type: 'local_tts_failed',
        message: 'Ses parçası uzak iletim sınırını aşıyor.',
      })
    );

    // VoiceService.synthesize doğrudan localTts durationMs bilgisini korur.
    localSynth.mockResolvedValueOnce(
      ok({
        bytes: sampleBytes,
        mimeType: 'audio/wav',
        voice: 'female_2',
        emotion: 'sakin' as const,
        durationMs: 2450,
      })
    );
    const direct = await service.synthesize({ text: 'Süre testi' });
    expect(direct).toEqual(
      ok({
        bytes: sampleBytes,
        mimeType: 'audio/wav',
        durationMs: 2450,
      })
    );
  });
});

describe('Ses işçileri boşta kapatma süreleri (bellek optimizasyonu)', () => {
  it('masaüstünde Pocket TTS 10 dk, Streaming STT 3 dk; yalnız SOVRA_HEADLESS=1 iken 6 saat olur', () => {
    expect(resolveLocalTtsIdleUnloadMs({})).toBe(DESKTOP_TTS_IDLE_UNLOAD_MS);
    expect(DESKTOP_TTS_IDLE_UNLOAD_MS).toBe(10 * 60_000);
    expect(resolveLocalTtsIdleUnloadMs({ SOVRA_HEADLESS: '1' })).toBe(HEADLESS_TTS_IDLE_UNLOAD_MS);
    expect(HEADLESS_TTS_IDLE_UNLOAD_MS).toBe(6 * 60 * 60_000);

    expect(resolveStreamingSttIdleUnloadMs({})).toBe(DESKTOP_STREAMING_STT_IDLE_UNLOAD_MS);
    expect(DESKTOP_STREAMING_STT_IDLE_UNLOAD_MS).toBe(3 * 60_000);
    expect(resolveStreamingSttIdleUnloadMs({ SOVRA_HEADLESS: '1' })).toBe(
      HEADLESS_STREAMING_STT_IDLE_UNLOAD_MS
    );
    expect(HEADLESS_STREAMING_STT_IDLE_UNLOAD_MS).toBe(6 * 60 * 60_000);
  });
});
