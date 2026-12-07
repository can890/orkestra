import { Button, toast, Tooltip } from '@orkestra/ui/react/primitives';
import { useQuery } from '@tanstack/react-query';
import { LoaderCircle, Pause, Play, SlidersHorizontal, Square, Volume2 } from 'lucide-react';
import { reaction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';
import { settingsViewDef } from '@core/features/settings/contributions/views';
import { getVoiceClient } from '@core/features/voice/api/browser/client';
import {
  DEFAULT_LOCAL_TTS_EMOTION,
  DEFAULT_LOCAL_TTS_VOICE_ID,
  DEFAULT_VOICE_PREFERENCES,
  formatPlaybackRate,
  getPocketVoiceLabel,
  getTtsEmotionLabel,
  type TtsEmotion,
  type VoiceStatus,
} from '@core/features/voice/api/contract';
import {
  finalAssistantText,
  latestAssistantSummary,
  latestSpeakableTurn,
  type SpeakableTurn,
} from '@core/features/voice/browser/final-assistant-text';
import { getSpokenRepliesStore } from '@core/features/voice/contributions/app-stores';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';

// Sohbet içindeki sade sesli özet kontrolleri (tüm ses/mod/hız ayarları Ayarlar > Ses'tedir):
// 1) SpokenRepliesControl: üst çubukta tek tıkla "Dinle / Duraklat / Durdur" + doğrudan Ayarlar > Ses düğmesi.
// 2) SpokenSummaryQuickButton: mesaj yazma kutusunda mikrofonun yanında hızlı dinle/duraklat düğmesi.
// 3) SpokenSummaryNowPlayingBar: okuma sürerken yazma kutusunun üstünde ince canlı çubuk + Ayarlar'a geçiş.

export const VOICE_STATUS_QUERY_KEY = ['voice', 'status'] as const;

/** ACP sohbet deposunun sesli özet bileşenlerinin ihtiyaç duyduğu yapısal alt kümesi. */
export type SpokenRepliesSource = {
  readonly conversationId: string;
  readonly affordances: { readonly isWorking: boolean };
  readonly chatState: {
    readonly transcript: {
      readonly state: {
        readonly displayTurns: readonly SpeakableTurn[];
        readonly activeTurnSnapshot: SpeakableTurn | null;
      };
    };
  };
};

/** Tur kapanışından sonra son parçaların geçmişe işlenmesi için kısa bekleme. */
const SETTLE_DELAY_MS = 350;

async function fetchVoiceStatus(): Promise<VoiceStatus> {
  return (await getVoiceClient()).getStatus();
}

function readLatestTurn(source: SpokenRepliesSource): SpeakableTurn | null {
  const { displayTurns, activeTurnSnapshot } = source.chatState.transcript.state;
  return latestSpeakableTurn(displayTurns, activeTurnSnapshot);
}

function readLatestSummary(source: SpokenRepliesSource): { turnId: string; text: string } | null {
  const { displayTurns, activeTurnSnapshot } = source.chatState.transcript.state;
  return latestAssistantSummary(displayTurns, activeTurnSnapshot);
}

function openVoiceSettings(): void {
  getNavigation().navigate(settingsViewDef({ tab: 'voice' }));
}

function useVoiceSummaryController(source: SpokenRepliesSource) {
  const spoken = getSpokenRepliesStore();
  const statusQuery = useQuery({
    queryKey: VOICE_STATUS_QUERY_KEY,
    queryFn: fetchVoiceStatus,
    staleTime: 15_000,
    retry: false,
  });

  const preferences = statusQuery.data?.preferences ?? DEFAULT_VOICE_PREFERENCES;
  const effectiveTts = statusQuery.data?.effectiveTtsProvider ?? 'local-pocket';
  const activeVoiceId = preferences.localTtsVoice || DEFAULT_LOCAL_TTS_VOICE_ID;
  const activeEmotion: TtsEmotion = preferences.localTtsEmotion || DEFAULT_LOCAL_TTS_EMOTION;
  const activeRate = preferences.ttsPlaybackRate ?? 1;
  const autoEnabled = Boolean(preferences.autoSpeakReplies) || spoken.isEnabled(source.conversationId);

  const { conversationId } = source;
  const summary = readLatestSummary(source);
  const playback =
    spoken.playback?.conversationId === conversationId && !spoken.playback.isPreview
      ? spoken.playback
      : null;

  const speakLatest = () => {
    const latest = readLatestSummary(source);
    if (!latest) {
      toast.info('Bu sohbette henüz seslendirilecek bir özet yok.');
      return;
    }
    const voiceId = effectiveTts === 'elevenlabs' ? preferences.ttsVoiceId : activeVoiceId;
    void spoken.speak(conversationId, latest.text, {
      voiceId,
      emotion: activeEmotion,
      playbackRate: activeRate,
    });
  };

  const handlePrimaryToggle = () => {
    if (!playback) {
      speakLatest();
      return;
    }
    if (playback.status === 'loading') {
      spoken.stop();
      return;
    }
    spoken.togglePause();
  };

  const voiceLabel =
    effectiveTts === 'elevenlabs'
      ? (preferences.ttsVoiceName ?? 'Ses')
      : getPocketVoiceLabel(activeVoiceId);
  const emotionLabel = getTtsEmotionLabel(activeEmotion);

  return {
    spoken,
    preferences,
    effectiveTts,
    activeVoiceId,
    activeEmotion,
    activeRate,
    voiceLabel,
    emotionLabel,
    summary,
    playback,
    autoEnabled,
    handlePrimaryToggle,
  };
}

/** Sohbet üst çubuğundaki sade sesli özet kontrolü: tek tıkla dinle + doğrudan Ayarlar > Ses'e geçiş. */
export const SpokenRepliesControl = observer(function SpokenRepliesControl({
  source,
}: {
  source: SpokenRepliesSource;
}) {
  const ctrl = useVoiceSummaryController(source);
  const { spoken, playback, autoEnabled, summary, voiceLabel, emotionLabel, activeRate } = ctrl;
  const { conversationId } = source;

  // Otomatik okuma açıksa her yeni tur tamamlandığında son özeti seçili ses, mod ve hızla okur.
  useEffect(() => {
    if (!autoEnabled) return;
    // Zaten tamamlanmış eski yanıt otomatik tetiklenmesin.
    if (!source.affordances.isWorking) {
      const existing = readLatestTurn(source);
      if (existing) spoken.markTurnSeen(conversationId, existing.id);
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const dispose = reaction(
      () => source.affordances.isWorking,
      (working, wasWorking) => {
        if (working || !wasWorking) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          const turn = readLatestTurn(source);
          const text = finalAssistantText(turn);
          if (turn && text) {
            const voiceId =
              ctrl.effectiveTts === 'elevenlabs'
                ? ctrl.preferences.ttsVoiceId
                : ctrl.activeVoiceId;
            if (!spoken.isEnabled(conversationId)) {
              // Küresel otomatik okuma tercihi açıksa doğrudan speak ile oku (aynı turu tekrarlamadan).
              spoken.markTurnSeen(conversationId, turn.id);
              void spoken.speak(conversationId, text, {
                voiceId,
                emotion: ctrl.activeEmotion,
                playbackRate: ctrl.activeRate,
              });
            } else {
              spoken.speakTurn(conversationId, turn.id, text, {
                voiceId,
                emotion: ctrl.activeEmotion,
                playbackRate: ctrl.activeRate,
              });
            }
          }
        }, SETTLE_DELAY_MS);
      }
    );
    return () => {
      dispose();
      if (timer) clearTimeout(timer);
    };
  }, [
    autoEnabled,
    source,
    conversationId,
    spoken,
    ctrl.effectiveTts,
    ctrl.preferences.ttsVoiceId,
    ctrl.activeVoiceId,
    ctrl.activeEmotion,
    ctrl.activeRate,
  ]);

  const rateText = activeRate !== 1 ? ` · ${formatPlaybackRate(activeRate)}` : '';
  const primaryTooltip = playback
    ? playback.status === 'loading'
      ? 'Ses hazırlanıyor… (iptal için tıklayın)'
      : playback.status === 'paused'
        ? 'Okumaya devam et'
        : 'Okumayı duraklat'
    : summary
      ? `Son özeti sesli dinle (${voiceLabel} · ${emotionLabel}${rateText})`
      : 'Henüz seslendirilecek bir özet yok';

  return (
    <div
      data-testid="spoken-summary-control"
      className="pointer-events-auto flex shrink-0 items-center rounded-md border border-border/60 bg-(--em-surface)/85 backdrop-blur-sm"
    >
      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            <Button
              type="button"
              variant={playback ? 'secondary' : 'ghost'}
              size="xs"
              disabled={!playback && !summary}
              aria-label={primaryTooltip}
              onClick={ctrl.handlePrimaryToggle}
              className="gap-1 rounded-r-none border-0 text-foreground-muted hover:text-foreground"
            >
              {playback?.status === 'loading' ? (
                <LoaderCircle className="size-3.5 animate-spin text-emerald-400" aria-hidden />
              ) : playback?.status === 'playing' ? (
                <Pause className="size-3.5 text-emerald-400" aria-hidden />
              ) : playback?.status === 'paused' ? (
                <Play className="size-3.5 text-emerald-400" aria-hidden />
              ) : (
                <Volume2
                  className={`size-3.5 ${autoEnabled ? 'text-emerald-400' : ''}`}
                  aria-hidden
                />
              )}
              <span className="text-[11px] @max-[32rem]:hidden">
                {playback?.status === 'loading'
                  ? 'Hazırlanıyor'
                  : playback?.status === 'playing'
                    ? 'Duraklat'
                    : playback?.status === 'paused'
                      ? 'Devam'
                      : 'Dinle'}
              </span>
            </Button>
          }
        />
        <Tooltip.Content>{primaryTooltip}</Tooltip.Content>
      </Tooltip.Root>

      {playback && (
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                icon
                aria-label="Okumayı durdur"
                onClick={() => spoken.stop()}
                className="rounded-none border-l border-border/50 text-foreground-muted hover:text-foreground"
              >
                <Square className="size-3" aria-hidden />
              </Button>
            }
          />
          <Tooltip.Content>Okumayı durdur</Tooltip.Content>
        </Tooltip.Root>
      )}

      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label="Ses ayarlarına git"
              onClick={openVoiceSettings}
              className="gap-1 rounded-l-none border-l border-border/50 px-1.5 text-foreground-muted hover:text-foreground"
            >
              <span className="max-w-[96px] truncate text-[10.5px] @max-[40rem]:hidden">
                {voiceLabel}
                {rateText}
              </span>
              <SlidersHorizontal className="size-3 opacity-80" aria-hidden />
            </Button>
          }
        />
        <Tooltip.Content>
          Ses ayarlarına git ({voiceLabel} · {emotionLabel} · {formatPlaybackRate(activeRate)})
        </Tooltip.Content>
      </Tooltip.Root>
    </div>
  );
});

