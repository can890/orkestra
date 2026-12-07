import '@orkestra/ui/style.css';
import { ok } from '@orkestra/shared';
import { PromptEditorModel, type PromptEditorRef } from '@orkestra/ui/react/components';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import {
  DEFAULT_VOICE_PREFERENCES,
  POCKET_TTS_EMOTIONS,
  POCKET_TTS_VOICES,
  type VoiceStatus,
} from '@core/features/voice/api/contract';
import { DictationButton } from './dictation-button';

let chunkCallCount = 0;
let activeProcessor: { onaudioprocess: ((event: AudioProcessingEvent) => void) | null } | null =
  null;

const startStreamSpy = vi.fn(async () => ok({ sessionId: 'live-1', sampleRate: 16_000 }));
const pushChunkSpy = vi.fn(async () => {
  chunkCallCount += 1;
  if (chunkCallCount === 1) return ok({ text: 'Merhaba', isEndpoint: false });
  return ok({ text: 'Merhaba GitHub testlerini çalıştır', isEndpoint: false });
});
const finishStreamSpy = vi.fn(async () =>
  ok({ text: 'Merhaba GitHub testlerini çalıştır.', languageCode: 'tr' })
);
const cancelStreamSpy = vi.fn(async () => undefined);

vi.mock('@core/features/voice/api/browser/client', () => ({
  getVoiceClient: async () => ({
    getStatus: async (): Promise<VoiceStatus> => ({
      hasApiKey: false,
      hasOpenAiSttApiKey: false,
      streamingStt: {
        available: true,
        engine: 'sherpa-turkish',
        modelId: 'mihuai/turkish-stt-66m-v2',
        modelSizeMb: 71,
        damgaAvailable: true,
      },
      localStt: { available: false, ffmpegAvailable: false, cachedModels: [] },
      effectiveSttProvider: 'local-streaming',
      localTts: {
        available: true,
        engine: 'pocket-tts-turkish',
        voices: POCKET_TTS_VOICES.map((v) => v.id),
        emotions: POCKET_TTS_EMOTIONS.map((e) => e.id),
      },
      effectiveTtsProvider: 'local-pocket',
      secureStorageAvailable: true,
      preferences: DEFAULT_VOICE_PREFERENCES,
    }),
    requestMicrophoneAccess: async () => 'granted',
    openMicrophoneSettings: async () => {},
    startDictationStream: startStreamSpy,
    pushDictationChunk: pushChunkSpy,
    finishDictationStream: finishStreamSpy,
    cancelDictationStream: cancelStreamSpy,
  }),
}));

class FakeAudioContext {
  sampleRate = 16_000;
  state: AudioContextState = 'running';
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
  createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }));
  createScriptProcessor = vi.fn(() => {
    const node = {
      onaudioprocess: null as ((event: AudioProcessingEvent) => void) | null,
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    activeProcessor = node;
    return node;
  });
  destination = {};
}

function emitAudioChunk(sampleCount = 4096): void {
  const samples = new Float32Array(sampleCount);
  samples.fill(0.1);
  activeProcessor?.onaudioprocess?.({
    inputBuffer: { getChannelData: () => samples },
  } as unknown as AudioProcessingEvent);
}

beforeEach(() => {
  chunkCallCount = 0;
  activeProcessor = null;
  startStreamSpy.mockClear();
  pushChunkSpy.mockClear();
  finishStreamSpy.mockClear();
  cancelStreamSpy.mockClear();

  Object.defineProperty(window, 'AudioContext', {
    configurable: true,
    writable: true,
    value: FakeAudioContext,
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => ({
        getTracks: () => [{ stop: vi.fn() }],
      })),
    },
  });
});

function Harness({
  initialValue = '',
  onRegisterStop,
  onSubmit,
}: {
  initialValue?: string;
  onRegisterStop?: (stop: (() => void) | null) => void;
  onSubmit?: (text: string) => void;
}) {
  const [model] = useState(() => new PromptEditorModel({ text: initialValue }));
  const editorRef = useRef<PromptEditorRef | null>(model);
  const [scope, setScope] = useState<HTMLDivElement | null>(null);
  const snapshot = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);

  useEffect(() => () => model.dispose(), [model]);

  return (
    <div ref={setScope} className="dark emdark bg-background p-4 text-foreground">
      <div data-testid="live-editor-text">{snapshot.text}</div>
      <DictationButton
        editorApiRef={editorRef}
        shortcutScope={scope}
        onRegisterStop={onRegisterStop}
      />
      <button
        type="button"
        data-testid="mock-send-btn"
        onClick={() => {
          const text = model.getText();
          model.clear();
          onSubmit?.(text);
        }}
      >
        Gönder
      </button>
    </div>
  );
}

