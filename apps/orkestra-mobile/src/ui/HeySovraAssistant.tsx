import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearHeySovraHistory,
  createReplyAudioPlayer,
  describeHeySovraNativeState,
  EMPTY_HEY_SOVRA_STATE,
  fetchHeySovraState,
  isHeySovraNativeAvailable,
  readHeySovraNativeStatus,
  sendHeySovraMessage,
  sendHeySovraVoiceClip,
  setHeySovraNativeEnabled,
  startInAppVoiceRecording,
  subscribeHeySovraEvents,
  subscribeHeySovraNativeEvents,
  subscribeHeySovraOpenIntents,
  syncHeySovraNativeHosts,
  triggerHeySovraNativeListen,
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
  const autoSpeakRef = useRef(state.settings.autoSpeakReplies);
  autoSpeakRef.current = state.settings.autoSpeakReplies;
  const onOpenConversationRef = useRef(onOpenConversation);
  onOpenConversationRef.current = onOpenConversation;

  useEffect(() => {
    const player = createReplyAudioPlayer(setSpeaking);
    playerRef.current = player;
    return () => {
      player.stop();
      playerRef.current = null;
    };
  }, []);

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

  // Bağlıyken ilk durumu yükle ve canlı heySovra.events akışına abone ol.
  useEffect(() => {
    if (!connected) return;
    void loadState();
    return subscribeHeySovraEvents(
      connection,
      (event) => {
        if (event.state) setState(event.state);
        if (event.type === 'wake' && event.autoListen) {
          setOpen(true);
        }
        if (event.type === 'reply' && event.message && autoSpeakRef.current && open) {
          playerRef.current?.play({
            audioBase64: event.message.audioBase64,
            audioMimeType: event.message.audioMimeType,
            fallbackText: event.message.text,
          });
        }
      },
      () => void loadState()
    );
  }, [connection, connected, loadState, open]);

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
    playerRef.current?.stop();
    try {
      const res = await sendHeySovraMessage(connection, {
        text,
        includeAudio: state.settings.autoSpeakReplies,
      });
      setState(res.state);
      if (state.settings.autoSpeakReplies && res.message) {
        playerRef.current?.play({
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
  }, [draft, busy, connected, connection, state.settings.autoSpeakReplies]);

  const handleToggleMic = useCallback(async () => {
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
    playerRef.current?.stop();
    triggerHaptic('medium');

    try {
      const rec = startInAppVoiceRecording({
        maxDurationMs: 10_000,
        silenceStopMs: 1_250,
        onLevel: setMicLevel,
      });
      recorderRef.current = rec;
      setRecording(true);
      const clip = await rec.done;
      recorderRef.current = null;
      setRecording(false);
      setMicLevel(0);
      if (!clip) return;

      setBusy(true);
      const res = await sendHeySovraVoiceClip(connection, {
        pcm16Base64: clip.pcm16Base64,
        sampleRate: clip.sampleRate,
        mode: 'command',
        source: 'mobile',
        includeAudio: state.settings.autoSpeakReplies,
      });
      setState(res.state);
      if (state.settings.autoSpeakReplies && (res.audioBase64 || res.reply)) {
        playerRef.current?.play({
          audioBase64: res.audioBase64,
          audioMimeType: res.audioMimeType,
          fallbackText: res.reply,
        });
      }
    } catch (err) {
      recorderRef.current = null;
      setRecording(false);
      setMicLevel(0);
      // WebView mikrofon erişimi kapalıysa Android yerel Hey Sovra dinlemesine düş.
      if (isHeySovraNativeAvailable() && triggerHeySovraNativeListen()) {
        setNativeStatus(readHeySovraNativeStatus());
        return;
      }
      setError(
        err instanceof Error && err.message === 'MIC_UNAVAILABLE'
          ? 'Mikrofon erişimi açılamadı.'
          : describeCallError(err)
      );
    } finally {
      setBusy(false);
    }
  }, [recording, busy, connected, connection, state.settings.autoSpeakReplies]);

  const handleToggleAutoSpeak = useCallback(async () => {
    const next = !state.settings.autoSpeakReplies;
    if (!next) playerRef.current?.stop();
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
  }, [connection, connected, state.settings.autoSpeakReplies]);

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
                <div className="hey-sovra-status-chip">Dinleniyor… bitince durdur veya bekle</div>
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
