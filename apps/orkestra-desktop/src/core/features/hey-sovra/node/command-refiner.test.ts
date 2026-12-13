import { describe, expect, it, vi } from 'vitest';
import {
  buildCommandRefinePrompt,
  createHeySovraCommandRefiner,
  type CommandRefinerDeps,
  isLikelyWhisperHallucination,
  pcm16ToWav,
  pickRefinedCommand,
} from './command-refiner';

describe('pickRefinedCommand', () => {
  it('takip komutunda Whisper metnini kullanır', () => {
    expect(
      pickRefinedCommand({
        fastText: 'televizyonu kap',
        refinedText: 'Televizyonu kapat.',
        audioHasWake: false,
      })
    ).toBe('Televizyonu kapat.');
  });

  it('tek nefeste verilen komutta uyandırma sözünü ayıklar', () => {
    expect(
      pickRefinedCommand({
        fastText: 'dobiye mama',
        refinedText: 'Hey Sovra, Dobi’ye mama ver.',
        audioHasWake: true,
      })
    ).toBe('Dobi’ye mama ver.');
  });

  it('Whisper uyandırma sözünü bulamazsa hızlı metne döner', () => {
    expect(
      pickRefinedCommand({
        fastText: 'saat kaç',
        refinedText: 'Saat kaç?',
        audioHasWake: true,
      })
    ).toBe('saat kaç');
  });

  it('takip komutunun başında tekrarlanan "Hey Sovra"yı da ayıklar', () => {
    expect(
      pickRefinedCommand({
        fastText: 'hey sohra',
        refinedText: 'Hey Sovra, ışıkları aç.',
        audioHasWake: false,
      })
    ).toBe('ışıkları aç.');
  });

  it.each([
    [null],
    [''],
    ['Altyazı M.K.'],
    ['İzlediğiniz için teşekkür ederim.'],
    ['Abone olmayı unutmayın!'],
  ])('boş ya da uydurma sonuçta (%s) hızlı metin kalır', (refinedText) => {
    expect(
      pickRefinedCommand({ fastText: 'televizyonu aç', refinedText, audioHasWake: false })
    ).toBe('televizyonu aç');
  });

  it('ipucu metninin aynen geri okunmasını reddeder', () => {
    const prompt = buildCommandRefinePrompt(['Dobi', 'Can Seller AI']);
    expect(
      pickRefinedCommand({
        fastText: 'saat kaç',
        refinedText: 'Dobi, Can Seller AI',
        audioHasWake: false,
        prompt,
      })
    ).toBe('saat kaç');
  });
});

describe('isLikelyWhisperHallucination', () => {
  it('normal komutları kabul eder', () => {
    expect(isLikelyWhisperHallucination('Süpürgeyle tüm alanları temizle.')).toBe(false);
    expect(isLikelyWhisperHallucination('Teşekkürler, televizyonu kapat.')).toBe(false);
  });
});

function makeDeps(overrides: Partial<CommandRefinerDeps> = {}): CommandRefinerDeps {
  return {
    isAvailable: vi.fn(async () => true),
    transcribe: vi.fn(async () => ({
      success: true as const,
      data: { text: 'Televizyonu kapat.' },
    })),
    getPreferences: vi.fn(async () => ({ localSttModel: 'auto', customWords: ['Dobi'] })),
    readFile: vi.fn(async () => new Uint8Array(3200)),
    removeFile: vi.fn(async () => undefined),
    silentWav: () => new Uint8Array(100),
    ...overrides,
  };
}

describe('pcm16ToWav', () => {
  it('16 kHz mono WAV başlığı ekler', () => {
    const wav = pcm16ToWav(new Uint8Array(320), 16000);
    expect(wav.byteLength).toBe(364);
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe('RIFF');
    const view = new DataView(wav.buffer);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(40, true)).toBe(320);
  });
});

describe('createHeySovraCommandRefiner', () => {
  it('ham PCM sesi WAV olarak çözer', async () => {
    const deps = makeDeps();
    const refiner = createHeySovraCommandRefiner(deps);
    await expect(
      refiner.refinePcm16({ pcm16: new Uint8Array(3200), sampleRate: 16000 })
    ).resolves.toBe('Televizyonu kapat.');
    const call = (deps.transcribe as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { audio: Blob };
    expect(call.audio.size).toBe(3244);
    expect(deps.readFile).not.toHaveBeenCalled();
  });

  it('kaydı Türkçe ve ipucuyla çözer, sonra dosyayı siler', async () => {
    const deps = makeDeps();
    const refiner = createHeySovraCommandRefiner(deps);
    await expect(refiner.refine({ audioPath: '/clips/cmd-1.wav' })).resolves.toBe(
      'Televizyonu kapat.'
    );
    expect(deps.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ language: 'tr', model: 'auto', prompt: 'Hey Sovra, Dobi' })
    );
    expect(deps.removeFile).toHaveBeenCalledWith('/clips/cmd-1.wav');
  });

  it('yerel Whisper yoksa null döner ve kaydı yine siler', async () => {
    const deps = makeDeps({ isAvailable: vi.fn(async () => false) });
    const refiner = createHeySovraCommandRefiner(deps);
    await expect(refiner.refine({ audioPath: '/clips/cmd-2.wav' })).resolves.toBeNull();
    expect(deps.transcribe).not.toHaveBeenCalled();
    expect(deps.removeFile).toHaveBeenCalledWith('/clips/cmd-2.wav');
  });

  it('çözümleme hatasında null döner', async () => {
    const deps = makeDeps({
      transcribe: vi.fn(async () => ({ success: false as const, error: { message: 'boom' } })),
    });
    const refiner = createHeySovraCommandRefiner(deps);
    await expect(refiner.refine({ audioPath: '/clips/cmd-3.wav' })).resolves.toBeNull();
    expect(deps.removeFile).toHaveBeenCalledWith('/clips/cmd-3.wav');
  });

  it('ısıtmayı sık tekrarlamaz', async () => {
    const deps = makeDeps();
    let now = 1_000;
    const refiner = createHeySovraCommandRefiner({ ...deps, now: () => now });
    refiner.warmUp();
    await vi.waitFor(() => expect(deps.transcribe).toHaveBeenCalledTimes(1));
    now += 29_999;
    refiner.warmUp();
    await Promise.resolve();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
    now += 1;
    refiner.warmUp();
    await vi.waitFor(() => expect(deps.transcribe).toHaveBeenCalledTimes(2));
  });
});
