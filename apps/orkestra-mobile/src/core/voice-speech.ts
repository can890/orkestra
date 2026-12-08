import { WireError } from '@orkestra/wire/rpc';
import type { TranscriptEntry } from './mappers';
import {
  hasNativeTts,
  onNativeTtsEvent,
  speakNativeTts,
  stopNativeTts,
  suppressWakeMicFor,
  type NativeTtsEvent,
} from './native-bridge';
import { RemoteCallError, unwrapResult, type RemoteApi } from './wire-client';

/**
 * Konuşan Yapay Zeka (Sesli Özet) mobil çekirdeği.
 * Masaüstü Sovra (v1.2.135–1.2.138) Pocket TTS Türkçe kataloğu, Markdown temizleyici,
 * cümle bazlı ön-hazırlama (prefetch) oynatıcısı ve otomatik Android/tarayıcı TTS yedeği.
 */

export const DEFAULT_LOCAL_TTS_VOICE_ID = 'female_2';
export const DEFAULT_LOCAL_TTS_EMOTION = 'sakin' as const;
export const DEFAULT_CLOUD_TTS_VOICE_ID = 'JBFqnCBsd6RMkjVDRZzb';
export const DEFAULT_CLOUD_TTS_VOICE_NAME = 'George';
export const MOBILE_VOICE_PREFS_KEY = 'sovra:mobile:voice-prefs';
export const AUTO_SPEAK_SETTLE_DELAY_MS = 350;
export const MAX_MOBILE_SPEECH_CHARS = 2400;
export const VOICE_PREVIEW_SENTENCE =
  'Merhaba, ben Sovra. Son özeti seçtiğin ses, mod ve hızla bu şekilde okuyacağım.';

export type TtsEmotion = 'sakin' | 'neutral' | 'mutlu' | 'şaşkın' | 'üzgün' | 'kızgın';

export type PocketTtsVoiceProfile = {
  readonly id: string;
  readonly name: string;
  readonly gender: 'female' | 'male';
  readonly description: string;
};

