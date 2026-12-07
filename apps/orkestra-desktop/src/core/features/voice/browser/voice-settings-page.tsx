import type { Result } from '@orkestra/shared';
import { PageLayout, SettingsRow, SettingsSection } from '@orkestra/ui/react/patterns';
import { Alert, Badge, Button, Input, Select, Switch, toast } from '@orkestra/ui/react/primitives';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  LoaderCircle,
  Mic,
  Play,
  RefreshCw,
  Square,
  Volume2,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';
import { getVoiceClient } from '@core/features/voice/api/browser/client';
import {
  DEFAULT_LOCAL_TTS_EMOTION,
  DEFAULT_LOCAL_TTS_VOICE_ID,
  DEFAULT_OPENAI_STT_BASE_URL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_VOICE_PREFERENCES,
  formatPlaybackRate,
  getPocketVoiceLabel,
  getTtsEmotionLabel,
  POCKET_TTS_EMOTIONS,
  POCKET_TTS_VOICES,
  TTS_PLAYBACK_RATES,
  type EffectiveSttProvider,
  type EffectiveTtsProvider,
  type LocalSttEngine,
  type LocalSttStatus,
  type LocalTtsStatus,
  type StreamingSttStatus,
  type SttProvider,
  type TtsEmotion,
  type TtsModelId,
  type TtsProvider,
  type VoiceError,
  type VoicePreferences,
  type VoiceStatus,
  type VoiceSummary,
} from '@core/features/voice/api/contract';
import { voiceErrorMessage } from '@core/features/voice/api/voice-errors';
import { getSpokenRepliesStore } from '@core/features/voice/contributions/app-stores';
import { openExternal } from '@core/primitives/desktop-host/browser/host-client';
import { detectPlatformContext } from '@core/primitives/keybindings/api';

// Ayarlar > Ses:
// 1) Üstte sade ve doğrudan kullanılabilir "Sesli Özet" kartı (6 Türkçe ses + önizleme, 6 mod, 0.9x–2x hız, otomatik okuma).
// 2) Ortada temel "Sesle Yazma (Dikte)" tercihleri.
// 3) Altta varsayılan kapalı "Gelişmiş Ayarlar ve Bulut Sağlayıcıları" (motor seçimi, testler, Groq/OpenAI/ElevenLabs).

const STATUS_QUERY_KEY = ['voice', 'status'] as const;
const VOICES_QUERY_KEY = ['voice', 'voices'] as const;
const API_KEYS_URL = 'https://elevenlabs.io/app/settings/api-keys';
const GROQ_API_KEYS_URL = 'https://console.groq.com/keys';
const PREVIEW_ID_PREFIX = '__voice-settings-preview__';
const PREVIEW_TEXT =
  'Merhaba, ben Sovra. Son özeti seçtiğin ses, mod ve hızla bu şekilde okuyacağım.';

const STT_PROVIDER_OPTIONS: ReadonlyArray<{ value: SttProvider; label: string }> = [
  { value: 'auto', label: 'Otomatik (Anlık Türkçe → Yerel Whisper → Bulut)' },
  { value: 'local-streaming', label: 'Anlık Türkçe Dikte (Gömülü, ~71 MB)' },
  { value: 'local', label: 'Yerel Whisper (Çok Dilli, Çevrimdışı)' },
  { value: 'openai-compatible', label: 'OpenAI Uyumlu (Groq / OpenAI / Yerel HTTP)' },
  { value: 'elevenlabs', label: 'ElevenLabs Scribe (Bulut)' },
];

const LOCAL_ENGINE_LABELS: Record<LocalSttEngine, string> = {
  'sherpa-turkish': 'Anlık Türkçe Akış (~71 MB)',
  'mlx-whisper': 'MLX Whisper (Apple Silicon)',
  'faster-whisper': 'Faster Whisper',
  whisper: 'OpenAI Whisper (Python)',
  'whisper-cli': 'whisper.cpp CLI',
};

const KNOWN_LOCAL_MODELS = [
  'mlx-community/whisper-large-v3-turbo',
  'mlx-community/whisper-small-mlx',
  'mobiuslabsgmbh/faster-whisper-large-v3-turbo',
  'Systran/faster-whisper-small',
] as const;

const STT_LANGUAGE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'tr', label: 'Türkçe' },
  { value: 'auto', label: 'Otomatik algıla' },
  { value: 'en', label: 'İngilizce' },
  { value: 'de', label: 'Almanca' },
  { value: 'fr', label: 'Fransızca' },
  { value: 'es', label: 'İspanyolca' },
  { value: 'it', label: 'İtalyanca' },
  { value: 'ru', label: 'Rusça' },
  { value: 'ar', label: 'Arapça' },
];

const TTS_MODEL_OPTIONS: ReadonlyArray<{ value: TtsModelId; label: string }> = [
  { value: 'eleven_multilingual_v2', label: 'Multilingual v2 (yüksek kalite)' },
  { value: 'eleven_flash_v2_5', label: 'Flash v2.5 (hızlı, düşük maliyet)' },
];

const TTS_PROVIDER_OPTIONS: ReadonlyArray<{ value: TtsProvider; label: string }> = [
  { value: 'auto', label: 'Otomatik (Gömülü Türkçe Ses → ElevenLabs)' },
  { value: 'local-pocket', label: 'Gömülü Yerel Türkçe Ses (Çevrimdışı)' },
  { value: 'elevenlabs', label: 'ElevenLabs (Bulut)' },
];

function resolveProviderBadge(
  effectiveProvider: EffectiveSttProvider,
  streamingStt: StreamingSttStatus | undefined,
  localStt: LocalSttStatus | undefined
): { tone: 'success' | 'info' | 'warning'; label: string } {
  if (streamingStt?.installing && effectiveProvider !== 'local-streaming') {
    return {
      tone: 'info',
      label: streamingStt.installProgress ?? 'Anlık Türkçe dikte kuruluyor…',
    };
  }
  if (effectiveProvider === 'local-streaming') {
    return {
      tone: 'success',
      label: `Hazır · Anlık Türkçe (~${streamingStt?.modelSizeMb ?? 71} MB)`,
    };
  }
  if (effectiveProvider === 'local') {
    const engineLabel = localStt?.engine ? LOCAL_ENGINE_LABELS[localStt.engine] : 'Yerel Whisper';
    return { tone: 'success', label: `Hazır · ${engineLabel}` };
  }
  if (effectiveProvider === 'openai-compatible') {
    return { tone: 'info', label: 'OpenAI Uyumlu / Groq hazır' };
  }
  if (effectiveProvider === 'elevenlabs') {
    return { tone: 'info', label: 'ElevenLabs hazır' };
  }
  return { tone: 'warning', label: 'Yapılandırılmadı' };
}

