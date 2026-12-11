package app.orkestra.watch.net;

import android.content.Context;
import android.util.Log;
import app.orkestra.watch.crypto.RemoteCrypto;
import app.orkestra.watch.model.WatchTaskItem;
import app.orkestra.watch.store.WatchPrefs;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Galaxy Watch 8 Classic için çift yollu Sovra RPC ve canlı bildirim istemcisi:
 * - Birincil yol: `channel: "heySovraWatch"` üzerinden doğrudan şifreli WebSocket (LAN / Tailscale / Tünel)
 *   + `heySovra.events` canlı akışı (telefonun `heySovra` kanalını `4409` ile asla düşürmez).
 * - Yedek yol: Saat Wi-Fi uykudayken Bluetooth üzerinden telefondaki Sovra Mobile rölesi.
 */
public final class WatchHostRpc {
    private static final String TAG = "SovraWatchRpc";
    public static final String CHANNEL = "heySovraWatch";
    public static final String FALLBACK_LEGACY_CHANNEL = "heySovra";
    public static final String EVENTS_TOPIC = "heySovra.events";
    public static final String PROCESS_VOICE_CLIP_PATH = "heySovra.processVoiceClip";
    public static final String SEND_MESSAGE_PATH = "heySovra.sendMessage";
    public static final String GET_STATE_PATH = "heySovra.getState";
    public static final String NEW_CONVERSATION_PATH = "heySovra.newConversation";
    public static final String CLAIM_WAKE_PATH = "heySovra.claimWake";
    public static final String VERIFY_SPEAKER_PATH = "heySovra.verifySpeaker";
    public static final String CANCEL_LISTEN_PATH = "heySovra.cancelListen";
    public static final int MAX_PCM_BASE64_LENGTH = 2_400_000;
    /** Sahip-ses doğrulaması: 16 kHz mono PCM16 örnekleme hızı. */
    public static final int SPEAKER_PCM_SAMPLE_RATE = 16_000;
    /** claimWake'e eklenen uyanma sesi üst sınırı (≈3 sn). */
    public static final int MAX_WAKE_VOICE_PCM_BYTES = SPEAKER_PCM_SAMPLE_RATE * 2 * 3;
    /** sendMessage'a eklenen komut sesi üst sınırı (≈12 sn). */
    public static final int MAX_COMMAND_VOICE_PCM_BYTES = SPEAKER_PCM_SAMPLE_RATE * 2 * 12;
    /** Doğrulamaya yetmeyecek kadar kısa (≈200 ms altı) ses eklenmez. */
    static final int MIN_SPEAKER_PCM_BYTES = SPEAKER_PCM_SAMPLE_RATE * 2 / 5;

    public static final String CONN_WIFI_DIRECT = "connected";
    public static final String CONN_PHONE_RELAY = "phone_relay";
    public static final String CONN_OFFLINE = "offline";
    public static final String CONN_UNPAIRED = "unpaired";

    private static final String CLIENT_NAME = "Galaxy Watch 8 Classic (Hey Sovra)";
    private static final long PING_INTERVAL_MS = 25_000L;
    private static final int IDLE_TIMEOUT_MS = 70_000;
    private static final int LAN_CONNECT_TIMEOUT_MS = 2_200;
    private static final int TUNNEL_CONNECT_TIMEOUT_MS = 12_000;
    private static final int DISCOVERY_TIMEOUT_MS = 6_000;
    private static final int DISCOVERY_MAX_BYTES = 256 * 1024;
    private static final long DISCOVERY_MIN_INTERVAL_MS = 15_000L;
    static final long AUTH_REJECTED_COOLDOWN_MS = 5 * 60_000L;
    // Masaüstü sesli tur üst süresi 26 sn; saat ondan biraz uzun bekler.
    private static final long COMMAND_RPC_TIMEOUT_MS = 30_000L;
    private static final long WAKE_CHECK_RPC_TIMEOUT_MS = 16_000L;
    private static final long STATE_RPC_TIMEOUT_MS = 10_000L;
    private static final long[] BACKOFF_MS = {2_000, 4_000, 10_000, 25_000, 60_000};

    public interface StatusListener {
        void onConnectionState(boolean connected, String mode, String hostName, String detail);
    }

    public interface EventListener {
        void onTaskAnnouncement(
                String messageId,
                String projectName,
                String taskTitle,
                String conversationId,
                String summaryText,
                String audioBase64,
                String audioMimeType);

        void onTrackedTasksUpdated(List<WatchTaskItem> tasks);
    }

    interface HostProvider {
        List<HostConfig> resolveHosts();
    }

    private static final class UnsupportedChannelException extends Exception {
        UnsupportedChannelException(String message) {
            super(message);
        }
    }

    private static final class AuthRejectedException extends IOException {
        AuthRejectedException(String message) {
            super(message);
        }
    }

    public static final class VoiceResponse {
        public final boolean ok;
        public final boolean offline;
        public final String error;
        public final String hostId;
        public final String transcript;
        public final boolean wakeDetected;
        public final String commandText;
        public final String reply;
        public final String audioBase64;
        public final String audioMimeType;
        public final String conversationId;
        public final boolean sessionEnded;
        /** TV kumanda turu: cevap sesli okunmaz, kısa titreşimle onaylanır. */
        public boolean remoteMode = false;
        /** Ses sahibin sesi değil: masaüstü cevap üretmedi; saat sessizce beklemeye döner. */
        public boolean speakerRejected = false;
        public final String dispatchedProjectName;
        public final String dispatchedTaskTitle;
        public final String actionKind; // "dispatched" | "steered" | "created_project" | ""
        public final List<WatchTaskItem> trackedTasks;

        private VoiceResponse(
                boolean ok,
                boolean offline,
                String error,
                String hostId,
                String transcript,
                boolean wakeDetected,
                String commandText,
                String reply,
                String audioBase64,
                String audioMimeType,
                String conversationId,
                boolean sessionEnded,
                String dispatchedProjectName,
                String dispatchedTaskTitle,
                String actionKind,
                List<WatchTaskItem> trackedTasks) {
            this.ok = ok;
            this.offline = offline;
            this.error = error == null ? "" : error;
            this.hostId = hostId == null ? "" : hostId;
            this.transcript = transcript == null ? "" : transcript;
            this.wakeDetected = wakeDetected;
            this.commandText = commandText == null ? "" : commandText;
            this.reply = reply == null ? "" : reply;
            this.audioBase64 = audioBase64 == null ? "" : audioBase64;
            this.audioMimeType = audioMimeType == null || audioMimeType.isEmpty() ? "audio/wav" : audioMimeType;
            this.conversationId = conversationId == null ? "" : conversationId;
            this.sessionEnded = sessionEnded;
            this.dispatchedProjectName = dispatchedProjectName == null ? "" : dispatchedProjectName;
            this.dispatchedTaskTitle = dispatchedTaskTitle == null ? "" : dispatchedTaskTitle;
            this.actionKind = actionKind == null ? "" : actionKind;
            this.trackedTasks = trackedTasks == null ? Collections.emptyList() : trackedTasks;
        }

