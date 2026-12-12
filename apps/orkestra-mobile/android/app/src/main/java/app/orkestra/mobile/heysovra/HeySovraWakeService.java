package app.orkestra.mobile.heysovra;

import android.Manifest;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Base64;
import android.util.Log;
import android.view.KeyEvent;
import java.util.Collections;
import java.util.List;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import app.orkestra.mobile.MainActivity;
import app.orkestra.mobile.R;
import app.orkestra.mobile.agentnotify.AgentNotifyBridge;
import app.orkestra.mobile.wearsync.SovraWearCompanion;
import java.io.ByteArrayOutputStream;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;

/**
 * Ekran kapalı ve uygulama arka plandayken dahi "Hey Sovra" uyanma sözcüğünü dinleyen,
 * düşük güçlü yerel VAD + 400 ms ön tamponlu ön plan mikrofon servisi (Android 14+: microphone).
 * - Wake-check RPC'leri ayrı tek-uçuşlu iş parçacığında çalışır; AudioRecord döngüsü asla bloklanmaz.
 * - Telefon görüşmesi, VoIP veya dikte sırasında mikrofonu anında bırakır; bitince geri alır.
 * - Bluetooth / kablolu kulaklık bağlanıp ayrıldığında dinamik olarak yönlendirir.
 */
public final class HeySovraWakeService extends Service {
    public static final String ACTION_START = "app.orkestra.mobile.heysovra.START";
    public static final String ACTION_STOP = "app.orkestra.mobile.heysovra.STOP";
    public static final String ACTION_MANUAL_LISTEN = "app.orkestra.mobile.heysovra.MANUAL_LISTEN";
    public static final String ACTION_TRIGGER_LISTEN = "app.orkestra.mobile.heysovra.TRIGGER_LISTEN";
    public static final String ACTION_RELOAD_HOSTS = "app.orkestra.mobile.heysovra.RELOAD_HOSTS";
    public static final String ACTION_REFRESH_HEADSET_TRIGGER = "app.orkestra.mobile.heysovra.REFRESH_HEADSET_TRIGGER";

    public static final String ACTION_OPEN_HEY_SOVRA = "app.orkestra.mobile.OPEN_HEY_SOVRA";
    public static final String EXTRA_CONVERSATION_ID = "heysovra.conversationId";
    public static final String EXTRA_HOST_ID = "heysovra.hostId";
    public static final String EXTRA_AUTO_START = "heysovra.autoStart";

    public static final String CHANNEL_SERVICE = "hey_sovra_service";
    public static final String CHANNEL_REPLY = "hey_sovra_reply";
    private static final int ONGOING_NOTIFICATION_ID = 4410;
    private static final int REPLY_NOTIFICATION_ID = 4411;
    private static final int OPEN_FALLBACK_NOTIFICATION_ID = 4413;

    private static final String TAG = "HeySovraWake";

    public static final int SAMPLE_RATE = 16_000;
    public static final int BLOCK_MS = 100;
    public static final int BLOCK_SAMPLES = (SAMPLE_RATE * BLOCK_MS) / 1000; // 1600
    public static final int PRE_ROLL_BLOCKS = 4; // 400 ms

    // Wake-check VAD sınırları (kilitli ekran / arka plan)
    static final int WAKE_SILENCE_BLOCKS = 5; // ~500 ms
    private static final int WAKE_MAX_BLOCKS = 50; // 5.0 sn
    static final int WAKE_MIN_SPEECH_BLOCKS = 3; // 300 ms

    // Komut kaydı sınırları (kilitli ekran / yedek PCM)
    public static final int CMD_START_WAIT_BLOCKS = 55; // 5.5 sn konuşma başlangıcı bekle
    public static final int FOLLOWUP_START_WAIT_BLOCKS = 60; // 6.0 sn sessiz devam konuşması bekle
    public static final int CMD_SILENCE_BLOCKS = 6; // 600 ms sessizlikte bitir
    public static final int FOLLOWUP_SILENCE_BLOCKS = 5; // 500 ms sessizlikte bitir
    static final long CHIME_ECHO_DRAIN_MS = 160L; // Donanım AEC ile kısa yankı boşaltma
    public static final int CMD_MAX_BLOCKS = 120; // 12.0 sn azami kayıt
    static final int MAX_FOLLOWUP_TURNS = 5;
    static final int MAX_BARE_WAKE_RETRIES = 1;
    static final int ZERO_PCM_WARN_BLOCKS = 100; // 10.0 sn kesintisiz sıfır PCM
    static final long ONE_SHOT_OVERLAY_KEEPALIVE_MS = 8_000L;

    // Cihaz içi akışlı Türkçe tanıma (sherpa-onnx) ile anlık uyanma ve canlı komut yazısı
    private static final int KWS_RING_BLOCKS = 20; // 2.0 sn geri sarma tamponu
    private static final int KWS_PRE_ROLL_BLOCKS = 4; // 400 ms konuşma öncesi
    private static final int KWS_END_SILENCE_BLOCKS = 6; // 600 ms sessizlikte cümleyi kapat
    private static final int KWS_MAX_BLOCKS = 80; // 8.0 sn'de akışı yuvarla (TV / sürekli konuşma)
    private static final int KWS_ROLL_BLOCKS = 15; // yuvarlarken son 1.5 sn yeniden beslenir
    static final int LOCAL_CMD_SILENCE_BLOCKS = 7; // 700 ms sessizlikte komut biter
    static final int LOCAL_BARE_WAKE_SILENCE_BLOCKS = 4; // "Hey Sovra" sonrası 400 ms sessizlik
    /** Yarım duyulan "Hey Sovra" için ifade (ön tampon + bitiş sessizliği dahil) en çok 2.6 sn. */
    static final int KWS_NEAR_MISS_MAX_BLOCKS = 26;
    private static final int LOCAL_CLAIM_PENDING = 0;
    private static final int LOCAL_CLAIM_GRANTED = 1;
    private static final int LOCAL_CLAIM_DENIED = 2;

    public static final double MIN_SPEECH_RMS = 115.0;
    public static final double INITIAL_NOISE_FLOOR = 35.0;
    private static final long ECHO_COOLDOWN_MS = 380L;
    private static final int RMS_LOG_INTERVAL_BLOCKS = 50; // ~5 sn
    static final int MAX_RECENT_ANNOUNCEMENT_IDS = 16;

    public interface InAppCaptureCallback {
        void onStarted();
        void onLevel(float level);
        void onCaptured(String pcm16Base64, int sampleRate, int durationMs);
        void onEmpty();
        void onCancelled();
        void onError(String message);
    }

    static final class InAppCaptureSession {
        final InAppCaptureCallback callback;
        volatile boolean stopRequested = false;
        volatile boolean cancelRequested = false;

        InAppCaptureSession(InAppCaptureCallback callback) {
            this.callback = callback;
        }
    }

    private static final class PendingWakeResult {
        final HeySovraHostRpc.VoiceClipResponse response;
        final String audioBase64;
        final double noiseFloor;
        final boolean locallyConfirmed;
        final String localTranscript;
        final String localCommandText;

        PendingWakeResult(
                HeySovraHostRpc.VoiceClipResponse response,
                String audioBase64,
                double noiseFloor) {
            this(response, audioBase64, noiseFloor, false, "", "");
        }

        PendingWakeResult(
                HeySovraHostRpc.VoiceClipResponse response,
                String audioBase64,
                double noiseFloor,
                boolean locallyConfirmed,
                String localTranscript,
                String localCommandText) {
            this.response = response;
            this.audioBase64 = audioBase64;
            this.noiseFloor = noiseFloor;
            this.locallyConfirmed = locallyConfirmed;
            this.localTranscript = localTranscript == null ? "" : localTranscript;
            this.localCommandText = localCommandText == null ? "" : localCommandText;
        }
    }

    private static final Object IN_APP_LOCK = new Object();
    private static final Object MIC_RELEASE_LOCK = new Object();
    private static volatile InAppCaptureSession activeInAppSession = null;

    private static volatile boolean running = false;
    private static volatile boolean audioLoopAlive = false;
    private static volatile boolean audioRecordHeld = false;
    private static volatile String liveState = HeySovraPrefs.STATUS_OFF;
    private static volatile String activeHostId = "";
    private static volatile String activeHostName = "";
    private static volatile long globalSuppressMicUntilMs = 0L;
    private static volatile boolean externalDictationActive = false;
    private static volatile boolean liveDictationMicPaused = false;