export const POCKET_TTS_VOICES: readonly PocketTtsVoiceProfile[] = [
  { id: 'female_2', name: 'Elif', gender: 'female', description: 'Sıcak ve akıcı' },
  { id: 'female_1', name: 'Defne', gender: 'female', description: 'Net ve berrak' },
  { id: 'female_3', name: 'Zeynep', gender: 'female', description: 'Yumuşak ve dingin' },
  { id: 'male_1', name: 'Emre', gender: 'male', description: 'Doğal ve dengeli' },
  { id: 'male_2', name: 'Kerem', gender: 'male', description: 'Tok ve güçlü' },
  { id: 'male_3', name: 'Mert', gender: 'male', description: 'Genç ve dinamik' },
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

const VALID_EMOTIONS = new Set<string>(POCKET_TTS_EMOTIONS.map((e) => e.id));
const VALID_POCKET_VOICES = new Set<string>(POCKET_TTS_VOICES.map((v) => v.id));

export function formatPlaybackRate(rate: number): string {
  return `${Number(clampPlaybackRate(rate).toFixed(2))}×`;
}

export function getPocketVoiceLabel(voiceId: string): string {
  return POCKET_TTS_VOICES.find((v) => v.id === voiceId)?.name ?? voiceId;
}

export function getTtsEmotionLabel(emotion: TtsEmotion): string {
  return POCKET_TTS_EMOTIONS.find((e) => e.id === emotion)?.label ?? emotion;
}

export function clampPlaybackRate(rate: number | undefined): number {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return 1;
  return Math.max(0.75, Math.min(2.5, rate));
}

function isValidEmotion(value: unknown): value is TtsEmotion {
  return typeof value === 'string' && VALID_EMOTIONS.has(value);
}

// --- Markdown -> Konuşma metni ve cümle parçalama (Mac v1.2.135–1.2.138 birebir) --------------

export type SpeechTextOptions = {
  maxChars?: number;
  codeBlockPlaceholder?: string;
  truncationSuffix?: string;
};

const DEFAULT_CODE_PLACEHOLDER = '(kod bloğu atlandı)';
const DEFAULT_TRUNCATION_SUFFIX = '… Yanıtın devamı ekranda.';

export function markdownToSpeechText(markdown: string, options: SpeechTextOptions = {}): string {
  const maxChars = options.maxChars ?? MAX_MOBILE_SPEECH_CHARS;
  const codePlaceholder = options.codeBlockPlaceholder ?? DEFAULT_CODE_PLACEHOLDER;
  let text = markdown.replace(/\r\n?/g, '\n');

  // Çitli kod blokları (``` ya da ~~~), kapanmamış olanlar dahil.
  text = stripFencedCode(text, codePlaceholder);
  // HTML yorumları ve etiketleri.
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/<\/?[A-Za-z][^>\n]*>/g, ' ');

  const lines: string[] = [];
  for (const rawLine of text.split('\n')) {
    let line = rawLine;
    // Tablo satırları ve ayraçlar okunmaz.
    if (/^\s*\|.*\|\s*$/.test(line)) continue;
    // Yatay çizgiler.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue;
    // 4 boşluk/sekme girintili kod satırları.
    if (/^( {4}|\t)/.test(line) && line.trim().length > 0) continue;
    const structural = /^\s{0,3}#{1,6}\s+|^\s*[-*+]\s+|^\s*\d+[.)]\s+/.test(line);
    line = line
      .replace(/^\s{0,3}#{1,6}\s+/, '') // başlık işaretleri
      .replace(/^\s*>\s?/, '') // alıntı
      .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, '') // görev listesi
      .replace(/^\s*[-*+]\s+/, '') // madde işaretleri
      .replace(/^\s*(\d+)[.)]\s+/, '$1. '); // numaralı liste
    // Başlık ve madde satırları ayrı cümleler gibi okunur.
    lines.push(structural ? endSentence(line) : line);
  }
  text = lines.join('\n');

  text = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // görseller: alt metin
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // bağlantılar: yalnızca metin
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1') // referans bağlantılar
    .replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, '') // referans tanımları
    .replace(/<?https?:\/\/[^\s>)]+>?/g, 'bağlantı') // çıplak adresler
    .replace(/`([^`\n]+)`/g, '$1') // satır içi kod
    .replace(/(\*\*|__)(.+?)\1/g, '$2') // kalın
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1$2') // italik *
    .replace(/(^|[^\w])_(?!\s)([^_\n]+?)_(?!\w)/g, '$1$2') // italik _
    .replace(/~~(.+?)~~/g, '$1') // üstü çizili
    .replace(/:[a-z0-9_+-]+:/g, ' '); // :emoji: kısa kodları

  // Boşlukları sadeleştir: paragraflar cümle olarak birleşir.
  text = text
    .split(/\n{2,}/)
    .map((paragraph) =>
      paragraph
        .replace(/\s*\n\s*/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim()
    )
    .filter((paragraph) => paragraph.length > 0)
    .map(endSentence)
    .join(' ')
    .trim();

  return truncateAtSentence(text, maxChars, options.truncationSuffix ?? DEFAULT_TRUNCATION_SUFFIX);
}

const SHORT_SPEECH_SINGLE_CHUNK_LIMIT = 220;
const FIRST_CHUNK_MAX_CHARS = 180;
const NEXT_CHUNK_MAX_CHARS = 320;

/**
 * Uzun konuşma metnini hızlı ilk ses çıkışı için cümle sınırlarından parçalara böler.
 * Kısa metinler (<= 220 karakter) tek parça kalır; uzun özetlerde ilk cümle kısa tutulur
 * ki oynatma <0.5 sn içinde başlarken sonraki parçalar arka planda önden hazırlanabilsin.
 */
export function splitSpeechChunks(
  rawText: string,
  options?: { singleChunkLimit?: number; firstChunkMax?: number; nextChunkMax?: number }
): string[] {
  const text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const singleLimit = options?.singleChunkLimit ?? SHORT_SPEECH_SINGLE_CHUNK_LIMIT;
  if (text.length <= singleLimit) return [text];

  const firstMax = options?.firstChunkMax ?? FIRST_CHUNK_MAX_CHARS;
  const nextMax = options?.nextChunkMax ?? NEXT_CHUNK_MAX_CHARS;

  const sentences: string[] = [];
  const rawParts = text.split(/(?<=[.!?…])\s+/u);
  const abbrevEnd = /(?:^|\s)(?:dr|prof|doç|vb|vs|örn|sn|dk|sa|st|no|sf|yy|m|cm|mm|kg|gr|tl)\.$/iu;
  for (const part of rawParts) {
    const clean = part.trim();
    if (!clean) continue;
    if (sentences.length > 0 && abbrevEnd.test(sentences[sentences.length - 1]!)) {
      sentences[sentences.length - 1] = `${sentences[sentences.length - 1]} ${clean}`;
    } else {
      sentences.push(clean);
    }
  }

  const atomic: string[] = [];
  for (const sentence of sentences) {
    const limit = atomic.length === 0 ? firstMax : nextMax;
    if (sentence.length <= limit) {
      atomic.push(sentence);
      continue;
    }
    let remaining = sentence;
    while (remaining.length > limit) {
      const slice = remaining.slice(0, limit);
      const softBreak = Math.max(
        slice.lastIndexOf('; '),
        slice.lastIndexOf(': '),
        slice.lastIndexOf(', ')
      );
      const wordBreak = slice.lastIndexOf(' ');
      const cut =
        softBreak >= Math.floor(limit * 0.45)
          ? softBreak + 1
          : wordBreak >= Math.floor(limit * 0.4)
            ? wordBreak
            : limit;
      atomic.push(remaining.slice(0, cut).trim());
      remaining = remaining.slice(cut).trim();
    }
    if (remaining) atomic.push(remaining);
  }

  const chunks: string[] = [];
  for (const piece of atomic) {
    if (chunks.length === 0) {
      chunks.push(piece);
      continue;
    }
    if (chunks.length > 1 && chunks[chunks.length - 1]!.length + 1 + piece.length <= nextMax) {
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1]} ${piece}`;
    } else {
      chunks.push(piece);
    }
  }
  return chunks.filter(Boolean);
}

function stripFencedCode(text: string, placeholder: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const match = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (match) {
        fence = match[1]!;
        if (placeholder) out.push('', placeholder, '');
        continue;
      }
      out.push(line);
    } else if (
      match &&
      match[1]![0] === fence[0] &&
      match[1]!.length >= fence.length &&
      line.trim() === match[1]
    ) {
      fence = null;
    }
  }
  return out.join('\n');
}

