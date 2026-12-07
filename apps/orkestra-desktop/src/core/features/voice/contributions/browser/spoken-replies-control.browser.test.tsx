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
  onended: ((event: Event) => void) | null = null;
  onerror: ((event: Event | string) => void) | null = null;
  play = vi.fn(async () => {});
  pause = vi.fn(() => {});
}

vi.mock('@core/features/voice/api/browser/client', () => ({
  getVoiceClient: async () => ({
    getStatus: async (): Promise<VoiceStatus> => ({
      hasApiKey: false,
      hasOpenAiSttApiKey: false,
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
    setPreferences: setPreferencesSpy,
    installLocalTts: vi.fn(),
  }),
}));

vi.mock('@core/features/voice/contributions/app-stores', () => ({
  getSpokenRepliesStore: () => activeStore,
}));

vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({ navigate: vi.fn() }),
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
  currentPrefs = { ...DEFAULT_VOICE_PREFERENCES };
  setPreferencesSpy.mockClear();
  synthesizeSpy.mockClear();
  activeStore = new SpokenRepliesStore({
    synthesize: synthesizeSpy,
    createAudio: () => new FakeAudio(),
    createObjectURL: () => 'blob:mock-1',
    revokeObjectURL: vi.fn(),
    onError: vi.fn(),
  });
});

describe('SpokenRepliesControl & yazışma içi sesli özet', () => {
  it('tek tıkla son özeti okur, canlı oynatma çubuğunu gösterir ve ses+mod seçimini kaydeder', async () => {
    const source = makeSource('Tüm işler bitti, her şey sorunsuz çalışıyor.');
    const screen = await renderWithQuery(
      <div className="flex flex-col gap-3">
        <SpokenRepliesControl source={source} />
        <SpokenSummaryNowPlayingBar source={source} />
        <SpokenSummaryQuickButton source={source} />
      </div>
    );

    // İlk durumda canlı oynatma çubuğu görünmez.
    expect(screen.container.querySelector('[data-testid="spoken-summary-now-playing"]')).toBeNull();

    // Yazışma kutusundaki hızlı dinleme düğmesine tıklayarak son özeti başlat.
    const quickBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-spoken-summary-state="idle"]'
    )!;
    quickBtn.click();

    await vi.waitFor(() => {
      expect(synthesizeSpy).toHaveBeenCalledWith(
        'Tüm işler bitti, her şey sorunsuz çalışıyor.',
        expect.any(AbortSignal),
        { voiceId: 'female_2', emotion: 'sakin' }
      );
    });

    // Canlı oynatma çubuğu belirir.
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="spoken-summary-now-playing"]')
      ).not.toBeNull();
    });

    // Ses ve mod seçici açılır penceresini aç.
    const pickerTrigger = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Ses ve konuşma modunu seç"]'
    )!;
    pickerTrigger.click();

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Konuşacak Ses');
      expect(document.body.textContent).toContain('Konuşma Modu (Mood)');
      expect(document.body.textContent).toContain('Kerem');
      expect(document.body.textContent).toContain('Mutlu');
    });

    // Kerem sesini ve Mutlu modunu seç.
    const buttons = Array.from(document.querySelectorAll('button'));
    const keremBtn = buttons.find((b) => b.textContent?.includes('Kerem'))!;
    keremBtn.click();
    await vi.waitFor(() => {
      expect(setPreferencesSpy).toHaveBeenCalledWith({ localTtsVoice: 'male_2' });
    });

    const mutluBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Mutlu'
    )!;
    mutluBtn.click();
    await vi.waitFor(() => {
      expect(setPreferencesSpy).toHaveBeenCalledWith({ localTtsEmotion: 'mutlu' });
    });

    // Durdurunca oynatma çubuğu kapanır.
    activeStore.stop();
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="spoken-summary-now-playing"]')
      ).toBeNull();
    });

    await screen.unmount();
  });
});
