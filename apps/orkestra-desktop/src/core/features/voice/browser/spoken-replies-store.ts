import type { Result } from '@orkestra/shared';
import { action, makeObservable, observable } from 'mobx';
import {
  MAX_SPEECH_CHARACTERS,
  type TtsEmotion,
  type VoiceError,
} from '@core/features/voice/api/contract';
import { markdownToSpeechText, splitSpeechChunks } from '@core/features/voice/api/speech-text';
import { voiceErrorMessage, voiceErrorNeedsSettings } from '@core/features/voice/api/voice-errors';

// Konuşma başına sesli özet oynatıcısını ve isteğe bağlı otomatik sesli yanıt anahtarını
// yöneten uygulama ömürlü depo. Uzun özetleri cümle-cümle önden hazırlayarak ilk sesi
// yarım saniyeden kısa sürede başlatır; duraklatma, devam ettirme ve hız kontrolü sunar.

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

export type SynthesizeOptions = {
  voiceId?: string;
  emotion?: TtsEmotion;
};

export type SpokenRepliesDeps = {
  synthesize(
    text: string,
    signal: AbortSignal,
    options?: SynthesizeOptions
  ): Promise<Result<Blob, VoiceError>>;
  createAudio(): AudioLike;
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  onError(message: string, needsSettings: boolean): void;
};

export type SpokenPlayback = {
  conversationId: string;
  status: 'loading' | 'playing' | 'paused';
  chunkIndex: number;
  totalChunks: number;
  sourceMarkdown: string;
  voiceId?: string;
  emotion?: TtsEmotion;
  playbackRate: number;
  isPreview?: boolean;
};

export type SpeakOptions = {
  voiceId?: string;
  emotion?: TtsEmotion;
  playbackRate?: number;
  isPreview?: boolean;
};

type ActiveSession = {
  generation: number;
  conversationId: string;
  sourceMarkdown: string;
  chunks: string[];
  synthOptions?: SynthesizeOptions;
  isPreview?: boolean;
  abort: AbortController;
  prefetched: Map<number, Promise<Result<Blob, VoiceError>>>;
};

