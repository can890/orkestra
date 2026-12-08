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
 * Ekran kapalıyken (WebView kapalı olsa dahi) masaüstüne `channel: "heySovra"` üzerinden
 * kalıcı ve otomatik yeniden bağlanan şifreli RPC istemcisi.
 * `heySovra.processVoiceClip` çağrılarını mevcut `MiniWebSocket` + `RemoteCrypto` el sıkışmasıyla yürütür.
 */
public final class HeySovraHostRpc {
    private static final String TAG = "HeySovraRpc";
    public static final String CHANNEL = "heySovra";
    public static final String EVENTS_TOPIC = "heySovra.events";
    public static final String PROCESS_VOICE_CLIP_PATH = "heySovra.processVoiceClip";
    public static final String SEND_MESSAGE_PATH = "heySovra.sendMessage";
    public static final int MAX_PCM_BASE64_LENGTH = 2_400_000;

    public static final String STATE_CONNECTED = "connected";
    public static final String STATE_OFFLINE = "offline";
    public static final String STATE_UNSUPPORTED = "unsupported";
    public static final String STATE_STOPPED = "stopped";

    private static final String CLIENT_NAME = "Android (Hey Sovra)";
    private static final long PING_INTERVAL_MS = 25_000L;
    private static final int IDLE_TIMEOUT_MS = 70_000;
    private static final int LAN_CONNECT_TIMEOUT_MS = 2_000;
    private static final int TUNNEL_CONNECT_TIMEOUT_MS = 12_000;
    private static final int DISCOVERY_TIMEOUT_MS = 6_000;
    private static final int DISCOVERY_MAX_BYTES = 256 * 1024;
    private static final long DISCOVERY_MIN_INTERVAL_MS = 15_000L;
    private static final long UNSUPPORTED_RETRY_MS = 30 * 60_000L;
    static final long AUTH_REJECTED_COOLDOWN_MS = 5 * 60_000L;
    private static final long COMMAND_RPC_TIMEOUT_MS = 35_000L;
    private static final long WAKE_CHECK_RPC_TIMEOUT_MS = 15_000L;
    private static final long[] BACKOFF_MS = {1_500, 3_000, 8_000, 20_000, 45_000, 90_000};

    public interface StatusListener {
        void onConnectionState(boolean connected, String hostId, String state, String detail);
    }

    public interface EventListener {
        void onAnnouncementAudio(String messageId, String audioBase64, String audioMimeType, String text);
    }

    interface HostProvider {
        List<HostConfig> resolveHosts();
    }

    interface LastConnectedHostStore {
        String getLastConnectedHostId();
        void setLastConnectedHostId(String hostId);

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
        public final String audioBase64;
        public final String audioMimeType;
        public final String conversationId;
        public final boolean sessionEnded;
        public final String dispatchedProjectName;
        public final String dispatchedTaskTitle;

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
                String audioBase64,
                String audioMimeType,
                String conversationId,
                boolean sessionEnded,
                String dispatchedProjectName,
                String dispatchedTaskTitle) {
            this.ok = ok;
            this.offline = offline;
            this.unsupported = unsupported;
            this.error = error == null ? "" : error;
            this.hostId = hostId == null ? "" : hostId;
            this.transcript = transcript == null ? "" : transcript;
            this.wakeDetected = wakeDetected;
            this.commandText = commandText == null ? "" : commandText;
            this.reply = reply == null ? "" : reply;
            this.audioBase64 = audioBase64 == null ? "" : audioBase64;
            this.audioMimeType = audioMimeType == null ? "" : audioMimeType;
            this.conversationId = conversationId == null ? "" : conversationId;
            this.sessionEnded = sessionEnded;
            this.dispatchedProjectName = dispatchedProjectName == null ? "" : dispatchedProjectName;
            this.dispatchedTaskTitle = dispatchedTaskTitle == null ? "" : dispatchedTaskTitle;
        }

        static VoiceClipResponse offline(String message) {
            return new VoiceClipResponse(false, true, false, message, "", "", false, "", "", "", "", "", false, "", "");
        }

        static VoiceClipResponse unsupported(String message) {
            return new VoiceClipResponse(false, false, true, message, "", "", false, "", "", "", "", "", false, "", "");
        }