function endSentence(value: string): string {
  const trimmed = value.trimEnd();
  if (trimmed.length === 0 || /[.!?…:;,]$/.test(trimmed)) return trimmed;
  return `${trimmed}.`;
}

function truncateAtSentence(text: string, maxChars: number, suffix: string): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(0, maxChars - suffix.length);
  const slice = text.slice(0, budget);
  const sentenceEnd = Math.max(
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
    slice.lastIndexOf('… ')
  );
  const cut =
    sentenceEnd >= budget * 0.5 ? sentenceEnd + 1 : Math.max(slice.lastIndexOf(' '), 0) || budget;
  return `${slice.slice(0, cut).trimEnd()}${suffix}`.slice(0, maxChars);
}

/**
 * Transkriptteki en son boş olmayan asistan yanıtını seçer (araç, düşünme, plan ve bildirim
 * girdilerini atlayarak Mac'teki `latestAssistantSummary` mantığıyla birebir eşleşir).
 */
export function latestSpeakableAssistantText(
  entries: readonly TranscriptEntry[]
): { id: string; text: string } | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry && entry.kind === 'message' && entry.role === 'assistant' && entry.text.trim()) {
      return { id: entry.id, text: entry.text };
    }
  }
  return null;
}

// --- Tercihler, durum ve oynatıcı denetleyicisi -----------------------------------------------

export type VoiceEngineMode = 'mac-pocket' | 'mac-cloud' | 'device-fallback' | 'checking';

export type MobileVoicePreferences = {
  localTtsVoice: string;
  localTtsEmotion: TtsEmotion;
  ttsPlaybackRate: number;
  autoSpeakReplies: boolean;
  ttsVoiceId: string;
  ttsVoiceName: string;
};

export const DEFAULT_MOBILE_VOICE_PREFS: MobileVoicePreferences = {
  localTtsVoice: DEFAULT_LOCAL_TTS_VOICE_ID,
  localTtsEmotion: DEFAULT_LOCAL_TTS_EMOTION,
  ttsPlaybackRate: 1,
  autoSpeakReplies: false,
  ttsVoiceId: DEFAULT_CLOUD_TTS_VOICE_ID,
  ttsVoiceName: DEFAULT_CLOUD_TTS_VOICE_NAME,
};

export type MobileSpokenPlayback = {
  conversationId: string;
  messageId?: string;
  status: 'loading' | 'playing' | 'paused';
  chunkIndex: number;
  totalChunks: number;
  voiceId: string;
  voiceLabel: string;
  emotion: TtsEmotion;
  emotionLabel: string;
  playbackRate: number;
  engine: 'mac-pocket' | 'mac-cloud' | 'device-fallback';
  isPreview?: boolean;
};

export type VoiceSpeechState = {
  playback: MobileSpokenPlayback | null;
  preferences: MobileVoicePreferences;
  engineMode: VoiceEngineMode;
  remoteAvailable: boolean;
  remoteInstalling: boolean;
  lastError: string | null;
};

export type AudioLike = {
  src: string;
  playbackRate?: number;
  defaultPlaybackRate?: number;
  preservesPitch?: boolean;
  onended: ((event: Event) => void) | null;
  onerror: ((event: Event | string) => void) | null;
  play(): Promise<void>;
  pause(): void;
};

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export type MobileSpeechDeps = {
  createAudio?: () => AudioLike;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  hasNativeTts?: () => boolean;
  speakNativeTts?: (id: string, text: string, rate?: number, lang?: string) => boolean;
  stopNativeTts?: () => void;
  onNativeTtsEvent?: (listener: (event: NativeTtsEvent) => void) => () => void;
  getWebSpeechSynthesis?: () => SpeechSynthesis | null;
  storage?: StorageLike | null;
};

type RemoteSynthesisResult =
  | { ok: true; blob: Blob }
  | { ok: false; fallback: boolean; permanentFallback?: boolean; message: string };

type ActiveSession = {
  generation: number;
  api: RemoteApi | null;
  conversationId: string;
  messageId?: string;
  chunks: string[];
  voiceId: string;
  voiceLabel: string;
  emotion: TtsEmotion;
  emotionLabel: string;
  isPreview?: boolean;
  engine: 'mac-pocket' | 'mac-cloud' | 'device-fallback';
  prefetched: Map<number, Promise<RemoteSynthesisResult>>;
  pausedChunkIndex: number | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function decodeBase64ToBlob(base64: string, mimeType: string): Blob {
  const clean = base64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || 'audio/wav' });
}

function applyAudioPlaybackRate(audio: AudioLike, rate: number): void {
  try {
    audio.defaultPlaybackRate = rate;
    audio.playbackRate = rate;
    audio.preservesPitch = true;
    const webkitAudio = audio as AudioLike & { webkitPreservesPitch?: boolean };
    if ('webkitPreservesPitch' in webkitAudio) {
      webkitAudio.webkitPreservesPitch = true;
    }
  } catch {
    // Test veya kısıtlı ortamlarda bazı alanlar salt-okunur olabilir.
  }
}

