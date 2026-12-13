import { buildWhisperCustomWordsPrompt } from '@core/features/voice/api/custom-words';
import { detectHeySovraWake } from './wake-word';

/**
 * Mac arka plan dinleyicisi "Hey Sovra"yı küçük ve hızlı bir akış modeliyle yakalar. Aynı model
 * komutun kendisini sık sık yanlış yazar ("televizyonu kap", "Dobiye mama"). Bu modül, dinleyicinin
 * kaydettiği komut sesini daha güçlü yerel Whisper ile yeniden yazıya döker; Whisper yoksa, geç
 * kalırsa ya da şüpheli bir sonuç verirse hızlı modelin metni aynen kullanılır.
 */

export const COMMAND_REFINE_TIMEOUT_MS = 8_000;

const WARM_UP_INTERVAL_MS = 4 * 60_000;
const MAX_REFINED_CHARS = 4_000;

/** Whisper'ın sessiz/boş seste uydurduğu bilinen Türkçe kalıplar. */
const WHISPER_HALLUCINATION_PATTERNS: readonly RegExp[] = [
  /altyaz[ıi]/iu,
  /izledi[gğ]iniz i[cç]in te[sş]ekk[uü]r/iu,
  /abone ol/iu,
  /bir sonraki videoda/iu,
  /videoyu be[gğ]en/iu,
  /\bm\.\s?k\.?$/iu,
  /^(te[sş]ekk[uü]rler|te[sş]ekk[uü]r ederim)[.!]?$/iu,
  /https?:\/\/|www\./iu,
];

export type CommandRefinerTranscribe = (input: {
  audio: Blob;
  fileName: string;
  language: string;
  model?: string;
  customPythonPath?: string;
  prompt?: string;
  signal?: AbortSignal;
}) => Promise<{ success: true; data: { text: string } } | { success: false; error: unknown }>;

export type CommandRefinerDeps = {
  readonly isAvailable: () => Promise<boolean>;
  readonly transcribe: CommandRefinerTranscribe;
  readonly getPreferences: () => Promise<{
    readonly localSttModel?: string;
    readonly localSttPythonPath?: string;
    readonly customWords?: readonly string[];
  }>;
  readonly readFile: (path: string) => Promise<Uint8Array>;
  readonly removeFile: (path: string) => Promise<void>;
  readonly silentWav: () => Uint8Array;
  readonly now?: () => number;
  readonly logger?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
};

export type HeySovraCommandRefinerPort = {
  /** Komut kaydını güçlü modelle yazıya döker; olmazsa null. Kayıt dosyası her durumda silinir. */
  refine(input: { audioPath: string; signal?: AbortSignal }): Promise<string | null>;
  /** Telefon/saatten gelen ham 16-bit PCM sesi güçlü modelle yazıya döker; olmazsa null. */
  refinePcm16(input: {
    pcm16: Uint8Array;
    sampleRate: number;
    signal?: AbortSignal;
  }): Promise<string | null>;
  /** "Hey Sovra" duyulunca modeli belleğe alır ki komut geldiğinde beklenmesin. */
  warmUp(): void;
  /** Kullanılmayan komut kaydını hemen siler (ses kaydı diskte kalmasın). */
  discard(audioPath: string): void;
};

function normalizeForCompare(text: string): string {
  return text
    .toLocaleLowerCase('tr-TR')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isLikelyWhisperHallucination(text: string, prompt?: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  // "İ" büyük harfi düz regex ile "i"ye katlanmaz; önce Türkçe kurallarıyla küçült.
  const lowered = trimmed.toLocaleLowerCase('tr-TR');
  if (WHISPER_HALLUCINATION_PATTERNS.some((pattern) => pattern.test(lowered))) return true;
  if (prompt) {
    const normalizedPrompt = normalizeForCompare(prompt);
    const normalizedText = normalizeForCompare(trimmed);
    // İpucu metninin aynen geri okunması ses yerine ipucunun yazıldığını gösterir.
    if (normalizedText && normalizedPrompt && normalizedPrompt.includes(normalizedText)) {
      return normalizedText.split(' ').length > 1;
    }
  }
  return false;
}

/**
 * Hızlı modelin metni ile Whisper metni arasından gönderilecek komutu seçer.
 * Güvenli taraf: şüphe varsa hızlı modelin metni kalır.
 */
export function pickRefinedCommand(params: {
  readonly fastText: string;
  readonly refinedText: string | null;
  readonly audioHasWake: boolean;
  readonly prompt?: string;
}): string {
  const fastText = params.fastText.trim();
  const refined = acceptRefinedText(params.refinedText, params.prompt);
  if (!refined) return fastText;

  const wake = detectHeySovraWake(refined);
  if (params.audioHasWake) {
    // Kayıt "Hey Sovra ..." ile başlıyor; Whisper uyandırma sözünü bulamazsa komutu ayıramayız.
    if (!wake.matched) return fastText;
    return wake.commandText.trim() || fastText;
  }
  // Kullanıcı komuttan önce "Hey Sovra"yı tekrarladıysa onu da ayıkla.
  if (wake.matched) {
    return wake.commandText.trim() || fastText;
  }
  return refined;
}

/** Ham 16-bit mono PCM için WAV başlığı ekler (Whisper dosya bekler). */
export function pcm16ToWav(pcm16: Uint8Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + pcm16.byteLength);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + pcm16.byteLength, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, pcm16.byteLength, true);
  out.set(pcm16, 44);
  return out;
}