        static VoiceClipResponse failure(String message) {
            return new VoiceClipResponse(false, false, false, message, "", "", false, "", "", "", "", "", false, "", "");
        }
    }

    private final HostProvider hostProvider;
    private final StatusListener statusListener;
    private final LastConnectedHostStore lastConnectedHostStore;
    private final Object sleepLock = new Object();
    private final Object connectWaitLock = new Object();
    private final Map<String, String> lastGoodAddresses = new ConcurrentHashMap<>();
    private final Map<String, Long> lastDiscoveryByHost = new ConcurrentHashMap<>();
    private final Map<String, Long> authRejectedUntilMs = new ConcurrentHashMap<>();
    private final ExecutorService eventExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "heysovra-event-dispatch");
        t.setDaemon(true);
        return t;
    });

    private volatile EventListener eventListener;
    private volatile boolean stopped = false;
    private volatile boolean wakeRequested = false;
    private volatile boolean reloadRequested = false;
    private volatile String lastConnectedHostId = "";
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
        if (lastConnectedHostStore != null) {
            try {
                String saved = lastConnectedHostStore.getLastConnectedHostId();
                this.lastConnectedHostId = saved == null ? "" : saved;
            } catch (RuntimeException ignored) {
                this.lastConnectedHostId = "";
            }
        }
    }

    public void setEventListener(EventListener listener) {
        this.eventListener = listener;
    }

    public synchronized void start() {
        if (loopThread != null) return;
        stopped = false;
        connectionState = STATE_OFFLINE;
        loopThread = new Thread(this::connectionLoop, "heysovra-host-rpc");
        loopThread.setDaemon(true);
        loopThread.start();
    }

    public boolean isConnected() {
        ActiveSession s = activeSession;
        return s != null && !s.closed;
    }

    public String getConnectionState() {
        return connectionState;
    }

    public void reloadHosts() {
        reloadRequested = true;
        authRejectedUntilMs.clear();
        if (STATE_UNSUPPORTED.equals(connectionState)) {
            connectionState = STATE_OFFLINE;
        }
        ActiveSession current = activeSession;
        if (current != null && hostProvider.resolveHosts().isEmpty()) {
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
        if (current != null) {
            current.closeAsync();
        }
        eventExecutor.shutdownNow();
        wakeUp();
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
            JSONObject input = new JSONObject()
                    .put("pcm16Base64", pcm16Base64)
                    .put("sampleRate", sampleRate)
                    .put("mode", mode)
                    .put("source", source)
                    .put("includeAudio", includeAudio);
            long timeoutMs = "command".equals(mode) ? COMMAND_RPC_TIMEOUT_MS : WAKE_CHECK_RPC_TIMEOUT_MS;
            JSONObject result = session.call(PROCESS_VOICE_CLIP_PATH, input, timeoutMs);
            VoiceClipResponse parsed = parseVoiceClipResponse(result, session.host.hostId);
            long elapsedMs = System.currentTimeMillis() - startedAt;
            logI("processVoiceClip done host=" + session.host.hostName
                    + " mode=" + mode
                    + " source=" + source
                    + " b64Len=" + pcm16Base64.length()
                    + " elapsedMs=" + elapsedMs
                    + " ok=" + parsed.ok
                    + " wake=" + parsed.wakeDetected
                    + " transcriptLen=" + parsed.transcript.length()
                    + " replyLen=" + parsed.reply.length()
                    + " audioLen=" + parsed.audioBase64.length()
                    + " sessionEnded=" + parsed.sessionEnded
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

    /** Kayan overlay panelinden yazılan metni `heySovra.sendMessage` ile masaüstüne gönderir. */
    public VoiceClipResponse sendMessage(String text, String source, boolean includeAudio) {
        String cleanText = text == null ? "" : text.trim();
        if (cleanText.isEmpty()) {
            return VoiceClipResponse.failure("Boş mesaj gönderilemez");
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
            JSONObject result = session.call(SEND_MESSAGE_PATH, input, COMMAND_RPC_TIMEOUT_MS);
            VoiceClipResponse parsed = parseSendMessageResponse(result, session.host.hostId, cleanText);
            logI("sendMessage done host=" + session.host.hostName
                    + " elapsedMs=" + (System.currentTimeMillis() - startedAt)
                    + " ok=" + parsed.ok
                    + " replyLen=" + parsed.reply.length()
                    + " sessionEnded=" + parsed.sessionEnded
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

    private ActiveSession waitForSession(long maxWaitMs) {
        ActiveSession existing = activeSession;
        if (existing != null && !existing.closed) return existing;
        if (STATE_UNSUPPORTED.equals(connectionState)) return null;
        wakeUp();
        long deadline = System.currentTimeMillis() + maxWaitMs;
        synchronized (connectWaitLock) {
            while (!stopped) {
                ActiveSession s = activeSession;
                if (s != null && !s.closed) return s;
                if (STATE_UNSUPPORTED.equals(connectionState)) return null;
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) return null;
                try {
                    connectWaitLock.wait(Math.min(left, 500L));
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
                connectionState = STATE_OFFLINE;
                notifyStatus(false, "", STATE_OFFLINE, "Eşleşmiş bilgisayar bulunamadı");
                sleep(5_000L);
                continue;
            }
            List<HostConfig> orderedHosts = orderHostsForReconnect(
                    hosts, lastConnectedHostId, authRejectedUntilMs, System.currentTimeMillis());
            boolean establishedAny = false;
            boolean unsupportedAny = false;
            String unsupportedHostId = "";
            for (HostConfig host : orderedHosts) {
                if (stopped || reloadRequested) break;
                try {
                    if (tryHost(host)) {
                        establishedAny = true;
                        break;
                    }
                } catch (UnsupportedChannelException unsupported) {
                    unsupportedAny = true;
                    unsupportedHostId = host.hostId;
                }
            }
            if (stopped) break;
            if (establishedAny) {
                attempt = 0;
                sleep(BACKOFF_MS[0]);
                continue;
            }
            if (unsupportedAny) {
                connectionState = STATE_UNSUPPORTED;
                notifyStatus(
                        false,
                        unsupportedHostId,
                        STATE_UNSUPPORTED,
                        "Masaüstü Hey Sovra kanalını desteklemiyor");
                synchronized (connectWaitLock) {
                    connectWaitLock.notifyAll();
                }
                sleep(UNSUPPORTED_RETRY_MS);
                continue;
            }
            connectionState = STATE_OFFLINE;
            notifyStatus(false, "", STATE_OFFLINE, "Masaüstü çevrimdışı");
            long delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
            attempt++;
            sleep(delay);
        }
        connectionState = STATE_STOPPED;
        notifyStatus(false, "", STATE_STOPPED, "Durduruldu");
    }

    /**
     * Son başarılı bağlanılan bilgisayarı her zaman ilk sıraya alır ve kimlik doğrulaması
     * reddedilmiş bilgisayarları soğuma süresi boyunca atlar.
     */
    static List<HostConfig> orderHostsForReconnect(
            List<HostConfig> hosts,
            String preferredHostId,
            Map<String, Long> authRejectedUntilMs,
            long nowMs) {
        if (hosts == null || hosts.isEmpty()) return Collections.emptyList();
        List<HostConfig> eligible = new ArrayList<>(hosts.size());
        for (HostConfig host : hosts) {
            if (host == null) continue;
            Long blockedUntil = authRejectedUntilMs != null ? authRejectedUntilMs.get(host.hostId) : null;
            if (blockedUntil != null && blockedUntil > nowMs) {
                continue;
            }
            eligible.add(host);
        }
        if (eligible.size() <= 1 || preferredHostId == null || preferredHostId.isEmpty()) {
            return eligible;
        }
        List<HostConfig> ordered = new ArrayList<>(eligible.size());
        for (HostConfig host : eligible) {
            if (preferredHostId.equals(host.hostId)) {
                ordered.add(host);
            }
        }
        for (HostConfig host : eligible) {
            if (!preferredHostId.equals(host.hostId)) {
                ordered.add(host);
            }
        }
        return ordered;
    }

    private boolean tryHost(HostConfig host) throws UnsupportedChannelException {
        List<String> candidates = orderedAddresses(host);
        List<String> tried = new ArrayList<>();
        try {
            for (String address : candidates) {
                if (stopped) return false;
                tried.add(address);
                if (connectAndRun(host, address)) return true;
            }
            if (stopped) return false;
            List<String> discovered = discoverAddresses(host);
            for (String address : discovered) {
                if (stopped) return false;
                if (tried.contains(address)) continue;
                tried.add(address);
                if (connectAndRun(host, address)) return true;
            }
        } catch (AuthRejectedException rejected) {
            long until = System.currentTimeMillis() + AUTH_REJECTED_COOLDOWN_MS;
            authRejectedUntilMs.put(host.hostId, until);
            logW("Auth rejected host=" + host.hostName + "; skipping for "
                    + (AUTH_REJECTED_COOLDOWN_MS / 1000L) + "s");
        }
        return false;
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
        for (String addr : host.addresses) {
            if (!out.contains(addr)) out.add(addr);
        }
        return out;
    }

    private boolean connectAndRun(HostConfig host, String address)
            throws UnsupportedChannelException, AuthRejectedException {
        boolean tunnel = address.startsWith("wss://");
        logI("Connecting host=" + host.hostName + " tunnel=" + tunnel);
        MiniWebSocket ws;
        try {
            ws = MiniWebSocket.connect(
                    HostConfig.urlFor(address, host.port),
                    tunnel ? TUNNEL_CONNECT_TIMEOUT_MS : LAN_CONNECT_TIMEOUT_MS);
        } catch (IOException | RuntimeException error) {
            logW("Socket connect failed host=" + host.hostName
                    + " tunnel=" + tunnel
                    + " err=" + error.getClass().getSimpleName() + ": " + error.getMessage());
            return false;
        }

        ActiveSession session;
        try {
            session = handshake(host, ws);
        } catch (UnsupportedChannelException unsupported) {
            logW("Handshake rejected host=" + host.hostName + " reason=" + unsupported.getMessage());
            ws.close(1000);
            throw unsupported;
        } catch (AuthRejectedException rejected) {
            logW("Handshake auth rejected host=" + host.hostName);
            ws.close(1000);
            throw rejected;
        } catch (Exception error) {
            logW("Handshake failed host=" + host.hostName
                    + " err=" + error.getClass().getSimpleName() + ": " + error.getMessage());
            ws.close(1000);
            return false;
        }

        logI("Handshake OK host=" + host.hostName + " channel=" + CHANNEL);
        lastGoodAddresses.put(host.hostId, address);
        authRejectedUntilMs.remove(host.hostId);
        lastConnectedHostId = host.hostId;
        if (lastConnectedHostStore != null) {
            try {
                lastConnectedHostStore.setLastConnectedHostId(host.hostId);
                lastConnectedHostStore.setLastGoodAddress(host.hostId, address);
            } catch (RuntimeException ignored) {
            }
        }
        activeSession = session;
        connectionState = STATE_CONNECTED;
        synchronized (connectWaitLock) {
            connectWaitLock.notifyAll();
        }
        notifyStatus(true, host.hostId, STATE_CONNECTED, host.hostName);

        String closeReason = "closed";
        try {
            session.runReadLoop();
        } catch (SocketTimeoutException timeout) {
            closeReason = "idle-timeout";
        } catch (Exception error) {
            closeReason = error.getClass().getSimpleName() + ": " + error.getMessage();
        } finally {
            logI("Disconnected host=" + host.hostName + " reason=" + closeReason);
            activeSession = null;
            session.dispose();
            ws.close(1000);
            connectionState = STATE_OFFLINE;
            notifyStatus(false, host.hostId, STATE_OFFLINE, "Masaüstü bağlantısı kesildi");
        }
        return true;
    }

    static boolean isAcceptedWelcomeChannel(JSONObject welcome) {
        return welcome != null && CHANNEL.equals(welcome.optString("channel", ""));
    }

    private ActiveSession handshake(HostConfig host, MiniWebSocket ws)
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
        if (welcomeMsg.text) throw new AuthRejectedException("auth rejected");
        JSONObject welcome = new JSONObject(new String(opener.open(welcomeMsg.data), StandardCharsets.UTF_8));
        if (!"welcome".equals(welcome.optString("t"))) throw new IOException("bad welcome");
        if (!isAcceptedWelcomeChannel(welcome)) {
            ws.close(1000);
            throw new UnsupportedChannelException("heySovra channel unsupported");
        }
        return new ActiveSession(host, ws, sealer, opener);
    }

    private List<String> discoverAddresses(HostConfig host) {
        String discoveryUrl = host.discoveryUrl;
        if (discoveryUrl == null || !discoveryUrl.startsWith("https://")) {
            return Collections.emptyList();
        }
        long now = System.currentTimeMillis();
        Long last = lastDiscoveryByHost.get(host.hostId);
        if (last != null && now - last < DISCOVERY_MIN_INTERVAL_MS) {
            return Collections.emptyList();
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
            if (status < 200 || status >= 300) return Collections.emptyList();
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
            return Collections.emptyList();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static List<String> parseDiscovery(String body, String hostId) {
        if (body == null || body.isEmpty() || hostId == null || hostId.isEmpty()) {
            return Collections.emptyList();
        }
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
            addCandidate(out, host.optString("tunnelUrl", ""));
            JSONArray raw = host.optJSONArray("addresses");
            if (raw != null) {
                for (int i = 0; i < raw.length() && out.size() < 6; i++) {
                    addCandidate(out, raw.optString(i, ""));
                }
            }
            return out;
        } catch (JSONException ignored) {
            return Collections.emptyList();
        }
    }

    private static void addCandidate(List<String> out, String raw) {
        if (raw == null || out.size() >= 6) return;
        String value = raw.trim();
        if (value.isEmpty() || value.startsWith("ws://") || out.contains(value)) return;
        out.add(value);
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
        if (eventListener == null || stopped || eventExecutor.isShutdown()) return;
        try {
            eventExecutor.execute(() -> {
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
        // Masaüstü sözleşmesi: `reply` bir `HeySovraMessage` nesnesi ({ text, audioBase64, dispatchedTask, ... })
        // veya düz metin olabilir; her iki biçimi de eksiksiz çöz.
        JSONObject replyObj = payload.optJSONObject("reply");
        String reply = replyObj != null
                ? replyObj.optString("text", "")
                : payload.optString("reply", "");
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
        JSONObject dispatchedObj = extractDispatchedTaskObject(payload, replyObj);
        String dispatchedProjectName = dispatchedObj != null ? dispatchedObj.optString("projectName", "") : "";
        String dispatchedTaskTitle = dispatchedObj != null ? dispatchedObj.optString("taskTitle", "") : "";
        return new VoiceClipResponse(
                true,
                false,
                false,
                "",
                hostId,
                transcript,
                wakeDetected,
                commandText,
                reply,
                audioBase64,
                audioMimeType,
                conversationId,
                sessionEnded,
                dispatchedProjectName,
                dispatchedTaskTitle);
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
        JSONObject dispatchedObj = extractDispatchedTaskObject(payload, messageObj);
        String dispatchedProjectName = dispatchedObj != null ? dispatchedObj.optString("projectName", "") : "";
        String dispatchedTaskTitle = dispatchedObj != null ? dispatchedObj.optString("taskTitle", "") : "";
        return new VoiceClipResponse(
                true,
                false,
                false,
                "",
                hostId,
                userText == null ? "" : userText,
                false,
                userText == null ? "" : userText,
                reply,
                audioBase64,
                audioMimeType,
                conversationId,
                sessionEnded,
                dispatchedProjectName,
                dispatchedTaskTitle);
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
                if (!"audio".equals(event.optString("type", ""))) return;
                if (!"mobile".equals(event.optString("channel", ""))) return;
                if (!event.optBoolean("announcement", false)) return;
                String messageId = event.optString("messageId", "");
                String audioBase64 = event.optString("audioBase64", "");
                String audioMimeType = event.optString("audioMimeType", "");
                if (audioMimeType.isEmpty()) audioMimeType = "audio/wav";
                String announcementText = event.optString("announcementText", "");
                if (audioBase64.trim().isEmpty() && announcementText.trim().isEmpty()) return;
                dispatchAnnouncementAudio(messageId, audioBase64, audioMimeType, announcementText);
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
