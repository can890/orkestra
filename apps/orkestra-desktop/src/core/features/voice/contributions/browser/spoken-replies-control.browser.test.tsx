import '@orkestra/ui/style.css';
import { ok } from '@orkestra/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import {
  DEFAULT_VOICE_PREFERENCES,
  POCKET_TTS_EMOTIONS,
  POCKET_TTS_VOICES,
  type VoicePreferences,
  type VoiceStatus,
} from '@core/features/voice/api/contract';
import {
  SpokenRepliesStore,
  type AudioLike,
} from '@core/features/voice/browser/spoken-replies-store';
import {
  SpokenRepliesControl,
  SpokenSummaryNowPlayingBar,
  SpokenSummaryQuickButton,
  type SpokenRepliesSource,
} from './spoken-replies-control';

let currentPrefs: VoicePreferences = { ...DEFAULT_VOICE_PREFERENCES };
let activeStore!: SpokenRepliesStore;
const navigateSpy = vi.fn();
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
        available: false,
        modelId: 'mihuai/turkish-stt-66m-v2',
        modelSizeMb: 71,
      },
      localStt: { available: false, ffmpegAvailable: true, cachedModels: [] },
      effectiveSttProvider: 'none',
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
  }),
}));

vi.mock('@core/features/voice/contributions/app-stores', () => ({
  getSpokenRepliesStore: () => activeStore,
}));

vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({ navigate: navigateSpy }),
}));

function makeSource(summaryText: string): SpokenRepliesSource {
  return {
    conversationId: 'conv-voice-1',
    affordances: { isWorking: false },
    chatState: {
      transcript: {
        state: {
          displayTurns: [
            {
              id: 'turn-1',
              outcome: { kind: 'done' },
              items: [
                { kind: 'message', role: 'user', text: 'özetle' },
                { kind: 'message', role: 'assistant', text: summaryText },
              ],
            },
          ],
          activeTurnSnapshot: null,
        },
      },
    },
  };
}

function renderWithQuery(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <div className="dark emdark bg-background p-4 text-foreground">{ui}</div>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  currentPrefs = {
    ...DEFAULT_VOICE_PREFERENCES,
    localTtsVoice: 'male_2',
    localTtsEmotion: 'mutlu',
    ttsPlaybackRate: 1.75,
  };
  navigateSpy.mockClear();
  synthesizeSpy.mockClear();
  createdAudios = [];
  activeStore = new SpokenRepliesStore({
    synthesize: synthesizeSpy,
    createAudio: () => {
      const audio = new FakeAudio();
      createdAudios.push(audio);
      return audio;
    },
    createObjectURL: () => 'blob:mock-1',
    revokeObjectURL: vi.fn(),
    onError: vi.fn(),
  });
});

describe('SpokenRepliesControl — sohbet içi sade dinleme ve ayarlara yönlendirme', () => {
  it('açılır pencere açmadan doğrudan Ayarlar > Ses sayfasına gider ve seçili hızda okur', async () => {
    const source = makeSource('Tüm işler bitti, her şey sorunsuz çalışıyor.');
    const screen = await renderWithQuery(
      <div className="flex flex-col gap-3">
        <SpokenRepliesControl source={source} />
        <SpokenSummaryNowPlayingBar source={source} />
        <SpokenSummaryQuickButton source={source} />
      </div>
    );

    // Önce güncel tercihler yüklensin.
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain('Kerem');
      expect(screen.container.textContent).toContain('1.75×');
    });

    // Üst çubuktaki ayar düğmesine tıklayınca açılır pencere değil doğrudan Ayarlar > Ses açılır.
    const settingsBtn = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Ses ayarlarına git"]'
    )!;
    settingsBtn.click();
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain('Konuşacak Ses');

    // Yazışma kutusundaki hızlı dinleme düğmesi seçili ses, mod ve 1.75x hızla başlatır.
    const quickBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-spoken-summary-state="idle"]'
    )!;
    quickBtn.click();

    await vi.waitFor(() => {
      expect(synthesizeSpy).toHaveBeenCalledWith(
        'Tüm işler bitti, her şey sorunsuz çalışıyor.',
        expect.any(AbortSignal),
        { voiceId: 'male_2', emotion: 'mutlu' }
      );
    });

    await vi.waitFor(() => {
      const bar = screen.container.querySelector('[data-testid="spoken-summary-now-playing"]');
      expect(bar).not.toBeNull();
      expect(bar?.textContent).toContain('Kerem · Mutlu · 1.75×');
    });
    expect(createdAudios[0]?.playbackRate).toBe(1.75);
    expect(createdAudios[0]?.defaultPlaybackRate).toBe(1.75);
    expect(createdAudios[0]?.preservesPitch).toBe(true);

    // Canlı oynatma çubuğundaki ses etiketine tıklamak da doğrudan Ayarlar > Ses'e gider.
    const barSettingsBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="spoken-summary-now-playing"] button[aria-label="Ses ayarlarına git"]'
    )!;
    barSettingsBtn.click();
    expect(navigateSpy).toHaveBeenCalledTimes(2);

    activeStore.stop();
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="spoken-summary-now-playing"]')
      ).toBeNull();
    });

    await screen.unmount();
  });
});