        public static VoiceResponse offline(String msg) {
            return new VoiceResponse(false, true, msg, "", "", false, "", "", "", "", "", false, "", "", "", null);
        }

        public static VoiceResponse failure(String msg) {
            return new VoiceResponse(false, false, msg, "", "", false, "", "", "", "", "", false, "", "", "", null);
        }

        public String buildActionBadge() {
            if (dispatchedProjectName.isEmpty() && dispatchedTaskTitle.isEmpty()) return "";
            if ("created_project".equals(actionKind)) {
                return "Yeni Proje · " + dispatchedProjectName;
            }
            if ("steered".equals(actionKind)) {
                return "Güncellendi · " + dispatchedProjectName
                        + (dispatchedTaskTitle.isEmpty() ? "" : " (" + dispatchedTaskTitle + ")");
            }
            return "Görev · " + dispatchedProjectName
                    + (dispatchedTaskTitle.isEmpty() ? "" : " · " + dispatchedTaskTitle);
        }
    }

    private final Context appContext;
    private final WatchPrefs prefs;
    private final HostProvider hostProvider;
    private final StatusListener statusListener;
    private final Object sleepLock = new Object();
    private final Object connectWaitLock = new Object();
    private final Map<String, String> lastGoodAddresses = new ConcurrentHashMap<>();
    private final Map<String, Long> lastDiscoveryByHost = new ConcurrentHashMap<>();
    private final Map<String, Long> authRejectedUntilMs = new ConcurrentHashMap<>();
    private final ExecutorService eventExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "sovra-watch-events");
        t.setDaemon(true);
        return t;
    });

    private volatile EventListener eventListener;
    private volatile boolean stopped = false;
    private volatile boolean wakeRequested = false;
    private volatile boolean reloadRequested = false;
    private volatile String connectionMode = CONN_OFFLINE;
    private volatile ActiveSession activeSession;
    /** Son claimWake yanıtındaki sahip-ses kilidi durumu (yanıt yoksa kapalı). */
    private volatile boolean lastClaimSpeakerLockEnabled = false;
    private Thread loopThread;

    public WatchHostRpc(Context context, StatusListener statusListener) {
        this.appContext = context != null ? context.getApplicationContext() : null;
        this.prefs = appContext != null ? new WatchPrefs(appContext) : null;
        this.hostProvider = () -> prefs != null ? prefs.loadHosts() : Collections.emptyList();
        this.statusListener = statusListener;
    }

    WatchHostRpc(HostProvider hostProvider, StatusListener statusListener) {
        this.appContext = null;
        this.prefs = null;
        this.hostProvider = hostProvider;
        this.statusListener = statusListener;
    }

    public void setEventListener(EventListener listener) {
        this.eventListener = listener;
    }

    public synchronized void start() {
        if (loopThread != null) return;
        stopped = false;
        loopThread = new Thread(this::connectionLoop, "sovra-watch-rpc");
        loopThread.setDaemon(true);
        loopThread.start();
        ensurePrimaryProbe();
    }

    public boolean isConnected() {
        ActiveSession s = activeSession;
        return (s != null && !s.closed) || CONN_PHONE_RELAY.equals(connectionMode);
    }

    public String getConnectionMode() {
        return connectionMode;
    }

    public void reloadHosts() {
        reloadRequested = true;
        authRejectedUntilMs.clear();
        ActiveSession current = activeSession;
        String preferredId = prefs != null ? prefs.getLastHostId() : "";
        if (current != null
                && (hostProvider.resolveHosts().isEmpty()
                        || (!preferredId.isEmpty() && !preferredId.equals(current.host.hostId)))) {
            current.closeAsync();
        }
        wakeUp();
    }

    public void wakeUp() {
        synchronized (sleepLock) {
            wakeRequested = true;
            sleepLock.notifyAll();
        }
    }

    public void shutdown() {
        stopped = true;
        ActiveSession current = activeSession;
        if (current != null) current.closeAsync();
        eventExecutor.shutdownNow();
        wakeUp();
        synchronized (connectWaitLock) {
            connectWaitLock.notifyAll();
        }
    }

    public VoiceResponse processVoiceClip(
            String pcm16Base64,
            int sampleRate,
            String mode,
            boolean includeAudio,
            String targetConversationId) {
        if (pcm16Base64 == null || pcm16Base64.length() < 16) {
            return VoiceResponse.failure("Boş ses kaydı");
        }
        if (pcm16Base64.length() > MAX_PCM_BASE64_LENGTH) {
            return VoiceResponse.failure("Ses kaydı çok uzun");
        }
        try {
            JSONObject input = new JSONObject()
                    .put("pcm16Base64", pcm16Base64)
                    .put("sampleRate", sampleRate)
                    .put("mode", mode)
                    .put("source", "wake-mobile")
                    .put("includeAudio", includeAudio);
            if (targetConversationId != null && !targetConversationId.trim().isEmpty()) {
                input.put("targetConversationId", targetConversationId.trim());
            }
            long timeoutMs = "command".equals(mode) ? COMMAND_RPC_TIMEOUT_MS : WAKE_CHECK_RPC_TIMEOUT_MS;
            CallOutcome outcome = callWithPhoneFallback(PROCESS_VOICE_CLIP_PATH, input, timeoutMs, 3_500L);
            if (!outcome.ok) {
                return outcome.offline
                        ? VoiceResponse.offline(outcome.error)
                        : VoiceResponse.failure(outcome.error);
            }
            VoiceResponse parsed = parseVoiceClipResponse(outcome.result, outcome.hostId);
            if (parsed.speakerRejected) Log.i(TAG, "processVoiceClip speaker rejected mode=" + mode);
            persistTrackedTasksIfPresent(parsed.trackedTasks);
            return parsed;
        } catch (Exception error) {
            String msg = error.getMessage();
            return VoiceResponse.failure(msg != null && !msg.isEmpty() ? msg : "İstek tamamlanamadı");
        }
    }

    public VoiceResponse sendMessage(String text, boolean includeAudio, String targetConversationId) {
        return sendMessage(text, includeAudio, targetConversationId, null);
    }

    /**
     * Sesli komut metnini, sahip-ses kilidi açıksa komutun ham sesiyle (16 kHz mono PCM16 LE)
     * birlikte gönderir. Eski masaüstü sürümleri `voicePcm16Base64` alanını yok sayar.
     */
    public VoiceResponse sendMessage(
            String text, boolean includeAudio, String targetConversationId, byte[] voicePcm) {
        String clean = text == null ? "" : text.trim();
        if (clean.isEmpty()) return VoiceResponse.failure("Boş mesaj");
        if (clean.length() > 4_000) clean = clean.substring(0, 4_000);
        try {
            JSONObject input = new JSONObject()
                    .put("text", clean)
                    .put("source", "wake-mobile")
                    .put("includeAudio", includeAudio);
            if (targetConversationId != null && !targetConversationId.trim().isEmpty()) {
                input.put("targetConversationId", targetConversationId.trim());
            }
            String voiceB64 = encodeSpeakerPcm(voicePcm, MAX_COMMAND_VOICE_PCM_BYTES);
            if (voiceB64 != null) input.put("voicePcm16Base64", voiceB64);
            CallOutcome outcome = callWithPhoneFallback(SEND_MESSAGE_PATH, input, COMMAND_RPC_TIMEOUT_MS, 4_000L);
            if (!outcome.ok) {
                return outcome.offline
                        ? VoiceResponse.offline(outcome.error)
                        : VoiceResponse.failure(outcome.error);
            }
            VoiceResponse parsed = parseSendMessageResponse(outcome.result, outcome.hostId, clean);
            JSONObject remotePayload = unwrapResultData(outcome.result);
            parsed.remoteMode = remotePayload != null && remotePayload.optBoolean("remoteMode", false);
            if (parsed.speakerRejected) {
                Log.i(TAG, "sendMessage speaker rejected voiceB64Len="
                        + (voiceB64 != null ? voiceB64.length() : 0));
            }
            persistTrackedTasksIfPresent(parsed.trackedTasks);
            return parsed;
        } catch (Exception error) {
            String msg = error.getMessage();
            return VoiceResponse.failure(msg != null && !msg.isEmpty() ? msg : "İstek tamamlanamadı");
        }
    }

    /**
     * Tek Beyin uyanma hakemliği: saatte yerelde yakalanan "Hey Sovra" için Mac daemon'ı ile
     * aynı anda yanıt vermemek adına masaüstüne sorar. Bağlantı yoksa / eski masaüstünde izin verir.
     */
    /** Masaüstünde süren sesli turu anında iptal eder (söz kesme / durdur). */
    public void cancelListen() {
        try {
            callWithPhoneFallback(CANCEL_LISTEN_PATH, new JSONObject().put("channel", "mobile"), 1_500L, 200L);
        } catch (Exception ignored) {
            // En iyi çaba.
        }
    }

    public boolean claimWake() {
        return claimWake(Double.NaN);
    }

    /** Cihaz hakemliğiyle: aynı uyanmayı telefon da duyduysa sesi en net duyan cihaz kazanır. */
    public boolean claimWake(double scoreDb) {
        return claimWake(scoreDb, null);
    }

    /**
     * Uyanma sesini (16 kHz mono PCM16 LE, son ≈3 sn) de ekleyerek hakemlik ister. Yanıttaki
     * sahip-ses kilidi bilgisi {@link #isLastClaimSpeakerLockEnabled()} ile okunur. Bağlantı yok /
     * eski masaüstü / süre aşımı: eskisi gibi izin verilir ve kilit kapalı sayılır (fail-open).
     */
    public boolean claimWake(double scoreDb, byte[] wakePcm) {
        lastClaimResolved = false;
        lastClaimSpeakerLockEnabled = false;
        try {
            JSONObject input = new JSONObject()
                    .put("channel", "mobile")
                    .put("source", "wake-mobile")
                    .put("device", "watch");
            if (!Double.isNaN(scoreDb)) input.put("score", Math.max(-60.0, Math.min(120.0, scoreDb)));
            String wakeB64 = encodeSpeakerPcm(wakePcm, MAX_WAKE_VOICE_PCM_BYTES);
            if (wakeB64 != null) {
                input.put("pcm16Base64", wakeB64).put("sampleRate", SPEAKER_PCM_SAMPLE_RATE);
            }
            // Ses eklenince masaüstü ses izini de doğrular; yükleme + doğrulama için biraz pay.
            CallOutcome outcome = callWithPhoneFallback(
                    CLAIM_WAKE_PATH, input, wakeB64 != null ? 2_500L : 1_500L, 400L);
            if (!outcome.ok || outcome.result == null) return true;
            JSONObject payload = outcome.result;
            if (payload.has("success") && payload.opt("success") instanceof Boolean) {
                if (!payload.optBoolean("success")) return true;
                JSONObject data = payload.optJSONObject("data");
                if (data != null) payload = data;
            }
            lastClaimResolved = true;
            lastClaimSpeakerLockEnabled = payload.optBoolean("speakerLockEnabled", false);
            if (prefs != null) {
                prefs.setSpeakerLockEnabled(lastClaimSpeakerLockEnabled);
            }
            if (payload.optBoolean("speakerRejected", false)) {
                Log.i(TAG, "claimWake speaker rejected (not the owner's voice)");
                return false;
            }
            return payload.optBoolean("granted", true);
        } catch (Exception ignored) {
            return true;
        }
    }

    private volatile boolean lastClaimResolved = false;

    /** Son claimWake çağrısının masaüstünden gerçek bir yanıt alıp almadığını döndürür. */
    public boolean wasLastClaimResolved() {
        return lastClaimResolved;
    }

    /** Son claimWake yanıtında masaüstü sahip-ses kilidinin açık olduğunu söyledi mi. */
    public boolean isLastClaimSpeakerLockEnabled() {
        return lastClaimSpeakerLockEnabled;
    }

    /**
     * 16 kHz mono PCM16 LE konuşma parçasının kayıtlı sahibe ait olup olmadığını masaüstüne sorar.
     * Kesin yabancı sesse {@code false}, sahibin sesi ya da karar verilemiyorsa {@code true} döner.
     */
    public boolean verifySpeaker(byte[] pcm) {
        try {
            String voiceB64 = encodeSpeakerPcm(pcm, MAX_WAKE_VOICE_PCM_BYTES);
            if (voiceB64 == null) return true;
            JSONObject input = new JSONObject()
                    .put("pcm16Base64", voiceB64)
                    .put("sampleRate", SPEAKER_PCM_SAMPLE_RATE);
            CallOutcome outcome = callWithPhoneFallback(VERIFY_SPEAKER_PATH, input, 2_000L, 400L);
            if (!outcome.ok || outcome.result == null) {
                Log.w(TAG, "verifySpeaker RPC unsuccessful (fail-open, offline=" + outcome.offline
                        + "): " + outcome.error);
                return true;
            }
            boolean owner = parseVerifySpeakerResult(outcome.result);
            if (!owner) {
                Log.i(TAG, "verifySpeaker rejected (not the owner's voice)");
            }
            return owner;
        } catch (Exception error) {
            Log.w(TAG, "verifySpeaker error (fail-open): "
                    + error.getClass().getSimpleName() + ": " + error.getMessage());
            return true;
        }
    }

    /**
     * {@code heySovra.verifySpeaker} yanıtını ayrıştırır: kesin yabancı sesse ({@code checked && !verified})
     * {@code false}, sahibin sesi ya da karar verilemiyorsa {@code true} döner (fail-open).
     */
    static boolean parseVerifySpeakerResult(JSONObject raw) {
        if (raw == null) return true;
        JSONObject payload = raw;
        if (raw.has("success") && raw.opt("success") instanceof Boolean) {
            if (!raw.optBoolean("success")) return true;
            JSONObject data = raw.optJSONObject("data");
            if (data != null) payload = data;
        }
        boolean checked = payload.optBoolean("checked", false);
        boolean verified = payload.optBoolean("verified", true);
        return !(checked && !verified);
    }

    /**
     * Sahip-ses doğrulaması için PCM16 LE sesi kırpar: en yeni `maxBytes` kadarını tutar (çift
     * bayta hizalı). Çok kısa ya da boş ses için null döner (ses eklenmez).
     */
    static byte[] trimSpeakerPcm(byte[] pcm, int maxBytes) {
        if (pcm == null || maxBytes <= 0) return null;
        int len = pcm.length & ~1;
        if (len < MIN_SPEAKER_PCM_BYTES) return null;
        int keep = Math.min(len, maxBytes & ~1);
        if (keep == pcm.length) return pcm;
        byte[] out = new byte[keep];
        System.arraycopy(pcm, len - keep, out, 0, keep);
        return out;
    }

    /** Kırpılmış sesi base64 yapar (satır kırmasız); sınırı aşarsa veya ses yoksa null. */
    static String encodeSpeakerPcm(byte[] pcm, int maxBytes) {
        byte[] trimmed = trimSpeakerPcm(pcm, maxBytes);
        if (trimmed == null) return null;
        String b64 = java.util.Base64.getEncoder().encodeToString(trimmed);
        return b64.length() > MAX_PCM_BASE64_LENGTH ? null : b64;
    }

    public List<WatchTaskItem> refreshTrackedTasks() {
        try {
            JSONObject input = new JSONObject().put("channel", "mobile");
            CallOutcome outcome = callWithPhoneFallback(GET_STATE_PATH, input, STATE_RPC_TIMEOUT_MS, 2_200L);
            if (!outcome.ok || outcome.result == null) {
                return prefs != null ? prefs.loadTrackedTasks() : Collections.emptyList();
            }
            List<WatchTaskItem> tasks = extractTrackedTasksFromStateContainer(outcome.result);
            persistTrackedTasksIfPresent(tasks);
            return tasks;
        } catch (Exception ignored) {
            return prefs != null ? prefs.loadTrackedTasks() : Collections.emptyList();
        }
    }

    public boolean startNewConversation() {
        try {
            JSONObject input = new JSONObject().put("channel", "mobile");
            CallOutcome outcome = callWithPhoneFallback(NEW_CONVERSATION_PATH, input, STATE_RPC_TIMEOUT_MS, 2_500L);
            return outcome.ok;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static final class CallOutcome {
        final boolean ok;
        final boolean offline;
        final String error;
        final String hostId;
        final JSONObject result;

        CallOutcome(boolean ok, boolean offline, String error, String hostId, JSONObject result) {
            this.ok = ok;
            this.offline = offline;
            this.error = error;
            this.hostId = hostId;
            this.result = result;
        }
    }

    private CallOutcome callWithPhoneFallback(
            String path, JSONObject input, long rpcTimeoutMs, long directWaitMs) {
        ActiveSession session = waitForSession(directWaitMs);
        if (session != null) {
            try {
                JSONObject res = session.call(path, input, rpcTimeoutMs);
                return new CallOutcome(true, false, "", session.host.hostId, res);
            } catch (TimeoutException timeout) {
                return new CallOutcome(false, false, "Bilgisayar zamanında yanıt vermedi", session.host.hostId, null);
            } catch (Exception directErr) {
                Log.w(TAG, "Direct socket RPC failed, trying phone Bluetooth relay: " + directErr.getMessage());
            }
        }
        if (appContext != null) {
            try {
                JSONObject relayed = WatchWearBridge.callViaPhoneRelay(appContext, path, input, rpcTimeoutMs);
                if (relayed != null) {
                    connectionMode = CONN_PHONE_RELAY;
                    String hostName = prefs != null && !prefs.getLastHostName().isEmpty()
                            ? prefs.getLastHostName()
                            : "Telefon Köprüsü";
                    notifyStatus(true, CONN_PHONE_RELAY, hostName, "Telefon üzerinden bağlı");
                    return new CallOutcome(true, false, "", prefs != null ? prefs.getLastHostId() : "", relayed);
                }
            } catch (TimeoutException timeout) {
                return new CallOutcome(false, false, "Bilgisayar zamanında yanıt vermedi", "", null);
            } catch (Exception relayErr) {
                Log.w(TAG, "Phone relay RPC failed: " + relayErr.getMessage());
            }
        }
        boolean hasHosts = !hostProvider.resolveHosts().isEmpty();
        return new CallOutcome(
                false,
                true,
                hasHosts ? "Bilgisayar çevrimdışı" : "Önce telefondan Sovra'yı eşitle",
                "",
                null);
    }

    private void persistTrackedTasksIfPresent(List<WatchTaskItem> tasks) {
        if (tasks == null) return;
        if (prefs != null) {
            prefs.saveTrackedTasks(tasks);
        }
        EventListener listener = this.eventListener;
        if (listener != null && !stopped && !eventExecutor.isShutdown()) {
            eventExecutor.execute(() -> {
                try {
                    listener.onTrackedTasksUpdated(tasks);
                } catch (Throwable ignored) {
                }
            });
        }
    }

    private ActiveSession waitForSession(long maxWaitMs) {
        ActiveSession existing = activeSession;
        if (existing != null && !existing.closed) return existing;
        wakeUp();
        long deadline = System.currentTimeMillis() + maxWaitMs;
        synchronized (connectWaitLock) {
            while (!stopped) {
                ActiveSession s = activeSession;
                if (s != null && !s.closed) return s;
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) return null;
                try {
                    connectWaitLock.wait(Math.min(left, 400L));
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    return null;
                }
            }
        }
        return null;
    }

    private void connectionLoop() {
        int attempt = 0;
        while (!stopped) {
            reloadRequested = false;
            List<HostConfig> hosts = hostProvider.resolveHosts();
            if (hosts.isEmpty()) {
                if (appContext != null) {
                    WatchWearBridge.pullHostsFromDataClientBlocking(appContext);
                    hosts = hostProvider.resolveHosts();
                }
            }
            if (hosts.isEmpty()) {
                if (appContext != null && WatchWearBridge.hasConnectedPhoneNode(appContext)) {
                    WatchWearBridge.requestHostsFromPhoneAsync(appContext, this::reloadHosts);
                    connectionMode = CONN_PHONE_RELAY;
                    notifyStatus(true, CONN_PHONE_RELAY, "Telefon Köprüsü", "Telefon üzerinden hazır");
                } else {
                    connectionMode = CONN_UNPAIRED;
                    notifyStatus(false, CONN_UNPAIRED, "", "Telefonda Sovra'yı açıp eşitle");
                }
                sleep(5_000L);
                continue;
            }

            String preferredId = prefs != null ? prefs.getLastHostId() : "";
            List<HostConfig> ordered = orderHosts(hosts, preferredId, authRejectedUntilMs, System.currentTimeMillis());
            boolean established = false;
            for (HostConfig host : ordered) {
                if (stopped || reloadRequested) break;
                if (tryHost(host)) {
                    established = true;
                    break;
                }
            }
            if (stopped) break;
            if (established) {
                attempt = 0;
                sleep(BACKOFF_MS[0]);
                continue;
            }

            if (appContext != null && WatchWearBridge.hasConnectedPhoneNode(appContext)) {
                connectionMode = CONN_PHONE_RELAY;
                String name = !ordered.isEmpty() ? ordered.get(0).hostName : "Telefon Köprüsü";
                notifyStatus(true, CONN_PHONE_RELAY, name, "Telefon Bluetooth köprüsü hazır");
            } else {
                connectionMode = CONN_OFFLINE;
                notifyStatus(false, CONN_OFFLINE, "", "Bilgisayar çevrimdışı");
            }
            long delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
            attempt++;
            sleep(delay);
        }
    }

    static List<HostConfig> orderHosts(
            List<HostConfig> hosts,
            String preferredHostId,
            Map<String, Long> rejectedUntil,
            long nowMs) {
        if (hosts == null || hosts.isEmpty()) return Collections.emptyList();
        List<HostConfig> eligible = new ArrayList<>(hosts.size());
        for (HostConfig h : hosts) {
            if (h == null) continue;
            Long until = rejectedUntil != null ? rejectedUntil.get(h.hostId) : null;
            if (until != null && until > nowMs) continue;
            eligible.add(h);
        }
        if (eligible.size() <= 1) {
            return eligible;
        }
        // Sesli asistan her zaman önce Mac'i kullanır; Huawei vb. yalnızca Mac'e ulaşılamazsa denenir.
        // Son bağlanılan bilgisayar sırayı değiştirmez (aksi halde bir kez Huawei'ye düşen saat orada kalıyordu).
        List<HostConfig> macFirst = new ArrayList<>(eligible.size());
        for (HostConfig h : eligible) {
            if (isMacHost(h)) macFirst.add(h);
        }
        for (HostConfig h : eligible) {
            if (!macFirst.contains(h)) macFirst.add(h);
        }
        return macFirst;
    }

    static boolean isMacHost(HostConfig host) {
        return host != null
                && host.hostName != null
                && host.hostName.toLowerCase(java.util.Locale.ROOT).contains("mac");
    }

    // --- Yedek bilgisayardan (Huawei) Mac'e geri dönüş ---
    private static final long PRIMARY_PROBE_INTERVAL_MS = 15_000L;
    private static final int PRIMARY_LAN_PROBE_TIMEOUT_MS = 1_200;
    private static final int PRIMARY_TUNNEL_PROBE_TIMEOUT_MS = 3_000;
    private Thread primaryProbeThread;

    private synchronized void ensurePrimaryProbe() {
        if (primaryProbeThread != null && primaryProbeThread.isAlive()) return;
        Thread t = new Thread(this::primaryProbeLoop, "sovra-watch-primary-probe");
        t.setDaemon(true);
        t.setPriority(Thread.MIN_PRIORITY);
        primaryProbeThread = t;
        t.start();
    }

    /** Mac dışındaki bir bilgisayara bağlıyken Mac'i düzenli yoklar; ulaşılır ve boştaysa Mac'e geri döner. */
    private void primaryProbeLoop() {
        while (!stopped) {
            try {
                Thread.sleep(PRIMARY_PROBE_INTERVAL_MS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
                return;
            }
            ActiveSession session = activeSession;
            if (session == null || session.closed || isMacHost(session.host)) continue;
            if (!session.pending.isEmpty()) continue;
            HostConfig mac = null;
            for (HostConfig h : hostProvider.resolveHosts()) {
                if (isMacHost(h)) {
                    mac = h;
                    break;
                }
            }
            if (mac == null || !isHostReachable(mac)) continue;
            if (!session.pending.isEmpty() || session != activeSession) continue;
            Log.i(TAG, "Mac reachable again; switching back from " + session.host.hostName);
            session.closeAsync();
        }
    }

    private boolean isHostReachable(HostConfig host) {
        for (String addr : orderedAddresses(host)) {
            if (stopped) return false;
            try {
                if (addr.startsWith("wss://")) {
                    URL url = new URL("https://" + addr.substring("wss://".length()).split("/")[0] + "/");
                    HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                    conn.setConnectTimeout(PRIMARY_TUNNEL_PROBE_TIMEOUT_MS);
                    conn.setReadTimeout(PRIMARY_TUNNEL_PROBE_TIMEOUT_MS);
                    conn.setRequestMethod("HEAD");
                    int code = conn.getResponseCode();
                    conn.disconnect();
                    // Tünel ayakta ama Mac kapalıysa Cloudflare 5xx döner.
                    if (code > 0 && code < 500) return true;
                    continue;
                }
                try (java.net.Socket socket = new java.net.Socket()) {
                    socket.connect(
                            new java.net.InetSocketAddress(addr, host.port),
                            PRIMARY_LAN_PROBE_TIMEOUT_MS);
                    return true;
                }
            } catch (Exception ignored) {
                // Bu adres ulaşılamaz; sonrakini dene.
            }
        }
        return false;
    }

    private boolean tryHost(HostConfig host) {
        List<String> candidates = orderedAddresses(host);
        List<String> tried = new ArrayList<>();
        try {
            for (String addr : candidates) {
                if (stopped) return false;
                tried.add(addr);
                if (connectAndRun(host, addr)) return true;
            }
            if (stopped) return false;
            for (String addr : discoverAddresses(host)) {
                if (stopped) return false;
                if (tried.contains(addr)) continue;
                tried.add(addr);
                if (connectAndRun(host, addr)) return true;
            }
        } catch (AuthRejectedException rejected) {
            authRejectedUntilMs.put(host.hostId, System.currentTimeMillis() + AUTH_REJECTED_COOLDOWN_MS);
        }
        return false;
    }

    private List<String> orderedAddresses(HostConfig host) {
        List<String> out = new ArrayList<>();
        String lastGood = lastGoodAddresses.get(host.hostId);
        if ((lastGood == null || lastGood.isEmpty()) && prefs != null) {
            String persisted = prefs.getLastGoodAddress(host.hostId);
            if (!persisted.isEmpty() && (persisted.startsWith("wss://") || host.addresses.contains(persisted))) {
                lastGood = persisted;
            }
        }
        if (lastGood != null && !lastGood.isEmpty()) out.add(lastGood);
        for (String a : host.addresses) {
            if (!out.contains(a)) out.add(a);
        }
        return out;
    }

    private boolean connectAndRun(HostConfig host, String address) throws AuthRejectedException {
        ActiveSession session = openChannelSession(host, address, CHANNEL);
        if (session == null) {
            // Eski masaüstü sürümü `heySovraWatch` kanalını henüz tanımıyorsa `heySovra` kanalına düş.
            session = openChannelSession(host, address, FALLBACK_LEGACY_CHANNEL);
        }
        if (session == null) return false;

        lastGoodAddresses.put(host.hostId, address);
        authRejectedUntilMs.remove(host.hostId);
        if (prefs != null) {
            prefs.setLastHostId(host.hostId);
            prefs.setLastHostName(host.hostName);
            prefs.setLastGoodAddress(host.hostId, address);
        }
        activeSession = session;
        connectionMode = CONN_WIFI_DIRECT;
        synchronized (connectWaitLock) {
            connectWaitLock.notifyAll();
        }
        notifyStatus(true, CONN_WIFI_DIRECT, host.hostName, host.hostName);

        try {
            session.runReadLoop();
        } catch (SocketTimeoutException ignored) {
        } catch (Exception ignored) {
        } finally {
            activeSession = null;
            session.dispose();
            session.ws.close(1000);
            connectionMode = CONN_OFFLINE;
            notifyStatus(false, CONN_OFFLINE, host.hostName, "Bağlantı yenileniyor");
        }
        return true;
    }

    private ActiveSession openChannelSession(HostConfig host, String address, String channelName)
            throws AuthRejectedException {
        boolean tunnel = address.startsWith("wss://");
        MiniWebSocket ws;
        try {
            ws = MiniWebSocket.connect(
                    HostConfig.urlFor(address, host.port),
                    tunnel ? TUNNEL_CONNECT_TIMEOUT_MS : LAN_CONNECT_TIMEOUT_MS);
        } catch (IOException | RuntimeException error) {
            return null;
        }
        try {
            return handshake(host, ws, channelName);
        } catch (UnsupportedChannelException unsupported) {
            ws.close(1000);
            return null;
        } catch (AuthRejectedException rejected) {
            ws.close(1000);
            throw rejected;
        } catch (Exception error) {
            ws.close(1000);
            return null;
        }
    }

    private ActiveSession handshake(HostConfig host, MiniWebSocket ws, String channelName)
            throws IOException, GeneralSecurityException, JSONException, UnsupportedChannelException {
        byte[] clientNonce = RemoteCrypto.randomBytes(RemoteCrypto.NONCE_BYTES);
        JSONObject hello = new JSONObject()
                .put("t", "hello")
                .put("v", 1)
                .put("deviceId", host.deviceId)
                .put("clientNonce", RemoteCrypto.base64UrlEncode(clientNonce));
        ws.sendText(hello.toString());

        MiniWebSocket.Message challengeMsg = ws.read();
        if (!challengeMsg.text) throw new IOException("expected challenge");
        JSONObject challenge = new JSONObject(challengeMsg.asText());
        if (!"challenge".equals(challenge.optString("t"))) throw new IOException("bad challenge");
        byte[] serverNonce = RemoteCrypto.base64UrlDecode(challenge.optString("serverNonce", ""));
        if (serverNonce == null || serverNonce.length != RemoteCrypto.NONCE_BYTES) {
            throw new IOException("bad server nonce");
        }

        RemoteCrypto.ClientKeys keys = RemoteCrypto.deriveClientKeys(host.secret, clientNonce, serverNonce);
        RemoteCrypto.Sealer sealer = new RemoteCrypto.Sealer(keys.send, RemoteCrypto.DIRECTION_C2S);
        RemoteCrypto.Opener opener = new RemoteCrypto.Opener(keys.receive, RemoteCrypto.DIRECTION_S2C);

        JSONObject auth = new JSONObject()
                .put("t", "auth")
                .put("v", 1)
                .put("deviceId", host.deviceId)
                .put("clientName", CLIENT_NAME)
                .put("platform", "wearos")
                .put("channel", channelName);
        ws.sendBinary(sealer.seal(auth.toString().getBytes(StandardCharsets.UTF_8)));

        MiniWebSocket.Message welcomeMsg;
        try {
            welcomeMsg = ws.read();
        } catch (MiniWebSocket.ClosedException closed) {
            if (closed.code == 4400) {
                throw new UnsupportedChannelException("channel rejected");
            }
            if (closed.code == 4401 || closed.code == 4403) {
                throw new AuthRejectedException("auth rejected");
            }
            throw closed;
        }
        if (welcomeMsg.text) {
            JSONObject errFrame = new JSONObject(welcomeMsg.asText());
            String code = errFrame.optString("code", "");
            if ("PROTOCOL".equals(code)) {
                throw new UnsupportedChannelException("channel unsupported");
            }
            throw new AuthRejectedException("auth rejected");
        }
        JSONObject welcome = new JSONObject(new String(opener.open(welcomeMsg.data), StandardCharsets.UTF_8));
        if (!"welcome".equals(welcome.optString("t"))) throw new IOException("bad welcome");
        if (!channelName.equals(welcome.optString("channel", ""))) {
            ws.close(1000);
            throw new UnsupportedChannelException("channel not echoed");
        }
        return new ActiveSession(host, ws, sealer, opener, channelName);
    }

    private List<String> discoverAddresses(HostConfig host) {
        String discoveryUrl = host.discoveryUrl;
        if (discoveryUrl == null || !discoveryUrl.startsWith("https://")) return Collections.emptyList();
        long now = System.currentTimeMillis();
        Long last = lastDiscoveryByHost.get(host.hostId);
        if (last != null && now - last < DISCOVERY_MIN_INTERVAL_MS) return Collections.emptyList();
        lastDiscoveryByHost.put(host.hostId, now);
        HttpURLConnection conn = null;
        try {
            String reqUrl = discoveryUrl;
            if (reqUrl.contains("://gist.githubusercontent.com/") && !reqUrl.contains("?")) {
                reqUrl = reqUrl + "?t=" + (now / 15_000L);
            }
            conn = (HttpURLConnection) new URL(reqUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(DISCOVERY_TIMEOUT_MS);
            conn.setReadTimeout(DISCOVERY_TIMEOUT_MS);
            conn.setUseCaches(false);
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) return Collections.emptyList();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (InputStream in = conn.getInputStream()) {
                byte[] buf = new byte[4096];
                int read;
                while ((read = in.read(buf)) != -1) {
                    if (out.size() + read > DISCOVERY_MAX_BYTES) break;
                    out.write(buf, 0, read);
                }
            }
            return parseDiscovery(new String(out.toByteArray(), StandardCharsets.UTF_8), host.hostId);
        } catch (Exception ignored) {
            return Collections.emptyList();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static List<String> parseDiscovery(String body, String hostId) {
        try {
            JSONObject root = new JSONObject(body);
            JSONObject doc = root;
            JSONObject files = root.optJSONObject("files");
            if (files != null) {
                JSONObject file = files.optJSONObject("sovra-endpoints.json");
                if (file != null) {
                    String content = file.optString("content", "");
                    if (content.isEmpty()) return Collections.emptyList();
                    doc = new JSONObject(content);
                }
            }
            JSONObject hosts = doc.optJSONObject("hosts");
            if (hosts == null) return Collections.emptyList();
            JSONObject host = hosts.optJSONObject(hostId);
            if (host == null) return Collections.emptyList();
            List<String> out = new ArrayList<>();
            String tunnel = host.optString("tunnelUrl", "").trim();
            if (!tunnel.isEmpty() && !tunnel.startsWith("ws://")) out.add(tunnel);
            JSONArray raw = host.optJSONArray("addresses");
            if (raw != null) {
                for (int i = 0; i < raw.length() && out.size() < 6; i++) {
                    String v = raw.optString(i, "").trim();
                    if (!v.isEmpty() && !v.startsWith("ws://") && !out.contains(v)) out.add(v);
                }
            }
            return out;
        } catch (JSONException ignored) {
            return Collections.emptyList();
        }
    }

    private void sleep(long ms) {
        synchronized (sleepLock) {
            long until = System.currentTimeMillis() + ms;
            while (!stopped && !wakeRequested) {
                long left = until - System.currentTimeMillis();
                if (left <= 0) break;
                try {
                    sleepLock.wait(left);
                } catch (InterruptedException ignored) {
                    return;
                }
            }
            wakeRequested = false;
        }
    }

    private void notifyStatus(boolean connected, String mode, String hostName, String detail) {
        if (statusListener == null) return;
        try {
            statusListener.onConnectionState(connected, mode, hostName, detail);
        } catch (Throwable ignored) {
        }
    }

    private void dispatchTaskAnnouncement(
            String messageId,
            String projectName,
            String taskTitle,
            String conversationId,
            String summaryText,
            String audioBase64,
            String audioMimeType) {
        if (eventListener == null || stopped || eventExecutor.isShutdown()) return;
        eventExecutor.execute(() -> {
            if (stopped) return;
            EventListener l = this.eventListener;
            if (l == null) return;
            try {
                l.onTaskAnnouncement(
                        messageId, projectName, taskTitle, conversationId, summaryText, audioBase64, audioMimeType);
            } catch (Throwable ignored) {
            }
        });
    }

    static List<WatchTaskItem> extractTrackedTasksFromStateContainer(JSONObject payload) {
        if (payload == null) return Collections.emptyList();
        JSONArray direct = payload.optJSONArray("trackedTasks");
        if (direct != null) return WatchTaskItem.parseList(direct);
        JSONObject state = payload.optJSONObject("state");
        if (state != null) {
            JSONArray inState = state.optJSONArray("trackedTasks");
            if (inState != null) return WatchTaskItem.parseList(inState);
        }
        JSONObject data = payload.optJSONObject("data");
        if (data != null) return extractTrackedTasksFromStateContainer(data);
        return Collections.emptyList();
    }

    public static VoiceResponse parseVoiceClipResponse(JSONObject raw, String hostId) {
        if (raw == null) return VoiceResponse.failure("Boş yanıt");
        JSONObject payload = unwrapResultData(raw);
        if (payload == null) {
            return VoiceResponse.failure(extractErrorMessage(raw));
        }
        String transcript = payload.optString("transcript", "");
        boolean wakeDetected = payload.optBoolean("wakeDetected", false);
        String commandText = payload.optString("commandText", "");
        JSONObject replyObj = payload.optJSONObject("reply");
        String reply = replyObj != null ? replyObj.optString("text", "") : payload.optString("reply", "");
        String audioBase64 = payload.optString("audioBase64", "");
        if (audioBase64.isEmpty() && replyObj != null) audioBase64 = replyObj.optString("audioBase64", "");
        String audioMimeType = payload.optString("audioMimeType", "");
        if (audioMimeType.isEmpty() && replyObj != null) audioMimeType = replyObj.optString("audioMimeType", "");
        boolean sessionEnded = payload.optBoolean("sessionEnded", false)
                || (replyObj != null && "end_conversation".equals(replyObj.optString("intent", "")));
        JSONObject dispatched = replyObj != null ? replyObj.optJSONObject("dispatchedTask") : null;
        if (dispatched == null) dispatched = payload.optJSONObject("dispatchedTask");
        String convId = dispatched != null ? dispatched.optString("conversationId", "") : "";
        String projectName = dispatched != null ? dispatched.optString("projectName", "") : "";
        String taskTitle = dispatched != null ? dispatched.optString("taskTitle", "") : "";
        String actionKind = dispatched != null ? dispatched.optString("actionKind", "dispatched") : "";
        List<WatchTaskItem> tracked = extractTrackedTasksFromStateContainer(payload);
        VoiceResponse parsed = new VoiceResponse(
                true,
                false,
                "",
                hostId,
                transcript,
                wakeDetected,
                commandText,
                reply,
                audioBase64,
                audioMimeType,
                convId,
                sessionEnded,
                projectName,
                taskTitle,
                actionKind,
                tracked);
        // Sahip-ses kilidi: masaüstü sesi reddettiyse transcript boş gelir; mevcut boş akış yeterli.
        parsed.speakerRejected = payload.optBoolean("speakerRejected", false);
        return parsed;
    }

    public static VoiceResponse parseSendMessageResponse(JSONObject raw, String hostId, String userText) {
        if (raw == null) return VoiceResponse.failure("Boş yanıt");
        JSONObject payload = unwrapResultData(raw);
        if (payload == null) {
            return VoiceResponse.failure(extractErrorMessage(raw));
        }
        JSONObject msgObj = payload.optJSONObject("message");
        String reply = msgObj != null ? msgObj.optString("text", "") : payload.optString("reply", "");
        String audioBase64 = msgObj != null ? msgObj.optString("audioBase64", "") : payload.optString("audioBase64", "");
        String audioMimeType = msgObj != null ? msgObj.optString("audioMimeType", "") : payload.optString("audioMimeType", "");
        boolean sessionEnded = payload.optBoolean("sessionEnded", false)
                || (msgObj != null && "end_conversation".equals(msgObj.optString("intent", "")));
        JSONObject dispatched = msgObj != null ? msgObj.optJSONObject("dispatchedTask") : null;
        if (dispatched == null) dispatched = payload.optJSONObject("dispatchedTask");
        String convId = dispatched != null ? dispatched.optString("conversationId", "") : "";
        String projectName = dispatched != null ? dispatched.optString("projectName", "") : "";
        String taskTitle = dispatched != null ? dispatched.optString("taskTitle", "") : "";
        String actionKind = dispatched != null ? dispatched.optString("actionKind", "dispatched") : "";
        List<WatchTaskItem> tracked = extractTrackedTasksFromStateContainer(payload);
        VoiceResponse parsed = new VoiceResponse(
                true,
                false,
                "",
                hostId,
                userText,
                false,
                userText,
                reply,
                audioBase64,
                audioMimeType,
                convId,
                sessionEnded,
                projectName,
                taskTitle,
                actionKind,
                tracked);
        // Sahip-ses kilidi: ses sahibin değilse mesaj metni boş, ses yok; saat sessizce beklemeye döner.
        parsed.speakerRejected = payload.optBoolean("speakerRejected", false);
        return parsed;
    }

    private static JSONObject unwrapResultData(JSONObject raw) {
        if (raw.has("success") && raw.opt("success") instanceof Boolean) {
            if (!raw.optBoolean("success")) return null;
            JSONObject data = raw.optJSONObject("data");
            return data != null ? data : raw;
        }
        return raw;
    }

    private static String extractErrorMessage(JSONObject raw) {
        JSONObject err = raw.optJSONObject("error");
        return err != null ? err.optString("message", "İşlem reddedildi") : "İşlem reddedildi";
    }

    private final class ActiveSession {
        final HostConfig host;
        final MiniWebSocket ws;
        final RemoteCrypto.Sealer sealer;
        final RemoteCrypto.Opener opener;
        final String channelName;
        final AtomicInteger nextId = new AtomicInteger(1);
        final Map<String, CompletableFuture<JSONObject>> pending = new ConcurrentHashMap<>();
        final ScheduledExecutorService pinger = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "sovra-watch-ping");
            t.setDaemon(true);
            return t;
        });
        volatile boolean closed = false;
        volatile String eventsAttachId = "";
        ScheduledFuture<?> pingTask;

        ActiveSession(
                HostConfig host,
                MiniWebSocket ws,
                RemoteCrypto.Sealer sealer,
                RemoteCrypto.Opener opener,
                String channelName) {
            this.host = host;
            this.ws = ws;
            this.sealer = sealer;
            this.opener = opener;
            this.channelName = channelName;
        }

        void runReadLoop() throws Exception {
            ws.setReadTimeout(IDLE_TIMEOUT_MS);
            pingTask = pinger.scheduleWithFixedDelay(() -> {
                try {
                    sendEnvelope(new JSONObject().put("t", "ping"));
                } catch (Throwable ignored) {
                    ws.close(1000);
                }
            }, PING_INTERVAL_MS, PING_INTERVAL_MS, TimeUnit.MILLISECONDS);

            subscribeToEvents();
            requestInitialStateAsync();

            while (!stopped && !closed) {
                MiniWebSocket.Message msg = ws.read();
                if (msg.text) throw new IOException("unexpected text frame");
                JSONObject envelope = new JSONObject(new String(opener.open(msg.data), StandardCharsets.UTF_8));
                String type = envelope.optString("t");
                if ("ping".equals(type)) {
                    sendEnvelope(new JSONObject().put("t", "pong"));
                } else if ("wire".equals(type)) {
                    JSONObject wire = envelope.optJSONObject("m");
                    if (wire != null) handleWire(wire);
                }
            }
        }

        private void subscribeToEvents() {
            String attachId = "w" + nextId.getAndIncrement();
            eventsAttachId = attachId;
            try {
                JSONObject attachWire = new JSONObject()
                        .put("kind", "attach")
                        .put("id", attachId)
                        .put("topic", EVENTS_TOPIC);
                sendEnvelope(new JSONObject().put("t", "wire").put("m", attachWire));
            } catch (Throwable ignored) {
            }
        }

        private void requestInitialStateAsync() {
            if (!CHANNEL.equals(channelName)) return;
            Thread t = new Thread(() -> {
                try {
                    JSONObject stateObj = call(GET_STATE_PATH, new JSONObject().put("channel", "mobile"), STATE_RPC_TIMEOUT_MS);
                    List<WatchTaskItem> tasks = extractTrackedTasksFromStateContainer(stateObj);
                    persistTrackedTasksIfPresent(tasks);
                } catch (Throwable ignored) {
                }
            }, "sovra-watch-init-state");
            t.setDaemon(true);
            t.start();
        }

        private void handleWire(JSONObject wire) {
            String kind = wire.optString("kind", "");
            if ("result".equals(kind)) {
                String id = wire.optString("id", "");
                if (!id.isEmpty() && id.equals(eventsAttachId)) return;
                CompletableFuture<JSONObject> future = pending.remove(id);
                if (future == null) return;
                if (wire.optBoolean("ok", false)) {
                    JSONObject value = wire.optJSONObject("value");
                    future.complete(value != null ? value : new JSONObject());
                } else {
                    String msg = wire.optString("message", wire.optString("code", "RPC hatası"));
                    future.completeExceptionally(new IllegalStateException(msg));
                }
                return;
            }
            if ("update".equals(kind)) {
                if (!EVENTS_TOPIC.equals(wire.optString("topic", ""))) return;
                JSONObject update = wire.optJSONObject("update");
                JSONObject delta = update != null ? update.optJSONObject("delta") : null;
                JSONObject event = delta != null ? delta.optJSONObject("event") : null;
                if (event == null) event = delta;
                if (event == null) return;

                List<WatchTaskItem> liveTasks = extractTrackedTasksFromStateContainer(event);
                if (!liveTasks.isEmpty()) {
                    persistTrackedTasksIfPresent(liveTasks);
                }

                if (!event.optBoolean("announcement", false)) return;
                String eventType = event.optString("type", "");
                // Ses sentezlendiyse `audio` olayında hem ses hem görev bilgisi gelir; TTS kapalıysa `reply` yedeğini işle.
                if (!"audio".equals(eventType)) return;

                String messageId = event.optString("messageId", "");
                String audioBase64 = event.optString("audioBase64", "");
                String audioMimeType = event.optString("audioMimeType", "audio/wav");
                String summaryText = event.optString("announcementText", "");
                JSONObject dispatched = event.optJSONObject("dispatchedTask");
                if (dispatched == null) {
                    JSONObject msgObj = event.optJSONObject("message");
                    if (msgObj != null) dispatched = msgObj.optJSONObject("dispatchedTask");
                }
                String projectName = dispatched != null ? dispatched.optString("projectName", "") : "";
                String taskTitle = dispatched != null ? dispatched.optString("taskTitle", "") : "";
                String convId = dispatched != null ? dispatched.optString("conversationId", "") : "";
                if (audioBase64.trim().isEmpty() && summaryText.trim().isEmpty()) return;
                dispatchTaskAnnouncement(
                        messageId, projectName, taskTitle, convId, summaryText, audioBase64, audioMimeType);
            }
        }

        JSONObject call(String path, JSONObject input, long timeoutMs) throws Exception {
            if (closed) throw new IOException("session closed");
            String id = "w" + nextId.getAndIncrement();
            CompletableFuture<JSONObject> future = new CompletableFuture<>();
            pending.put(id, future);
            try {
                JSONObject wire = new JSONObject()
                        .put("kind", "call")
                        .put("id", id)
                        .put("path", path)
                        .put("input", input);
                sendEnvelope(new JSONObject().put("t", "wire").put("m", wire));
                return future.get(timeoutMs, TimeUnit.MILLISECONDS);
            } finally {
                pending.remove(id);
            }
        }

        private void sendEnvelope(JSONObject envelope) throws IOException, GeneralSecurityException {
            synchronized (this) {
                ws.sendBinary(sealer.seal(envelope.toString().getBytes(StandardCharsets.UTF_8)));
            }
        }

        void closeAsync() {
            closed = true;
            Thread closer = new Thread(() -> ws.close(1000), "sovra-watch-close");
            closer.setDaemon(true);
            closer.start();
        }

        void dispose() {
            closed = true;
            if (pingTask != null) pingTask.cancel(false);
            pinger.shutdownNow();
            IOException disconnect = new IOException("disconnected");
            for (CompletableFuture<JSONObject> f : pending.values()) {
                f.completeExceptionally(disconnect);
            }
            pending.clear();
        }
    }
}
