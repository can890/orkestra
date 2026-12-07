import { Badge, Button, Popover, Switch, toast, Tooltip } from '@orkestra/ui/react/primitives';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  Download,
  Headphones,
  LoaderCircle,
  Pause,
  Play,
  SlidersHorizontal,
  Square,
  Volume2,
} from 'lucide-react';
import { reaction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';
import { settingsViewDef } from '@core/features/settings/contributions/views';
import { getVoiceClient } from '@core/features/voice/api/browser/client';
import {
  DEFAULT_LOCAL_TTS_EMOTION,
  DEFAULT_LOCAL_TTS_VOICE_ID,
  DEFAULT_VOICE_PREFERENCES,
  getPocketVoiceLabel,
  getTtsEmotionLabel,
  POCKET_TTS_EMOTIONS,
  POCKET_TTS_VOICES,
  type TtsEmotion,
  type VoicePreferences,
  type VoiceStatus,
} from '@core/features/voice/api/contract';
import { voiceErrorMessage } from '@core/features/voice/api/voice-errors';
import {
  finalAssistantText,
  latestAssistantSummary,
  latestSpeakableTurn,
  type SpeakableTurn,
} from '@core/features/voice/browser/final-assistant-text';
import { getSpokenRepliesStore } from '@core/features/voice/contributions/app-stores';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';

// Sohbet içindeki sesli özet kontrolleri:
// 1) SpokenRepliesControl: sohbet üst çubuğunda tek tıkla "Son özeti dinle" + ses/mod seçici popover.
// 2) SpokenSummaryQuickButton: mesaj yazma kutusu içinde mikrofonun yanında hızlı dinle/duraklat düğmesi.
// 3) SpokenSummaryNowPlayingBar: özet okunurken yazma kutusunun hemen üstünde beliren canlı oynatma şeridi.

export const VOICE_STATUS_QUERY_KEY = ['voice', 'status'] as const;

const PLAYBACK_RATES = [0.9, 1, 1.15, 1.25] as const;
const VOICE_PREVIEW_SENTENCE = 'Merhaba, ben Sovra. Son özeti bu ses ve modla okuyabilirim.';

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

function useVoiceSummaryController(source: SpokenRepliesSource) {
  const queryClient = useQueryClient();
  const spoken = getSpokenRepliesStore();
  const statusQuery = useQuery({
    queryKey: VOICE_STATUS_QUERY_KEY,
    queryFn: fetchVoiceStatus,
    staleTime: 60_000,
    retry: false,
  });

  const preferences = statusQuery.data?.preferences ?? DEFAULT_VOICE_PREFERENCES;
  const effectiveTts = statusQuery.data?.effectiveTtsProvider ?? 'local-pocket';
  const localTts = statusQuery.data?.localTts;
  const activeVoiceId = preferences.localTtsVoice || DEFAULT_LOCAL_TTS_VOICE_ID;
  const activeEmotion: TtsEmotion = preferences.localTtsEmotion || DEFAULT_LOCAL_TTS_EMOTION;
  const activeRate = preferences.ttsPlaybackRate ?? 1;

  const savePreferences = useMutation({
    mutationFn: async (patch: Partial<VoicePreferences>) => {
      const result = await (await getVoiceClient()).setPreferences(patch);
      if (!result.success) throw new Error(voiceErrorMessage(result.error));
      return result.data;
    },
    onMutate: async (patch) => {
      await queryClient.cancelQueries({ queryKey: VOICE_STATUS_QUERY_KEY });
      const previous = queryClient.getQueryData<VoiceStatus>(VOICE_STATUS_QUERY_KEY);
      if (previous) {
        queryClient.setQueryData<VoiceStatus>(VOICE_STATUS_QUERY_KEY, {
          ...previous,
          preferences: { ...previous.preferences, ...patch },
        });
      }
      return { previous };
    },
    onError: (error, _patch, context) => {
      if (context?.previous) queryClient.setQueryData(VOICE_STATUS_QUERY_KEY, context.previous);
      toast.error('Ses tercihi kaydedilemedi', { description: error.message });
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: VOICE_STATUS_QUERY_KEY }),
  });

  const installLocal = useMutation({
    mutationFn: async () => {
      const result = await (await getVoiceClient()).installLocalTts();
      if (!result.success) throw new Error(voiceErrorMessage(result.error));
      return result.data;
    },
    onSuccess: () => {
      toast.success('Yerel Türkçe ses motoru hazır');
      void queryClient.invalidateQueries({ queryKey: VOICE_STATUS_QUERY_KEY });
    },
    onError: (error) => {
      toast.error('Yerel ses motoru kurulamadı', { description: error.message });
    },
  });

  const { conversationId } = source;
  const summary = readLatestSummary(source);
  const playback =
    spoken.playback?.conversationId === conversationId && !spoken.playback.isPreview
      ? spoken.playback
      : null;

  const speakLatest = (override?: { voiceId?: string; emotion?: TtsEmotion }) => {
    const latest = readLatestSummary(source);
    if (!latest) {
      toast.info('Bu sohbette henüz seslendirilecek bir özet yok.');
      return;
    }
    const voiceId =
      effectiveTts === 'elevenlabs'
        ? preferences.ttsVoiceId
        : (override?.voiceId ?? activeVoiceId);
    const emotion = override?.emotion ?? activeEmotion;
    void spoken.speak(conversationId, latest.text, {
      voiceId,
      emotion,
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

  const selectVoice = (voiceId: string) => {
    savePreferences.mutate({ localTtsVoice: voiceId });
    if (playback && playback.status !== 'paused') {
      speakLatest({ voiceId, emotion: activeEmotion });
    }
  };

  const selectEmotion = (emotion: TtsEmotion) => {
    savePreferences.mutate({ localTtsEmotion: emotion });
    if (playback && playback.status !== 'paused') {
      speakLatest({ voiceId: activeVoiceId, emotion });
    }
  };

  const selectRate = (rate: number) => {
    spoken.setPlaybackRate(rate);
    savePreferences.mutate({ ttsPlaybackRate: rate });
  };

  const previewVoice = (voiceId: string) => {
    void spoken.speak(`__preview:${conversationId}:${voiceId}`, VOICE_PREVIEW_SENTENCE, {
      voiceId,
      emotion: activeEmotion,
      playbackRate: activeRate,
      isPreview: true,
    });
  };

  const toggleAutoRead = () => {
    const nowEnabled = spoken.toggle(conversationId);
    if (nowEnabled && !source.affordances.isWorking) {
      const turn = readLatestTurn(source);
      if (turn) spoken.markTurnSeen(conversationId, turn.id);
    }
  };

  const availableVoiceIds = localTts?.voices?.length
    ? localTts.voices
    : POCKET_TTS_VOICES.map((v) => v.id);
  const voiceChoices = POCKET_TTS_VOICES.filter((v) => availableVoiceIds.includes(v.id));

  return {
    spoken,
    statusQuery,
    preferences,
    effectiveTts,
    localTts,
    activeVoiceId,
    activeEmotion,
    activeRate,
    voiceChoices: voiceChoices.length > 0 ? voiceChoices : POCKET_TTS_VOICES,
    summary,
    playback,
    autoEnabled: spoken.isEnabled(conversationId),
    installLocal,
    speakLatest,
    handlePrimaryToggle,
    selectVoice,
    selectEmotion,
    selectRate,
    previewVoice,
    toggleAutoRead,
  };
}

function VoiceSummaryPopoverContent({
  source,
  onClose,
}: {
  source: SpokenRepliesSource;
  onClose: () => void;
}) {
  const ctrl = useVoiceSummaryController(source);
  const activeVoiceLabel =
    ctrl.effectiveTts === 'elevenlabs'
      ? (ctrl.preferences.ttsVoiceName ?? ctrl.preferences.ttsVoiceId)
      : getPocketVoiceLabel(ctrl.activeVoiceId);
  const activeEmotionLabel = getTtsEmotionLabel(ctrl.activeEmotion);
  const isLocalReady = ctrl.localTts?.available ?? false;
  const usingPocket = ctrl.effectiveTts !== 'elevenlabs';

  return (
    <div className="flex w-[336px] max-w-[90vw] flex-col gap-3 p-3 text-xs">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <Headphones className="size-3.5 text-emerald-400" aria-hidden="true" />
            <span>Sesli Özet</span>
          </div>
          <div className="mt-0.5 text-[11px] text-foreground-muted">
            {usingPocket
              ? isLocalReady
                ? 'Gömülü yerel Türkçe motor aktif'
                : 'Yerel Türkçe ses motoru kurulu değil'
              : 'ElevenLabs bulut sesi aktif'}
          </div>
        </div>
        <Badge
          variant="soft"
          tone={isLocalReady || ctrl.effectiveTts === 'elevenlabs' ? 'success' : 'warning'}
          className="shrink-0 text-[10px]"
        >
          {usingPocket ? `${activeVoiceLabel} · ${activeEmotionLabel}` : activeVoiceLabel}
        </Badge>
      </div>

      {usingPocket && ctrl.statusQuery.isSuccess && !isLocalReady && (
        <div className="flex flex-col gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-100">
          <span>
            Gömülü Pocket TTS Türkçe ortamı henüz hazır değil. Tek tıkla uygulama içine
            kurabilirsiniz.
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={ctrl.installLocal.isPending}
              onClick={() => ctrl.installLocal.mutate()}
            >
              {ctrl.installLocal.isPending ? (
                <LoaderCircle className="size-3 animate-spin" />
              ) : (
                <Download className="size-3" />
              )}
              {ctrl.installLocal.isPending ? 'Kuruluyor…' : 'Yerel Motoru Kur'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                onClose();
                getNavigation().navigate(settingsViewDef({ tab: 'voice' }));
              }}
            >
              Ses Ayarları
            </Button>
          </div>
        </div>
      )}

      {usingPocket && (
        <>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-foreground-muted">
              <span>Konuşacak Ses</span>
              <span className="text-[10px] opacity-75">Önizlemek için ▶ tıklayın</span>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {ctrl.voiceChoices.map((voice) => {
                const selected = ctrl.activeVoiceId === voice.id;
                const previewKey = `__preview:${source.conversationId}:${voice.id}`;
                const previewing = ctrl.spoken.playback?.conversationId === previewKey;
                return (
                  <div
                    key={voice.id}
                    className={`flex items-center justify-between gap-1 rounded-md border px-2 py-1.5 transition-colors ${
                      selected
                        ? 'border-emerald-500/50 bg-emerald-500/12 text-foreground'
                        : 'border-border/70 bg-foreground/[0.02] text-foreground-muted hover:border-border hover:bg-foreground/[0.05] hover:text-foreground'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => ctrl.selectVoice(voice.id)}
                      className="flex min-w-0 flex-1 cursor-pointer flex-col text-left"
                      aria-pressed={selected}
                    >
                      <span className="truncate font-medium text-foreground">{voice.name}</span>
                      <span className="truncate text-[10px] text-foreground-muted">
                        {voice.description}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (previewing) {
                          ctrl.spoken.stop();
                        } else {
                          ctrl.previewVoice(voice.id);
                        }
                      }}
                      aria-label={`${voice.name} sesini önizle`}
                      title={`${voice.name} sesini dinle`}
                      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-foreground-muted transition-colors hover:bg-foreground/[0.1] hover:text-foreground"
                    >
                      {previewing ? (
                        ctrl.spoken.playback?.status === 'loading' ? (
                          <LoaderCircle className="size-3 animate-spin text-emerald-400" />
                        ) : (
                          <Square className="size-2.5 text-emerald-400" />
                        )
                      ) : (
                        <Play className="size-2.5" />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="text-[11px] font-medium text-foreground-muted">
              Konuşma Modu (Mood)
            </div>
            <div className="grid grid-cols-3 gap-1">
              {POCKET_TTS_EMOTIONS.map((emotion) => {
                const selected = ctrl.activeEmotion === emotion.id;
                return (
                  <button
                    key={emotion.id}
                    type="button"
                    onClick={() => ctrl.selectEmotion(emotion.id)}
                    aria-pressed={selected}
                    title={emotion.hint}
                    className={`cursor-pointer rounded-md border px-2 py-1 text-center text-[11px] font-medium transition-colors ${
                      selected
                        ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                        : 'border-border/70 bg-foreground/[0.02] text-foreground-muted hover:border-border hover:bg-foreground/[0.06] hover:text-foreground'
                    }`}
                  >
                    {emotion.label}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}

      <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
        <span className="text-[11px] text-foreground-muted">Okuma hızı</span>
        <div className="flex items-center gap-1">
          {PLAYBACK_RATES.map((rate) => {
            const active = Math.abs(ctrl.activeRate - rate) < 0.02;
            return (
              <button
                key={rate}
                type="button"
                onClick={() => ctrl.selectRate(rate)}
                aria-pressed={active}
                className={`cursor-pointer rounded px-1.5 py-0.5 text-[11px] tabular-nums transition-colors ${
                  active
                    ? 'bg-emerald-500/20 font-medium text-emerald-200'
                    : 'text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground'
                }`}
              >
                {rate}×
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
        <div className="min-w-0">
          <div className="text-[11px] font-medium text-foreground">Otomatik sesli oku</div>
          <div className="text-[10px] text-foreground-muted">
            Her yeni özet tamamlandığında kendiliğinden okur
          </div>
        </div>
        <Switch
          aria-label="Yeni yanıt bitince otomatik oku"
          checked={ctrl.autoEnabled}
          onCheckedChange={ctrl.toggleAutoRead}
        />
      </div>

      <div className="flex items-center gap-1.5 border-t border-border/60 pt-2">
        <Button
          type="button"
          variant={ctrl.playback ? 'secondary' : 'primary'}
          size="xs"
          className="flex-1 justify-center"
          disabled={!ctrl.playback && !ctrl.summary}
          onClick={() => {
            if (ctrl.playback) {
              ctrl.spoken.stop();
            } else {
              ctrl.speakLatest();
              onClose();
            }
          }}
        >
          {ctrl.playback ? (
            <>
              <Square className="size-3" aria-hidden="true" />
              Okumayı Durdur
            </>
          ) : (
            <>
              <Volume2 className="size-3.5" aria-hidden="true" />
              Son Özeti Şimdi Dinle
            </>
          )}
        </Button>
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                icon
                aria-label="Ses ayarlarını aç"
                onClick={() => {
                  onClose();
                  getNavigation().navigate(settingsViewDef({ tab: 'voice' }));
                }}
              >
                <SlidersHorizontal className="size-3.5" aria-hidden="true" />
              </Button>
            }
          />
          <Tooltip.Content>Ses ayarları</Tooltip.Content>
        </Tooltip.Root>
      </div>
    </div>
  );
}

/** Sohbet üst çubuğundaki ana sesli özet kontrolü: tek tıkla dinle + ses ve mod seçici. */
export const SpokenRepliesControl = observer(function SpokenRepliesControl({
  source,
}: {
  source: SpokenRepliesSource;
}) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const ctrl = useVoiceSummaryController(source);
  const { spoken, playback, autoEnabled, summary } = ctrl;
  const { conversationId } = source;

  // Otomatik okuma açıksa her yeni tur tamamlandığında son özeti seçili ses & modla okur.
  useEffect(() => {
    if (!autoEnabled) return;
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
            spoken.speakTurn(conversationId, turn.id, text, {
              voiceId,
              emotion: ctrl.activeEmotion,
              playbackRate: ctrl.activeRate,
            });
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

  const voiceLabel =
    ctrl.effectiveTts === 'elevenlabs'
      ? (ctrl.preferences.ttsVoiceName ?? 'Ses')
      : getPocketVoiceLabel(ctrl.activeVoiceId);
  const emotionLabel = getTtsEmotionLabel(ctrl.activeEmotion);

  const primaryTooltip = playback
    ? playback.status === 'loading'
      ? 'Ses hazırlanıyor… (iptal için tıklayın)'
      : playback.status === 'paused'
        ? 'Okumaya devam et'
        : 'Okumayı duraklat'
    : summary
      ? `Son özeti sesli dinle (${voiceLabel} · ${emotionLabel})`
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

      <Popover.Root open={popoverOpen} onOpenChange={setPopoverOpen}>
        <Popover.Trigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label="Ses ve konuşma modunu seç"
              title={`Ses ve mod seç (${voiceLabel} · ${emotionLabel})`}
              className="gap-0.5 rounded-l-none border-l border-border/50 px-1.5 text-foreground-muted hover:text-foreground"
            >
              <span className="max-w-[92px] truncate text-[10.5px] @max-[40rem]:hidden">
                {voiceLabel}
              </span>
              <ChevronDown className="size-3 opacity-80" aria-hidden />
            </Button>
          }
        />
        <Popover.Content align="end" side="bottom" className="p-0">
          <VoiceSummaryPopoverContent source={source} onClose={() => setPopoverOpen(false)} />
        </Popover.Content>
      </Popover.Root>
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
  const { playback, summary } = ctrl;
  const voiceLabel = getPocketVoiceLabel(ctrl.activeVoiceId);
  const emotionLabel = getTtsEmotionLabel(ctrl.activeEmotion);

  const label = playback
    ? playback.status === 'loading'
      ? 'Ses hazırlanıyor… (durdur)'
      : playback.status === 'paused'
        ? 'Son özeti okumaya devam et'
        : 'Son özet okumasını duraklat'
    : summary
      ? `Son özeti sesli dinle (${voiceLabel} · ${emotionLabel})`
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
  const [popoverOpen, setPopoverOpen] = useState(false);
  const ctrl = useVoiceSummaryController(source);
  const { playback, spoken } = ctrl;

  if (!playback) return null;

  const voiceLabel =
    ctrl.effectiveTts === 'elevenlabs'
      ? (ctrl.preferences.ttsVoiceName ?? 'Ses')
      : getPocketVoiceLabel(playback.voiceId ?? ctrl.activeVoiceId);
  const emotionLabel = getTtsEmotionLabel(playback.emotion ?? ctrl.activeEmotion);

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
        <Popover.Root open={popoverOpen} onOpenChange={setPopoverOpen}>
          <Popover.Trigger
            render={
              <button
                type="button"
                className="inline-flex cursor-pointer items-center gap-1 rounded border border-emerald-400/25 bg-emerald-500/15 px-1.5 py-0.5 text-[10.5px] text-emerald-100 transition-colors hover:bg-emerald-500/25"
                title="Ses ve konuşma modunu değiştir"
              >
                <span>
                  {voiceLabel} · {emotionLabel}
                </span>
                <ChevronDown className="size-2.5 opacity-80" aria-hidden />
              </button>
            }
          />
          <Popover.Content align="end" side="top" className="p-0">
            <VoiceSummaryPopoverContent source={source} onClose={() => setPopoverOpen(false)} />
          </Popover.Content>
        </Popover.Root>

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