function readStoredPrefs(storage: StorageLike | null): MobileVoicePreferences {
  if (!storage) return { ...DEFAULT_MOBILE_VOICE_PREFS };
  try {
    const raw = storage.getItem(MOBILE_VOICE_PREFS_KEY);
    if (!raw) return { ...DEFAULT_MOBILE_VOICE_PREFS };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { ...DEFAULT_MOBILE_VOICE_PREFS };
    return {
      localTtsVoice:
        typeof parsed['localTtsVoice'] === 'string' && parsed['localTtsVoice'].trim()
          ? parsed['localTtsVoice'].trim()
          : DEFAULT_LOCAL_TTS_VOICE_ID,
      localTtsEmotion: isValidEmotion(parsed['localTtsEmotion'])
        ? parsed['localTtsEmotion']
        : DEFAULT_LOCAL_TTS_EMOTION,
      ttsPlaybackRate: clampPlaybackRate(
        typeof parsed['ttsPlaybackRate'] === 'number' ? parsed['ttsPlaybackRate'] : 1
      ),
      autoSpeakReplies: parsed['autoSpeakReplies'] === true,
      ttsVoiceId:
        typeof parsed['ttsVoiceId'] === 'string' && parsed['ttsVoiceId'].trim()
          ? parsed['ttsVoiceId'].trim()
          : DEFAULT_CLOUD_TTS_VOICE_ID,
      ttsVoiceName:
        typeof parsed['ttsVoiceName'] === 'string' && parsed['ttsVoiceName'].trim()
          ? parsed['ttsVoiceName'].trim()
          : DEFAULT_CLOUD_TTS_VOICE_NAME,
    };
  } catch {
    return { ...DEFAULT_MOBILE_VOICE_PREFS };
  }
}

