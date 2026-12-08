package app.orkestra.mobile.heysovra;

import android.Manifest;
import android.app.ActivityManager;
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
import android.media.AudioRecord;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Base64;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import app.orkestra.mobile.MainActivity;
import app.orkestra.mobile.R;
import java.io.ByteArrayOutputStream;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;

/**
 * Ekran kapalı ve uygulama arka plandayken dahi "Hey Sovra" uyanma sözcüğünü dinleyen,
 * düşük güçlü yerel VAD + 400 ms ön tamponlu ön plan mikrofon servisi (Android 14+: microphone).
 * Ortam sessizken sıfır ağ isteği gönderir; uyanınca cevabı kilitli ekranda bile sesli okur.
 */
public final class HeySovraWakeService extends Service {
    public static final String ACTION_START = "app.orkestra.mobile.heysovra.START";
    public static final String ACTION_STOP = "app.orkestra.mobile.heysovra.STOP";
    public static final String ACTION_MANUAL_LISTEN = "app.orkestra.mobile.heysovra.MANUAL_LISTEN";
    public static final String ACTION_RELOAD_HOSTS = "app.orkestra.mobile.heysovra.RELOAD_HOSTS";

    public static final String ACTION_OPEN_HEY_SOVRA = "app.orkestra.mobile.OPEN_HEY_SOVRA";
    public static final String EXTRA_CONVERSATION_ID = "heysovra.conversationId";
    public static final String EXTRA_HOST_ID = "heysovra.hostId";
    public static final String EXTRA_AUTO_START = "heysovra.autoStart";

    public static final String CHANNEL_SERVICE = "hey_sovra_service";
    public static final String CHANNEL_REPLY = "hey_sovra_reply";
    private static final int ONGOING_NOTIFICATION_ID = 4410;
    private static final int REPLY_NOTIFICATION_ID = 4411;

    private static final String TAG = "HeySovraWake";

    public static final int SAMPLE_RATE = 16_000;
    public static final int BLOCK_MS = 100;
    public static final int BLOCK_SAMPLES = (SAMPLE_RATE * BLOCK_MS) / 1000; // 1600
    public static final int PRE_ROLL_BLOCKS = 4; // 400 ms

    // Wake-check VAD sınırları
    private static final int WAKE_SILENCE_BLOCKS = 7; // ~700 ms
    private static final int WAKE_MAX_BLOCKS = 50; // 5.0 sn
    static final int WAKE_MIN_SPEECH_BLOCKS = 3; // 300 ms

    // Komut kaydı sınırları
    public static final int CMD_START_WAIT_BLOCKS = 55; // 5.5 sn konuşma başlangıcı bekle
    public static final int FOLLOWUP_START_WAIT_BLOCKS = 60; // 6.0 sn sessiz devam konuşması bekle
    public static final int CMD_SILENCE_BLOCKS = 11; // 1.1 sn sessizlikte bitir
    public static final int CMD_MAX_BLOCKS = 120; // 12.0 sn azami kayıt
    static final int MAX_FOLLOWUP_TURNS = 5;
    static final int MAX_BARE_WAKE_RETRIES = 1;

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

    private static final Object IN_APP_LOCK = new Object();
    private static volatile InAppCaptureSession activeInAppSession = null;

    private static volatile boolean running = false;
    private static volatile boolean audioLoopAlive = false;
    private static volatile String liveState = HeySovraPrefs.STATUS_OFF;