/** Mesaj yazma kutusu içinde mikrofonun hemen yanında duran hızlı "Son özeti dinle" düğmesi. */
export const SpokenSummaryQuickButton = observer(function SpokenSummaryQuickButton({
  source,
  disabled,
}: {
  source: SpokenRepliesSource;
  disabled?: boolean;
}) {
  const ctrl = useVoiceSummaryController(source);
  const { playback, summary, voiceLabel, emotionLabel, activeRate } = ctrl;
  const rateText = activeRate !== 1 ? ` · ${formatPlaybackRate(activeRate)}` : '';

  const label = playback
    ? playback.status === 'loading'
      ? 'Ses hazırlanıyor… (durdur)'
      : playback.status === 'paused'
        ? 'Son özeti okumaya devam et'
        : 'Son özet okumasını duraklat'
    : summary
      ? `Son özeti sesli dinle (${voiceLabel} · ${emotionLabel}${rateText})`
      : 'Henüz seslendirilecek özet yok';

  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            icon
            disabled={(disabled && !playback) || (!playback && !summary)}
            aria-label={label}
            aria-pressed={Boolean(playback)}
            data-spoken-summary-state={playback?.status ?? 'idle'}
            onClick={ctrl.handlePrimaryToggle}
          >
            {playback?.status === 'loading' ? (
              <LoaderCircle className="size-3.5 animate-spin text-emerald-400" aria-hidden />
            ) : playback?.status === 'playing' ? (
              <Pause className="size-3.5 text-emerald-400" aria-hidden />
            ) : playback?.status === 'paused' ? (
              <Play className="size-3.5 text-emerald-400" aria-hidden />
            ) : (
              <Volume2 className="size-3.5" aria-hidden />
            )}
          </Button>
        }
      />
      <Tooltip.Content>{label}</Tooltip.Content>
    </Tooltip.Root>
  );
});

