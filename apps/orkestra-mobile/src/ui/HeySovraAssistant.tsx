import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cancelHeySovraNativeInAppListen,
  clearHeySovraHistory,
  createReplyAudioPlayer,
  describeHeySovraNativeState,
  EMPTY_HEY_SOVRA_STATE,
  fetchHeySovraState,
  isHeySovraNativeAvailable,
  isHeySovraNativeInAppListenAvailable,
  readHeySovraNativeStatus,
  sendHeySovraMessage,
  sendHeySovraVoiceClip,
  setHeySovraNativeEnabled,
  startHeySovraNativeInAppListen,
  startInAppVoiceRecording,
  stopHeySovraNativeInAppListen,
  subscribeHeySovraEvents,
  subscribeHeySovraNativeEvents,
  subscribeHeySovraNativeInAppEvents,
  subscribeHeySovraOpenIntents,
  syncHeySovraNativeHosts,
  updateHeySovraSettings,
  type HeySovraConnection,
  type HeySovraNativeStatus,
  type HeySovraState,
  type InAppVoiceRecorder,
  type ReplyAudioPlayer,
} from '@/core/hey-sovra';
import { triggerHaptic } from '@/core/native-bridge';
import type { PairingRecord } from '@/core/pairing-store';
import { describeCallError } from '@/core/wire-client';
import {
  ArrowUpIcon,
  MicIcon,
  RotateCcwIcon,
  SquareStopIcon,
  VolumeIcon,
  XIcon,
} from './icons';
import { pushOverlayBack } from './overlay-back';

type HeySovraAssistantProps = {
  connection: HeySovraConnection;
  hosts: readonly PairingRecord[];
  connected: boolean;
  inChat: boolean;
  onOpenConversation: (conversationId: string, projectId?: string) => void;
};

function HeySovraGlyph() {
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 4v16" />
      <path d="M8 8v8" />
      <path d="M16 8v8" />
      <path d="M4.5 10.5v3" />
      <path d="M19.5 10.5v3" />
    </svg>
  );
}

export function HeySovraOrb(props: {
  inChat: boolean;
  listening: boolean;
  thinking: boolean;
  speaking: boolean;
  wakeArmed: boolean;
  offline: boolean;
  onOpen: () => void;
}) {
  const classes = [
    'hey-sovra-orb',
    props.inChat ? 'is-in-chat' : '',
    props.listening ? 'is-listening' : '',
    props.thinking ? 'is-thinking' : '',
    props.speaking ? 'is-speaking' : '',
    props.offline ? 'is-offline' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type="button"
      className={classes}
      aria-label="Hey Sovra sesli asistanı aç"
      onClick={() => {
        triggerHaptic('light');
        props.onOpen();
      }}
    >
      <span className="hey-sovra-orb-glyph">
        <HeySovraGlyph />
      </span>
      {props.wakeArmed ? <span className="hey-sovra-orb-dot" aria-hidden="true" /> : null}
    </button>
  );
}