    private Handler main;
    private HeySovraPrefs prefs;
    private HeySovraSpeaker speaker;
    private HeySovraHostRpc hostRpc;
    private HeySovraOverlayController overlayController;
    private final ExecutorService overlayRpcExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "heysovra-overlay-rpc");
        t.setDaemon(true);
        return t;
    });
    private PowerManager.WakeLock wakeLock;
    private ConnectivityManager.NetworkCallback networkCallback;

    private boolean inForeground = false;
    private volatile boolean stopRequested = false;
    private volatile boolean manualListenRequested = false;
    private volatile boolean desktopConnected = false;
    private volatile boolean activeOverlaySession = false;
    private volatile boolean overlayTypedInterrupt = false;
    private final AtomicInteger overlayDismissSeq = new AtomicInteger(0);
    private volatile long suppressMicUntilMs = 0L;
    private final AtomicInteger sessionGen = new AtomicInteger(0);
    private volatile int activeSessionGen = 0;
    private final Deque<String> recentAnnouncementIds = new ArrayDeque<>(MAX_RECENT_ANNOUNCEMENT_IDS + 1);
    private Thread audioThread;
    private String lastNotificationText = "";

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

    static boolean isBareWakeTranscript(String transcript) {
        WakeWordMatcher.MatchResult match = WakeWordMatcher.match(transcript);
        return match.matched && match.commandText.isEmpty();
    }

    static boolean shouldContinueFollowup(
            boolean continuousEnabled, boolean sessionEnded, String transcript) {
        if (!continuousEnabled || sessionEnded) return false;
        return !WakeWordMatcher.isCloseCommand(transcript);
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
        if (context == null) return;
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        Intent intent = new Intent(context, HeySovraWakeService.class).setAction(ACTION_MANUAL_LISTEN);
        try {
            ContextCompat.startForegroundService(context, intent);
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
        overlayController = new HeySovraOverlayController(this, main, new HeySovraOverlayController.Callback() {
            @Override
            public void onSendTypedText(String text) {
                handleOverlayTypedText(text);
            }

            @Override
            public void onMicPressed() {
                overlayDismissSeq.incrementAndGet();
                overlayController.cancelScheduledAutoDismiss();
                if (speaker != null) speaker.stopCurrent();
                manualListenRequested = true;
            }

            @Override
            public void onDismissedByUser() {
                overlayDismissSeq.incrementAndGet();
                activeOverlaySession = false;
                if (speaker != null) speaker.stopCurrent();
            }

            @Override
            public void onOpenConversation(String hostId, String conversationId) {
                openConversationFromOverlay(hostId, conversationId);
            }
        });
        ensureChannels(this);

        hostRpc = new HeySovraHostRpc(this, (connected, hostId, connState, detail) -> {
            desktopConnected = connected;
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
        hostRpc.setEventListener(this::handleAnnouncementAudio);
        registerNetworkCallback();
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

        if (!continuousEnabled && !ACTION_MANUAL_LISTEN.equals(action)) {
            shutdownSelf();
            return START_NOT_STICKY;
        }

        activeSessionGen = sessionGen.incrementAndGet();
        acquireWakeLock();
        hostRpc.start();

        if (ACTION_MANUAL_LISTEN.equals(action)) {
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
            logW("enterForeground failed: " + error.getClass().getSimpleName() + ": " + error.getMessage());
            if (prefs != null) {
                prefs.setLastError("Arka plan dinleme servisi başlatılamadı");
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

    private void audioLoop() {
        int loopGen = activeSessionGen;
        audioLoopAlive = true;
        int consecutiveFailures = 0;
        final int maxConsecutiveFailures = 5;
        try {
            while (!stopRequested) {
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

                short[] block = new short[BLOCK_SAMPLES];
                Deque<byte[]> preRoll = new ArrayDeque<>(PRE_ROLL_BLOCKS + 1);
                ByteArrayOutputStream speechBuf = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 5);

                double noiseFloor = INITIAL_NOISE_FLOOR;
                boolean inSpeech = false;
                int speechBlocks = 0;
                int silenceBlocks = 0;
                double peakSpeechRms = 0.0;
                long idleBlockCounter = 0L;
                int consecutiveReadErrors = 0;
                boolean shouldRetryRecorder = false;

                if (!manualListenRequested) {
                    String initialStatus = HeySovraHostRpc.STATE_UNSUPPORTED.equals(hostRpc.getConnectionState())
                            ? HeySovraPrefs.STATUS_UNSUPPORTED
                            : (desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE);
                    setStatus(initialStatus, "");
                }

                try {
                    recorder.startRecording();
                    consecutiveFailures = 0;
                    logI("AudioRecord started (rate=" + SAMPLE_RATE + ", minSpeechRms=" + MIN_SPEECH_RMS
                            + ", initNoiseFloor=" + INITIAL_NOISE_FLOOR + ", continuous=" + prefs.isEnabled() + ")");
                    while (!stopRequested) {
                        InAppCaptureSession inApp = activeInAppSession;
                        if (inApp != null) {
                            inSpeech = false;
                            speechBlocks = 0;
                            silenceBlocks = 0;
                            peakSpeechRms = 0.0;
                            speechBuf.reset();
                            preRoll.clear();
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

                        if (manualListenRequested) {
                            manualListenRequested = false;
                            inSpeech = false;
                            speechBlocks = 0;
                            silenceBlocks = 0;
                            peakSpeechRms = 0.0;
                            speechBuf.reset();
                            preRoll.clear();
                            int cmdGen = activeSessionGen;
                            try {
                                runManualOrFollowupCommand(recorder, block, noiseFloor, true);
                            } finally {
                                if (shouldStopAfterOneShotCommand(prefs.isEnabled(), manualListenRequested)
                                        && activeSessionGen == cmdGen) {
                                    stopRequested = true;
                                    main.post(() -> shutdownSelfIfGen(cmdGen));
                                }
                            }
                            if (stopRequested) break;
                            continue;
                        }

                        if (shouldStopAfterOneShotCommand(prefs.isEnabled(), manualListenRequested)) {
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

                        // Oynatma veya yankı soğuma penceresi sırasında kendi sesimizi yakalama!
                        if (System.currentTimeMillis() < suppressMicUntilMs) {
                            inSpeech = false;
                            speechBlocks = 0;
                            silenceBlocks = 0;
                            peakSpeechRms = 0.0;
                            speechBuf.reset();
                            preRoll.clear();
                            continue;
                        }

                        double rms = HeySovraAudioUtils.computeRms(block, read);
                        double threshold = HeySovraAudioUtils.adaptiveThreshold(noiseFloor, MIN_SPEECH_RMS);
                        byte[] pcmBytes = HeySovraAudioUtils.shortsToLittleEndianBytes(block, read);

                        if (!inSpeech) {
                            idleBlockCounter++;
                            if (idleBlockCounter == 1 || idleBlockCounter % RMS_LOG_INTERVAL_BLOCKS == 0) {
                                logI(String.format(
                                        java.util.Locale.US,
                                        "VAD idle block=%d rms=%.1f noiseFloor=%.1f threshold=%.1f connected=%b",
                                        idleBlockCounter, rms, noiseFloor, threshold, desktopConnected));
                            }
                            // Uyarlamalı gürültü tabanı (yalnızca sessizlikte güncellenir)
                            if (rms < threshold) {
                                noiseFloor = HeySovraAudioUtils.updateNoiseFloor(noiseFloor, rms);
                                if (preRoll.size() >= PRE_ROLL_BLOCKS) preRoll.removeFirst();
                                preRoll.addLast(pcmBytes);
                            } else {
                                inSpeech = true;
                                speechBlocks = 1;
                                silenceBlocks = 0;
                                peakSpeechRms = rms;
                                speechBuf.reset();
                                for (byte[] prior : preRoll) {
                                    speechBuf.write(prior, 0, prior.length);
                                }
                                preRoll.clear();
                                speechBuf.write(pcmBytes, 0, pcmBytes.length);
                            }
                        } else {
                            if (activeInAppSession != null) {
                                // Uygulama içi mikrofon istendi: uyandırma klibini iptal edip hemen devret.
                                inSpeech = false;
                                speechBlocks = 0;
                                silenceBlocks = 0;
                                peakSpeechRms = 0.0;
                                speechBuf.reset();
                                preRoll.clear();
                                continue;
                            }
                            speechBuf.write(pcmBytes, 0, pcmBytes.length);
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
                                preRoll.clear();

                                if (voiced >= WAKE_MIN_SPEECH_BLOCKS) {
                                    logI(String.format(
                                            java.util.Locale.US,
                                            "Wake candidate clip bytes=%d voicedBlocks=%d peakRms=%.1f noiseFloor=%.1f",
                                            clipBytes.length, voiced, clipPeakRms, noiseFloor));
                                    handleWakeCandidateClip(recorder, block, clipBytes, noiseFloor);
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
                    try {
                        recorder.stop();
                    } catch (Throwable ignored) {
                    }
                    try {
                        recorder.release();
                    } catch (Throwable ignored) {
                    }
                    logI("AudioRecord stopped and released");
                }

                if (stopRequested || !shouldRetryRecorder || !prefs.isEnabled()) {
                    break;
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
        Deque<byte[]> preRoll = new ArrayDeque<>(PRE_ROLL_BLOCKS + 1);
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

            byte[] pcmBytes = HeySovraAudioUtils.shortsToLittleEndianBytes(block, read);
            if (!started) {
                waitBlocks++;
                if (rms >= threshold) {
                    started = true;
                    peakRms = rms;
                    for (byte[] prior : preRoll) {
                        cmdBuf.write(prior, 0, prior.length);
                    }
                    preRoll.clear();
                    cmdBuf.write(pcmBytes, 0, pcmBytes.length);
                    recordedBlocks = 1;
                    silenceBlocks = 0;
                } else {
                    noiseFloor = HeySovraAudioUtils.updateNoiseFloor(noiseFloor, rms);
                    if (preRoll.size() >= PRE_ROLL_BLOCKS) preRoll.removeFirst();
                    preRoll.addLast(pcmBytes);
                    if (session.stopRequested || waitBlocks >= CMD_START_WAIT_BLOCKS) {
                        break;
                    }
                }
            } else {
                cmdBuf.write(pcmBytes, 0, pcmBytes.length);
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

    private void handleWakeCandidateClip(
            AudioRecord recorder, short[] scratchBlock, byte[] clipBytes, double noiseFloor) {
        ensureWakeLockHeld();
        byte[] normalized = HeySovraAudioUtils.normalizeQuietPcm16(clipBytes);
        String b64 = Base64.encodeToString(normalized, Base64.NO_WRAP);
        if (b64.length() > HeySovraHostRpc.MAX_PCM_BASE64_LENGTH) return;

        HeySovraHostRpc.VoiceClipResponse response =
                hostRpc.processVoiceClip(b64, SAMPLE_RATE, "wake-check", "wake-mobile", true);

        logI("Wake-check RPC result ok=" + response.ok
                + " offline=" + response.offline
                + " unsupported=" + response.unsupported
                + " wakeDetected=" + response.wakeDetected
                + " transcript=" + clip(response.transcript, 64)
                + " replyLen=" + response.reply.length()
                + (response.error.isEmpty() ? "" : " err=" + response.error));

        if (stopRequested || activeInAppSession != null) return;
        if (response.unsupported) {
            setStatus(HeySovraPrefs.STATUS_UNSUPPORTED, response.error);
            return;
        }
        if (response.offline) {
            setStatus(HeySovraPrefs.STATUS_OFFLINE, response.error);
            return;
        }
        if (!response.ok) {
            // Geçici ağ/transkripsiyon hatası: sessizce dinlemeye dön.
            setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
            return;
        }

        WakeWordMatcher.MatchResult localMatch = WakeWordMatcher.match(response.transcript);
        boolean wakeDetected = response.wakeDetected || localMatch.matched;
        if (!wakeDetected) {
            return;
        }

        String commandText = !response.commandText.isEmpty() ? response.commandText : localMatch.commandText;
        prefs.setLastTranscript(response.transcript);
        setStatus(HeySovraPrefs.STATUS_WAKE, "");

        if (!response.reply.isEmpty()) {
            // Tek nefeste "Hey Sovra, ..." dedi ve masaüstü cevabı döndü!
            suppressMicUntilMs = System.currentTimeMillis() + 60_000L;
            speaker.playWakeChimeBlocking();
            String effectiveCmd = !response.commandText.isEmpty() ? response.commandText : response.transcript;
            boolean allowFollowup = shouldContinueFollowup(prefs.isEnabled(), response.sessionEnded, effectiveCmd);
            int seqBeforeDeliver = overlayDismissSeq.get();
            if (shouldShowOverlayNow()) {
                activeOverlaySession = true;
                overlayController.showListeningSession(true);
            }
            deliverReply(response, !allowFollowup, response.sessionEnded || !allowFollowup, seqBeforeDeliver);
            if (allowFollowup && seqBeforeDeliver == overlayDismissSeq.get()) {
                runFollowupConversationLoop(recorder, scratchBlock, noiseFloor);
            }
            return;
        }

        if (!commandText.isEmpty()) {
            // Yerel Türkçe eşleştirici uyanmayı yakaladı ama masaüstü henüz cevap üretmedi:
            // aynı ses klibini `command` kipinde gönder.
            int cmdDismissSeq = overlayDismissSeq.get();
            if (shouldShowOverlayNow()) {
                activeOverlaySession = true;
                overlayController.showListeningSession(true);
                overlayController.appendUserMessage(commandText);
                overlayController.setPhase(HeySovraOverlayState.Phase.THINKING, "");
            }
            suppressMicUntilMs = System.currentTimeMillis() + 60_000L;
            speaker.playWakeChimeBlocking();
            setStatus(HeySovraPrefs.STATUS_THINKING, "");
            HeySovraHostRpc.VoiceClipResponse cmdResp =
                    hostRpc.processVoiceClip(b64, SAMPLE_RATE, "command", "wake-mobile", true);
            if (cmdResp.ok && !cmdResp.reply.isEmpty()) {
                String effectiveCmd = !cmdResp.commandText.isEmpty() ? cmdResp.commandText : cmdResp.transcript;
                boolean allowFollowup = shouldContinueFollowup(prefs.isEnabled(), cmdResp.sessionEnded, effectiveCmd);
                deliverReply(cmdResp, !allowFollowup, cmdResp.sessionEnded || !allowFollowup, cmdDismissSeq);
                if (allowFollowup && cmdDismissSeq == overlayDismissSeq.get()) {
                    runFollowupConversationLoop(recorder, scratchBlock, noiseFloor);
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

        // Kullanıcı yalnızca "Hey Sovra" dedi: chime çal ve asıl komutu dinle!
        runManualOrFollowupCommand(recorder, scratchBlock, noiseFloor, true);
    }

    private CapturedCommand captureCommandClip(
            AudioRecord recorder, short[] block, double noiseFloor, int startWaitBlocks) {
        ByteArrayOutputStream cmdBuf = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 10);
        Deque<byte[]> preRoll = new ArrayDeque<>(PRE_ROLL_BLOCKS + 1);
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
                && !overlayTypedInterrupt) {
            int read = recorder.read(block, 0, block.length);
            if (read <= 0) continue;
            double rms = HeySovraAudioUtils.computeRms(block, read);
            double threshold = HeySovraAudioUtils.adaptiveThreshold(currentFloor, MIN_SPEECH_RMS * 0.9);
            byte[] pcmBytes = HeySovraAudioUtils.shortsToLittleEndianBytes(block, read);

            if (!started) {
                waitBlocks++;
                if (rms >= threshold) {
                    started = true;
                    peakRms = rms;
                    for (byte[] prior : preRoll) cmdBuf.write(prior, 0, prior.length);
                    preRoll.clear();
                    cmdBuf.write(pcmBytes, 0, pcmBytes.length);
                    recordedBlocks = 1;
                } else {
                    currentFloor = HeySovraAudioUtils.updateNoiseFloor(currentFloor, rms);
                    if (preRoll.size() >= PRE_ROLL_BLOCKS) preRoll.removeFirst();
                    preRoll.addLast(pcmBytes);
                    if (waitBlocks >= startWaitBlocks) break;
                }
            } else {
                cmdBuf.write(pcmBytes, 0, pcmBytes.length);
                recordedBlocks++;
                if (rms > peakRms) peakRms = rms;
                if (rms >= threshold * 0.72) {
                    silenceBlocks = 0;
                } else {
                    silenceBlocks++;
                }
                if (silenceBlocks >= CMD_SILENCE_BLOCKS || recordedBlocks >= CMD_MAX_BLOCKS) {
                    break;
                }
            }
        }

        if (stopRequested
                || activeInAppSession != null
                || overlayDismissSeq.get() != startDismissSeq
                || overlayTypedInterrupt) {
            return null;
        }
        byte[] commandBytes = cmdBuf.toByteArray();
        if (!started || commandBytes.length < SAMPLE_RATE / 2) {
            return null;
        }
        return new CapturedCommand(commandBytes, recordedBlocks, peakRms, currentFloor);
    }

    private void runManualOrFollowupCommand(
            AudioRecord recorder, short[] block, double noiseFloor, boolean playChime) {
        ensureWakeLockHeld();
        double currentFloor = noiseFloor;
        int sessionDismissSeq = overlayDismissSeq.get();
        overlayTypedInterrupt = false;
        if (shouldShowOverlayNow()) {
            boolean reset = !activeOverlaySession || (overlayController != null && !overlayController.isShowingOrPending());
            activeOverlaySession = true;
            overlayController.showListeningSession(reset);
        }

        for (int bareRetry = 0;
                bareRetry <= MAX_BARE_WAKE_RETRIES
                        && !stopRequested
                        && activeInAppSession == null
                        && overlayDismissSeq.get() == sessionDismissSeq
                        && !overlayTypedInterrupt;
                bareRetry++) {
            setStatus(HeySovraPrefs.STATUS_WAKE, "");
            if (activeOverlaySession && overlayController != null) {
                overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
            }
            if (playChime || bareRetry > 0) {
                suppressMicUntilMs = System.currentTimeMillis() + 1_500L;
                speaker.playWakeChimeBlocking();
                // Chime yankısı sönene kadar kısa bekleme + mikrofon tamponunu boşalt.
                drainRecorder(recorder, block, 220L);
            }
            suppressMicUntilMs = 0L;

            CapturedCommand captured = captureCommandClip(recorder, block, currentFloor, CMD_START_WAIT_BLOCKS);
            if (stopRequested || activeInAppSession != null) return;
            if (overlayDismissSeq.get() != sessionDismissSeq || overlayTypedInterrupt) {
                overlayTypedInterrupt = false;
                if (prefs.isEnabled()) {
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
            HeySovraHostRpc.VoiceClipResponse response =
                    hostRpc.processVoiceClip(b64, SAMPLE_RATE, "command", "wake-mobile", true);

            logI("Command RPC result ok=" + response.ok
                    + " offline=" + response.offline
                    + " unsupported=" + response.unsupported
                    + " transcript=" + clip(response.transcript, 64)
                    + " replyLen=" + response.reply.length()
                    + (response.error.isEmpty() ? "" : " err=" + response.error));

            if (stopRequested || activeInAppSession != null || overlayDismissSeq.get() != sessionDismissSeq) return;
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

            // Kullanıcı uyanma sesini duymayıp tekrar yalnızca "Hey Sovra" dediyse sohbete anlamsız
            // mesaj olarak işlemek yerine bir kez daha uyanma tonu çalıp asıl komutu dinle.
            if (isBareWakeTranscript(response.transcript)) {
                logI("Bare wake word repeated during command listen (retry=" + bareRetry + "); re-prompting");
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
                boolean allowFollowup = shouldContinueFollowup(prefs.isEnabled(), response.sessionEnded, effectiveCmd);
                deliverReply(response, !allowFollowup, response.sessionEnded || !allowFollowup, sessionDismissSeq);
                if (allowFollowup && sessionDismissSeq == overlayDismissSeq.get()) {
                    runFollowupConversationLoop(recorder, block, currentFloor);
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

    /**
     * Ekran kapalıyken yanıt okunduktan sonra sessiz 6 sn'lik devam konuşması penceresi açar.
     * Kullanıcı 6 sn içinde yanıt verirse aynı canlı konuşmayı kesintisiz sürdürür (en fazla 5 tur);
     * sessiz kalırsa sessizce bekleme (standby) moduna döner.
     */
    private void runFollowupConversationLoop(AudioRecord recorder, short[] block, double noiseFloor) {
        double currentFloor = noiseFloor;
        boolean endedWithErrorState = false;
        int loopDismissSeq = overlayDismissSeq.get();

        for (int turn = 0;
                turn < MAX_FOLLOWUP_TURNS
                        && !stopRequested
                        && activeInAppSession == null
                        && prefs.isEnabled()
                        && overlayDismissSeq.get() == loopDismissSeq
                        && !overlayTypedInterrupt;
                turn++) {
            ensureWakeLockHeld();
            setStatus(HeySovraPrefs.STATUS_WAKE, "");
            if (activeOverlaySession && overlayController != null) {
                overlayController.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
            }
            drainRecorder(recorder, block, 200L);
            suppressMicUntilMs = 0L;

            logI("Opening silent follow-up window turn=" + (turn + 1) + "/" + MAX_FOLLOWUP_TURNS);
            CapturedCommand captured = captureCommandClip(recorder, block, currentFloor, FOLLOWUP_START_WAIT_BLOCKS);
            if (stopRequested || activeInAppSession != null) return;
            if (overlayDismissSeq.get() != loopDismissSeq || overlayTypedInterrupt) {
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
            HeySovraHostRpc.VoiceClipResponse response =
                    hostRpc.processVoiceClip(b64, SAMPLE_RATE, "command", "wake-mobile", true);

            logI("Follow-up RPC result turn=" + (turn + 1)
                    + " ok=" + response.ok
                    + " offline=" + response.offline
                    + " unsupported=" + response.unsupported
                    + " transcript=" + clip(response.transcript, 64)
                    + " replyLen=" + response.reply.length());

            if (stopRequested || activeInAppSession != null || overlayDismissSeq.get() != loopDismissSeq) return;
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
                runManualOrFollowupCommand(recorder, block, currentFloor, true);
                return;
            }

            if (!response.transcript.isEmpty()) {
                prefs.setLastTranscript(response.transcript);
            }
            if (!response.reply.isEmpty() || !response.audioBase64.isEmpty()) {
                String effectiveCmd = !response.commandText.isEmpty() ? response.commandText : response.transcript;
                boolean endNow = !shouldContinueFollowup(prefs.isEnabled(), response.sessionEnded, effectiveCmd);
                deliverReply(response, endNow, response.sessionEnded || endNow, loopDismissSeq);
                if (endNow) {
                    logI("Conversation ended by user command; exiting follow-up loop");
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
                && !overlayTypedInterrupt) {
            overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
            if (!overlayController.isUserComposingText()) {
                overlayController.scheduleAutoDismiss(3_200L);
                activeOverlaySession = false;
            }
        }

        if (!endedWithErrorState && !stopRequested && activeInAppSession == null && prefs.isEnabled()) {
            setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
        }
    }

    private void deliverReply(HeySovraHostRpc.VoiceClipResponse response, boolean resetToStandby) {
        deliverReply(response, resetToStandby, response != null && response.sessionEnded, overlayDismissSeq.get());
    }

    private void deliverReply(
            HeySovraHostRpc.VoiceClipResponse response, boolean resetToStandby, boolean sessionEnded) {
        deliverReply(response, resetToStandby, sessionEnded, overlayDismissSeq.get());
    }

    private void deliverReply(
            HeySovraHostRpc.VoiceClipResponse response,
            boolean resetToStandby,
            boolean sessionEnded,
            int expectedDismissSeq) {
        ensureWakeLockHeld();
        if (!response.transcript.isEmpty()) prefs.setLastTranscript(response.transcript);
        if (!response.reply.isEmpty()) prefs.setLastReply(response.reply);
        prefs.setLastError("");
        prefs.setLastConversation(response.hostId, response.conversationId);

        postReplyNotification(response.transcript, response.reply, response.hostId, response.conversationId);
        emitBridgeEvent("reply", response.transcript, response.reply, response.conversationId, sessionEnded);

        boolean allowOverlay = expectedDismissSeq == overlayDismissSeq.get()
                && overlayController != null
                && (activeOverlaySession || shouldShowOverlayNow());
        if (allowOverlay) {
            activeOverlaySession = true;
            if (!overlayController.isShowingOrPending()) {
                overlayController.showListeningSession(false);
            }
            overlayController.cancelScheduledAutoDismiss();
            String userText = !response.commandText.isEmpty() ? response.commandText : response.transcript;
            if (!userText.isEmpty()) {
                overlayController.appendUserMessage(userText);
            }
            overlayController.appendAssistantReply(
                    response.reply,
                    response.hostId,
                    response.conversationId,
                    response.dispatchedProjectName,
                    response.dispatchedTaskTitle);
            overlayController.setPhase(HeySovraOverlayState.Phase.SPEAKING, "");
        }

        if (shouldSpeakNow()) {
            speakBlocking(response.audioBase64, response.audioMimeType, response.reply);
        }

        if (allowOverlay && expectedDismissSeq == overlayDismissSeq.get()) {
            if (sessionEnded) {
                activeOverlaySession = false;
                overlayController.scheduleAutoDismiss(450L);
            } else if (resetToStandby) {
                overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
                if (!overlayController.isUserComposingText()) {
                    overlayController.scheduleAutoDismiss(3_200L);
                    activeOverlaySession = false;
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
                        overlayController.canDrawOverlays(), isScreenInteractive(), isAppForeground());
    }

    private void handleOverlayTypedText(String text) {
        String clean = text == null ? "" : text.trim();
        if (clean.isEmpty() || stopRequested || hostRpc == null || overlayController == null) return;
        ensureWakeLockHeld();
        overlayTypedInterrupt = true;
        int opDismissSeq = overlayDismissSeq.get();
        activeOverlaySession = true;
        overlayController.cancelScheduledAutoDismiss();
        if (speaker != null) speaker.stopCurrent();
        overlayController.appendUserMessage(clean);
        overlayController.setPhase(HeySovraOverlayState.Phase.THINKING, "");
        setStatus(HeySovraPrefs.STATUS_THINKING, "");

        overlayRpcExecutor.execute(() -> {
            HeySovraHostRpc.VoiceClipResponse response =
                    hostRpc.sendMessage(clean, "wake-mobile", true);
            if (stopRequested || opDismissSeq != overlayDismissSeq.get()) {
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
            deliverReply(response, endNow, endNow, opDismissSeq);
            if (!endNow && activeOverlaySession && overlayController.isShowingOrPending()) {
                overlayController.setPhase(HeySovraOverlayState.Phase.IDLE, "");
            }
        });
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
        try {
            startActivity(openIntent);
        } catch (RuntimeException ignored) {
        }
    }

    private boolean shouldSpeakNow() {
        if (prefs.isSpeakWhenLocked()) return true;
        KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
        return km == null || !km.isKeyguardLocked();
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
        try {
            ActivityManager am = (ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
            if (am == null) return false;
            List<ActivityManager.RunningAppProcessInfo> processes = am.getRunningAppProcesses();
            if (processes == null) return false;
            String pkg = getPackageName();
            for (ActivityManager.RunningAppProcessInfo proc : processes) {
                if (proc != null
                        && pkg.equals(proc.processName)
                        && proc.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND) {
                    return true;
                }
            }
        } catch (Throwable ignored) {
        }
        return false;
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

        // Ekran açık, kilit kapalı ve uygulama ön plandaysa WebView anonsu çalacağı için çift sesi önle.
        if (isScreenInteractive() && !isDeviceLocked() && isAppForeground()) {
            logI("Skipping native announcement audio while app is interactive in foreground");
            return;
        }

        if (speaker == null) return;

        PowerManager.WakeLock announceLock = acquireTemporaryAnnouncementWakeLock();
        String previousState = liveState;
        try {
            if (!cleanText.isEmpty() && prefs != null) {
                prefs.setLastReply(cleanText);
            }
            setStatus(HeySovraPrefs.STATUS_SPEAKING, "");
            suppressMicUntilMs = System.currentTimeMillis() + 65_000L;
            CountDownLatch latch = new CountDownLatch(1);
            if (!cleanAudio.isEmpty()) {
                speaker.playBase64Audio(cleanAudio, audioMimeType, latch::countDown);
            } else {
                speaker.speakFallbackText(cleanText, latch::countDown);
            }
            try {
                latch.await(60, TimeUnit.SECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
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
        ensureWakeLockHeld();
        setStatus(HeySovraPrefs.STATUS_SPEAKING, "");
        suppressMicUntilMs = System.currentTimeMillis() + 65_000L;
        CountDownLatch latch = new CountDownLatch(1);
        AtomicBoolean usedFallback = new AtomicBoolean(false);
        try {
            if (audioBase64 != null && !audioBase64.isEmpty()) {
                speaker.playBase64Audio(audioBase64, audioMimeType, latch::countDown);
            } else if (fallbackText != null && !fallbackText.isEmpty()) {
                usedFallback.set(true);
                speaker.speakFallbackText(fallbackText, latch::countDown);
            } else {
                latch.countDown();
            }
            latch.await(60, TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        } finally {
            suppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
        }
        if (!usedFallback.get() && audioBase64 == null && fallbackText != null && !fallbackText.isEmpty()) {
            // No-op safeguard
        }
    }

    private void drainRecorder(AudioRecord recorder, short[] block, long durationMs) {
        long end = System.currentTimeMillis() + durationMs;
        while (!stopRequested && activeInAppSession == null && System.currentTimeMillis() < end) {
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
        emitBridgeEvent("status", prefs.getLastTranscript(), prefs.getLastReply(), prefs.getLastConversationId());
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

    private void emitBridgeEvent(String type, String transcript, String reply, String conversationId) {
        emitBridgeEvent(type, transcript, reply, conversationId, false);
    }

    private void emitBridgeEvent(
            String type, String transcript, String reply, String conversationId, boolean sessionEnded) {
        try {
            JSONObject detail = new JSONObject()
                    .put("type", type)
                    .put("state", liveState)
                    .put("running", running)
                    .put("enabled", prefs.isEnabled())
                    .put("lastTranscript", transcript == null ? "" : transcript)
                    .put("lastReply", reply == null ? "" : reply)
                    .put("lastError", prefs.getLastError())
                    .put("conversationId", conversationId == null ? "" : conversationId)
                    .put("sessionEnded", sessionEnded);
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
        stopRequested = true;
        running = false;
        activeOverlaySession = false;
        liveState = HeySovraPrefs.STATUS_OFF;
        cancelPendingInAppSession();
        if (overlayController != null) overlayController.dismissImmediate();
        if (prefs != null) prefs.setLastStatus(HeySovraPrefs.STATUS_OFF);
        if (speaker != null) speaker.stopCurrent();
        if (hostRpc != null) hostRpc.shutdown();
        releaseWakeLock();
        if (inForeground) {
            try {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
            } catch (RuntimeException ignored) {
            }
            inForeground = false;
        }
        emitBridgeEvent("status", prefs != null ? prefs.getLastTranscript() : "", prefs != null ? prefs.getLastReply() : "", "");
        stopSelf();
    }

    @Override
    public void onDestroy() {
        stopRequested = true;
        running = false;
        activeOverlaySession = false;
        liveState = HeySovraPrefs.STATUS_OFF;
        cancelPendingInAppSession();
        overlayRpcExecutor.shutdownNow();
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
        releaseWakeLock();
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
