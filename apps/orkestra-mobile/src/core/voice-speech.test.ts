import { WireError } from '@orkestra/wire/rpc';
import { describe, expect, it, vi } from 'vitest';
import type { TranscriptEntry } from './mappers';
import type { NativeTtsEvent } from './native-bridge';
import {
  MobileSpokenRepliesController,
  POCKET_TTS_EMOTIONS,
  POCKET_TTS_VOICES,
  TTS_PLAYBACK_RATES,
  formatPlaybackRate,
  getPocketVoiceLabel,
  getTtsEmotionLabel,
  latestSpeakableAssistantText,
  markdownToSpeechText,
  splitSpeechChunks,
  type AudioLike,
} from './voice-speech';
import type { RemoteApi } from './wire-client';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function createFakeAudio() {
  const created: Array<AudioLike & { played: number; paused: number }> = [];
  const factory = (): AudioLike => {
    const audio: AudioLike & { played: number; paused: number } = {
      src: '',
      playbackRate: 1,
      defaultPlaybackRate: 1,
      preservesPitch: false,
      onended: null,
      onerror: null,
      played: 0,
      paused: 0,
      async play() {
        audio.played += 1;
      },
      pause() {
        audio.paused += 1;
      },
    };
    created.push(audio);
    return audio;
  };
  return { factory, created };
}

function makeApi(handler: (path: string, input: unknown) => Promise<unknown>): RemoteApi {
  return {
    call: (path, input) => handler(path, input),
    live: () => {
      throw new Error('unused');
    },
  };
}

describe('Pocket TTS Türkçe kataloğu ve yardımcıları', () => {
  it('Mac ile birebir 6 Türkçe ses, 6 mod ve 7 hız seçeneği içerir', () => {
    expect(POCKET_TTS_VOICES.map((v) => [v.id, v.name])).toEqual([
      ['female_2', 'Elif'],
      ['female_1', 'Defne'],
      ['female_3', 'Zeynep'],
      ['male_1', 'Emre'],
      ['male_2', 'Kerem'],
      ['male_3', 'Mert'],
    ]);
    expect(POCKET_TTS_EMOTIONS.map((e) => [e.id, e.label])).toEqual([
      ['sakin', 'Sakin'],
      ['neutral', 'Doğal'],
      ['mutlu', 'Mutlu'],
      ['şaşkın', 'Şaşkın'],
      ['üzgün', 'Üzgün'],
      ['kızgın', 'Kızgın'],
    ]);
    expect(TTS_PLAYBACK_RATES).toEqual([0.9, 1, 1.15, 1.25, 1.5, 1.75, 2]);
    expect(formatPlaybackRate(1)).toBe('1×');
    expect(formatPlaybackRate(1.25)).toBe('1.25×');
    expect(getPocketVoiceLabel('female_2')).toBe('Elif');
    expect(getTtsEmotionLabel('sakin')).toBe('Sakin');
  });
});

describe('markdownToSpeechText ve splitSpeechChunks', () => {
  it('kod bloklarını, tabloları, HTML etiketlerini ve çıplak URL’leri temizler', () => {
    const md = [
      '## Özet',
      '',
      'Değişiklikler **tamamlandı** ve [rapor](https://example.com) hazır.',
      '',
      '```ts',
      'const secret = 42;',
      '```',
      '',
      '| Alan | Durum |',
      '| --- | --- |',
      '| Test | Geçti |',
      '',
      'Detay için https://sovra.local/log adresine bakabilirsin.',
      '<div>HTML metni</div>',
    ].join('\n');

    const speech = markdownToSpeechText(md, { maxChars: 2400 });
    expect(speech).toContain('Özet.');
    expect(speech).toContain('Değişiklikler tamamlandı ve rapor hazır.');
    expect(speech).toContain('(kod bloğu atlandı)');
    expect(speech).not.toContain('const secret');
    expect(speech).not.toContain('| Alan');
    expect(speech).toContain('Detay için bağlantı adresine bakabilirsin.');
    expect(speech).not.toContain('https://');
    expect(speech).toContain('HTML metni.');
  });

  it('uzun metni cümle sınırında keser ve Türkçe kısaltmaları bölmez', () => {
    const short = 'Merhaba dünya. Kısa özet.';
    expect(splitSpeechChunks(short)).toEqual([short]);

    const withAbbrev =
      'Dr. Selim vb. kontrolleri tamamladı. ' +
      'İlk cümle hızlı başlaması için ayrı tutulur ve ses yarım saniye içinde çıkar. ' +
      'İkinci cümlede tüm testlerin geçtiği ve uygulamanın hazır olduğu detaylıca anlatılır. ' +
      'Üçüncü cümlede ise telefondan kesintisiz dinleme akışı doğrulanır.';
    const chunks = splitSpeechChunks(withAbbrev);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]).toContain('Dr. Selim vb. kontrolleri tamamladı.');
    expect(chunks[0]!.length).toBeLessThanOrEqual(180);

    const longText = 'Birinci cümle burada biter. '.repeat(200);
    const truncated = markdownToSpeechText(longText, { maxChars: 120 });
    expect(truncated.length).toBeLessThanOrEqual(120);
    expect(truncated.endsWith('… Yanıtın devamı ekranda.')).toBe(true);
  });
});