export function HeySovraAssistant(props: HeySovraAssistantProps) {
  const { connection, hosts, connected, inChat, onOpenConversation } = props;
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<HeySovraState>(EMPTY_HEY_SOVRA_STATE);
  const [nativeStatus, setNativeStatus] = useState<HeySovraNativeStatus>(() =>
    readHeySovraNativeStatus()
  );
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<InAppVoiceRecorder | null>(null);
  const playerRef = useRef<ReplyAudioPlayer | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const lastPlayedIdRef = useRef<string | null>(null);
  const pendingAudioFallbackRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    messageId: string;
    fallbackText: string;
  } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const recordingRef = useRef(recording);
  recordingRef.current = recording;
  const autoSpeakRef = useRef(state.settings.autoSpeakReplies);
  autoSpeakRef.current = state.settings.autoSpeakReplies;
  const onOpenConversationRef = useRef(onOpenConversation);
  onOpenConversationRef.current = onOpenConversation;

  const clearPendingAudioFallback = useCallback(() => {
    const pending = pendingAudioFallbackRef.current;
    if (pending) {
      clearTimeout(pending.timer);
      pendingAudioFallbackRef.current = null;
    }
  }, []);

  const playReplyAudioOnce = useCallback(
    (
      messageId: string | undefined,
      options: { audioBase64?: string; audioMimeType?: string; fallbackText?: string }
    ) => {
      if (!autoSpeakRef.current) return;
      if (messageId && lastPlayedIdRef.current === messageId) return;
      if (options.audioBase64) {
        clearPendingAudioFallback();
        if (messageId) lastPlayedIdRef.current = messageId;
        playerRef.current?.play({
          audioBase64: options.audioBase64,
          audioMimeType: options.audioMimeType,
          fallbackText: options.fallbackText,
        });
        return;
      }
      const fallbackText = options.fallbackText?.trim();
      if (!fallbackText) return;
      // Metin hemen geldiğinde masaüstü ~0.4 sn içinde `type: 'audio'` olayıyla ses yollayacak;
      // hemen yerel TTS'e düşmek yerine kısa bir bekleme penceresiyle gerçek sesi bekle.
      clearPendingAudioFallback();
      const targetId = messageId || `fallback_${Date.now()}`;
      const timer = setTimeout(() => {
        pendingAudioFallbackRef.current = null;
        if (!autoSpeakRef.current || !openRef.current) return;
        if (lastPlayedIdRef.current === targetId) return;
        lastPlayedIdRef.current = targetId;
        playerRef.current?.play({ fallbackText });
      }, 2_500);
      pendingAudioFallbackRef.current = { timer, messageId: targetId, fallbackText };
    },
    [clearPendingAudioFallback]
  );

  useEffect(() => {
    const player = createReplyAudioPlayer(setSpeaking);
    playerRef.current = player;
    return () => {
      clearPendingAudioFallback();
      player.stop();
      playerRef.current = null;
    };
  }, [clearPendingAudioFallback]);

  // Android geri tuşuyla çekmeceyi kapat.
  useEffect(() => {
    if (!open) return;
    return pushOverlayBack(() => setOpen(false));
  }, [open]);

  // Eşleşmiş bilgisayar listesini Android arka plan Hey Sovra deposuna eşitle.
  useEffect(() => {
    if (!isHeySovraNativeAvailable() || hosts.length === 0) return;
    syncHeySovraNativeHosts(hosts);
  }, [hosts]);

  // Native durum olaylarını ve bildirimden açılış niyetlerini dinle.
  useEffect(() => {
    const refreshNative = () => setNativeStatus(readHeySovraNativeStatus());
    refreshNative();
    const unsubNative = subscribeHeySovraNativeEvents((nextStatus) => {
      setNativeStatus(nextStatus);
    });
    const unsubOpen = subscribeHeySovraOpenIntents((detail) => {
      if (detail.conversationId) {
        onOpenConversationRef.current(detail.conversationId);
        return;
      }
      setOpen(true);
    });
    window.addEventListener('sovra:resume', refreshNative);
    return () => {
      unsubNative();
      unsubOpen();
      window.removeEventListener('sovra:resume', refreshNative);
    };
  }, []);

  const loadState = useCallback(async () => {
    if (!connected) return;
    try {
      const next = await fetchHeySovraState(connection);
      setState(next);
    } catch {
      // Masaüstü henüz güncel değilse sessizce geç; kullanıcı işlem yaparken bildirilir.
    }
  }, [connection, connected]);

  const sendCapturedVoiceClip = useCallback(
    async (pcm16Base64: string, sampleRate: number) => {
      if (!connectedRef.current) {
        setError('Masaüstü bağlı değil.');
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const res = await sendHeySovraVoiceClip(connectionRef.current, {
          pcm16Base64,
          sampleRate,
          mode: 'command',
          source: 'mobile',
          includeAudio: autoSpeakRef.current,
        });
        setState(res.state);
        if (!res.transcript.trim() && !res.reply) {
          setError('Sesin tam anlaşılamadı, tekrar dener misin?');
          return;
        }
        if (autoSpeakRef.current && (res.audioBase64 || res.reply)) {
          const lastAssistant = [...res.state.messages]
            .reverse()
            .find((item) => item.role === 'assistant');
          const messageId = res.replyMessageId || lastAssistant?.id;
          playReplyAudioOnce(messageId, {
            audioBase64: res.audioBase64,
            audioMimeType: res.audioMimeType,
            fallbackText: res.reply,
          });
        }
      } catch (err) {
        setError(describeCallError(err));
      } finally {
        setBusy(false);
      }
    },
    [playReplyAudioOnce]
  );

  const sendCapturedVoiceClipRef = useRef(sendCapturedVoiceClip);
  sendCapturedVoiceClipRef.current = sendCapturedVoiceClip;

  // Android yerel uygulama içi mikrofon olaylarını dinle.
  useEffect(() => {
    if (!isHeySovraNativeAvailable()) return;
    return subscribeHeySovraNativeInAppEvents((event) => {
      switch (event.type) {
        case 'inapp-started':
          setRecording(true);
          setError(null);
          setMicLevel(0);
          break;
        case 'inapp-level':
          setMicLevel(event.level);
          break;
        case 'inapp-captured':
          setRecording(false);
          setMicLevel(0);
          void sendCapturedVoiceClipRef.current(event.pcm16Base64, event.sampleRate);
          break;
        case 'inapp-empty':
          setRecording(false);
          setMicLevel(0);
          setError(event.message || 'Konuşma algılanamadı, tekrar dene.');
          break;
        case 'inapp-cancelled':
          setRecording(false);
          setMicLevel(0);
          break;
        case 'inapp-error':
          setRecording(false);
          setMicLevel(0);
          setError(event.error || 'Mikrofon erişimi açılamadı.');
          break;
      }
    });
  }, []);

  // Çekmece kapanırken veya bileşen ayrılırken aktif ses kaydını temizce iptal et.
  useEffect(() => {
    if (open) return;
    if (recorderRef.current) {
      recorderRef.current.cancel();
      recorderRef.current = null;
    }
    if (recordingRef.current && isHeySovraNativeInAppListenAvailable()) {
      cancelHeySovraNativeInAppListen();
    }
    if (recordingRef.current) {
      setRecording(false);
      setMicLevel(0);
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (recorderRef.current) {
        recorderRef.current.cancel();
        recorderRef.current = null;
      }
      if (recordingRef.current && isHeySovraNativeInAppListenAvailable()) {
        cancelHeySovraNativeInAppListen();
      }
    };
  }, []);

  // Bağlıyken ilk durumu yükle ve canlı heySovra.events akışına abone ol (yalnızca mobil kanal!).
  useEffect(() => {
    if (!connected) return;
    void loadState();
    return subscribeHeySovraEvents(
      connection,
      (event) => {
        if (event.channel && event.channel !== 'mobile') return;
        if (event.type === 'audio') {
          const targetId = event.messageId;
          const audioBase64 = event.audioBase64;
          const audioMimeType = event.audioMimeType;
          if (event.state) {
            setState(event.state);
          } else if (targetId && audioBase64) {
            setState((prev) => ({
              ...prev,
              messages: prev.messages.map((msg) =>
                msg.id === targetId
                  ? {
                      ...msg,
                      audioBase64,
                      ...(audioMimeType ? { audioMimeType } : {}),
                    }
                  : msg
              ),
            }));
          }
          if (audioBase64 && autoSpeakRef.current && openRef.current) {
            if (targetId && lastPlayedIdRef.current === targetId) return;
            clearPendingAudioFallback();
            if (targetId) lastPlayedIdRef.current = targetId;
            playerRef.current?.play({
              audioBase64,
              audioMimeType,
            });
          } else if (!audioBase64 && targetId) {
            const pending = pendingAudioFallbackRef.current;
            if (pending && pending.messageId === targetId && autoSpeakRef.current && openRef.current) {
              clearPendingAudioFallback();
              if (lastPlayedIdRef.current !== targetId) {
                lastPlayedIdRef.current = targetId;
                playerRef.current?.play({ fallbackText: pending.fallbackText });
              }
            }
          }
          return;
        }
        if (event.state) setState(event.state);
        if (event.type === 'wake' && event.autoListen) {
          setOpen(true);
        }
        if (
          (event.type === 'reply' || event.type === 'task-dispatched') &&
          event.message &&
          autoSpeakRef.current &&
          openRef.current
        ) {
          if (event.message.audioBase64) {
            playReplyAudioOnce(event.message.id, {
              audioBase64: event.message.audioBase64,
              audioMimeType: event.message.audioMimeType,
              fallbackText: event.message.text,
            });
          }
        }
      },
      () => void loadState()
    );
  }, [connection, connected, loadState, clearPendingAudioFallback, playReplyAudioOnce]);

  useEffect(() => {
    if (open && connected) {
      void loadState();
    }
  }, [open, connected, loadState]);

  useEffect(() => {
    if (!open) return;
    listEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [open, state.messages.length, busy]);

  const handleSendText = useCallback(async () => {
    const text = draft.trim();
    if (!text || busy) return;
    if (!connected) {
      setError('Masaüstü bağlı değil; bağlantı kurulunca tekrar dene.');
      return;
    }
    setError(null);
    setDraft('');
    setBusy(true);
    clearPendingAudioFallback();
    playerRef.current?.stop();
    try {
      const res = await sendHeySovraMessage(connection, {
        text,
        includeAudio: state.settings.autoSpeakReplies,
      });
      setState(res.state);
      if (state.settings.autoSpeakReplies && res.message) {
        playReplyAudioOnce(res.message.id, {
          audioBase64: res.message.audioBase64,
          audioMimeType: res.message.audioMimeType,
          fallbackText: res.message.text,
        });
      }
    } catch (err) {
      setDraft(text);
      setError(describeCallError(err));
    } finally {
      setBusy(false);
    }
  }, [
    draft,
    busy,
    connected,
    connection,
    state.settings.autoSpeakReplies,
    clearPendingAudioFallback,
    playReplyAudioOnce,
  ]);

  const handleToggleMic = useCallback(async () => {
    const useNativeMic =
      isHeySovraNativeAvailable() && isHeySovraNativeInAppListenAvailable();

    if (useNativeMic) {
      if (recording) {
        stopHeySovraNativeInAppListen();
        return;
      }
      if (busy) return;
      if (!connected) {
        setError('Masaüstü bağlı değil.');
        return;
      }
      setError(null);
      clearPendingAudioFallback();
      playerRef.current?.stop();
      triggerHaptic('medium');

      const started = startHeySovraNativeInAppListen();
      if (started.ok) {
        setRecording(true);
      } else if (!started.pendingPermission) {
        setError(started.error || 'Mikrofon erişimi açılamadı.');
      }
      return;
    }

    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      return;
    }
    if (busy) return;
    if (!connected) {
      setError('Masaüstü bağlı değil.');
      return;
    }
    setError(null);
    clearPendingAudioFallback();
    playerRef.current?.stop();
    triggerHaptic('medium');

    try {
      const rec = startInAppVoiceRecording({
        maxDurationMs: 12_000,
        silenceStopMs: 1_100,
        onLevel: setMicLevel,
      });
      recorderRef.current = rec;
      setRecording(true);
      const clip = await rec.done;
      recorderRef.current = null;
      setRecording(false);
      setMicLevel(0);
      if (!clip) {
        if (openRef.current) {
          setError('Konuşma algılanamadı, tekrar dene.');
        }
        return;
      }
      await sendCapturedVoiceClip(clip.pcm16Base64, clip.sampleRate);
    } catch (err) {
      recorderRef.current = null;
      setRecording(false);
      setMicLevel(0);
      setError(
        err instanceof Error && err.message === 'MIC_UNAVAILABLE'
          ? 'Mikrofon erişimi açılamadı.'
          : describeCallError(err)
      );
    }
  }, [recording, busy, connected, clearPendingAudioFallback, sendCapturedVoiceClip]);

  const handleToggleAutoSpeak = useCallback(async () => {
    const next = !state.settings.autoSpeakReplies;
    if (!next) {
      clearPendingAudioFallback();
      playerRef.current?.stop();
    }
    setState((prev) => ({
      ...prev,
      settings: { ...prev.settings, autoSpeakReplies: next },
    }));
    if (!connected) return;
    try {
      const updated = await updateHeySovraSettings(connection, { autoSpeakReplies: next });
      setState(updated);
    } catch {
      // Yerel seçim korunur.
    }
  }, [connection, connected, state.settings.autoSpeakReplies, clearPendingAudioFallback]);

  const handleClear = useCallback(async () => {
    if (!connected || busy) return;
    playerRef.current?.stop();
    setError(null);
    try {
      const next = await clearHeySovraHistory(connection);
      setState(next);
    } catch (err) {
      setError(describeCallError(err));
    }
  }, [connection, connected, busy]);

  const handleToggleScreenOffWake = useCallback(() => {
    triggerHaptic('light');
    const next = setHeySovraNativeEnabled(!nativeStatus.enabled, hosts);
    setNativeStatus(next);
  }, [nativeStatus.enabled, hosts]);

  const isListeningNow = recording || nativeStatus.state === 'wake';
  const isThinkingNow = busy || state.busy || nativeStatus.state === 'thinking';
  const isSpeakingNow = speaking || nativeStatus.state === 'speaking';
  const wakeArmed = nativeStatus.supported && nativeStatus.enabled && nativeStatus.running;
  const nativeOffline =
    wakeArmed && (nativeStatus.state === 'offline' || nativeStatus.state === 'unsupported');

  return (
    <>
      {!open ? (
        <HeySovraOrb
          inChat={inChat}
          listening={isListeningNow}
          thinking={isThinkingNow}
          speaking={isSpeakingNow}
          wakeArmed={wakeArmed}
          offline={nativeOffline || !connected}
          onOpen={() => setOpen(true)}
        />
      ) : null}

      {open ? (
        <div
          className="hey-sovra-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Hey Sovra sesli asistan"
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          <section className="hey-sovra-sheet">
            <div className="hey-sovra-handle" aria-hidden="true" />

            <header className="hey-sovra-header">
              <div className="hey-sovra-title-group">
                <h2 className="hey-sovra-title">Hey Sovra</h2>
                <span className="hey-sovra-badge">{state.modelLabel || 'Hydrogen'}</span>
              </div>

              <div className="hey-sovra-header-actions">
                <button
                  type="button"
                  className={`hey-sovra-icon-btn${state.settings.autoSpeakReplies ? ' is-active' : ''}`}
                  aria-label={
                    state.settings.autoSpeakReplies ? 'Sesli yanıtı kapat' : 'Sesli yanıtı aç'
                  }
                  onClick={() => void handleToggleAutoSpeak()}
                >
                  <VolumeIcon size={17} muted={!state.settings.autoSpeakReplies} />
                </button>
                <button
                  type="button"
                  className="hey-sovra-icon-btn"
                  aria-label="Sohbet geçmişini temizle"
                  disabled={state.messages.length === 0 || busy}
                  onClick={() => void handleClear()}
                >
                  <RotateCcwIcon size={16} />
                </button>
                <button
                  type="button"
                  className="hey-sovra-icon-btn"
                  aria-label="Kapat"
                  onClick={() => setOpen(false)}
                >
                  <XIcon size={18} />
                </button>
              </div>
            </header>

            {nativeStatus.supported ? (
              <div className="hey-sovra-wake-bar">
                <div className="hey-sovra-wake-meta">
                  <span className="hey-sovra-wake-label">Ekran kapalıyken dinle</span>
                  <span className="hey-sovra-wake-sub">
                    {describeHeySovraNativeState(nativeStatus)}
                  </span>
                </div>
                <button
                  type="button"
                  className={`hey-sovra-toggle-pill${nativeStatus.enabled ? ' is-on' : ''}`}
                  onClick={handleToggleScreenOffWake}
                >
                  {nativeStatus.enabled ? 'Açık' : 'Kapalı'}
                </button>
              </div>
            ) : null}

            <div className="hey-sovra-messages">
              {state.messages.length === 0 ? (
                <div className="hey-sovra-empty">
                  <p className="hey-sovra-empty-title">Dinliyorum, ne yapalım?</p>
                  <p className="hey-sovra-empty-hint">
                    Kısa sorular sorabilir veya herhangi bir projen için doğrudan yeni iş
                    başlatabilirsin.
                  </p>
                </div>
              ) : (
                state.messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`hey-sovra-bubble ${msg.role === 'user' ? 'is-user' : 'is-assistant'}`}
                  >
                    {msg.text ? <div>{msg.text}</div> : null}
                    {msg.dispatchedTask ? (
                      <div className="hey-sovra-task-card">
                        {msg.dispatchedTask.projectName ? (
                          <span className="hey-sovra-task-project">
                            {msg.dispatchedTask.projectName}
                          </span>
                        ) : null}
                        {msg.dispatchedTask.taskTitle ? (
                          <span className="hey-sovra-task-title">
                            {msg.dispatchedTask.taskTitle}
                          </span>
                        ) : null}
                        {msg.dispatchedTask.promptText ? (
                          <span className="hey-sovra-task-prompt">
                            {msg.dispatchedTask.promptText}
                          </span>
                        ) : null}
                        {msg.dispatchedTask.conversationId ? (
                          <button
                            type="button"
                            className="hey-sovra-task-cta"
                            onClick={() => {
                              const cid = msg.dispatchedTask?.conversationId;
                              if (!cid) return;
                              setOpen(false);
                              onOpenConversation(cid, msg.dispatchedTask?.projectId || undefined);
                            }}
                          >
                            Sohbete Git
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ))
              )}

              {recording ? (
                <div className="hey-sovra-status-chip">
                  Dinliyor… konuş, bitince otomatik gönderilir
                </div>
              ) : isThinkingNow ? (
                <div className="hey-sovra-status-chip">Hydrogen düşünüyor…</div>
              ) : isSpeakingNow ? (
                <div className="hey-sovra-status-chip">Yanıt seslendiriliyor…</div>
              ) : null}

              <div ref={listEndRef} />
            </div>

            {error ? <div className="hey-sovra-error">{error}</div> : null}

            <form
              className="hey-sovra-composer"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSendText();
              }}
            >
              <input
                type="text"
                className="hey-sovra-input"
                value={draft}
                placeholder="Hey Sovra'ya yaz veya konuş…"
                disabled={busy}
                onChange={(event) => setDraft(event.target.value)}
              />
              <button
                type="button"
                className={`hey-sovra-mic-btn${recording ? ' is-recording' : ''}`}
                aria-label={recording ? 'Kaydı bitir ve gönder' : 'Sesle konuş'}
                style={
                  recording
                    ? { transform: `scale(${(1 + micLevel * 0.14).toFixed(2)})` }
                    : undefined
                }
                onClick={() => void handleToggleMic()}
              >
                {recording ? <SquareStopIcon size={18} /> : <MicIcon size={20} />}
              </button>
              <button
                type="submit"
                className="hey-sovra-send-btn"
                aria-label="Gönder"
                disabled={!draft.trim() || busy}
              >
                <ArrowUpIcon size={18} />
              </button>
            </form>
          </section>
        </div>
      ) : null}
    </>
  );
}
