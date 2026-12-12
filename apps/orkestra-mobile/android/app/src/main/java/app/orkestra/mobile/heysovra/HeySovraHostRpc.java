package app.orkestra.mobile.heysovra;

import android.content.Context;
import android.util.Log;
import app.orkestra.mobile.agentnotify.HostConfig;
import app.orkestra.mobile.agentnotify.MiniWebSocket;
import app.orkestra.mobile.agentnotify.RemoteCrypto;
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
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Ekran kapalıyken (WebView kapalı olsa dahi) masaüstüne `channel: "heySovra"` üzerinden
 * kalıcı ve otomatik yeniden bağlanan şifreli RPC istemcisi.
 * Paralel (Happy-Eyeballs) adres denemesi, bilgisayar başına unsupported/auth soğuması
 * ve çoklu bilgisayar (Mac ↔ Huawei) hızlı geçişi destekler.
 */
public final class HeySovraHostRpc {
    private static final String TAG = "HeySovraRpc";
    public static final String CHANNEL = "heySovra";
    public static final String EVENTS_TOPIC = "heySovra.events";
    public static final String PROCESS_VOICE_CLIP_PATH = "heySovra.processVoiceClip";
    public static final String SEND_MESSAGE_PATH = "heySovra.sendMessage";
    public static final String CLAIM_WAKE_PATH = "heySovra.claimWake";
    public static final String VERIFY_SPEAKER_PATH = "heySovra.verifySpeaker";
    public static final String CANCEL_LISTEN_PATH = "heySovra.cancelListen";
    public static final String RESOLVE_CONFIRMATION_PATH = "heySovra.resolveConfirmation";
    public static final String RESOLVE_AGENT_PERMISSION_PATH = "heySovra.resolveAgentPermission";
    public static final int MAX_PCM_BASE64_LENGTH = 2_400_000;
    /** Sahip-ses doğrulaması: 16 kHz mono PCM16 örnekleme hızı. */
    public static final int SPEAKER_PCM_SAMPLE_RATE = 16_000;
    /** claimWake'e eklenen uyanma sesi üst sınırı (≈3 sn). */
    public static final int MAX_WAKE_VOICE_PCM_BYTES = SPEAKER_PCM_SAMPLE_RATE * 2 * 3;
    /** sendMessage'a eklenen komut sesi üst sınırı (≈12 sn). */
    public static final int MAX_COMMAND_VOICE_PCM_BYTES = SPEAKER_PCM_SAMPLE_RATE * 2 * 12;
    /** Doğrulamaya yetmeyecek kadar kısa (≈200 ms altı) ses eklenmez. */
    static final int MIN_SPEAKER_PCM_BYTES = SPEAKER_PCM_SAMPLE_RATE * 2 / 5;

    public static final String STATE_CONNECTED = "connected";
    public static final String STATE_OFFLINE = "offline";
    public static final String STATE_UNSUPPORTED = "unsupported";
    public static final String STATE_STOPPED = "stopped";

    private static final String CLIENT_NAME = "Android (Hey Sovra)";
    private static final long PING_INTERVAL_MS = 25_000L;
    private static final int IDLE_TIMEOUT_MS = 70_000;
    static final int LAN_CONNECT_TIMEOUT_MS = 2_000;
    static final int TUNNEL_CONNECT_TIMEOUT_MS = 3_500;
    static final long TUNNEL_STAGGER_DELAY_MS = 250L;
    static final long DIAL_RACE_TIMEOUT_MS = 3_800L;
    private static final int DISCOVERY_TIMEOUT_MS = 3_500;
    private static final int DISCOVERY_MAX_BYTES = 256 * 1024;
    private static final long DISCOVERY_MIN_INTERVAL_MS = 15_000L;
    static final long UNSUPPORTED_RETRY_MS = 30 * 60_000L;
    static final long AUTH_REJECTED_COOLDOWN_MS = 5 * 60_000L;
    // Masaüstü sesli tur üst süresi 26 sn; istemci ondan biraz uzun bekler ki takılan tur
    // "zaman aşımı" hatası yerine masaüstünün düzgün cevabıyla bitsin.
    private static final long COMMAND_RPC_TIMEOUT_MS = 30_000L;
    private static final long WAKE_CHECK_RPC_TIMEOUT_MS = 15_000L;
    private static final long CLAIM_WAKE_RPC_TIMEOUT_MS = 1_500L;
    // Uyanma sesi eklenince masaüstü ses izini de doğrular; yükleme + doğrulama için biraz pay.
    // Süre aşılırsa eskisi gibi izin verilir (fail-open).
    private static final long CLAIM_WAKE_WITH_VOICE_RPC_TIMEOUT_MS = 2_500L;
    private static final long LONG_BACKOFF_POWER_SAVE_THRESHOLD_MS = 8_000L;
    private static final long[] BACKOFF_MS = {1_500, 3_000, 8_000, 20_000, 45_000, 90_000};

    public interface StatusListener {
        void onConnectionState(boolean connected, String hostId, String state, String detail);
    }

    public interface EventListener {
        void onAnnouncementAudio(String messageId, String audioBase64, String audioMimeType, String text);

        default void onAudioChunk(AudioChunkEvent chunk) {}

        default void onReplyAutoRelisten(String messageId, boolean autoRelisten) {}

        default void onReplyDelta(String turnId, String text) {}

        default void onApprovalStateChanged(ApprovalStateSnapshot snapshot) {}

        default void onClientAction(HeySovraPhoneActions.ClientAction action) {}

        default void onClientAction(String messageId, HeySovraPhoneActions.ClientAction action) {
            onClientAction(action);
        }
    }

    /** Wave 3 sözleşmesi: akışlı (chunked) TTS ses parçası ve autoRelisten meta verisi. */
    public static final class AudioChunkEvent {
        public final String messageId;
        public final String turnId;
        public final String audioBase64;
        public final String audioMimeType;
        public final String text;
        public final boolean announcement;
        public final int chunkIndex;
        public final int chunkCount;
        public final boolean isFinalChunk;
        public final boolean autoRelisten;

        public AudioChunkEvent(
                String messageId,
                String turnId,
                String audioBase64,
                String audioMimeType,
                String text,
                boolean announcement,
                int chunkIndex,
                int chunkCount,
                boolean isFinalChunk,
                boolean autoRelisten) {
            this.messageId = messageId == null ? "" : messageId.trim();
            this.turnId = turnId == null ? "" : turnId.trim();
            this.audioBase64 = audioBase64 == null ? "" : audioBase64.trim();
            this.audioMimeType = (audioMimeType == null || audioMimeType.trim().isEmpty())
                    ? "audio/wav"
                    : audioMimeType.trim();
            this.text = text == null ? "" : text.trim();
            this.announcement = announcement;
            this.chunkIndex = chunkIndex;
            this.chunkCount = Math.max(0, chunkCount);
            this.isFinalChunk = isFinalChunk;
            this.autoRelisten = autoRelisten;
        }

        public String effectiveTurnKey() {
            if (!turnId.isEmpty()) return turnId;
            if (!messageId.isEmpty()) return messageId;
            return "default";
        }
    }

    /** Wave 2 sözleşmesi: `HeySovraPendingConfirmation`. */
    public static final class PendingConfirmation {
        public final String id;
        public final String actionType;
        public final String summary;
        public final long createdAt;
        public final long expiresAt;

        public PendingConfirmation(
                String id, String actionType, String summary, long createdAt, long expiresAt) {
            this.id = id == null ? "" : id.trim();
            this.actionType = actionType == null ? "" : actionType.trim();
            this.summary = summary == null ? "" : summary.trim();
            this.createdAt = createdAt;
            this.expiresAt = expiresAt;
        }

        public static PendingConfirmation fromJson(JSONObject obj) {
            if (obj == null) return null;
            String id = obj.optString("id", "").trim();
            String summary = obj.optString("summary", "").trim();
            if (id.isEmpty() || summary.isEmpty()) return null;
            return new PendingConfirmation(
                    id,
                    obj.optString("actionType", ""),
                    summary,
                    obj.optLong("createdAt", 0L),
                    obj.optLong("expiresAt", 0L));
        }
    }

    /** Wave 2 sözleşmesi: `HeySovraPendingPermission`. */
    public static final class PendingPermission {
        public final String requestId;
        public final String conversationId;
        public final String projectName;
        public final String title;
        public final String detail;
        public final long createdAt;

        public PendingPermission(
                String requestId,
                String conversationId,
                String projectName,
                String title,
                String detail,
                long createdAt) {
            this.requestId = requestId == null ? "" : requestId.trim();
            this.conversationId = conversationId == null ? "" : conversationId.trim();
            this.projectName = projectName == null ? "" : projectName.trim();
            this.title = title == null ? "" : title.trim();
            this.detail = detail == null ? "" : detail.trim();
            this.createdAt = createdAt;
        }

        public static PendingPermission fromJson(JSONObject obj) {
            if (obj == null) return null;
            String requestId = obj.optString("requestId", "").trim();
            String conversationId = obj.optString("conversationId", "").trim();
            String title = obj.optString("title", "").trim();
            if (requestId.isEmpty() || conversationId.isEmpty()) return null;
            return new PendingPermission(
                    requestId,
                    conversationId,
                    obj.optString("projectName", ""),
                    title.isEmpty() ? "Ajan izin isteği" : title,
                    obj.optString("detail", ""),
                    obj.optLong("createdAt", 0L));
        }
    }

    /** `HeySovraState` içindeki bekleyen güvenlik onayı ve ajan izin istekleri özeti. */
    public static final class ApprovalStateSnapshot {
        public final PendingConfirmation pendingConfirmation;
        public final List<PendingPermission> pendingPermissions;

        public ApprovalStateSnapshot(
                PendingConfirmation pendingConfirmation,
                List<PendingPermission> pendingPermissions) {
            this.pendingConfirmation = pendingConfirmation;
            this.pendingPermissions = pendingPermissions == null
                    ? Collections.emptyList()
                    : Collections.unmodifiableList(new ArrayList<>(pendingPermissions));
        }

        public static ApprovalStateSnapshot empty() {
            return new ApprovalStateSnapshot(null, Collections.emptyList());
        }

        public boolean hasAny() {
            return pendingConfirmation != null || !pendingPermissions.isEmpty();
        }
    }

    public interface PowerHintListener {
        /** Uzun çevrimdışı geri çekilme uykusuna girerken true, uyanırken/bağlanırken false döner. */
        void onBackoffSleepChanged(boolean sleeping);
    }

    interface HostProvider {
        List<HostConfig> resolveHosts();
    }

    interface LastConnectedHostStore {
        String getLastConnectedHostId();
        void setLastConnectedHostId(String hostId);

        default String getPreferredHostId() {
            return "";
        }

        default String getLastGoodAddress(String hostId) {
            return "";
        }

        default void setLastGoodAddress(String hostId, String address) {}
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

    static final class DiscoveryResult {
        final List<String> addresses;
        final int port;

        DiscoveryResult(List<String> addresses, int port) {
            this.addresses = addresses == null ? Collections.emptyList() : addresses;
            this.port = port;
        }

        static DiscoveryResult empty() {
            return new DiscoveryResult(Collections.emptyList(), 0);
        }
    }

    public static final class ClaimWakeResult {
        public final boolean granted;
        public final String owner;
        public final boolean unsupported;
        /** Masaüstünde "yalnız benim sesim" kilidi açık ve kayıtlı ses izi var. */
        public final boolean speakerLockEnabled;
        /** Uyanma sesi sahibin sesi değil; masaüstü bu uyanmayı reddetti. */
        public final boolean speakerRejected;

        ClaimWakeResult(boolean granted, String owner, boolean unsupported) {
            this(granted, owner, unsupported, false, false);
        }

        ClaimWakeResult(
                boolean granted,
                String owner,
                boolean unsupported,
                boolean speakerLockEnabled,
                boolean speakerRejected) {
            this.granted = granted;
            this.owner = owner == null ? "" : owner;
            this.unsupported = unsupported;
            this.speakerLockEnabled = speakerLockEnabled;
            this.speakerRejected = speakerRejected;
        }

        static ClaimWakeResult grantedFallback() {
            return new ClaimWakeResult(true, "", true);
        }
    }