/** Özet okunurken mesaj yazma kutusunun hemen üstünde beliren ince canlı oynatma çubuğu. */
export const SpokenSummaryNowPlayingBar = observer(function SpokenSummaryNowPlayingBar({
  source,
}: {
  source: SpokenRepliesSource;
}) {
  const ctrl = useVoiceSummaryController(source);
  const { playback, spoken } = ctrl;

  if (!playback) return null;

  const voiceLabel =
    ctrl.effectiveTts === 'elevenlabs'
      ? (ctrl.preferences.ttsVoiceName ?? 'Ses')
      : getPocketVoiceLabel(playback.voiceId ?? ctrl.activeVoiceId);
  const emotionLabel = getTtsEmotionLabel(playback.emotion ?? ctrl.activeEmotion);
  const rateLabel = formatPlaybackRate(playback.playbackRate ?? ctrl.activeRate);

  return (
    <div
      data-testid="spoken-summary-now-playing"
      className="mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-100"
    >
      <div className="flex min-w-0 items-center gap-2">
        {playback.status === 'loading' ? (
          <LoaderCircle className="size-3.5 shrink-0 animate-spin text-emerald-400" aria-hidden />
        ) : (
          <span
            className={`size-2 shrink-0 rounded-full bg-emerald-400 ${
              playback.status === 'playing' ? 'animate-pulse' : 'opacity-50'
            }`}
            aria-hidden
          />
        )}
        <span className="truncate font-medium">
          {playback.status === 'loading'
            ? 'Son özet hazırlanıyor…'
            : playback.status === 'paused'
              ? 'Son özet duraklatıldı'
              : 'Son özet okunuyor'}
        </span>
        {playback.totalChunks > 1 && (
          <span className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-200 tabular-nums">
            {playback.chunkIndex + 1}/{playback.totalChunks}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={openVoiceSettings}
          aria-label="Ses ayarlarına git"
          title="Ses, mod ve hız ayarlarını aç"
          className="inline-flex cursor-pointer items-center gap-1 rounded border border-emerald-400/25 bg-emerald-500/15 px-1.5 py-0.5 text-[10.5px] text-emerald-100 transition-colors hover:bg-emerald-500/25"
        >
          <span>
            {voiceLabel} · {emotionLabel} · {rateLabel}
          </span>
          <SlidersHorizontal className="size-2.5 opacity-80" aria-hidden />
        </button>

        {playback.status !== 'loading' && (
          <button
            type="button"
            onClick={() => spoken.togglePause()}
            aria-label={playback.status === 'playing' ? 'Duraklat' : 'Devam et'}
            title={playback.status === 'playing' ? 'Duraklat' : 'Devam et'}
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-emerald-200 transition-colors hover:bg-emerald-400/20 hover:text-white"
          >
            {playback.status === 'playing' ? (
              <Pause className="size-3" aria-hidden />
            ) : (
              <Play className="size-3" aria-hidden />
            )}
          </button>
        )}

        <button
          type="button"
          onClick={() => spoken.stop()}
          aria-label="Okumayı durdur"
          title="Okumayı durdur"
          className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-emerald-200 transition-colors hover:bg-emerald-400/20 hover:text-white"
        >
          <Square className="size-2.5" aria-hidden />
        </button>
      </div>
    </div>
  );
});