function clampPlaybackRate(rate: number | undefined): number {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return 1;
  return Math.max(0.75, Math.min(2.5, rate));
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

export class SpokenRepliesStore {
  private readonly enabled = observable.set<string>();
  playback: SpokenPlayback | null = null;
  playbackRate = 1;
  private audio: AudioLike | null = null;
  private objectUrl: string | null = null;
  private session: ActiveSession | null = null;
  private generation = 0;
  /** Aynı turu iki kez okumamak için konuşma başına son okunan tur kimliği. */
  private readonly spokenTurns = new Map<string, string>();

  constructor(private readonly deps: SpokenRepliesDeps) {
    makeObservable<SpokenRepliesStore, 'setPlayback'>(this, {
      playback: observable.ref,
      playbackRate: observable,
      toggle: action,
      setPlayback: action,
      setPlaybackRate: action,
    });
  }

  isEnabled(conversationId: string): boolean {
    return this.enabled.has(conversationId);
  }

  isSpeaking(conversationId: string): boolean {
    return this.playback?.conversationId === conversationId;
  }

  toggle(conversationId: string): boolean {
    if (this.enabled.has(conversationId)) {
      this.enabled.delete(conversationId);
      if (this.isSpeaking(conversationId)) this.stop();
      return false;
    }
    this.enabled.add(conversationId);
    return true;
  }

  setPlaybackRate(rate: number): void {
    const clamped = clampPlaybackRate(rate);
    this.playbackRate = clamped;
    if (this.audio) {
      applyAudioPlaybackRate(this.audio, clamped);
    }
    if (this.playback) {
      this.setPlayback({ ...this.playback, playbackRate: clamped });
    }
  }

  /** Tur tamamlandığında çağrılır; konuşma için otomatik okuma açıksa yanıtı okur. */
  speakTurn(
    conversationId: string,
    turnId: string,
    markdown: string,
    options?: SpeakOptions
  ): void {
    if (!this.isEnabled(conversationId)) return;
    if (this.spokenTurns.get(conversationId) === turnId) return;
    this.spokenTurns.set(conversationId, turnId);
    void this.speak(conversationId, markdown, options);
  }

  /** Tur kimliğini okunmuş say (anahtar açılmadan önce biten yanıtlar okunmasın). */
  markTurnSeen(conversationId: string, turnId: string): void {
    this.spokenTurns.set(conversationId, turnId);
  }

  async speak(conversationId: string, markdown: string, options?: SpeakOptions): Promise<void> {
    const text = markdownToSpeechText(markdown, { maxChars: MAX_SPEECH_CHARACTERS });
    if (!text) return;
    const chunks = splitSpeechChunks(text);
    if (chunks.length === 0) return;

    if (options?.playbackRate !== undefined) {
      this.setPlaybackRate(options.playbackRate);
    }

    this.stop();
    const generation = ++this.generation;
    const abort = new AbortController();
    const synthOptions: SynthesizeOptions | undefined =
      options?.voiceId !== undefined || options?.emotion !== undefined
        ? {
            ...(options.voiceId !== undefined ? { voiceId: options.voiceId } : {}),
            ...(options.emotion !== undefined ? { emotion: options.emotion } : {}),
          }
        : undefined;

    const session: ActiveSession = {
      generation,
      conversationId,
      sourceMarkdown: markdown,
      chunks,
      synthOptions,
      isPreview: options?.isPreview,
      abort,
      prefetched: new Map(),
    };
    this.session = session;
    await this.playChunk(session, 0);
  }

  pause(): void {
    if (!this.audio || !this.playback || this.playback.status !== 'playing') return;
    this.audio.pause();
    this.setPlayback({ ...this.playback, status: 'paused' });
  }

  async resume(): Promise<void> {
    if (!this.audio || !this.playback || this.playback.status !== 'paused') return;
    const generation = this.generation;
    try {
      await this.audio.play();
      if (generation === this.generation && this.playback) {
        this.setPlayback({ ...this.playback, status: 'playing' });
      }
    } catch {
      if (generation !== this.generation) return;
      this.stop();
      this.deps.onError('Ses oynatılamadı.', false);
    }
  }

  togglePause(): void {
    if (!this.playback) return;
    if (this.playback.status === 'playing') {
      this.pause();
    } else if (this.playback.status === 'paused') {
      void this.resume();
    }
  }

  stop(): void {
    this.generation++;
    this.session?.abort.abort();
    this.session = null;
    this.releaseCurrentAudio();
    this.setPlayback(null);
  }

  dispose(): void {
    this.stop();
  }

  private releaseCurrentAudio(): void {
    if (this.audio) {
      this.audio.onended = null;
      this.audio.onerror = null;
      this.audio.pause();
      this.audio = null;
    }
    if (this.objectUrl) {
      this.deps.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  private requestChunk(session: ActiveSession, index: number): Promise<Result<Blob, VoiceError>> {
    const existing = session.prefetched.get(index);
    if (existing) return existing;
    const text = session.chunks[index]!;
    const promise =
      session.synthOptions !== undefined
        ? this.deps.synthesize(text, session.abort.signal, session.synthOptions)
        : this.deps.synthesize(text, session.abort.signal);
    session.prefetched.set(index, promise);
    return promise;
  }

  private async playChunk(session: ActiveSession, index: number): Promise<void> {
    if (session.generation !== this.generation) return;

    this.setPlayback({
      conversationId: session.conversationId,
      status: 'loading',
      chunkIndex: index,
      totalChunks: session.chunks.length,
      sourceMarkdown: session.sourceMarkdown,
      voiceId: session.synthOptions?.voiceId,
      emotion: session.synthOptions?.emotion,
      playbackRate: this.playbackRate,
      isPreview: session.isPreview,
    });

    const result = await this.requestChunk(session, index);
    session.prefetched.delete(index);
    if (session.generation !== this.generation) return;

    if (!result.success) {
      this.session = null;
      this.releaseCurrentAudio();
      this.setPlayback(null);
      this.deps.onError(voiceErrorMessage(result.error), voiceErrorNeedsSettings(result.error));
      return;
    }

    // Bir sonraki cümleyi arka planda şimdiden hazırla (kesintisiz geçiş).
    if (index + 1 < session.chunks.length) {
      void this.requestChunk(session, index + 1);
    }

    this.releaseCurrentAudio();
    const url = this.deps.createObjectURL(result.data);
    const audio = this.deps.createAudio();
    this.objectUrl = url;
    this.audio = audio;

    audio.onended = () => {
      if (session.generation !== this.generation) return;
      if (index + 1 < session.chunks.length) {
        void this.playChunk(session, index + 1);
      } else {
        this.stop();
      }
    };
    audio.onerror = () => {
      if (session.generation !== this.generation) return;
      this.stop();
      this.deps.onError('Ses oynatılamadı.', false);
    };
    applyAudioPlaybackRate(audio, this.playbackRate);
    audio.src = url;
    applyAudioPlaybackRate(audio, this.playbackRate);

    try {
      await audio.play();
      // Chromium src yüklerken playbackRate'i defaultPlaybackRate'e çekebilir; play() sonrası yinele.
      applyAudioPlaybackRate(audio, this.playbackRate);
      if (session.generation === this.generation) {
        this.setPlayback({
          conversationId: session.conversationId,
          status: 'playing',
          chunkIndex: index,
          totalChunks: session.chunks.length,
          sourceMarkdown: session.sourceMarkdown,
          voiceId: session.synthOptions?.voiceId,
          emotion: session.synthOptions?.emotion,
          playbackRate: this.playbackRate,
          isPreview: session.isPreview,
        });
      }
    } catch {
      if (session.generation !== this.generation) return;
      this.stop();
      this.deps.onError('Ses oynatılamadı.', false);
    }
  }

  private setPlayback(playback: SpokenPlayback | null): void {
    this.playback = playback;
  }
}