    public static final class VoiceClipResponse {
        public final boolean ok;
        public final boolean offline;
        public final boolean unsupported;
        public final String error;
        public final String hostId;
        public final String transcript;
        public final boolean wakeDetected;
        public final String commandText;
        public final String reply;
        public final String replyMessageId;
        public final String audioBase64;
        public final String audioMimeType;
        public final String conversationId;
        public final boolean sessionEnded;
        public final boolean autoRelisten;
        /** TV kumanda turu: cevap sesli okunmaz, kısa titreşimle onaylanıp hemen dinlenir. */
        public boolean remoteMode = false;
        /** Ses sahibin sesi değil: masaüstü cevap üretmedi; istemci sessizce dinlemeye döner. */
        public boolean speakerRejected = false;
        public final String dispatchedProjectName;
        public final String dispatchedTaskTitle;
        public final HeySovraPhoneActions.ClientAction clientAction;
        public final PendingConfirmation pendingConfirmation;
        public final List<PendingPermission> pendingPermissions;

        private VoiceClipResponse(
                boolean ok,
                boolean offline,
                boolean unsupported,
                String error,
                String hostId,
                String transcript,
                boolean wakeDetected,
                String commandText,
                String reply,
                String replyMessageId,
                String audioBase64,
                String audioMimeType,
                String conversationId,
                boolean sessionEnded,
                boolean autoRelisten,
                String dispatchedProjectName,
                String dispatchedTaskTitle,
                HeySovraPhoneActions.ClientAction clientAction,
                PendingConfirmation pendingConfirmation,
                List<PendingPermission> pendingPermissions) {
            this.ok = ok;
            this.offline = offline;
            this.unsupported = unsupported;
            this.error = error == null ? "" : error;
            this.hostId = hostId == null ? "" : hostId;
            this.transcript = transcript == null ? "" : transcript;
            this.wakeDetected = wakeDetected;
            this.commandText = commandText == null ? "" : commandText;
            this.reply = reply == null ? "" : reply;
            this.replyMessageId = replyMessageId == null ? "" : replyMessageId;
            this.audioBase64 = audioBase64 == null ? "" : audioBase64;
            this.audioMimeType = audioMimeType == null ? "" : audioMimeType;
            this.conversationId = conversationId == null ? "" : conversationId;
            this.sessionEnded = sessionEnded;
            this.autoRelisten = autoRelisten;
            this.dispatchedProjectName = dispatchedProjectName == null ? "" : dispatchedProjectName;
            this.dispatchedTaskTitle = dispatchedTaskTitle == null ? "" : dispatchedTaskTitle;
            this.clientAction = clientAction;
            this.pendingConfirmation = pendingConfirmation;
            this.pendingPermissions = pendingPermissions == null
                    ? Collections.emptyList()
                    : Collections.unmodifiableList(new ArrayList<>(pendingPermissions));
        }

        static VoiceClipResponse offline(String message) {
            return new VoiceClipResponse(
                    false, true, false, message, "", "", false, "", "", "", "", "", "", false, false, "", "",
                    null, null, Collections.emptyList());
        }

        static VoiceClipResponse unsupported(String message) {
            return new VoiceClipResponse(
                    false, false, true, message, "", "", false, "", "", "", "", "", "", false, false, "", "",
                    null, null, Collections.emptyList());
        }

        static VoiceClipResponse failure(String message) {
            return new VoiceClipResponse(
                    false, false, false, message, "", "", false, "", "", "", "", "", "", false, false, "", "",
                    null, null, Collections.emptyList());
        }
    }

    private static final class DialWinner {
        final String address;
        final ActiveSession session;

        DialWinner(String address, ActiveSession session) {
            this.address = address;
            this.session = session;
        }
    }

    private final HostProvider hostProvider;
    private final StatusListener statusListener;
    private final LastConnectedHostStore lastConnectedHostStore;
    private final Object sleepLock = new Object();
    private final Object connectWaitLock = new Object();
    private final Map<String, String> lastGoodAddresses = new ConcurrentHashMap<>();
    private final Map<String, List<String>> dynamicAddressesByHost = new ConcurrentHashMap<>();
    private final Map<String, Integer> dynamicPortByHost = new ConcurrentHashMap<>();
    private final Map<String, String> hostNamesByHost = new ConcurrentHashMap<>();
    private final Map<String, Long> lastDiscoveryByHost = new ConcurrentHashMap<>();
    private final Map<String, Long> authRejectedUntilMs = new ConcurrentHashMap<>();
    private final Map<String, Long> unsupportedUntilMs = new ConcurrentHashMap<>();

    private volatile ExecutorService eventExecutor;
    private volatile ExecutorService dialExecutor;
    private volatile EventListener eventListener;
    private volatile PowerHintListener powerHintListener;
    private volatile boolean stopped = false;
    private volatile boolean wakeRequested = false;
    private volatile boolean reloadRequested = false;
    private volatile String lastConnectedHostId = "";
    private volatile String preferredHostId = "";
    private volatile String connectionState = STATE_OFFLINE;
    private volatile ActiveSession activeSession;
    private Thread loopThread;

    public HeySovraHostRpc(Context context, StatusListener statusListener) {
        this(
                () -> HeySovraPrefs.resolveHosts(context.getApplicationContext()),
                statusListener,
                new LastConnectedHostStore() {
                    private final HeySovraPrefs prefs = new HeySovraPrefs(context.getApplicationContext());

                    @Override
                    public String getLastConnectedHostId() {
                        return prefs.getLastConnectedHostId();
                    }

                    @Override
                    public void setLastConnectedHostId(String hostId) {
                        prefs.setLastConnectedHostId(hostId);
                    }

                    @Override
                    public String getPreferredHostId() {
                        return prefs.getPreferredHostId();
                    }

                    @Override
                    public String getLastGoodAddress(String hostId) {
                        return prefs.getLastGoodAddress(hostId);
                    }

                    @Override
                    public void setLastGoodAddress(String hostId, String address) {
                        prefs.setLastGoodAddress(hostId, address);
                    }
                });
    }

    HeySovraHostRpc(HostProvider hostProvider, StatusListener statusListener) {
        this(hostProvider, statusListener, null);
    }

    HeySovraHostRpc(
            HostProvider hostProvider,
            StatusListener statusListener,
            LastConnectedHostStore lastConnectedHostStore) {
        this.hostProvider = hostProvider;
        this.statusListener = statusListener;
        this.lastConnectedHostStore = lastConnectedHostStore;
        loadStoredHostPreferences();
    }

    // --- Yedek bilgisayardan (Huawei) ana bilgisayara (Mac) geri dönüş ---

    private static final long PRIMARY_PROBE_INTERVAL_MS = 15_000L;
    private static final int PRIMARY_PROBE_TIMEOUT_MS = 1_500;
    private static final int PRIMARY_TUNNEL_PROBE_TIMEOUT_MS = 3_000;
    private Thread primaryProbeThread;

    /**
     * Ana bilgisayar her zaman adı Mac olan bilgisayardır (yoksa listedeki ilk). Sesli asistan için
     * kullanıcı seçimi yoktur: Huawei yalnızca Mac'e ulaşılamadığında yedek olarak kullanılır.
     */
    static HostConfig pickPrimaryHost(List<HostConfig> hosts, String ignoredPreferredHostId) {
        if (hosts == null || hosts.isEmpty()) return null;
        for (HostConfig h : hosts) {
            if (isMacHost(h)) return h;
        }
        return hosts.get(0);
    }

    static boolean isMacHost(HostConfig host) {
        return host != null
                && host.hostName != null
                && host.hostName.toLowerCase(java.util.Locale.ROOT).contains("mac");
    }

    /** Mac'leri öne alır, diğer bilgisayarların sırasını korur. */
    public static List<HostConfig> orderMacFirst(List<HostConfig> hosts) {
        List<HostConfig> out = new ArrayList<>();
        if (hosts == null) return out;
        for (HostConfig h : hosts) {
            if (isMacHost(h)) out.add(h);
        }
        for (HostConfig h : hosts) {
            if (h != null && !out.contains(h)) out.add(h);
        }
        return out;
    }

    private synchronized void ensurePrimaryProbe() {
        if (primaryProbeThread != null && primaryProbeThread.isAlive()) return;
        Thread t = new Thread(this::primaryProbeLoop, "heysovra-primary-probe");
        t.setDaemon(true);
        t.setPriority(Thread.MIN_PRIORITY);
        primaryProbeThread = t;
        t.start();
    }