describe('latestSpeakableAssistantText', () => {
  it('araç, düşünce ve bildirimleri atlayıp en son dolu asistan mesajını döner', () => {
    const entries: TranscriptEntry[] = [
      { kind: 'message', id: 'm1', role: 'user', text: 'Durum ne?' },
      { kind: 'thinking', id: 'th1', text: 'düşünce', active: false },
      { kind: 'message', id: 'm2', role: 'assistant', text: 'İlk özet.' },
      { kind: 'tool', id: 't1', title: 'Komut', status: 'done', detail: 'ls', children: [] },
      { kind: 'message', id: 'm3', role: 'assistant', text: 'Son güncel özet.' },
      { kind: 'message', id: 'm4', role: 'assistant', text: '   ' },
      { kind: 'notice', id: 'n1', tone: 'info', text: 'Bilgi' },
    ];
    expect(latestSpeakableAssistantText(entries)).toEqual({
      id: 'm3',
      text: 'Son güncel özet.',
    });
    expect(
      latestSpeakableAssistantText([{ kind: 'message', id: 'u1', role: 'user', text: 'Selam' }])
    ).toBeNull();
  });
});

describe('MobileSpokenRepliesController', () => {
  it('Mac Pocket TTS ile senkronlar, cümleleri önden hazırlar, hızı ve duraklatmayı yönetir', async () => {
    const storage = createMemoryStorage();
    const { factory, created } = createFakeAudio();
    const revoked: string[] = [];
    const synthCalls: Array<{ text: string; voiceId?: string; emotion?: string }> = [];

    const api = makeApi(async (path, input) => {
      if (path === 'voice.getRemoteStatus') {
        return {
          effectiveTtsProvider: 'local-pocket',
          localTts: { available: true, voices: ['female_2', 'male_1'], emotions: ['sakin', 'mutlu'] },
          preferences: {
            localTtsVoice: 'male_1',
            localTtsEmotion: 'mutlu',
            ttsPlaybackRate: 1.25,
            autoSpeakReplies: true,
            ttsVoiceId: 'JBFqnCBsd6RMkjVDRZzb',
          },
        };
      }
      if (path === 'voice.synthesizeRemote') {
        synthCalls.push(input as { text: string; voiceId?: string; emotion?: string });
        return {
          success: true,
          data: { audioBase64: btoa('FAKEWAV'), mimeType: 'audio/wav' },
        };
      }
      if (path === 'voice.setPreferences') {
        return { success: true };
      }
      throw new Error(`unexpected ${path}`);
    });

    const ctrl = new MobileSpokenRepliesController({
      storage,
      createAudio: factory,
      createObjectURL: () => `blob:test-${created.length}`,
      revokeObjectURL: (u) => revoked.push(u),
      hasNativeTts: () => false,
      getWebSpeechSynthesis: () => null,
    });

    await ctrl.syncFromHost(api);
    expect(ctrl.getState().engineMode).toBe('mac-pocket');
    expect(ctrl.getState().remoteAvailable).toBe(true);
    expect(ctrl.getState().preferences.localTtsVoice).toBe('male_1');
    expect(ctrl.getState().preferences.localTtsEmotion).toBe('mutlu');
    expect(ctrl.getState().preferences.ttsPlaybackRate).toBe(1.25);
    expect(ctrl.getState().preferences.autoSpeakReplies).toBe(true);

    const longMarkdown =
      'Birinci cümle oldukça hızlı şekilde başlasın diye kısa tutuldu. ' +
      'İkinci cümle arka planda önden hazırlanmalı ve ilk cümle bitince hiç beklemeden çalmalıdır. ' +
      'Üçüncü cümle de toplam uzunluğun 220 karakteri rahatça aşmasını garanti ediyor.';

    await ctrl.speak(api, 'conv-1', longMarkdown, { messageId: 'msg-1' });
    expect(ctrl.getState().playback?.status).toBe('playing');
    expect(ctrl.getState().playback?.engine).toBe('mac-pocket');
    expect(ctrl.getState().playback?.voiceLabel).toBe('Emre');
    expect(ctrl.getState().playback?.totalChunks).toBeGreaterThanOrEqual(2);
    // Chunk 0 oynarken Chunk 1 önden hazırlanmış olmalı
    expect(synthCalls.length).toBe(2);
    expect(created[0]?.playbackRate).toBe(1.25);

    // Canlı hız değişimi aktif audio öğesine hemen yansır
    ctrl.setPlaybackRate(1.5);
    expect(created[0]?.playbackRate).toBe(1.5);
    expect(ctrl.getState().playback?.playbackRate).toBe(1.5);

    // Duraklat ve devam et
    ctrl.pause();
    expect(ctrl.getState().playback?.status).toBe('paused');
    await ctrl.resume();
    expect(ctrl.getState().playback?.status).toBe('playing');

    // İlk parça bitince 2. parçaya geçer ve eski blob URL'i serbest bırakır
    created[0]?.onended?.(new Event('ended'));
    await vi.waitFor(() => expect(ctrl.getState().playback?.chunkIndex).toBe(1));
    expect(revoked.length).toBeGreaterThanOrEqual(1);

    ctrl.stop();
    expect(ctrl.getState().playback).toBeNull();
  });

  it('eski Mac UNKNOWN_PROCEDURE döndüğünde Android yerel TTS’e sorunsuz düşer', async () => {
    const storage = createMemoryStorage();
    const nativeListenerRef: { current: ((e: NativeTtsEvent) => void) | null } = { current: null };
    const spokenNative: Array<{ id: string; text: string; rate?: number }> = [];
    let stoppedNative = 0;

    const api = makeApi(async () => {
      throw new WireError('UNKNOWN_PROCEDURE', 'unknown');
    });

    const ctrl = new MobileSpokenRepliesController({
      storage,
      hasNativeTts: () => true,
      speakNativeTts: (id, text, rate) => {
        spokenNative.push({ id, text, rate });
        return true;
      },
      stopNativeTts: () => {
        stoppedNative += 1;
      },
      onNativeTtsEvent: (cb) => {
        nativeListenerRef.current = cb;
        return () => {
          nativeListenerRef.current = null;
        };
      },
      getWebSpeechSynthesis: () => null,
    });

    await ctrl.syncFromHost(api);
    expect(ctrl.getState().engineMode).toBe('device-fallback');
    expect(ctrl.getState().remoteAvailable).toBe(false);

    await ctrl.speak(api, 'conv-2', 'Merhaba, cihaz sesiyle konuşuyorum.');
    expect(spokenNative).toHaveLength(1);
    expect(spokenNative[0]?.text).toBe('Merhaba, cihaz sesiyle konuşuyorum.');
    expect(ctrl.getState().playback?.engine).toBe('device-fallback');
    expect(ctrl.getState().playback?.status).toBe('playing');

    // Yerel TTS bitti sinyali geldiğinde playback temiz kapanır
    nativeListenerRef.current?.({ type: 'done', id: spokenNative[0]!.id });
    expect(ctrl.getState().playback).toBeNull();
    expect(stoppedNative).toBeGreaterThanOrEqual(1);
  });

  it('uzak sentez local_tts_unavailable dönerse anında cihaz TTS’e devreder', async () => {
    const storage = createMemoryStorage();
    const spokenNative: string[] = [];

    const api = makeApi(async (path) => {
      if (path === 'voice.synthesizeRemote') {
        return {
          success: false,
          error: { type: 'local_tts_unavailable', message: 'Kurulu değil' },
        };
      }
      return {};
    });

    const ctrl = new MobileSpokenRepliesController({
      storage,
      hasNativeTts: () => true,
      speakNativeTts: (_id, text) => {
        spokenNative.push(text);
        return true;
      },
      stopNativeTts: () => {},
      onNativeTtsEvent: () => () => {},
      getWebSpeechSynthesis: () => null,
    });

    await ctrl.speak(api, 'conv-3', 'Fallback testi.');
    expect(ctrl.getState().engineMode).toBe('device-fallback');
    expect(spokenNative).toEqual(['Fallback testi.']);
    expect(ctrl.getState().playback?.engine).toBe('device-fallback');
  });
});
