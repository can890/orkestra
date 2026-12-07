import '@orkestra/ui/style.css';
import { ok } from '@orkestra/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import {
  DEFAULT_VOICE_PREFERENCES,
  POCKET_TTS_EMOTIONS,
  POCKET_TTS_VOICES,
  TTS_PLAYBACK_RATES,
  type VoicePreferences,
  type VoiceStatus,
} from '@core/features/voice/api/contract';
import {
  SpokenRepliesStore,
  type AudioLike,
} from '@core/features/voice/browser/spoken-replies-store';
import { VoiceSettingsPage } from './voice-settings-page';

let currentPrefs: VoicePreferences = { ...DEFAULT_VOICE_PREFERENCES };
let activeStore!: SpokenRepliesStore;
const setPreferencesSpy = vi.fn(async (patch: Partial<VoicePreferences>) => {
  currentPrefs = { ...currentPrefs, ...patch };
  return ok(currentPrefs);
});
const synthesizeSpy = vi.fn(async () =>
  ok(new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mpeg' }))
);

class FakeAudio implements AudioLike {
  src = '';
  playbackRate = 1;
  defaultPlaybackRate = 1;
  preservesPitch = true;
  onended: ((event: Event) => void) | null = null;
  onerror: ((event: Event | string) => void) | null = null;
  play = vi.fn(async () => {});
  pause = vi.fn(() => {});
}

let createdAudios: FakeAudio[] = [];

vi.mock('@core/features/voice/api/browser/client', () => ({
  getVoiceClient: async () => ({
    getStatus: async (): Promise<VoiceStatus> => ({
      hasApiKey: false,
      hasOpenAiSttApiKey: false,
      streamingStt: {
        available: true,
        engine: 'sherpa-turkish',
        pythonPath: '/mock/streaming-stt/venv/bin/python',
        modelPath: '/mock/streaming-stt/model',
        modelId: 'mihuai/turkish-stt-66m-v2',
        modelSizeMb: 71,
        damgaAvailable: true,
      },
      localStt: { available: true, engine: 'mlx-whisper', ffmpegAvailable: true, cachedModels: [] },
      effectiveSttProvider: 'local-streaming',
      localTts: {
        available: true,
        engine: 'pocket-tts-turkish',
        pythonPath: '/mock/pocket-tts/venv/bin/python',
        modelPath: '/mock/pocket-tts/model',
        voices: POCKET_TTS_VOICES.map((v) => v.id),
        emotions: POCKET_TTS_EMOTIONS.map((e) => e.id),
      },
      effectiveTtsProvider: 'local-pocket',
      secureStorageAvailable: true,
      preferences: currentPrefs,
    }),
    setPreferences: setPreferencesSpy,
    listVoices: vi.fn(async () => ok([])),
    testLocalTts: vi.fn(),
    installLocalTts: vi.fn(),
    testStreamingStt: vi.fn(),
    installStreamingStt: vi.fn(),
  }),
}));

vi.mock('@core/features/voice/contributions/app-stores', () => ({
  getSpokenRepliesStore: () => activeStore,
}));

vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  openExternal: vi.fn(),
}));

beforeEach(() => {
  currentPrefs = { ...DEFAULT_VOICE_PREFERENCES };
  setPreferencesSpy.mockClear();
  synthesizeSpy.mockClear();
  createdAudios = [];
  activeStore = new SpokenRepliesStore({
    synthesize: synthesizeSpy,
    createAudio: () => {
      const audio = new FakeAudio();
      createdAudios.push(audio);
      return audio;
    },
    createObjectURL: () => 'blob:mock-settings',
    revokeObjectURL: vi.fn(),
    onError: vi.fn(),
  });
});

describe('VoiceSettingsPage — sade ses ayarları ve tüm hız/ses/mod seçenekleri', () => {
  it('6 ses, 6 mod ve 0.9x–2x hız seçeneklerini sunar; 1.5x, 1.75x ve 2x canlı çalışır', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const screen = await render(
      <QueryClientProvider client={qc}>
        <div className="dark emdark bg-background p-4 text-foreground">
          <VoiceSettingsPage />
        </div>
      </QueryClientProvider>
    );

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Yerel Türkçe ses hazır');
      expect(screen.container.textContent).toContain('Hazır · Anlık Türkçe (~71 MB)');
    });

    // Gelişmiş bulut ayarları varsayılan kapalıdır.
    expect(screen.container.textContent).not.toContain('ElevenLabs (İsteğe Bağlı Bulut)');

    // Tüm 6 ses ve 6 mod görünür.
    for (const voice of POCKET_TTS_VOICES) {
      expect(screen.container.textContent).toContain(voice.name);
    }
    for (const emotion of POCKET_TTS_EMOTIONS) {
      expect(screen.container.textContent).toContain(emotion.label);
    }

    // Tüm 7 hız seçeneği (0.9x – 2x) görünür ve seçilebilir.
    const rateGroup = screen.container.querySelector('[role="group"][aria-label="Okuma hızı"]')!;
    const rateButtons = Array.from(rateGroup.querySelectorAll('button'));
    expect(rateButtons).toHaveLength(TTS_PLAYBACK_RATES.length);

    // Kerem sesini, Şaşkın modunu ve sırayla 1.5x, 1.75x, 2x hızlarını seç.
    const allButtons = () => Array.from(screen.container.querySelectorAll('button'));
    allButtons()
      .find((b) => b.textContent?.includes('Kerem'))!
      .click();
    await vi.waitFor(() =>
      expect(setPreferencesSpy).toHaveBeenCalledWith({ localTtsVoice: 'male_2' })
    );

    allButtons()
      .find((b) => b.textContent?.includes('Şaşkın'))!
      .click();
    await vi.waitFor(() =>
      expect(setPreferencesSpy).toHaveBeenCalledWith({ localTtsEmotion: 'şaşkın' })
    );

    for (const rate of [1.5, 1.75, 2]) {
      const label = `${rate}×`;
      const btn = rateButtons.find((b) => b.textContent?.trim() === label)!;
      btn.click();
      await vi.waitFor(() =>
        expect(setPreferencesSpy).toHaveBeenCalledWith({ ttsPlaybackRate: rate })
      );
      expect(activeStore.playbackRate).toBe(rate);
    }

    // Örnek Dinle ile 2x hız + Kerem + Şaşkın doğrulanır.
    allButtons()
      .find((b) => b.textContent?.includes('Örnek Dinle'))!
      .click();
    await vi.waitFor(() => {
      expect(synthesizeSpy).toHaveBeenCalledWith(
        expect.stringContaining('Merhaba, ben Sovra.'),
        expect.any(AbortSignal),
        { voiceId: 'male_2', emotion: 'şaşkın' }
      );
    });
    expect(createdAudios[0]?.playbackRate).toBe(2);
    expect(createdAudios[0]?.defaultPlaybackRate).toBe(2);
    expect(createdAudios[0]?.preservesPitch).toBe(true);

    // Oynatma sürerken 1.75x'e basınca aktif ses anlık 1.75x'e iner.
    rateButtons.find((b) => b.textContent?.trim() === '1.75×')!.click();
    expect(createdAudios[0]?.playbackRate).toBe(1.75);

    activeStore.stop();
    await screen.unmount();
  });
});