    /**
     * Yedek bilgisayara bağlıyken ana bilgisayarın geri gelip gelmediğini düzenli yoklar; ulaşılabilir
     * ve o an süren bir istek yoksa oturumu kapatıp ana bilgisayara yeniden bağlanır.
     */
    private void primaryProbeLoop() {
        while (!stopped) {
            try {
                Thread.sleep(PRIMARY_PROBE_INTERVAL_MS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
                return;
            }
            ActiveSession session = activeSession;
            if (session == null || session.closed) continue;
            List<HostConfig> hosts;
            try {
                hosts = hostProvider.resolveHosts();
            } catch (RuntimeException error) {
                continue;
            }
            if (hosts == null || hosts.size() < 2) continue;
            HostConfig primary = pickPrimaryHost(hosts, preferredHostId);
            if (primary == null || primary.hostId.equals(session.host.hostId)) continue;
            if (!session.pending.isEmpty()) continue;
            if (!isPrimaryReachable(primary)) continue;
            logI("Primary host reachable again; switching back host=" + primary.hostName
                    + " from=" + session.host.hostName);
            lastConnectedHostId = primary.hostId;
            if (lastConnectedHostStore != null) {
                try {
                    lastConnectedHostStore.setLastConnectedHostId(primary.hostId);
                } catch (RuntimeException ignored) {
                }
            }
            try {
                session.ws.close(1000);
            } catch (Throwable ignored) {
            }
        }
    }

    private boolean isPrimaryReachable(HostConfig primary) {
        int port = effectivePort(primary);
        for (String addr : orderedAddresses(primary)) {
            if (addr == null || addr.isEmpty()) continue;
            if (addr.startsWith("wss://")) {
                // Tünel: Cloudflare her zaman bağlantı kabul eder; Mac'in gerçekten ayakta olduğunu
                // HTTP yanıtıyla anla (Mac kapalıysa tünel 5xx döner).
                try {
                    URL url = new URL("https://" + addr.substring("wss://".length()).split("/")[0] + "/");
                    HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                    conn.setConnectTimeout(PRIMARY_TUNNEL_PROBE_TIMEOUT_MS);
                    conn.setReadTimeout(PRIMARY_TUNNEL_PROBE_TIMEOUT_MS);
                    conn.setRequestMethod("HEAD");
                    int code = conn.getResponseCode();
                    conn.disconnect();
                    if (code > 0 && code < 500) return true;
                } catch (IOException | RuntimeException ignored) {
                    // Bir sonraki adresi dene.
                }
                continue;
            }
            if (addr.contains("://")) continue;
            try (java.net.Socket socket = new java.net.Socket()) {
                socket.connect(new java.net.InetSocketAddress(addr, port), PRIMARY_PROBE_TIMEOUT_MS);
                return true;
            } catch (IOException ignored) {
                // Bir sonraki adresi dene.
            }
        }
        return false;
    }

    private void loadStoredHostPreferences() {
        if (lastConnectedHostStore == null) return;
        try {
            String saved = lastConnectedHostStore.getLastConnectedHostId();
            this.lastConnectedHostId = saved == null ? "" : saved;
        } catch (RuntimeException ignored) {
            this.lastConnectedHostId = "";
        }
        try {
            String pref = lastConnectedHostStore.getPreferredHostId();
            this.preferredHostId = pref == null ? "" : pref;
        } catch (RuntimeException ignored) {
            this.preferredHostId = "";
        }
    }

    public void setEventListener(EventListener listener) {
        this.eventListener = listener;
    }

    public void setPowerHintListener(PowerHintListener listener) {
        this.powerHintListener = listener;
    }

    public synchronized void start() {
        if (loopThread != null && loopThread.isAlive() && !stopped) return;
        stopped = false;
        connectionState = STATE_OFFLINE;
        loadStoredHostPreferences();
        ensureExecutors();
        Thread t = new Thread(this::connectionLoop, "heysovra-host-rpc");
        t.setDaemon(true);
        loopThread = t;
        t.start();
    }

    private void ensureExecutors() {
        if (eventExecutor == null || eventExecutor.isShutdown()) {
            eventExecutor = Executors.newSingleThreadExecutor(r -> {
                Thread t = new Thread(r, "heysovra-event-dispatch");
                t.setDaemon(true);
                return t;
            });
        }
        if (dialExecutor == null || dialExecutor.isShutdown()) {
            dialExecutor = Executors.newCachedThreadPool(r -> {
                Thread t = new Thread(r, "heysovra-dial");
                t.setDaemon(true);
                return t;
            });
        }
    }

    public boolean isConnected() {
        ActiveSession s = activeSession;
        return s != null && !s.closed;
    }

    public String getConnectionState() {
        return connectionState;
    }

    public String getConnectedHostId() {
        ActiveSession s = activeSession;
        return (s != null && !s.closed) ? s.host.hostId : "";
    }

    public String getConnectedHostName() {
        ActiveSession s = activeSession;
        if (s == null || s.closed) return "";
        String known = hostNamesByHost.get(s.host.hostId);
        if (known != null && !known.isEmpty()) return known;
        return s.host.hostName;
    }

    public void reloadHosts() {
        reloadRequested = true;
        authRejectedUntilMs.clear();
        unsupportedUntilMs.clear();
        lastGoodAddresses.clear();
        lastDiscoveryByHost.clear();
        dynamicAddressesByHost.clear();
        dynamicPortByHost.clear();
        loadStoredHostPreferences();
        if (STATE_UNSUPPORTED.equals(connectionState)) {
            connectionState = STATE_OFFLINE;
        }
        ActiveSession current = activeSession;
        if (current != null) {
            List<HostConfig> hosts = hostProvider.resolveHosts();
            boolean stillPaired = false;
            for (HostConfig h : hosts) {
                if (h != null && current.host.hostId.equals(h.hostId)) {
                    stillPaired = true;
                    break;
                }
            }
            if (hosts.isEmpty() || !stillPaired) {
                current.closeAsync();
            }
        }
        wakeUp();
    }

    public void wakeUp() {
        synchronized (sleepLock) {
            wakeRequested = true;
            sleepLock.notifyAll();
        }
    }

    public synchronized void shutdown() {
        stopped = true;
        ActiveSession current = activeSession;
        if (current != null) {
            current.closeAsync();
        }
        ExecutorService evt = eventExecutor;
        if (evt != null) {
            evt.shutdownNow();
            eventExecutor = null;
        }
        ExecutorService dial = dialExecutor;
        if (dial != null) {
            dial.shutdownNow();
            dialExecutor = null;
        }
        Thread lt = loopThread;
        loopThread = null;
        wakeUp();
        if (lt != null && lt.isAlive()) {
            lt.interrupt();
        }
        synchronized (connectWaitLock) {
            connectWaitLock.notifyAll();
        }
    }

    /** `heySovra.processVoiceClip` çağrısını bağlı masaüstüne gönderir ve yanıtı döner. */
    public VoiceClipResponse processVoiceClip(
            String pcm16Base64,
            int sampleRate,
            String mode,
            String source,
            boolean includeAudio) {
        return processVoiceClip(pcm16Base64, sampleRate, mode, source, includeAudio, null);
    }

    /** `heySovra.processVoiceClip` çağrısını isteğe bağlı ekran/pano/görsel ekleriyle gönderir. */
    public VoiceClipResponse processVoiceClip(
            String pcm16Base64,
            int sampleRate,
            String mode,
            String source,
            boolean includeAudio,
            List<HeySovraContextCapture.Attachment> attachments) {
        if (pcm16Base64 == null || pcm16Base64.length() < 16) {
            return VoiceClipResponse.failure("Boş ses kaydı");
        }
        if (pcm16Base64.length() > MAX_PCM_BASE64_LENGTH) {
            return VoiceClipResponse.failure("Ses kaydı izin verilen boyut sınırını aştı");
        }
        long startedAt = System.currentTimeMillis();
        ActiveSession session = waitForSession(6_000L);
        if (session == null) {
            long elapsedMs = System.currentTimeMillis() - startedAt;
            if (STATE_UNSUPPORTED.equals(connectionState)) {
                logW("processVoiceClip rejected: unsupported channel mode=" + mode
                        + " source=" + source + " elapsedMs=" + elapsedMs);
                return VoiceClipResponse.unsupported("Masaüstü Hey Sovra kanalını desteklemiyor");
            }
            logW("processVoiceClip offline mode=" + mode + " source=" + source + " elapsedMs=" + elapsedMs);
            return VoiceClipResponse.offline("Masaüstü çevrimdışı");
        }
        try {
            JSONObject input = buildProcessVoiceClipInput(
                    pcm16Base64, sampleRate, mode, source, includeAudio, attachments);
            long timeoutMs = "command".equals(mode) ? COMMAND_RPC_TIMEOUT_MS : WAKE_CHECK_RPC_TIMEOUT_MS;
            JSONObject result = session.call(PROCESS_VOICE_CLIP_PATH, input, timeoutMs);
            VoiceClipResponse parsed = parseVoiceClipResponse(result, session.host.hostId);
            long elapsedMs = System.currentTimeMillis() - startedAt;
            int attachmentCount = attachments != null ? attachments.size() : 0;
            logI("processVoiceClip done host=" + session.host.hostName
                    + " mode=" + mode
                    + " source=" + source
                    + " b64Len=" + pcm16Base64.length()
                    + " attachments=" + attachmentCount
                    + " elapsedMs=" + elapsedMs
                    + " ok=" + parsed.ok
                    + " wake=" + parsed.wakeDetected
                    + " transcriptLen=" + parsed.transcript.length()
                    + " replyLen=" + parsed.reply.length()
                    + " audioLen=" + parsed.audioBase64.length()
                    + " sessionEnded=" + parsed.sessionEnded
                    + (parsed.speakerRejected ? " speakerRejected=true" : "")
                    + (parsed.error.isEmpty() ? "" : " err=" + parsed.error));
            return parsed;
        } catch (TimeoutException timeout) {
            logW("processVoiceClip timeout host=" + session.host.hostName
                    + " mode=" + mode + " elapsedMs=" + (System.currentTimeMillis() - startedAt));
            return VoiceClipResponse.failure("Masaüstü zamanında yanıt vermedi");
        } catch (IOException io) {
            logW("processVoiceClip IO error host=" + session.host.hostName
                    + " mode=" + mode + " err=" + io.getClass().getSimpleName() + ": " + io.getMessage());
            return VoiceClipResponse.offline("Masaüstü bağlantısı koptu");
        } catch (Exception error) {
            String msg = error.getMessage();
            logW("processVoiceClip error host=" + session.host.hostName
                    + " mode=" + mode + " err=" + error.getClass().getSimpleName() + ": " + msg);
            return VoiceClipResponse.failure(msg != null && !msg.isEmpty() ? msg : "İstek tamamlanamadı");
        }
    }

    static JSONObject buildProcessVoiceClipInput(
            String pcm16Base64,
            int sampleRate,
            String mode,
            String source,
            boolean includeAudio,
            List<HeySovraContextCapture.Attachment> attachments) throws Exception {
        JSONObject input = new JSONObject()
                .put("pcm16Base64", pcm16Base64)
                .put("sampleRate", sampleRate)
                .put("mode", mode)
                .put("source", source)
                .put("includeAudio", includeAudio);
        if (attachments != null && !attachments.isEmpty()) {
            JSONArray arr = new JSONArray();
            for (HeySovraContextCapture.Attachment att : attachments) {
                if (att != null) arr.put(att.toJson());
            }
            if (arr.length() > 0) {
                input.put("attachments", arr);
            }
        }
        return input;
    }

    /** Kayan overlay panelinden yazılan metni `heySovra.sendMessage` ile masaüstüne gönderir. */
    public VoiceClipResponse sendMessage(String text, String source, boolean includeAudio) {
        return sendMessage(text, source, includeAudio, null);
    }

    /** Kayan overlay panelinden metin ve isteğe bağlı ekran/pano/görsel eklerini gönderir. */
    public VoiceClipResponse sendMessage(
            String text,
            String source,
            boolean includeAudio,
            List<HeySovraContextCapture.Attachment> attachments) {
        return sendMessage(text, source, includeAudio, attachments, null);
    }

    /**
     * Sesli komut metnini, sahip-ses kilidi açıksa komutun ham sesiyle (16 kHz mono PCM16 LE)
     * birlikte gönderir. Masaüstü sesi doğrular; eski sürümler `voicePcm16Base64` alanını yok sayar.
     */
    public VoiceClipResponse sendMessage(
            String text,
            String source,
            boolean includeAudio,
            List<HeySovraContextCapture.Attachment> attachments,
            byte[] voicePcm) {
        String cleanText = text == null ? "" : text.trim();
        boolean hasAttachments = attachments != null && !attachments.isEmpty();
        if (cleanText.isEmpty() && !hasAttachments) {
            return VoiceClipResponse.failure("Boş mesaj gönderilemez");
        }
        if (cleanText.isEmpty()) {
            cleanText = "Ekteki içeriği incele";
        }
        if (cleanText.length() > 4_000) {
            cleanText = cleanText.substring(0, 4_000);
        }
        long startedAt = System.currentTimeMillis();
        ActiveSession session = waitForSession(6_000L);
        if (session == null) {
            if (STATE_UNSUPPORTED.equals(connectionState)) {
                return VoiceClipResponse.unsupported("Masaüstü Hey Sovra kanalını desteklemiyor");
            }
            return VoiceClipResponse.offline("Masaüstü çevrimdışı");
        }
        try {
            JSONObject input = new JSONObject()
                    .put("text", cleanText)
                    .put("source", source != null && !source.isEmpty() ? source : "wake-mobile")
                    .put("includeAudio", includeAudio);
            if (hasAttachments) {
                JSONArray arr = new JSONArray();
                for (HeySovraContextCapture.Attachment att : attachments) {
                    if (att != null) arr.put(att.toJson());
                }
                if (arr.length() > 0) {
                    input.put("attachments", arr);
                }
            }
            String voiceB64 = encodeSpeakerPcm(voicePcm, MAX_COMMAND_VOICE_PCM_BYTES);
            if (voiceB64 != null) {
                input.put("voicePcm16Base64", voiceB64);
            }
            JSONObject result = session.call(SEND_MESSAGE_PATH, input, COMMAND_RPC_TIMEOUT_MS);
            VoiceClipResponse parsed = parseSendMessageResponse(result, session.host.hostId, cleanText);
            JSONObject remotePayload = result != null && result.optJSONObject("data") != null
                    ? result.optJSONObject("data")
                    : result;
            parsed.remoteMode = remotePayload != null && remotePayload.optBoolean("remoteMode", false);
            logI("sendMessage done host=" + session.host.hostName
                    + " elapsedMs=" + (System.currentTimeMillis() - startedAt)
                    + " ok=" + parsed.ok
                    + " replyLen=" + parsed.reply.length()
                    + " attachments=" + (hasAttachments ? attachments.size() : 0)
                    + " clientAction=" + (parsed.clientAction != null ? parsed.clientAction.type : "none")
                    + " sessionEnded=" + parsed.sessionEnded
                    + (voiceB64 != null ? " voiceB64Len=" + voiceB64.length() : "")
                    + (parsed.speakerRejected ? " speakerRejected=true" : "")
                    + (parsed.error.isEmpty() ? "" : " err=" + parsed.error));
            return parsed;
        } catch (TimeoutException timeout) {
            return VoiceClipResponse.failure("Masaüstü zamanında yanıt vermedi");
        } catch (IOException io) {
            return VoiceClipResponse.offline("Masaüstü bağlantısı koptu");
        } catch (Exception error) {
            String msg = error.getMessage();
            return VoiceClipResponse.failure(msg != null && !msg.isEmpty() ? msg : "İstek tamamlanamadı");
        }
    }

    /** Bekleyen güvenlik onayını (`heySovra.resolveConfirmation`) onaylar veya iptal eder. */
    public VoiceClipResponse resolveConfirmation(String id, boolean approved) {
        String cleanId = id == null ? "" : id.trim();
        if (cleanId.isEmpty()) {
            return VoiceClipResponse.failure("Onay kimliği eksik");
        }
        ActiveSession session = waitForSession(6_000L);
        if (session == null) {
            if (STATE_UNSUPPORTED.equals(connectionState)) {
                return VoiceClipResponse.unsupported("Masaüstü Hey Sovra kanalını desteklemiyor");
            }
            return VoiceClipResponse.offline("Masaüstü çevrimdışı");
        }
        try {
            JSONObject input = new JSONObject()
                    .put("id", cleanId)
                    .put("approved", approved)
                    .put("channel", "mobile");
            JSONObject result = session.call(RESOLVE_CONFIRMATION_PATH, input, COMMAND_RPC_TIMEOUT_MS);
            return parseStateResolutionResponse(result, session.host.hostId);
        } catch (TimeoutException timeout) {
            return VoiceClipResponse.failure("Masaüstü zamanında yanıt vermedi");
        } catch (IOException io) {
            return VoiceClipResponse.offline("Masaüstü bağlantısı koptu");
        } catch (Exception error) {
            String msg = error.getMessage();
            return VoiceClipResponse.failure(msg != null && !msg.isEmpty() ? msg : "Onay işlemi tamamlanamadı");
        }
    }

    /** Bekleyen ajan izin isteğini (`heySovra.resolveAgentPermission`) onaylar veya reddeder. */
    public VoiceClipResponse resolveAgentPermission(
            String requestId, String conversationId, boolean approved) {
        String cleanReqId = requestId == null ? "" : requestId.trim();
        String cleanConvId = conversationId == null ? "" : conversationId.trim();
        if (cleanReqId.isEmpty() || cleanConvId.isEmpty()) {
            return VoiceClipResponse.failure("İzin isteği bilgileri eksik");
        }
        ActiveSession session = waitForSession(6_000L);
        if (session == null) {
            if (STATE_UNSUPPORTED.equals(connectionState)) {
                return VoiceClipResponse.unsupported("Masaüstü Hey Sovra kanalını desteklemiyor");
            }
            return VoiceClipResponse.offline("Masaüstü çevrimdışı");
        }
        try {
            JSONObject input = new JSONObject()
                    .put("requestId", cleanReqId)
                    .put("conversationId", cleanConvId)
                    .put("approved", approved)
                    .put("channel", "mobile");
            JSONObject result = session.call(RESOLVE_AGENT_PERMISSION_PATH, input, COMMAND_RPC_TIMEOUT_MS);
            return parseStateResolutionResponse(result, session.host.hostId);
        } catch (TimeoutException timeout) {
            return VoiceClipResponse.failure("Masaüstü zamanında yanıt vermedi");
        } catch (IOException io) {
            return VoiceClipResponse.offline("Masaüstü bağlantısı koptu");
        } catch (Exception error) {
            String msg = error.getMessage();
            return VoiceClipResponse.failure(msg != null && !msg.isEmpty() ? msg : "İzin yanıtı gönderilemedi");
        }
    }

    /**
     * Tek Beyin uyanma hakemliği: oda içinde Mac zaten uyandıysa telefonun sessizce geri çekilmesi
     * için isteğe bağlı `heySovra.claimWake` çağrısını dener. Eski sunucular (method-not-found)
     * sessizce tolere edilir ve telefon uyanmaya devam eder.
     */
    /**
     * Masaüstünde süren sesli turu (düşünme / araç / seslendirme) anında iptal eder; "Hey Sovra"
     * söz kesmesinde ve kullanıcı durdurduğunda çağrılır. Ağ hatası sessizce yutulur.
     */
    public void cancelListen() {
        ActiveSession session = activeSession;
        if (session == null || session.closed) return;
        try {
            session.call(CANCEL_LISTEN_PATH, new JSONObject().put("channel", "mobile"), CLAIM_WAKE_RPC_TIMEOUT_MS);
        } catch (Exception ignored) {
            // Eski masaüstü veya kopuk bağlantı: istemci tarafındaki iptal yine geçerli.
        }
    }

    public ClaimWakeResult claimWake(String channel, String source) {
        return claimWake(channel, source, "", Double.NaN);
    }

    /** Cihaz hakemliğiyle: aynı uyanmayı saat de duyduysa sesi en net duyan cihaz kazanır. */
    public ClaimWakeResult claimWake(String channel, String source, String device, double score) {
        return claimWake(channel, source, device, score, null);
    }

    /**
     * Uyanma sesini (16 kHz mono PCM16 LE, son ≈3 sn) da ekleyerek hakemlik ister; masaüstü
     * sahip-ses kilidi açıksa sesi doğrular. Eski sürümler `pcm16Base64` alanını yok sayar.
     */
    public ClaimWakeResult claimWake(
            String channel, String source, String device, double score, byte[] wakePcm) {
        ActiveSession session = activeSession;
        if (session == null || session.closed) {
            return ClaimWakeResult.grantedFallback();
        }
        try {
            JSONObject input = new JSONObject()
                    .put("channel", channel != null && !channel.isEmpty() ? channel : "mobile")
                    .put("source", source != null && !source.isEmpty() ? source : "wake-mobile");
            if (device != null && !device.isEmpty()) {
                input.put("device", device);
                if (!Double.isNaN(score)) input.put("score", Math.max(-60.0, Math.min(120.0, score)));
            }
            String wakeB64 = encodeSpeakerPcm(wakePcm, MAX_WAKE_VOICE_PCM_BYTES);
            if (wakeB64 != null) {
                input.put("pcm16Base64", wakeB64).put("sampleRate", SPEAKER_PCM_SAMPLE_RATE);
            }
            JSONObject result = session.call(CLAIM_WAKE_PATH, input,
                    wakeB64 != null ? CLAIM_WAKE_WITH_VOICE_RPC_TIMEOUT_MS : CLAIM_WAKE_RPC_TIMEOUT_MS);
            ClaimWakeResult parsed = parseClaimWakeResult(result);
            if (parsed.speakerRejected) {
                logI("claimWake speaker rejected source=" + source
                        + " voiceB64Len=" + (wakeB64 != null ? wakeB64.length() : 0));
            }
            return parsed;
        } catch (Exception ignored) {
            // Eski masaüstü sürümleri `heySovra.claimWake` bilmez; mevcut davranışı bozmadan izin ver.
            return ClaimWakeResult.grantedFallback();
        }
    }

    /**
     * 16 kHz mono PCM16 LE konuşma parçasının kayıtlı sahibe ait olup olmadığını masaüstüne sorar.
     * Kesin yabancı sesse {@code false}, sahibin sesi ya da karar verilemiyorsa {@code true} döner.
     */
    public boolean verifySpeaker(byte[] pcm) {
        ActiveSession session = activeSession;
        if (session == null || session.closed) return true;
        try {
            String voiceB64 = encodeSpeakerPcm(pcm, MAX_WAKE_VOICE_PCM_BYTES);
            if (voiceB64 == null) return true;
            JSONObject input = new JSONObject()
                    .put("pcm16Base64", voiceB64)
                    .put("sampleRate", SPEAKER_PCM_SAMPLE_RATE);
            JSONObject raw = session.call(VERIFY_SPEAKER_PATH, input, 2_000L);
            boolean owner = parseVerifySpeakerResult(raw);
            if (!owner) {
                logI("verifySpeaker rejected (not the owner's voice)");
            }
            return owner;
        } catch (TimeoutException timeout) {
            logW("verifySpeaker timeout (fail-open)");
            return true;
        } catch (Exception error) {
            logW("verifySpeaker error (fail-open): "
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

    static ClaimWakeResult parseClaimWakeResult(JSONObject raw) {
        if (raw == null) return ClaimWakeResult.grantedFallback();
        JSONObject payload = raw;
        if (raw.has("success") && raw.opt("success") instanceof Boolean) {
            if (!raw.optBoolean("success")) {
                return ClaimWakeResult.grantedFallback();
            }
            JSONObject data = raw.optJSONObject("data");
            if (data != null) payload = data;
        }
        boolean granted = true;
        if (payload.has("granted")) {
            granted = payload.optBoolean("granted", true);
        } else if (payload.has("claimed")) {
            granted = payload.optBoolean("claimed", true);
        } else if (payload.has("allowed")) {
            granted = payload.optBoolean("allowed", true);
        }
        if (payload.optBoolean("suppressed", false)) {
            granted = false;
        }
        String owner = firstNonEmptyString(payload, "activeOwner", "owner", "claimedBy");
        boolean speakerRejected = payload.optBoolean("speakerRejected", false);
        if (speakerRejected) granted = false;
        boolean speakerLockEnabled = payload.optBoolean("speakerLockEnabled", false);
        return new ClaimWakeResult(granted, owner, false, speakerLockEnabled, speakerRejected);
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

    /** Kırpılmış ve kısık sesi dengelenmiş PCM16'yı base64 (NO_WRAP) yapar; sınırı aşarsa veya ses yoksa null. */
    static String encodeSpeakerPcm(byte[] pcm, int maxBytes) {
        byte[] trimmed = trimSpeakerPcm(pcm, maxBytes);
        if (trimmed == null) return null;
        byte[] normalized = HeySovraAudioUtils.normalizeQuietPcm16(trimmed);
        try {
            String b64 = android.util.Base64.encodeToString(normalized, android.util.Base64.NO_WRAP);
            if (b64 == null || b64.isEmpty() || b64.length() > MAX_PCM_BASE64_LENGTH) return null;
            return b64;
        } catch (RuntimeException ignored) {
            // Saf JVM birim testlerinde android.util.Base64 stub null/exception verebilir; java.util.Base64'e düş.
            try {
                String b64 = java.util.Base64.getEncoder().encodeToString(normalized);
                return (b64 == null || b64.isEmpty() || b64.length() > MAX_PCM_BASE64_LENGTH) ? null : b64;
            } catch (RuntimeException ignoredFallback) {
                return null;
            }
        }
    }

    private static String firstNonEmptyString(JSONObject obj, String... keys) {
        if (obj == null || keys == null) return "";
        for (String key : keys) {
            if (obj.isNull(key)) continue;
            Object val = obj.opt(key);
            if (val instanceof String) {
                String trimmed = ((String) val).trim();
                if (!trimmed.isEmpty()) return trimmed;
            }
        }
        return "";
    }

    private ActiveSession waitForSession(long maxWaitMs) {
        ActiveSession existing = activeSession;
        if (existing != null && !existing.closed) return existing;

        long now = System.currentTimeMillis();
        List<HostConfig> currentHosts = hostProvider.resolveHosts();
        if (STATE_UNSUPPORTED.equals(connectionState)) {
            if (!reloadRequested && allHostsUnsupported(currentHosts, unsupportedUntilMs, now)) {
                return null;
            }
            connectionState = STATE_OFFLINE;
        }

        wakeUp();
        long deadline = now + maxWaitMs;
        synchronized (connectWaitLock) {
            while (!stopped) {
                ActiveSession s = activeSession;
                if (s != null && !s.closed) return s;
                if (STATE_UNSUPPORTED.equals(connectionState)
                        && !reloadRequested
                        && allHostsUnsupported(hostProvider.resolveHosts(), unsupportedUntilMs, System.currentTimeMillis())) {
                    return null;
                }
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) return null;
                try {
                    connectWaitLock.wait(Math.min(left, 250L));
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
        try {
            while (!stopped) {
                reloadRequested = false;
                loadStoredHostPreferences();
                List<HostConfig> hosts = hostProvider.resolveHosts();
                if (hosts.isEmpty()) {
                    connectionState = STATE_OFFLINE;
                    notifyStatus(false, "", STATE_OFFLINE, "Eşleşmiş bilgisayar bulunamadı");
                    sleepWithPowerHint(5_000L, false);
                    continue;
                }
                long now = System.currentTimeMillis();
                List<HostConfig> orderedHosts = orderHostsForReconnect(
                        hosts,
                        preferredHostId,
                        lastConnectedHostId,
                        authRejectedUntilMs,
                        unsupportedUntilMs,
                        now);
                boolean establishedAny = false;
                String lastUnsupportedHostId = "";
                for (HostConfig host : orderedHosts) {
                    if (stopped || reloadRequested) break;
                    try {
                        if (tryHost(host)) {
                            establishedAny = true;
                            break;
                        }
                    } catch (UnsupportedChannelException unsupported) {
                        unsupportedUntilMs.put(host.hostId, System.currentTimeMillis() + UNSUPPORTED_RETRY_MS);
                        lastUnsupportedHostId = host.hostId;
                        logW("Host marked unsupported for " + (UNSUPPORTED_RETRY_MS / 60_000L)
                                + "m host=" + host.hostName + "; trying next host");
                    }
                }
                if (stopped) break;
                if (reloadRequested) {
                    attempt = 0;
                    continue;
                }
                if (establishedAny) {
                    attempt = 0;
                    sleepWithPowerHint(BACKOFF_MS[0], false);
                    continue;
                }
                long afterNow = System.currentTimeMillis();
                if (allHostsUnsupported(hosts, unsupportedUntilMs, afterNow)) {
                    connectionState = STATE_UNSUPPORTED;
                    String targetHostId = !lastUnsupportedHostId.isEmpty()
                            ? lastUnsupportedHostId
                            : hosts.get(0).hostId;
                    notifyStatus(
                            false,
                            targetHostId,
                            STATE_UNSUPPORTED,
                            "Masaüstü Hey Sovra kanalını desteklemiyor");
                    synchronized (connectWaitLock) {
                        connectWaitLock.notifyAll();
                    }
                    long sleepMs = earliestUnsupportedExpiryDelayMs(hosts, unsupportedUntilMs, afterNow);
                    sleepWithPowerHint(sleepMs, true);
                    continue;
                }
                connectionState = STATE_OFFLINE;
                notifyStatus(false, "", STATE_OFFLINE, "Masaüstü çevrimdışı");
                long delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
                attempt++;
                sleepWithPowerHint(delay, delay >= LONG_BACKOFF_POWER_SAVE_THRESHOLD_MS);
            }
            connectionState = STATE_STOPPED;
            notifyStatus(false, "", STATE_STOPPED, "Durduruldu");
        } finally {
            notifyPowerHint(false);
            synchronized (this) {
                if (loopThread == Thread.currentThread()) {
                    loopThread = null;
                }
            }
        }
    }

    static boolean allHostsUnsupported(
            List<HostConfig> hosts, Map<String, Long> unsupportedMap, long nowMs) {
        if (hosts == null || hosts.isEmpty() || unsupportedMap == null || unsupportedMap.isEmpty()) {
            return false;
        }
        int validCount = 0;
        for (HostConfig host : hosts) {
            if (host == null) continue;
            validCount++;
            Long until = unsupportedMap.get(host.hostId);
            if (until == null || until <= nowMs) {
                return false;
            }
        }
        return validCount > 0;
    }

    private static long earliestUnsupportedExpiryDelayMs(
            List<HostConfig> hosts, Map<String, Long> unsupportedMap, long nowMs) {
        long minDelay = UNSUPPORTED_RETRY_MS;
        for (HostConfig host : hosts) {
            if (host == null) continue;
            Long until = unsupportedMap.get(host.hostId);
            if (until != null && until > nowMs) {
                minDelay = Math.min(minDelay, until - nowMs);
            }
        }
        return Math.max(1_000L, minDelay);
    }

    /**
     * Mevcut 4 parametreli imza (test uyumluluğu korunur).
     */
    static List<HostConfig> orderHostsForReconnect(
            List<HostConfig> hosts,
            String preferredHostId,
            Map<String, Long> authRejectedUntilMs,
            long nowMs) {
        return orderHostsForReconnect(hosts, preferredHostId, "", authRejectedUntilMs, null, nowMs);
    }

    /**
     * Önce Mac'i, sonra son başarılı bağlanılan bilgisayarı (`lastConnectedHostId`) sıraya alır; kimlik reddi veya unsupported soğumasındaki
     * bilgisayarları soğuma süresi boyunca atlar.
     */
    static List<HostConfig> orderHostsForReconnect(
            List<HostConfig> hosts,
            String preferredHostId,
            String lastConnectedHostId,
            Map<String, Long> authRejectedUntilMs,
            Map<String, Long> unsupportedUntilMs,
            long nowMs) {
        if (hosts == null || hosts.isEmpty()) return Collections.emptyList();
        List<HostConfig> eligible = new ArrayList<>(hosts.size());
        for (HostConfig host : hosts) {
            if (host == null) continue;
            Long authBlocked = authRejectedUntilMs != null ? authRejectedUntilMs.get(host.hostId) : null;
            if (authBlocked != null && authBlocked > nowMs) {
                continue;
            }
            Long unsupBlocked = unsupportedUntilMs != null ? unsupportedUntilMs.get(host.hostId) : null;
            if (unsupBlocked != null && unsupBlocked > nowMs) {
                continue;
            }
            eligible.add(host);
        }
        if (eligible.size() <= 1) {
            return eligible;
        }
        // Sesli asistan her zaman önce Mac'i dener; seçili/son bağlanılan bilgisayar Mac'in önüne geçemez.
        List<HostConfig> ordered = new ArrayList<>(eligible.size());
        for (HostConfig host : eligible) {
            if (isMacHost(host)) ordered.add(host);
        }
        addMatchingHost(ordered, eligible, lastConnectedHostId);
        addMatchingHost(ordered, eligible, preferredHostId);
        for (HostConfig host : eligible) {
            if (!ordered.contains(host)) {
                ordered.add(host);
            }
        }
        return ordered;
    }

    private static void addMatchingHost(List<HostConfig> dest, List<HostConfig> source, String hostId) {
        if (hostId == null || hostId.isEmpty()) return;
        for (HostConfig host : source) {
            if (hostId.equals(host.hostId) && !dest.contains(host)) {
                dest.add(host);
            }
        }
    }

    private boolean tryHost(HostConfig host) throws UnsupportedChannelException {
        List<String> candidates = orderedAddresses(host);
        Set<String> tried = Collections.newSetFromMap(new ConcurrentHashMap<>());
        int port = effectivePort(host);
        try {
            if (dialAndRunCandidates(host, port, candidates, tried)) {
                return true;
            }
            if (stopped || reloadRequested) return false;

            DiscoveryResult discovered = discoverAddresses(host);
            int discoveredPort = discovered.port > 0 ? discovered.port : port;
            if (discovered.port > 0) {
                dynamicPortByHost.put(host.hostId, discovered.port);
            }
            if (!discovered.addresses.isEmpty()) {
                mergeDynamicAddresses(host.hostId, discovered.addresses);
            }
            List<String> freshCandidates = new ArrayList<>();
            boolean portChanged = discoveredPort != port;
            for (String addr : discovered.addresses) {
                if (portChanged || !tried.contains(addr)) {
                    freshCandidates.add(addr);
                }
            }
            if (portChanged) {
                for (String addr : host.addresses) {
                    if (!freshCandidates.contains(addr)) {
                        freshCandidates.add(addr);
                    }
                }
            }
            if (!freshCandidates.isEmpty()) {
                return dialAndRunCandidates(host, discoveredPort, freshCandidates, tried);
            }
        } catch (AuthRejectedException rejected) {
            long until = System.currentTimeMillis() + AUTH_REJECTED_COOLDOWN_MS;
            authRejectedUntilMs.put(host.hostId, until);
            logW("Auth rejected host=" + host.hostName + "; skipping for "
                    + (AUTH_REJECTED_COOLDOWN_MS / 1000L) + "s");
        }
        return false;
    }

    private boolean dialAndRunCandidates(
            HostConfig host, int port, List<String> candidates, Set<String> tried)
            throws UnsupportedChannelException, AuthRejectedException {
        if (candidates.isEmpty() || stopped || reloadRequested) return false;
        DialWinner winner = dialCandidatesParallel(host, port, candidates, tried);
        if (winner == null) return false;
        runConnectedSession(host, winner.address, winner.session);
        return true;
    }

    /**
     * Bir bilgisayarın aday adreslerini paralel olarak dener (Happy-Eyeballs):
     * - Yerel ağ (LAN) adresleri hemen başlar.
     * - `wss://` tünel adresleri LAN varsa 250 ms gecikmeli başlar (veya tüm LAN denemeleri
     *   daha erken başarısız olursa anında başlar).
     * - İlk el sıkışmayı tamamlayan bağlantı kazanır; diğer soketler hemen kapatılır.
     * - Başarısız olan kalıcı `wss://` quick-tunnel adresi önbellekten düşürülür.
     */
    private DialWinner dialCandidatesParallel(
            HostConfig host, int port, List<String> candidates, Set<String> tried)
            throws UnsupportedChannelException, AuthRejectedException {
        List<String> lanCandidates = new ArrayList<>();
        List<String> tunnelCandidates = new ArrayList<>();
        for (String addr : candidates) {
            if (addr == null || addr.isEmpty()) continue;
            tried.add(addr);
            if (addr.startsWith("wss://")) {
                if (!tunnelCandidates.contains(addr)) tunnelCandidates.add(addr);
            } else {
                if (!lanCandidates.contains(addr)) lanCandidates.add(addr);
            }
        }
        int total = lanCandidates.size() + tunnelCandidates.size();
        if (total == 0) return null;

        ExecutorService exec = dialExecutor;
        if (exec == null || exec.isShutdown()) {
            ensureExecutors();
            exec = dialExecutor;
        }

        AtomicReference<DialWinner> winnerRef = new AtomicReference<>(null);
        AtomicReference<UnsupportedChannelException> unsupportedRef = new AtomicReference<>(null);
        AtomicReference<AuthRejectedException> authRejectedRef = new AtomicReference<>(null);
        Set<String> failedTunnels = Collections.newSetFromMap(new ConcurrentHashMap<>());
        CountDownLatch lanDoneLatch = new CountDownLatch(lanCandidates.size());
        CountDownLatch raceDoneLatch = new CountDownLatch(1);
        AtomicInteger remaining = new AtomicInteger(total);

        List<String> orderedLaunch = new ArrayList<>(total);
        orderedLaunch.addAll(lanCandidates);
        orderedLaunch.addAll(tunnelCandidates);
        boolean hasLan = !lanCandidates.isEmpty();

        for (String address : orderedLaunch) {
            boolean isTunnel = address.startsWith("wss://");
            try {
                exec.execute(() -> {
                    MiniWebSocket ws = null;
                    try {
                        if (isTunnel && hasLan) {
                            lanDoneLatch.await(TUNNEL_STAGGER_DELAY_MS, TimeUnit.MILLISECONDS);
                        }
                        if (stopped || reloadRequested || winnerRef.get() != null
                                || unsupportedRef.get() != null || authRejectedRef.get() != null) {
                            return;
                        }
                        logI("Connecting host=" + host.hostName + " tunnel=" + isTunnel);
                        int timeoutMs = isTunnel ? TUNNEL_CONNECT_TIMEOUT_MS : LAN_CONNECT_TIMEOUT_MS;
                        ws = MiniWebSocket.connect(HostConfig.urlFor(address, port), timeoutMs);
                        if (stopped || reloadRequested || winnerRef.get() != null) {
                            ws.close(1000);
                            return;
                        }
                        ActiveSession session = handshake(host, ws);
                        DialWinner candidateWinner = new DialWinner(address, session);
                        if (winnerRef.compareAndSet(null, candidateWinner)) {
                            raceDoneLatch.countDown();
                        } else {
                            session.dispose();
                            ws.close(1000);
                        }
                    } catch (UnsupportedChannelException unsupported) {
                        logW("Handshake rejected host=" + host.hostName + " reason=" + unsupported.getMessage());
                        if (ws != null) ws.close(1000);
                        unsupportedRef.compareAndSet(null, unsupported);
                        raceDoneLatch.countDown();
                    } catch (AuthRejectedException rejected) {
                        logW("Handshake auth rejected host=" + host.hostName + " reason=" + rejected.getMessage());
                        if (ws != null) ws.close(1000);
                        authRejectedRef.compareAndSet(null, rejected);
                        raceDoneLatch.countDown();
                    } catch (Throwable error) {
                        if (ws != null) ws.close(1000);
                        if (isTunnel) {
                            failedTunnels.add(address);
                        }
                        logW("Dial failed host=" + host.hostName
                                + " tunnel=" + isTunnel
                                + " err=" + error.getClass().getSimpleName() + ": " + error.getMessage());
                    } finally {
                        if (!isTunnel) {
                            lanDoneLatch.countDown();
                        }
                        if (remaining.decrementAndGet() <= 0) {
                            raceDoneLatch.countDown();
                        }
                    }
                });
            } catch (RuntimeException rejected) {
                if (!isTunnel) lanDoneLatch.countDown();
                if (remaining.decrementAndGet() <= 0) raceDoneLatch.countDown();
            }
        }

        try {
            raceDoneLatch.await(DIAL_RACE_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }

        DialWinner winner = winnerRef.get();
        if (winner != null) {
            return winner;
        }

        // Başarısız olmuş kalıcı `wss://` quick-tunnel adresini önbellekten düşür ki sonsuza dek ilk sırada denenmesin.
        for (String deadTunnel : failedTunnels) {
            expireDeadTunnelAddress(host.hostId, deadTunnel);
        }

        UnsupportedChannelException unsupported = unsupportedRef.get();
        if (unsupported != null) throw unsupported;
        AuthRejectedException authRejected = authRejectedRef.get();
        if (authRejected != null) throw authRejected;
        return null;
    }

    private void expireDeadTunnelAddress(String hostId, String deadTunnel) {
        if (hostId == null || hostId.isEmpty() || deadTunnel == null || !deadTunnel.startsWith("wss://")) {
            return;
        }
        String cached = lastGoodAddresses.get(hostId);
        if (deadTunnel.equals(cached)) {
            lastGoodAddresses.remove(hostId, deadTunnel);
        }
        if (lastConnectedHostStore != null) {
            try {
                String persisted = lastConnectedHostStore.getLastGoodAddress(hostId);
                if (deadTunnel.equals(persisted)) {
                    lastConnectedHostStore.setLastGoodAddress(hostId, "");
                    logI("Expired dead persisted tunnel for hostId=" + hostId);
                }
            } catch (RuntimeException ignored) {
            }
        }
    }

    private int effectivePort(HostConfig host) {
        Integer dynamic = dynamicPortByHost.get(host.hostId);
        if (dynamic != null && dynamic >= 1 && dynamic <= 65535) {
            return dynamic;
        }
        return host.port;
    }

    private void mergeDynamicAddresses(String hostId, List<String> incoming) {
        if (hostId == null || hostId.isEmpty() || incoming == null || incoming.isEmpty()) return;
        List<String> merged = new ArrayList<>();
        for (String addr : incoming) {
            addCandidate(merged, addr);
        }
        List<String> existing = dynamicAddressesByHost.get(hostId);
        if (existing != null) {
            for (String addr : existing) {
                addCandidate(merged, addr);
            }
        }
        if (!merged.isEmpty()) {
            dynamicAddressesByHost.put(hostId, Collections.unmodifiableList(merged));
        }
    }

    private List<String> orderedAddresses(HostConfig host) {
        List<String> out = new ArrayList<>();
        String lastGood = lastGoodAddresses.get(host.hostId);
        if ((lastGood == null || lastGood.isEmpty()) && lastConnectedHostStore != null) {
            try {
                String persisted = lastConnectedHostStore.getLastGoodAddress(host.hostId);
                if (persisted != null && !persisted.isEmpty()
                        && (persisted.startsWith("wss://") || host.addresses.contains(persisted))) {
                    lastGood = persisted;
                }
            } catch (RuntimeException ignored) {
            }
        }
        if (lastGood != null && !lastGood.isEmpty()) out.add(lastGood);
        List<String> dynamic = dynamicAddressesByHost.get(host.hostId);
        if (dynamic != null) {
            for (String addr : dynamic) {
                if (!out.contains(addr)) out.add(addr);
            }
        }
        for (String addr : host.addresses) {
            if (!out.contains(addr)) out.add(addr);
        }
        return out;
    }

    private void runConnectedSession(HostConfig host, String address, ActiveSession session) {
        String resolvedHostName = hostNamesByHost.getOrDefault(host.hostId, host.hostName);
        if (resolvedHostName == null || resolvedHostName.isEmpty()) resolvedHostName = host.hostName;
        logI("Handshake OK host=" + resolvedHostName + " channel=" + CHANNEL);
        lastGoodAddresses.put(host.hostId, address);
        authRejectedUntilMs.remove(host.hostId);
        unsupportedUntilMs.remove(host.hostId);
        lastConnectedHostId = host.hostId;
        if (lastConnectedHostStore != null) {
            try {
                lastConnectedHostStore.setLastConnectedHostId(host.hostId);
                lastConnectedHostStore.setLastGoodAddress(host.hostId, address);
            } catch (RuntimeException ignored) {
            }
        }
        activeSession = session;
        ensurePrimaryProbe();
        connectionState = STATE_CONNECTED;
        notifyPowerHint(false);
        synchronized (connectWaitLock) {
            connectWaitLock.notifyAll();
        }
        notifyStatus(true, host.hostId, STATE_CONNECTED, resolvedHostName);

        String closeReason = "closed";
        try {
            session.runReadLoop();
        } catch (SocketTimeoutException timeout) {
            closeReason = "idle-timeout";
        } catch (Exception error) {
            closeReason = error.getClass().getSimpleName() + ": " + error.getMessage();
        } finally {
            logI("Disconnected host=" + resolvedHostName + " reason=" + closeReason);
            activeSession = null;
            session.dispose();
            session.ws.close(1000);
            connectionState = STATE_OFFLINE;
            notifyStatus(false, host.hostId, STATE_OFFLINE, "Masaüstü bağlantısı kesildi");
        }
    }

    static boolean isAcceptedWelcomeChannel(JSONObject welcome) {
        return welcome != null && CHANNEL.equals(welcome.optString("channel", ""));
    }

    /**
     * Yalnızca açık kimlik doğrulama reddi kodlarını (`auth-failed`, `unauthorized`, `revoked`)
     * 5 dakikalık AuthRejectedException olarak sınıflandırır; `RATE_LIMITED` veya geçici hataları değil.
     */
    static boolean isExplicitAuthFailureCode(String rawCode) {
        if (rawCode == null || rawCode.trim().isEmpty()) return false;
        String normalized = rawCode.trim().toLowerCase(Locale.ROOT).replace('_', '-');
        return "auth-failed".equals(normalized)
                || "unauthorized".equals(normalized)
                || "revoked".equals(normalized);
    }

    private static void throwForHandshakeTextError(String rawText) throws IOException {
        String code = "";
        try {
            JSONObject frame = new JSONObject(rawText);
            code = frame.optString("code", frame.optString("error", ""));
        } catch (JSONException ignored) {
        }
        if (isExplicitAuthFailureCode(code)) {
            throw new AuthRejectedException(code);
        }
        throw new IOException("server error " + (code.isEmpty() ? "unexpected-text" : code));
    }

    private ActiveSession handshake(HostConfig host, MiniWebSocket ws)
            throws IOException, GeneralSecurityException, JSONException, UnsupportedChannelException {
        try {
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
            if ("error".equals(challenge.optString("t"))) {
                throwForHandshakeTextError(challengeMsg.asText());
            }
            if (!"challenge".equals(challenge.optString("t"))) {
                throw new IOException("bad challenge");
            }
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
                    .put("platform", "android")
                    .put("channel", CHANNEL);
            ws.sendBinary(sealer.seal(auth.toString().getBytes(StandardCharsets.UTF_8)));

            MiniWebSocket.Message welcomeMsg = ws.read();
            if (welcomeMsg.text) {
                throwForHandshakeTextError(welcomeMsg.asText());
            }
            JSONObject welcome = new JSONObject(new String(opener.open(welcomeMsg.data), StandardCharsets.UTF_8));
            if (!"welcome".equals(welcome.optString("t"))) throw new IOException("bad welcome");
            if (!isAcceptedWelcomeChannel(welcome)) {
                ws.close(1000);
                throw new UnsupportedChannelException("heySovra channel unsupported");
            }
            applyWelcomeMetadata(host, welcome);
            return new ActiveSession(host, ws, sealer, opener);
        } catch (MiniWebSocket.ClosedException closed) {
            if (closed.code == 4401 || closed.code == 4403) {
                throw new AuthRejectedException("closed-" + closed.code);
            }
            throw closed;
        }
    }

    void applyWelcomeMetadata(HostConfig host, JSONObject welcome) {
        if (host == null || welcome == null) return;
        String hostName = welcome.optString("hostName", "").trim();
        if (!hostName.isEmpty()) {
            hostNamesByHost.put(host.hostId, hostName);
        }
        int port = welcome.optInt("port", 0);
        if (port >= 1 && port <= 65535) {
            dynamicPortByHost.put(host.hostId, port);
        }
        JSONArray rawAddresses = welcome.optJSONArray("addresses");
        if (rawAddresses != null && rawAddresses.length() > 0) {
            List<String> updated = new ArrayList<>();
            for (int i = 0; i < rawAddresses.length() && updated.size() < 6; i++) {
                addCandidate(updated, rawAddresses.optString(i, ""));
            }
            if (!updated.isEmpty()) {
                mergeDynamicAddresses(host.hostId, updated);
            }
        }
    }

    private DiscoveryResult discoverAddresses(HostConfig host) {
        String discoveryUrl = host.discoveryUrl;
        if (discoveryUrl == null || !discoveryUrl.startsWith("https://")) {
            return DiscoveryResult.empty();
        }
        long now = System.currentTimeMillis();
        Long last = lastDiscoveryByHost.get(host.hostId);
        if (last != null && now - last < DISCOVERY_MIN_INTERVAL_MS) {
            return DiscoveryResult.empty();
        }
        lastDiscoveryByHost.put(host.hostId, now);
        HttpURLConnection conn = null;
        try {
            String requestUrl = discoveryUrl;
            if (requestUrl.contains("://gist.githubusercontent.com/") && !requestUrl.contains("?")) {
                requestUrl = requestUrl + "?t=" + (now / 15_000L);
            }
            conn = (HttpURLConnection) new URL(requestUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(DISCOVERY_TIMEOUT_MS);
            conn.setReadTimeout(DISCOVERY_TIMEOUT_MS);
            conn.setUseCaches(false);
            conn.setRequestProperty("Accept", "application/vnd.github+json, application/json");
            conn.setRequestProperty("Cache-Control", "no-cache");
            conn.setRequestProperty("User-Agent", "Orkestra-Android-HeySovra");
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) return DiscoveryResult.empty();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (InputStream in = conn.getInputStream()) {
                byte[] buf = new byte[4096];
                int read;
                while ((read = in.read(buf)) != -1) {
                    if (out.size() + read > DISCOVERY_MAX_BYTES) {
                        out.write(buf, 0, DISCOVERY_MAX_BYTES - out.size());
                        break;
                    }
                    out.write(buf, 0, read);
                }
            }
            return parseDiscovery(new String(out.toByteArray(), StandardCharsets.UTF_8), host.hostId);
        } catch (IOException | RuntimeException ignored) {
            return DiscoveryResult.empty();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static DiscoveryResult parseDiscovery(String body, String hostId) {
        if (body == null || body.isEmpty() || hostId == null || hostId.isEmpty()) {
            return DiscoveryResult.empty();
        }
        try {
            JSONObject root = new JSONObject(body);
            JSONObject doc = root;
            JSONObject files = root.optJSONObject("files");
            if (files != null) {
                JSONObject file = files.optJSONObject("sovra-endpoints.json");
                if (file != null) {
                    String content = file.optString("content", "");
                    if (content.isEmpty()) return DiscoveryResult.empty();
                    doc = new JSONObject(content);
                }
            }
            JSONObject hosts = doc.optJSONObject("hosts");
            if (hosts == null) return DiscoveryResult.empty();
            JSONObject host = hosts.optJSONObject(hostId);
            if (host == null) return DiscoveryResult.empty();
            List<String> out = new ArrayList<>();
            addCandidate(out, host.optString("tunnelUrl", ""));
            JSONArray raw = host.optJSONArray("addresses");
            if (raw != null) {
                for (int i = 0; i < raw.length() && out.size() < 6; i++) {
                    addCandidate(out, raw.optString(i, ""));
                }
            }
            int port = host.optInt("port", 0);
            if (port < 1 || port > 65535) port = 0;
            return new DiscoveryResult(out, port);
        } catch (JSONException ignored) {
            return DiscoveryResult.empty();
        }
    }

    private static void addCandidate(List<String> out, String raw) {
        if (raw == null || out.size() >= 6) return;
        String value = raw.trim();
        if (value.isEmpty() || value.startsWith("ws://") || out.contains(value)) return;
        out.add(value);
    }

    private void sleepWithPowerHint(long ms, boolean allowPowerSave) {
        if (allowPowerSave) {
            notifyPowerHint(true);
        }
        try {
            sleep(ms);
        } finally {
            if (allowPowerSave) {
                notifyPowerHint(false);
            }
        }
    }

    private void notifyPowerHint(boolean sleeping) {
        PowerHintListener listener = this.powerHintListener;
        if (listener == null) return;
        try {
            listener.onBackoffSleepChanged(sleeping);
        } catch (Throwable ignored) {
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

    private void notifyStatus(boolean connected, String hostId, String state, String detail) {
        if (statusListener == null) return;
        try {
            statusListener.onConnectionState(connected, hostId, state, detail);
        } catch (Throwable ignored) {
        }
    }

    private void dispatchAnnouncementAudio(
            String messageId, String audioBase64, String audioMimeType, String text) {
        ExecutorService exec = this.eventExecutor;
        if (eventListener == null || stopped || exec == null || exec.isShutdown()) return;
        try {
            exec.execute(() -> {
                if (stopped) return;
                EventListener listener = this.eventListener;
                if (listener == null) return;
                try {
                    listener.onAnnouncementAudio(messageId, audioBase64, audioMimeType, text);
                } catch (Throwable error) {
                    logW("EventListener.onAnnouncementAudio error: "
                            + error.getClass().getSimpleName() + ": " + error.getMessage());
                }
            });
        } catch (RuntimeException ignored) {
        }
    }

    private void dispatchApprovalStateChanged(ApprovalStateSnapshot snapshot) {
        ExecutorService exec = this.eventExecutor;
        if (eventListener == null || snapshot == null || stopped || exec == null || exec.isShutdown()) return;
        try {
            exec.execute(() -> {
                if (stopped) return;
                EventListener listener = this.eventListener;
                if (listener == null) return;
                try {
                    listener.onApprovalStateChanged(snapshot);
                } catch (Throwable error) {
                    logW("EventListener.onApprovalStateChanged error: "
                            + error.getClass().getSimpleName() + ": " + error.getMessage());
                }
            });
        } catch (RuntimeException ignored) {
        }
    }

    private void dispatchAudioChunk(AudioChunkEvent chunk) {
        ExecutorService exec = this.eventExecutor;
        if (eventListener == null || chunk == null || stopped || exec == null || exec.isShutdown()) return;
        try {
            exec.execute(() -> {
                if (stopped) return;
                EventListener listener = this.eventListener;
                if (listener == null) return;
                try {
                    listener.onAudioChunk(chunk);
                } catch (Throwable error) {
                    logW("EventListener.onAudioChunk error: "
                            + error.getClass().getSimpleName() + ": " + error.getMessage());
                }
            });
        } catch (RuntimeException ignored) {
        }
    }

    private void dispatchReplyAutoRelisten(String messageId, boolean autoRelisten) {
        ExecutorService exec = this.eventExecutor;
        if (eventListener == null || !autoRelisten || stopped || exec == null || exec.isShutdown()) return;
        try {
            exec.execute(() -> {
                if (stopped) return;
                EventListener listener = this.eventListener;
                if (listener == null) return;
                try {
                    listener.onReplyAutoRelisten(messageId, true);
                } catch (Throwable error) {
                    logW("EventListener.onReplyAutoRelisten error: "
                            + error.getClass().getSimpleName() + ": " + error.getMessage());
                }
            });
        } catch (RuntimeException ignored) {
        }
    }

    private void dispatchReplyDelta(String turnId, String text) {
        ExecutorService exec = this.eventExecutor;
        if (eventListener == null || text == null || text.trim().isEmpty() || stopped || exec == null || exec.isShutdown()) {
            return;
        }
        String cleanTurnId = turnId == null ? "" : turnId.trim();
        try {
            exec.execute(() -> {
                if (stopped) return;
                EventListener listener = this.eventListener;
                if (listener == null) return;
                try {
                    listener.onReplyDelta(cleanTurnId, text);
                } catch (Throwable error) {
                    logW("EventListener.onReplyDelta error: "
                            + error.getClass().getSimpleName() + ": " + error.getMessage());
                }
            });
        } catch (RuntimeException ignored) {
        }
    }

    private void dispatchClientAction(String messageId, HeySovraPhoneActions.ClientAction action) {
        ExecutorService exec = this.eventExecutor;
        if (eventListener == null || action == null || stopped || exec == null || exec.isShutdown()) return;
        String cleanMessageId = messageId == null ? "" : messageId.trim();
        try {
            exec.execute(() -> {
                if (stopped) return;
                EventListener listener = this.eventListener;
                if (listener == null) return;
                try {
                    listener.onClientAction(cleanMessageId, action);
                } catch (Throwable error) {
                    logW("EventListener.onClientAction error: "
                            + error.getClass().getSimpleName() + ": " + error.getMessage());
                }
            });
        } catch (RuntimeException ignored) {
        }
    }

    private static void logI(String message) {
        try {
            Log.i(TAG, message);
        } catch (RuntimeException ignored) {
        }
    }

    private static void logW(String message) {
        try {
            Log.w(TAG, message);
        } catch (RuntimeException ignored) {
        }
    }

    static VoiceClipResponse parseVoiceClipResponse(JSONObject raw, String hostId) {
        if (raw == null) return VoiceClipResponse.failure("Boş yanıt");
        JSONObject payload = raw;
        if (raw.has("success") && raw.opt("success") instanceof Boolean) {
            if (!raw.optBoolean("success")) {
                JSONObject err = raw.optJSONObject("error");
                String msg = err != null ? err.optString("message", "İşlem reddedildi") : "İşlem reddedildi";
                return VoiceClipResponse.failure(msg);
            }
            JSONObject data = raw.optJSONObject("data");
            if (data != null) payload = data;
        }
        String transcript = payload.optString("transcript", "");
        boolean wakeDetected = payload.optBoolean("wakeDetected", false);
        String commandText = payload.optString("commandText", "");
        JSONObject replyObj = payload.optJSONObject("reply");
        String reply = replyObj != null
                ? replyObj.optString("text", "")
                : payload.optString("reply", "");
        String replyMessageId = replyObj != null
                ? replyObj.optString("id", "")
                : "";
        if (replyMessageId.isEmpty()) {
            replyMessageId = payload.optString("replyMessageId", payload.optString("messageId", ""));
        }
        String audioBase64 = payload.optString("audioBase64", "");
        if (audioBase64.isEmpty() && replyObj != null) {
            audioBase64 = replyObj.optString("audioBase64", "");
        }
        String audioMimeType = payload.optString("audioMimeType", "");
        if (audioMimeType.isEmpty() && replyObj != null) {
            audioMimeType = replyObj.optString("audioMimeType", "");
        }
        if (audioMimeType.isEmpty()) audioMimeType = "audio/wav";
        String conversationId = extractConversationId(payload, replyObj);
        boolean sessionEnded = payload.optBoolean("sessionEnded", false);
        if (!sessionEnded && replyObj != null) {
            sessionEnded = "end_conversation".equals(replyObj.optString("intent", ""));
        }
        boolean autoRelisten = extractAutoRelisten(payload, replyObj);
        JSONObject dispatchedObj = extractDispatchedTaskObject(payload, replyObj);
        String dispatchedProjectName = dispatchedObj != null ? dispatchedObj.optString("projectName", "") : "";
        String dispatchedTaskTitle = dispatchedObj != null ? dispatchedObj.optString("taskTitle", "") : "";
        HeySovraPhoneActions.ClientAction clientAction = extractClientAction(payload, replyObj);
        ApprovalStateSnapshot approvals = parseApprovalState(payload);
        VoiceClipResponse parsed = new VoiceClipResponse(
                true,
                false,
                false,
                "",
                hostId,
                transcript,
                wakeDetected,
                commandText,
                reply,
                replyMessageId,
                audioBase64,
                audioMimeType,
                conversationId,
                sessionEnded,
                autoRelisten,
                dispatchedProjectName,
                dispatchedTaskTitle,
                clientAction,
                approvals.pendingConfirmation,
                approvals.pendingPermissions);
        // Sahip-ses kilidi: masaüstü sesi reddettiyse transcript boş gelir; mevcut boş akış yeterli.
        parsed.speakerRejected = payload.optBoolean("speakerRejected", false);
        return parsed;
    }

    static VoiceClipResponse parseSendMessageResponse(JSONObject raw, String hostId, String userText) {
        if (raw == null) return VoiceClipResponse.failure("Boş yanıt");
        JSONObject payload = raw;
        if (raw.has("success") && raw.opt("success") instanceof Boolean) {
            if (!raw.optBoolean("success")) {
                JSONObject err = raw.optJSONObject("error");
                String msg = err != null ? err.optString("message", "İşlem reddedildi") : "İşlem reddedildi";
                return VoiceClipResponse.failure(msg);
            }
            JSONObject data = raw.optJSONObject("data");
            if (data != null) payload = data;
        }
        JSONObject messageObj = payload.optJSONObject("message");
        String reply = messageObj != null
                ? messageObj.optString("text", "")
                : payload.optString("reply", "");
        String replyMessageId = messageObj != null
                ? messageObj.optString("id", "")
                : "";
        if (replyMessageId.isEmpty()) {
            replyMessageId = payload.optString("replyMessageId", payload.optString("messageId", ""));
        }
        String audioBase64 = messageObj != null
                ? messageObj.optString("audioBase64", "")
                : payload.optString("audioBase64", "");
        String audioMimeType = messageObj != null
                ? messageObj.optString("audioMimeType", "")
                : payload.optString("audioMimeType", "");
        if (audioMimeType.isEmpty()) audioMimeType = "audio/wav";
        String conversationId = extractConversationId(payload, messageObj);
        boolean sessionEnded = payload.optBoolean("sessionEnded", false);
        if (!sessionEnded && messageObj != null) {
            sessionEnded = "end_conversation".equals(messageObj.optString("intent", ""));
        }
        boolean autoRelisten = extractAutoRelisten(payload, messageObj);
        JSONObject dispatchedObj = extractDispatchedTaskObject(payload, messageObj);
        String dispatchedProjectName = dispatchedObj != null ? dispatchedObj.optString("projectName", "") : "";
        String dispatchedTaskTitle = dispatchedObj != null ? dispatchedObj.optString("taskTitle", "") : "";
        HeySovraPhoneActions.ClientAction clientAction = extractClientAction(payload, messageObj);
        ApprovalStateSnapshot approvals = parseApprovalState(payload);
        VoiceClipResponse parsed = new VoiceClipResponse(
                true,
                false,
                false,
                "",
                hostId,
                userText == null ? "" : userText,
                false,
                userText == null ? "" : userText,
                reply,
                replyMessageId,
                audioBase64,
                audioMimeType,
                conversationId,
                sessionEnded,
                autoRelisten,
                dispatchedProjectName,
                dispatchedTaskTitle,
                clientAction,
                approvals.pendingConfirmation,
                approvals.pendingPermissions);
        // Sahip-ses kilidi: ses sahibin değilse mesaj metni boş, ses yok; istemci sessizce dinlemeye döner.
        parsed.speakerRejected = payload.optBoolean("speakerRejected", false);
        return parsed;
    }

    static VoiceClipResponse parseStateResolutionResponse(JSONObject raw, String hostId) {
        if (raw == null) return VoiceClipResponse.failure("Boş yanıt");
        JSONObject payload = raw;
        if (raw.has("success") && raw.opt("success") instanceof Boolean) {
            if (!raw.optBoolean("success")) {
                JSONObject err = raw.optJSONObject("error");
                String msg = err != null ? err.optString("message", "İşlem reddedildi") : "İşlem reddedildi";
                return VoiceClipResponse.failure(msg);
            }
            JSONObject data = raw.optJSONObject("data");
            if (data != null) payload = data;
        }
        ApprovalStateSnapshot approvals = parseApprovalState(payload);
        String latestAssistantReply = "";
        String latestAssistantMessageId = "";
        JSONObject latestAssistantMsg = null;
        JSONObject stateObj = payload.optJSONObject("state");
        JSONObject targetState = stateObj != null ? stateObj : payload;
        JSONArray messages = targetState.optJSONArray("messages");
        if (messages != null && messages.length() > 0) {
            JSONObject last = messages.optJSONObject(messages.length() - 1);
            if (last != null && "assistant".equals(last.optString("role", ""))) {
                latestAssistantMsg = last;
                latestAssistantReply = last.optString("text", "");
                latestAssistantMessageId = last.optString("id", "");
            }
        }
        if (latestAssistantMessageId.isEmpty()) {
            latestAssistantMessageId = payload.optString("replyMessageId", payload.optString("messageId", ""));
        }
        HeySovraPhoneActions.ClientAction clientAction = extractClientAction(payload, latestAssistantMsg);
        JSONObject dispatchedObj = extractDispatchedTaskObject(payload, latestAssistantMsg);
        String dispatchedProjectName = dispatchedObj != null ? dispatchedObj.optString("projectName", "") : "";
        String dispatchedTaskTitle = dispatchedObj != null ? dispatchedObj.optString("taskTitle", "") : "";
        return new VoiceClipResponse(
                true,
                false,
                false,
                "",
                hostId,
                "",
                false,
                "",
                latestAssistantReply,
                latestAssistantMessageId,
                "",
                "audio/wav",
                extractConversationId(payload, latestAssistantMsg),
                false,
                false,
                dispatchedProjectName,
                dispatchedTaskTitle,
                clientAction,
                approvals.pendingConfirmation,
                approvals.pendingPermissions);
    }

    static boolean extractAutoRelisten(JSONObject payload, JSONObject messageObj) {
        if (payload != null && payload.optBoolean("autoRelisten", false)) {
            return true;
        }
        if (messageObj != null && messageObj.optBoolean("autoRelisten", false)) {
            return true;
        }
        return false;
    }

    /** Wave 3 akışlı `audio` olayından `chunkIndex`, `chunkCount`, `isFinalChunk` ve `autoRelisten` çıkarır. */
    static AudioChunkEvent parseAudioChunkEvent(JSONObject event) {
        if (event == null || !"audio".equals(event.optString("type", ""))) return null;
        String messageId = event.optString("messageId", "").trim();
        String turnId = event.optString("turnId", "").trim();
        String audioBase64 = event.optString("audioBase64", "").trim();
        String audioMimeType = event.optString("audioMimeType", "").trim();
        if (audioMimeType.isEmpty()) audioMimeType = "audio/wav";
        String text = event.optString("announcementText", event.optString("text", "")).trim();
        boolean announcement = event.optBoolean("announcement", false);
        int chunkIndex = event.has("chunkIndex") && !event.isNull("chunkIndex")
                ? event.optInt("chunkIndex", -1)
                : -1;
        int chunkCount = event.has("chunkCount") && !event.isNull("chunkCount")
                ? Math.max(0, event.optInt("chunkCount", 0))
                : 0;
        boolean defaultFinal = chunkIndex < 0
                || chunkCount <= 1
                || (chunkIndex + 1 >= chunkCount);
        boolean isFinalChunk = event.has("isFinalChunk") && !event.isNull("isFinalChunk")
                ? event.optBoolean("isFinalChunk", defaultFinal)
                : defaultFinal;
        boolean autoRelisten = event.optBoolean("autoRelisten", false);
        if (audioBase64.isEmpty() && text.isEmpty() && !isFinalChunk) {
            return null;
        }
        return new AudioChunkEvent(
                messageId,
                turnId,
                audioBase64,
                audioMimeType,
                text,
                announcement,
                chunkIndex,
                chunkCount,
                isFinalChunk,
                autoRelisten);
    }

    static HeySovraPhoneActions.ClientAction extractClientAction(JSONObject payload, JSONObject messageObj) {
        if (payload != null) {
            HeySovraPhoneActions.ClientAction direct =
                    HeySovraPhoneActions.ClientAction.fromJson(payload.optJSONObject("clientAction"));
            if (direct != null) return direct;
        }
        if (messageObj != null) {
            HeySovraPhoneActions.ClientAction fromMsg =
                    HeySovraPhoneActions.ClientAction.fromJson(messageObj.optJSONObject("clientAction"));
            if (fromMsg != null) return fromMsg;
        }
        return null;
    }

    public static ApprovalStateSnapshot parseApprovalState(JSONObject payloadOrState) {
        if (payloadOrState == null) return ApprovalStateSnapshot.empty();
        JSONObject stateObj = payloadOrState.optJSONObject("state");
        JSONObject target = stateObj != null ? stateObj : payloadOrState;
        PendingConfirmation confirmation = PendingConfirmation.fromJson(
                target.optJSONObject("pendingConfirmation"));
        if (confirmation == null && stateObj != null) {
            confirmation = PendingConfirmation.fromJson(payloadOrState.optJSONObject("pendingConfirmation"));
        }
        JSONArray rawPerms = target.optJSONArray("pendingPermissions");
        if (rawPerms == null && stateObj != null) {
            rawPerms = payloadOrState.optJSONArray("pendingPermissions");
        }
        List<PendingPermission> perms = new ArrayList<>();
        if (rawPerms != null) {
            for (int i = 0; i < rawPerms.length(); i++) {
                PendingPermission parsed = PendingPermission.fromJson(rawPerms.optJSONObject(i));
                if (parsed != null) perms.add(parsed);
            }
        }
        return new ApprovalStateSnapshot(confirmation, perms);
    }

    private static JSONObject extractDispatchedTaskObject(JSONObject payload, JSONObject messageObj) {
        if (messageObj != null) {
            JSONObject fromMsg = messageObj.optJSONObject("dispatchedTask");
            if (fromMsg != null) return fromMsg;
            JSONObject fromAction = messageObj.optJSONObject("action");
            if (fromAction != null) return fromAction;
        }
        if (payload != null) {
            return payload.optJSONObject("dispatchedTask");
        }
        return null;
    }

    private static String extractConversationId(JSONObject payload, JSONObject replyObj) {
        String fromReply = extractConversationIdFromMessage(replyObj);
        if (!fromReply.isEmpty()) return fromReply;
        String direct = payload.optString("conversationId", "");
        if (!direct.isEmpty()) return direct;
        JSONObject dispatched = payload.optJSONObject("dispatchedTask");
        if (dispatched != null) {
            String cid = dispatched.optString("conversationId", "");
            if (!cid.isEmpty()) return cid;
        }
        JSONObject message = payload.optJSONObject("message");
        String fromMsg = extractConversationIdFromMessage(message);
        if (!fromMsg.isEmpty()) return fromMsg;

        JSONObject state = payload.optJSONObject("state");
        if (state != null) {
            JSONArray messages = state.optJSONArray("messages");
            if (messages != null && messages.length() > 0) {
                JSONObject last = messages.optJSONObject(messages.length() - 1);
                String fromLast = extractConversationIdFromMessage(last);
                if (!fromLast.isEmpty()) return fromLast;
            }
        }
        return "";
    }

    private static String extractConversationIdFromMessage(JSONObject msg) {
        if (msg == null) return "";
        JSONObject action = msg.optJSONObject("action");
        if (action != null) {
            String cid = action.optString("conversationId", "");
            if (!cid.isEmpty()) return cid;
        }
        JSONObject dispatched = msg.optJSONObject("dispatchedTask");
        if (dispatched != null) {
            String cid = dispatched.optString("conversationId", "");
            if (!cid.isEmpty()) return cid;
        }
        return msg.optString("conversationId", "");
    }

    private final class ActiveSession {
        final HostConfig host;
        final MiniWebSocket ws;
        final RemoteCrypto.Sealer sealer;
        final RemoteCrypto.Opener opener;
        final AtomicInteger nextId = new AtomicInteger(1);
        final Map<String, CompletableFuture<JSONObject>> pending = new ConcurrentHashMap<>();
        final ScheduledExecutorService pinger = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "heysovra-rpc-ping");
            t.setDaemon(true);
            return t;
        });
        volatile boolean closed = false;
        volatile String eventsAttachId = "";
        ScheduledFuture<?> pingTask;

        ActiveSession(HostConfig host, MiniWebSocket ws, RemoteCrypto.Sealer sealer, RemoteCrypto.Opener opener) {
            this.host = host;
            this.ws = ws;
            this.sealer = sealer;
            this.opener = opener;
        }

        void runReadLoop() throws IOException, GeneralSecurityException, JSONException {
            ws.setReadTimeout(IDLE_TIMEOUT_MS);
            pingTask = pinger.scheduleWithFixedDelay(() -> {
                try {
                    sendEnvelope(new JSONObject().put("t", "ping"));
                } catch (Throwable ignored) {
                    ws.close(1000);
                }
            }, PING_INTERVAL_MS, PING_INTERVAL_MS, TimeUnit.MILLISECONDS);

            subscribeToHeySovraEvents();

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

        private void subscribeToHeySovraEvents() {
            String attachId = "hs" + nextId.getAndIncrement();
            eventsAttachId = attachId;
            try {
                JSONObject attachWire = new JSONObject()
                        .put("kind", "attach")
                        .put("id", attachId)
                        .put("topic", EVENTS_TOPIC);
                sendEnvelope(new JSONObject().put("t", "wire").put("m", attachWire));
            } catch (Throwable error) {
                logW("Failed to attach to " + EVENTS_TOPIC + ": "
                        + error.getClass().getSimpleName() + ": " + error.getMessage());
            }
        }

        private void handleWire(JSONObject wire) {
            String kind = wire.optString("kind", "");
            if ("result".equals(kind)) {
                String id = wire.optString("id", "");
                if (!id.isEmpty() && id.equals(eventsAttachId)) {
                    if (wire.optBoolean("ok", false)) {
                        logI("Subscribed to " + EVENTS_TOPIC);
                    } else {
                        String reason = wire.optString("message", wire.optString("code", "unsupported"));
                        logW("Desktop rejected " + EVENTS_TOPIC + " attach (keeping session alive): " + reason);
                    }
                    return;
                }
                CompletableFuture<JSONObject> future = pending.remove(id);
                if (future == null) return;
                if (wire.optBoolean("ok", false)) {
                    JSONObject value = wire.optJSONObject("value");
                    future.complete(value != null ? value : new JSONObject());
                } else {
                    String msg = wire.optString("message", wire.optString("code", "RPC error"));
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
                String eventChannel = event.optString("channel", "");
                if (!eventChannel.isEmpty() && !"mobile".equals(eventChannel)) return;
                String eventType = event.optString("type", "");
                if ("reply-delta".equals(eventType)) {
                    String turnId = event.optString("turnId", "").trim();
                    String deltaText = event.optString("text", "");
                    if (!deltaText.trim().isEmpty()) {
                        dispatchReplyDelta(turnId, deltaText);
                    }
                    return;
                }
                if ("state".equals(eventType) || "reply".equals(eventType) || "task-dispatched".equals(eventType)) {
                    if (event.has("state") || event.has("pendingConfirmation") || event.has("pendingPermissions")) {
                        dispatchApprovalStateChanged(parseApprovalState(event));
                    }
                    JSONObject eventMsgObj = event.optJSONObject("message");
                    String eventMsgId = eventMsgObj != null
                            ? eventMsgObj.optString("id", event.optString("messageId", ""))
                            : event.optString("messageId", "");
                    HeySovraPhoneActions.ClientAction eventAction =
                            extractClientAction(event, eventMsgObj);
                    if (eventAction != null) {
                        dispatchClientAction(eventMsgId, eventAction);
                    }
                    if ("reply".equals(eventType)) {
                        JSONObject msgObj = event.optJSONObject("message");
                        if (extractAutoRelisten(event, msgObj)) {
                            String msgId = msgObj != null
                                    ? msgObj.optString("id", event.optString("messageId", ""))
                                    : event.optString("messageId", "");
                            dispatchReplyAutoRelisten(msgId, true);
                        }
                    }
                }
                if (!"audio".equals(eventType)) return;
                if (!"mobile".equals(eventChannel)) return;
                AudioChunkEvent parsedChunk = parseAudioChunkEvent(event);
                if (parsedChunk == null) return;
                if (parsedChunk.announcement) {
                    if (parsedChunk.audioBase64.isEmpty() && parsedChunk.text.isEmpty()) return;
                    dispatchAnnouncementAudio(
                            parsedChunk.messageId,
                            parsedChunk.audioBase64,
                            parsedChunk.audioMimeType,
                            parsedChunk.text);
                    return;
                }
                dispatchAudioChunk(parsedChunk);
            }
        }

        JSONObject call(String path, JSONObject input, long timeoutMs) throws Exception {
            if (closed) throw new IOException("session closed");
            String id = "hs" + nextId.getAndIncrement();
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
            Thread closer = new Thread(() -> ws.close(1000), "heysovra-ws-close");
            closer.setDaemon(true);
            closer.start();
        }

        void dispose() {
            closed = true;
            if (pingTask != null) pingTask.cancel(false);
            pinger.shutdownNow();
            IOException disconnect = new IOException("disconnected");
            for (CompletableFuture<JSONObject> future : pending.values()) {
                future.completeExceptionally(disconnect);
            }
            pending.clear();
        }
    }
}