describe('DictationButton — anlık canlı akışlı yazma', () => {
  it('konuşma sürerken kelimeleri anlık sohbet kutusuna yazar ve durdurunca final metinle bitirir', async () => {
    const screen = await render(<Harness />);
    const micBtn = () => screen.container.querySelector('button[data-dictation-state]')!;
    const editorText = () =>
      screen.container.querySelector('[data-testid="live-editor-text"]')?.textContent ?? '';

    (micBtn() as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(micBtn().getAttribute('data-dictation-state')).toBe('recording');
    });
    expect(startStreamSpy).toHaveBeenCalledOnce();

    // 1. ses parçası → ilk kelime anında kutuya yazılır
    emitAudioChunk(4096);
    await vi.waitFor(() => {
      expect(editorText()).toBe('Merhaba');
    });

    // 2. ses parçası → cümle canlı büyür
    emitAudioChunk(4096);
    await vi.waitFor(() => {
      expect(editorText()).toBe('Merhaba GitHub testlerini çalıştır');
    });

    // Durdur → final noktalı metin oturur ve idle'a döner
    (micBtn() as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(micBtn().getAttribute('data-dictation-state')).toBe('idle');
      expect(editorText()).toBe('Merhaba GitHub testlerini çalıştır.');
    });
    expect(finishStreamSpy).toHaveBeenCalledWith(
      { sessionId: 'live-1' },
      expect.objectContaining({ timeoutMs: 15_000 })
    );

    await screen.unmount();
  });

  it('Esc ile iptal edilince canlı yazılan metni geri alır ve eski taslağı bozmaz', async () => {
    const screen = await render(<Harness initialValue="Mevcut taslak" />);
    const micBtn = () => screen.container.querySelector('button[data-dictation-state]')!;
    const editorText = () =>
      screen.container.querySelector('[data-testid="live-editor-text"]')?.textContent ?? '';

    (micBtn() as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(micBtn().getAttribute('data-dictation-state')).toBe('recording');
    });

    emitAudioChunk(4096);
    await vi.waitFor(() => {
      expect(editorText()).toContain('Merhaba');
      expect(editorText()).toContain('Mevcut taslak');
    });

    // Escape tuşu canlı oturumu iptal eder ve canlı yazılmış parçayı siler
    const scopeEl = screen.container.firstElementChild as HTMLElement;
    scopeEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    await vi.waitFor(() => {
      expect(micBtn().getAttribute('data-dictation-state')).toBe('idle');
      expect(editorText()).toBe('Mevcut taslak');
    });
    expect(cancelStreamSpy).toHaveBeenCalledWith({ sessionId: 'live-1' });

    await screen.unmount();
  });

  it('konuşma sürerken Gönder düğmesine basılınca mikrofon anında susar ve kutu boş kalır', async () => {
    let stopDictation: (() => void) | null = null;
    const sent: string[] = [];
    const screen = await render(
      <Harness
        onRegisterStop={(stop) => {
          stopDictation = stop;
        }}
        onSubmit={(text) => {
          stopDictation?.();
          sent.push(text);
        }}
      />
    );
    const micBtn = () => screen.container.querySelector('button[data-dictation-state]')!;
    const sendBtn = () =>
      screen.container.querySelector('[data-testid="mock-send-btn"]') as HTMLButtonElement;
    const editorText = () =>
      screen.container.querySelector('[data-testid="live-editor-text"]')?.textContent ?? '';

    (micBtn() as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(micBtn().getAttribute('data-dictation-state')).toBe('recording');
    });

    // Canlı metin kutuya yazılır
    emitAudioChunk(4096);
    await vi.waitFor(() => {
      expect(editorText()).toBe('Merhaba');
    });

    // Kullanıcı mikrofonu durdurmadan doğrudan Gönder'e basar
    sendBtn().click();

    await vi.waitFor(() => {
      expect(micBtn().getAttribute('data-dictation-state')).toBe('idle');
      expect(editorText()).toBe('');
    });
    expect(sent).toEqual(['Merhaba']);
    expect(cancelStreamSpy).toHaveBeenCalledWith({ sessionId: 'live-1' });

    // Gönderim sonrasında gecikmeli ses parçası gelse bile kutu kesinlikle boş kalır
    const callsBefore = pushChunkSpy.mock.calls.length;
    emitAudioChunk(4096);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(pushChunkSpy.mock.calls.length).toBe(callsBefore);
    expect(editorText()).toBe('');

    await screen.unmount();
  });
});