function resolveTtsProviderBadge(
  effectiveProvider: EffectiveTtsProvider,
  localTts: LocalTtsStatus | undefined
): { tone: 'success' | 'info' | 'warning'; label: string } {
  if (localTts?.installing) {
    return {
      tone: 'info',
      label: localTts.installProgress ?? 'Yerel Türkçe ses paketi kuruluyor…',
    };
  }
  if (effectiveProvider === 'local-pocket') {
    return {
      tone: 'success',
      label: `Yerel Türkçe ses hazır (${localTts?.voices.length ?? 6} ses)`,
    };
  }
  if (effectiveProvider === 'elevenlabs') {
    return { tone: 'info', label: 'ElevenLabs hazır' };
  }
  return { tone: 'warning', label: 'Ses motoru kurulu değil' };
}

async function fetchStatus(): Promise<VoiceStatus> {
  return (await getVoiceClient()).getStatus();
}

export const VoiceSettingsPage = observer(function VoiceSettingsPage() {
  const queryClient = useQueryClient();
  const spoken = getSpokenRepliesStore();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const status = useQuery({
    queryKey: STATUS_QUERY_KEY,
    queryFn: fetchStatus,
    refetchInterval: (query) =>
      query.state.data?.localTts?.installing || query.state.data?.streamingStt?.installing
        ? 3_000
        : false,
  });
  const hasApiKey = status.data?.hasApiKey ?? false;
  const hasOpenAiSttApiKey = status.data?.hasOpenAiSttApiKey ?? false;
  const streamingStt = status.data?.streamingStt;
  const localStt = status.data?.localStt;
  const effectiveSttProvider = status.data?.effectiveSttProvider ?? 'none';
  const localTts = status.data?.localTts;
  const effectiveTtsProvider = status.data?.effectiveTtsProvider ?? 'none';
  const preferences = status.data?.preferences ?? DEFAULT_VOICE_PREFERENCES;

  const activeVoiceId = preferences.localTtsVoice ?? DEFAULT_LOCAL_TTS_VOICE_ID;
  const activeEmotion: TtsEmotion = preferences.localTtsEmotion ?? DEFAULT_LOCAL_TTS_EMOTION;
  const activeRate = preferences.ttsPlaybackRate ?? 1;
  const usingPocket =
    effectiveTtsProvider !== 'elevenlabs' && preferences.ttsProvider !== 'elevenlabs';

  const voices = useQuery({
    queryKey: VOICES_QUERY_KEY,
    enabled: hasApiKey && advancedOpen,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async (): Promise<VoiceSummary[]> => {
      const result = await (await getVoiceClient()).listVoices();
      if (!result.success) throw new Error(voiceErrorMessage(result.error));
      return result.data;
    },
  });

  const savePreferences = useMutation({
    mutationFn: async (patch: Partial<VoicePreferences>) => {
      const result = await (await getVoiceClient()).setPreferences(patch);
      if (!result.success) throw new Error(voiceErrorMessage(result.error));
      return result.data;
    },
    onMutate: async (patch) => {
      await queryClient.cancelQueries({ queryKey: STATUS_QUERY_KEY });
      const previous = queryClient.getQueryData<VoiceStatus>(STATUS_QUERY_KEY);
      if (previous) {
        queryClient.setQueryData<VoiceStatus>(STATUS_QUERY_KEY, {
          ...previous,
          preferences: { ...previous.preferences, ...patch },
        });
      }
      return { previous };
    },
    onError: (error, _patch, context) => {
      if (context?.previous) queryClient.setQueryData(STATUS_QUERY_KEY, context.previous);
      toast.error('Ses tercihi kaydedilemedi', { description: error.message });
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY }),
  });

  const installLocalTtsMutation = useMutation({
    mutationFn: async () => {
      const result = await (await getVoiceClient()).installLocalTts();
      if (!result.success) throw new Error(voiceErrorMessage(result.error));
      return result.data;
    },
    onSuccess: () => {
      toast.success('Yerel Türkçe ses motoru kuruldu');
      void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
    },
    onError: (error) => {
      toast.error('Kurulum başarısız', { description: error.message });
    },
  });

  const installStreamingSttMutation = useMutation({
    mutationFn: async () => {
      const result = await (await getVoiceClient()).installStreamingStt();
      if (!result.success) throw new Error(voiceErrorMessage(result.error));
      return result.data;
    },
    onSuccess: () => {
      toast.success('Anlık Türkçe dikte motoru kuruldu');
      void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
    },
    onError: (error) => {
      toast.error('Dikte kurulumu başarısız', { description: error.message });
    },
  });

  const voiceOptions = useMemo<VoiceSummary[]>(() => {
    const list = voices.data ?? [];
    if (list.some((voice) => voice.voiceId === preferences.ttsVoiceId)) return list;
    return [
      { voiceId: preferences.ttsVoiceId, name: preferences.ttsVoiceName ?? preferences.ttsVoiceId },
      ...list,
    ];
  }, [voices.data, preferences.ttsVoiceId, preferences.ttsVoiceName]);

  const localModelOptions = useMemo<string[]>(() => {
    const combined = [...(localStt?.cachedModels ?? []), ...KNOWN_LOCAL_MODELS];
    if (preferences.localSttModel && preferences.localSttModel !== 'auto') {
      combined.push(preferences.localSttModel);
    }
    return [...new Set(combined)];
  }, [localStt?.cachedModels, preferences.localSttModel]);

  const availablePocketVoices = useMemo(() => {
    const ids = localTts?.voices?.length ? localTts.voices : POCKET_TTS_VOICES.map((v) => v.id);
    const filtered = POCKET_TTS_VOICES.filter((v) => ids.includes(v.id));
    return filtered.length > 0 ? filtered : POCKET_TTS_VOICES;
  }, [localTts?.voices]);

  const providerBadge = resolveProviderBadge(effectiveSttProvider, streamingStt, localStt);
  const ttsProviderBadge = resolveTtsProviderBadge(effectiveTtsProvider, localTts);
  const showLocalModelControls =
    preferences.sttProvider === 'auto' || preferences.sttProvider === 'local';
  const showStreamingInstallCta =
    status.isSuccess &&
    !streamingStt?.available &&
    (preferences.sttProvider === 'auto' || preferences.sttProvider === 'local-streaming');
  const showElevenLabsTtsControls =
    preferences.ttsProvider === 'elevenlabs' ||
    (preferences.ttsProvider === 'auto' && effectiveTtsProvider === 'elevenlabs');

  const shortcut = detectPlatformContext().os === 'mac' ? '⌘⇧Space' : 'Ctrl+Shift+Space';

  const isAnyPreviewPlaying = Boolean(
    spoken.playback?.conversationId.startsWith(PREVIEW_ID_PREFIX)
  );

  const playPreview = (opts?: { voiceId?: string; emotion?: TtsEmotion; rate?: number }) => {
    const chosenVoice = usingPocket ? (opts?.voiceId ?? activeVoiceId) : preferences.ttsVoiceId;
    const chosenEmotion = opts?.emotion ?? activeEmotion;
    const chosenRate = opts?.rate ?? activeRate;
    const previewKey = `${PREVIEW_ID_PREFIX}:${chosenVoice}`;

    if (spoken.playback?.conversationId === previewKey) {
      spoken.stop();
      return;
    }

    void spoken.speak(previewKey, PREVIEW_TEXT, {
      voiceId: chosenVoice,
      emotion: chosenEmotion,
      playbackRate: chosenRate,
      isPreview: true,
    });
  };

  const handleSelectRate = (rate: number) => {
    spoken.setPlaybackRate(rate);
    savePreferences.mutate({ ttsPlaybackRate: rate });
  };

  return (
    <div className="space-y-8 pb-10">
      <PageLayout.Header
        sticky
        draggable
        title="Ses"
        description="Son özetleri sesli dinleme, konuşmacı, mod, hız ve sesle yazma ayarları."
      />

      {status.data && !status.data.secureStorageAvailable && (
        <Alert.Root status="warning">
          <Alert.Title>Güvenli depolama kullanılamıyor</Alert.Title>
          <Alert.Description>
            Bu sistemde şifreli anahtar deposu yok; bulut API anahtarı kaydedilemez.
          </Alert.Description>
        </Alert.Root>
      )}

      <SettingsSection title="Sesli özet">
        <div className="space-y-5 p-4">
          {/* Üst durum ve örnek dinleme çubuğu */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="soft" tone={ttsProviderBadge.tone}>
                {ttsProviderBadge.label}
              </Badge>
              <span className="text-xs text-foreground-muted">
                {usingPocket
                  ? `${getPocketVoiceLabel(activeVoiceId)} · ${getTtsEmotionLabel(activeEmotion)} · ${formatPlaybackRate(activeRate)}`
                  : `${preferences.ttsVoiceName ?? preferences.ttsVoiceId} · ${formatPlaybackRate(activeRate)}`}
              </span>
            </div>

            <div className="flex items-center gap-2">
              {usingPocket && status.isSuccess && !localTts?.available ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={installLocalTtsMutation.isPending || Boolean(localTts?.installing)}
                  onClick={() => installLocalTtsMutation.mutate()}
                >
                  {installLocalTtsMutation.isPending || localTts?.installing ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : (
                    <Download className="size-3.5" />
                  )}
                  {installLocalTtsMutation.isPending || localTts?.installing
                    ? 'Kuruluyor…'
                    : 'Yerel Sesi Kur'}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant={isAnyPreviewPlaying ? 'secondary' : 'primary'}
                  size="sm"
                  disabled={effectiveTtsProvider === 'none' || status.isLoading}
                  onClick={() => {
                    if (isAnyPreviewPlaying) {
                      spoken.stop();
                    } else {
                      playPreview();
                    }
                  }}
                >
                  {isAnyPreviewPlaying ? (
                    spoken.playback?.status === 'loading' ? (
                      <>
                        <LoaderCircle className="size-3.5 animate-spin" />
                        Hazırlanıyor…
                      </>
                    ) : (
                      <>
                        <Square className="size-3.5" />
                        Önizlemeyi Durdur
                      </>
                    )
                  ) : (
                    <>
                      <Volume2 className="size-3.5" />
                      Örnek Dinle
                    </>
                  )}
                </Button>
              )}
            </div>
          </div>

          {usingPocket && (
            <>
              {/* Konuşacak Ses */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-medium text-foreground">Konuşacak ses</div>
                  <span className="text-[11px] text-foreground-muted">
                    Dinlemek için ses kartındaki ▶ düğmesine tıklayın
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {availablePocketVoices.map((voice) => {
                    const selected = activeVoiceId === voice.id;
                    const previewKey = `${PREVIEW_ID_PREFIX}:${voice.id}`;
                    const previewing = spoken.playback?.conversationId === previewKey;
                    return (
                      <div
                        key={voice.id}
                        className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5 transition-colors ${
                          selected
                            ? 'border-emerald-500/60 bg-emerald-500/12 text-foreground'
                            : 'border-border/70 bg-foreground/[0.02] text-foreground-muted hover:border-border hover:bg-foreground/[0.05] hover:text-foreground'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => savePreferences.mutate({ localTtsVoice: voice.id })}
                          aria-pressed={selected}
                          className="flex min-w-0 flex-1 cursor-pointer flex-col text-left"
                        >
                          <span className="truncate text-sm font-medium text-foreground">
                            {voice.name}
                          </span>
                          <span className="truncate text-[11px] text-foreground-muted">
                            {voice.description}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => playPreview({ voiceId: voice.id })}
                          disabled={effectiveTtsProvider === 'none'}
                          aria-label={`${voice.name} sesini önizle`}
                          title={`${voice.name} sesini dinle`}
                          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border/60 bg-background/40 text-foreground-muted transition-colors hover:bg-foreground/[0.1] hover:text-foreground disabled:cursor-default disabled:opacity-40"
                        >
                          {previewing ? (
                            spoken.playback?.status === 'loading' ? (
                              <LoaderCircle className="size-3.5 animate-spin text-emerald-400" />
                            ) : (
                              <Square className="size-3 text-emerald-400" />
                            )
                          ) : (
                            <Play className="size-3" />
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Konuşma Modu (Mood) */}
              <div className="space-y-2">
                <div className="text-xs font-medium text-foreground">Konuşma modu</div>
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
                  {POCKET_TTS_EMOTIONS.map((emotion) => {
                    const selected = activeEmotion === emotion.id;
                    return (
                      <button
                        key={emotion.id}
                        type="button"
                        onClick={() => savePreferences.mutate({ localTtsEmotion: emotion.id })}
                        aria-pressed={selected}
                        title={emotion.hint}
                        className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border px-2.5 py-2 text-center transition-colors ${
                          selected
                            ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-100'
                            : 'border-border/70 bg-foreground/[0.02] text-foreground-muted hover:border-border hover:bg-foreground/[0.05] hover:text-foreground'
                        }`}
                      >
                        <span className="text-xs font-medium">{emotion.label}</span>
                        <span className="mt-0.5 text-[10px] opacity-75">
                          {emotion.hint.split(' ')[0]}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          {/* Okuma Hızı (0.9x – 2x) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-xs font-medium text-foreground">Okuma hızı</div>
              <span className="text-[11px] text-foreground-muted tabular-nums">
                Seçili: {formatPlaybackRate(activeRate)}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Okuma hızı">
              {TTS_PLAYBACK_RATES.map((rate) => {
                const selected = Math.abs(activeRate - rate) < 0.02;
                return (
                  <button
                    key={rate}
                    type="button"
                    onClick={() => handleSelectRate(rate)}
                    aria-pressed={selected}
                    className={`min-w-[54px] cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-medium tabular-nums transition-colors ${
                      selected
                        ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-100'
                        : 'border-border/70 bg-foreground/[0.02] text-foreground-muted hover:border-border hover:bg-foreground/[0.05] hover:text-foreground'
                    }`}
                  >
                    {formatPlaybackRate(rate)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <SettingsRow
          label="Yeni özet bitince otomatik seslendir"
          description="Açıkken yanıt tamamlandığında son özet kendiliğinden okunur; kapalıyken sohbetten tek tıkla dinlersiniz."
          control={
            <Switch
              aria-label="Yeni özet bitince otomatik seslendir"
              checked={preferences.autoSpeakReplies ?? false}
              disabled={status.isLoading}
              onCheckedChange={(checked) => savePreferences.mutate({ autoSpeakReplies: checked })}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="Sesle yazma (Dikte)">
        <SettingsRow
          label="Durum ve kısayol"
          description="Türkçe konuşurken kelimeler sohbet kutusuna anlık akar. Başlatmak için kısayolu veya mikrofon düğmesini kullanın."
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Badge variant="soft" tone={providerBadge.tone}>
                {providerBadge.label}
              </Badge>
              {showStreamingInstallCta && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={
                    installStreamingSttMutation.isPending || Boolean(streamingStt?.installing)
                  }
                  onClick={() => installStreamingSttMutation.mutate()}
                >
                  {installStreamingSttMutation.isPending || streamingStt?.installing ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : (
                    <Download className="size-3.5" />
                  )}
                  {installStreamingSttMutation.isPending || streamingStt?.installing
                    ? 'Kuruluyor…'
                    : 'Anlık Dikteyi Kur'}
                </Button>
              )}
              <span className="text-xs text-foreground-muted">{shortcut}</span>
            </div>
          }
        />
        <SettingsRow
          label="Konuşma dili"
          description="Dikte edilen konuşmanın dili."
          control={
            <Select.Root
              value={preferences.sttLanguage}
              onValueChange={(value) => savePreferences.mutate({ sttLanguage: String(value) })}
              disabled={status.isLoading}
            >
              <Select.Trigger className="w-[183px] shrink-0">
                <Select.Value>
                  {STT_LANGUAGE_OPTIONS.find((option) => option.value === preferences.sttLanguage)
                    ?.label ?? preferences.sttLanguage}
                </Select.Value>
              </Select.Trigger>
              <Select.Content align="end">
                {STT_LANGUAGE_OPTIONS.map((option) => (
                  <Select.Item key={option.value} value={option.value}>
                    {option.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          }
        />
        <SettingsRow
          label="Dikte bitince otomatik gönder"
          description="Kayıt yazıya çevrildiği anda mesajı bekletmeden gönderir."
          control={
            <Switch
              aria-label="Dikte bitince otomatik gönder"
              checked={preferences.autoSendAfterDictation ?? false}
              disabled={status.isLoading}
              onCheckedChange={(checked) =>
                savePreferences.mutate({ autoSendAfterDictation: checked })
              }
            />
          }
        />
        <SettingsRow
          label="Dolgu kelimelerini temizle"
          description="Konuşma tereddütlerini ('ııı', 'eee', 'yani,' gibi) otomatik temizler."
          control={
            <Switch
              aria-label="Dolgu kelimelerini temizle"
              checked={preferences.removeFillerWords ?? true}
              disabled={status.isLoading}
              onCheckedChange={(checked) => savePreferences.mutate({ removeFillerWords: checked })}
            />
          }
        />
        <SettingsRow
          label="Özel teknik sözlük"
          description="Sık kullandığınız özel terimleri virgülle yazın (ör. Sovra, Supabase, TypeScript)."
          control={
            <Input
              defaultValue={(preferences.customWords ?? []).join(', ')}
              key={(preferences.customWords ?? []).join(',')}
              placeholder="Sovra, Supabase, TypeScript…"
              className="w-[260px]"
              disabled={status.isLoading}
              onBlur={(e) => {
                const parsed = e.target.value
                  .split(/[,\n]+/)
                  .map((w) => w.trim())
                  .filter(Boolean)
                  .slice(0, 200);
                savePreferences.mutate({ customWords: parsed });
              }}
            />
          }
        />
        <MicrophonePriorityRow
          preferredIds={preferences.preferredMicrophoneIds ?? []}
          disabled={status.isLoading}
          onChange={(ids) => savePreferences.mutate({ preferredMicrophoneIds: ids })}
        />
      </SettingsSection>

      {/* Gelişmiş ayarlar ve bulut sağlayıcıları varsayılan kapalı tutulur */}
      <div className="space-y-4">
        <button
          type="button"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          aria-expanded={advancedOpen}
          className="flex w-full cursor-pointer items-center justify-between rounded-lg border border-border/70 bg-foreground/[0.02] px-4 py-3 text-left transition-colors hover:bg-foreground/[0.05]"
        >
          <div>
            <div className="text-sm font-medium text-foreground">
              Gelişmiş ayarlar ve bulut sağlayıcıları
            </div>
            <div className="text-xs text-foreground-muted">
              Motor seçimi, yerel motor testleri, Groq / OpenAI ve ElevenLabs anahtarları
            </div>
          </div>
          {advancedOpen ? (
            <ChevronDown className="size-4 text-foreground-muted" aria-hidden />
          ) : (
            <ChevronRight className="size-4 text-foreground-muted" aria-hidden />
          )}
        </button>

        {advancedOpen && (
          <div className="space-y-6">
            <SettingsSection title="Sesli okuma motoru (Gelişmiş)">
              <LocalTtsStatusRow
                badge={ttsProviderBadge}
                localTts={localTts}
                loading={status.isLoading}
                onRefresh={() => void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY })}
              />
              <SettingsRow
                label="Sesli okuma motoru"
                description="Otomatik modda gömülü yerel Türkçe ses motoru önceliklidir."
                control={
                  <Select.Root
                    value={preferences.ttsProvider ?? 'auto'}
                    onValueChange={(value) =>
                      savePreferences.mutate({ ttsProvider: String(value) as TtsProvider })
                    }
                    disabled={status.isLoading}
                  >
                    <Select.Trigger className="w-[260px] shrink-0">
                      <Select.Value>
                        {TTS_PROVIDER_OPTIONS.find(
                          (option) => option.value === (preferences.ttsProvider ?? 'auto')
                        )?.label ?? preferences.ttsProvider}
                      </Select.Value>
                    </Select.Trigger>
                    <Select.Content align="end">
                      {TTS_PROVIDER_OPTIONS.map((option) => (
                        <Select.Item key={option.value} value={option.value}>
                          {option.label}
                        </Select.Item>
                      ))}
                    </Select.Content>
                  </Select.Root>
                }
              />

              {showElevenLabsTtsControls && (
                <>
                  <SettingsRow
                    label="ElevenLabs sesi"
                    description={
                      voices.error
                        ? voices.error.message
                        : 'ElevenLabs seçiliyken yanıtlar bu sesle okunur.'
                    }
                    control={
                      <div className="flex items-center gap-1">
                        <Select.Root
                          value={preferences.ttsVoiceId}
                          onValueChange={(value) => {
                            const voice = voiceOptions.find((option) => option.voiceId === value);
                            savePreferences.mutate({
                              ttsVoiceId: String(value),
                              ttsVoiceName: voice?.name,
                            });
                          }}
                          disabled={status.isLoading}
                        >
                          <Select.Trigger className="w-[183px] shrink-0">
                            <Select.Value>
                              {voiceOptions.find(
                                (voice) => voice.voiceId === preferences.ttsVoiceId
                              )?.name ?? preferences.ttsVoiceId}
                            </Select.Value>
                          </Select.Trigger>
                          <Select.Content align="end" className="max-h-80">
                            {voiceOptions.map((voice) => (
                              <Select.Item
                                key={voice.voiceId}
                                value={voice.voiceId}
                                title={voice.description}
                              >
                                <span className="truncate">{voice.name}</span>
                              </Select.Item>
                            ))}
                          </Select.Content>
                        </Select.Root>
                        <Button
                          variant="ghost"
                          size="xs"
                          icon
                          aria-label="Ses listesini yenile"
                          disabled={!hasApiKey || voices.isFetching}
                          onClick={() => void voices.refetch()}
                        >
                          {voices.isFetching ? (
                            <LoaderCircle className="animate-spin" />
                          ) : (
                            <RefreshCw />
                          )}
                        </Button>
                      </div>
                    }
                  />
                  <SettingsRow
                    label="ElevenLabs modeli"
                    description="Flash daha hızlıdır; Multilingual daha doğal okur."
                    control={
                      <Select.Root
                        value={preferences.ttsModelId}
                        onValueChange={(value) =>
                          savePreferences.mutate({ ttsModelId: value as TtsModelId })
                        }
                        disabled={status.isLoading}
                      >
                        <Select.Trigger className="w-[183px] shrink-0">
                          <Select.Value>
                            {TTS_MODEL_OPTIONS.find(
                              (option) => option.value === preferences.ttsModelId
                            )?.label ?? preferences.ttsModelId}
                          </Select.Value>
                        </Select.Trigger>
                        <Select.Content align="end">
                          {TTS_MODEL_OPTIONS.map((option) => (
                            <Select.Item key={option.value} value={option.value}>
                              {option.label}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                    }
                  />
                </>
              )}
            </SettingsSection>

            <SettingsSection title="Dikte motoru (Gelişmiş)">
              <LocalEngineStatusRow
                badge={providerBadge}
                effectiveProvider={effectiveSttProvider}
                streamingStt={streamingStt}
                localStt={localStt}
                loading={status.isLoading}
                onRefresh={() => void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY })}
              />
              <SettingsRow
                label="Dikte motoru"
                description="Otomatik kipte Türkçe için hafif anlık akış motoru (~71 MB), diğer dillerde yerel Whisper veya bulut seçilir."
                control={
                  <Select.Root
                    value={preferences.sttProvider}
                    onValueChange={(value) =>
                      savePreferences.mutate({ sttProvider: String(value) as SttProvider })
                    }
                    disabled={status.isLoading}
                  >
                    <Select.Trigger className="w-[260px] shrink-0">
                      <Select.Value>
                        {STT_PROVIDER_OPTIONS.find(
                          (option) => option.value === preferences.sttProvider
                        )?.label ?? preferences.sttProvider}
                      </Select.Value>
                    </Select.Trigger>
                    <Select.Content align="end">
                      {STT_PROVIDER_OPTIONS.map((option) => (
                        <Select.Item key={option.value} value={option.value}>
                          {option.label}
                        </Select.Item>
                      ))}
                    </Select.Content>
                  </Select.Root>
                }
              />
              {showLocalModelControls && (
                <>
                  <SettingsRow
                    label="Yerel Whisper modeli"
                    description={
                      localStt?.cachedModels.length
                        ? `Önbellekte ${localStt.cachedModels.length} model hazır.`
                        : 'Önerilen yerel Whisper modeli.'
                    }
                    control={
                      <Select.Root
                        value={preferences.localSttModel}
                        onValueChange={(value) =>
                          savePreferences.mutate({ localSttModel: String(value) })
                        }
                        disabled={status.isLoading}
                      >
                        <Select.Trigger className="w-[260px] shrink-0">
                          <Select.Value>
                            {preferences.localSttModel === 'auto'
                              ? `Önerilen (${localStt?.recommendedModel ?? 'otomatik'})`
                              : preferences.localSttModel}
                          </Select.Value>
                        </Select.Trigger>
                        <Select.Content align="end">
                          <Select.Item value="auto">
                            Önerilen ({localStt?.recommendedModel ?? 'otomatik'})
                          </Select.Item>
                          {localModelOptions.map((modelId) => (
                            <Select.Item key={modelId} value={modelId}>
                              {modelId}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                    }
                  />
                  <CustomPythonPathRow
                    savedPath={preferences.localSttPythonPath ?? ''}
                    disabled={status.isLoading || savePreferences.isPending}
                    onSave={(nextPath) => savePreferences.mutate({ localSttPythonPath: nextPath })}
                  />
                </>
              )}
            </SettingsSection>

            <SettingsSection title="OpenAI Uyumlu / Groq Whisper">
              <OpenAiSttEndpointRow
                baseUrl={preferences.openAiSttBaseUrl ?? DEFAULT_OPENAI_STT_BASE_URL}
                model={preferences.openAiSttModel ?? DEFAULT_OPENAI_STT_MODEL}
                disabled={status.isLoading || savePreferences.isPending}
                onSave={(patch) => savePreferences.mutate(patch)}
              />
              <EncryptedApiKeyRow
                label="API anahtarı"
                ariaLabel="OpenAI Uyumlu / Groq STT API anahtarı"
                placeholder="gsk_… veya sk-…"
                descriptionPrefix="Groq veya OpenAI anahtarı güvenli depoda şifrelenir."
                externalUrl={GROQ_API_KEYS_URL}
                externalLinkLabel="Groq anahtarı al"
                savedToast="OpenAI uyumlu STT API anahtarı şifreli olarak kaydedildi"
                removedToast="OpenAI uyumlu STT API anahtarı kaldırıldı"
                hasApiKey={hasOpenAiSttApiKey}
                loading={status.isLoading}
                onSaveKey={async (apiKey) =>
                  (await getVoiceClient()).setOpenAiSttApiKey({ apiKey })
                }
                onClearKey={async () => (await getVoiceClient()).clearOpenAiSttApiKey()}
                onChanged={() => void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY })}
              />
            </SettingsSection>

            <SettingsSection title="ElevenLabs (İsteğe Bağlı Bulut)">
              <EncryptedApiKeyRow
                label="API anahtarı"
                ariaLabel="ElevenLabs API anahtarı"
                placeholder="sk_…"
                descriptionPrefix="Anahtar işletim sisteminin güvenli deposunda şifrelenir."
                externalUrl={API_KEYS_URL}
                externalLinkLabel="Anahtar al"
                savedToast="ElevenLabs API anahtarı şifreli olarak kaydedildi"
                removedToast="ElevenLabs API anahtarı kaldırıldı"
                hasApiKey={hasApiKey}
                loading={status.isLoading}
                onSaveKey={async (apiKey) => (await getVoiceClient()).setApiKey({ apiKey })}
                onClearKey={async () => (await getVoiceClient()).clearApiKey()}
                onChanged={() => {
                  void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
                  void queryClient.invalidateQueries({ queryKey: VOICES_QUERY_KEY });
                }}
              />
              <TestConnectionRow hasApiKey={hasApiKey} />
            </SettingsSection>
          </div>
        )}
      </div>
    </div>
  );
});

function LocalTtsStatusRow({
  badge,
  localTts,
  loading,
  onRefresh,
}: {
  badge: { tone: 'success' | 'info' | 'warning'; label: string };
  localTts: LocalTtsStatus | undefined;
  loading: boolean;
  onRefresh: () => void;
}) {
  const [testing, setTesting] = useState(false);
  const [installing, setInstalling] = useState(false);

  const testLocalTts = async () => {
    setTesting(true);
    try {
      const result = await (await getVoiceClient()).testLocalTts();
      if (result.success) {
        toast.success('Gömülü Türkçe ses motoru hazır', {
          description: `${getPocketVoiceLabel(result.data.voice)} · ${getTtsEmotionLabel(result.data.emotion)} (${result.data.latencyMs} ms)`,
        });
      } else {
        toast.error('Yerel ses testi başarısız', {
          description: voiceErrorMessage(result.error),
        });
      }
      onRefresh();
    } finally {
      setTesting(false);
    }
  };

  const installLocalTts = async () => {
    setInstalling(true);
    try {
      const result = await (await getVoiceClient()).installLocalTts();
      if (result.success) {
        toast.success('Yerel Türkçe ses motoru kuruldu');
      } else {
        toast.error('Kurulum başarısız', { description: voiceErrorMessage(result.error) });
      }
      onRefresh();
    } finally {
      setInstalling(false);
    }
  };

  const detail = localTts
    ? localTts.available
      ? `Yerel çevrimdışı Türkçe motor · ${localTts.voices.length} ses, ${localTts.emotions.length} mod`
      : (localTts.reason ?? 'Gömülü yerel Türkçe ses motoru henüz kurulmamış.')
    : 'Yerel seslendirme motoru taranıyor…';

  return (
    <SettingsRow
      label="Etkin sesli okuma motoru"
      description={
        <span className="flex flex-col gap-1">
          <span>
            <Badge variant="soft" tone={badge.tone}>
              {badge.label}
            </Badge>
          </span>
          <span>{detail}</span>
        </span>
      }
      control={
        <div className="flex items-center gap-1">
          {localTts?.available ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={loading || testing}
              onClick={() => void testLocalTts()}
            >
              {testing && <LoaderCircle className="animate-spin" />}
              Yerel Sesi Test Et
            </Button>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              disabled={loading || installing}
              onClick={() => void installLocalTts()}
            >
              {installing && <LoaderCircle className="animate-spin" />}
              {installing ? 'Kuruluyor…' : 'Yerel Motoru Kur'}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            icon
            aria-label="Yerel ses motorunu yeniden tara"
            title="Yerel ses motorunu yeniden tara"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw className={loading ? 'animate-spin' : undefined} />
          </Button>
        </div>
      }
    />
  );
}

function LocalEngineStatusRow({
  badge,
  effectiveProvider,
  streamingStt,
  localStt,
  loading,
  onRefresh,
}: {
  badge: { tone: 'success' | 'info' | 'warning'; label: string };
  effectiveProvider: EffectiveSttProvider;
  streamingStt: StreamingSttStatus | undefined;
  localStt: LocalSttStatus | undefined;
  loading: boolean;
  onRefresh: () => void;
}) {
  const [testing, setTesting] = useState(false);
  const [installing, setInstalling] = useState(false);

  const usingStreaming =
    effectiveProvider === 'local-streaming' ||
    (effectiveProvider !== 'local' && Boolean(streamingStt));

  const testLocal = async () => {
    setTesting(true);
    try {
      const client = await getVoiceClient();
      if (effectiveProvider === 'local-streaming' || (usingStreaming && streamingStt?.available)) {
        const result = await client.testStreamingStt();
        if (result.success) {
          toast.success('Anlık Türkçe dikte motoru hazır', {
            description: `${result.data.model} (${result.data.latencyMs} ms)`,
          });
        } else {
          toast.error('Anlık dikte testi başarısız', {
            description: voiceErrorMessage(result.error),
          });
        }
      } else {
        const result = await client.testLocalStt();
        if (result.success) {
          const engineName = LOCAL_ENGINE_LABELS[result.data.engine] ?? result.data.engine;
          toast.success('Yerel Whisper motoru hazır', {
            description: `${engineName} · ${result.data.model} (${result.data.latencyMs} ms)`,
          });
        } else {
          toast.error('Yerel motor testi başarısız', {
            description: voiceErrorMessage(result.error),
          });
        }
      }
      onRefresh();
    } finally {
      setTesting(false);
    }
  };

  const installStreaming = async () => {
    setInstalling(true);
    try {
      const result = await (await getVoiceClient()).installStreamingStt();
      if (result.success) {
        toast.success('Anlık Türkçe dikte motoru kuruldu');
      } else {
        toast.error('Kurulum başarısız', { description: voiceErrorMessage(result.error) });
      }
      onRefresh();
    } finally {
      setInstalling(false);
    }
  };

  const detail =
    effectiveProvider === 'local-streaming' && streamingStt?.available
      ? `Gömülü çevrimdışı anlık Türkçe motor (~${streamingStt.modelSizeMb} MB) · sıfır ffmpeg`
      : localStt
        ? localStt.available
          ? `Python: ${localStt.pythonPath ?? 'sistem'} · ffmpeg ${localStt.ffmpegAvailable ? 'hazır' : 'eksik'}`
          : (streamingStt?.reason ?? localStt.reason ?? 'Yerel dikte motoru henüz kurulmamış.')
        : 'Yerel dikte motoru taranıyor…';

  const canTest =
    (effectiveProvider === 'local-streaming' && Boolean(streamingStt?.available)) ||
    Boolean(localStt?.available) ||
    Boolean(streamingStt?.available);

  return (
    <SettingsRow
      label="Etkin dikte motoru"
      description={
        <span className="flex flex-col gap-1">
          <span>
            <Badge variant="soft" tone={badge.tone}>
              {badge.label}
            </Badge>
          </span>
          <span>{detail}</span>
        </span>
      }
      control={
        <div className="flex items-center gap-1">
          {!streamingStt?.available ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={loading || installing || Boolean(streamingStt?.installing)}
              onClick={() => void installStreaming()}
            >
              {(installing || streamingStt?.installing) && (
                <LoaderCircle className="animate-spin" />
              )}
              {installing || streamingStt?.installing ? 'Kuruluyor…' : 'Anlık Dikteyi Kur'}
            </Button>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              disabled={loading || testing || !canTest}
              onClick={() => void testLocal()}
            >
              {testing && <LoaderCircle className="animate-spin" />}
              Motoru Test Et
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            icon
            aria-label="Yerel motoru yeniden tara"
            title="Yerel motoru yeniden tara"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw className={loading ? 'animate-spin' : undefined} />
          </Button>
        </div>
      }
    />
  );
}

function CustomPythonPathRow({
  savedPath,
  disabled,
  onSave,
}: {
  savedPath: string;
  disabled: boolean;
  onSave: (nextPath: string) => void;
}) {
  const [draft, setDraft] = useState(savedPath);

  useEffect(() => {
    setDraft(savedPath);
  }, [savedPath]);

  const dirty = draft.trim() !== savedPath.trim();

  return (
    <SettingsRow
      label="Özel Python yolu (isteğe bağlı)"
      description="Boş bırakıldığında mlx-whisper veya faster-whisper yüklü ortam otomatik bulunur."
      control={
        <form
          className="flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            onSave(draft.trim());
          }}
        >
          <Input
            type="text"
            autoComplete="off"
            spellCheck={false}
            aria-label="Özel Python yolu"
            placeholder="Otomatik (~/.venvs/…)"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            disabled={disabled}
            className="w-[210px]"
          />
          <Button type="submit" variant="secondary" size="sm" disabled={disabled || !dirty}>
            Kaydet
          </Button>
          {savedPath && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={() => {
                setDraft('');
                onSave('');
              }}
            >
              Sıfırla
            </Button>
          )}
        </form>
      }
    />
  );
}

function OpenAiSttEndpointRow({
  baseUrl,
  model,
  disabled,
  onSave,
}: {
  baseUrl: string;
  model: string;
  disabled: boolean;
  onSave: (patch: Partial<VoicePreferences>) => void;
}) {
  const [draftUrl, setDraftUrl] = useState(baseUrl);
  const [draftModel, setDraftModel] = useState(model);

  useEffect(() => {
    setDraftUrl(baseUrl);
  }, [baseUrl]);

  useEffect(() => {
    setDraftModel(model);
  }, [model]);

  const dirty = draftUrl.trim() !== baseUrl.trim() || draftModel.trim() !== model.trim();

  const applyPreset = (presetUrl: string, presetModel: string) => {
    setDraftUrl(presetUrl);
    setDraftModel(presetModel);
    onSave({ openAiSttBaseUrl: presetUrl, openAiSttModel: presetModel });
  };

  return (
    <SettingsRow
      label="Sunucu adresi ve model"
      description={
        <span className="flex flex-col gap-1.5">
          <span>Groq Whisper, OpenAI veya yerel HTTP uç noktası.</span>
          <span className="flex flex-wrap gap-1">
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={disabled}
              onClick={() => applyPreset(DEFAULT_OPENAI_STT_BASE_URL, DEFAULT_OPENAI_STT_MODEL)}
            >
              Groq Whisper
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={disabled}
              onClick={() => applyPreset('https://api.openai.com/v1', 'gpt-4o-mini-transcribe')}
            >
              OpenAI
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={disabled}
              onClick={() => applyPreset('http://127.0.0.1:8080/v1', 'whisper-1')}
            >
              Yerel HTTP
            </Button>
          </span>
        </span>
      }
      control={
        <form
          className="flex flex-wrap items-center justify-end gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            onSave({
              openAiSttBaseUrl: draftUrl.trim() || DEFAULT_OPENAI_STT_BASE_URL,
              openAiSttModel: draftModel.trim() || DEFAULT_OPENAI_STT_MODEL,
            });
          }}
        >
          <Input
            type="url"
            autoComplete="off"
            spellCheck={false}
            aria-label="OpenAI Uyumlu STT Base URL"
            placeholder={DEFAULT_OPENAI_STT_BASE_URL}
            value={draftUrl}
            onChange={(event) => setDraftUrl(event.target.value)}
            disabled={disabled}
            className="w-[190px]"
          />
          <Input
            type="text"
            autoComplete="off"
            spellCheck={false}
            aria-label="OpenAI Uyumlu STT Modeli"
            placeholder={DEFAULT_OPENAI_STT_MODEL}
            value={draftModel}
            onChange={(event) => setDraftModel(event.target.value)}
            disabled={disabled}
            className="w-[140px]"
          />
          <Button type="submit" variant="secondary" size="sm" disabled={disabled || !dirty}>
            Kaydet
          </Button>
        </form>
      }
    />
  );
}

function EncryptedApiKeyRow({
  label,
  ariaLabel,
  placeholder,
  descriptionPrefix,
  externalUrl,
  externalLinkLabel,
  savedToast,
  removedToast,
  hasApiKey,
  loading,
  onSaveKey,
  onClearKey,
  onChanged,
}: {
  label: string;
  ariaLabel: string;
  placeholder: string;
  descriptionPrefix: string;
  externalUrl: string;
  externalLinkLabel: string;
  savedToast: string;
  removedToast: string;
  hasApiKey: boolean;
  loading: boolean;
  onSaveKey: (apiKey: string) => Promise<Result<void, VoiceError>>;
  onClearKey: () => Promise<Result<void, VoiceError>>;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const showInput = !hasApiKey || editing;

  const save = async () => {
    if (!draft.trim()) return;
    setBusy(true);
    try {
      const result = await onSaveKey(draft);
      if (!result.success) {
        toast.error('API anahtarı kaydedilemedi', { description: voiceErrorMessage(result.error) });
        return;
      }
      setDraft('');
      setEditing(false);
      toast.success(savedToast);
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      const result = await onClearKey();
      if (!result.success) {
        toast.error('API anahtarı silinemedi', { description: voiceErrorMessage(result.error) });
        return;
      }
      toast(removedToast);
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsRow
      label={label}
      description={
        <span>
          {descriptionPrefix}{' '}
          <button
            type="button"
            className="inline-flex items-center gap-0.5 underline underline-offset-2"
            onClick={() => void openExternal(externalUrl)}
          >
            {externalLinkLabel} <ExternalLink className="size-3" aria-hidden />
          </button>
        </span>
      }
      control={
        showInput ? (
          <form
            className="flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <Input
              type="password"
              autoComplete="off"
              spellCheck={false}
              aria-label={ariaLabel}
              placeholder={placeholder}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              disabled={busy || loading}
              className="w-[183px]"
            />
            <Button type="submit" variant="primary" size="sm" disabled={busy || !draft.trim()}>
              Kaydet
            </Button>
            {editing && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setEditing(false);
                  setDraft('');
                }}
              >
                Vazgeç
              </Button>
            )}
          </form>
        ) : (
          <div className="flex items-center gap-2">
            <span className="font-mono text-sm text-foreground-muted" aria-label="Anahtar kayıtlı">
              ••••••••••••
            </span>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setEditing(true)}>
              Değiştir
            </Button>
            <Button
              variant="ghost"
              tone="destructive"
              size="sm"
              disabled={busy}
              onClick={() => void remove()}
            >
              Kaldır
            </Button>
          </div>
        )
      }
    />
  );
}

function TestConnectionRow({ hasApiKey }: { hasApiKey: boolean }) {
  const [testing, setTesting] = useState(false);
  const test = async () => {
    setTesting(true);
    try {
      const result = await (await getVoiceClient()).testConnection();
      if (result.success) {
        toast.success('ElevenLabs bağlantısı çalışıyor', {
          description: `${result.data.voiceCount} ses bulundu.`,
        });
      } else {
        toast.error('ElevenLabs bağlantısı başarısız', {
          description: voiceErrorMessage(result.error),
        });
      }
    } finally {
      setTesting(false);
    }
  };
  return (
    <SettingsRow
      label="Bağlantıyı test et"
      description="Kayıtlı anahtarla ElevenLabs'a bağlanıp ses listesini çeker."
      control={
        <Button
          variant="secondary"
          size="sm"
          disabled={!hasApiKey || testing}
          onClick={() => void test()}
        >
          {testing && <LoaderCircle className="animate-spin" />}
          Test et
        </Button>
      }
    />
  );
}

function MicrophonePriorityRow({
  preferredIds,
  disabled,
  onChange,
}: {
  preferredIds: string[];
  disabled?: boolean;
  onChange: (ids: string[]) => void;
}) {
  const [devices, setDevices] = useState<Array<{ deviceId: string; label: string }>>([]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
    let cancelled = false;
    const load = () => {
      void navigator.mediaDevices
        .enumerateDevices()
        .then((all) => {
          if (cancelled) return;
          const inputs = all
            .filter((d) => d.kind === 'audioinput' && d.deviceId)
            .map((d, idx) => ({
              deviceId: d.deviceId,
              label: d.label?.trim() || `Mikrofon ${idx + 1}`,
            }));
          setDevices(inputs);
        })
        .catch(() => undefined);
    };
    load();
    navigator.mediaDevices.addEventListener?.('devicechange', load);
    return () => {
      cancelled = true;
      navigator.mediaDevices.removeEventListener?.('devicechange', load);
    };
  }, []);

  const ordered = useMemo(() => {
    const byId = new Map(devices.map((d) => [d.deviceId, d]));
    const list: Array<{ deviceId: string; label: string }> = [];
    for (const id of preferredIds) {
      const found = byId.get(id);
      if (found) list.push(found);
    }
    for (const d of devices) {
      if (!preferredIds.includes(d.deviceId)) list.push(d);
    }
    return list;
  }, [devices, preferredIds]);

  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= ordered.length) return;
    const next = [...ordered];
    const [item] = next.splice(index, 1);
    if (!item) return;
    next.splice(target, 0, item);
    onChange(next.map((d) => d.deviceId));
  };

  if (ordered.length === 0) {
    return (
      <SettingsRow
        label="Mikrofon önceliği"
        description="Mikrofon izni verildikten sonra cihazlar burada sıralanır."
        control={<span className="text-xs text-foreground-muted">Cihaz listelenmedi</span>}
      />
    );
  }

  return (
    <SettingsRow
      label="Mikrofon önceliği"
      description="En üstteki bağlı mikrofon otomatik seçilir."
      control={
        <div className="flex w-[260px] flex-col gap-1">
          {ordered.map((device, idx) => (
            <div
              key={device.deviceId}
              className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-foreground/[0.02] px-2.5 py-1 text-xs"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <Mic className="size-3 shrink-0 text-foreground-muted" aria-hidden />
                <span className="truncate" title={device.label}>
                  {device.label}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  icon
                  aria-label="Yukarı taşı"
                  disabled={disabled || idx === 0}
                  onClick={() => move(idx, -1)}
                >
                  <ArrowUp className="size-3" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  icon
                  aria-label="Aşağı taşı"
                  disabled={disabled || idx === ordered.length - 1}
                  onClick={() => move(idx, 1)}
                >
                  <ArrowDown className="size-3" />
                </Button>
              </span>
            </div>
          ))}
        </div>
      }
    />
  );
}