/** Whisper sonucu kullanılabilir mi (boş, aşırı uzun ya da uydurma değil). Temiz metni döndürür. */
export function acceptRefinedText(refinedText: string | null, prompt?: string): string | null {
  const refined = (refinedText ?? '')
    .trim()
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .trim();
  if (!refined || refined.length > MAX_REFINED_CHARS) return null;
  if (isLikelyWhisperHallucination(refined, prompt)) return null;
  return refined;
}

export function buildCommandRefinePrompt(customWords: readonly string[]): string {
  return buildWhisperCustomWordsPrompt(['Hey Sovra', ...customWords]) ?? 'Hey Sovra';
}

export function createHeySovraCommandRefiner(deps: CommandRefinerDeps): HeySovraCommandRefinerPort {
  const now = deps.now ?? (() => Date.now());
  let lastWarmAt = Number.NEGATIVE_INFINITY;
  let warming: Promise<void> | null = null;

  type RefinerPreferences = Awaited<ReturnType<CommandRefinerDeps['getPreferences']>>;
  const preferencesSafe = (): Promise<RefinerPreferences> =>
    deps.getPreferences().catch((): RefinerPreferences => ({}));

  const warmUp = (): void => {
    if (warming || now() - lastWarmAt < WARM_UP_INTERVAL_MS) return;
    warming = (async () => {
      try {
        if (!(await deps.isAvailable())) return;
        const prefs = await preferencesSafe();
        const bytes = deps.silentWav();
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const res = await deps.transcribe({
          audio: new Blob([copy], { type: 'audio/wav' }),
          fileName: 'hey-sovra-warmup.wav',
          language: 'tr',
          ...(prefs.localSttModel ? { model: prefs.localSttModel } : {}),
          ...(prefs.localSttPythonPath ? { customPythonPath: prefs.localSttPythonPath } : {}),
        });
        if (res.success) lastWarmAt = now();
      } catch {
        // Isıtma başarısızsa komut anında yeniden denenir.
      } finally {
        warming = null;
      }
    })();
  };

  const transcribeWav = async (bytes: Uint8Array, signal?: AbortSignal): Promise<string | null> => {
    if (bytes.byteLength <= 44) return null;
    if (!(await deps.isAvailable())) return null;
    const prefs = await preferencesSafe();
    const prompt = buildCommandRefinePrompt(prefs.customWords ?? []);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const started = now();
    const res = await deps.transcribe({
      audio: new Blob([copy], { type: 'audio/wav' }),
      fileName: 'hey-sovra-command.wav',
      language: 'tr',
      prompt,
      ...(prefs.localSttModel ? { model: prefs.localSttModel } : {}),
      ...(prefs.localSttPythonPath ? { customPythonPath: prefs.localSttPythonPath } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!res.success) {
      deps.logger?.warn('Hey Sovra: komut Whisper ile yeniden çözülemedi', {
        error: String((res.error as { message?: unknown })?.message ?? res.error),
      });
      return null;
    }
    lastWarmAt = now();
    deps.logger?.info('Hey Sovra: komut Whisper ile yeniden çözüldü', {
      latencyMs: now() - started,
    });
    return res.data.text;
  };

  const refine = async (input: {
    audioPath: string;
    signal?: AbortSignal;
  }): Promise<string | null> => {
    try {
      return await transcribeWav(await deps.readFile(input.audioPath), input.signal);
    } catch (error) {
      deps.logger?.warn('Hey Sovra: komut kaydı okunamadı', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    } finally {
      await deps.removeFile(input.audioPath).catch(() => undefined);
    }
  };

  const discard = (audioPath: string): void => {
    void deps.removeFile(audioPath).catch(() => undefined);
  };

  const refinePcm16 = async (input: {
    pcm16: Uint8Array;
    sampleRate: number;
    signal?: AbortSignal;
  }): Promise<string | null> => {
    try {
      return await transcribeWav(pcm16ToWav(input.pcm16, input.sampleRate), input.signal);
    } catch (error) {
      deps.logger?.warn('Hey Sovra: cihaz sesi Whisper ile çözülemedi', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  return { refine, refinePcm16, warmUp, discard };
}