    private Handler main;
    private HeySovraPrefs prefs;
    private HeySovraSpeaker speaker;
    private HeySovraHostRpc hostRpc;
    private HeySovraOverlayController overlayController;
    private HeySovraLiveDictation serviceLiveDictation;
    private volatile java.util.concurrent.CountDownLatch activeDictationLatch = null;
    private volatile boolean forceAudioRecordFallbackOnce = false;
    private volatile boolean localUtteranceCapturing = false;
    private volatile boolean localCaptureFinishRequested = false;
    private volatile int localClaimState = LOCAL_CLAIM_GRANTED;
    private final AtomicInteger localClaimGen = new AtomicInteger(0);
    /** Yerel sesli tur kuşağı: söz kesmede artar, eski turun geç gelen cevabı yok sayılır. */
    private final AtomicInteger localTurnGen = new AtomicInteger(0);
    /** Son cevap TV kumanda turuysa sonraki komut için daha uzun beklenir. */
    private volatile boolean lastReplyRemoteMode = false;
    /** Son yerel uyanmanın netliği (dB) ve cihaz hakemliği isteği. */
    private volatile double lastWakeScoreDb = 0.0;
    private volatile boolean pendingWakeClaim = false;
    /** Sahip-ses kilidi: son uyanmanın ham sesi (PCM16 LE); hakemlik isteğine bir kez eklenir. */
    private volatile byte[] lastWakePcm = null;
    /** Son hakemlik yanıtı masaüstünde sahip-ses kilidinin açık olduğunu söyledi mi. */
    private volatile boolean sessionSpeakerLock = false;
    /** Son yerel komutun ham sesi (≤12 sn); kilit açıksa sendMessage'a eklenir. */
    private volatile byte[] lastUtterancePcm = null;
    /** Cevap bekleme / seslendirme ayrı iş parçacığında; ses döngüsü bu sırada "Hey Sovra"yı dinler. */
    private final ExecutorService voiceTurnExecutor = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "heysovra-voice-turn");
        t.setDaemon(true);
        return t;
    });
    private volatile boolean pendingBareWakeLiveDictation = false;
    private final ExecutorService overlayRpcExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "heysovra-overlay-rpc");
        t.setDaemon(true);
        return t;
    });
    private final ExecutorService wakeCheckExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "heysovra-wake-check");
        t.setDaemon(true);
        return t;
    });
    private final AtomicBoolean wakeCheckInFlight = new AtomicBoolean(false);
    private final AtomicBoolean flushingOfflineNotes = new AtomicBoolean(false);
    private final AtomicReference<PendingWakeResult> pendingWakeResult = new AtomicReference<>(null);
    private volatile boolean streamingReplyAutoRelisten = false;
    private volatile String activeStreamingTurnKey = "";
    private volatile boolean bargeInInterrupted = false;

    private PowerManager.WakeLock wakeLock;
    private ConnectivityManager.NetworkCallback networkCallback;
    private AudioDeviceCallback audioDeviceCallback;
    private MediaSession headsetMediaSession;

    private boolean inForeground = false;
    private volatile boolean stopRequested = false;
    private volatile boolean manualListenRequested = false;
    private volatile boolean desktopConnected = false;
    private volatile boolean activeOverlaySession = false;
    private volatile boolean overlayTypedInterrupt = false;
    private volatile boolean overlayReplyInProgress = false;
    private volatile boolean audioDeviceChanged = false;
    private final AtomicInteger overlayDismissSeq = new AtomicInteger(0);
    private volatile long suppressMicUntilMs = 0L;
    private final AtomicInteger sessionGen = new AtomicInteger(0);
    private volatile int activeSessionGen = 0;
    private volatile Runnable pendingOneShotShutdown;
    private final Deque<String> recentAnnouncementIds = new ArrayDeque<>(MAX_RECENT_ANNOUNCEMENT_IDS + 1);
    private final Object clientActionDedupeLock = new Object();
    private volatile String lastExecutedClientActionMessageId = "";
    private final Deque<String> recentClientActionMessageIds = new ArrayDeque<>(MAX_RECENT_ANNOUNCEMENT_IDS + 1);
    private Thread audioThread;
    private String lastNotificationText = "";

    static boolean shouldExecuteClientActionForMessage(
            String lastExecutedMessageId, Deque<String> recentMessageIds, String messageId, int maxSize) {
        String cleanId = messageId == null ? "" : messageId.trim();
        if (cleanId.isEmpty()) return true;
        if (cleanId.equals(lastExecutedMessageId)) return false;
        return recordAnnouncementIdIfNew(recentMessageIds, cleanId, maxSize);
    }

    private boolean claimClientActionExecution(String messageId) {
        String cleanId = messageId == null ? "" : messageId.trim();
        if (cleanId.isEmpty()) return true;
        synchronized (clientActionDedupeLock) {
            if (!shouldExecuteClientActionForMessage(
                    lastExecutedClientActionMessageId,
                    recentClientActionMessageIds,
                    cleanId,
                    MAX_RECENT_ANNOUNCEMENT_IDS)) {
                return false;
            }
            lastExecutedClientActionMessageId = cleanId;
            return true;
        }
    }

    static boolean recordAnnouncementIdIfNew(Deque<String> recentIds, String messageId, int maxSize) {
        if (messageId == null || messageId.trim().isEmpty()) return true;
        String key = messageId.trim();
        if (recentIds.contains(key)) {
            return false;
        }
        while (recentIds.size() >= maxSize) {
            recentIds.removeFirst();
        }
        recentIds.addLast(key);
        return true;
    }

    static int startModeForPreference(boolean continuousEnabled) {
        return continuousEnabled ? START_STICKY : START_NOT_STICKY;
    }

    static boolean shouldStopAfterOneShotCommand(boolean continuousEnabled, boolean pendingManualListen) {
        return !continuousEnabled && !pendingManualListen;
    }

    static long oneShotShutdownDelayMs(boolean overlayShowing) {
        return overlayShowing ? ONE_SHOT_OVERLAY_KEEPALIVE_MS : 0L;
    }

    static boolean shouldYieldMicrophone(int audioMode, boolean dictationActive) {
        return shouldYieldMicrophone(audioMode, dictationActive, false);
    }

    static boolean shouldYieldMicrophone(
            int audioMode, boolean externalDictation, boolean liveDictationPaused) {
        return externalDictation || liveDictationPaused || HeySovraAudioUtils.isCallOrVoipMode(audioMode);
    }

    /**
     * Ekran açık ve kilitli değilken Android yerel `SpeechRecognizer` ile canlı kelime kelime dikte
     * kullanılır; ekran kapalı/kilitliyken veya konuşmacı kilidi açıkken ham PCM yakalayan
     * `AudioRecord` + `SovraLocalStt` + `verifySpeaker` hattı korunur.
     */
    static boolean shouldUseLiveDictationForOverlay(
            boolean screenInteractive, boolean deviceLocked, boolean liveDictationAvailable) {
        return shouldUseLiveDictationForOverlay(
                screenInteractive, deviceLocked, liveDictationAvailable, false);
    }

    static boolean shouldUseLiveDictationForOverlay(
            boolean screenInteractive,
            boolean deviceLocked,
            boolean liveDictationAvailable,
            boolean speakerLockActive) {
        if (speakerLockActive) return false;
        return screenInteractive && !deviceLocked && liveDictationAvailable;
    }

    static boolean isBareWakeTranscript(String transcript) {
        WakeWordMatcher.MatchResult match = WakeWordMatcher.match(transcript);
        return match.matched && match.commandText.isEmpty();
    }

    static boolean shouldContinueFollowup(
            boolean continuousEnabled, boolean sessionEnded, String transcript) {
        if (!continuousEnabled || sessionEnded) return false;
        return !WakeWordMatcher.isCloseCommand(transcript);
    }

    /**
     * Wave 3 otomatik yeniden dinleme (auto-relisten) kararı:
     * Yanıt veya son ses parçası `autoRelisten: true` taşıyorsa (netleştirme sorusu veya
     * "Onaylıyor musun?" güvenlik onayı) sürekli dinleme kapalı olsa bile tek seferlik taze
     * takip dinleme penceresi açar.
     */
    static boolean shouldAutoRelisten(
            boolean continuousEnabled,
            boolean sessionEnded,
            boolean autoRelisten,
            String transcript) {
        if (sessionEnded) return false;
        if (WakeWordMatcher.isCloseCommand(transcript)) return false;
        if (autoRelisten) return true;
        return continuousEnabled;
    }

    /**
     * Bluetooth kulaklık sesli komut tuşu: normal müzik oynat/duraklat/ileri/geri tuşlarını
     * ASLA çalmadan yalnızca `KEYCODE_VOICE_ASSIST` tuşunda tetiklenir (JUnit test edilebilir).
     */
    static boolean shouldTriggerFromMediaKey(int keyCode, int keyAction, boolean headsetTriggerEnabled) {
        return headsetTriggerEnabled
                && keyAction == KeyEvent.ACTION_DOWN
                && keyCode == KeyEvent.KEYCODE_VOICE_ASSIST;
    }

    static boolean isListenTriggerAction(String action) {
        return ACTION_MANUAL_LISTEN.equals(action)
                || ACTION_TRIGGER_LISTEN.equals(action)
                || Intent.ACTION_VOICE_COMMAND.equals(action);
    }

    public static boolean isRunning() {
        return running;
    }

    /** Servisin hem ön planda hem de canlı mikrofon döngüsüyle gerçekten dinlediğini doğrular. */
    public static boolean isHealthy() {
        return running && audioLoopAlive;
    }

    static boolean shouldAutoStartOnAppResume(boolean enabled, boolean micGranted, boolean healthy) {
        return enabled && micGranted && !healthy;
    }

    public static String currentState() {
        return liveState;
    }

    public static String currentHostId() {
        return activeHostId;
    }

    public static String currentHostName() {
        return activeHostName;
    }

    /**
     * Uygulama içi sesli özet (MainActivity TTS / voiceSpeech) çalarken uyanma mikrofonunu bastırır.
     */
    public static void suppressMicFor(long durationMs) {
        if (durationMs <= 0L) {
            clearMicSuppression();
            return;
        }
        long clamped = Math.min(durationMs, 120_000L);
        long until = System.currentTimeMillis() + clamped;
        if (until > globalSuppressMicUntilMs) {
            globalSuppressMicUntilMs = until;
        }
    }

    public static void clearMicSuppression() {
        globalSuppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
    }

    /** Uygulama içi SpeechRecognizer diktesi çalışırken arka plan mikrofonunu hemen bırakır. */
    public static void setDictationActive(boolean active) {
        externalDictationActive = active;
        if (!active) {
            synchronized (MIC_RELEASE_LOCK) {
                MIC_RELEASE_LOCK.notifyAll();
            }
        }
    }

    /**
     * Hey Sovra canlı `SpeechRecognizer` diktesi başlarken arka plan `AudioRecord` mikrofonunu
     * çift-mikrofon çakışması olmadan duraklatır.
     */
    public static void pauseMicForLiveDictation() {
        liveDictationMicPaused = true;
    }

    /**
     * Arka plan `AudioRecord` mikrofonunu duraklatır ve donanımın bırakılmasını en çok `maxWaitMs`
     * boyunca bekler (ana UI iş parçacığında uzun bekletmeden arka planda çağrılmalıdır).
     */
    public static boolean pauseMicForLiveDictationAndAwaitRelease(long maxWaitMs) {
        pauseMicForLiveDictation();
        if (!audioRecordHeld) return true;
        long deadline = System.currentTimeMillis() + Math.max(0L, maxWaitMs);
        synchronized (MIC_RELEASE_LOCK) {
            while (audioRecordHeld) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0L) return false;
                try {
                    MIC_RELEASE_LOCK.wait(remaining);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    return !audioRecordHeld;
                }
            }
            return true;
        }
    }

    /** Canlı `SpeechRecognizer` diktesi bitince arka plan uyandırma mikrofonunu hemen devam ettirir. */
    public static void resumeMicAfterLiveDictation() {
        liveDictationMicPaused = false;
        synchronized (MIC_RELEASE_LOCK) {
            MIC_RELEASE_LOCK.notifyAll();
        }
    }

    static boolean isLiveDictationMicPaused() {
        return liveDictationMicPaused;
    }

    /**
     * Arka plan servisi çalışırken uygulama içi mikrofon butonunun açık AudioRecord'u
     * sıfır çakışmayla geçici olarak devralmasını sağlar.
     */
    public static boolean requestInAppCapture(InAppCaptureCallback callback) {
        if (callback == null || !running) return false;
        synchronized (IN_APP_LOCK) {
            if (!running) return false;
            InAppCaptureSession previous = activeInAppSession;
            if (previous != null) {
                previous.cancelRequested = true;
            }
            activeInAppSession = new InAppCaptureSession(callback);
            logI("In-app capture requested on shared wake AudioRecord");
            return true;
        }
    }

    public static void stopInAppCapture() {
        synchronized (IN_APP_LOCK) {
            if (activeInAppSession != null) {
                activeInAppSession.stopRequested = true;
            }
        }
    }

    public static void cancelInAppCapture() {
        synchronized (IN_APP_LOCK) {
            if (activeInAppSession != null) {
                activeInAppSession.cancelRequested = true;
            }
        }
    }

    public static boolean start(Context context) {
        if (context == null) return false;
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        Intent intent = new Intent(context, HeySovraWakeService.class).setAction(ACTION_START);
        ContextCompat.startForegroundService(context, intent);
        return true;
    }

    /**
     * Kullanıcı arka plan dinlemeyi açık bıraktıysa (örn. APK güncellemesi, cihaz yeniden
     * başlatma veya sistem temizliği sonrası) uygulama ön plana gelince servisi otomatik canlandırır.
     */
    public static boolean ensureStartedIfEnabled(Context context) {
        if (context == null) return false;
        boolean enabled = HeySovraPrefs.isEnabled(context);
        boolean micGranted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
        if (!shouldAutoStartOnAppResume(enabled, micGranted, isHealthy())) {
            return false;
        }
        try {
            boolean ok = start(context);
            if (ok) {
                logI("Auto-started HeySovraWakeService on foreground resume (running="
                        + running + ", audioLoopAlive=" + audioLoopAlive + ")");
                cancelRestartPromptNotification(context);
            }
            return ok;
        } catch (RuntimeException error) {
            logW("ensureStartedIfEnabled failed: "
                    + error.getClass().getSimpleName() + ": " + error.getMessage());
            return false;
        }
    }

    private static void cancelRestartPromptNotification(Context context) {
        if (context == null) return;
        try {
            NotificationManagerCompat.from(context).cancel(HeySovraBootReceiver.RESTART_PROMPT_ID);
        } catch (RuntimeException ignored) {
        }
    }

    public static void stop(Context context) {
        if (context == null) return;
        new HeySovraPrefs(context).setEnabled(false);
        try {
            context.stopService(new Intent(context, HeySovraWakeService.class));
        } catch (RuntimeException ignored) {
        }
    }

    public static void manualListen(Context context) {
        triggerListen(context);
    }

    /** Hızlı Ayarlar kutucuğu, Varsayılan Asistan, kısayol veya kulaklıktan anlık dinleme başlatır. */
    public static boolean triggerListen(Context context) {
        if (context == null) return false;
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        Intent intent = new Intent(context, HeySovraWakeService.class).setAction(ACTION_TRIGGER_LISTEN);
        try {
            ContextCompat.startForegroundService(context, intent);
            return true;
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    public static void refreshHeadsetTrigger(Context context) {
        if (context == null || !running) return;
        try {
            context.startService(new Intent(context, HeySovraWakeService.class)
                    .setAction(ACTION_REFRESH_HEADSET_TRIGGER));
        } catch (RuntimeException ignored) {
        }
    }

    public static void reloadHosts(Context context) {
        if (context == null || !running) return;
        try {
            context.startService(new Intent(context, HeySovraWakeService.class).setAction(ACTION_RELOAD_HOSTS));
        } catch (RuntimeException ignored) {
        }
    }

    public static void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context == null) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;

        NotificationChannel service = new NotificationChannel(
                CHANNEL_SERVICE,
                "Hey Sovra arka plan dinleme",
                NotificationManager.IMPORTANCE_LOW);
        service.setDescription("Ekran kapalıyken Hey Sovra sesli uyanma servisinin açık olduğunu gösterir.");
        service.setShowBadge(false);
        manager.createNotificationChannel(service);

        NotificationChannel reply = new NotificationChannel(
                CHANNEL_REPLY,
                "Hey Sovra yanıtları",
                NotificationManager.IMPORTANCE_DEFAULT);
        reply.setDescription("Hey Sovra yanıtlarını ve yeniden başlatma hatırlatmalarını gösterir.");
        manager.createNotificationChannel(reply);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        main = new Handler(Looper.getMainLooper());
        prefs = new HeySovraPrefs(this);
        speaker = new HeySovraSpeaker(this);
        serviceLiveDictation = new HeySovraLiveDictation(this, main);
        overlayController = new HeySovraOverlayController(this, main, new HeySovraOverlayController.Callback() {
            @Override
            public void onSendTypedText(String text, List<HeySovraContextCapture.Attachment> attachments) {
                cancelPendingOneShotShutdown();
                cancelActiveServiceLiveDictation();
                handleOverlayTypedText(text, attachments);
            }

            @Override
            public void onMicPressed() {
                cancelPendingOneShotShutdown();
                if (serviceLiveDictation != null && serviceLiveDictation.isActive()) {
                    // Canlı dikte zaten sürerken mikrofona dokunulursa mevcut cümleyi hemen sonlandırıp gönder.
                    serviceLiveDictation.stop();
                    return;
                }
                if (localUtteranceCapturing) {
                    // Yerel canlı yazım sürerken dokunulursa cümleyi hemen bitirip gönder.
                    localCaptureFinishRequested = true;
                    return;
                }
                overlayDismissSeq.incrementAndGet();
                overlayController.cancelScheduledAutoDismiss();
                activeOverlaySession = true;
                bargeInInterrupted = true;
                streamingReplyAutoRelisten = false;
                overlayReplyInProgress = false;
                overlayTypedInterrupt = false;
                suppressMicUntilMs = 0L;
                if (speaker != null) speaker.stopCurrent();
                overlayController.setLivePartialTranscript("");
                overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
                manualListenRequested = true;
            }

            @Override
            public void onDismissedByUser() {
                overlayDismissSeq.incrementAndGet();
                activeOverlaySession = false;
                cancelActiveServiceLiveDictation();
                if (speaker != null) speaker.stopCurrent();
                if (!prefs.isEnabled() && !manualListenRequested) {
                    int gen = activeSessionGen;
                    cancelPendingOneShotShutdown();
                    main.post(() -> shutdownSelfIfGen(gen));
                }
            }

            @Override
            public void onOpenConversation(String hostId, String conversationId) {
                cancelPendingOneShotShutdown();
                openConversationFromOverlay(hostId, conversationId);
            }

            @Override
            public void onCaptureScreenRequested() {
                cancelPendingOneShotShutdown();
                handleOverlayScreenCapture();
            }

            @Override
            public void onReadClipboardRequested() {
                cancelPendingOneShotShutdown();
                handleOverlayClipboardRead();
            }

            @Override
            public void onResolveConfirmation(String id, boolean approved) {
                cancelPendingOneShotShutdown();
                handleOverlayResolveConfirmation(id, approved);
            }

            @Override
            public void onResolvePermission(String requestId, String conversationId, boolean approved) {
                cancelPendingOneShotShutdown();
                handleOverlayResolvePermission(requestId, conversationId, approved);
            }
        });
        ensureChannels(this);

        hostRpc = new HeySovraHostRpc(this, (connected, hostId, connState, detail) -> {
            desktopConnected = connected;
            if (connected) {
                activeHostId = hostId != null ? hostId : "";
                activeHostName = detail != null ? detail : "";
                if (overlayController != null) {
                    overlayController.setActiveHostName(activeHostName);
                }
                ensureWakeLockHeld();
                flushPendingOfflineAtlasNotesAsync();
            } else if (HeySovraHostRpc.STATE_STOPPED.equals(connState)) {
                activeHostId = "";
                activeHostName = "";
            }
            if (!stopRequested && running) {
                if (HeySovraHostRpc.STATE_UNSUPPORTED.equals(connState)) {
                    setStatus(HeySovraPrefs.STATUS_UNSUPPORTED, detail);
                } else if (!connected
                        && (HeySovraPrefs.STATUS_LISTENING.equals(liveState)
                                || HeySovraPrefs.STATUS_UNSUPPORTED.equals(liveState))) {
                    setStatus(HeySovraPrefs.STATUS_OFFLINE, detail);
                } else if (connected
                        && (HeySovraPrefs.STATUS_OFFLINE.equals(liveState)
                                || HeySovraPrefs.STATUS_UNSUPPORTED.equals(liveState))) {
                    setStatus(HeySovraPrefs.STATUS_LISTENING, "");
                }
            }
        });
        hostRpc.setEventListener(new HeySovraHostRpc.EventListener() {
            @Override
            public void onAnnouncementAudio(
                    String messageId, String audioBase64, String audioMimeType, String text) {
                handleAnnouncementAudio(messageId, audioBase64, audioMimeType, text);
            }

            @Override
            public void onAudioChunk(HeySovraHostRpc.AudioChunkEvent chunk) {
                handleStreamingAudioChunk(chunk);
            }

            @Override
            public void onReplyAutoRelisten(String messageId, boolean autoRelisten) {
                if (autoRelisten) {
                    streamingReplyAutoRelisten = true;
                }
            }

            @Override
            public void onReplyDelta(String turnId, String text) {
                if (overlayController != null
                        && (activeOverlaySession || overlayReplyInProgress)
                        && text != null
                        && !text.trim().isEmpty()) {
                    overlayController.setStreamingReplyDelta(turnId, text);
                }
            }

            @Override
            public void onApprovalStateChanged(HeySovraHostRpc.ApprovalStateSnapshot snapshot) {
                if (overlayController != null && snapshot != null) {
                    overlayController.setApprovalState(
                            snapshot.pendingConfirmation, snapshot.pendingPermissions);
                }
            }

            @Override
            public void onClientAction(String messageId, HeySovraPhoneActions.ClientAction action) {
                if (action != null && !isAppForeground()) {
                    executeAndReportClientAction(messageId, action);
                }
            }
        });
        hostRpc.setPowerHintListener(this::handleBackoffPowerHint);
        registerNetworkCallback();
        registerAudioDeviceCallback();
        syncHeadsetMediaSession();
    }

    private void handleBackoffPowerHint(boolean sleeping) {
        if (sleeping) {
            if (!activeOverlaySession
                    && !overlayReplyInProgress
                    && !manualListenRequested
                    && activeInAppSession == null
                    && !HeySovraPrefs.STATUS_WAKE.equals(liveState)
                    && !HeySovraPrefs.STATUS_THINKING.equals(liveState)
                    && !HeySovraPrefs.STATUS_SPEAKING.equals(liveState)) {
                releaseWakeLock();
            }
        } else if (!stopRequested && running) {
            ensureWakeLockHeld();
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;

        if (!inForeground && !enterForeground()) {
            shutdownSelf();
            return START_NOT_STICKY;
        }

        if (ACTION_STOP.equals(action)) {
            prefs.setEnabled(false);
            shutdownSelf();
            return START_NOT_STICKY;
        }

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            setStatus(HeySovraPrefs.STATUS_ERROR, "Mikrofon izni gerekli");
            shutdownSelf();
            return START_NOT_STICKY;
        }

        boolean continuousEnabled = HeySovraPrefs.isEnabled(this);

        if (ACTION_RELOAD_HOSTS.equals(action)) {
            if (hostRpc != null) hostRpc.reloadHosts();
            return startModeForPreference(continuousEnabled);
        }

        if (ACTION_REFRESH_HEADSET_TRIGGER.equals(action)) {
            syncHeadsetMediaSession();
            return startModeForPreference(continuousEnabled);
        }

        boolean listenTrigger = isListenTriggerAction(action);
        if (!continuousEnabled && !listenTrigger) {
            shutdownSelf();
            return START_NOT_STICKY;
        }

        cancelPendingOneShotShutdown();
        activeSessionGen = sessionGen.incrementAndGet();
        acquireWakeLock();
        hostRpc.start();
        syncHeadsetMediaSession();
        SovraLocalStt.ensurePrepared(this);
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            // Geliştirici sürümü: harici uygulama klasöründeki debug/*.wav dosyalarını yerel tanımaya besle.
            SovraLocalStt.runDebugWavFilesAsync(this);
        }

        if (listenTrigger) {
            manualListenRequested = true;
        }

        ensureAudioLoopStarted();
        return startModeForPreference(continuousEnabled);
    }

    private boolean enterForeground() {
        Notification notification = buildOngoingNotification("Ekran kapalıyken hazır");
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                ServiceCompat.startForeground(
                        this,
                        ONGOING_NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else {
                startForeground(ONGOING_NOTIFICATION_ID, notification);
            }
            inForeground = true;
            running = true;
            cancelRestartPromptNotification(this);
            return true;
        } catch (RuntimeException error) {
            // Android 14/15/16 açılış/güncelleme sonrası arka plandan mikrofon FGS kısıtı
            // (`SecurityException` / `ForegroundServiceStartNotAllowedException`) yakalanırsa
            // sessizce ölmek yerine kullanıcıya tek dokunuşla başlatma bildirimi göster.
            logW("enterForeground failed: " + error.getClass().getSimpleName() + ": " + error.getMessage());
            if (prefs != null) {
                prefs.setLastError("Arka plan dinleme servisi başlatılamadı");
                if (prefs.isEnabled()) {
                    HeySovraBootReceiver.postRestartPrompt(this);
                }
            }
            return false;
        }
    }

    private synchronized void ensureAudioLoopStarted() {
        if (audioThread != null && audioThread.isAlive()) return;
        stopRequested = false;
        audioThread = new Thread(this::audioLoop, "heysovra-audio-vad");
        audioThread.setPriority(Thread.NORM_PRIORITY + 1);
        audioThread.start();
    }

    private boolean shouldYieldMicrophoneNow() {
        return externalDictationActive || liveDictationMicPaused || HeySovraAudioUtils.isCallOrVoipActive(this);
    }

    private boolean shouldUseLiveDictationNow() {
        boolean lockActive = sessionSpeakerLock || (prefs != null && prefs.isSpeakerLockEnabled());
        return shouldUseLiveDictationForOverlay(
                isScreenInteractive(),
                isDeviceLocked(),
                HeySovraLiveDictation.isAvailable(this),
                lockActive);
    }

    private void cancelActiveServiceLiveDictation() {
        if (serviceLiveDictation != null) {
            serviceLiveDictation.cancel();
        }
        if (overlayController != null) {
            overlayController.setLivePartialTranscript("");
        }
        java.util.concurrent.CountDownLatch latch = activeDictationLatch;
        if (latch != null) {
            latch.countDown();
        }
    }

    private void audioLoop() {
        int loopGen = activeSessionGen;
        audioLoopAlive = true;
        int consecutiveFailures = 0;
        final int maxConsecutiveFailures = 5;
        short[] block = new short[BLOCK_SAMPLES];
        byte[] frameBuf = new byte[BLOCK_SAMPLES * 2];
        byte[][] preRollRing = new byte[PRE_ROLL_BLOCKS][BLOCK_SAMPLES * 2];
        int[] preRollLens = new int[PRE_ROLL_BLOCKS];
        ByteArrayOutputStream speechBuf = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 5);

        try {
            while (!stopRequested) {
                // Telefon görüşmesi, VoIP veya uygulama içi canlı dikte sürerken mikrofonu hiç tutma.
                if (shouldYieldMicrophoneNow()) {
                    HeySovraAudioUtils.clearCommunicationDeviceIfOwned(this);
                    if (speaker != null) speaker.stopCurrent();
                    logI("Yielding microphone for active phone call / VoIP / dictation");
                    while (!stopRequested && shouldYieldMicrophoneNow()) {
                        synchronized (MIC_RELEASE_LOCK) {
                            try {
                                MIC_RELEASE_LOCK.wait(200L);
                            } catch (InterruptedException ignored) {
                                Thread.currentThread().interrupt();
                                return;
                            }
                        }
                    }
                    if (stopRequested) return;
                    logI("Resuming microphone after call / VoIP / dictation ended");
                }

                // Ekran açık ve kilitli değilken manuel dinleme / Hızlı Ayarlar / Asistan tetiğinde
                // AudioRecord açıp kapatmadan doğrudan canlı Türkçe SpeechRecognizer başlat!
                if (manualListenRequested
                        && !forceAudioRecordFallbackOnce
                        && SovraLocalStt.getIfReady() == null
                        && shouldUseLiveDictationNow()) {
                    manualListenRequested = false;
                    pendingWakeResult.set(null);
                    int cmdGen = activeSessionGen;
                    runOverlayLiveDictationSession(true, cmdGen);
                    if (stopRequested) return;
                    continue;
                }
                if (pendingBareWakeLiveDictation) {
                    pendingBareWakeLiveDictation = false;
                    if (!forceAudioRecordFallbackOnce && shouldUseLiveDictationNow()) {
                        int cmdGen = activeSessionGen;
                        runOverlayLiveDictationSession(true, cmdGen);
                        if (stopRequested) return;
                        continue;
                    }
                    manualListenRequested = true;
                }

                // Tek seferlik komut sonrası kayan panel keepalive beklerken gereksiz yere AudioRecord açma.
                if (shouldStopAfterOneShotCommand(prefs.isEnabled(), manualListenRequested)) {
                    if (pendingOneShotShutdown != null) {
                        try {
                            Thread.sleep(150L);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                            return;
                        }
                        continue;
                    }
                    int currentGen = activeSessionGen;
                    stopRequested = true;
                    main.post(() -> shutdownSelfIfGen(currentGen));
                    return;
                }

                AudioRecord recorder = HeySovraAudioUtils.openBestAudioRecord(this, SAMPLE_RATE, BLOCK_SAMPLES);
                if (recorder == null) {
                    consecutiveFailures++;
                    logW("Failed to open AudioRecord in wake service (attempt=" + consecutiveFailures + ")");
                    failPendingInAppSession("Mikrofon başlatılamadı.");
                    if (!prefs.isEnabled() || consecutiveFailures >= maxConsecutiveFailures) {
                        setStatus(HeySovraPrefs.STATUS_ERROR, "Mikrofon başlatılamadı");
                        int currentGen = activeSessionGen;
                        stopRequested = true;
                        main.post(() -> shutdownSelfIfGen(currentGen));
                        return;
                    }
                    setStatus(HeySovraPrefs.STATUS_ERROR, "Mikrofon yeniden deneniyor…");
                    try {
                        Thread.sleep(Math.min(5_000L, 1_500L * consecutiveFailures));
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                    continue;
                }

                int preRollHead = 0;
                int preRollCount = 0;
                speechBuf.reset();

                double noiseFloor = INITIAL_NOISE_FLOOR;
                boolean inSpeech = false;
                int speechBlocks = 0;
                int silenceBlocks = 0;
                double peakSpeechRms = 0.0;
                long idleBlockCounter = 0L;
                int consecutiveReadErrors = 0;
                int consecutiveZeroBlocks = 0;
                boolean zeroPcmWarned = false;
                boolean shouldRetryRecorder = false;
                boolean yieldedForExternal = false;
                audioDeviceChanged = false;

                if (!manualListenRequested) {
                    String initialStatus = HeySovraHostRpc.STATE_UNSUPPORTED.equals(hostRpc.getConnectionState())
                            ? HeySovraPrefs.STATUS_UNSUPPORTED
                            : (desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE);
                    setStatus(initialStatus, "");
                }

                AcousticEchoCanceler hardwareAec = HeySovraAudioUtils.attachHardwareAec(recorder);
                boolean runOverlayLiveDictationAfterRelease = false;
                LocalKwsState kws = new LocalKwsState();
                SovraLocalStt.ensurePrepared(this);
                try {
                    synchronized (MIC_RELEASE_LOCK) {
                        audioRecordHeld = true;
                    }
                    recorder.startRecording();
                    consecutiveFailures = 0;
                    logI("AudioRecord started (rate=" + SAMPLE_RATE + ", minSpeechRms=" + MIN_SPEECH_RMS
                            + ", initNoiseFloor=" + INITIAL_NOISE_FLOOR + ", continuous=" + prefs.isEnabled() + ")");
                    while (!stopRequested) {
                        // 1. Öncelik: Uygulama içi mikrofon devralma (<100 ms gecikme!)
                        InAppCaptureSession inApp = activeInAppSession;
                        if (inApp != null) {
                            pendingWakeResult.set(null);
                            kws.reset();
                            inSpeech = false;
                            speechBlocks = 0;
                            silenceBlocks = 0;
                            peakSpeechRms = 0.0;
                            speechBuf.reset();
                            preRollHead = 0;
                            preRollCount = 0;
                            suppressMicUntilMs = 0L;
                            if (speaker != null) speaker.stopCurrent();
                            noiseFloor = runInAppCaptureWithRecorder(
                                    recorder, block, noiseFloor, inApp, () -> stopRequested);
                            synchronized (IN_APP_LOCK) {
                                if (activeInAppSession == inApp) {
                                    activeInAppSession = null;
                                }
                            }
                            if (!stopRequested && prefs.isEnabled()) {
                                setStatus(
                                        desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE,
                                        "");
                            }
                            continue;
                        }

                        // 2. Telefon görüşmesi / VoIP / dikte başladıysa mikrofonu hemen serbest bırak.
                        if (shouldYieldMicrophoneNow()) {
                            yieldedForExternal = true;
                            shouldRetryRecorder = true;
                            break;
                        }

                        // 3. Bluetooth / kablolu kulaklık bağlandı veya ayrıldıysa dinamik yönlendir.
                        if (audioDeviceChanged) {
                            audioDeviceChanged = false;
                            String routed = HeySovraAudioUtils.applyPreferredInputMic(this, recorder);
                            logI("Dynamic audio routing updated: " + routed);
                        }

                        // 4. Arka plan wake-check işçisinden onaylanmış uyanma sonucu geldiyse işle.
                        PendingWakeResult wake = pendingWakeResult.getAndSet(null);
                        if (wake != null && !overlayReplyInProgress && !overlayTypedInterrupt) {
                            inSpeech = false;
                            speechBlocks = 0;
                            silenceBlocks = 0;
                            peakSpeechRms = 0.0;
                            speechBuf.reset();
                            preRollHead = 0;
                            preRollCount = 0;
                            processConfirmedWakeResult(recorder, block, frameBuf, wake);
                            if (pendingBareWakeLiveDictation) {
                                runOverlayLiveDictationAfterRelease = true;
                                yieldedForExternal = true;
                                shouldRetryRecorder = true;
                                break;
                            }
                            continue;
                        }

                        // 5. Manuel tek seferlik dinleme isteği
                        SovraLocalStt localForManual = manualListenRequested ? SovraLocalStt.getIfReady() : null;
                        if (localForManual != null) {
                            // Yerel akışlı tanıma hazır: mikrofonu bırakmadan anında canlı yazıya geç.
                            manualListenRequested = false;
                            forceAudioRecordFallbackOnce = false;
                            pendingWakeResult.set(null);
                            kws.reset();
                            inSpeech = false;
                            speechBlocks = 0;
                            silenceBlocks = 0;
                            peakSpeechRms = 0.0;
                            speechBuf.reset();
                            preRollHead = 0;
                            preRollCount = 0;
                            runLocalSttConversation(recorder, block, noiseFloor, localForManual, null, true);
                            if (stopRequested) break;
                            continue;
                        }
                        if (manualListenRequested) {
                            if (!forceAudioRecordFallbackOnce && shouldUseLiveDictationNow()) {
                                // AudioRecord'u temizce bırakıp hemen canlı SpeechRecognizer'a geç.
                                runOverlayLiveDictationAfterRelease = true;
                                yieldedForExternal = true;
                                shouldRetryRecorder = true;
                                break;
                            }
                            forceAudioRecordFallbackOnce = false;
                            manualListenRequested = false;
                            pendingWakeResult.set(null);
                            inSpeech = false;
                            speechBlocks = 0;
                            silenceBlocks = 0;
                            peakSpeechRms = 0.0;
                            speechBuf.reset();
                            preRollHead = 0;
                            preRollCount = 0;
                            int cmdGen = activeSessionGen;
                            try {
                                runManualOrFollowupCommand(recorder, block, frameBuf, noiseFloor, true);
                            } finally {
                                if (shouldStopAfterOneShotCommand(prefs.isEnabled(), manualListenRequested)
                                        && activeSessionGen == cmdGen) {
                                    boolean overlayShowing = activeOverlaySession
                                            || (overlayController != null && overlayController.isShowingOrPending());
                                    long keepaliveMs = oneShotShutdownDelayMs(overlayShowing);
                                    if (keepaliveMs > 0L) {
                                        scheduleOneShotShutdown(cmdGen, keepaliveMs);
                                    } else {
                                        stopRequested = true;
                                        main.post(() -> shutdownSelfIfGen(cmdGen));
                                    }
                                }
                            }
                            if (stopRequested) break;
                            continue;
                        }

                        // Tek seferlik görev tamamlanıp overlay keepalive bekliyorsa mikrofonu boşta tut.
                        if (shouldStopAfterOneShotCommand(prefs.isEnabled(), manualListenRequested)) {
                            if (pendingOneShotShutdown != null) {
                                Thread.sleep(150L);
                                continue;
                            }
                            int currentGen = activeSessionGen;
                            stopRequested = true;
                            main.post(() -> shutdownSelfIfGen(currentGen));
                            break;
                        }

                        int read = recorder.read(block, 0, block.length);
                        if (read <= 0) {
                            if (read < 0) {
                                consecutiveReadErrors++;
                                logW("AudioRecord.read returned " + read + " (errCount=" + consecutiveReadErrors + ")");
                                if (consecutiveReadErrors >= 15) {
                                    shouldRetryRecorder = true;
                                    break;
                                }
                                Thread.sleep(50);
                            }
                            continue;
                        }
                        consecutiveReadErrors = 0;

                        // OS mikrofon gizlilik kilidi (Android 12+ Privacy Toggle): 10 sn üst üste hep 0 PCM.
                        if (HeySovraAudioUtils.isAllZeroPcm(block, read)) {
                            consecutiveZeroBlocks++;
                            if (consecutiveZeroBlocks >= ZERO_PCM_WARN_BLOCKS && !zeroPcmWarned) {
                                zeroPcmWarned = true;
                                logW("Sustained all-zero PCM frames detected; Android mic privacy toggle may be muted");
                                setStatus(HeySovraPrefs.STATUS_ERROR, "Android mikrofon gizlilik kilidi kapalı olabilir");
                            }
                        } else {
                            consecutiveZeroBlocks = 0;
                            if (zeroPcmWarned) {
                                zeroPcmWarned = false;
                                setStatus(
                                        desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE,
                                        "");
                            }
                        }

                        // Oynatma, yankı soğuması, uygulama içi TTS veya yazarak overlay yanıtı sırasında yakalama!
                        long nowMs = System.currentTimeMillis();
                        if (nowMs < suppressMicUntilMs
                                || nowMs < globalSuppressMicUntilMs
                                || overlayReplyInProgress) {
                            kws.reset();
                            inSpeech = false;
                            speechBlocks = 0;
                            silenceBlocks = 0;
                            peakSpeechRms = 0.0;
                            speechBuf.reset();
                            preRollHead = 0;
                            preRollCount = 0;
                            continue;
                        }

                        double rms = HeySovraAudioUtils.computeRms(block, read);
                        double threshold = HeySovraAudioUtils.adaptiveThreshold(noiseFloor, MIN_SPEECH_RMS);
                        int byteLen = HeySovraAudioUtils.shortsToLittleEndianBytes(block, read, frameBuf);

                        SovraLocalStt local = SovraLocalStt.getIfReady();
                        if (local != null) {
                            // Cihaz içi akışlı uyanma: 5 sn'lik klip + sunucu turu yok, "Hey Sovra"
                            // söylendiği blokta yakalanır; konuşma arasında hiçbir ses düşmez.
                            idleBlockCounter++;
                            if (idleBlockCounter == 1 || idleBlockCounter % (RMS_LOG_INTERVAL_BLOCKS * 6) == 0) {
                                logI(String.format(
                                        java.util.Locale.US,
                                        "Local KWS idle block=%d rms=%.1f noiseFloor=%.1f threshold=%.1f connected=%b",
                                        idleBlockCounter, rms, noiseFloor, threshold, desktopConnected));
                            }
                            kws.push(block, read);
                            if (kws.session != null || rms >= threshold) {
                                if (rms > kws.peakRms) kws.peakRms = rms;
                            }
                            if (kws.session == null) {
                                if (rms < threshold) {
                                    noiseFloor = HeySovraAudioUtils.updateNoiseFloor(noiseFloor, rms);
                                    noiseFloor = applyLocalAmbientHold(noiseFloor, rms);
                                    continue;
                                }
                                kws.session = local.newSession();
                                kws.feedRecent(kws.session, KWS_PRE_ROLL_BLOCKS + 1);
                                kws.blocks = 1;
                                kws.silence = 0;
                                kws.rmsSum = rms;
                                kws.rmsBlocks = 1;
                            } else {
                                kws.session.accept(block, read);
                                kws.blocks++;
                                kws.rmsSum += rms;
                                kws.rmsBlocks++;
                                if (rms >= threshold * 0.72) {
                                    kws.silence = 0;
                                } else {
                                    kws.silence++;
                                }
                            }
                            String heard = kws.session.text();
                            if (!heard.equals(kws.lastText)) {
                                kws.lastText = heard;
                                WakeWordMatcher.MatchResult wakeMatch = WakeWordMatcher.matchStreaming(heard);
                                if (wakeMatch.matched) {
                                    clearLocalAmbientHold();
                                    logI("Local streaming wake detected blocks=" + kws.blocks
                                            + " text=" + clip(heard, 64));
                                    lastWakeScoreDb = wakeScoreDb(kws.peakRms, scoringLocalFloor(noiseFloor));
                                    lastWakePcm = kws.recentPcm(kws.blocks + KWS_PRE_ROLL_BLOCKS + 1);
                                    SovraLocalStt.Session wakeSession = kws.detachSession();
                                    kws.reset();
                                    inSpeech = false;
                                    speechBuf.reset();
                                    preRollHead = 0;
                                    preRollCount = 0;
                                    runLocalSttConversation(recorder, block, noiseFloor, local, wakeSession, false);
                                    if (stopRequested) break;
                                    continue;
                                }
                            }
                            if (kws.silence >= KWS_END_SILENCE_BLOCKS) {
                                if (kws.blocks <= KWS_NEAR_MISS_MAX_BLOCKS
                                        && WakeWordMatcher.isIsolatedNearMissWake(heard)) {
                                    // Kısa ve tek başına yarım duyulan Hey Sovra.
                                    clearLocalAmbientHold();
                                    logI("Local near-miss wake accepted text=" + clip(heard, 32)
                                            + " blocks=" + kws.blocks);
                                    lastWakeScoreDb = wakeScoreDb(kws.peakRms, scoringLocalFloor(noiseFloor));
                                    lastWakePcm = kws.recentPcm(kws.blocks + KWS_PRE_ROLL_BLOCKS + 1);
                                    pendingWakeClaim = true;
                                    kws.reset();
                                    inSpeech = false;
                                    speechBuf.reset();
                                    preRollHead = 0;
                                    preRollCount = 0;
                                    runLocalSttConversation(recorder, block, noiseFloor, local, null, true);
                                    if (stopRequested) break;
                                    continue;
                                }
                                if (!heard.isEmpty()) {
                                    logI("Local KWS heard (no wake) text=" + clip(heard, 48));
                                }
                                kws.endSession();
                            } else if (kws.blocks >= KWS_MAX_BLOCKS) {
                                // 8 sn aralıksız ses ve "Hey Sovra" yok (TV/ortam konuşması):
                                // tabanı ortam ortalamasına nazikçe uyarlayıp kısa bir hold uygula.
                                double meanRms = kws.rmsBlocks > 0 ? kws.rmsSum / kws.rmsBlocks : rms;
                                rememberLocalBaseFloor(noiseFloor);
                                noiseFloor = HeySovraAudioUtils.absorbContinuousAmbient(noiseFloor, meanRms);
                                long holdMs = startLocalAmbientHold(noiseFloor);
                                logI(String.format(
                                        java.util.Locale.US,
                                        "Continuous ambient sound; pausing KWS meanRms=%.1f floor=%.1f hold=%ds",
                                        meanRms, noiseFloor, holdMs / 1000L));
                                kws.endSession();
                            }
                            continue;
                        }

                        if (!inSpeech) {
                            idleBlockCounter++;
                            if (idleBlockCounter == 1 || idleBlockCounter % RMS_LOG_INTERVAL_BLOCKS == 0) {
                                logI(String.format(
                                        java.util.Locale.US,
                                        "VAD idle block=%d rms=%.1f noiseFloor=%.1f threshold=%.1f connected=%b",
                                        idleBlockCounter, rms, noiseFloor, threshold, desktopConnected));
                            }
                            if (rms < threshold) {
                                noiseFloor = HeySovraAudioUtils.updateNoiseFloor(noiseFloor, rms);
                                System.arraycopy(frameBuf, 0, preRollRing[preRollHead], 0, byteLen);
                                preRollLens[preRollHead] = byteLen;
                                preRollHead = (preRollHead + 1) % PRE_ROLL_BLOCKS;
                                if (preRollCount < PRE_ROLL_BLOCKS) preRollCount++;
                            } else if (!wakeCheckInFlight.get()) {
                                inSpeech = true;
                                speechBlocks = 1;
                                silenceBlocks = 0;
                                peakSpeechRms = rms;
                                speechBuf.reset();
                                int startIdx = (preRollHead - preRollCount + PRE_ROLL_BLOCKS) % PRE_ROLL_BLOCKS;
                                for (int i = 0; i < preRollCount; i++) {
                                    int slot = (startIdx + i) % PRE_ROLL_BLOCKS;
                                    speechBuf.write(preRollRing[slot], 0, preRollLens[slot]);
                                }
                                preRollHead = 0;
                                preRollCount = 0;
                                speechBuf.write(frameBuf, 0, byteLen);
                            }
                        } else {
                            if (activeInAppSession != null || overlayReplyInProgress) {
                                inSpeech = false;
                                speechBlocks = 0;
                                silenceBlocks = 0;
                                peakSpeechRms = 0.0;
                                speechBuf.reset();
                                preRollHead = 0;
                                preRollCount = 0;
                                continue;
                            }
                            speechBuf.write(frameBuf, 0, byteLen);
                            if (rms > peakSpeechRms) peakSpeechRms = rms;
                            if (rms >= threshold * 0.72) {
                                speechBlocks++;
                                silenceBlocks = 0;
                            } else {
                                silenceBlocks++;
                            }
                            int totalBlocks = speechBuf.size() / (BLOCK_SAMPLES * 2);
                            if (silenceBlocks >= WAKE_SILENCE_BLOCKS || totalBlocks >= WAKE_MAX_BLOCKS) {
                                byte[] clipBytes = speechBuf.toByteArray();
                                int voiced = speechBlocks;
                                double clipPeakRms = peakSpeechRms;
                                inSpeech = false;
                                speechBlocks = 0;
                                silenceBlocks = 0;
                                peakSpeechRms = 0.0;
                                speechBuf.reset();
                                preRollHead = 0;
                                preRollCount = 0;

                                if (voiced >= WAKE_MIN_SPEECH_BLOCKS) {
                                    HeySovraLocalWakeGate.Evaluation gate =
                                            HeySovraLocalWakeGate.evaluatePcm16(clipBytes, SAMPLE_RATE, noiseFloor);
                                    if (!gate.accepted) {
                                        logI(String.format(
                                                java.util.Locale.US,
                                                "Local wake gate rejected clip reason=%s rms=%.1f peak=%.1f zcr=%.3f band=%.2f stability=%.2f",
                                                gate.reason,
                                                gate.rms,
                                                gate.peakRms,
                                                gate.zcr,
                                                gate.speechBandRatio,
                                                gate.speechFrameRatio));
                                    } else {
                                        logI(String.format(
                                                java.util.Locale.US,
                                                "Wake candidate clip passed local DSP gate bytes=%d voicedBlocks=%d peakRms=%.1f zcr=%.3f band=%.2f stability=%.2f",
                                                clipBytes.length,
                                                voiced,
                                                clipPeakRms,
                                                gate.zcr,
                                                gate.speechBandRatio,
                                                gate.speechFrameRatio));
                                        submitWakeCandidateClipAsync(clipBytes, noiseFloor);
                                    }
                                }
                            }
                        }
                    }
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    break;
                } catch (Throwable error) {
                    logW("audioLoop exception: " + error.getClass().getSimpleName() + ": " + error.getMessage());
                    failPendingInAppSession("Mikrofon dinlemesi kesildi.");
                    if (!stopRequested) {
                        if (prefs.isEnabled()) {
                            shouldRetryRecorder = true;
                        } else {
                            setStatus(HeySovraPrefs.STATUS_ERROR, "Dinleme kesildi");
                            int currentGen = activeSessionGen;
                            stopRequested = true;
                            main.post(() -> shutdownSelfIfGen(currentGen));
                        }
                    }
                } finally {
                    kws.reset();
                    HeySovraAudioUtils.releaseHardwareAec(hardwareAec);
                    try {
                        recorder.stop();
                    } catch (Throwable ignored) {
                    }
                    try {
                        recorder.release();
                    } catch (Throwable ignored) {
                    }
                    HeySovraAudioUtils.clearCommunicationDeviceIfOwned(this);
                    synchronized (MIC_RELEASE_LOCK) {
                        audioRecordHeld = false;
                        MIC_RELEASE_LOCK.notifyAll();
                    }
                    logI("AudioRecord stopped and released");
                }

                if (stopRequested) {
                    break;
                }
                if (runOverlayLiveDictationAfterRelease) {
                    continue;
                }
                if (!shouldRetryRecorder || !prefs.isEnabled()) {
                    break;
                }
                if (yieldedForExternal) {
                    // Çağrı/VoIP/dikte bitişinde hata sayacını artırmadan temizce yeniden aç.
                    continue;
                }
                consecutiveFailures++;
                if (consecutiveFailures >= maxConsecutiveFailures) {
                    setStatus(HeySovraPrefs.STATUS_ERROR, "Mikrofon dinlemesi kesildi");
                    break;
                }
                logI("Reopening AudioRecord after interruption (attempt=" + consecutiveFailures + ")");
                try {
                    Thread.sleep(Math.min(5_000L, 1_500L * consecutiveFailures));
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        } finally {
            audioLoopAlive = false;
            cancelPendingInAppSession();
            HeySovraAudioUtils.clearCommunicationDeviceIfOwned(this);
            synchronized (this) {
                if (audioThread == Thread.currentThread()) {
                    audioThread = null;
                }
                if (!stopRequested && activeSessionGen != loopGen && (manualListenRequested || prefs.isEnabled())) {
                    ensureAudioLoopStarted();
                }
            }
        }
    }

    private void scheduleOneShotShutdown(int cmdGen, long delayMs) {
        cancelPendingOneShotShutdown();
        if (overlayController != null && !overlayController.isUserComposingText()) {
            overlayController.scheduleAutoDismiss(delayMs);
        }
        Runnable task = () -> {
            pendingOneShotShutdown = null;
            if (overlayController != null && overlayController.isUserComposingText()) {
                // Kullanıcı hâlâ yazıyorsa biraz daha bekle.
                scheduleOneShotShutdown(cmdGen, ONE_SHOT_OVERLAY_KEEPALIVE_MS);
                return;
            }
            shutdownSelfIfGen(cmdGen);
        };
        pendingOneShotShutdown = task;
        main.postDelayed(task, delayMs);
    }

    private void cancelPendingOneShotShutdown() {
        Runnable existing = pendingOneShotShutdown;
        pendingOneShotShutdown = null;
        if (existing != null && main != null) {
            main.removeCallbacks(existing);
        }
    }

    interface StopCheck {
        boolean isStopped();
    }

    /**
     * Hem arka plan servisinin ortak AudioRecord'u hem de bağımsız köprü kaydı tarafından
     * kullanılan uyarlamalı VAD + otomatik kazançlı uygulama içi ses yakalama döngüsü.
     */
    static double runInAppCaptureWithRecorder(
            AudioRecord recorder,
            short[] block,
            double initialNoiseFloor,
            InAppCaptureSession session,
            StopCheck stopCheck) {
        double noiseFloor = initialNoiseFloor;
        InAppCaptureCallback cb = session.callback;
        try {
            cb.onStarted();
        } catch (Throwable ignored) {
        }

        ByteArrayOutputStream cmdBuf = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 10);
        byte[] frameBuf = new byte[block.length * 2];
        byte[][] preRollRing = new byte[PRE_ROLL_BLOCKS][block.length * 2];
        int[] preRollLens = new int[PRE_ROLL_BLOCKS];
        int preRollHead = 0;
        int preRollCount = 0;

        boolean started = false;
        int waitBlocks = 0;
        int silenceBlocks = 0;
        int recordedBlocks = 0;
        double peakRms = 0.0;

        while (!stopCheck.isStopped() && !session.cancelRequested) {
            int read = recorder.read(block, 0, block.length);
            if (read <= 0) {
                if (read < 0) {
                    logW("In-app capture AudioRecord.read returned " + read);
                    safeInAppLevel(cb, 0f);
                    try {
                        cb.onError("Mikrofon sesi okunamadı.");
                    } catch (Throwable ignored) {
                    }
                    return noiseFloor;
                }
                continue;
            }

            double rms = HeySovraAudioUtils.computeRms(block, read);
            double threshold = HeySovraAudioUtils.adaptiveThreshold(noiseFloor, MIN_SPEECH_RMS);
            float level = (float) HeySovraAudioUtils.normalizeLevel(rms, noiseFloor);
            safeInAppLevel(cb, level);

            int byteLen = HeySovraAudioUtils.shortsToLittleEndianBytes(block, read, frameBuf);
            if (!started) {
                waitBlocks++;
                if (rms >= threshold) {
                    started = true;
                    peakRms = rms;
                    int startIdx = (preRollHead - preRollCount + PRE_ROLL_BLOCKS) % PRE_ROLL_BLOCKS;
                    for (int i = 0; i < preRollCount; i++) {
                        int slot = (startIdx + i) % PRE_ROLL_BLOCKS;
                        cmdBuf.write(preRollRing[slot], 0, preRollLens[slot]);
                    }
                    preRollHead = 0;
                    preRollCount = 0;
                    cmdBuf.write(frameBuf, 0, byteLen);
                    recordedBlocks = 1;
                    silenceBlocks = 0;
                } else {
                    noiseFloor = HeySovraAudioUtils.updateNoiseFloor(noiseFloor, rms);
                    System.arraycopy(frameBuf, 0, preRollRing[preRollHead], 0, byteLen);
                    preRollLens[preRollHead] = byteLen;
                    preRollHead = (preRollHead + 1) % PRE_ROLL_BLOCKS;
                    if (preRollCount < PRE_ROLL_BLOCKS) preRollCount++;
                    if (session.stopRequested || waitBlocks >= CMD_START_WAIT_BLOCKS) {
                        break;
                    }
                }
            } else {
                cmdBuf.write(frameBuf, 0, byteLen);
                recordedBlocks++;
                if (rms > peakRms) peakRms = rms;
                if (rms >= threshold * 0.72) {
                    silenceBlocks = 0;
                } else {
                    silenceBlocks++;
                }
                if (session.stopRequested
                        || silenceBlocks >= CMD_SILENCE_BLOCKS
                        || recordedBlocks >= CMD_MAX_BLOCKS) {
                    break;
                }
            }
        }

        safeInAppLevel(cb, 0f);
        if (session.cancelRequested || stopCheck.isStopped()) {
            try {
                cb.onCancelled();
            } catch (Throwable ignored) {
            }
            return noiseFloor;
        }

        byte[] rawBytes = cmdBuf.toByteArray();
        if (!started || rawBytes.length < SAMPLE_RATE / 2) {
            logI(String.format(
                    java.util.Locale.US,
                    "In-app capture empty started=%b bytes=%d noiseFloor=%.1f",
                    started, rawBytes.length, noiseFloor));
            try {
                cb.onEmpty();
            } catch (Throwable ignored) {
            }
            return noiseFloor;
        }

        byte[] normalized = HeySovraAudioUtils.normalizeQuietPcm16(rawBytes);
        String b64 = Base64.encodeToString(normalized, Base64.NO_WRAP);
        if (b64.length() > HeySovraHostRpc.MAX_PCM_BASE64_LENGTH) {
            try {
                cb.onError("Ses kaydı çok uzun; daha kısa konuşup tekrar dene.");
            } catch (Throwable ignored) {
            }
            return noiseFloor;
        }

        int durationMs = (rawBytes.length / 2) * 1000 / SAMPLE_RATE;
        logI(String.format(
                java.util.Locale.US,
                "In-app clip captured bytes=%d durationMs=%d peakRms=%.1f noiseFloor=%.1f normalized=%b",
                rawBytes.length, durationMs, peakRms, noiseFloor, normalized != rawBytes));
        try {
            cb.onCaptured(b64, SAMPLE_RATE, durationMs);
        } catch (Throwable ignored) {
        }
        return noiseFloor;
    }

    private static void safeInAppLevel(InAppCaptureCallback cb, float level) {
        try {
            cb.onLevel(level);
        } catch (Throwable ignored) {
        }
    }

    private static void cancelPendingInAppSession() {
        InAppCaptureSession pending;
        synchronized (IN_APP_LOCK) {
            pending = activeInAppSession;
            activeInAppSession = null;
        }
        if (pending != null) {
            try {
                pending.callback.onCancelled();
            } catch (Throwable ignored) {
            }
        }
    }

    private static void failPendingInAppSession(String message) {
        InAppCaptureSession pending;
        synchronized (IN_APP_LOCK) {
            pending = activeInAppSession;
            activeInAppSession = null;
        }
        if (pending != null) {
            try {
                pending.callback.onError(message);
            } catch (Throwable ignored) {
            }
        }
    }

    private static final class CapturedCommand {
        final byte[] pcmBytes;
        final int recordedBlocks;
        final double peakRms;
        final double noiseFloor;

        CapturedCommand(byte[] pcmBytes, int recordedBlocks, double peakRms, double noiseFloor) {
            this.pcmBytes = pcmBytes;
            this.recordedBlocks = recordedBlocks;
            this.peakRms = peakRms;
            this.noiseFloor = noiseFloor;
        }
    }

    /**
     * Wake-check RPC'sini tek-uçuşlu arka plan iş parçacığına aktarır; `heysovra-audio-vad`
     * döngüsü AudioRecord'u kesintisiz boşaltmaya ve in-app mikrofon isteğini <200 ms içinde
     * devralmaya devam eder.
     */
    private void submitWakeCandidateClipAsync(byte[] clipBytes, double noiseFloor) {
        if (stopRequested || activeInAppSession != null || overlayReplyInProgress) return;
        if (!wakeCheckInFlight.compareAndSet(false, true)) {
            return;
        }
        try {
            wakeCheckExecutor.execute(() -> {
                try {
                    runWakeCandidateCheckOnWorker(clipBytes, noiseFloor);
                } finally {
                    wakeCheckInFlight.set(false);
                }
            });
        } catch (RuntimeException rejected) {
            wakeCheckInFlight.set(false);
        }
    }

    private void runWakeCandidateCheckOnWorker(byte[] clipBytes, double noiseFloor) {
        if (stopRequested || activeInAppSession != null || overlayReplyInProgress) return;
        ensureWakeLockHeld();
        byte[] normalized = HeySovraAudioUtils.normalizeQuietPcm16(clipBytes);
        String b64 = Base64.encodeToString(normalized, Base64.NO_WRAP);
        if (b64.length() > HeySovraHostRpc.MAX_PCM_BASE64_LENGTH) return;

        boolean onDeviceAvailable = HeySovraLocalWakeGate.isOnDeviceSpeechAvailable(this);
        boolean useLocalOnlyGate = HeySovraLocalWakeGate.shouldUseOnDeviceKeywordGate(
                prefs != null && prefs.isLocalWakeOnlyEnabled(), onDeviceAvailable);

        if (useLocalOnlyGate || (!desktopConnected && onDeviceAvailable)) {
            HeySovraLocalWakeGate.OnDeviceVerifyResult localVerify =
                    HeySovraLocalWakeGate.verifyWakeClipOnDevice(this, main, normalized, SAMPLE_RATE);
            logI("On-device wake gate status=" + localVerify.status
                    + " reason=" + localVerify.reason
                    + " transcript=" + clip(localVerify.transcript, 64));
            if (stopRequested || activeInAppSession != null || overlayReplyInProgress) return;
            if (localVerify.status == HeySovraLocalWakeGate.OnDeviceStatus.REJECTED) {
                return;
            }
            if (localVerify.status == HeySovraLocalWakeGate.OnDeviceStatus.CONFIRMED) {
                if (desktopConnected) {
                    // Sahip-ses kilidi: uyanma klibi de eklenir (RPC katmanı son ≈3 sn'ye kırpar).
                    HeySovraHostRpc.ClaimWakeResult claim = hostRpc.claimWake(
                            "mobile", "wake-mobile", "", Double.NaN, normalized);
                    sessionSpeakerLock = claim.speakerLockEnabled;
                    if (!claim.unsupported && prefs != null) {
                        prefs.setSpeakerLockEnabled(claim.speakerLockEnabled);
                    }
                    if (claim.speakerRejected) {
                        logI("Wake rejected: speaker is not the owner (on-device gate)");
                        setStatus(HeySovraPrefs.STATUS_LISTENING, "");
                        return;
                    }
                    if (!claim.granted) {
                        logI("Wake suppressed by Tek Beyin arbitration (owner=" + claim.owner + ")");
                        setStatus(HeySovraPrefs.STATUS_LISTENING, "");
                        return;
                    }
                }
                if (stopRequested || activeInAppSession != null || overlayReplyInProgress) return;
                pendingWakeResult.set(new PendingWakeResult(
                        null,
                        b64,
                        noiseFloor,
                        true,
                        localVerify.transcript,
                        localVerify.commandText));
                return;
            }
            // UNAVAILABLE: cihaz içi model yoksa veya çevrimdışı değilse DSP kapılı uzak kontrole düş.
            if (!desktopConnected) {
                return;
            }
        }

        HeySovraHostRpc.VoiceClipResponse response =
                hostRpc.processVoiceClip(b64, SAMPLE_RATE, "wake-check", "wake-mobile", true);

        logI("Wake-check RPC result ok=" + response.ok
                + " offline=" + response.offline
                + " unsupported=" + response.unsupported
                + " wakeDetected=" + response.wakeDetected
                + " transcript=" + clip(response.transcript, 64)
                + " replyLen=" + response.reply.length()
                + (response.error.isEmpty() ? "" : " err=" + response.error));

        if (stopRequested || activeInAppSession != null || overlayReplyInProgress) return;
        if (response.unsupported) {
            setStatus(HeySovraPrefs.STATUS_UNSUPPORTED, response.error);
            return;
        }
        if (response.offline) {
            setStatus(HeySovraPrefs.STATUS_OFFLINE, response.error);
            return;
        }
        if (!response.ok) {
            setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
            return;
        }

        WakeWordMatcher.MatchResult localMatch = WakeWordMatcher.match(response.transcript);
        boolean wakeDetected = response.wakeDetected || localMatch.matched;
        if (!wakeDetected) {
            return;
        }

        // Tek Beyin uyanma hakemliği: oda içinde Mac zaten uyandıysa telefonu sessizce bastır!
        HeySovraHostRpc.ClaimWakeResult claim = hostRpc.claimWake(
                "mobile", "wake-mobile", "", Double.NaN, normalized);
        sessionSpeakerLock = claim.speakerLockEnabled;
        if (!claim.unsupported && prefs != null) {
            prefs.setSpeakerLockEnabled(claim.speakerLockEnabled);
        }
        if (claim.speakerRejected) {
            logI("Wake rejected: speaker is not the owner (wake-check)");
            setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
            return;
        }
        if (!claim.granted) {
            logI("Wake suppressed by Tek Beyin arbitration (owner=" + claim.owner + ")");
            setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
            return;
        }

        if (stopRequested || activeInAppSession != null || overlayReplyInProgress) return;
        pendingWakeResult.set(new PendingWakeResult(response, b64, noiseFloor));
    }

    private void processConfirmedWakeResult(
            AudioRecord recorder, short[] scratchBlock, byte[] frameBuf, PendingWakeResult wake) {
        HeySovraHostRpc.VoiceClipResponse response = wake.response;
        String b64 = wake.audioBase64;
        double noiseFloor = wake.noiseFloor;
        bargeInInterrupted = false;
        streamingReplyAutoRelisten = false;

        if (wake.locallyConfirmed && response == null) {
            String transcript = wake.localTranscript;
            String commandText = wake.localCommandText;
            prefs.setLastTranscript(transcript);
            setStatus(HeySovraPrefs.STATUS_WAKE, "");

            if (!commandText.isEmpty()) {
                int cmdDismissSeq = overlayDismissSeq.get();
                if (!desktopConnected) {
                    if (tryHandleOfflineFallback(commandText, cmdDismissSeq)) {
                        return;
                    }
                }
                if (shouldShowOverlayNow()) {
                    activeOverlaySession = true;
                    overlayController.setActiveHostName(activeHostName);
                    overlayController.showListeningSession(true);
                    overlayController.appendUserMessage(commandText);
                    overlayController.setPhase(HeySovraOverlayState.Phase.THINKING, "");
                }
                suppressMicUntilMs = System.currentTimeMillis() + 60_000L;
                speaker.playWakeChimeBlocking();
                setStatus(HeySovraPrefs.STATUS_THINKING, "");
                HeySovraHostRpc.VoiceClipResponse cmdResp =
                        hostRpc.processVoiceClip(b64, SAMPLE_RATE, "command", "wake-mobile", true);
                if (stopRequested || activeInAppSession != null || overlayTypedInterrupt || overlayReplyInProgress) {
                    return;
                }
                if (cmdResp.offline && tryHandleOfflineFallback(commandText, cmdDismissSeq)) {
                    return;
                }
                if (cmdResp.ok && (!cmdResp.reply.isEmpty() || !cmdResp.audioBase64.isEmpty())) {
                    String effectiveCmd = !cmdResp.commandText.isEmpty() ? cmdResp.commandText : cmdResp.transcript;
                    boolean effectiveAutoRelisten = cmdResp.autoRelisten || streamingReplyAutoRelisten;
                    boolean allowFollowup = shouldAutoRelisten(
                            prefs.isEnabled(), cmdResp.sessionEnded, effectiveAutoRelisten, effectiveCmd);
                    deliverReply(cmdResp, !allowFollowup, cmdResp.sessionEnded || !allowFollowup, cmdDismissSeq);
                    if (allowFollowup
                            && !bargeInInterrupted
                            && cmdDismissSeq == overlayDismissSeq.get()
                            && !overlayTypedInterrupt
                            && !overlayReplyInProgress) {
                        runFollowupConversationLoop(
                                recorder, scratchBlock, frameBuf, noiseFloor, effectiveAutoRelisten);
                    }
                } else {
                    suppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
                    if (activeOverlaySession && overlayController != null) {
                        overlayController.setPhase(
                                HeySovraOverlayState.Phase.ERROR,
                                cmdResp.error.isEmpty() ? "Yanıt alınamadı" : cmdResp.error);
                        overlayController.scheduleAutoDismiss(2_800L);
                        activeOverlaySession = false;
                    }
                    setStatus(cmdResp.offline ? HeySovraPrefs.STATUS_OFFLINE : HeySovraPrefs.STATUS_LISTENING,
                            cmdResp.error);
                }
                return;
            }
            // Yalnızca "Hey Sovra" yerelde doğrulandı: ekran açık ve kilitli değilse canlı dikteye geç!
            if (shouldUseLiveDictationNow()) {
                pendingBareWakeLiveDictation = true;
                return;
            }
            runManualOrFollowupCommand(recorder, scratchBlock, frameBuf, noiseFloor, true);
            return;
        }

        WakeWordMatcher.MatchResult localMatch = WakeWordMatcher.match(response.transcript);
        String commandText = !response.commandText.isEmpty() ? response.commandText : localMatch.commandText;
        prefs.setLastTranscript(response.transcript);
        setStatus(HeySovraPrefs.STATUS_WAKE, "");

        if (!response.reply.isEmpty()) {
            // Tek nefeste "Hey Sovra, ..." dedi ve masaüstü cevabı döndü!
            suppressMicUntilMs = System.currentTimeMillis() + 60_000L;
            speaker.playWakeChimeBlocking();
            if (stopRequested || activeInAppSession != null || overlayTypedInterrupt || overlayReplyInProgress) {
                return;
            }
            String effectiveCmd = !response.commandText.isEmpty() ? response.commandText : response.transcript;
            boolean effectiveAutoRelisten = response.autoRelisten || streamingReplyAutoRelisten;
            boolean allowFollowup = shouldAutoRelisten(
                    prefs.isEnabled(), response.sessionEnded, effectiveAutoRelisten, effectiveCmd);
            int seqBeforeDeliver = overlayDismissSeq.get();
            if (shouldShowOverlayNow()) {
                activeOverlaySession = true;
                overlayController.setActiveHostName(activeHostName);
                overlayController.showListeningSession(true);
            }
            deliverReply(response, !allowFollowup, response.sessionEnded || !allowFollowup, seqBeforeDeliver);
            if (allowFollowup
                    && !bargeInInterrupted
                    && seqBeforeDeliver == overlayDismissSeq.get()
                    && !overlayTypedInterrupt
                    && !overlayReplyInProgress) {
                runFollowupConversationLoop(
                        recorder, scratchBlock, frameBuf, noiseFloor, effectiveAutoRelisten);
            }
            return;
        }

        if (!commandText.isEmpty()) {
            // Yerel Türkçe eşleştirici uyanmayı yakaladı ama masaüstü henüz cevap üretmedi:
            // aynı ses klibini `command` kipinde gönder.
            int cmdDismissSeq = overlayDismissSeq.get();
            if (shouldShowOverlayNow()) {
                activeOverlaySession = true;
                overlayController.setActiveHostName(activeHostName);
                overlayController.showListeningSession(true);
                overlayController.appendUserMessage(commandText);
                overlayController.setPhase(HeySovraOverlayState.Phase.THINKING, "");
            }
            suppressMicUntilMs = System.currentTimeMillis() + 60_000L;
            speaker.playWakeChimeBlocking();
            setStatus(HeySovraPrefs.STATUS_THINKING, "");
            HeySovraHostRpc.VoiceClipResponse cmdResp =
                    hostRpc.processVoiceClip(b64, SAMPLE_RATE, "command", "wake-mobile", true);
            if (stopRequested || activeInAppSession != null || overlayTypedInterrupt || overlayReplyInProgress) {
                return;
            }
            if (cmdResp.offline && tryHandleOfflineFallback(commandText, cmdDismissSeq)) {
                return;
            }
            if (cmdResp.ok && !cmdResp.reply.isEmpty()) {
                String effectiveCmd = !cmdResp.commandText.isEmpty() ? cmdResp.commandText : cmdResp.transcript;
                boolean effectiveAutoRelisten = cmdResp.autoRelisten || streamingReplyAutoRelisten;
                boolean allowFollowup = shouldAutoRelisten(
                        prefs.isEnabled(), cmdResp.sessionEnded, effectiveAutoRelisten, effectiveCmd);
                deliverReply(cmdResp, !allowFollowup, cmdResp.sessionEnded || !allowFollowup, cmdDismissSeq);
                if (allowFollowup
                        && !bargeInInterrupted
                        && cmdDismissSeq == overlayDismissSeq.get()
                        && !overlayTypedInterrupt
                        && !overlayReplyInProgress) {
                    runFollowupConversationLoop(
                            recorder, scratchBlock, frameBuf, noiseFloor, effectiveAutoRelisten);
                }
            } else {
                suppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
                String fallbackStatus = cmdResp.unsupported
                        ? HeySovraPrefs.STATUS_UNSUPPORTED
                        : (cmdResp.offline ? HeySovraPrefs.STATUS_OFFLINE : HeySovraPrefs.STATUS_LISTENING);
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(
                            HeySovraOverlayState.Phase.ERROR,
                            cmdResp.error.isEmpty() ? "Yanıt alınamadı" : cmdResp.error);
                    overlayController.scheduleAutoDismiss(2_800L);
                    activeOverlaySession = false;
                }
                setStatus(fallbackStatus, cmdResp.error);
            }
            return;
        }

        // Kullanıcı yalnızca "Hey Sovra" dedi: ekran açık ve kilitli değilse canlı dikteye geç!
        if (shouldUseLiveDictationNow()) {
            pendingBareWakeLiveDictation = true;
            return;
        }
        runManualOrFollowupCommand(recorder, scratchBlock, frameBuf, noiseFloor, true);
    }

    /** Akışlı uyanma için konuşma öncesi geri sarma tamponu ve etkin tanıma oturumu. */
    private static final class LocalKwsState {
        final short[][] ring = new short[KWS_RING_BLOCKS][BLOCK_SAMPLES];
        final int[] ringLens = new int[KWS_RING_BLOCKS];
        int ringHead = 0;
        int ringCount = 0;
        SovraLocalStt.Session session;
        int blocks = 0;
        int silence = 0;
        String lastText = "";
        double peakRms = 0.0;
        double rmsSum = 0.0;
        int rmsBlocks = 0;

        void push(short[] block, int count) {
            int n = Math.min(count, BLOCK_SAMPLES);
            System.arraycopy(block, 0, ring[ringHead], 0, n);
            ringLens[ringHead] = n;
            ringHead = (ringHead + 1) % KWS_RING_BLOCKS;
            if (ringCount < KWS_RING_BLOCKS) ringCount++;
        }

        /** Tampondaki son {@code count} bloğu (geçerli blok dahil) oturuma sırayla besler. */
        void feedRecent(SovraLocalStt.Session target, int count) {
            int c = Math.min(count, ringCount);
            int start = (ringHead - c + KWS_RING_BLOCKS) % KWS_RING_BLOCKS;
            for (int i = 0; i < c; i++) {
                int slot = (start + i) % KWS_RING_BLOCKS;
                target.accept(ring[slot], ringLens[slot]);
            }
        }

        /** Tampondaki son {@code count} bloğu sahip-ses doğrulaması için PCM16 LE bayt olarak döner. */
        byte[] recentPcm(int count) {
            return ringTailToPcm16(ring, ringLens, ringHead, ringCount, count);
        }

        SovraLocalStt.Session detachSession() {
            SovraLocalStt.Session s = session;
            session = null;
            return s;
        }

        void endSession() {
            if (session != null) session.release();
            session = null;
            blocks = 0;
            silence = 0;
            lastText = "";
            peakRms = 0.0;
            rmsSum = 0.0;
            rmsBlocks = 0;
        }

        void reset() {
            endSession();
            ringHead = 0;
            ringCount = 0;
        }
    }

    /**
     * Halka tampondaki en yeni {@code count} bloğu (eskiden yeniye) little-endian PCM16 bayta
     * çevirir. {@code count} tampon doluluğuyla sınırlanır; boşsa {@code null} döner.
     */
    static byte[] ringTailToPcm16(short[][] ring, int[] ringLens, int ringHead, int ringCount, int count) {
        if (ring == null || ringLens == null || ring.length == 0) return null;
        int size = ring.length;
        int c = Math.min(Math.min(count, ringCount), size);
        if (c <= 0) return null;
        int start = ((ringHead - c) % size + size) % size;
        int total = 0;
        for (int i = 0; i < c; i++) {
            int slot = (start + i) % size;
            total += Math.max(0, Math.min(ringLens[slot], ring[slot].length));
        }
        if (total <= 0) return null;
        byte[] out = new byte[total * 2];
        int off = 0;
        for (int i = 0; i < c; i++) {
            int slot = (start + i) % size;
            int n = Math.max(0, Math.min(ringLens[slot], ring[slot].length));
            for (int j = 0; j < n; j++) {
                short s = ring[slot][j];
                out[off++] = (byte) (s & 0xff);
                out[off++] = (byte) ((s >>> 8) & 0xff);
            }
        }
        return out;
    }

    /** Komut sesini sahip-ses doğrulaması için en çok {@code maxBytes} kadar biriktirir. */
    static void appendCappedPcm(ByteArrayOutputStream out, short[] block, int count, int maxBytes) {
        if (out == null || block == null || count <= 0) return;
        int n = Math.min(count, block.length);
        int room = (maxBytes - out.size()) / 2;
        if (room <= 0) return;
        n = Math.min(n, room);
        for (int i = 0; i < n; i++) {
            short s = block[i];
            out.write(s & 0xff);
            out.write((s >>> 8) & 0xff);
        }
    }

    /** PCM16 LE tamponunun en yeni {@code maxBytes} baytını (çift bayta hizalı) döndürür. */
    static byte[] tailPcmSlice(byte[] pcm, int maxBytes) {
        if (pcm == null || pcm.length == 0 || maxBytes <= 0) return new byte[0];
        int len = pcm.length & ~1;
        int keep = Math.min(len, maxBytes & ~1);
        if (keep <= 0) return new byte[0];
        if (keep == pcm.length) return pcm;
        byte[] out = new byte[keep];
        System.arraycopy(pcm, len - keep, out, 0, keep);
        return out;
    }

    /** PCM16 LE tamponunun en eski {@code maxBytes} baytını (çift bayta hizalı) döndürür. */
    static byte[] headPcmSlice(byte[] pcm, int maxBytes) {
        if (pcm == null || pcm.length == 0 || maxBytes <= 0) return new byte[0];
        int len = pcm.length & ~1;
        int keep = Math.min(len, maxBytes & ~1);
        if (keep <= 0) return new byte[0];
        if (keep == pcm.length) return pcm;
        byte[] out = new byte[keep];
        System.arraycopy(pcm, 0, out, 0, keep);
        return out;
    }

    /**
     * Sahip konuşması doğrulandıktan sonra arka plandaki TV/yabancı sese geçişi kayan pencerelerle
     * izler; arka arkaya iki pencerede yabancı ses görülürse sahibin son doğrulanmış metnine ve
     * kırpılmış PCM aralığına dönmek için kesme sinyali üretir.
     */
    static final class TrailingSpeakerTracker {
        static final int EARLY_VERIFY_BYTES = 24_000; // ≈0.75 sn (16 kHz mono PCM16)
        static final int MIN_END_VERIFY_BYTES = 12_800; // ≈0.40 sn
        static final int TRAILING_WINDOW_BYTES = 32_000; // ≈1.0 sn
        static final int TRAILING_STEP_BYTES = 16_000; // ≈0.5 sn
        static final int TRAILING_FOREIGN_CUTOFF_HITS = 2;
        static final int OWNER_TAIL_MARGIN_BYTES = 6_400; // ≈0.2 sn

        boolean ownerVerified;
        String lastOwnerText = "";
        int lastOwnerPcmLen;
        int lastTrailingCheckBytes;
        int trailingForeignHits;

        void reset() {
            ownerVerified = false;
            lastOwnerText = "";
            lastOwnerPcmLen = 0;
            lastTrailingCheckBytes = 0;
            trailingForeignHits = 0;
        }

        void onOwnerVerified(String currentText, int currentPcmBytes) {
            ownerVerified = true;
            lastOwnerText = currentText == null ? "" : currentText.trim();
            lastOwnerPcmLen = Math.max(0, currentPcmBytes);
            lastTrailingCheckBytes = Math.max(0, currentPcmBytes);
            trailingForeignHits = 0;
        }

        boolean shouldTriggerTrailingCheck(int currentPcmBytes, boolean checkInFlight) {
            return ownerVerified
                    && !checkInFlight
                    && currentPcmBytes >= TRAILING_WINDOW_BYTES
                    && (currentPcmBytes - lastTrailingCheckBytes) >= TRAILING_STEP_BYTES;
        }

        boolean onTrailingResult(boolean isOwner, String currentText, int currentPcmBytes) {
            int safeBytes = Math.max(0, currentPcmBytes);
            lastTrailingCheckBytes = safeBytes;
            if (isOwner) {
                String clean = currentText == null ? "" : currentText.trim();
                if (!clean.isEmpty() || lastOwnerText.isEmpty()) {
                    lastOwnerText = clean;
                }
                lastOwnerPcmLen = safeBytes;
                trailingForeignHits = 0;
                return false;
            }
            trailingForeignHits++;
            return trailingForeignHits >= TRAILING_FOREIGN_CUTOFF_HITS && !lastOwnerText.isEmpty();
        }

        boolean hasTrailingForeign() {
            return trailingForeignHits > 0;
        }

        byte[] trimmedOwnerPcm(byte[] fullPcm) {
            if (fullPcm == null || fullPcm.length == 0) return new byte[0];
            int maxBytes = Math.min(fullPcm.length, lastOwnerPcmLen + OWNER_TAIL_MARGIN_BYTES);
            return headPcmSlice(fullPcm, maxBytes);
        }
    }

    // Sürekli TV/ortam konuşmasında yükseltilen tabanı kısa süre koruyarak aralıksız KWS döngüsünü önler.
    private static final long LOCAL_AMBIENT_HOLD_BASE_MS = 15_000L;
    private static final long LOCAL_AMBIENT_HOLD_MAX_MS = 90_000L;
    private static final int LOCAL_AMBIENT_QUIET_RELEASE_BLOCKS = 30; // 3 sn gerçek sessizlik
    private double localAmbientBaseFloor = 0.0;
    private double localAmbientHoldFloor = 0.0;
    private long localAmbientHoldUntilMs = 0L;
    private int localAmbientStrikes = 0;
    private int localAmbientQuietBlocks = 0;

    private double scoringLocalFloor(double floor) {
        double f = Math.min(floor, HeySovraAudioUtils.MAX_NOISE_FLOOR);
        if (localAmbientBaseFloor > 0.0) f = Math.min(f, localAmbientBaseFloor);
        return f;
    }

    private void rememberLocalBaseFloor(double floorBeforeAbsorb) {
        if (localAmbientBaseFloor <= 0.0) {
            localAmbientBaseFloor = Math.min(floorBeforeAbsorb, HeySovraAudioUtils.MAX_NOISE_FLOOR);
        }
    }

    private long startLocalAmbientHold(double floor) {
        localAmbientStrikes = Math.min(localAmbientStrikes + 1, 5);
        long holdMs = Math.min(
                LOCAL_AMBIENT_HOLD_MAX_MS, LOCAL_AMBIENT_HOLD_BASE_MS << (localAmbientStrikes - 1));
        localAmbientHoldFloor = Math.max(localAmbientHoldFloor, floor);
        localAmbientHoldUntilMs = System.currentTimeMillis() + holdMs;
        localAmbientQuietBlocks = 0;
        return holdMs;
    }

    private void clearLocalAmbientHold() {
        localAmbientBaseFloor = 0.0;
        localAmbientHoldFloor = 0.0;
        localAmbientHoldUntilMs = 0L;
        localAmbientStrikes = 0;
        localAmbientQuietBlocks = 0;
    }

    private double applyLocalAmbientHold(double floor, double rms) {
        if (localAmbientHoldFloor <= 0.0) return floor;
        if (rms < localAmbientHoldFloor * 0.42) {
            if (++localAmbientQuietBlocks >= LOCAL_AMBIENT_QUIET_RELEASE_BLOCKS) {
                clearLocalAmbientHold();
                return floor;
            }
        } else {
            localAmbientQuietBlocks = 0;
        }
        if (System.currentTimeMillis() >= localAmbientHoldUntilMs) {
            localAmbientHoldFloor = 0.0;
            return floor;
        }
        return Math.max(floor, localAmbientHoldFloor);
    }

    /** Uyanma sesinin gürültüye oranı (dB). */
    static double wakeScoreDb(double peakRms, double noiseFloor) {
        return 20.0 * Math.log10(Math.max(peakRms, 1.0) / Math.max(noiseFloor, 10.0));
    }

    /** Uyanma kuşağına bağlı arka plan cihaz hakemliği (telefon / saat) başlatır. */
    private void startLocalClaim(double scoreDb) {
        final int claimGen = localClaimGen.incrementAndGet();
        // Uyanma sesi yalnız bu hakemlik isteğine eklenir (al ve temizle).
        final byte[] wakePcm = lastWakePcm;
        lastWakePcm = null;
        if (!desktopConnected || hostRpc == null) {
            localClaimState = LOCAL_CLAIM_GRANTED;
            return;
        }
        localClaimState = LOCAL_CLAIM_PENDING;
        try {
            wakeCheckExecutor.execute(() -> {
                HeySovraHostRpc.ClaimWakeResult claim =
                        hostRpc.claimWake("mobile", "wake-mobile", "phone", scoreDb, wakePcm);
                if (claim.speakerRejected) {
                    logI("Wake rejected: speaker is not the owner (score="
                            + String.format(java.util.Locale.US, "%.1f", scoreDb) + ")");
                } else if (!claim.granted) {
                    logI("Wake yielded to another device (owner=" + claim.owner
                            + ", score=" + String.format(java.util.Locale.US, "%.1f", scoreDb) + ")");
                }
                if (!claim.unsupported && prefs != null) {
                    prefs.setSpeakerLockEnabled(claim.speakerLockEnabled);
                }
                if (localClaimGen.get() == claimGen) {
                    // Eski/çevrimdışı masaüstünde (fallback) mevcut bilinen kilit durumu korunur.
                    if (!claim.unsupported) {
                        sessionSpeakerLock = claim.speakerLockEnabled;
                    }
                    localClaimState = claim.granted ? LOCAL_CLAIM_GRANTED : LOCAL_CLAIM_DENIED;
                }
            });
        } catch (RuntimeException rejected) {
            localClaimState = LOCAL_CLAIM_GRANTED;
        }
    }

    /** Uyanma sözcüğünü ve öncesindeki konuşmayı atıp yalnızca komut kısmını döndürür. */
    static String localCommandPart(String text) {
        String clean = text == null ? "" : text.trim();
        if (clean.isEmpty()) return "";
        WakeWordMatcher.MatchResult m = WakeWordMatcher.matchStreaming(clean);
        String cmd = m.matched ? m.commandText : clean;
        return hasSpokenWords(cmd) ? cmd.trim() : "";
    }

    static boolean hasSpokenWords(String text) {
        if (text == null) return false;
        for (int i = 0; i < text.length(); i++) {
            if (Character.isLetterOrDigit(text.charAt(i))) return true;
        }
        return false;
    }

    private boolean isLocalSessionAborted(int expectedDismissSeq) {
        return stopRequested
                || activeInAppSession != null
                || overlayDismissSeq.get() != expectedDismissSeq
                || overlayTypedInterrupt
                || overlayReplyInProgress
                || shouldYieldMicrophoneNow()
                || localClaimState == LOCAL_CLAIM_DENIED;
    }

    private String showLocalPartial(String text, String lastShown) {
        String value = text == null ? "" : text;
        if (!value.equals(lastShown) && activeOverlaySession && overlayController != null) {
            overlayController.setLivePartialTranscript(value);
        }
        return value;
    }

    private void showLocalLevel(double rms, double floor) {
        if (activeOverlaySession && overlayController != null) {
            overlayController.setAudioLevel((float) HeySovraAudioUtils.normalizeLevel(rms, floor));
        }
    }

    private void playChimeAndDrain(AudioRecord recorder, short[] block) {
        speaker.playWakeChimeBlocking();
        drainRecorder(recorder, block, CHIME_ECHO_DRAIN_MS);
    }

    /** Tek Beyin hakemliği sonucunu (en çok 1.5 sn) bekler; reddedildiyse {@code false}. */
    private boolean awaitLocalClaim() {
        long deadline = System.currentTimeMillis() + 1_500L;
        while (localClaimState == LOCAL_CLAIM_PENDING && System.currentTimeMillis() < deadline) {
            try {
                Thread.sleep(25L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
        return localClaimState != LOCAL_CLAIM_DENIED;
    }

    /**
     * Cihaz içi akışlı tanımayla uyandırılan (veya elle başlatılan) sesli oturum: komut kelime kelime
     * panele yazılır, sessizlikte kesinleşir ve masaüstüne düz metin olarak gider. Mikrofon hiç
     * bırakılmadığı için uyanma ile dinleme arasında ses kaybı ve tanıyıcı açılış gecikmesi olmaz.
     */
    private void runLocalSttConversation(
            AudioRecord recorder,
            short[] block,
            double noiseFloor,
            SovraLocalStt local,
            SovraLocalStt.Session wakeSession,
            boolean playChime) {
        ensureWakeLockHeld();
        int cmdGen = activeSessionGen;
        int sessionDismissSeq = overlayDismissSeq.get();
        overlayTypedInterrupt = false;
        bargeInInterrupted = false;
        streamingReplyAutoRelisten = false;
        pendingWakeResult.set(null);
        cancelPendingOneShotShutdown();

        boolean claimNeeded = wakeSession != null || pendingWakeClaim;
        pendingWakeClaim = false;
        boolean knownSpeakerLock = prefs != null && prefs.isSpeakerLockEnabled();
        if (claimNeeded) {
            // Masaüstünden öğrenilen kilit durumunu anında etkin tut ki ilk anda kilitsiz başlamasın.
            sessionSpeakerLock = knownSpeakerLock;
            startLocalClaim(lastWakeScoreDb);
        } else {
            localClaimGen.incrementAndGet();
            localClaimState = LOCAL_CLAIM_GRANTED;
            // Elle başlatılan oturum (mikrofon düğmesi): sahip-ses doğrulaması gerekmez.
            sessionSpeakerLock = false;
            lastWakePcm = null;
        }
        lastUtterancePcm = null;

        // Konuşmacı kilidi açıkken yabancı TV uyanmasında overlay hiç açılmadan önce doğrula.
        if (claimNeeded && (sessionSpeakerLock || knownSpeakerLock)) {
            if (!awaitLocalClaim() || localClaimState == LOCAL_CLAIM_DENIED) {
                logI("Local wake rejected before opening overlay (speaker lock / arbitration)");
                if (wakeSession != null) wakeSession.release();
                if (prefs != null && prefs.isEnabled()) {
                    setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
                }
                return;
            }
        }

        setStatus(HeySovraPrefs.STATUS_WAKE, "");
        if (shouldShowOverlayNow()) {
            boolean reset = !activeOverlaySession
                    || (overlayController != null && !overlayController.isShowingOrPending());
            activeOverlaySession = true;
            overlayController.setActiveHostName(activeHostName);
            overlayController.showListeningSession(reset);
            overlayController.setLivePartialTranscript("");
            overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
        }

        boolean oneShotRelistenPending = false;
        int foreignTurnSkips = 0;
        try {
            boolean bargeInPending = false;
            for (int turn = 0; turn <= MAX_FOLLOWUP_TURNS; turn++) {
                if (isLocalSessionAborted(sessionDismissSeq)) return;
                if (turn > 0) {
                    if (!prefs.isEnabled() && !oneShotRelistenPending && !bargeInPending) return;
                    setStatus(HeySovraPrefs.STATUS_WAKE, "");
                    if (activeOverlaySession && overlayController != null) {
                        overlayController.cancelScheduledAutoDismiss();
                        overlayController.setLivePartialTranscript("");
                        overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
                    }
                }
                oneShotRelistenPending = false;
                bargeInInterrupted = false;
                streamingReplyAutoRelisten = false;

                bargeInPending = false;
                String text;
                if (wakeSession != null) {
                    SovraLocalStt.Session first = wakeSession;
                    wakeSession = null;
                    text = continueLocalWakeUtterance(recorder, block, noiseFloor, local, first, sessionDismissSeq);
                } else {
                    if (turn == 0 && playChime) {
                        if (localClaimState == LOCAL_CLAIM_PENDING && !awaitLocalClaim()) {
                            // Saat daha net duydu: telefon sessizce çekilir.
                            dismissLocalOverlayQuietly();
                            return;
                        }
                        playChimeAndDrain(recorder, block);
                    }
                    text = captureLocalUtterance(
                            recorder,
                            block,
                            noiseFloor,
                            local,
                            sessionDismissSeq,
                            turn == 0
                                    ? CMD_START_WAIT_BLOCKS
                                    : (lastReplyRemoteMode ? 90 : FOLLOWUP_START_WAIT_BLOCKS));
                }
                if (text == null || isLocalSessionAborted(sessionDismissSeq)) {
                    if (localClaimState == LOCAL_CLAIM_DENIED) dismissLocalOverlayQuietly();
                    return;
                }
                if (text.isEmpty()) {
                    logI("Local STT turn empty (turn=" + turn + ")");
                    if (activeOverlaySession && overlayController != null) {
                        overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
                        if (!overlayController.isUserComposingText()) {
                            overlayController.scheduleAutoDismiss(2_800L);
                            activeOverlaySession = false;
                        }
                    }
                    if (prefs.isEnabled()) {
                        setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
                    }
                    return;
                }
                if (!awaitLocalClaim()) {
                    dismissLocalOverlayQuietly();
                    return;
                }
                logI("Local STT final text (turn=" + turn + ") " + clip(text, 64));
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setAudioLevel(0f);
                    overlayController.setLivePartialTranscript("");
                }
                VoiceTurnResult result =
                        runVoiceTurnWithBargeIn(recorder, block, noiseFloor, local, text, sessionDismissSeq);
                if (result.bargeInSession != null) {
                    // Düşünürken / konuşurken "Hey Sovra": eski iş bitti, yeni komutu canlı dinle.
                    wakeSession = result.bargeInSession;
                    bargeInPending = true;
                    if (activeOverlaySession && overlayController != null) {
                        overlayController.cancelScheduledAutoDismiss();
                        overlayController.setLivePartialTranscript("");
                        overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
                    }
                    if (turn > 0) turn--;
                    continue;
                }
                if (result.outcome == TextTurnOutcome.SPEAKER_REJECTED) {
                    if (++foreignTurnSkips <= 3) {
                        if (turn > 0) turn--;
                        if (activeOverlaySession && overlayController != null) {
                            overlayController.setLivePartialTranscript("");
                            overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
                        }
                        continue;
                    }
                    dismissLocalOverlayQuietly();
                    return;
                }
                if (result.outcome == TextTurnOutcome.END) return;
                oneShotRelistenPending = result.outcome == TextTurnOutcome.ONE_SHOT_RELISTEN;
                drainRecorder(recorder, block, ECHO_COOLDOWN_MS);
            }
        } finally {
            if (wakeSession != null) wakeSession.release();
            localUtteranceCapturing = false;
            localCaptureFinishRequested = false;
            localClaimGen.incrementAndGet();
            localClaimState = LOCAL_CLAIM_GRANTED;
            if (overlayController != null) {
                overlayController.setAudioLevel(0f);
                overlayController.setLivePartialTranscript("");
            }
            if (shouldStopAfterOneShotCommand(prefs.isEnabled(), manualListenRequested)
                    && activeSessionGen == cmdGen) {
                boolean overlayShowing = activeOverlaySession
                        || (overlayController != null && overlayController.isShowingOrPending());
                long keepaliveMs = oneShotShutdownDelayMs(overlayShowing);
                if (keepaliveMs > 0L) {
                    scheduleOneShotShutdown(cmdGen, keepaliveMs);
                } else {
                    stopRequested = true;
                    main.post(() -> shutdownSelfIfGen(cmdGen));
                }
            }
        }
    }

    private static final class VoiceTurnResult {
        final TextTurnOutcome outcome;
        final SovraLocalStt.Session bargeInSession;

        VoiceTurnResult(TextTurnOutcome outcome, SovraLocalStt.Session bargeInSession) {
            this.outcome = outcome;
            this.bargeInSession = bargeInSession;
        }
    }

    /** Süren sesli turu bırakır: seslendirmeyi susturur ve masaüstündeki düşünmeyi iptal eder. */
    private void abandonVoiceTurn() {
        localTurnGen.incrementAndGet();
        bargeInInterrupted = true;
        if (speaker != null) speaker.stopCurrent();
        HeySovraHostRpc rpc = hostRpc;
        if (rpc != null) {
            try {
                wakeCheckExecutor.execute(rpc::cancelListen);
            } catch (RuntimeException ignored) {
            }
        }
    }

    /**
     * Metni masaüstüne gönderip cevabı ayrı iş parçacığında bekler/seslendirir; bu sürede ses
     * döngüsü mikrofonu yerel akışlı tanımayla dinlemeye devam eder. "Hey Sovra" duyulursa
     * (düşünürken veya konuşurken) eski tur anında bırakılır ve uyanma akışı geri döner.
     */
    private VoiceTurnResult runVoiceTurnWithBargeIn(
            AudioRecord recorder,
            short[] block,
            double noiseFloor,
            SovraLocalStt local,
            String text,
            int sessionDismissSeq) {
        final int gen = localTurnGen.incrementAndGet();
        java.util.concurrent.Future<TextTurnOutcome> future;
        try {
            future = voiceTurnExecutor.submit(() -> sendRecognizedTextTurn(text, sessionDismissSeq, gen));
        } catch (RuntimeException rejected) {
            return new VoiceTurnResult(sendRecognizedTextTurn(text, sessionDismissSeq, gen), null);
        }
        LocalKwsState kws = new LocalKwsState();
        double floor = noiseFloor;
        int emptyReads = 0;
        try {
            while (true) {
                if (future.isDone()) {
                    try {
                        return new VoiceTurnResult(future.get(), null);
                    } catch (Exception error) {
                        logW("Voice turn failed: " + error.getMessage());
                        return new VoiceTurnResult(TextTurnOutcome.END, null);
                    }
                }
                if (stopRequested
                        || activeInAppSession != null
                        || overlayDismissSeq.get() != sessionDismissSeq
                        || overlayTypedInterrupt
                        || shouldYieldMicrophoneNow()) {
                    // Kullanıcı paneli kapattı / mikrofona bastı: düşünmeyi de durdur.
                    abandonVoiceTurn();
                    return new VoiceTurnResult(TextTurnOutcome.END, null);
                }
                int read = recorder.read(block, 0, block.length);
                if (read <= 0) {
                    if (read < 0 || ++emptyReads > 50) {
                        try {
                            return new VoiceTurnResult(future.get(), null);
                        } catch (Exception error) {
                            return new VoiceTurnResult(TextTurnOutcome.END, null);
                        }
                    }
                    continue;
                }
                double rms = HeySovraAudioUtils.computeRms(block, read);
                double threshold = HeySovraAudioUtils.adaptiveThreshold(floor, MIN_SPEECH_RMS);
                kws.push(block, read);
                if ((kws.session != null || rms >= threshold) && rms > kws.peakRms) kws.peakRms = rms;
                if (kws.session == null) {
                    if (rms < threshold) {
                        floor = HeySovraAudioUtils.updateNoiseFloor(floor, rms);
                        continue;
                    }
                    kws.session = local.newSession();
                    kws.feedRecent(kws.session, KWS_PRE_ROLL_BLOCKS + 1);
                    kws.blocks = 1;
                    kws.silence = 0;
                } else {
                    kws.session.accept(block, read);
                    kws.blocks++;
                    if (rms >= threshold * 0.72) {
                        kws.silence = 0;
                    } else {
                        kws.silence++;
                    }
                }
                String heard = kws.session.text();
                if (!heard.equals(kws.lastText)) {
                    kws.lastText = heard;
                    if (WakeWordMatcher.matchStreaming(heard).matched) {
                        boolean lockGuard = sessionSpeakerLock || (prefs != null && prefs.isSpeakerLockEnabled());
                        lastWakePcm = kws.recentPcm(kws.blocks + KWS_PRE_ROLL_BLOCKS + 1);
                        startLocalClaim(wakeScoreDb(kws.peakRms, scoringLocalFloor(floor)));
                        if (lockGuard && !awaitLocalClaim()) {
                            logI("Barge-in wake rejected by speaker lock / arbitration; keeping current turn");
                            kws.endSession();
                            continue;
                        }
                        logI("Barge-in: Hey Sovra heard while thinking/speaking text=" + clip(heard, 48));
                        abandonVoiceTurn();
                        return new VoiceTurnResult(TextTurnOutcome.END, kws.detachSession());
                    }
                }
                if (kws.silence >= KWS_END_SILENCE_BLOCKS) {
                    kws.endSession();
                } else if (kws.blocks >= KWS_MAX_BLOCKS) {
                    kws.endSession();
                    kws.session = local.newSession();
                    kws.feedRecent(kws.session, KWS_ROLL_BLOCKS);
                    kws.blocks = KWS_ROLL_BLOCKS;
                }
            }
        } finally {
            kws.reset();
        }
    }

    private void dismissLocalOverlayQuietly() {
        if (activeOverlaySession && overlayController != null) {
            overlayController.setLivePartialTranscript("");
            overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
            overlayController.scheduleAutoDismiss(150L);
            activeOverlaySession = false;
        }
        if (prefs.isEnabled()) {
            setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
        }
    }

    /**
     * Uyanma sözcüğünü yakalayan akışı kesmeden sürdürür: "Hey Sovra, ..." tek nefeste söylendiyse
     * komut anında yazılmaya devam eder; yalnızca "Hey Sovra" denip susulduysa ton çalınır ve
     * komut taze bir akışla dinlenir. İptalde {@code null}, komut yoksa boş metin döner.
     */
    private String continueLocalWakeUtterance(
            AudioRecord recorder,
            short[] block,
            double noiseFloor,
            SovraLocalStt local,
            SovraLocalStt.Session session,
            int seq) {
        localUtteranceCapturing = true;
        localCaptureFinishRequested = false;
        double floor = noiseFloor;
        int silence = 0;
        int blocks = 0;
        int emptyReads = 0;
        String cmd = localCommandPart(session.text());
        boolean commandStarted = !cmd.isEmpty();
        boolean lockActive = (localClaimState != LOCAL_CLAIM_PENDING) && sessionSpeakerLock;
        int speakerState = lockActive ? 0 : 1; // 0=bekliyor, 1=sahip
        java.util.concurrent.Future<Boolean> speakerVerifyFuture = null;
        boolean trailingCheckPending = false;
        TrailingSpeakerTracker tracker = new TrailingSpeakerTracker();
        boolean canShowInitial = (localClaimState != LOCAL_CLAIM_PENDING) && (!lockActive || speakerState == 1);
        String lastShown = canShowInitial ? showLocalPartial(cmd, null) : null;
        lastUtterancePcm = null;
        // Sahip-ses doğrulaması için komut sesi (yalnız etkin konuşma sırasında, ≤12 sn).
        ByteArrayOutputStream voicePcm = new ByteArrayOutputStream(64 * 1024);
        try {
            while (true) {
                if (isLocalSessionAborted(seq)) return null;
                if (!lockActive && localClaimState == LOCAL_CLAIM_GRANTED && sessionSpeakerLock) {
                    lockActive = true;
                    speakerState = 0;
                    tracker.reset();
                }
                int read = recorder.read(block, 0, block.length);
                if (read <= 0) {
                    if (read < 0 || ++emptyReads > 50) return null;
                    continue;
                }
                double rms = HeySovraAudioUtils.computeRms(block, read);
                double threshold = HeySovraAudioUtils.adaptiveThreshold(floor, MIN_SPEECH_RMS * 0.9);
                showLocalLevel(rms, floor);
                session.accept(block, read);
                appendCappedPcm(voicePcm, block, read, HeySovraHostRpc.MAX_COMMAND_VOICE_PCM_BYTES);
                blocks++;
                if (rms >= threshold * 0.72) {
                    silence = 0;
                } else {
                    silence++;
                }
                cmd = localCommandPart(session.text());
                if (!cmd.isEmpty()) commandStarted = true;

                if (speakerVerifyFuture != null && speakerVerifyFuture.isDone()) {
                    boolean owner = true;
                    try {
                        owner = Boolean.TRUE.equals(speakerVerifyFuture.get());
                    } catch (Throwable ignored) {
                        owner = true;
                    }
                    speakerVerifyFuture = null;
                    if (speakerState == 0) {
                        trailingCheckPending = false;
                        if (!owner) {
                            logI("Post-wake audio rejected as foreign speaker; falling back to bare wake");
                            showLocalPartial("", lastShown);
                            commandStarted = false;
                            break;
                        }
                        speakerState = 1;
                        tracker.onOwnerVerified(cmd, voicePcm.size());
                        lastShown = showLocalPartial(cmd, lastShown);
                    } else if (speakerState == 1 && trailingCheckPending) {
                        trailingCheckPending = false;
                        if (tracker.onTrailingResult(owner, cmd, voicePcm.size())) {
                            logI("Post-wake trailing audio switched to foreign speaker; returning owner utterance");
                            String ownerText = tracker.lastOwnerText;
                            showLocalPartial(ownerText, lastShown);
                            localCaptureFinishRequested = false;
                            lastUtterancePcm = tracker.trimmedOwnerPcm(voicePcm.toByteArray());
                            return ownerText;
                        }
                        if (!owner && tracker.lastOwnerText.isEmpty()) {
                            logI("Post-wake trailing audio foreign before owner words; falling back to bare wake");
                            showLocalPartial("", lastShown);
                            commandStarted = false;
                            break;
                        }
                    } else {
                        trailingCheckPending = false;
                    }
                }

                boolean canShowPartial = (localClaimState != LOCAL_CLAIM_PENDING)
                        && (!lockActive || (speakerState == 1 && !tracker.hasTrailingForeign()));
                if (canShowPartial) {
                    lastShown = showLocalPartial(cmd, lastShown);
                }

                if (lockActive
                        && speakerState == 0
                        && speakerVerifyFuture == null
                        && voicePcm.size() >= TrailingSpeakerTracker.EARLY_VERIFY_BYTES) {
                    final byte[] snap = tailPcmSlice(voicePcm.toByteArray(), 96_000);
                    try {
                        speakerVerifyFuture = wakeCheckExecutor.submit(() -> hostRpc.verifySpeaker(snap));
                        trailingCheckPending = false;
                    } catch (RuntimeException ignored) {
                        speakerState = 1;
                        tracker.onOwnerVerified(cmd, voicePcm.size());
                    }
                } else if (lockActive
                        && speakerState == 1
                        && tracker.shouldTriggerTrailingCheck(voicePcm.size(), speakerVerifyFuture != null)) {
                    final byte[] tail = tailPcmSlice(
                            voicePcm.toByteArray(), TrailingSpeakerTracker.TRAILING_WINDOW_BYTES);
                    try {
                        speakerVerifyFuture = wakeCheckExecutor.submit(() -> hostRpc.verifySpeaker(tail));
                        trailingCheckPending = true;
                    } catch (RuntimeException ignored) {
                        trailingCheckPending = false;
                    }
                }

                boolean finishNow = localCaptureFinishRequested;
                if (commandStarted
                        && (finishNow
                                || silence >= LOCAL_CMD_SILENCE_BLOCKS
                                || (silence >= 3 && session.isEndpoint())
                                || blocks >= CMD_MAX_BLOCKS)) {
                    if (localClaimState == LOCAL_CLAIM_PENDING) {
                        if (!awaitLocalClaim() || isLocalSessionAborted(seq)) {
                            return null;
                        }
                        if (!lockActive && sessionSpeakerLock) {
                            lockActive = true;
                            speakerState = 0;
                            tracker.reset();
                        }
                    }
                    byte[] capturedPcm = voicePcm.toByteArray();
                    if (lockActive && speakerState == 0) {
                        boolean owner = false;
                        if (speakerVerifyFuture != null) {
                            try {
                                owner = Boolean.TRUE.equals(
                                        speakerVerifyFuture.get(1_500L, java.util.concurrent.TimeUnit.MILLISECONDS));
                            } catch (Throwable ignored) {
                                owner = true;
                            }
                            speakerVerifyFuture = null;
                            trailingCheckPending = false;
                        } else if (capturedPcm.length >= TrailingSpeakerTracker.MIN_END_VERIFY_BYTES) {
                            owner = hostRpc.verifySpeaker(tailPcmSlice(capturedPcm, 96_000));
                        } else {
                            logI("Post-wake utterance too short to verify (<0.4s, bytes="
                                    + capturedPcm.length + "); rejecting under speaker lock");
                            owner = false;
                        }
                        if (!owner) {
                            logI("Finished post-wake utterance rejected as foreign/unverified speaker; falling back to bare wake");
                            showLocalPartial("", lastShown);
                            commandStarted = false;
                            break;
                        }
                        speakerState = 1;
                    }
                    if (lockActive
                            && speakerState == 1
                            && tracker.hasTrailingForeign()
                            && !tracker.lastOwnerText.isEmpty()) {
                        String ownerText = tracker.lastOwnerText;
                        showLocalPartial(ownerText, lastShown);
                        localCaptureFinishRequested = false;
                        lastUtterancePcm = tracker.trimmedOwnerPcm(capturedPcm);
                        return ownerText;
                    }
                    String fin = localCommandPart(session.finish());
                    if (fin.isEmpty()) fin = cmd;
                    showLocalPartial(fin, lastShown);
                    localCaptureFinishRequested = false;
                    lastUtterancePcm = fin.isEmpty() ? null : capturedPcm;
                    return fin;
                }
                if (!commandStarted
                        && (finishNow || silence >= LOCAL_BARE_WAKE_SILENCE_BLOCKS || blocks >= CMD_MAX_BLOCKS)) {
                    break;
                }
            }
        } finally {
            if (speakerVerifyFuture != null) speakerVerifyFuture.cancel(true);
            session.release();
            localUtteranceCapturing = false;
        }
        logI("Local bare wake; listening for the command live");
        if (localClaimState == LOCAL_CLAIM_PENDING) awaitLocalClaim();
        if (isLocalSessionAborted(seq)) return null;
        playChimeAndDrain(recorder, block);
        if (isLocalSessionAborted(seq)) return null;
        return captureLocalUtterance(recorder, block, noiseFloor, local, seq, CMD_START_WAIT_BLOCKS);
    }

    /**
     * Yeni bir akışla tek bir sözlü komutu canlı yazıya döker; konuşma başlamazsa boş metin,
     * iptalde {@code null} döner.
     */
    private String captureLocalUtterance(
            AudioRecord recorder,
            short[] block,
            double noiseFloor,
            SovraLocalStt local,
            int seq,
            int startWaitBlocks) {
        SovraLocalStt.Session session = local.newSession();
        localUtteranceCapturing = true;
        localCaptureFinishRequested = false;
        double floor = noiseFloor;
        boolean started = false;
        int waitBlocks = 0;
        int silence = 0;
        int blocks = 0;
        int emptyReads = 0;
        String lastShown = null;
        lastUtterancePcm = null;
        // Sahip-ses kilidi açıkken: ses sahibinki diye doğrulanana kadar ekrana hiçbir yazı basılmaz;
        // yabancı ses gelirse sessizce atlanıp sahip dinlenmeye devam edilir.
        final boolean lockActive = sessionSpeakerLock;
        int speakerState = lockActive ? 0 : 1; // 0=bekliyor, 1=sahip, -1=yabancı
        java.util.concurrent.Future<Boolean> speakerVerifyFuture = null;
        boolean trailingCheckPending = false;
        TrailingSpeakerTracker tracker = new TrailingSpeakerTracker();
        int foreignSkips = 0;
        final long foreignWaitDeadlineMs =
                System.currentTimeMillis() + Math.max(9_000L, startWaitBlocks * 100L + 3_500L);
        // Sahip-ses doğrulaması için komut sesi (yalnız etkin konuşma sırasında, ≤12 sn).
        ByteArrayOutputStream voicePcm = new ByteArrayOutputStream(64 * 1024);
        try {
            while (true) {
                if (isLocalSessionAborted(seq)) return null;
                int read = recorder.read(block, 0, block.length);
                if (read <= 0) {
                    if (read < 0 || ++emptyReads > 50) return null;
                    continue;
                }
                double rms = HeySovraAudioUtils.computeRms(block, read);
                double threshold = HeySovraAudioUtils.adaptiveThreshold(floor, MIN_SPEECH_RMS * 0.9);
                showLocalLevel(rms, floor);
                session.accept(block, read);
                appendCappedPcm(voicePcm, block, read, HeySovraHostRpc.MAX_COMMAND_VOICE_PCM_BYTES);
                String cmd = localCommandPart(session.text());
                boolean meaningful = !cmd.isEmpty();

                if (speakerVerifyFuture != null && speakerVerifyFuture.isDone()) {
                    boolean owner = true;
                    try {
                        owner = Boolean.TRUE.equals(speakerVerifyFuture.get());
                    } catch (Throwable ignored) {
                        owner = true;
                    }
                    speakerVerifyFuture = null;
                    if (speakerState == 0) {
                        trailingCheckPending = false;
                        speakerState = owner ? 1 : -1;
                        if (owner) {
                            tracker.onOwnerVerified(cmd, voicePcm.size());
                            lastShown = showLocalPartial(cmd, lastShown);
                        } else {
                            logI("Live utterance rejected as foreign speaker; hiding transcript and continuing");
                            lastShown = showLocalPartial("", lastShown);
                        }
                    } else if (speakerState == 1 && trailingCheckPending) {
                        trailingCheckPending = false;
                        if (tracker.onTrailingResult(owner, cmd, voicePcm.size())) {
                            logI("Trailing audio switched to foreign speaker; returning owner utterance");
                            String ownerText = tracker.lastOwnerText;
                            showLocalPartial(ownerText, lastShown);
                            localCaptureFinishRequested = false;
                            lastUtterancePcm = tracker.trimmedOwnerPcm(voicePcm.toByteArray());
                            return ownerText;
                        }
                        if (!owner && tracker.lastOwnerText.isEmpty()) {
                            logI("Trailing audio foreign before owner words; treating as foreign speaker");
                            speakerState = -1;
                            tracker.reset();
                            lastShown = showLocalPartial("", lastShown);
                        }
                    } else {
                        trailingCheckPending = false;
                    }
                }

                if (speakerState == 1 && !tracker.hasTrailingForeign()) {
                    lastShown = showLocalPartial(cmd, lastShown);
                }
                if (!started) {
                    waitBlocks++;
                    if (rms >= threshold || meaningful) {
                        started = true;
                        silence = 0;
                    } else {
                        // Konuşma başlamadan önceki sessizlik doğrulama sesine katılmaz.
                        voicePcm.reset();
                        floor = HeySovraAudioUtils.updateNoiseFloor(floor, rms);
                        if (waitBlocks >= startWaitBlocks || localCaptureFinishRequested) {
                            localCaptureFinishRequested = false;
                            return "";
                        }
                    }
                    continue;
                }
                blocks++;
                if (rms >= threshold * 0.72) {
                    silence = 0;
                } else {
                    silence++;
                }

                if (lockActive
                        && speakerState == 0
                        && speakerVerifyFuture == null
                        && voicePcm.size() >= TrailingSpeakerTracker.EARLY_VERIFY_BYTES) {
                    final byte[] snap = tailPcmSlice(voicePcm.toByteArray(), 96_000);
                    try {
                        speakerVerifyFuture = wakeCheckExecutor.submit(() -> hostRpc.verifySpeaker(snap));
                        trailingCheckPending = false;
                    } catch (RuntimeException ignored) {
                        speakerState = 1;
                        tracker.onOwnerVerified(cmd, voicePcm.size());
                    }
                } else if (lockActive
                        && speakerState == 1
                        && tracker.shouldTriggerTrailingCheck(voicePcm.size(), speakerVerifyFuture != null)) {
                    final byte[] tail = tailPcmSlice(
                            voicePcm.toByteArray(), TrailingSpeakerTracker.TRAILING_WINDOW_BYTES);
                    try {
                        speakerVerifyFuture = wakeCheckExecutor.submit(() -> hostRpc.verifySpeaker(tail));
                        trailingCheckPending = true;
                    } catch (RuntimeException ignored) {
                        trailingCheckPending = false;
                    }
                }

                if (speakerState == -1) {
                    boolean finishRequested = localCaptureFinishRequested;
                    if (silence >= 2 || blocks >= 12 || finishRequested) {
                        if (speakerVerifyFuture != null) {
                            speakerVerifyFuture.cancel(true);
                            speakerVerifyFuture = null;
                        }
                        trailingCheckPending = false;
                        tracker.reset();
                        session.release();
                        session = local.newSession();
                        voicePcm.reset();
                        floor = Math.min(600.0, Math.max(floor, rms * 0.72));
                        started = false;
                        silence = 0;
                        blocks = 0;
                        waitBlocks = 0;
                        speakerState = 0;
                        lastShown = null;
                        if (finishRequested
                                || ++foreignSkips >= 10
                                || System.currentTimeMillis() >= foreignWaitDeadlineMs) {
                            localCaptureFinishRequested = false;
                            return "";
                        }
                    }
                    continue;
                }

                if (localCaptureFinishRequested
                        || blocks >= CMD_MAX_BLOCKS
                        || (meaningful
                                && (silence >= LOCAL_CMD_SILENCE_BLOCKS
                                        || (silence >= 3 && session.isEndpoint())))) {
                    byte[] capturedPcm = voicePcm.toByteArray();
                    if (lockActive && speakerState == 0) {
                        boolean owner = false;
                        if (speakerVerifyFuture != null) {
                            try {
                                owner = Boolean.TRUE.equals(
                                        speakerVerifyFuture.get(1_500L, java.util.concurrent.TimeUnit.MILLISECONDS));
                            } catch (Throwable ignored) {
                                owner = true;
                            }
                            speakerVerifyFuture = null;
                            trailingCheckPending = false;
                        } else if (capturedPcm.length >= TrailingSpeakerTracker.MIN_END_VERIFY_BYTES) {
                            owner = hostRpc.verifySpeaker(tailPcmSlice(capturedPcm, 96_000));
                        } else {
                            logI("Finished utterance too short to verify (<0.4s, bytes="
                                    + capturedPcm.length + "); rejecting under speaker lock");
                            owner = false;
                        }
                        if (!owner) {
                            logI("Finished utterance rejected as foreign/unverified speaker; staying in listening mode");
                            tracker.reset();
                            trailingCheckPending = false;
                            session.release();
                            session = local.newSession();
                            voicePcm.reset();
                            floor = Math.min(600.0, Math.max(floor, rms * 0.72));
                            started = false;
                            silence = 0;
                            blocks = 0;
                            waitBlocks = 0;
                            speakerState = 0;
                            lastShown = null;
                            boolean finishRequested = localCaptureFinishRequested;
                            localCaptureFinishRequested = false;
                            if (finishRequested
                                    || ++foreignSkips >= 10
                                    || System.currentTimeMillis() >= foreignWaitDeadlineMs) {
                                return "";
                            }
                            continue;
                        }
                        speakerState = 1;
                    }
                    if (lockActive
                            && speakerState == 1
                            && tracker.hasTrailingForeign()
                            && !tracker.lastOwnerText.isEmpty()) {
                        String ownerText = tracker.lastOwnerText;
                        showLocalPartial(ownerText, lastShown);
                        localCaptureFinishRequested = false;
                        lastUtterancePcm = tracker.trimmedOwnerPcm(capturedPcm);
                        return ownerText;
                    }
                    String fin = localCommandPart(session.finish());
                    if (fin.isEmpty()) fin = cmd;
                    showLocalPartial(fin, lastShown);
                    localCaptureFinishRequested = false;
                    lastUtterancePcm = fin.isEmpty() ? null : capturedPcm;
                    return fin;
                }
                if (!meaningful && silence >= 10) {
                    // Öksürük / tıkırtı: metin çıkmadıysa komut beklemeye geri dön.
                    started = false;
                    voicePcm.reset();
                    if (lockActive) {
                        speakerState = 0;
                        trailingCheckPending = false;
                        tracker.reset();
                        if (speakerVerifyFuture != null) {
                            speakerVerifyFuture.cancel(true);
                            speakerVerifyFuture = null;
                        }
                    }
                }
            }
        } finally {
            if (speakerVerifyFuture != null) speakerVerifyFuture.cancel(true);
            session.release();
            localUtteranceCapturing = false;
        }
    }

    private enum TextTurnOutcome {
        END,
        FOLLOWUP,
        ONE_SHOT_RELISTEN,
        SPEAKER_REJECTED
    }

    /**
     * Tanınan komut metnini masaüstüne düz metin olarak gönderir (ses yükleme / uzak STT yok),
     * yanıtı panele yazar ve seslendirir; devam dinlemesi gerekip gerekmediğini döndürür.
     */
    private TextTurnOutcome sendRecognizedTextTurn(String recognizedText, int sessionDismissSeq) {
        // Canlı dikte yolu kendi sesini biriktirmez: önceki turdan kalan ses yanlışlıkla gitmesin.
        lastUtterancePcm = null;
        return sendRecognizedTextTurn(recognizedText, sessionDismissSeq, -1);
    }

    /** {@code turnGen >= 0} ise söz kesmeyle eskiyen turun cevabı sessizce bırakılır. */
    private TextTurnOutcome sendRecognizedTextTurn(String recognizedText, int sessionDismissSeq, int turnGen) {
        prefs.setLastTranscript(recognizedText);
        List<HeySovraContextCapture.Attachment> pendingAttachments =
                (activeOverlaySession && overlayController != null)
                        ? overlayController.takePendingAttachments()
                        : Collections.emptyList();
        if (activeOverlaySession && overlayController != null) {
            overlayController.appendUserMessage(recognizedText);
            overlayController.setPhase(HeySovraOverlayState.Phase.THINKING, "");
        }
        setStatus(HeySovraPrefs.STATUS_THINKING, "");

        if (!desktopConnected && tryHandleOfflineFallback(recognizedText, sessionDismissSeq)) {
            return TextTurnOutcome.END;
        }

        // Sahip-ses kilidi açıksa komutun ham sesi de gider (al ve temizle); kapalıysa yükleme yok.
        byte[] voicePcm = lastUtterancePcm;
        lastUtterancePcm = null;
        HeySovraHostRpc.VoiceClipResponse response = hostRpc.sendMessage(
                recognizedText, "wake-mobile", true, pendingAttachments,
                sessionSpeakerLock ? voicePcm : null);

        logI("Text turn sendMessage result ok=" + response.ok
                + " offline=" + response.offline
                + " unsupported=" + response.unsupported
                + " text=" + clip(recognizedText, 64)
                + " replyLen=" + response.reply.length()
                + (response.speakerRejected ? " speakerRejected=true" : ""));

        if (turnGen >= 0 && localTurnGen.get() != turnGen) {
            logI("Dropping stale voice turn reply after barge-in");
            return TextTurnOutcome.END;
        }
        if (response.speakerRejected) {
            // Konuşan sahip değil (TV / başka biri): paneli kapatmadan üst döngünün sessizce yeniden dinlemesini sağla.
            logI("Voice turn ignored: speaker rejected by desktop");
            return TextTurnOutcome.SPEAKER_REJECTED;
        }
        if (stopRequested
                || activeInAppSession != null
                || overlayDismissSeq.get() != sessionDismissSeq
                || overlayTypedInterrupt
                || overlayReplyInProgress) {
            return TextTurnOutcome.END;
        }
        if (response.unsupported) {
            if (activeOverlaySession && overlayController != null) {
                overlayController.setPhase(HeySovraOverlayState.Phase.ERROR, response.error);
                overlayController.scheduleAutoDismiss(3_000L);
                activeOverlaySession = false;
            }
            setStatus(HeySovraPrefs.STATUS_UNSUPPORTED, response.error);
            return TextTurnOutcome.END;
        }
        if (response.offline) {
            if (tryHandleOfflineFallback(recognizedText, sessionDismissSeq)) {
                return TextTurnOutcome.END;
            }
            if (activeOverlaySession && overlayController != null) {
                overlayController.setPhase(
                        HeySovraOverlayState.Phase.ERROR, "Bilgisayarına şu an ulaşılamıyor.");
                overlayController.scheduleAutoDismiss(3_000L);
                activeOverlaySession = false;
            }
            setStatus(HeySovraPrefs.STATUS_OFFLINE, response.error);
            speakIfAllowed("", "Bilgisayarına şu an ulaşılamıyor.");
            return TextTurnOutcome.END;
        }
        if (!response.ok) {
            if (activeOverlaySession && overlayController != null) {
                overlayController.setPhase(HeySovraOverlayState.Phase.ERROR, response.error);
                overlayController.scheduleAutoDismiss(3_000L);
                activeOverlaySession = false;
            }
            setStatus(HeySovraPrefs.STATUS_ERROR, response.error);
            return TextTurnOutcome.END;
        }

        if (!response.reply.isEmpty() || !response.audioBase64.isEmpty()) {
            boolean effectiveAutoRelisten = response.autoRelisten || streamingReplyAutoRelisten;
            boolean allowFollowup = shouldAutoRelisten(
                    prefs.isEnabled(), response.sessionEnded, effectiveAutoRelisten, recognizedText);
            boolean isOneShot = !prefs.isEnabled();
            deliverReply(
                    response,
                    !allowFollowup,
                    response.sessionEnded || (!allowFollowup && !isOneShot),
                    sessionDismissSeq,
                    isOneShot);
            if (!allowFollowup || bargeInInterrupted) {
                return TextTurnOutcome.END;
            }
            return (effectiveAutoRelisten && !prefs.isEnabled())
                    ? TextTurnOutcome.ONE_SHOT_RELISTEN
                    : TextTurnOutcome.FOLLOWUP;
        } else {
            if (activeOverlaySession && overlayController != null) {
                overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
                if (!overlayController.isUserComposingText()) {
                    overlayController.scheduleAutoDismiss(2_800L);
                    activeOverlaySession = false;
                }
            }
            if (prefs.isEnabled()) {
                setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
            }
            return TextTurnOutcome.END;
        }
    }

    private static final class LiveDictationOutcome {
        final String finalText;
        final boolean fallbackToAudioRecord;
        final boolean cancelled;

        LiveDictationOutcome(String finalText, boolean fallbackToAudioRecord, boolean cancelled) {
            this.finalText = finalText == null ? "" : finalText.trim();
            this.fallbackToAudioRecord = fallbackToAudioRecord;
            this.cancelled = cancelled;
        }
    }

    /**
     * Ekran açık ve kilitli değilken (`AudioRecord` tamamen bırakılmış halde) kayan panelde
     * kelime kelime canlı Türkçe `SpeechRecognizer` diktesini yürütür ve bitişte doğrudan
     * `hostRpc.sendMessage(text, ...)` ile yanıt alır (sıfır ses yükleme, sıfır uzak STT).
     */
    private void runOverlayLiveDictationSession(boolean playInitialChime, int cmdGen) {
        ensureWakeLockHeld();
        int sessionDismissSeq = overlayDismissSeq.get();
        overlayTypedInterrupt = false;
        bargeInInterrupted = false;
        streamingReplyAutoRelisten = false;
        boolean oneShotRelistenPending = false;

        try {
            if (shouldShowOverlayNow()) {
                boolean reset = !activeOverlaySession
                        || (overlayController != null && !overlayController.isShowingOrPending());
                activeOverlaySession = true;
                overlayController.setActiveHostName(activeHostName);
                overlayController.showListeningSession(reset);
            }

            int maxTurns = 1 + MAX_FOLLOWUP_TURNS;
            for (int turn = 0;
                    turn < maxTurns
                            && !stopRequested
                            && activeInAppSession == null
                            && overlayDismissSeq.get() == sessionDismissSeq
                            && !overlayTypedInterrupt
                            && !overlayReplyInProgress
                            && !shouldYieldMicrophoneNow();
                    turn++) {
                if (turn > 0) {
                    if (!prefs.isEnabled() && !oneShotRelistenPending) break;
                    if (!shouldUseLiveDictationNow()) {
                        // Ekran kapandı/kilitlendiyse arka plan AudioRecord akışına dön.
                        break;
                    }
                }
                oneShotRelistenPending = false;
                bargeInInterrupted = false;
                streamingReplyAutoRelisten = false;

                boolean shouldChime = (turn == 0 && playInitialChime);
                String recognizedText = "";
                boolean fallbackRequested = false;

                int maxRetries = (turn == 0) ? MAX_BARE_WAKE_RETRIES : 0;
                for (int retry = 0; retry <= maxRetries; retry++) {
                    setStatus(HeySovraPrefs.STATUS_WAKE, "");
                    if (activeOverlaySession && overlayController != null) {
                        overlayController.setLivePartialTranscript("");
                        overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
                    }
                    if (shouldChime || retry > 0) {
                        suppressMicUntilMs = System.currentTimeMillis() + 1_200L;
                        speaker.playWakeChimeBlocking();
                        try {
                            Thread.sleep(90L);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                            return;
                        }
                    }
                    if (stopRequested
                            || activeInAppSession != null
                            || overlayDismissSeq.get() != sessionDismissSeq
                            || overlayTypedInterrupt
                            || overlayReplyInProgress
                            || shouldYieldMicrophoneNow()) {
                        return;
                    }
                    suppressMicUntilMs = 0L;

                    LiveDictationOutcome outcome = awaitLiveDictationTurn(sessionDismissSeq);
                    if (overlayController != null) {
                        overlayController.setAudioLevel(0f);
                        overlayController.setLivePartialTranscript("");
                    }
                    if (stopRequested
                            || activeInAppSession != null
                            || overlayDismissSeq.get() != sessionDismissSeq
                            || overlayTypedInterrupt
                            || overlayReplyInProgress
                            || shouldYieldMicrophoneNow()
                            || outcome.cancelled) {
                        return;
                    }
                    if (outcome.fallbackToAudioRecord) {
                        fallbackRequested = true;
                        break;
                    }
                    if (outcome.finalText.isEmpty()) {
                        break;
                    }
                    if (isBareWakeTranscript(outcome.finalText)) {
                        logI("Live dictation heard bare wake word (retry=" + retry + ")");
                        continue;
                    }
                    recognizedText = outcome.finalText;
                    break;
                }

                if (fallbackRequested) {
                    logI("Live dictation unavailable/errored; falling back to native AudioRecord");
                    forceAudioRecordFallbackOnce = true;
                    manualListenRequested = true;
                    return;
                }

                if (recognizedText.isEmpty()) {
                    logI("Live dictation turn empty (turn=" + turn + ")");
                    if (activeOverlaySession && overlayController != null) {
                        overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
                        if (!overlayController.isUserComposingText()) {
                            overlayController.scheduleAutoDismiss(2_800L);
                            activeOverlaySession = false;
                        }
                    }
                    if (prefs.isEnabled()) {
                        setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
                    }
                    return;
                }

                TextTurnOutcome sent = sendRecognizedTextTurn(recognizedText, sessionDismissSeq);
                if (sent == TextTurnOutcome.SPEAKER_REJECTED) {
                    dismissLocalOverlayQuietly();
                    return;
                }
                if (sent == TextTurnOutcome.END) {
                    return;
                }
                oneShotRelistenPending = sent == TextTurnOutcome.ONE_SHOT_RELISTEN;
            }
        } finally {
            if (overlayController != null) {
                overlayController.setAudioLevel(0f);
                overlayController.setLivePartialTranscript("");
            }
            if (shouldStopAfterOneShotCommand(prefs.isEnabled(), manualListenRequested)
                    && activeSessionGen == cmdGen) {
                boolean overlayShowing = activeOverlaySession
                        || (overlayController != null && overlayController.isShowingOrPending());
                long keepaliveMs = oneShotShutdownDelayMs(overlayShowing);
                if (keepaliveMs > 0L) {
                    scheduleOneShotShutdown(cmdGen, keepaliveMs);
                } else {
                    stopRequested = true;
                    main.post(() -> shutdownSelfIfGen(cmdGen));
                }
            }
        }
    }

    private LiveDictationOutcome awaitLiveDictationTurn(int expectedDismissSeq) {
        if (serviceLiveDictation == null) {
            return new LiveDictationOutcome("", true, false);
        }
        java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(1);
        AtomicReference<LiveDictationOutcome> resultRef = new AtomicReference<>(null);
        activeDictationLatch = latch;

        serviceLiveDictation.start(HeySovraLiveDictation.DEFAULT_LANGUAGE, new HeySovraLiveDictation.Listener() {
            @Override
            public void onReady() {
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
                }
            }

            @Override
            public void onPartialText(String partial) {
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setLivePartialTranscript(partial);
                }
            }

            @Override
            public void onRmsLevel(float normalized0to1) {
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setAudioLevel(normalized0to1);
                }
            }

            @Override
            public void onFinalText(String text) {
                resultRef.compareAndSet(null, new LiveDictationOutcome(text, false, false));
                latch.countDown();
            }

            @Override
            public void onError(int errorCode, String message) {
                boolean fallback = serviceLiveDictation != null && serviceLiveDictation.didLastErrorSuggestFallback();
                logI("Overlay live dictation error code=" + errorCode + " fallback=" + fallback + " msg=" + message);
                resultRef.compareAndSet(null, new LiveDictationOutcome("", fallback, false));
                latch.countDown();
            }
        });

        try {
            long deadline = System.currentTimeMillis() + 18_000L;
            while (latch.getCount() > 0) {
                if (stopRequested
                        || activeInAppSession != null
                        || overlayDismissSeq.get() != expectedDismissSeq
                        || overlayTypedInterrupt
                        || overlayReplyInProgress
                        || shouldYieldMicrophoneNow()) {
                    serviceLiveDictation.cancel();
                    return new LiveDictationOutcome("", false, true);
                }
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0L) {
                    serviceLiveDictation.stop();
                    latch.await(1_200L, java.util.concurrent.TimeUnit.MILLISECONDS);
                    break;
                }
                if (latch.await(Math.min(120L, remaining), java.util.concurrent.TimeUnit.MILLISECONDS)) {
                    break;
                }
            }
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
            serviceLiveDictation.cancel();
            return new LiveDictationOutcome("", false, true);
        } finally {
            if (activeDictationLatch == latch) {
                activeDictationLatch = null;
            }
        }

        LiveDictationOutcome out = resultRef.get();
        return out != null ? out : new LiveDictationOutcome("", false, false);
    }

    private CapturedCommand captureCommandClip(
            AudioRecord recorder,
            short[] block,
            byte[] frameBuf,
            double noiseFloor,
            int startWaitBlocks,
            int silenceBlocksLimit) {
        ByteArrayOutputStream cmdBuf = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 10);
        byte[][] preRollRing = new byte[PRE_ROLL_BLOCKS][block.length * 2];
        int[] preRollLens = new int[PRE_ROLL_BLOCKS];
        int preRollHead = 0;
        int preRollCount = 0;
        double currentFloor = noiseFloor;
        int startDismissSeq = overlayDismissSeq.get();

        boolean started = false;
        int waitBlocks = 0;
        int silenceBlocks = 0;
        int recordedBlocks = 0;
        double peakRms = 0.0;

        while (!stopRequested
                && activeInAppSession == null
                && overlayDismissSeq.get() == startDismissSeq
                && !overlayTypedInterrupt
                && !overlayReplyInProgress
                && !shouldYieldMicrophoneNow()) {
            int read = recorder.read(block, 0, block.length);
            if (read <= 0) continue;
            double rms = HeySovraAudioUtils.computeRms(block, read);
            double threshold = HeySovraAudioUtils.adaptiveThreshold(currentFloor, MIN_SPEECH_RMS * 0.9);
            if (activeOverlaySession && overlayController != null) {
                float level = (float) HeySovraAudioUtils.normalizeLevel(rms, currentFloor);
                overlayController.setAudioLevel(level);
            }
            int byteLen = HeySovraAudioUtils.shortsToLittleEndianBytes(block, read, frameBuf);

            if (!started) {
                waitBlocks++;
                if (rms >= threshold) {
                    started = true;
                    peakRms = rms;
                    int startIdx = (preRollHead - preRollCount + PRE_ROLL_BLOCKS) % PRE_ROLL_BLOCKS;
                    for (int i = 0; i < preRollCount; i++) {
                        int slot = (startIdx + i) % PRE_ROLL_BLOCKS;
                        cmdBuf.write(preRollRing[slot], 0, preRollLens[slot]);
                    }
                    preRollHead = 0;
                    preRollCount = 0;
                    cmdBuf.write(frameBuf, 0, byteLen);
                    recordedBlocks = 1;
                } else {
                    currentFloor = HeySovraAudioUtils.updateNoiseFloor(currentFloor, rms);
                    System.arraycopy(frameBuf, 0, preRollRing[preRollHead], 0, byteLen);
                    preRollLens[preRollHead] = byteLen;
                    preRollHead = (preRollHead + 1) % PRE_ROLL_BLOCKS;
                    if (preRollCount < PRE_ROLL_BLOCKS) preRollCount++;
                    if (waitBlocks >= startWaitBlocks) break;
                }
            } else {
                cmdBuf.write(frameBuf, 0, byteLen);
                recordedBlocks++;
                if (rms > peakRms) peakRms = rms;
                if (rms >= threshold * 0.72) {
                    silenceBlocks = 0;
                } else {
                    silenceBlocks++;
                }
                if (silenceBlocks >= silenceBlocksLimit || recordedBlocks >= CMD_MAX_BLOCKS) {
                    break;
                }
            }
        }

        if (overlayController != null) {
            overlayController.setAudioLevel(0f);
        }
        if (stopRequested
                || activeInAppSession != null
                || overlayDismissSeq.get() != startDismissSeq
                || overlayTypedInterrupt
                || overlayReplyInProgress
                || shouldYieldMicrophoneNow()) {
            return null;
        }
        byte[] commandBytes = cmdBuf.toByteArray();
        if (!started || commandBytes.length < SAMPLE_RATE / 2) {
            return null;
        }
        return new CapturedCommand(commandBytes, recordedBlocks, peakRms, currentFloor);
    }

    private void runManualOrFollowupCommand(
            AudioRecord recorder, short[] block, byte[] frameBuf, double noiseFloor, boolean playChime) {
        ensureWakeLockHeld();
        double currentFloor = noiseFloor;
        int sessionDismissSeq = overlayDismissSeq.get();
        overlayTypedInterrupt = false;
        if (shouldShowOverlayNow()) {
            boolean reset = !activeOverlaySession || (overlayController != null && !overlayController.isShowingOrPending());
            activeOverlaySession = true;
            overlayController.setActiveHostName(activeHostName);
            overlayController.showListeningSession(reset);
        }

        for (int bareRetry = 0;
                bareRetry <= MAX_BARE_WAKE_RETRIES
                        && !stopRequested
                        && activeInAppSession == null
                        && overlayDismissSeq.get() == sessionDismissSeq
                        && !overlayTypedInterrupt
                        && !overlayReplyInProgress
                        && !shouldYieldMicrophoneNow();
                bareRetry++) {
            setStatus(HeySovraPrefs.STATUS_WAKE, "");
            if (activeOverlaySession && overlayController != null) {
                overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
            }
            if (playChime || bareRetry > 0) {
                suppressMicUntilMs = System.currentTimeMillis() + 1_500L;
                speaker.playWakeChimeBlocking();
                drainRecorder(recorder, block, CHIME_ECHO_DRAIN_MS);
            }
            if (overlayTypedInterrupt || overlayReplyInProgress) {
                return;
            }
            suppressMicUntilMs = 0L;

            CapturedCommand captured = captureCommandClip(
                    recorder, block, frameBuf, currentFloor, CMD_START_WAIT_BLOCKS, CMD_SILENCE_BLOCKS);
            if (stopRequested || activeInAppSession != null || shouldYieldMicrophoneNow()) return;
            if (overlayDismissSeq.get() != sessionDismissSeq || overlayTypedInterrupt || overlayReplyInProgress) {
                overlayTypedInterrupt = false;
                if (prefs.isEnabled() && !overlayReplyInProgress) {
                    setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
                }
                return;
            }
            if (captured == null) {
                logI("Followup/manual command empty (retry=" + bareRetry + ")");
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
                    if (!overlayController.isUserComposingText()) {
                        overlayController.scheduleAutoDismiss(2_800L);
                        activeOverlaySession = false;
                    }
                }
                if (prefs.isEnabled()) {
                    setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
                }
                return;
            }
            currentFloor = captured.noiseFloor;

            byte[] normalized = HeySovraAudioUtils.normalizeQuietPcm16(captured.pcmBytes);
            String b64 = Base64.encodeToString(normalized, Base64.NO_WRAP);
            if (b64.length() > HeySovraHostRpc.MAX_PCM_BASE64_LENGTH) {
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.ERROR, "Komut kaydı çok uzun");
                }
                setStatus(HeySovraPrefs.STATUS_ERROR, "Komut kaydı çok uzun");
                return;
            }

            logI(String.format(
                    java.util.Locale.US,
                    "Command clip captured bytes=%d blocks=%d peakRms=%.1f noiseFloor=%.1f normalized=%b",
                    captured.pcmBytes.length,
                    captured.recordedBlocks,
                    captured.peakRms,
                    currentFloor,
                    normalized != captured.pcmBytes));
            if (activeOverlaySession && overlayController != null) {
                overlayController.setPhase(HeySovraOverlayState.Phase.THINKING, "");
            }
            setStatus(HeySovraPrefs.STATUS_THINKING, "");
            List<HeySovraContextCapture.Attachment> pendingAttachments =
                    (activeOverlaySession && overlayController != null)
                            ? overlayController.takePendingAttachments()
                            : Collections.emptyList();
            HeySovraHostRpc.VoiceClipResponse response = hostRpc.processVoiceClip(
                    b64, SAMPLE_RATE, "command", "wake-mobile", true, pendingAttachments);

            logI("Command RPC result ok=" + response.ok
                    + " offline=" + response.offline
                    + " unsupported=" + response.unsupported
                    + " transcript=" + clip(response.transcript, 64)
                    + " replyLen=" + response.reply.length()
                    + (response.error.isEmpty() ? "" : " err=" + response.error));

            if (stopRequested
                    || activeInAppSession != null
                    || overlayDismissSeq.get() != sessionDismissSeq
                    || overlayTypedInterrupt
                    || overlayReplyInProgress) {
                return;
            }
            if (response.unsupported) {
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.ERROR, response.error);
                    overlayController.scheduleAutoDismiss(3_000L);
                    activeOverlaySession = false;
                }
                setStatus(HeySovraPrefs.STATUS_UNSUPPORTED, response.error);
                return;
            }
            if (response.offline) {
                String localTranscript = HeySovraLocalWakeGate.transcribeClipOnDevice(
                        this, main, normalized, SAMPLE_RATE);
                if (!localTranscript.isEmpty()
                        && tryHandleOfflineFallback(localTranscript, sessionDismissSeq)) {
                    return;
                }
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.ERROR, "Bilgisayarına şu an ulaşılamıyor.");
                    overlayController.scheduleAutoDismiss(3_000L);
                    activeOverlaySession = false;
                }
                setStatus(HeySovraPrefs.STATUS_OFFLINE, response.error);
                speakIfAllowed("", "Bilgisayarına şu an ulaşılamıyor.");
                return;
            }
            if (!response.ok) {
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.ERROR, response.error);
                    overlayController.scheduleAutoDismiss(3_000L);
                    activeOverlaySession = false;
                }
                setStatus(HeySovraPrefs.STATUS_ERROR, response.error);
                return;
            }

            if (isBareWakeTranscript(response.transcript)) {
                logI("Bare wake word repeated during command listen (retry=" + bareRetry + "); re-prompting");
                restoreOverlayAttachmentsIfAlive(pendingAttachments, sessionDismissSeq);
                if (bareRetry < MAX_BARE_WAKE_RETRIES) {
                    continue;
                }
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
                    if (!overlayController.isUserComposingText()) {
                        overlayController.scheduleAutoDismiss(2_800L);
                        activeOverlaySession = false;
                    }
                }
                if (prefs.isEnabled()) {
                    setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
                }
                return;
            }

            if (!response.transcript.isEmpty()) {
                prefs.setLastTranscript(response.transcript);
            }
            if (!response.reply.isEmpty() || !response.audioBase64.isEmpty()) {
                String effectiveCmd = !response.commandText.isEmpty() ? response.commandText : response.transcript;
                boolean effectiveAutoRelisten = response.autoRelisten || streamingReplyAutoRelisten;
                boolean allowFollowup = shouldAutoRelisten(
                        prefs.isEnabled(), response.sessionEnded, effectiveAutoRelisten, effectiveCmd);
                boolean isOneShot = !prefs.isEnabled();
                deliverReply(
                        response,
                        !allowFollowup,
                        response.sessionEnded || (!allowFollowup && !isOneShot),
                        sessionDismissSeq,
                        isOneShot);
                if (allowFollowup
                        && !bargeInInterrupted
                        && sessionDismissSeq == overlayDismissSeq.get()
                        && !overlayTypedInterrupt
                        && !overlayReplyInProgress) {
                    runFollowupConversationLoop(
                            recorder, block, frameBuf, currentFloor, effectiveAutoRelisten);
                }
            } else {
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
                    if (!overlayController.isUserComposingText()) {
                        overlayController.scheduleAutoDismiss(2_800L);
                        activeOverlaySession = false;
                    }
                }
                if (prefs.isEnabled()) {
                    setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
                }
            }
            return;
        }
    }

    private void runFollowupConversationLoop(
            AudioRecord recorder,
            short[] block,
            byte[] frameBuf,
            double noiseFloor,
            boolean allowOneShotRelisten) {
        double currentFloor = noiseFloor;
        boolean endedWithErrorState = false;
        int loopDismissSeq = overlayDismissSeq.get();
        boolean oneShotRelistenPending = allowOneShotRelisten;

        for (int turn = 0;
                turn < MAX_FOLLOWUP_TURNS
                        && !stopRequested
                        && activeInAppSession == null
                        && (prefs.isEnabled() || oneShotRelistenPending)
                        && overlayDismissSeq.get() == loopDismissSeq
                        && !overlayTypedInterrupt
                        && !overlayReplyInProgress
                        && !shouldYieldMicrophoneNow();
                turn++) {
            oneShotRelistenPending = false;
            bargeInInterrupted = false;
            streamingReplyAutoRelisten = false;
            ensureWakeLockHeld();
            setStatus(HeySovraPrefs.STATUS_WAKE, "");
            if (activeOverlaySession && overlayController != null) {
                overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
            }
            drainRecorder(recorder, block, CHIME_ECHO_DRAIN_MS);
            if (overlayTypedInterrupt || overlayReplyInProgress) {
                return;
            }
            suppressMicUntilMs = 0L;

            logI("Opening silent follow-up window turn=" + (turn + 1) + "/" + MAX_FOLLOWUP_TURNS);
            CapturedCommand captured = captureCommandClip(
                    recorder,
                    block,
                    frameBuf,
                    currentFloor,
                    FOLLOWUP_START_WAIT_BLOCKS,
                    FOLLOWUP_SILENCE_BLOCKS);
            if (stopRequested || activeInAppSession != null || shouldYieldMicrophoneNow()) return;
            if (overlayDismissSeq.get() != loopDismissSeq || overlayTypedInterrupt || overlayReplyInProgress) {
                overlayTypedInterrupt = false;
                return;
            }
            if (captured == null) {
                logI("Silent follow-up window expired; returning to standby");
                break;
            }
            currentFloor = captured.noiseFloor;

            byte[] normalized = HeySovraAudioUtils.normalizeQuietPcm16(captured.pcmBytes);
            String b64 = Base64.encodeToString(normalized, Base64.NO_WRAP);
            if (b64.length() > HeySovraHostRpc.MAX_PCM_BASE64_LENGTH) {
                setStatus(HeySovraPrefs.STATUS_ERROR, "Komut kaydı çok uzun");
                endedWithErrorState = true;
                break;
            }

            logI(String.format(
                    java.util.Locale.US,
                    "Follow-up clip captured turn=%d bytes=%d blocks=%d peakRms=%.1f",
                    turn + 1, captured.pcmBytes.length, captured.recordedBlocks, captured.peakRms));
            if (activeOverlaySession && overlayController != null) {
                overlayController.setPhase(HeySovraOverlayState.Phase.THINKING, "");
            }
            setStatus(HeySovraPrefs.STATUS_THINKING, "");
            List<HeySovraContextCapture.Attachment> followupAttachments =
                    (activeOverlaySession && overlayController != null)
                            ? overlayController.takePendingAttachments()
                            : Collections.emptyList();
            HeySovraHostRpc.VoiceClipResponse response = hostRpc.processVoiceClip(
                    b64, SAMPLE_RATE, "command", "wake-mobile", true, followupAttachments);

            logI("Follow-up RPC result turn=" + (turn + 1)
                    + " ok=" + response.ok
                    + " offline=" + response.offline
                    + " unsupported=" + response.unsupported
                    + " transcript=" + clip(response.transcript, 64)
                    + " replyLen=" + response.reply.length());

            if (stopRequested
                    || activeInAppSession != null
                    || overlayDismissSeq.get() != loopDismissSeq
                    || overlayTypedInterrupt
                    || overlayReplyInProgress) {
                return;
            }
            if (response.unsupported) {
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.ERROR, response.error);
                    overlayController.scheduleAutoDismiss(3_000L);
                    activeOverlaySession = false;
                }
                setStatus(HeySovraPrefs.STATUS_UNSUPPORTED, response.error);
                endedWithErrorState = true;
                break;
            }
            if (response.offline) {
                String localTranscript = HeySovraLocalWakeGate.transcribeClipOnDevice(
                        this, main, normalized, SAMPLE_RATE);
                if (!localTranscript.isEmpty()
                        && tryHandleOfflineFallback(localTranscript, loopDismissSeq)) {
                    break;
                }
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.ERROR, response.error);
                    overlayController.scheduleAutoDismiss(3_000L);
                    activeOverlaySession = false;
                }
                setStatus(HeySovraPrefs.STATUS_OFFLINE, response.error);
                endedWithErrorState = true;
                break;
            }
            if (!response.ok) {
                if (activeOverlaySession && overlayController != null) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.ERROR, response.error);
                    overlayController.scheduleAutoDismiss(3_000L);
                    activeOverlaySession = false;
                }
                setStatus(HeySovraPrefs.STATUS_ERROR, response.error);
                endedWithErrorState = true;
                break;
            }

            if (isBareWakeTranscript(response.transcript)) {
                logI("Bare wake word in follow-up window; switching to fresh command listen");
                restoreOverlayAttachmentsIfAlive(followupAttachments, loopDismissSeq);
                runManualOrFollowupCommand(recorder, block, frameBuf, currentFloor, true);
                return;
            }

            if (!response.transcript.isEmpty()) {
                prefs.setLastTranscript(response.transcript);
            }
            if (!response.reply.isEmpty() || !response.audioBase64.isEmpty()) {
                String effectiveCmd = !response.commandText.isEmpty() ? response.commandText : response.transcript;
                boolean effectiveAutoRelisten = response.autoRelisten || streamingReplyAutoRelisten;
                boolean endNow = !shouldAutoRelisten(
                        prefs.isEnabled(), response.sessionEnded, effectiveAutoRelisten, effectiveCmd);
                oneShotRelistenPending = effectiveAutoRelisten && !prefs.isEnabled() && !endNow;
                deliverReply(response, endNow, response.sessionEnded || endNow, loopDismissSeq);
                if (endNow || bargeInInterrupted) {
                    logI("Conversation ended by user command or barge-in; exiting follow-up loop");
                    break;
                }
            } else {
                break;
            }
        }

        if (!endedWithErrorState
                && !stopRequested
                && activeInAppSession == null
                && activeOverlaySession
                && overlayController != null
                && overlayDismissSeq.get() == loopDismissSeq
                && !overlayTypedInterrupt
                && !overlayReplyInProgress) {
            overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
            if (!overlayController.isUserComposingText()) {
                overlayController.scheduleAutoDismiss(3_200L);
                activeOverlaySession = false;
            }
        }

        if (!endedWithErrorState
                && !stopRequested
                && activeInAppSession == null
                && !overlayReplyInProgress
                && prefs.isEnabled()) {
            setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
        }
    }

    private void deliverReply(
            HeySovraHostRpc.VoiceClipResponse response,
            boolean resetToStandby,
            boolean sessionEnded,
            int expectedDismissSeq) {
        deliverReply(response, resetToStandby, sessionEnded, expectedDismissSeq, false);
    }

    private void deliverReply(
            HeySovraHostRpc.VoiceClipResponse response,
            boolean resetToStandby,
            boolean sessionEnded,
            int expectedDismissSeq,
            boolean keepOverlayForOneShot) {
        ensureWakeLockHeld();
        final int deliverGen = localTurnGen.get();
        if (!response.transcript.isEmpty()) prefs.setLastTranscript(response.transcript);
        if (!response.reply.isEmpty()) prefs.setLastReply(response.reply);
        prefs.setLastError("");
        prefs.setLastConversation(response.hostId, response.conversationId);

        boolean willSpeakNatively = shouldSpeakNow()
                && !response.remoteMode
                && (!response.audioBase64.isEmpty() || !response.reply.isEmpty());
        lastReplyRemoteMode = response.remoteMode;
        if (response.remoteMode && speaker != null) {
            // TV kumanda turu: sesli okuma yok, kısa titreşimle onay.
            speaker.vibrateTick();
        }

        HeySovraPhoneActions.ActionResult clientActionResult = null;
        if (response.clientAction != null && claimClientActionExecution(response.replyMessageId)) {
            clientActionResult = HeySovraPhoneActions.execute(this, response.clientAction);
            logI("Executed native clientAction=" + response.clientAction.type
                    + " ok=" + clientActionResult.ok + " msg=" + clientActionResult.message);
        }

        String effectiveReplyText = response.reply;
        if (clientActionResult != null && !clientActionResult.message.isEmpty()) {
            if (effectiveReplyText.isEmpty()
                    || HeySovraPhoneActions.ACTION_READ_NOTIFICATIONS.equals(response.clientAction.type)
                    || !clientActionResult.ok) {
                effectiveReplyText = effectiveReplyText.isEmpty()
                        ? clientActionResult.message
                        : effectiveReplyText + "\n" + clientActionResult.message;
            }
        }
        if (!effectiveReplyText.isEmpty()) {
            prefs.setLastReply(effectiveReplyText);
        }

        postReplyNotification(response.transcript, effectiveReplyText, response.hostId, response.conversationId);
        emitBridgeEvent(
                "reply",
                response.transcript,
                effectiveReplyText,
                response.conversationId,
                sessionEnded,
                response.replyMessageId,
                willSpeakNatively,
                response.clientAction,
                clientActionResult);

        boolean hasPendingApprovals = response.pendingConfirmation != null
                || !response.pendingPermissions.isEmpty();

        boolean allowOverlay = expectedDismissSeq == overlayDismissSeq.get()
                && overlayController != null
                && (activeOverlaySession || shouldShowOverlayNow());
        if (allowOverlay) {
            activeOverlaySession = true;
            overlayController.setActiveHostName(activeHostName);
            if (!overlayController.isShowingOrPending()) {
                overlayController.showListeningSession(false);
            }
            overlayController.cancelScheduledAutoDismiss();
            String userText = !response.commandText.isEmpty() ? response.commandText : response.transcript;
            if (!userText.isEmpty()) {
                overlayController.appendUserMessage(userText);
            }
            overlayController.appendAssistantReply(
                    effectiveReplyText,
                    response.hostId,
                    response.conversationId,
                    response.dispatchedProjectName,
                    response.dispatchedTaskTitle);
            overlayController.setApprovalState(
                    response.pendingConfirmation, response.pendingPermissions);
            overlayController.setPhase(HeySovraOverlayState.Phase.SPEAKING, "");
        }

        if (willSpeakNatively
                || (!response.remoteMode
                        && shouldSpeakNow()
                        && !effectiveReplyText.isEmpty()
                        && response.reply.isEmpty())) {
            String turnKey = !response.replyMessageId.isEmpty() ? response.replyMessageId : activeStreamingTurnKey;
            if (speaker != null && !turnKey.isEmpty() && speaker.hasActiveStreamFor(turnKey)) {
                ensureWakeLockHeld();
                setStatus(HeySovraPrefs.STATUS_SPEAKING, "");
                suppressMicUntilMs = System.currentTimeMillis() + 65_000L;
                try {
                    speaker.awaitActiveTurnBlocking(60_000L);
                } finally {
                    suppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
                }
            } else {
                speakBlocking(response.audioBase64, response.audioMimeType, effectiveReplyText);
            }
        }

        if (localTurnGen.get() != deliverGen) {
            // Konuşurken "Hey Sovra" ile söz kesildi: paneli yeni dinleme turuna bırak.
            return;
        }
        if (allowOverlay && expectedDismissSeq == overlayDismissSeq.get()) {
            if (sessionEnded && !hasPendingApprovals) {
                activeOverlaySession = false;
                overlayController.scheduleAutoDismiss(450L);
            } else if (resetToStandby) {
                overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
                if (!overlayController.isUserComposingText() && !overlayController.hasPendingApprovals()) {
                    long dismissDelay = keepOverlayForOneShot ? ONE_SHOT_OVERLAY_KEEPALIVE_MS : 3_200L;
                    overlayController.scheduleAutoDismiss(dismissDelay);
                    if (!keepOverlayForOneShot) {
                        activeOverlaySession = false;
                    }
                }
            }
        }

        if (resetToStandby && !stopRequested && prefs.isEnabled()) {
            setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
        }
    }

    private boolean shouldShowOverlayNow() {
        return overlayController != null
                && HeySovraOverlayState.shouldShowSystemOverlay(
                        overlayController.canDrawOverlays(),
                        isScreenInteractive(),
                        isAppForeground(),
                        isDeviceLocked());
    }

    private void handleOverlayTypedText(
            String text, List<HeySovraContextCapture.Attachment> attachments) {
        String clean = text == null ? "" : text.trim();
        boolean hasAttachments = attachments != null && !attachments.isEmpty();
        if ((clean.isEmpty() && !hasAttachments)
                || stopRequested
                || hostRpc == null
                || overlayController == null) {
            return;
        }
        ensureWakeLockHeld();
        overlayTypedInterrupt = true;
        overlayReplyInProgress = true;
        int opDismissSeq = overlayDismissSeq.get();
        activeOverlaySession = true;
        overlayController.cancelScheduledAutoDismiss();
        if (speaker != null) speaker.stopCurrent();
        overlayController.appendUserMessage(clean);
        overlayController.setPhase(HeySovraOverlayState.Phase.THINKING, "");
        setStatus(HeySovraPrefs.STATUS_THINKING, "");

        overlayRpcExecutor.execute(() -> {
            try {
                bargeInInterrupted = false;
                streamingReplyAutoRelisten = false;
                if (!desktopConnected && tryHandleOfflineFallback(clean, opDismissSeq)) {
                    return;
                }
                HeySovraHostRpc.VoiceClipResponse response =
                        hostRpc.sendMessage(clean, "wake-mobile", true, attachments);
                if (stopRequested || opDismissSeq != overlayDismissSeq.get()) {
                    return;
                }
                if (response.offline && tryHandleOfflineFallback(clean, opDismissSeq)) {
                    return;
                }
                if (response.unsupported || response.offline || !response.ok) {
                    String msg = !response.error.isEmpty()
                            ? response.error
                            : (response.offline ? "Masaüstü çevrimdışı" : "Yanıt alınamadı");
                    overlayController.setPhase(HeySovraOverlayState.Phase.ERROR, msg);
                    setStatus(response.offline ? HeySovraPrefs.STATUS_OFFLINE : HeySovraPrefs.STATUS_ERROR, msg);
                    return;
                }
                boolean endNow = response.sessionEnded || WakeWordMatcher.isCloseCommand(clean);
                boolean effectiveAutoRelisten = response.autoRelisten || streamingReplyAutoRelisten;
                deliverReply(response, endNow, endNow, opDismissSeq);
                if (!endNow && effectiveAutoRelisten && !bargeInInterrupted && !stopRequested) {
                    manualListenRequested = true;
                } else if (!endNow && activeOverlaySession && overlayController.isShowingOrPending()) {
                    overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
                }
            } finally {
                overlayReplyInProgress = false;
                overlayTypedInterrupt = false;
            }
        });
    }

    /**
     * Hem Mac hem Huawei çevrimdışıyken yerel telefon komutlarını ve Atlas not kuyruğunu çalıştırır.
     * İşlendiyse `true` döner (hata/çevrimdışı uyarısı gösterilmez).
     */
    private boolean tryHandleOfflineFallback(String rawText, int expectedDismissSeq) {
        HeySovraOfflineFallback.ExecutionResult res =
                HeySovraOfflineFallback.execute(this, prefs, rawText);
        if (!res.handled) return false;

        logI("Executed offline fallback queuedAtlasNote=" + res.queuedAtlasNote
                + " ok=" + res.ok + " reply=" + clip(res.replyText, 64));
        String cleanUser = rawText == null ? "" : rawText.trim();
        if (!cleanUser.isEmpty()) prefs.setLastTranscript(cleanUser);
        if (!res.replyText.isEmpty()) prefs.setLastReply(res.replyText);
        prefs.setLastError("");

        boolean willSpeak = shouldSpeakNow() && !res.replyText.isEmpty();
        emitBridgeEvent(
                "reply",
                cleanUser,
                res.replyText,
                "",
                false,
                "",
                willSpeak,
                res.clientAction,
                null);

        boolean allowOverlay = expectedDismissSeq == overlayDismissSeq.get()
                && overlayController != null
                && (activeOverlaySession || shouldShowOverlayNow());
        if (allowOverlay) {
            activeOverlaySession = true;
            overlayController.setActiveHostName("Çevrimdışı · Yerel");
            if (!overlayController.isShowingOrPending()) {
                overlayController.showListeningSession(false);
            }
            overlayController.cancelScheduledAutoDismiss();
            if (!cleanUser.isEmpty()) {
                overlayController.appendUserMessage(cleanUser);
            }
            overlayController.appendAssistantReply(res.replyText, "", "", "", "");
            overlayController.setPhase(HeySovraOverlayState.Phase.SPEAKING, "");
        }

        if (willSpeak) {
            speakBlocking("", "audio/wav", res.replyText);
        }

        if (allowOverlay && expectedDismissSeq == overlayDismissSeq.get()) {
            overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
            if (!overlayController.isUserComposingText()) {
                overlayController.scheduleAutoDismiss(3_200L);
                activeOverlaySession = false;
            }
        }
        if (!stopRequested && prefs.isEnabled()) {
            setStatus(HeySovraPrefs.STATUS_OFFLINE, "");
        }
        return true;
    }

    /** Mac veya Huawei tekrar bağlandığında çevrimdışı kuyruktaki Atlas notlarını otomatik gönderir. */
    private void flushPendingOfflineAtlasNotesAsync() {
        if (stopRequested || prefs == null || hostRpc == null) return;
        if (prefs.getPendingOfflineNoteCount() <= 0) return;
        if (!flushingOfflineNotes.compareAndSet(false, true)) return;
        try {
            overlayRpcExecutor.execute(() -> {
                try {
                    List<HeySovraPrefs.OfflineAtlasNote> pending = prefs.loadPendingOfflineAtlasNotes();
                    int sentCount = 0;
                    for (HeySovraPrefs.OfflineAtlasNote note : pending) {
                        if (stopRequested || !desktopConnected || !hostRpc.isConnected()) {
                            break;
                        }
                        HeySovraHostRpc.VoiceClipResponse res = hostRpc.sendMessage(
                                "Atlas'a not al: " + note.text, "wake-mobile", false);
                        if (res.ok) {
                            prefs.removePendingOfflineAtlasNote(note.id);
                            sentCount++;
                        } else if (res.offline) {
                            break;
                        }
                    }
                    if (sentCount > 0) {
                        logI("Flushed " + sentCount + " queued offline Atlas note(s) on reconnect");
                        emitBridgeEvent(
                                "status",
                                prefs.getLastTranscript(),
                                prefs.getLastReply(),
                                prefs.getLastConversationId(),
                                false,
                                "",
                                false);
                    }
                } finally {
                    flushingOfflineNotes.set(false);
                }
            });
        } catch (RuntimeException rejected) {
            flushingOfflineNotes.set(false);
        }
    }

    /** Wave 3 akışlı (chunked) TTS ses parçalarını sıralı oynatıcı kuyruğuna ekler. */
    private void handleStreamingAudioChunk(HeySovraHostRpc.AudioChunkEvent chunk) {
        if (chunk == null || stopRequested || !running || activeInAppSession != null) return;
        if (chunk.autoRelisten) {
            streamingReplyAutoRelisten = true;
        }
        // Uygulama ön planda ve kayan yerel panel açık değilse WebView akışlı parçaları çalar (çift sesi önle).
        boolean handleNatively = activeOverlaySession
                || isDeviceLocked()
                || !isScreenInteractive()
                || !isAppForeground();
        if (!handleNatively || !shouldSpeakNow() || speaker == null) {
            return;
        }

        String turnKey = chunk.effectiveTurnKey();
        activeStreamingTurnKey = turnKey;
        ensureWakeLockHeld();
        setStatus(HeySovraPrefs.STATUS_SPEAKING, "");
        if (activeOverlaySession && overlayController != null) {
            overlayController.setPhase(HeySovraOverlayState.Phase.SPEAKING, "");
        }
        suppressMicUntilMs = System.currentTimeMillis() + 65_000L;

        HeySovraSpeaker.QueuedChunk queued = new HeySovraSpeaker.QueuedChunk(
                turnKey,
                chunk.chunkIndex,
                chunk.chunkCount,
                chunk.isFinalChunk,
                chunk.autoRelisten,
                chunk.audioBase64,
                chunk.audioMimeType,
                chunk.text);
        speaker.enqueueChunk(queued, (completedTurn, autoRelisten, wasStopped) -> {
            if (turnKey.equals(activeStreamingTurnKey)) {
                activeStreamingTurnKey = "";
            }
            suppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
            if (!wasStopped && autoRelisten && !stopRequested && activeOverlaySession) {
                streamingReplyAutoRelisten = true;
            }
        });
    }

    private void restoreOverlayAttachmentsIfAlive(
            List<HeySovraContextCapture.Attachment> attachments, int expectedDismissSeq) {
        if (attachments == null || attachments.isEmpty() || overlayController == null) return;
        if (stopRequested || overlayDismissSeq.get() != expectedDismissSeq) return;
        for (HeySovraContextCapture.Attachment att : attachments) {
            if (att != null) {
                overlayController.addAttachment(att);
            }
        }
    }

    private void handleOverlayScreenCapture() {
        if (stopRequested || overlayController == null) return;
        activeOverlaySession = true;
        overlayController.hideForScreenshotAndRun(150L, () -> overlayRpcExecutor.execute(() -> {
            HeySovraContextCapture.CaptureResult captured = HeySovraContextCapture.captureScreen(this);
            overlayController.restoreAfterScreenshot();
            if (captured.ok && captured.attachment != null) {
                overlayController.addAttachment(captured.attachment);
            } else {
                overlayController.showTransientNotice(
                        captured.error.isEmpty() ? "Ekran görüntüsü alınamadı." : captured.error);
            }
        }));
    }

    private void handleOverlayClipboardRead() {
        if (stopRequested || overlayController == null) return;
        activeOverlaySession = true;
        HeySovraContextCapture.CaptureResult result = HeySovraContextCapture.readClipboard(this);
        if (result.ok && result.attachment != null) {
            overlayController.addAttachment(result.attachment);
        } else {
            overlayController.showTransientNotice(
                    result.error.isEmpty() ? "Panoda metin bulunamadı." : result.error);
        }
    }

    private void handleOverlayResolveConfirmation(String id, boolean approved) {
        if (stopRequested || hostRpc == null || overlayController == null) return;
        ensureWakeLockHeld();
        int opDismissSeq = overlayDismissSeq.get();
        overlayController.setPhase(HeySovraOverlayState.Phase.THINKING, "");
        overlayRpcExecutor.execute(() -> {
            HeySovraHostRpc.VoiceClipResponse res = hostRpc.resolveConfirmation(id, approved);
            if (stopRequested || opDismissSeq != overlayDismissSeq.get()) return;
            if (!res.ok) {
                overlayController.setPhase(
                        HeySovraOverlayState.Phase.ERROR,
                        res.error.isEmpty() ? "Onay gönderilemedi." : res.error);
                return;
            }
            overlayController.setApprovalState(res.pendingConfirmation, res.pendingPermissions);
            if (!res.reply.isEmpty()) {
                overlayController.appendAssistantReply(res.reply, res.hostId, res.conversationId, "", "");
            }
            if (approved && res.clientAction != null) {
                executeAndReportClientAction(res.replyMessageId, res.clientAction);
            }
            overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
        });
    }

    private void handleOverlayResolvePermission(String requestId, String conversationId, boolean approved) {
        if (stopRequested || hostRpc == null || overlayController == null) return;
        ensureWakeLockHeld();
        int opDismissSeq = overlayDismissSeq.get();
        overlayController.setPhase(HeySovraOverlayState.Phase.THINKING, "");
        overlayRpcExecutor.execute(() -> {
            HeySovraHostRpc.VoiceClipResponse res =
                    hostRpc.resolveAgentPermission(requestId, conversationId, approved);
            if (stopRequested || opDismissSeq != overlayDismissSeq.get()) return;
            if (!res.ok) {
                overlayController.setPhase(
                        HeySovraOverlayState.Phase.ERROR,
                        res.error.isEmpty() ? "İzin yanıtı gönderilemedi." : res.error);
                return;
            }
            overlayController.setApprovalState(res.pendingConfirmation, res.pendingPermissions);
            if (!res.reply.isEmpty()) {
                overlayController.appendAssistantReply(res.reply, res.hostId, res.conversationId, "", "");
            }
            overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
        });
    }

    private void executeAndReportClientAction(String messageId, HeySovraPhoneActions.ClientAction action) {
        if (action == null) return;
        if (!claimClientActionExecution(messageId)) {
            logI("Skipped duplicate clientAction=" + action.type + " messageId=" + messageId);
            return;
        }
        HeySovraPhoneActions.ActionResult result = HeySovraPhoneActions.execute(this, action);
        logI("Event clientAction=" + action.type + " ok=" + result.ok + " msg=" + result.message);
        emitBridgeEvent(
                "client-action",
                "",
                result.message,
                "",
                false,
                messageId == null ? "" : messageId,
                false,
                action,
                result);
    }

    private void openConversationFromOverlay(String hostId, String conversationId) {
        overlayDismissSeq.incrementAndGet();
        activeOverlaySession = false;
        if (overlayController != null) {
            overlayController.dismissImmediate();
        }
        Intent openIntent = new Intent(this, MainActivity.class)
                .setAction(ACTION_OPEN_HEY_SOVRA)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (conversationId != null && !conversationId.isEmpty()) {
            openIntent.putExtra(EXTRA_CONVERSATION_ID, conversationId);
        }
        if (hostId != null && !hostId.isEmpty()) {
            openIntent.putExtra(EXTRA_HOST_ID, hostId);
        }
        boolean started = false;
        try {
            startActivity(openIntent);
            started = true;
        } catch (RuntimeException error) {
            logW("openConversationFromOverlay startActivity blocked: " + error.getClass().getSimpleName());
        }
        if (!started) {
            postOpenConversationFallbackNotification(hostId, conversationId);
        } else if (main != null) {
            // HyperOS / Android 10+ arka plandan aktivite başlatmayı sessizce engellediyse
            // 600 ms sonra uygulama öne gelmediyse dokunarak açma bildirimi düş.
            main.postDelayed(() -> {
                if (!AgentNotifyBridge.isAppVisible()) {
                    postOpenConversationFallbackNotification(hostId, conversationId);
                }
            }, 600L);
        }
    }

    private void postOpenConversationFallbackNotification(String hostId, String conversationId) {
        if (Build.VERSION.SDK_INT >= 33
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) return;
        ensureChannels(this);

        Intent openIntent = new Intent(this, MainActivity.class)
                .setAction(ACTION_OPEN_HEY_SOVRA)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (conversationId != null && !conversationId.isEmpty()) {
            openIntent.putExtra(EXTRA_CONVERSATION_ID, conversationId);
        }
        if (hostId != null && !hostId.isEmpty()) {
            openIntent.putExtra(EXTRA_HOST_ID, hostId);
        }
        PendingIntent pending = PendingIntent.getActivity(
                this,
                OPEN_FALLBACK_NOTIFICATION_ID,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification notification = new NotificationCompat.Builder(this, CHANNEL_REPLY)
                .setSmallIcon(R.drawable.ic_stat_agent)
                .setContentTitle("Sovra'da Aç")
                .setContentText("Başlatılan görevi açmak için dokun")
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(pending)
                .build();
        try {
            NotificationManagerCompat.from(this).notify(OPEN_FALLBACK_NOTIFICATION_ID, notification);
        } catch (SecurityException ignored) {
        }
    }

    private boolean shouldSpeakNow() {
        if (prefs.isSpeakWhenLocked()) return true;
        return !isDeviceLocked();
    }

    private boolean isScreenInteractive() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            return pm != null && pm.isInteractive();
        } catch (Throwable ignored) {
            return false;
        }
    }

    private boolean isDeviceLocked() {
        try {
            KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            return km != null && km.isKeyguardLocked();
        } catch (Throwable ignored) {
            return false;
        }
    }

    private boolean isAppForeground() {
        return AgentNotifyBridge.isAppVisible();
    }

    private PowerManager.WakeLock acquireTemporaryAnnouncementWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm == null) return null;
            PowerManager.WakeLock lock =
                    pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Sovra:HeySovraAnnouncementLock");
            lock.setReferenceCounted(false);
            lock.acquire(65_000L);
            return lock;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void handleAnnouncementAudio(
            String messageId, String audioBase64, String audioMimeType, String text) {
        if (stopRequested || !running || activeInAppSession != null) return;
        String cleanAudio = audioBase64 == null ? "" : audioBase64.trim();
        String cleanText = text == null ? "" : text.trim();
        if (cleanAudio.isEmpty() && cleanText.isEmpty()) return;

        synchronized (recentAnnouncementIds) {
            if (!recordAnnouncementIdIfNew(recentAnnouncementIds, messageId, MAX_RECENT_ANNOUNCEMENT_IDS)) {
                logI("Skipping duplicate announcement messageId=" + messageId);
                return;
            }
        }

        SovraWearCompanion.forwardAnnouncementToWatchAsync(this, messageId, cleanAudio, audioMimeType, cleanText);

        // Ekran açık, kilit kapalı ve uygulama ön plandaysa WebView anonsu çalacağı için çift sesi önle.
        if (isScreenInteractive() && !isDeviceLocked() && isAppForeground()) {
            logI("Skipping native announcement audio while app is interactive in foreground");
            return;
        }

        // Kilitli ekranda sesli yanıt tercihi kapalıysa anonsu da seslendirme.
        if (!shouldSpeakNow()) {
            logI("Skipping native announcement audio because device is locked and speakWhenLocked=false");
            return;
        }

        if (speaker == null) return;

        PowerManager.WakeLock announceLock = acquireTemporaryAnnouncementWakeLock();
        String previousState = liveState;
        try {
            if (!cleanText.isEmpty() && prefs != null) {
                prefs.setLastReply(cleanText);
            }
            emitBridgeEvent("announcement-played", "", cleanText, "", false, messageId, true);
            setStatus(HeySovraPrefs.STATUS_SPEAKING, "");
            suppressMicUntilMs = System.currentTimeMillis() + 65_000L;
            speaker.speakBlocking(cleanAudio, audioMimeType, cleanText);
        } finally {
            suppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
            if (!stopRequested && running && HeySovraPrefs.STATUS_SPEAKING.equals(liveState)) {
                String restored = HeySovraPrefs.STATUS_WAKE.equals(previousState)
                        || HeySovraPrefs.STATUS_THINKING.equals(previousState)
                        ? previousState
                        : (desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE);
                setStatus(restored, "");
            }
            if (announceLock != null) {
                try {
                    if (announceLock.isHeld()) {
                        announceLock.release();
                    }
                } catch (Throwable ignored) {
                }
            }
        }
    }

    private void speakIfAllowed(String audioBase64, String fallbackText) {
        if (shouldSpeakNow()) {
            speakBlocking(audioBase64, "audio/wav", fallbackText);
        }
    }

    private void speakBlocking(String audioBase64, String audioMimeType, String fallbackText) {
        if (speaker == null) return;
        ensureWakeLockHeld();
        setStatus(HeySovraPrefs.STATUS_SPEAKING, "");
        suppressMicUntilMs = System.currentTimeMillis() + 65_000L;
        try {
            speaker.speakBlocking(audioBase64, audioMimeType, fallbackText);
        } finally {
            suppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
        }
    }

    private void drainRecorder(AudioRecord recorder, short[] block, long durationMs) {
        long end = System.currentTimeMillis() + durationMs;
        while (!stopRequested
                && activeInAppSession == null
                && !overlayTypedInterrupt
                && !overlayReplyInProgress
                && !shouldYieldMicrophoneNow()
                && System.currentTimeMillis() < end) {
            int r = recorder.read(block, 0, block.length);
            if (r <= 0) break;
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

    private void setStatus(String status, String error) {
        liveState = status;
        prefs.setLastStatus(status);
        if (error != null) prefs.setLastError(error);
        updateOngoingNotification(describeStatusText(status, error));
        emitBridgeEvent(
                "status",
                prefs.getLastTranscript(),
                prefs.getLastReply(),
                prefs.getLastConversationId(),
                false,
                "",
                false);
    }

    private static String describeStatusText(String status, String error) {
        if (HeySovraPrefs.STATUS_WAKE.equals(status)) return "Uyandı · Dinliyor…";
        if (HeySovraPrefs.STATUS_THINKING.equals(status)) return "Düşünüyor…";
        if (HeySovraPrefs.STATUS_SPEAKING.equals(status)) return "Yanıtlıyor…";
        if (HeySovraPrefs.STATUS_UNSUPPORTED.equals(status)) {
            return (error != null && !error.isEmpty()) ? error : "Masaüstü uygulamasını güncelle";
        }
        if (HeySovraPrefs.STATUS_OFFLINE.equals(status)) {
            return (error != null && !error.isEmpty()) ? error : "Masaüstüne bağlanılıyor…";
        }
        if (HeySovraPrefs.STATUS_ERROR.equals(status)) {
            return (error != null && !error.isEmpty()) ? error : "Bir sorun oluştu";
        }
        return "Ekran kapalıyken hazır";
    }

    private Notification buildOngoingNotification(String text) {
        Intent openIntent = new Intent(this, MainActivity.class)
                .setAction(ACTION_OPEN_HEY_SOVRA)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openPending = PendingIntent.getActivity(
                this, ONGOING_NOTIFICATION_ID, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent stopIntent = new Intent(this, HeySovraWakeService.class).setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(
                this, ONGOING_NOTIFICATION_ID + 1, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        return new NotificationCompat.Builder(this, CHANNEL_SERVICE)
                .setSmallIcon(R.drawable.ic_stat_agent)
                .setContentTitle("Hey Sovra dinliyor")
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setShowWhen(false)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setContentIntent(openPending)
                .addAction(0, "Durdur", stopPending)
                .build();
    }

    private void updateOngoingNotification(String text) {
        if (!inForeground || text == null || text.equals(lastNotificationText)) return;
        lastNotificationText = text;
        main.post(() -> {
            if (!inForeground) return;
            try {
                NotificationManagerCompat.from(this)
                        .notify(ONGOING_NOTIFICATION_ID, buildOngoingNotification(text));
            } catch (SecurityException ignored) {
            }
        });
    }

    private void postReplyNotification(String transcript, String reply, String hostId, String conversationId) {
        if (Build.VERSION.SDK_INT >= 33
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) return;
        String body = (reply != null && !reply.isEmpty()) ? reply : "Yanıt hazır";
        String title = (transcript != null && !transcript.isEmpty()) ? "Hey Sovra · " + clip(transcript, 42) : "Hey Sovra";

        Intent openIntent = new Intent(this, MainActivity.class)
                .setAction(ACTION_OPEN_HEY_SOVRA)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (conversationId != null && !conversationId.isEmpty()) {
            openIntent.putExtra(EXTRA_CONVERSATION_ID, conversationId);
        }
        if (hostId != null && !hostId.isEmpty()) {
            openIntent.putExtra(EXTRA_HOST_ID, hostId);
        }
        PendingIntent pending = PendingIntent.getActivity(
                this, REPLY_NOTIFICATION_ID, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification notification = new NotificationCompat.Builder(this, CHANNEL_REPLY)
                .setSmallIcon(R.drawable.ic_stat_agent)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setContentIntent(pending)
                .build();
        try {
            NotificationManagerCompat.from(this).notify(REPLY_NOTIFICATION_ID, notification);
        } catch (SecurityException ignored) {
        }
    }

    private void emitBridgeEvent(
            String type,
            String transcript,
            String reply,
            String conversationId,
            boolean sessionEnded,
            String messageId,
            boolean spokenByNative) {
        emitBridgeEvent(
                type, transcript, reply, conversationId, sessionEnded, messageId, spokenByNative, null, null);
    }

    private void emitBridgeEvent(
            String type,
            String transcript,
            String reply,
            String conversationId,
            boolean sessionEnded,
            String messageId,
            boolean spokenByNative,
            HeySovraPhoneActions.ClientAction clientAction,
            HeySovraPhoneActions.ActionResult clientActionResult) {
        try {
            JSONObject detail = new JSONObject()
                    .put("type", type)
                    .put("state", liveState)
                    .put("running", running)
                    .put("enabled", prefs != null && prefs.isEnabled())
                    .put("lastTranscript", transcript == null ? "" : transcript)
                    .put("lastReply", reply == null ? "" : reply)
                    .put("lastError", prefs != null ? prefs.getLastError() : "")
                    .put("conversationId", conversationId == null ? "" : conversationId)
                    .put("hostId", activeHostId)
                    .put("hostName", activeHostName)
                    .put("sessionEnded", sessionEnded)
                    .put("deviceLocked", isDeviceLocked())
                    .put("spokenByNative", spokenByNative);
            if (messageId != null && !messageId.isEmpty()) {
                detail.put("messageId", messageId);
            }
            if (clientAction != null) {
                detail.put("clientAction", clientAction.toJson());
            }
            if (clientActionResult != null) {
                detail.put("clientActionResult", clientActionResult.toJson());
            }
            HeySovraBridge.dispatchEvent(detail);
        } catch (Throwable ignored) {
        }
    }

    private synchronized void ensureWakeLockHeld() {
        if (!stopRequested && (wakeLock == null || !wakeLock.isHeld())) {
            acquireWakeLock();
        }
    }

    private synchronized void acquireWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) return;
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Sovra:HeySovraWakeLock");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
        } catch (Throwable ignored) {
        }
    }

    private synchronized void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Throwable ignored) {
        }
        wakeLock = null;
    }

    private void registerAudioDeviceCallback() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            audioDeviceCallback = new AudioDeviceCallback() {
                @Override
                public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) {
                    if (containsExternalHeadsetMic(addedDevices)) {
                        audioDeviceChanged = true;
                    }
                }

                @Override
                public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) {
                    if (containsExternalHeadsetMic(removedDevices)) {
                        audioDeviceChanged = true;
                    }
                }
            };
            am.registerAudioDeviceCallback(audioDeviceCallback, main);
        } catch (Throwable ignored) {
            audioDeviceCallback = null;
        }
    }

    private static boolean containsExternalHeadsetMic(AudioDeviceInfo[] devices) {
        if (devices == null) return false;
        for (AudioDeviceInfo dev : devices) {
            if (HeySovraAudioUtils.isExternalHeadsetMic(dev)) return true;
        }
        return false;
    }

    private void unregisterAudioDeviceCallback() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || audioDeviceCallback == null) return;
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                am.unregisterAudioDeviceCallback(audioDeviceCallback);
            }
        } catch (Throwable ignored) {
        }
        audioDeviceCallback = null;
    }

    private synchronized void syncHeadsetMediaSession() {
        boolean wantHeadset = prefs != null && prefs.isHeadsetTriggerEnabled() && !stopRequested;
        if (!wantHeadset) {
            releaseHeadsetMediaSession();
            return;
        }
        if (headsetMediaSession != null) return;
        try {
            MediaSession session = new MediaSession(this, "SovraHeySovraHeadset");
            session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS);
            session.setPlaybackState(new PlaybackState.Builder()
                    .setState(PlaybackState.STATE_NONE, 0L, 0f)
                    .build());
            session.setCallback(new MediaSession.Callback() {
                @Override
                public boolean onMediaButtonEvent(Intent mediaButtonIntent) {
                    if (mediaButtonIntent == null) return false;
                    KeyEvent keyEvent = Build.VERSION.SDK_INT >= 33
                            ? mediaButtonIntent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent.class)
                            : mediaButtonIntent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                    if (keyEvent == null) return false;
                    boolean enabled = prefs != null && prefs.isHeadsetTriggerEnabled();
                    if (shouldTriggerFromMediaKey(keyEvent.getKeyCode(), keyEvent.getAction(), enabled)) {
                        logI("Triggered Hey Sovra listen from headset KEYCODE_VOICE_ASSIST");
                        cancelPendingOneShotShutdown();
                        manualListenRequested = true;
                        return true;
                    }
                    // Normal müzik oynat/duraklat/ileri/geri tuşlarını ASLA çalma!
                    return false;
                }
            }, main);
            session.setActive(true);
            headsetMediaSession = session;
        } catch (Throwable error) {
            logW("Failed to initialize headset MediaSession: " + error.getClass().getSimpleName());
            releaseHeadsetMediaSession();
        }
    }

    private synchronized void releaseHeadsetMediaSession() {
        MediaSession session = headsetMediaSession;
        headsetMediaSession = null;
        if (session == null) return;
        try {
            session.setActive(false);
            session.release();
        } catch (Throwable ignored) {
        }
    }

    private void registerNetworkCallback() {
        ConnectivityManager manager = getSystemService(ConnectivityManager.class);
        if (manager == null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                if (hostRpc != null) hostRpc.wakeUp();
            }
        };
        try {
            manager.registerDefaultNetworkCallback(networkCallback);
        } catch (RuntimeException ignored) {
            networkCallback = null;
        }
    }

    private void unregisterNetworkCallback() {
        ConnectivityManager manager = getSystemService(ConnectivityManager.class);
        if (manager == null || networkCallback == null) return;
        try {
            manager.unregisterNetworkCallback(networkCallback);
        } catch (RuntimeException ignored) {
        }
        networkCallback = null;
    }

    private void shutdownSelfIfGen(int expectedGen) {
        if (activeSessionGen != expectedGen || prefs.isEnabled() || manualListenRequested) {
            return;
        }
        shutdownSelf();
    }

    private void shutdownSelf() {
        cancelPendingOneShotShutdown();
        stopRequested = true;
        running = false;
        activeOverlaySession = false;
        overlayReplyInProgress = false;
        overlayTypedInterrupt = false;
        pendingWakeResult.set(null);
        liveState = HeySovraPrefs.STATUS_OFF;
        cancelActiveServiceLiveDictation();
        cancelPendingInAppSession();
        if (overlayController != null) overlayController.dismissImmediate();
        if (prefs != null) prefs.setLastStatus(HeySovraPrefs.STATUS_OFF);
        if (speaker != null) speaker.stopCurrent();
        if (hostRpc != null) hostRpc.shutdown();
        HeySovraAudioUtils.clearCommunicationDeviceIfOwned(this);
        releaseHeadsetMediaSession();
        releaseWakeLock();
        if (inForeground) {
            try {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
            } catch (RuntimeException ignored) {
            }
            inForeground = false;
        }
        emitBridgeEvent(
                "status",
                prefs != null ? prefs.getLastTranscript() : "",
                prefs != null ? prefs.getLastReply() : "",
                "",
                false,
                "",
                false);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        cancelPendingOneShotShutdown();
        stopRequested = true;
        running = false;
        activeOverlaySession = false;
        overlayReplyInProgress = false;
        overlayTypedInterrupt = false;
        pendingWakeResult.set(null);
        liveState = HeySovraPrefs.STATUS_OFF;
        activeHostId = "";
        activeHostName = "";
        cancelActiveServiceLiveDictation();
        if (serviceLiveDictation != null) {
            serviceLiveDictation.destroy();
            serviceLiveDictation = null;
        }
        cancelPendingInAppSession();
        overlayRpcExecutor.shutdownNow();
        wakeCheckExecutor.shutdownNow();
        voiceTurnExecutor.shutdownNow();
        if (overlayController != null) {
            overlayController.dismissImmediate();
            overlayController = null;
        }
        if (prefs != null) prefs.setLastStatus(HeySovraPrefs.STATUS_OFF);
        if (audioThread != null) {
            audioThread.interrupt();
            audioThread = null;
        }
        if (hostRpc != null) {
            hostRpc.shutdown();
            hostRpc = null;
        }
        if (speaker != null) {
            speaker.release();
            speaker = null;
        }
        HeySovraAudioUtils.clearCommunicationDeviceIfOwned(this);
        releaseHeadsetMediaSession();
        releaseWakeLock();
        unregisterAudioDeviceCallback();
        unregisterNetworkCallback();
        inForeground = false;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private static String clip(String value, int max) {
        if (value == null) return "";
        return value.length() <= max ? value : value.substring(0, Math.max(0, max - 1)) + "…";
    }
}