function writeStoredPrefs(storage: StorageLike | null, prefs: MobileVoicePreferences): void {
  if (!storage) return;
  try {
    storage.setItem(MOBILE_VOICE_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Depo yazılamıyorsa yalnız oturum içi kalır.
  }
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function defaultWebSpeech(): SpeechSynthesis | null {
  try {
    return typeof window !== 'undefined' && 'speechSynthesis' in window
      ? window.speechSynthesis
      : null;
  } catch {
    return null;
  }
}

export class MobileSpokenRepliesController {
  private readonly listeners = new Set<() => void>();
  private readonly spokenMessages = new Map<string, string>();
  private readonly storage: StorageLike | null;
  private readonly createAudioFn: () => AudioLike;
  private readonly createObjectURLFn: (blob: Blob) => string;
  private readonly revokeObjectURLFn: (url: string) => void;
  private readonly hasNativeTtsFn: () => boolean;
  private readonly speakNativeTtsFn: (
    id: string,
    text: string,
    rate?: number,
    lang?: string
  ) => boolean;
  private readonly stopNativeTtsFn: () => void;
  private readonly onNativeTtsEventFn: (listener: (event: NativeTtsEvent) => void) => () => void;
  private readonly getWebSpeechFn: () => SpeechSynthesis | null;

  private state: VoiceSpeechState;
  private generation = 0;
  private session: ActiveSession | null = null;
  private audio: AudioLike | null = null;
  private objectUrl: string | null = null;
  private nativeUnsub: (() => void) | null = null;
  private activeNativeId: string | null = null;
  private activeUtterance: SpeechSynthesisUtterance | null = null;

  constructor(deps: MobileSpeechDeps = {}) {
    this.storage = deps.storage !== undefined ? deps.storage : defaultStorage();
    this.createAudioFn = deps.createAudio ?? (() => new Audio() as unknown as AudioLike);
    this.createObjectURLFn = deps.createObjectURL ?? ((blob) => URL.createObjectURL(blob));
    this.revokeObjectURLFn = deps.revokeObjectURL ?? ((url) => URL.revokeObjectURL(url));
    this.hasNativeTtsFn = deps.hasNativeTts ?? hasNativeTts;
    this.speakNativeTtsFn = deps.speakNativeTts ?? speakNativeTts;
    this.stopNativeTtsFn = deps.stopNativeTts ?? stopNativeTts;
    this.onNativeTtsEventFn = deps.onNativeTtsEvent ?? onNativeTtsEvent;
    this.getWebSpeechFn = deps.getWebSpeechSynthesis ?? defaultWebSpeech;

    this.state = {
      playback: null,
      preferences: readStoredPrefs(this.storage),
      engineMode: 'checking',
      remoteAvailable: false,
      remoteInstalling: false,
      lastError: null,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getState = (): VoiceSpeechState => this.state;

  private emit(next: Partial<VoiceSpeechState>): void {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Dinleyici hatası diğerlerini etkilemesin.
      }
    }
  }

  markMessageSpoken(conversationId: string, messageId: string): void {
    this.spokenMessages.set(conversationId, messageId);
  }

  hasSpokenMessage(conversationId: string, messageId: string): boolean {
    return this.spokenMessages.get(conversationId) === messageId;
  }

  clearError(): void {
    if (this.state.lastError !== null) this.emit({ lastError: null });
  }

  /** Bağlı Mac'ten etkin TTS motorunu ve ses tercihlerini eşitle (eski Mac'te sessizce yedeğe düş). */
  async syncFromHost(api: RemoteApi | null): Promise<void> {
    if (!api) {
      this.emit({ engineMode: 'device-fallback', remoteAvailable: false, remoteInstalling: false });
      return;
    }
    try {
      const raw = unwrapResult(await api.call('voice.getRemoteStatus', undefined));
      if (!isRecord(raw)) {
        this.emit({
          engineMode: 'device-fallback',
          remoteAvailable: false,
          remoteInstalling: false,
        });
        return;
      }

      const provider = raw['effectiveTtsProvider'];
      const localTts = isRecord(raw['localTts']) ? raw['localTts'] : null;
      const installing = localTts?.['installing'] === true;
      const localAvailable = localTts?.['available'] === true;

      let engineMode: VoiceEngineMode = 'device-fallback';
      let remoteAvailable = false;
      if (provider === 'local-pocket' && localAvailable) {
        engineMode = 'mac-pocket';
        remoteAvailable = true;
      } else if (provider === 'elevenlabs') {
        engineMode = 'mac-cloud';
        remoteAvailable = true;
      }

      const remotePrefs = isRecord(raw['preferences']) ? raw['preferences'] : null;
      const merged: MobileVoicePreferences = { ...this.state.preferences };
      if (remotePrefs) {
        if (
          typeof remotePrefs['localTtsVoice'] === 'string' &&
          VALID_POCKET_VOICES.has(remotePrefs['localTtsVoice'])
        ) {
          merged.localTtsVoice = remotePrefs['localTtsVoice'];
        }
        if (isValidEmotion(remotePrefs['localTtsEmotion'])) {
          merged.localTtsEmotion = remotePrefs['localTtsEmotion'];
        }
        if (typeof remotePrefs['ttsPlaybackRate'] === 'number') {
          merged.ttsPlaybackRate = clampPlaybackRate(remotePrefs['ttsPlaybackRate']);
        }
        if (typeof remotePrefs['autoSpeakReplies'] === 'boolean') {
          merged.autoSpeakReplies = remotePrefs['autoSpeakReplies'];
        }
        if (typeof remotePrefs['ttsVoiceId'] === 'string' && remotePrefs['ttsVoiceId'].trim()) {
          merged.ttsVoiceId = remotePrefs['ttsVoiceId'].trim();
        }
        if (typeof remotePrefs['ttsVoiceName'] === 'string' && remotePrefs['ttsVoiceName'].trim()) {
          merged.ttsVoiceName = remotePrefs['ttsVoiceName'].trim();
        }
        writeStoredPrefs(this.storage, merged);
      }

      this.emit({
        preferences: merged,
        engineMode,
        remoteAvailable,
        remoteInstalling: installing,
        lastError: null,
      });
    } catch {
      // Eski Mac (UNKNOWN_PROCEDURE) veya geçici kopma: cihaz TTS'e temiz düşüş.
      this.emit({
        engineMode: 'device-fallback',
        remoteAvailable: false,
        remoteInstalling: false,
      });
    }
  }

  /** Tercihleri yerel olarak kaydeder, aktif oynatmaya uygular ve bağlıysa Mac ile eşitler. */
  async updatePreferences(
    api: RemoteApi | null,
    patch: Partial<MobileVoicePreferences>
  ): Promise<void> {
    const next: MobileVoicePreferences = {
      ...this.state.preferences,
      ...(patch.localTtsVoice ? { localTtsVoice: patch.localTtsVoice } : {}),
      ...(patch.localTtsEmotion && isValidEmotion(patch.localTtsEmotion)
        ? { localTtsEmotion: patch.localTtsEmotion }
        : {}),
      ...(patch.ttsPlaybackRate !== undefined
        ? { ttsPlaybackRate: clampPlaybackRate(patch.ttsPlaybackRate) }
        : {}),
      ...(patch.autoSpeakReplies !== undefined ? { autoSpeakReplies: patch.autoSpeakReplies } : {}),
      ...(patch.ttsVoiceId ? { ttsVoiceId: patch.ttsVoiceId } : {}),
      ...(patch.ttsVoiceName ? { ttsVoiceName: patch.ttsVoiceName } : {}),
    };
    writeStoredPrefs(this.storage, next);
    this.emit({ preferences: next });

    if (patch.ttsPlaybackRate !== undefined) {
      this.setPlaybackRate(next.ttsPlaybackRate);
    }

    if (!api) return;
    const remotePatch: Record<string, unknown> = {};
    if (patch.localTtsVoice !== undefined) remotePatch['localTtsVoice'] = next.localTtsVoice;
    if (patch.localTtsEmotion !== undefined) remotePatch['localTtsEmotion'] = next.localTtsEmotion;
    if (patch.ttsPlaybackRate !== undefined) remotePatch['ttsPlaybackRate'] = next.ttsPlaybackRate;
    if (patch.autoSpeakReplies !== undefined)
      remotePatch['autoSpeakReplies'] = next.autoSpeakReplies;
    if (Object.keys(remotePatch).length === 0) return;

    try {
      await api.call('voice.setPreferences', remotePatch);
    } catch {
      // Eski masaüstü sürümlerinde sessizce yoksay.
    }
  }

  setPlaybackRate(rate: number): void {
    const clamped = clampPlaybackRate(rate);
    const prefs: MobileVoicePreferences = {
      ...this.state.preferences,
      ttsPlaybackRate: clamped,
    };
    writeStoredPrefs(this.storage, prefs);
    if (this.audio) {
      applyAudioPlaybackRate(this.audio, clamped);
    }
    const playback = this.state.playback
      ? { ...this.state.playback, playbackRate: clamped }
      : null;
    this.emit({ preferences: prefs, playback });
  }

  cyclePlaybackRate(api?: RemoteApi | null): number {
    const current = this.state.preferences.ttsPlaybackRate;
    const idx = TTS_PLAYBACK_RATES.findIndex((r) => Math.abs(r - current) < 0.02);
    const next = TTS_PLAYBACK_RATES[(idx + 1) % TTS_PLAYBACK_RATES.length] ?? 1;
    void this.updatePreferences(api ?? null, { ttsPlaybackRate: next });
    return next;
  }

  async speak(
    api: RemoteApi | null,
    conversationId: string,
    markdown: string,
    options?: {
      messageId?: string;
      isPreview?: boolean;
      voiceId?: string;
      emotion?: TtsEmotion;
      playbackRate?: number;
    }
  ): Promise<void> {
    const cleaned = markdownToSpeechText(markdown, { maxChars: MAX_MOBILE_SPEECH_CHARS });
    if (!cleaned) return;
    const chunks = splitSpeechChunks(cleaned);
    if (chunks.length === 0) return;

    if (options?.playbackRate !== undefined) {
      this.setPlaybackRate(options.playbackRate);
    }

    this.stop();
    this.emit({ lastError: null });

    const generation = ++this.generation;
    const prefs = this.state.preferences;
    const useCloud = this.state.engineMode === 'mac-cloud';
    const voiceId =
      options?.voiceId ?? (useCloud ? prefs.ttsVoiceId : prefs.localTtsVoice);
    const emotion: TtsEmotion = options?.emotion ?? prefs.localTtsEmotion;
    const tryRemote = Boolean(
      api && (this.state.remoteAvailable || this.state.engineMode === 'checking')
    );
    const engine: ActiveSession['engine'] = tryRemote
      ? useCloud
        ? 'mac-cloud'
        : 'mac-pocket'
      : 'device-fallback';

    const voiceLabel =
      engine === 'device-fallback'
        ? 'Cihaz Sesi'
        : engine === 'mac-cloud'
          ? prefs.ttsVoiceName || 'Bulut Sesi'
          : getPocketVoiceLabel(voiceId);
    const emotionLabel = getTtsEmotionLabel(emotion);

    const session: ActiveSession = {
      generation,
      api,
      conversationId,
      messageId: options?.messageId,
      chunks,
      voiceId,
      voiceLabel,
      emotion,
      emotionLabel,
      isPreview: options?.isPreview,
      engine,
      prefetched: new Map(),
      pausedChunkIndex: null,
    };
    this.session = session;

    if (engine === 'device-fallback') {
      await this.playChunkDevice(session, 0);
    } else {
      await this.playChunkRemote(session, 0);
    }
  }

  pause(): void {
    const playback = this.state.playback;
    if (!playback || playback.status !== 'playing') return;
    suppressWakeMicFor(0);

    if (this.audio) {
      this.audio.pause();
      this.emit({ playback: { ...playback, status: 'paused' } });
      return;
    }
    if (this.activeNativeId && this.session) {
      this.session.pausedChunkIndex = playback.chunkIndex;
      this.releaseDeviceSpeech();
      this.emit({ playback: { ...playback, status: 'paused' } });
      return;
    }
    const synth = this.getWebSpeechFn();
    if (synth && this.activeUtterance) {
      try {
        synth.pause();
        this.emit({ playback: { ...playback, status: 'paused' } });
      } catch {
        // yoksay
      }
    }
  }

  async resume(): Promise<void> {
    const playback = this.state.playback;
    const session = this.session;
    if (!playback || !session || playback.status !== 'paused') return;
    const generation = this.generation;

    if (this.audio) {
      try {
        applyAudioPlaybackRate(this.audio, this.state.preferences.ttsPlaybackRate);
        suppressWakeMicFor(65_000);
        await this.audio.play();
        if (generation === this.generation && this.state.playback) {
          this.emit({ playback: { ...this.state.playback, status: 'playing' } });
        }
      } catch {
        if (generation !== this.generation) return;
        this.stop();
        this.emit({ lastError: 'Ses oynatılamadı.' });
      }
      return;
    }

    if (session.pausedChunkIndex !== null) {
      const idx = session.pausedChunkIndex;
      session.pausedChunkIndex = null;
      await this.playChunkDevice(session, idx);
      return;
    }

    const synth = this.getWebSpeechFn();
    if (synth && this.activeUtterance) {
      try {
        suppressWakeMicFor(65_000);
        synth.resume();
        this.emit({ playback: { ...playback, status: 'playing' } });
      } catch {
        this.stop();
      }
    }
  }

  togglePause(): void {
    const playback = this.state.playback;
    if (!playback) return;
    if (playback.status === 'playing') {
      this.pause();
    } else if (playback.status === 'paused') {
      void this.resume();
    }
  }

  stop(): void {
    this.generation += 1;
    this.session = null;
    suppressWakeMicFor(0);
    this.releaseAudio();
    this.releaseDeviceSpeech();
    if (this.state.playback !== null) {
      this.emit({ playback: null });
    }
  }

  private releaseAudio(): void {
    if (this.audio) {
      this.audio.onended = null;
      this.audio.onerror = null;
      try {
        this.audio.pause();
      } catch {
        // yoksay
      }
      this.audio = null;
    }
    if (this.objectUrl) {
      try {
        this.revokeObjectURLFn(this.objectUrl);
      } catch {
        // yoksay
      }
      this.objectUrl = null;
    }
  }

  private releaseDeviceSpeech(): void {
    if (this.nativeUnsub) {
      this.nativeUnsub();
      this.nativeUnsub = null;
    }
    if (this.activeNativeId) {
      this.activeNativeId = null;
      this.stopNativeTtsFn();
    }
    if (this.activeUtterance) {
      this.activeUtterance.onstart = null;
      this.activeUtterance.onend = null;
      this.activeUtterance.onerror = null;
      this.activeUtterance = null;
      try {
        this.getWebSpeechFn()?.cancel();
      } catch {
        // yoksay
      }
    }
  }

  private requestRemoteChunk(
    session: ActiveSession,
    index: number
  ): Promise<RemoteSynthesisResult> {
    const existing = session.prefetched.get(index);
    if (existing) return existing;
    const text = session.chunks[index]!;
    const promise = this.synthesizeRemoteChunk(session, text);
    session.prefetched.set(index, promise);
    return promise;
  }

  private async synthesizeRemoteChunk(
    session: ActiveSession,
    text: string
  ): Promise<RemoteSynthesisResult> {
    if (!session.api) {
      return { ok: false, fallback: true, message: 'Masaüstü bağlantısı yok.' };
    }
    try {
      const raw = await session.api.call('voice.synthesizeRemote', {
        text,
        voiceId: session.voiceId,
        emotion: session.emotion,
      });
      if (isRecord(raw) && raw['success'] === false) {
        const errObj = isRecord(raw['error']) ? raw['error'] : {};
        const errType = typeof errObj['type'] === 'string' ? errObj['type'] : '';
        const errMsg =
          typeof errObj['message'] === 'string' && errObj['message']
            ? errObj['message']
            : errType || 'Ses üretilemedi.';
        const unavailable =
          errType === 'local_tts_unavailable' ||
          errType === 'missing_api_key' ||
          errType === 'invalid_api_key';
        return { ok: false, fallback: true, permanentFallback: unavailable, message: errMsg };
      }
      const data = unwrapResult(raw);
      if (!isRecord(data) || typeof data['audioBase64'] !== 'string' || !data['audioBase64']) {
        return { ok: false, fallback: true, message: 'Geçersiz ses yanıtı.' };
      }
      const mimeType =
        typeof data['mimeType'] === 'string' && data['mimeType'] ? data['mimeType'] : 'audio/wav';
      return { ok: true, blob: decodeBase64ToBlob(data['audioBase64'], mimeType) };
    } catch (error) {
      const permanentFallback =
        (error instanceof WireError &&
          (error.code === 'UNKNOWN_PROCEDURE' || error.code === 'CONTRACT_MISMATCH')) ||
        (error instanceof RemoteCallError && error.code === 'NOT_ALLOWED');
      return {
        ok: false,
        fallback: true,
        permanentFallback,
        message: error instanceof Error ? error.message : 'Uzak seslendirme başarısız.',
      };
    }
  }

  private async playChunkRemote(session: ActiveSession, index: number): Promise<void> {
    if (session.generation !== this.generation) return;

    this.emit({
      playback: {
        conversationId: session.conversationId,
        messageId: session.messageId,
        status: 'loading',
        chunkIndex: index,
        totalChunks: session.chunks.length,
        voiceId: session.voiceId,
        voiceLabel: session.voiceLabel,
        emotion: session.emotion,
        emotionLabel: session.emotionLabel,
        playbackRate: this.state.preferences.ttsPlaybackRate,
        engine: session.engine,
        isPreview: session.isPreview,
      },
    });

    const result = await this.requestRemoteChunk(session, index);
    session.prefetched.delete(index);
    if (session.generation !== this.generation) return;

    if (!result.ok) {
      if (result.permanentFallback) {
        this.emit({ engineMode: 'device-fallback', remoteAvailable: false });
      }
      // Mac TTS kullanılamıyorsa veya hata verdiyse kesintisiz şekilde cihaz Türkçe sesine geç.
      session.engine = 'device-fallback';
      session.voiceLabel = 'Cihaz Sesi';
      session.prefetched.clear();
      await this.playChunkDevice(session, index);
      return;
    }

    // Bir sonraki cümleyi arka planda şimdiden hazırla (kesintisiz geçiş).
    if (index + 1 < session.chunks.length) {
      void this.requestRemoteChunk(session, index + 1);
    }

    this.releaseAudio();
    const url = this.createObjectURLFn(result.blob);
    const audio = this.createAudioFn();
    this.objectUrl = url;
    this.audio = audio;

    audio.onended = () => {
      if (session.generation !== this.generation) return;
      if (index + 1 < session.chunks.length) {
        void this.playChunkRemote(session, index + 1);
      } else {
        this.stop();
      }
    };
    audio.onerror = () => {
      if (session.generation !== this.generation) return;
      this.releaseAudio();
      session.engine = 'device-fallback';
      session.voiceLabel = 'Cihaz Sesi';
      void this.playChunkDevice(session, index);
    };

    const rate = this.state.preferences.ttsPlaybackRate;
    applyAudioPlaybackRate(audio, rate);
    audio.src = url;
    applyAudioPlaybackRate(audio, rate);

    try {
      suppressWakeMicFor(65_000);
      await audio.play();
      // WebView/Chromium src yüklerken hızı sıfırlayabilir; play() sonrası yinele.
      applyAudioPlaybackRate(audio, this.state.preferences.ttsPlaybackRate);
      if (session.generation === this.generation) {
        this.emit({
          playback: {
            conversationId: session.conversationId,
            messageId: session.messageId,
            status: 'playing',
            chunkIndex: index,
            totalChunks: session.chunks.length,
            voiceId: session.voiceId,
            voiceLabel: session.voiceLabel,
            emotion: session.emotion,
            emotionLabel: session.emotionLabel,
            playbackRate: this.state.preferences.ttsPlaybackRate,
            engine: session.engine,
            isPreview: session.isPreview,
          },
        });
      }
    } catch {
      if (session.generation !== this.generation) return;
      this.releaseAudio();
      session.engine = 'device-fallback';
      session.voiceLabel = 'Cihaz Sesi';
      await this.playChunkDevice(session, index);
    }
  }

  private async playChunkDevice(session: ActiveSession, index: number): Promise<void> {
    if (session.generation !== this.generation) return;
    const text = session.chunks[index];
    if (!text) {
      this.stop();
      return;
    }

    this.releaseAudio();
    this.releaseDeviceSpeech();

    const rate = this.state.preferences.ttsPlaybackRate;
    const basePlayback: MobileSpokenPlayback = {
      conversationId: session.conversationId,
      messageId: session.messageId,
      status: 'playing',
      chunkIndex: index,
      totalChunks: session.chunks.length,
      voiceId: 'device',
      voiceLabel: 'Cihaz Sesi',
      emotion: session.emotion,
      emotionLabel: session.emotionLabel,
      playbackRate: rate,
      engine: 'device-fallback',
      isPreview: session.isPreview,
    };

    // 1. Öncelik: Android yerel TextToSpeech köprüsü
    if (this.hasNativeTtsFn()) {
      const uttId = `tts-${session.generation}-${index}`;
      this.activeNativeId = uttId;
      this.nativeUnsub = this.onNativeTtsEventFn((event) => {
        if (session.generation !== this.generation || event.id !== uttId) return;
        if (event.type === 'start') {
          this.emit({ playback: { ...basePlayback, status: 'playing' } });
        } else if (event.type === 'done') {
          this.releaseDeviceSpeech();
          if (index + 1 < session.chunks.length) {
            void this.playChunkDevice(session, index + 1);
          } else {
            this.stop();
          }
        } else if (event.type === 'error') {
          this.releaseDeviceSpeech();
          this.playChunkWebSpeech(session, index, basePlayback);
        }
      });

      this.emit({ playback: { ...basePlayback, status: 'loading' } });
      suppressWakeMicFor(65_000);
      const started = this.speakNativeTtsFn(uttId, text, rate, 'tr-TR');
      if (started) {
        if (session.generation === this.generation && this.state.playback?.status === 'loading') {
          this.emit({ playback: basePlayback });
        }
        return;
      }
      this.releaseDeviceSpeech();
    }

    // 2. Öncelik: Tarayıcı Web SpeechSynthesis API (Türkçe ses)
    this.playChunkWebSpeech(session, index, basePlayback);
  }

  private playChunkWebSpeech(
    session: ActiveSession,
    index: number,
    basePlayback: MobileSpokenPlayback
  ): void {
    const synth = this.getWebSpeechFn();
    const text = session.chunks[index];
    if (!synth || !text || typeof SpeechSynthesisUtterance === 'undefined') {
      this.stop();
      this.emit({ lastError: 'Bu cihazda sesli okuma motoru bulunamadı.' });
      return;
    }

    try {
      synth.cancel();
      const utt = new SpeechSynthesisUtterance(text);
      utt.lang = 'tr-TR';
      utt.rate = clampPlaybackRate(this.state.preferences.ttsPlaybackRate);
      const voices = typeof synth.getVoices === 'function' ? synth.getVoices() : [];
      const trVoice = voices.find((v) => v.lang.toLowerCase().startsWith('tr'));
      if (trVoice) utt.voice = trVoice;

      utt.onstart = () => {
        if (session.generation !== this.generation) return;
        this.emit({ playback: { ...basePlayback, status: 'playing' } });
      };
      utt.onend = () => {
        if (session.generation !== this.generation) return;
        this.activeUtterance = null;
        if (index + 1 < session.chunks.length) {
          void this.playChunkDevice(session, index + 1);
        } else {
          this.stop();
        }
      };
      utt.onerror = () => {
        if (session.generation !== this.generation) return;
        this.stop();
        this.emit({ lastError: 'Cihaz sesi oynatılamadı.' });
      };

      this.activeUtterance = utt;
      this.emit({ playback: basePlayback });
      suppressWakeMicFor(65_000);
      synth.speak(utt);
    } catch {
      this.stop();
      this.emit({ lastError: 'Sesli okuma başlatılamadı.' });
    }
  }
}

export const voiceSpeech = new MobileSpokenRepliesController();
