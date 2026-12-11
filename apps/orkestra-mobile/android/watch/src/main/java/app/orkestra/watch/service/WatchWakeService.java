package app.orkestra.watch.service;

import android.Manifest;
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
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import app.orkestra.watch.R;
import app.orkestra.watch.audio.SovraLocalStt;
import app.orkestra.watch.audio.WakeWordMatcher;
import app.orkestra.watch.audio.WatchAudioUtils;
import app.orkestra.watch.audio.WatchSpeaker;
import app.orkestra.watch.model.WatchTaskItem;
import app.orkestra.watch.net.WatchHostRpc;
import app.orkestra.watch.store.WatchPrefs;
import app.orkestra.watch.ui.WatchMainActivity;
import java.io.ByteArrayOutputStream;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.Deque;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * Galaxy Watch 8 Classic "Hey Sovra" ön plan dinleme ve canlı görev bildirim servisi:
 * - Ekran kapalıyken düşük güçlü yerel VAD ile sıfır ağ trafiğiyle "Hey Sovra" bekler.
 * - "Hey Sovra" algılandığında saatin şık asistan ekranını uyandırır, komutu işler, sesli yanıtlar
 *   ve 6 saniyelik doğal devam konuşması penceresi açar.
 * - Arka planda çalışan bir görev bittiğinde bileği çift titreştirir, özeti sesli okur ve hemen
 *   7 saniyelik eller-serbest "Geliştirmek ister misin?" dinleme penceresi açar.
 */
public final class WatchWakeService extends Service {
    private static final String TAG = "SovraWatchWake";

    public static final String ACTION_START = "app.orkestra.watch.START";
    public static final String ACTION_STOP = "app.orkestra.watch.STOP";
    public static final String ACTION_MANUAL_LISTEN = "app.orkestra.watch.MANUAL_LISTEN";
    public static final String ACTION_FINISH_CAPTURE = "app.orkestra.watch.FINISH_CAPTURE";
    public static final String ACTION_CANCEL_CAPTURE = "app.orkestra.watch.CANCEL_CAPTURE";
    public static final String ACTION_RELOAD_HOSTS = "app.orkestra.watch.RELOAD_HOSTS";
    public static final String ACTION_REFRESH_TASKS = "app.orkestra.watch.REFRESH_TASKS";
    public static final String ACTION_NEW_CONVERSATION = "app.orkestra.watch.NEW_CONVERSATION";
    public static final String ACTION_CYCLE_VOLUME = "app.orkestra.watch.CYCLE_VOLUME";
    public static final String ACTION_VOICE_SELF_TEST = "app.orkestra.watch.VOICE_SELF_TEST";
    public static final String ACTION_EXTERNAL_ANNOUNCEMENT = "app.orkestra.watch.EXTERNAL_ANNOUNCEMENT";

    public static final String EXTRA_TARGET_CONV_ID = "targetConversationId";
    public static final String EXTRA_TARGET_TASK_TITLE = "targetTaskTitle";
    public static final String EXTRA_MSG_ID = "messageId";
    public static final String EXTRA_PROJECT_NAME = "projectName";
    public static final String EXTRA_TASK_TITLE = "taskTitle";
    public static final String EXTRA_SUMMARY_TEXT = "summaryText";
    public static final String EXTRA_AUDIO_B64 = "audioBase64";
    public static final String EXTRA_AUDIO_MIME = "audioMimeType";

    public static final String CHANNEL_ONGOING = "sovra_watch_wake";
    public static final String CHANNEL_ALERTS = "sovra_watch_alerts";
    private static final int ONGOING_NOTIF_ID = 5510;
    private static final int ALERT_NOTIF_ID = 5511;
    private static final int WAKE_POPUP_NOTIF_ID = 5512;

    public static final int SAMPLE_RATE = 16_000;
    public static final int BLOCK_MS = 100;
    public static final int BLOCK_SAMPLES = (SAMPLE_RATE * BLOCK_MS) / 1000; // 1600
    private static final int PRE_ROLL_BLOCKS = 5; // 500 ms
    private static final int MAX_CARRY_BLOCKS = 45; // 4.5 sn RPC sırasındaki kesintisiz tampon

    private static final int WAKE_SILENCE_BLOCKS = 5; // 500 ms hızlı uyanma tepkisi
    private static final int WAKE_MAX_BLOCKS = 34; // 3.4 sn
    private static final int WAKE_MIN_SPEECH_BLOCKS = 3; // 300 ms

    private static final int CMD_START_WAIT_BLOCKS = 60; // 6.0 sn
    private static final int FOLLOWUP_START_WAIT_BLOCKS = 65; // 6.5 sn
    private static final int TASK_FOLLOWUP_WAIT_BLOCKS = 75; // 7.5 sn biten görevi geliştirme penceresi
    private static final int CMD_SILENCE_BLOCKS = 11; // 1.1 sn
    private static final int CMD_MAX_BLOCKS = 140; // 14.0 sn
    private static final int MAX_FOLLOWUP_TURNS = 6;
    // Cihaz içi akışlı Türkçe tanıma (sherpa-onnx): anında uyanma + canlı komut yazısı
    private static final int KWS_RING_BLOCKS = 20; // 2.0 sn geri sarma tamponu
    private static final int KWS_PRE_ROLL_BLOCKS = 4; // 400 ms konuşma öncesi
    private static final int KWS_END_SILENCE_BLOCKS = 6; // 600 ms sessizlikte cümleyi kapat
    private static final int KWS_MAX_BLOCKS = 80; // 8.0 sn'de akışı yuvarla
    private static final int KWS_ROLL_BLOCKS = 15; // yuvarlarken son 1.5 sn yeniden beslenir
    private static final int LOCAL_CMD_SILENCE_BLOCKS = 8; // 800 ms sessizlikte komut biter
    private static final int LOCAL_BARE_WAKE_SILENCE_BLOCKS = 4; // "Hey Sovra" sonrası 400 ms
    private static final int KWS_NEAR_MISS_MAX_BLOCKS = 26; // yarım duyulan Hey Sovra en çok 2.6 sn

    private static final double MIN_SPEECH_RMS = 110.0;
    private static final double INITIAL_NOISE_FLOOR = 34.0;
    private static final long ECHO_COOLDOWN_MS = 380L;
    private static final int MAX_RECENT_ANNOUNCEMENTS = 20;

    private static volatile boolean running = false;
    private static volatile boolean audioLoopAlive = false;

    private Handler main;
    private WatchPrefs prefs;
    private WatchSpeaker speaker;
    private WatchHostRpc hostRpc;
    private PowerManager.WakeLock wakeLock;
    private PowerManager.WakeLock screenWakeLock;
    private ConnectivityManager.NetworkCallback networkCallback;
    private final ExecutorService wakeCheckExecutor =
            Executors.newSingleThreadExecutor(r -> {
                Thread t = new Thread(r, "sovra-watch-wake-rpc");
                t.setDaemon(true);
                return t;
            });
    /** Cevap bekleme / seslendirme ayrı iş parçacığında; ses döngüsü bu sırada "Hey Sovra"yı dinler. */
    private final ExecutorService voiceTurnExecutor =
            Executors.newCachedThreadPool(r -> {
                Thread t = new Thread(r, "sovra-watch-voice-turn");
                t.setDaemon(true);
                return t;
            });
    private final java.util.concurrent.atomic.AtomicInteger watchTurnGen =
            new java.util.concurrent.atomic.AtomicInteger(0);
    /** Cihaz hakemliği (saat / telefon): bu oturumun uyanma isteği ve netliği. */
    private volatile Future<Boolean> activeClaim;
    private volatile double lastWakeScoreDb = 0.0;
    /** Sahip-ses kilidi: son uyanmanın ham sesi (PCM16 LE); hakemlik isteğine bir kez eklenir. */
    private volatile byte[] lastWakePcm = null;
    /** Sahip-ses kilidi: son hakemlik yanıtı masaüstünde kilidin açık olduğunu söyledi mi. */
    private volatile boolean sessionSpeakerLock = false;
    /** Mevcut oturum sesli uyanmayla mı başlatıldı (elle dokunmada kilit aranmaz). */
    private volatile boolean voiceTriggeredSession = false;
    /** Son yerel komutun ham sesi (≤12 sn); kilit açıksa sendMessage'a eklenir. */
    private volatile byte[] lastUtterancePcm = null;

    private static double wakeScoreDb(double peakRms, double noiseFloor) {
        return 20.0 * Math.log10(Math.max(peakRms, 1.0) / Math.max(noiseFloor, 10.0));
    }

    private boolean isSpeakerLockActiveForVoice() {
        return sessionSpeakerLock
                || (voiceTriggeredSession && prefs != null && prefs.isSpeakerLockEnabled());
    }

    private void startWatchClaim(double scoreDb) {
        // Uyanma sesi yalnız bu hakemlik isteğine eklenir (al ve temizle).
        final byte[] wakePcm = lastWakePcm;
        lastWakePcm = null;
        try {
            activeClaim = wakeCheckExecutor.submit(() -> {
                boolean granted = hostRpc.claimWake(scoreDb, wakePcm);
                if (hostRpc.wasLastClaimResolved()) {
                    sessionSpeakerLock = hostRpc.isLastClaimSpeakerLockEnabled();
                    if (prefs != null) prefs.setSpeakerLockEnabled(sessionSpeakerLock);
                } else if (prefs != null) {
                    sessionSpeakerLock = prefs.isSpeakerLockEnabled();
                }
                return granted;
            });
        } catch (RuntimeException ignored) {
            activeClaim = null;
        }
    }

    /** Hakemlik sonucunu (en çok 1.5 sn) bekler; kaybedildiyse {@code false}. */
    private boolean awaitWatchClaim() {
        Future<Boolean> claim = activeClaim;
        if (claim == null) return true;
        try {
            return claim.get(1_500L, TimeUnit.MILLISECONDS);
        } catch (Throwable ignored) {
            return true;
        }
    }

    private boolean inForeground = false;
    private volatile boolean stopRequested = false;
    private volatile boolean manualListenRequested = false;
    private volatile boolean finishCurrentCaptureRequested = false;
    private volatile boolean cancelCurrentCaptureRequested = false;
    private volatile String pendingTargetConversationId = "";
    private volatile String pendingTargetTaskTitle = "";

    private volatile boolean hostConnected = false;
    private volatile String hostConnectionMode = WatchHostRpc.CONN_OFFLINE;
    private volatile String hostDisplayName = "";
    private volatile String currentTranscript = "";
    private volatile String currentReply = "";
    private volatile String currentActionBadge = "";
    private volatile List<WatchTaskItem> cachedTasks = Collections.emptyList();
    private volatile long suppressMicUntilMs = 0L;

    private final Deque<String> recentAnnouncementIds = new ArrayDeque<>(MAX_RECENT_ANNOUNCEMENTS + 1);
    private Thread audioThread;

    public static boolean isHealthy() {
        return running && audioLoopAlive;
    }

    public static boolean startIfPermitted(Context context) {
        if (context == null) return false;
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        try {
            ContextCompat.startForegroundService(
                    context, new Intent(context, WatchWakeService.class).setAction(ACTION_START));
            return true;
        } catch (RuntimeException error) {
            Log.w(TAG, "startIfPermitted failed: " + error.getMessage());
            return false;
        }
    }

    public static void stopServiceCleanly(Context context) {
        if (context == null) return;
        new WatchPrefs(context).setWakeEnabled(false);
        try {
            context.stopService(new Intent(context, WatchWakeService.class));
        } catch (RuntimeException ignored) {
        }
    }

    public static void triggerManualListen(Context context, String targetConvId, String targetTaskTitle) {
        if (context == null) return;
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        Intent intent = new Intent(context, WatchWakeService.class).setAction(ACTION_MANUAL_LISTEN);
        if (targetConvId != null && !targetConvId.isEmpty()) {
            intent.putExtra(EXTRA_TARGET_CONV_ID, targetConvId);
        }
        if (targetTaskTitle != null && !targetTaskTitle.isEmpty()) {
            intent.putExtra(EXTRA_TARGET_TASK_TITLE, targetTaskTitle);
        }
        try {
            ContextCompat.startForegroundService(context, intent);
        } catch (RuntimeException ignored) {
        }
    }

    public static void finishCurrentListen(Context context) {
        if (context == null || !running) return;
        try {
            context.startService(new Intent(context, WatchWakeService.class).setAction(ACTION_FINISH_CAPTURE));
        } catch (RuntimeException ignored) {
        }
    }

    public static void cancelCurrentListen(Context context) {
        if (context == null || !running) return;
        try {
            context.startService(new Intent(context, WatchWakeService.class).setAction(ACTION_CANCEL_CAPTURE));
        } catch (RuntimeException ignored) {
        }
    }

    public static void reloadHosts(Context context) {
        if (context == null) return;
        if (running) {
            try {
                context.startService(new Intent(context, WatchWakeService.class).setAction(ACTION_RELOAD_HOSTS));
            } catch (RuntimeException ignored) {
            }
        } else if (new WatchPrefs(context).isWakeEnabled()) {
            startIfPermitted(context);
        }
    }

    public static void requestRefreshTasks(Context context) {
        if (context == null || !running) return;
        try {
            context.startService(new Intent(context, WatchWakeService.class).setAction(ACTION_REFRESH_TASKS));
        } catch (RuntimeException ignored) {
        }
    }

    public static void requestNewConversation(Context context) {
        if (context == null || !running) return;
        try {
            context.startService(new Intent(context, WatchWakeService.class).setAction(ACTION_NEW_CONVERSATION));
        } catch (RuntimeException ignored) {
        }
    }

    public static void requestCycleVolume(Context context) {
        if (context == null || !running) return;
        try {
            context.startService(new Intent(context, WatchWakeService.class).setAction(ACTION_CYCLE_VOLUME));
        } catch (RuntimeException ignored) {
        }
    }

    public static void requestVoiceSelfTest(Context context) {
        if (context == null) return;
        try {
            ContextCompat.startForegroundService(
                    context, new Intent(context, WatchWakeService.class).setAction(ACTION_VOICE_SELF_TEST));
        } catch (RuntimeException ignored) {
        }
    }

    public static void ensureChannels(Context context) {
        if (context == null) return;
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return;

        NotificationChannel ongoing = new NotificationChannel(
                CHANNEL_ONGOING,
                "Hey Sovra Saat Dinleme",
                NotificationManager.IMPORTANCE_LOW);
        ongoing.setDescription("Saatte Hey Sovra sesli uyandırma servisinin hazır olduğunu gösterir.");
        ongoing.setShowBadge(false);
        nm.createNotificationChannel(ongoing);

        NotificationChannel alerts = new NotificationChannel(
                CHANNEL_ALERTS,
                "Sovra Görev Bildirimleri",
                NotificationManager.IMPORTANCE_HIGH);
        alerts.setDescription("Tamamlanan görevleri ve Hey Sovra yanıtlarını saatte bildirir.");
        nm.createNotificationChannel(alerts);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        main = new Handler(Looper.getMainLooper());
        prefs = new WatchPrefs(this);
        speaker = new WatchSpeaker(this);
        speaker.setLevelListener(WatchSessionHub::publishAudioLevel);
        ensureChannels(this);

        currentTranscript = prefs.getLastTranscript();
        currentReply = prefs.getLastReply();
        currentActionBadge = prefs.getLastActionBadge();
        hostDisplayName = prefs.getLastHostName();
        cachedTasks = prefs.loadTrackedTasks();

        hostRpc = new WatchHostRpc(this, (connected, mode, hostName, detail) -> {
            hostConnected = connected;
            hostConnectionMode = mode;
            if (hostName != null && !hostName.isEmpty()) {
                hostDisplayName = hostName;
            }
            WatchSessionHub.Phase currentPhase = WatchSessionHub.getSnapshot().phase;
            if (!stopRequested
                    && running
                    && currentPhase != WatchSessionHub.Phase.LISTENING
                    && currentPhase != WatchSessionHub.Phase.FOLLOWUP_LISTEN
                    && currentPhase != WatchSessionHub.Phase.THINKING
                    && currentPhase != WatchSessionHub.Phase.SPEAKING) {
                publishIdlePhase(detail);
            }
        });

        hostRpc.setEventListener(new WatchHostRpc.EventListener() {
            @Override
            public void onTaskAnnouncement(
                    String messageId,
                    String projectName,
                    String taskTitle,
                    String conversationId,
                    String summaryText,
                    String audioBase64,
                    String audioMimeType) {
                handleIncomingTaskAnnouncement(
                        messageId, projectName, taskTitle, conversationId, summaryText, audioBase64, audioMimeType);
            }

            @Override
            public void onTrackedTasksUpdated(List<WatchTaskItem> tasks) {
                cachedTasks = tasks != null ? tasks : Collections.emptyList();
                WatchSessionHub.Snapshot snap = WatchSessionHub.getSnapshot();
                WatchSessionHub.publishSnapshot(new WatchSessionHub.Snapshot(
                        snap.phase,
                        running,
                        hostConnected,
                        hostConnectionMode,
                        hostDisplayName,
                        snap.statusLine,
                        currentTranscript,
                        currentReply,
                        currentActionBadge,
                        pendingTargetTaskTitle,
                        snap.audioLevel,
                        cachedTasks));
            }
        });

        registerNetworkCallback();
        registerUpdateTriggers();
        app.orkestra.watch.update.WatchSelfUpdater.maybeCheckAsync(this, false);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;

        if (!inForeground && !enterForeground()) {
            shutdownSelf();
            return START_NOT_STICKY;
        }

        if (ACTION_STOP.equals(action)) {
            prefs.setWakeEnabled(false);
            shutdownSelf();
            return START_NOT_STICKY;
        }

        if (ACTION_FINISH_CAPTURE.equals(action)) {
            finishCurrentCaptureRequested = true;
            return stickyMode();
        }

        if (ACTION_CANCEL_CAPTURE.equals(action)) {
            cancelCurrentCaptureRequested = true;
            if (speaker != null) speaker.stopCurrent();
            return stickyMode();
        }

        if (ACTION_RELOAD_HOSTS.equals(action)) {
            if (hostRpc != null) hostRpc.reloadHosts();
            return stickyMode();
        }

        if (ACTION_REFRESH_TASKS.equals(action)) {
            Thread t = new Thread(() -> {
                if (hostRpc != null) hostRpc.refreshTrackedTasks();
            }, "sovra-watch-refresh-tasks");
            t.setDaemon(true);
            t.start();
            return stickyMode();
        }

        if (ACTION_VOICE_SELF_TEST.equals(action)) {
            acquireWakeLock();
            hostRpc.start();
            ensureAudioLoopStarted();
            Thread t = new Thread(() -> {
                try {
                    WatchHostRpc.VoiceResponse resp = hostRpc.sendMessage(
                            "Saat ses kontrolü tamam: tek kısa cümleyle sesimin artık net geldiğini ve Hey Sovra diyerek konuşabileceğini söyle.",
                            true,
                            "");
                    if (resp.ok && !resp.reply.isEmpty()) {
                        wakeScreenBright(10_000L);
                        deliverAssistantResponse(resp, "");
                        publishIdlePhase("");
                    } else if (speaker != null) {
                        speakBlocking("", "", "Sesim artık açık kanka, Hey Sovra diyerek konuşabilirsin.");
                        publishIdlePhase("");
                    }
                } catch (Throwable err) {
                    Log.w(TAG, "Voice self-test error: " + err.getMessage());
                }
            }, "sovra-watch-selftest");
            t.setDaemon(true);
            t.start();
            return stickyMode();
        }

        if (ACTION_CYCLE_VOLUME.equals(action)) {
            Thread t = new Thread(() -> {
                if (speaker != null) {
                    suppressMicUntilMs = System.currentTimeMillis() + 1_200L;
                    int pct = speaker.cycleWatchSpeakerVolume();
                    Log.i(TAG, "Watch speaker volume cycled to " + pct + "%");
                }
            }, "sovra-watch-vol");
            t.setDaemon(true);
            t.start();
            return stickyMode();
        }

        if (ACTION_NEW_CONVERSATION.equals(action)) {
            currentTranscript = "";
            currentReply = "Yeni konuşma hazır. Hey Sovra diyebilir veya küreye dokunabilirsin.";
            currentActionBadge = "";
            pendingTargetConversationId = "";
            pendingTargetTaskTitle = "";
            prefs.setLastTranscript("");
            prefs.setLastReply(currentReply);
            prefs.setLastActionBadge("");
            publishPhase(WatchSessionHub.Phase.STANDBY, "Yeni konuşma hazır");
            Thread t = new Thread(() -> {
                if (hostRpc != null) hostRpc.startNewConversation();
            }, "sovra-watch-new-conv");
            t.setDaemon(true);
            t.start();
            return stickyMode();
        }

        if (ACTION_EXTERNAL_ANNOUNCEMENT.equals(action) && intent != null) {
            String msgId = intent.getStringExtra(EXTRA_MSG_ID);
            String proj = intent.getStringExtra(EXTRA_PROJECT_NAME);
            String title = intent.getStringExtra(EXTRA_TASK_TITLE);
            String convId = intent.getStringExtra(EXTRA_TARGET_CONV_ID);
            String summary = intent.getStringExtra(EXTRA_SUMMARY_TEXT);
            String audioB64 = intent.getStringExtra(EXTRA_AUDIO_B64);
            String mime = intent.getStringExtra(EXTRA_AUDIO_MIME);
            Thread t = new Thread(
                    () -> handleIncomingTaskAnnouncement(msgId, proj, title, convId, summary, audioB64, mime),
                    "sovra-watch-ext-ann");
            t.setDaemon(true);
            t.start();
            return stickyMode();
        }

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            publishPhase(WatchSessionHub.Phase.ERROR, "Mikrofon izni gerekli");
            shutdownSelf();
            return START_NOT_STICKY;
        }

        acquireWakeLock();
        hostRpc.start();

        if (ACTION_MANUAL_LISTEN.equals(action)) {
            String targetId = intent != null ? intent.getStringExtra(EXTRA_TARGET_CONV_ID) : null;
            String targetTitle = intent != null ? intent.getStringExtra(EXTRA_TARGET_TASK_TITLE) : null;
            pendingTargetConversationId = targetId == null ? "" : targetId.trim();
            pendingTargetTaskTitle = targetTitle == null ? "" : targetTitle.trim();
            if (speaker != null && speaker.isSpeaking()) {
                speaker.stopCurrent();
            }
            cancelCurrentCaptureRequested = false;
            finishCurrentCaptureRequested = false;
            manualListenRequested = true;
        }

        ensureAudioLoopStarted();
        return stickyMode();
    }

    private int stickyMode() {
        return prefs != null && prefs.isWakeEnabled() ? START_STICKY : START_NOT_STICKY;
    }

    private boolean enterForeground() {
        Notification notification = buildOngoingNotification("Hey Sovra dinlemede");
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                ServiceCompat.startForeground(
                        this,
                        ONGOING_NOTIF_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else {
                startForeground(ONGOING_NOTIF_ID, notification);
            }
            inForeground = true;
            running = true;
            return true;
        } catch (RuntimeException error) {
            Log.w(TAG, "enterForeground failed: " + error.getMessage());
            return false;
        }
    }

    private synchronized void ensureAudioLoopStarted() {
        SovraLocalStt.ensurePrepared(this);
        if (audioThread != null && audioThread.isAlive()) return;
        stopRequested = false;
        audioThread = new Thread(this::audioLoop, "sovra-watch-vad");
        audioThread.setPriority(Thread.NORM_PRIORITY + 1);
        audioThread.start();
    }

    private void audioLoop() {
        audioLoopAlive = true;
        int failures = 0;
        try {
            while (!stopRequested) {
                AudioRecord recorder = WatchAudioUtils.openBestAudioRecord(this, SAMPLE_RATE, BLOCK_SAMPLES);
                if (recorder == null) {
                    failures++;
                    publishPhase(WatchSessionHub.Phase.ERROR, "Saat mikrofonu açılamadı");
                    if (failures >= 5 || !prefs.isWakeEnabled()) {
                        stopRequested = true;
                        main.post(this::shutdownSelf);
                        return;
                    }
                    Thread.sleep(Math.min(4_000L, 1_200L * failures));
                    continue;
                }

                short[] block = new short[BLOCK_SAMPLES];
                Deque<byte[]> preRoll = new ArrayDeque<>(PRE_ROLL_BLOCKS + 1);
                Deque<byte[]> carryBlocks = new ArrayDeque<>(MAX_CARRY_BLOCKS + 2);
                ByteArrayOutputStream speechBuf = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 5);

                double noiseFloor = INITIAL_NOISE_FLOOR;
                boolean inSpeech = false;
                int speechBlocks = 0;
                int silenceBlocks = 0;
                double clipRmsSum = 0.0;
                int clipBlockCount = 0;
                double clipPeakRms = 0.0;
                int idleLogCounter = 0;

                LocalKwsState kws = new LocalKwsState();
                SovraLocalStt.ensurePrepared(this);
                Future<WatchHostRpc.VoiceResponse> wakeCheckFuture = null;
                String pendingWakeClipB64 = "";
                boolean pendingCandidateHitMax = false;
                double pendingCandidateMeanRms = INITIAL_NOISE_FLOOR;
                int carryVoicedBlocks = 0;

                if (!manualListenRequested) {
                    publishIdlePhase("");
                }

                try {
                    recorder.startRecording();
                    failures = 0;

                    // Başlangıçta odanın gerçek ortam gürültüsünü 300 ms ölçerek tabanı kilitsiz başlat.
                    if (!manualListenRequested && prefs.isWakeEnabled()) {
                        double initSum = 0.0;
                        int initCount = 0;
                        for (int k = 0; k < 3 && !stopRequested && !manualListenRequested; k++) {
                            int r = recorder.read(block, 0, block.length);
                            if (r > 0) {
                                initSum += WatchAudioUtils.computeRms(block, r);
                                initCount++;
                            }
                        }
                        if (initCount > 0) {
                            double measured = initSum / initCount;
                            noiseFloor = Math.min(
                                    WatchAudioUtils.MAX_NOISE_FLOOR,
                                    Math.max(WatchAudioUtils.MIN_NOISE_FLOOR, Math.min(measured, 520.0)));
                            Log.i(TAG, String.format(
                                    Locale.US,
                                    "Initial room noiseFloor calibrated to %.1f (measured=%.1f)",
                                    noiseFloor, measured));
                        }
                    }

                    while (!stopRequested) {
                        if (manualListenRequested) {
                            if (wakeCheckFuture != null) {
                                wakeCheckFuture.cancel(true);
                                wakeCheckFuture = null;
                            }
                            carryBlocks.clear();
                            carryVoicedBlocks = 0;
                            manualListenRequested = false;
                            inSpeech = false;
                            speechBlocks = 0;
                            silenceBlocks = 0;
                            clipRmsSum = 0.0;
                            clipBlockCount = 0;
                            clipPeakRms = 0.0;
                            speechBuf.reset();
                            preRoll.clear();
                            String targetConv = pendingTargetConversationId;
                            String targetTitle = pendingTargetTaskTitle;
                            kws.reset();
                            SovraLocalStt localManual = SovraLocalStt.getIfReady();
                            // Elle başlatılan dinleme: cihaz hakemliği gerekmez.
                            activeClaim = null;
                            if (localManual != null) {
                                runLocalCommandSession(
                                        recorder, block, noiseFloor, localManual, null, targetConv, targetTitle, true, true);
                            } else {
                                runCommandSession(recorder, block, noiseFloor, true, targetConv, targetTitle, null);
                            }
                            pendingTargetConversationId = "";
                            pendingTargetTaskTitle = "";
                            if (!prefs.isWakeEnabled() && !manualListenRequested) {
                                stopRequested = true;
                                main.post(this::shutdownSelf);
                                break;
                            }
                            continue;
                        }

                        if (!prefs.isWakeEnabled()) {
                            stopRequested = true;
                            main.post(this::shutdownSelf);
                            break;
                        }

                        int read = recorder.read(block, 0, block.length);
                        if (read <= 0) {
                            Thread.sleep(30);
                            continue;
                        }

                        if (System.currentTimeMillis() < suppressMicUntilMs || (speaker != null && speaker.isSpeaking())) {
                            kws.reset();
                            inSpeech = false;
                            speechBlocks = 0;
                            silenceBlocks = 0;
                            clipRmsSum = 0.0;
                            clipBlockCount = 0;
                            clipPeakRms = 0.0;
                            speechBuf.reset();
                            preRoll.clear();
                            carryBlocks.clear();
                            carryVoicedBlocks = 0;
                            continue;
                        }

                        double rms = WatchAudioUtils.computeRms(block, read);
                        double threshold = WatchAudioUtils.adaptiveThreshold(noiseFloor, MIN_SPEECH_RMS);
                        byte[] pcmBytes = WatchAudioUtils.shortsToLittleEndianBytes(block, read);

                        SovraLocalStt local = wakeCheckFuture == null ? SovraLocalStt.getIfReady() : null;
                        if (local != null) {
                            // Cihaz içi akışlı uyanma: klip + ağ turu yok, "Hey Sovra" söylendiği blokta yakalanır.
                            idleLogCounter++;
                            if (idleLogCounter == 1 || idleLogCounter % 300 == 0) {
                                Log.i(TAG, String.format(
                                        Locale.US,
                                        "Local KWS standby rms=%.1f floor=%.1f thresh=%.1f host=%s connected=%b",
                                        rms, noiseFloor, threshold, hostDisplayName, hostConnected));
                            }
                            kws.push(block, read);
                            if ((kws.session != null || rms >= threshold) && rms > kws.peakRms) kws.peakRms = rms;
                            if (kws.session == null) {
                                if (rms < threshold) {
                                    noiseFloor = WatchAudioUtils.updateNoiseFloor(noiseFloor, rms);
                                    noiseFloor = applyAmbientHold(noiseFloor, rms);
                                    continue;
                                }
                                // Düşük pil + ekran kapalı: uyanma modelini hiç çalıştırma (bilek
                                // kaldırılınca ekran açılır ve "Hey Sovra" yine çalışır).
                                if (isLowBatterySaverActive()) {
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
                            kws.rmsSum += rms;
                            kws.rmsBlocks++;
                            // Kısa aralıklarla açılıp kapanan oturumlar (TV konuşması) 8 sn'ye hiç
                            // ulaşmaz: son 10 sn'nin yarısından fazlasında model çalıştıysa ortam sayılır.
                            if (noteModelActive(rms)) {
                                double windowMean = ambientWindowMeanRms();
                                rememberBaseFloor(noiseFloor);
                                noiseFloor = WatchAudioUtils.absorbContinuousAmbient(noiseFloor, windowMean);
                                long holdMs = startAmbientHold(noiseFloor);
                                Log.i(TAG, String.format(
                                        Locale.US,
                                        "Busy wake model; ambient paused meanRms=%.1f floor=%.1f hold=%ds",
                                        windowMean, noiseFloor, holdMs / 1000));
                                resetAmbientWindow();
                                kws.endSession();
                                continue;
                            }
                            String heard = kws.session.text();
                            if (!heard.equals(kws.lastText)) {
                                kws.lastText = heard;
                                WakeWordMatcher.MatchResult wakeMatch = WakeWordMatcher.matchStreaming(heard);
                                if (wakeMatch.matched) {
                                    clearAmbientHold();
                                    resetAmbientWindow();
                                    Log.i(TAG, "Local streaming wake detected blocks=" + kws.blocks
                                            + " textLen=" + heard.length());
                                    lastWakeScoreDb = wakeScoreDb(kws.peakRms, scoringFloor(noiseFloor));
                                    lastWakePcm = kws.recentPcm(kws.blocks + KWS_PRE_ROLL_BLOCKS + 1);
                                    SovraLocalStt.Session wakeSession = kws.detachSession();
                                    kws.reset();
                                    inSpeech = false;
                                    speechBuf.reset();
                                    preRoll.clear();
                                    runLocalCommandSession(
                                            recorder, block, noiseFloor, local, wakeSession, "", "", false, false);
                                    continue;
                                }
                            }
                            if (kws.silence >= KWS_END_SILENCE_BLOCKS) {
                                if (kws.blocks <= KWS_NEAR_MISS_MAX_BLOCKS
                                        && WakeWordMatcher.isIsolatedNearMissWake(heard)) {
                                    Log.i(TAG, "Local near-miss wake accepted blocks=" + kws.blocks);
                                    lastWakeScoreDb = wakeScoreDb(kws.peakRms, scoringFloor(noiseFloor));
                                    lastWakePcm = kws.recentPcm(kws.blocks + KWS_PRE_ROLL_BLOCKS + 1);
                                    startWatchClaim(lastWakeScoreDb);
                                    kws.reset();
                                    inSpeech = false;
                                    speechBuf.reset();
                                    preRoll.clear();
                                    if (!awaitWatchClaim()) {
                                        Log.i(TAG, "Near-miss wake rejected before opening watch UI");
                                        activeClaim = null;
                                        continue;
                                    }
                                    activeClaim = null;
                                    wakeScreenBright(14_000L);
                                    bringWatchUiToFront("Hey Sovra", true);
                                    runLocalCommandSession(
                                            recorder, block, noiseFloor, local, null, "", "", true, false);
                                    continue;
                                }
                                kws.endSession();
                            } else if (kws.blocks >= KWS_MAX_BLOCKS) {
                                // 8 sn aralıksız ses ve "Hey Sovra" yok: TV/müzik gibi ortam sesi.
                                // Modeli durdur ve eşiği bu seviyeye çek; yoksa model hiç durmadan
                                // çalışıp saatin pilini bitiriyordu.
                                double meanRms = kws.rmsBlocks > 0 ? kws.rmsSum / kws.rmsBlocks : rms;
                                rememberBaseFloor(noiseFloor);
                                noiseFloor = WatchAudioUtils.absorbContinuousAmbient(noiseFloor, meanRms);
                                long holdMs = startAmbientHold(noiseFloor);
                                resetAmbientWindow();
                                Log.i(TAG, String.format(
                                        Locale.US,
                                        "Continuous ambient sound; wake model paused meanRms=%.1f floor=%.1f hold=%ds",
                                        meanRms, noiseFloor, holdMs / 1000));
                                kws.endSession();
                            }
                            continue;
                        }

                        // Arka planda wake-check ağ çağrısı sürerken mikrofonu durdurmadan canlı tamponda tut!
                        if (wakeCheckFuture != null) {
                            if (carryBlocks.size() >= MAX_CARRY_BLOCKS) {
                                carryBlocks.removeFirst();
                            }
                            carryBlocks.addLast(pcmBytes);
                            if (rms >= threshold) {
                                carryVoicedBlocks++;
                            }
                            if (!wakeCheckFuture.isDone()) {
                                continue;
                            }
                            WatchHostRpc.VoiceResponse wakeResp = null;
                            try {
                                wakeResp = wakeCheckFuture.get();
                            } catch (Throwable rpcErr) {
                                Log.w(TAG, "Async wake-check failed: " + rpcErr.getMessage());
                            }
                            wakeCheckFuture = null;
                            String clipB64Done = pendingWakeClipB64;
                            pendingWakeClipB64 = "";

                            boolean matched = processWakeCheckResult(
                                    recorder,
                                    block,
                                    wakeResp,
                                    clipB64Done,
                                    noiseFloor,
                                    carryBlocks,
                                    carryVoicedBlocks);
                            if (!matched) {
                                if (pendingCandidateHitMax) {
                                    noiseFloor = WatchAudioUtils.recalibrateAmbientFloor(
                                            noiseFloor,
                                            Math.min(pendingCandidateMeanRms, noiseFloor * 1.65 + 55.0));
                                }
                                preRoll.clear();
                                while (carryBlocks.size() > PRE_ROLL_BLOCKS) {
                                    carryBlocks.removeFirst();
                                }
                                preRoll.addAll(carryBlocks);
                            } else {
                                preRoll.clear();
                            }
                            carryBlocks.clear();
                            carryVoicedBlocks = 0;
                            pendingCandidateHitMax = false;
                            continue;
                        }

                        if (!inSpeech) {
                            idleLogCounter++;
                            if (idleLogCounter == 1 || idleLogCounter % 100 == 0) {
                                Log.i(TAG, String.format(
                                        Locale.US,
                                        "VAD standby rms=%.1f floor=%.1f thresh=%.1f host=%s connected=%b",
                                        rms, noiseFloor, threshold, hostDisplayName, hostConnected));
                            }
                            if (rms < threshold) {
                                noiseFloor = WatchAudioUtils.updateNoiseFloor(noiseFloor, rms);
                                if (preRoll.size() >= PRE_ROLL_BLOCKS) preRoll.removeFirst();
                                preRoll.addLast(pcmBytes);
                            } else {
                                inSpeech = true;
                                speechBlocks = 1;
                                silenceBlocks = 0;
                                clipRmsSum = rms;
                                clipBlockCount = 1;
                                clipPeakRms = rms;
                                speechBuf.reset();
                                for (byte[] prior : preRoll) speechBuf.write(prior, 0, prior.length);
                                preRoll.clear();
                                speechBuf.write(pcmBytes, 0, pcmBytes.length);
                            }
                        } else {
                            speechBuf.write(pcmBytes, 0, pcmBytes.length);
                            clipRmsSum += rms;
                            clipBlockCount++;
                            if (rms > clipPeakRms) clipPeakRms = rms;

                            if (rms >= threshold * 0.72) {
                                speechBlocks++;
                                silenceBlocks = 0;
                            } else {
                                silenceBlocks++;
                            }
                            int totalBlocks = speechBuf.size() / (BLOCK_SAMPLES * 2);
                            if (silenceBlocks >= WAKE_SILENCE_BLOCKS || totalBlocks >= WAKE_MAX_BLOCKS) {
                                byte[] clip = speechBuf.toByteArray();
                                int voiced = speechBlocks;
                                boolean hitMaxWithoutSilence = (totalBlocks >= WAKE_MAX_BLOCKS && silenceBlocks == 0);
                                double meanRms = clipRmsSum / Math.max(1, clipBlockCount);
                                double peakRms = clipPeakRms;

                                inSpeech = false;
                                speechBlocks = 0;
                                silenceBlocks = 0;
                                clipRmsSum = 0.0;
                                clipBlockCount = 0;
                                clipPeakRms = 0.0;
                                speechBuf.reset();
                                preRoll.clear();

                                if (hitMaxWithoutSilence && peakRms < meanRms * 1.72) {
                                    // Sabit ortam uğultusu / TV arka plan sesi: RPC harcamadan tabanı anında uyarla.
                                    noiseFloor = WatchAudioUtils.recalibrateAmbientFloor(noiseFloor, meanRms);
                                    Log.i(TAG, String.format(
                                            Locale.US,
                                            "Recalibrated flat ambient noiseFloor to %.1f (mean=%.1f peak=%.1f)",
                                            noiseFloor, meanRms, peakRms));
                                    continue;
                                }

                                if (voiced >= WAKE_MIN_SPEECH_BLOCKS) {
                                    ensureWakeLockHeld();
                                    byte[] normalized = WatchAudioUtils.normalizeQuietPcm16(clip);
                                    String b64 = Base64.encodeToString(normalized, Base64.NO_WRAP);
                                    if (b64.length() <= WatchHostRpc.MAX_PCM_BASE64_LENGTH) {
                                        boolean wantAudio = prefs.isSpeakRepliesEnabled();
                                        pendingWakeClipB64 = b64;
                                        pendingCandidateHitMax = hitMaxWithoutSilence;
                                        pendingCandidateMeanRms = meanRms;
                                        carryBlocks.clear();
                                        carryVoicedBlocks = 0;
                                        Log.i(TAG, String.format(
                                                Locale.US,
                                                "Submitting wake-check clip blocks=%d voiced=%d peak=%.0f floor=%.0f",
                                                totalBlocks, voiced, peakRms, noiseFloor));
                                        wakeCheckFuture = wakeCheckExecutor.submit(() ->
                                                hostRpc.processVoiceClip(b64, SAMPLE_RATE, "wake-check", wantAudio, ""));
                                    }
                                }
                            }
                        }
                    }
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    break;
                } catch (Throwable error) {
                    Log.w(TAG, "audioLoop exception: " + error.getMessage());
                } finally {
                    kws.reset();
                    try {
                        recorder.stop();
                    } catch (Throwable ignored) {
                    }
                    try {
                        recorder.release();
                    } catch (Throwable ignored) {
                    }
                }
            }
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        } finally {
            audioLoopAlive = false;
            WatchSessionHub.publishAudioLevel(0f);
        }
    }

    private static final class BargeInWait {
        final boolean aborted;
        final SovraLocalStt.Session bargeInSession;

        BargeInWait(boolean aborted, SovraLocalStt.Session bargeInSession) {
            this.aborted = aborted;
            this.bargeInSession = bargeInSession;
        }
    }

    /** Süren sesli turu bırakır: seslendirmeyi susturur ve masaüstündeki düşünmeyi iptal eder. */
    private void abandonWatchVoiceTurn() {
        watchTurnGen.incrementAndGet();
        if (speaker != null) speaker.stopCurrent();
        WatchHostRpc rpc = hostRpc;
        if (rpc != null) {
            try {
                wakeCheckExecutor.execute(rpc::cancelListen);
            } catch (RuntimeException ignored) {
            }
        }
    }

    /**
     * Cevap beklenirken veya seslendirilirken mikrofonu yerel akışlı tanımayla dinler: "Hey Sovra"
     * duyulursa eski tur bırakılır ve uyanma akışı döner; iptal / yeni dinleme isteğinde düşünme
     * de durdurulur.
     */
    private BargeInWait awaitWithBargeIn(
            AudioRecord recorder,
            short[] block,
            double noiseFloor,
            SovraLocalStt local,
            java.util.function.BooleanSupplier done) {
        LocalKwsState kws = new LocalKwsState();
        double floor = noiseFloor;
        int emptyReads = 0;
        try {
            while (!done.getAsBoolean()) {
                if (stopRequested || cancelCurrentCaptureRequested || manualListenRequested) {
                    abandonWatchVoiceTurn();
                    cancelCurrentCaptureRequested = false;
                    publishIdlePhase("");
                    return new BargeInWait(true, null);
                }
                int read = recorder.read(block, 0, block.length);
                if (read <= 0) {
                    if (read < 0 || ++emptyReads > 50) {
                        try {
                            Thread.sleep(50L);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                            return new BargeInWait(true, null);
                        }
                    }
                    continue;
                }
                double rms = WatchAudioUtils.computeRms(block, read);
                double threshold = WatchAudioUtils.adaptiveThreshold(floor, MIN_SPEECH_RMS);
                kws.push(block, read);
                if ((kws.session != null || rms >= threshold) && rms > kws.peakRms) kws.peakRms = rms;
                if (kws.session == null) {
                    if (rms < threshold) {
                        floor = WatchAudioUtils.updateNoiseFloor(floor, rms);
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
                        lastWakePcm = kws.recentPcm(kws.blocks + KWS_PRE_ROLL_BLOCKS + 1);
                        startWatchClaim(wakeScoreDb(kws.peakRms, scoringFloor(floor)));
                        boolean granted = awaitWatchClaim();
                        activeClaim = null;
                        if (!granted) {
                            // TV/yabancı ses veya başka cihaz kazandı: saat UI'ını açmadan/bozmadan sessizce iptal et.
                            Log.i(TAG, "Barge-in wake rejected by speaker lock / arbitration; keeping current turn");
                            kws.endSession();
                            continue;
                        }
                        Log.i(TAG, "Barge-in: Hey Sovra heard while thinking/speaking");
                        abandonWatchVoiceTurn();
                        wakeScreenBright(14_000L);
                        currentTranscript = "";
                        publishPhase(WatchSessionHub.Phase.LISTENING, "Seni dinliyorum…");
                        return new BargeInWait(false, kws.detachSession());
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
            return new BargeInWait(false, null);
        } finally {
            kws.reset();
        }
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
            return WatchAudioUtils.ringTailToPcm16(ring, ringLens, ringHead, ringCount, count);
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

    /** Uyanma sözcüğünü ve öncesindeki konuşmayı atıp yalnızca komut kısmını döndürür. */
    static String localCommandPart(String text) {
        String clean = text == null ? "" : text.trim();
        if (clean.isEmpty()) return "";
        WakeWordMatcher.MatchResult m = WakeWordMatcher.matchStreaming(clean);
        String cmd = m.matched ? m.commandText : clean;
        for (int i = 0; i < cmd.length(); i++) {
            if (Character.isLetterOrDigit(cmd.charAt(i))) return cmd.trim();
        }
        return "";
    }

    /** PCM16 LE tamponunun en yeni {@code maxBytes} baytını (çift bayta hizalı) döndürür. */
    public static byte[] tailPcmSlice(byte[] pcm, int maxBytes) {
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
    public static byte[] headPcmSlice(byte[] pcm, int maxBytes) {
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
    public static final class TrailingSpeakerTracker {
        public static final int EARLY_VERIFY_BYTES = 24_000; // ≈0.75 sn (16 kHz mono PCM16)
        public static final int MIN_END_VERIFY_BYTES = 12_800; // ≈0.40 sn
        public static final int TRAILING_WINDOW_BYTES = 32_000; // ≈1.0 sn
        public static final int TRAILING_STEP_BYTES = 16_000; // ≈0.5 sn
        public static final int TRAILING_FOREIGN_CUTOFF_HITS = 2;
        public static final int OWNER_TAIL_MARGIN_BYTES = 6_400; // ≈0.2 sn

        boolean ownerVerified;
        String lastOwnerText = "";
        int lastOwnerPcmLen;
        int lastTrailingCheckBytes;
        int trailingForeignHits;

        public void reset() {
            ownerVerified = false;
            lastOwnerText = "";
            lastOwnerPcmLen = 0;
            lastTrailingCheckBytes = 0;
            trailingForeignHits = 0;
        }

        public void onOwnerVerified(String currentText, int currentPcmBytes) {
            ownerVerified = true;
            lastOwnerText = currentText == null ? "" : currentText.trim();
            lastOwnerPcmLen = Math.max(0, currentPcmBytes);
            lastTrailingCheckBytes = Math.max(0, currentPcmBytes);
            trailingForeignHits = 0;
        }

        public boolean shouldTriggerTrailingCheck(int currentPcmBytes, boolean checkInFlight) {
            return ownerVerified
                    && !checkInFlight
                    && currentPcmBytes >= TRAILING_WINDOW_BYTES
                    && (currentPcmBytes - lastTrailingCheckBytes) >= TRAILING_STEP_BYTES;
        }

        public boolean onTrailingResult(boolean isOwner, String currentText, int currentPcmBytes) {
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

        public boolean hasTrailingForeign() {
            return trailingForeignHits > 0;
        }

        public String getLastOwnerText() {
            return lastOwnerText;
        }

        public int getLastOwnerPcmLen() {
            return lastOwnerPcmLen;
        }

        public int getTrailingForeignHits() {
            return trailingForeignHits;
        }

        public boolean isOwnerVerified() {
            return ownerVerified;
        }

        public byte[] trimmedOwnerPcm(byte[] fullPcm) {
            if (fullPcm == null || fullPcm.length == 0) return new byte[0];
            int maxBytes = Math.min(fullPcm.length, lastOwnerPcmLen + OWNER_TAIL_MARGIN_BYTES);
            return headPcmSlice(fullPcm, maxBytes);
        }
    }

    private boolean isLocalCaptureAborted() {
        return stopRequested || cancelCurrentCaptureRequested || manualListenRequested;
    }

    /** Canlı ara yazıyı saat ekranına (alt yazı satırı) anında yansıtır. */
    private String publishLocalPartial(
            String text, String lastShown, WatchSessionHub.Phase phase, String label) {
        String value = text == null ? "" : text;
        if (!value.equals(lastShown)) {
            currentTranscript = value;
            publishPhase(phase, label);
        }
        return value;
    }

    /**
     * Saatte yerel akışlı tanımayla yürüyen sesli oturum: komut kelime kelime ekrana yazılır,
     * sessizlikte kesinleşir ve masaüstüne ses yerine düz metin gider; takip soruları da aynı
     * şekilde canlı dinlenir.
     */
    private void runLocalCommandSession(
            AudioRecord recorder,
            short[] block,
            double noiseFloor,
            SovraLocalStt local,
            SovraLocalStt.Session wakeSession,
            String targetConvId,
            String targetTaskTitle,
            boolean playChime,
            boolean manualTrigger) {
        ensureWakeLockHeld();
        cancelCurrentCaptureRequested = false;
        finishCurrentCaptureRequested = false;
        voiceTriggeredSession = !manualTrigger;
        if (wakeSession != null) {
            sessionSpeakerLock = prefs != null && prefs.isSpeakerLockEnabled();
            startWatchClaim(lastWakeScoreDb);
            if (!awaitWatchClaim()) {
                Log.i(TAG, "Local wake rejected before opening watch UI");
                activeClaim = null;
                wakeSession.release();
                WatchMainActivity.wakeYieldedAtMs = System.currentTimeMillis();
                voiceTriggeredSession = false;
                return;
            }
            activeClaim = null;
            wakeScreenBright(14_000L);
            bringWatchUiToFront("Hey Sovra", true);
        } else if (manualTrigger) {
            // Elle başlatılan dinleme: hakemlik yok, sahip-ses doğrulaması da gerekmez.
            sessionSpeakerLock = false;
            lastWakePcm = null;
        } else {
            // Sesli near-miss uyanma: masaüstünden bilinen konuşmacı kilidini anında koru.
            sessionSpeakerLock = sessionSpeakerLock || (prefs != null && prefs.isSpeakerLockEnabled());
        }
        lastUtterancePcm = null;

        String convId = targetConvId == null ? "" : targetConvId;
        String taskTitle = targetTaskTitle == null ? "" : targetTaskTitle;
        currentTranscript = "";
        int foreignTurnSkips = 0;
        try {
            for (int turn = 0; turn <= MAX_FOLLOWUP_TURNS; turn++) {
                if (stopRequested || cancelCurrentCaptureRequested) break;
                if (turn > 0 && manualListenRequested) return;
                WatchSessionHub.Phase phase = turn == 0
                        ? WatchSessionHub.Phase.LISTENING
                        : WatchSessionHub.Phase.FOLLOWUP_LISTEN;
                String label = turn > 0
                        ? "Devam edebilirsin…"
                        : (!taskTitle.isEmpty() ? ("Geliştir: " + taskTitle) : "Seni dinliyorum…");
                currentTranscript = "";
                currentReply = "";
                currentActionBadge = "";
                publishPhase(phase, label);

                String text;
                if (wakeSession != null) {
                    SovraLocalStt.Session first = wakeSession;
                    wakeSession = null;
                    text = continueLocalWakeUtterance(recorder, block, noiseFloor, local, first, phase, label);
                } else {
                    if (turn == 0 && playChime) {
                        if (activeClaim != null && !awaitWatchClaim()) {
                            // Yarım duyulan "Hey Sovra"yı telefon daha net duydu: saat çekilir.
                            activeClaim = null;
                            WatchMainActivity.wakeYieldedAtMs = System.currentTimeMillis();
                            publishIdlePhase("");
                            return;
                        }
                        speaker.playWakeChimeBlocking();
                        drainRecorder(recorder, block, 180L);
                    } else if (turn > 0) {
                        drainRecorder(recorder, block, 180L);
                    }
                    text = captureLocalUtterance(
                            recorder,
                            block,
                            noiseFloor,
                            local,
                            turn == 0 ? CMD_START_WAIT_BLOCKS : FOLLOWUP_START_WAIT_BLOCKS,
                            phase,
                            label);
                }
                WatchSessionHub.publishAudioLevel(0f);
                if (text == null) {
                    cancelCurrentCaptureRequested = false;
                    break;
                }
                if (text.isEmpty()) {
                    if (turn == 0) {
                        currentTranscript = "";
                        publishIdlePhase("Ses algılanmadı");
                        return;
                    }
                    break;
                }
                if (activeClaim != null) {
                    boolean granted = awaitWatchClaim();
                    activeClaim = null;
                    if (!granted) {
                        Log.i(TAG, "Local wake yielded to another device (phone or Mac)");
                        WatchMainActivity.wakeYieldedAtMs = System.currentTimeMillis();
                        currentTranscript = "";
                        break;
                    }
                }

                currentTranscript = text;
                publishPhase(WatchSessionHub.Phase.THINKING, "Düşünüyor…");
                final String sendText = text;
                final String sendConv = convId;
                final int gen = watchTurnGen.incrementAndGet();
                // Sahip-ses kilidi açıksa komutun ham sesi de gider (al ve temizle).
                final byte[] sendVoice = isSpeakerLockActiveForVoice() ? lastUtterancePcm : null;
                lastUtterancePcm = null;
                Future<WatchHostRpc.VoiceResponse> respFuture = voiceTurnExecutor.submit(
                        () -> hostRpc.sendMessage(sendText, prefs.isSpeakRepliesEnabled(), sendConv, sendVoice));
                BargeInWait waited = awaitWithBargeIn(recorder, block, noiseFloor, local, respFuture::isDone);
                if (waited.aborted) return;
                if (waited.bargeInSession != null) {
                    wakeSession = waited.bargeInSession;
                    if (turn > 0) turn--;
                    continue;
                }
                WatchHostRpc.VoiceResponse resp;
                try {
                    resp = respFuture.get();
                } catch (Exception error) {
                    resp = WatchHostRpc.VoiceResponse.failure("Yanıt alınamadı");
                }
                if (stopRequested || manualListenRequested || watchTurnGen.get() != gen) return;
                if (resp.speakerRejected) {
                    // Konuşan sahip değil (TV / başka biri): ekrana yazmadan ve kapatmadan sahibi dinlemeye dön.
                    Log.i(TAG, "Voice turn ignored: speaker rejected by desktop");
                    currentTranscript = "";
                    if (++foreignTurnSkips <= 3) {
                        if (turn > 0) turn--;
                        continue;
                    }
                    break;
                }
                if (!resp.ok) {
                    publishPhase(
                            resp.offline ? WatchSessionHub.Phase.OFFLINE : WatchSessionHub.Phase.ERROR,
                            resp.error.isEmpty() ? "Yanıt alınamadı" : resp.error);
                    if (resp.offline && prefs.isSpeakRepliesEnabled()) {
                        speakBlocking("", "", "Bilgisayarına şu an ulaşılamıyor.");
                    }
                    return;
                }
                final WatchHostRpc.VoiceResponse finalResp = resp;
                Future<?> speakFuture = voiceTurnExecutor.submit(() -> {
                    if (watchTurnGen.get() == gen) deliverAssistantResponse(finalResp, sendText);
                });
                waited = awaitWithBargeIn(recorder, block, noiseFloor, local, speakFuture::isDone);
                if (waited.aborted) return;
                if (waited.bargeInSession != null) {
                    wakeSession = waited.bargeInSession;
                    continue;
                }
                if (!resp.conversationId.isEmpty()) {
                    convId = resp.conversationId;
                    if (!resp.dispatchedTaskTitle.isEmpty()) taskTitle = resp.dispatchedTaskTitle;
                }
                if (resp.sessionEnded || WakeWordMatcher.isCloseCommand(text)) break;
            }
        } finally {
            if (wakeSession != null) wakeSession.release();
            voiceTriggeredSession = false;
            finishCurrentCaptureRequested = false;
            WatchSessionHub.publishAudioLevel(0f);
        }
        publishIdlePhase("");
    }

    /**
     * Uyanma sözcüğünü yakalayan akışı kesmeden sürdürür; yalnızca "Hey Sovra" denip susulduysa
     * ton çalınır ve komut taze bir akışla canlı dinlenir. İptalde {@code null} döner.
     */
    private String continueLocalWakeUtterance(
            AudioRecord recorder,
            short[] block,
            double noiseFloor,
            SovraLocalStt local,
            SovraLocalStt.Session session,
            WatchSessionHub.Phase phase,
            String label) {
        double floor = noiseFloor;
        int silence = 0;
        int blocks = 0;
        int emptyReads = 0;
        String cmd = localCommandPart(session.text());
        boolean commandStarted = !cmd.isEmpty();
        boolean lockActive = isSpeakerLockActiveForVoice();
        int speakerState = lockActive ? 0 : 1; // 0=bekliyor, 1=sahip
        Future<Boolean> speakerVerifyFuture = null;
        boolean trailingCheckPending = false;
        TrailingSpeakerTracker tracker = new TrailingSpeakerTracker();
        String lastShown = (!lockActive || speakerState == 1)
                ? publishLocalPartial(cmd, null, phase, label)
                : null;
        lastUtterancePcm = null;
        // Sahip-ses doğrulaması için komut sesi: yalnız etkin konuşmada tampon kopyası (≤12 sn).
        java.io.ByteArrayOutputStream voicePcm = new java.io.ByteArrayOutputStream(64 * 1024);
        try {
            while (true) {
                if (isLocalCaptureAborted()) return null;
                if (!lockActive && isSpeakerLockActiveForVoice()) {
                    lockActive = true;
                    speakerState = 0;
                    tracker.reset();
                }
                int read = recorder.read(block, 0, block.length);
                if (read <= 0) {
                    if (read < 0 || ++emptyReads > 50) return null;
                    continue;
                }
                double rms = WatchAudioUtils.computeRms(block, read);
                double threshold = WatchAudioUtils.adaptiveThreshold(floor, MIN_SPEECH_RMS * 0.90);
                WatchSessionHub.publishAudioLevel(WatchAudioUtils.normalizeLevel(rms, floor));
                session.accept(block, read);
                WatchAudioUtils.appendCappedPcm(voicePcm, block, read, WatchHostRpc.MAX_COMMAND_VOICE_PCM_BYTES);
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
                            Log.i(TAG, "Post-wake audio rejected as foreign speaker; falling back to bare wake");
                            publishLocalPartial("", lastShown, phase, label);
                            commandStarted = false;
                            break;
                        }
                        speakerState = 1;
                        tracker.onOwnerVerified(cmd, voicePcm.size());
                        lastShown = publishLocalPartial(cmd, lastShown, phase, label);
                    } else if (speakerState == 1 && trailingCheckPending) {
                        trailingCheckPending = false;
                        if (tracker.onTrailingResult(owner, cmd, voicePcm.size())) {
                            Log.i(TAG, "Post-wake trailing audio switched to foreign speaker; returning owner utterance");
                            String ownerText = tracker.getLastOwnerText();
                            publishLocalPartial(ownerText, lastShown, phase, label);
                            finishCurrentCaptureRequested = false;
                            lastUtterancePcm = tracker.trimmedOwnerPcm(voicePcm.toByteArray());
                            return ownerText;
                        }
                        if (!owner && tracker.getLastOwnerText().isEmpty()) {
                            Log.i(TAG, "Post-wake trailing audio foreign before owner words; falling back to bare wake");
                            publishLocalPartial("", lastShown, phase, label);
                            commandStarted = false;
                            break;
                        }
                    } else {
                        trailingCheckPending = false;
                    }
                }

                if (!lockActive || (speakerState == 1 && !tracker.hasTrailingForeign())) {
                    lastShown = publishLocalPartial(cmd, lastShown, phase, label);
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

                boolean finishNow = finishCurrentCaptureRequested;
                if (commandStarted
                        && (finishNow
                                || silence >= LOCAL_CMD_SILENCE_BLOCKS
                                || (silence >= 3 && session.isEndpoint())
                                || blocks >= CMD_MAX_BLOCKS)) {
                    byte[] capturedPcm = voicePcm.toByteArray();
                    if (lockActive && speakerState == 0) {
                        boolean owner = false;
                        if (speakerVerifyFuture != null) {
                            try {
                                owner = Boolean.TRUE.equals(
                                        speakerVerifyFuture.get(1_500L, TimeUnit.MILLISECONDS));
                            } catch (Throwable ignored) {
                                owner = true;
                            }
                            speakerVerifyFuture = null;
                            trailingCheckPending = false;
                        } else if (capturedPcm.length >= TrailingSpeakerTracker.MIN_END_VERIFY_BYTES) {
                            owner = hostRpc.verifySpeaker(tailPcmSlice(capturedPcm, 96_000));
                        } else {
                            Log.i(TAG, "Post-wake utterance too short to verify (<0.4s, bytes="
                                    + capturedPcm.length + "); rejecting under speaker lock");
                            owner = false;
                        }
                        if (!owner) {
                            Log.i(TAG, "Finished post-wake utterance rejected as foreign/unverified speaker; falling back to bare wake");
                            publishLocalPartial("", lastShown, phase, label);
                            commandStarted = false;
                            break;
                        }
                        speakerState = 1;
                    }
                    if (lockActive
                            && speakerState == 1
                            && tracker.hasTrailingForeign()
                            && !tracker.getLastOwnerText().isEmpty()) {
                        String ownerText = tracker.getLastOwnerText();
                        publishLocalPartial(ownerText, lastShown, phase, label);
                        finishCurrentCaptureRequested = false;
                        lastUtterancePcm = tracker.trimmedOwnerPcm(capturedPcm);
                        return ownerText;
                    }
                    String fin = localCommandPart(session.finish());
                    if (fin.isEmpty()) fin = cmd;
                    publishLocalPartial(fin, lastShown, phase, label);
                    finishCurrentCaptureRequested = false;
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
        }
        finishCurrentCaptureRequested = false;
        Log.i(TAG, "Local bare wake; listening for the command live");
        if (activeClaim != null && !awaitWatchClaim()) {
            // Telefon daha net duydu: saat sessizce çekilir.
            Log.i(TAG, "Bare wake yielded to another device");
            WatchMainActivity.wakeYieldedAtMs = System.currentTimeMillis();
            activeClaim = null;
            return null;
        }
        speaker.playWakeChimeBlocking();
        drainRecorder(recorder, block, 180L);
        if (isLocalCaptureAborted()) return null;
        return captureLocalUtterance(recorder, block, noiseFloor, local, CMD_START_WAIT_BLOCKS, phase, label);
    }

    /** Yeni bir akışla tek bir sözlü komutu canlı yazıya döker; konuşma yoksa boş, iptalde {@code null}. */
    private String captureLocalUtterance(
            AudioRecord recorder,
            short[] block,
            double noiseFloor,
            SovraLocalStt local,
            int startWaitBlocks,
            WatchSessionHub.Phase phase,
            String label) {
        SovraLocalStt.Session session = local.newSession();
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
        final boolean lockActive = isSpeakerLockActiveForVoice();
        int speakerState = lockActive ? 0 : 1; // 0=bekliyor, 1=sahip, -1=yabancı
        Future<Boolean> speakerVerifyFuture = null;
        boolean trailingCheckPending = false;
        TrailingSpeakerTracker tracker = new TrailingSpeakerTracker();
        int foreignSkips = 0;
        final long foreignWaitDeadlineMs =
                System.currentTimeMillis() + Math.max(9_000L, startWaitBlocks * 100L + 3_500L);
        // Sahip-ses doğrulaması için komut sesi: yalnız etkin konuşmada tampon kopyası (≤12 sn).
        java.io.ByteArrayOutputStream voicePcm = new java.io.ByteArrayOutputStream(64 * 1024);
        try {
            while (true) {
                if (isLocalCaptureAborted()) return null;
                int read = recorder.read(block, 0, block.length);
                if (read <= 0) {
                    if (read < 0 || ++emptyReads > 50) return null;
                    continue;
                }
                double rms = WatchAudioUtils.computeRms(block, read);
                double threshold = WatchAudioUtils.adaptiveThreshold(floor, MIN_SPEECH_RMS * 0.90);
                WatchSessionHub.publishAudioLevel(WatchAudioUtils.normalizeLevel(rms, floor));
                session.accept(block, read);
                WatchAudioUtils.appendCappedPcm(voicePcm, block, read, WatchHostRpc.MAX_COMMAND_VOICE_PCM_BYTES);
                String cmd = localCommandPart(session.text());
                boolean meaningful = !cmd.isEmpty();

                // Erken ve kayan ses doğrulama sonucunu kontrol et (ekrana yazı yalnız sahip doğrulandıysa çıkar).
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
                            lastShown = publishLocalPartial(cmd, lastShown, phase, label);
                        } else {
                            Log.i(TAG, "Live utterance rejected as foreign speaker; hiding transcript and continuing");
                            lastShown = publishLocalPartial("", lastShown, phase, label);
                        }
                    } else if (speakerState == 1 && trailingCheckPending) {
                        trailingCheckPending = false;
                        if (tracker.onTrailingResult(owner, cmd, voicePcm.size())) {
                            Log.i(TAG, "Trailing audio switched to foreign speaker; returning owner utterance");
                            String ownerText = tracker.getLastOwnerText();
                            publishLocalPartial(ownerText, lastShown, phase, label);
                            finishCurrentCaptureRequested = false;
                            lastUtterancePcm = tracker.trimmedOwnerPcm(voicePcm.toByteArray());
                            return ownerText;
                        }
                        if (!owner && tracker.getLastOwnerText().isEmpty()) {
                            Log.i(TAG, "Trailing audio foreign before owner words; treating as foreign speaker");
                            speakerState = -1;
                            tracker.reset();
                            lastShown = publishLocalPartial("", lastShown, phase, label);
                        }
                    } else {
                        trailingCheckPending = false;
                    }
                }

                if (speakerState == 1 && !tracker.hasTrailingForeign()) {
                    lastShown = publishLocalPartial(cmd, lastShown, phase, label);
                }
                if (!started) {
                    waitBlocks++;
                    if (rms >= threshold || meaningful) {
                        started = true;
                        silence = 0;
                    } else {
                        // Konuşma başlamadan önceki sessizlik doğrulama sesine katılmaz.
                        voicePcm.reset();
                        floor = WatchAudioUtils.updateNoiseFloor(floor, rms);
                        if (waitBlocks >= startWaitBlocks || finishCurrentCaptureRequested) {
                            finishCurrentCaptureRequested = false;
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

                // Kilit açıkken ~0.75 sn konuşma birikince arka planda hızlıca ses sahibini doğrula.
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

                // Yabancı ses kesinleştiyse: hızlıca sıfırlayıp sahibi dinlemeye dön (kör nokta yok).
                if (speakerState == -1) {
                    boolean finishRequested = finishCurrentCaptureRequested;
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
                            finishCurrentCaptureRequested = false;
                            return "";
                        }
                    }
                    continue;
                }

                if (finishCurrentCaptureRequested
                        || blocks >= CMD_MAX_BLOCKS
                        || (meaningful
                                && (silence >= LOCAL_CMD_SILENCE_BLOCKS
                                        || (silence >= 3 && session.isEndpoint())))) {
                    byte[] capturedPcm = voicePcm.toByteArray();
                    // Konuşma kısa sürdüyse veya erken doğrulama bitmediyse ekrana yazmadan önce doğrula.
                    if (lockActive && speakerState == 0) {
                        boolean owner = false;
                        if (speakerVerifyFuture != null) {
                            try {
                                owner = Boolean.TRUE.equals(
                                        speakerVerifyFuture.get(1_500L, TimeUnit.MILLISECONDS));
                            } catch (Throwable ignored) {
                                owner = true;
                            }
                            speakerVerifyFuture = null;
                            trailingCheckPending = false;
                        } else if (capturedPcm.length >= TrailingSpeakerTracker.MIN_END_VERIFY_BYTES) {
                            owner = hostRpc.verifySpeaker(tailPcmSlice(capturedPcm, 96_000));
                        } else {
                            Log.i(TAG, "Finished utterance too short to verify (<0.4s, bytes="
                                    + capturedPcm.length + "); rejecting under speaker lock");
                            owner = false;
                        }
                        if (!owner) {
                            Log.i(TAG, "Finished utterance rejected as foreign/unverified speaker; staying in listening mode");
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
                            boolean finishRequested = finishCurrentCaptureRequested;
                            finishCurrentCaptureRequested = false;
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
                            && !tracker.getLastOwnerText().isEmpty()) {
                        String ownerText = tracker.getLastOwnerText();
                        publishLocalPartial(ownerText, lastShown, phase, label);
                        finishCurrentCaptureRequested = false;
                        lastUtterancePcm = tracker.trimmedOwnerPcm(capturedPcm);
                        return ownerText;
                    }
                    String fin = localCommandPart(session.finish());
                    if (fin.isEmpty()) fin = cmd;
                    publishLocalPartial(fin, lastShown, phase, label);
                    finishCurrentCaptureRequested = false;
                    lastUtterancePcm = fin.isEmpty() ? null : capturedPcm;
                    return fin;
                }
                if (!meaningful && silence >= 10) {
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
        }
    }

    private boolean processWakeCheckResult(
            AudioRecord recorder,
            short[] block,
            WatchHostRpc.VoiceResponse resp,
            String b64,
            double noiseFloor,
            Deque<byte[]> carryBlocks,
            int carryVoicedBlocks) {
        if (stopRequested || manualListenRequested || resp == null) return false;
        if (!resp.ok) {
            Log.w(TAG, "wake-check RPC unsuccessful: " + resp.error);
            if (resp.offline) publishIdlePhase(resp.error);
            return false;
        }

        WakeWordMatcher.MatchResult localMatch = WakeWordMatcher.match(resp.transcript);
        boolean wakeDetected = resp.wakeDetected || localMatch.matched;
        Log.i(TAG, "wake-check result wakeDetected=" + wakeDetected
                + " serverWake=" + resp.wakeDetected
                + " localWake=" + localMatch.matched
                + " transcriptLen=" + resp.transcript.length());
        if (!wakeDetected) return false;

        // "Hey Sovra" yakalandı: saatin AMOLED ekranını hemen yak ve asistan arayüzünü öne getir!
        wakeScreenBright(14_000L);
        bringWatchUiToFront("Hey Sovra", true);

        String commandText = !resp.commandText.isEmpty() ? resp.commandText : localMatch.commandText;
        if (!resp.reply.isEmpty()) {
            suppressMicUntilMs = System.currentTimeMillis() + 60_000L;
            speaker.playWakeChimeBlocking();
            String effectiveCmd = !commandText.isEmpty() ? commandText : resp.transcript;
            boolean allowFollowup = !resp.sessionEnded && !WakeWordMatcher.isCloseCommand(effectiveCmd);
            deliverAssistantResponse(resp, effectiveCmd);
            if (allowFollowup && !stopRequested && !manualListenRequested) {
                String nextTarget = !resp.conversationId.isEmpty() ? resp.conversationId : "";
                String nextTitle = !resp.dispatchedTaskTitle.isEmpty() ? resp.dispatchedTaskTitle : "";
                runFollowupLoop(recorder, block, noiseFloor, nextTarget, nextTitle);
            } else {
                publishIdlePhase("");
            }
            return true;
        }

        if (!commandText.isEmpty() && !b64.isEmpty()) {
            suppressMicUntilMs = System.currentTimeMillis() + 60_000L;
            speaker.playWakeChimeBlocking();
            currentTranscript = commandText;
            publishPhase(WatchSessionHub.Phase.THINKING, "Düşünüyor…");
            WatchHostRpc.VoiceResponse cmdResp =
                    hostRpc.processVoiceClip(b64, SAMPLE_RATE, "command", prefs.isSpeakRepliesEnabled(), "");
            if (cmdResp.ok && !cmdResp.reply.isEmpty()) {
                boolean allowFollowup = !cmdResp.sessionEnded && !WakeWordMatcher.isCloseCommand(commandText);
                deliverAssistantResponse(cmdResp, commandText);
                if (allowFollowup && !stopRequested && !manualListenRequested) {
                    String nextTarget = !cmdResp.conversationId.isEmpty() ? cmdResp.conversationId : "";
                    String nextTitle = !cmdResp.dispatchedTaskTitle.isEmpty() ? cmdResp.dispatchedTaskTitle : "";
                    runFollowupLoop(recorder, block, noiseFloor, nextTarget, nextTitle);
                } else {
                    publishIdlePhase("");
                }
            } else {
                suppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
                publishPhase(
                        WatchSessionHub.Phase.ERROR,
                        cmdResp.error.isEmpty() ? "Yanıt alınamadı" : cmdResp.error);
            }
            return true;
        }

        // Yalnızca "Hey Sovra" denildi: kullanıcı RPC sırasında konuşmaya devam ettiyse ilk kelimesini koru!
        List<byte[]> seedAudio = null;
        if (carryVoicedBlocks >= 2 && carryBlocks != null && !carryBlocks.isEmpty()) {
            seedAudio = new java.util.ArrayList<>(carryBlocks);
        }
        runCommandSession(recorder, block, noiseFloor, true, "", "", seedAudio);
        return true;
    }

    private void runCommandSession(
            AudioRecord recorder,
            short[] block,
            double noiseFloor,
            boolean playChime,
            String targetConvId,
            String targetTaskTitle,
            List<byte[]> initialCarryBlocks) {
        ensureWakeLockHeld();
        cancelCurrentCaptureRequested = false;
        finishCurrentCaptureRequested = false;

        String listenLabel = (targetTaskTitle != null && !targetTaskTitle.isEmpty())
                ? ("Geliştir: " + targetTaskTitle)
                : "Seni dinliyorum…";
        publishPhase(WatchSessionHub.Phase.LISTENING, listenLabel);

        boolean hasPreSpokenCarry = initialCarryBlocks != null && !initialCarryBlocks.isEmpty();
        if (playChime && !hasPreSpokenCarry) {
            suppressMicUntilMs = System.currentTimeMillis() + 1_500L;
            speaker.playWakeChimeBlocking();
            drainRecorder(recorder, block, 180L);
        } else if (playChime) {
            speaker.vibrateTick();
        }
        suppressMicUntilMs = 0L;

        byte[] captured = captureSpeechClip(recorder, block, noiseFloor, CMD_START_WAIT_BLOCKS, initialCarryBlocks);
        WatchSessionHub.publishAudioLevel(0f);

        if (stopRequested || cancelCurrentCaptureRequested) {
            cancelCurrentCaptureRequested = false;
            publishIdlePhase("");
            return;
        }
        if (captured == null) {
            publishIdlePhase("Ses algılanmadı");
            return;
        }

        byte[] normalized = WatchAudioUtils.normalizeQuietPcm16(captured);
        String b64 = Base64.encodeToString(normalized, Base64.NO_WRAP);
        if (b64.length() > WatchHostRpc.MAX_PCM_BASE64_LENGTH) {
            publishPhase(WatchSessionHub.Phase.ERROR, "Ses kaydı çok uzun");
            return;
        }

        publishPhase(WatchSessionHub.Phase.THINKING, "Düşünüyor…");
        WatchHostRpc.VoiceResponse resp = hostRpc.processVoiceClip(
                b64, SAMPLE_RATE, "command", prefs.isSpeakRepliesEnabled(), targetConvId);

        if (stopRequested || manualListenRequested) return;
        if (!resp.ok) {
            publishPhase(
                    resp.offline ? WatchSessionHub.Phase.OFFLINE : WatchSessionHub.Phase.ERROR,
                    resp.error.isEmpty() ? "Yanıt alınamadı" : resp.error);
            if (resp.offline && prefs.isSpeakRepliesEnabled()) {
                speakBlocking("", "", "Bilgisayarına şu an ulaşılamıyor.");
            }
            return;
        }

        WakeWordMatcher.MatchResult bareWake = WakeWordMatcher.match(resp.transcript);
        if (bareWake.matched && bareWake.commandText.isEmpty()) {
            // Kullanıcı tekrar yalnızca "Hey Sovra" dediyse bir kez daha dinle.
            runCommandSession(recorder, block, noiseFloor, true, targetConvId, targetTaskTitle, null);
            return;
        }

        String userSpoken = !resp.commandText.isEmpty() ? resp.commandText : resp.transcript;
        deliverAssistantResponse(resp, userSpoken);

        boolean allowFollowup = !resp.sessionEnded && !WakeWordMatcher.isCloseCommand(userSpoken);
        if (allowFollowup && !stopRequested && !manualListenRequested) {
            // Eğer bir görev başlatıldı veya güncellendiyse sonraki devam cümlesinde o görev bağlamda hazır kalır.
            String nextTarget = !resp.conversationId.isEmpty() ? resp.conversationId : targetConvId;
            String nextTitle = !resp.dispatchedTaskTitle.isEmpty() ? resp.dispatchedTaskTitle : targetTaskTitle;
            runFollowupLoop(recorder, block, noiseFloor, nextTarget, nextTitle);
        } else {
            publishIdlePhase("");
        }
    }

    private void runFollowupLoop(
            AudioRecord recorder,
            short[] block,
            double noiseFloor,
            String activeConvId,
            String activeTaskTitle) {
        String currentTargetId = activeConvId == null ? "" : activeConvId;
        String currentTargetTitle = activeTaskTitle == null ? "" : activeTaskTitle;

        for (int turn = 0;
                turn < MAX_FOLLOWUP_TURNS && !stopRequested && !manualListenRequested && !cancelCurrentCaptureRequested;
                turn++) {
            ensureWakeLockHeld();
            drainRecorder(recorder, block, 180L);
            suppressMicUntilMs = 0L;
            finishCurrentCaptureRequested = false;

            publishPhase(WatchSessionHub.Phase.FOLLOWUP_LISTEN, "Devam edebilirsin…");
            byte[] captured = captureSpeechClip(recorder, block, noiseFloor, FOLLOWUP_START_WAIT_BLOCKS, null);
            WatchSessionHub.publishAudioLevel(0f);

            if (stopRequested || manualListenRequested || cancelCurrentCaptureRequested) {
                cancelCurrentCaptureRequested = false;
                return;
            }
            if (captured == null) {
                break;
            }

            byte[] normalized = WatchAudioUtils.normalizeQuietPcm16(captured);
            String b64 = Base64.encodeToString(normalized, Base64.NO_WRAP);
            if (b64.length() > WatchHostRpc.MAX_PCM_BASE64_LENGTH) break;

            publishPhase(WatchSessionHub.Phase.THINKING, "Düşünüyor…");
            WatchHostRpc.VoiceResponse resp = hostRpc.processVoiceClip(
                    b64, SAMPLE_RATE, "command", prefs.isSpeakRepliesEnabled(), currentTargetId);
            if (!resp.ok) {
                publishPhase(WatchSessionHub.Phase.ERROR, resp.error);
                return;
            }

            String userSpoken = !resp.commandText.isEmpty() ? resp.commandText : resp.transcript;
            deliverAssistantResponse(resp, userSpoken);

            if (!resp.conversationId.isEmpty()) {
                currentTargetId = resp.conversationId;
                currentTargetTitle = resp.dispatchedTaskTitle;
            }

            if (resp.sessionEnded || WakeWordMatcher.isCloseCommand(userSpoken)) {
                break;
            }
        }
        publishIdlePhase("");
    }

    private byte[] captureSpeechClip(
            AudioRecord recorder,
            short[] block,
            double initialNoiseFloor,
            int maxWaitBlocks,
            List<byte[]> initialCarryBlocks) {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 10);
        Deque<byte[]> preRoll = new ArrayDeque<>(PRE_ROLL_BLOCKS + 1);
        double floor = initialNoiseFloor;
        boolean started = false;
        int waitBlocks = 0;
        int silenceBlocks = 0;
        int recordedBlocks = 0;

        if (initialCarryBlocks != null && !initialCarryBlocks.isEmpty()) {
            started = true;
            for (byte[] chunk : initialCarryBlocks) {
                if (chunk != null && chunk.length > 0) {
                    buf.write(chunk, 0, chunk.length);
                    recordedBlocks++;
                }
            }
        }

        while (!stopRequested && !cancelCurrentCaptureRequested) {
            if (manualListenRequested) return null;
            int read = recorder.read(block, 0, block.length);
            if (read <= 0) continue;

            double rms = WatchAudioUtils.computeRms(block, read);
            double threshold = WatchAudioUtils.adaptiveThreshold(floor, MIN_SPEECH_RMS * 0.90);
            WatchSessionHub.publishAudioLevel(WatchAudioUtils.normalizeLevel(rms, floor));
            byte[] pcm = WatchAudioUtils.shortsToLittleEndianBytes(block, read);

            if (!started) {
                waitBlocks++;
                if (rms >= threshold) {
                    started = true;
                    for (byte[] prior : preRoll) buf.write(prior, 0, prior.length);
                    preRoll.clear();
                    buf.write(pcm, 0, pcm.length);
                    recordedBlocks = 1;
                } else {
                    floor = WatchAudioUtils.updateNoiseFloor(floor, rms);
                    if (preRoll.size() >= PRE_ROLL_BLOCKS) preRoll.removeFirst();
                    preRoll.addLast(pcm);
                    if (finishCurrentCaptureRequested || waitBlocks >= maxWaitBlocks) {
                        break;
                    }
                }
            } else {
                buf.write(pcm, 0, pcm.length);
                recordedBlocks++;
                if (rms >= threshold * 0.72) {
                    silenceBlocks = 0;
                } else {
                    silenceBlocks++;
                }
                if (finishCurrentCaptureRequested
                        || silenceBlocks >= CMD_SILENCE_BLOCKS
                        || recordedBlocks >= CMD_MAX_BLOCKS) {
                    break;
                }
            }
        }

        finishCurrentCaptureRequested = false;
        if (stopRequested || cancelCurrentCaptureRequested) return null;
        byte[] out = buf.toByteArray();
        if (!started || out.length < SAMPLE_RATE / 2) return null;
        return out;
    }

    private void deliverAssistantResponse(WatchHostRpc.VoiceResponse resp, String userSpoken) {
        if (userSpoken != null && !userSpoken.isEmpty()) {
            currentTranscript = userSpoken;
            prefs.setLastTranscript(userSpoken);
        }
        if (!resp.reply.isEmpty()) {
            currentReply = resp.reply;
            prefs.setLastReply(resp.reply);
        }
        String badge = resp.buildActionBadge();
        if (!badge.isEmpty()) {
            currentActionBadge = badge;
            prefs.setLastActionBadge(badge);
        }
        if (!resp.conversationId.isEmpty()) {
            prefs.setLastConversationId(resp.conversationId);
        }
        if (!resp.trackedTasks.isEmpty()) {
            cachedTasks = resp.trackedTasks;
        }
        prefs.setLastError("");

        if (resp.remoteMode) {
            // TV kumanda turu: okumadan kısa titreşimle onayla, hemen sonraki komutu dinle.
            speaker.vibrateTick();
            publishPhase(WatchSessionHub.Phase.STANDBY, resp.reply);
            return;
        }
        if (prefs.isSpeakRepliesEnabled() && (!resp.audioBase64.isEmpty() || !resp.reply.isEmpty())) {
            publishPhase(WatchSessionHub.Phase.SPEAKING, "Yanıtlıyor…");
            speakBlocking(resp.audioBase64, resp.audioMimeType, resp.reply);
        }
    }

    private void handleIncomingTaskAnnouncement(
            String messageId,
            String projectName,
            String taskTitle,
            String conversationId,
            String summaryText,
            String audioBase64,
            String audioMimeType) {
        if (stopRequested || !prefs.isAnnounceTasksEnabled()) return;
        String cleanText = summaryText == null ? "" : summaryText.trim();
        String cleanAudio = audioBase64 == null ? "" : audioBase64.trim();
        if (cleanText.isEmpty() && cleanAudio.isEmpty()) return;

        String dedupKey = (messageId != null && !messageId.trim().isEmpty())
                ? messageId.trim()
                : (conversationId + "::" + cleanText);
        synchronized (recentAnnouncementIds) {
            if (recentAnnouncementIds.contains(dedupKey)) return;
            while (recentAnnouncementIds.size() >= MAX_RECENT_ANNOUNCEMENTS) {
                recentAnnouncementIds.removeFirst();
            }
            recentAnnouncementIds.addLast(dedupKey);
        }

        WatchSessionHub.Phase activePhase = WatchSessionHub.getSnapshot().phase;
        if (activePhase == WatchSessionHub.Phase.LISTENING || activePhase == WatchSessionHub.Phase.THINKING) {
            // Kullanıcı tam o anda konuşurken sözünü kesme; bildirimi sessizce göster.
            postTaskAlertNotification(projectName, taskTitle, cleanText, conversationId, false);
            return;
        }

        ensureWakeLockHeld();
        String badge = "Bitti · " + (projectName == null || projectName.isEmpty() ? "Görev" : projectName)
                + (taskTitle == null || taskTitle.isEmpty() ? "" : " · " + taskTitle);
        currentActionBadge = badge;
        if (!cleanText.isEmpty()) {
            currentReply = cleanText;
            prefs.setLastReply(cleanText);
        }
        prefs.setLastActionBadge(badge);
        if (conversationId != null && !conversationId.isEmpty()) {
            prefs.setLastConversationId(conversationId);
        }

        wakeScreenBright(16_000L);
        postTaskAlertNotification(projectName, taskTitle, cleanText, conversationId, true);
        bringWatchUiToFront(badge, false);

        suppressMicUntilMs = System.currentTimeMillis() + 65_000L;
        publishPhase(WatchSessionHub.Phase.TASK_DONE, "Görev tamamlandı");
        speaker.playTaskCompletedChimeBlocking();

        if (prefs.isSpeakRepliesEnabled()) {
            publishPhase(WatchSessionHub.Phase.SPEAKING, "Görev özeti okunuyor…");
            speakBlocking(cleanAudio, audioMimeType, cleanText);
        }

        // Biten görevi hemen sesle geliştirebilmesi için hedef göreve kilitli dinleme penceresi aç!
        if (conversationId != null && !conversationId.trim().isEmpty() && !stopRequested) {
            pendingTargetConversationId = conversationId.trim();
            pendingTargetTaskTitle = taskTitle == null ? "" : taskTitle.trim();
            manualListenRequested = false;
            publishPhase(
                    WatchSessionHub.Phase.TASK_DONE,
                    "Geliştirmek için küreye dokun veya Hey Sovra de");
        } else {
            publishIdlePhase("");
        }

        if (hostRpc != null) {
            hostRpc.refreshTrackedTasks();
        }
    }

    private void speakBlocking(String audioBase64, String mimeType, String fallbackText) {
        if (speaker == null) return;
        suppressMicUntilMs = System.currentTimeMillis() + 65_000L;
        boolean hasRealWavWave = audioBase64 != null && !audioBase64.trim().isEmpty();
        CountDownLatch latch = new CountDownLatch(1);
        speaker.playReplyOrFallback(audioBase64, mimeType, fallbackText, latch::countDown);
        try {
            while (!latch.await(120, TimeUnit.MILLISECONDS)) {
                if (stopRequested || cancelCurrentCaptureRequested || manualListenRequested) {
                    speaker.stopCurrent();
                    break;
                }
                if (!hasRealWavWave) {
                    float wave = 0.28f + 0.34f * (float) Math.abs(Math.sin(System.currentTimeMillis() / 170.0));
                    WatchSessionHub.publishAudioLevel(wave);
                }
            }
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        } finally {
            WatchSessionHub.publishAudioLevel(0f);
            suppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
        }
    }

    private void drainRecorder(AudioRecord recorder, short[] scratch, long durationMs) {
        long until = System.currentTimeMillis() + durationMs;
        while (System.currentTimeMillis() < until && !stopRequested) {
            int r = recorder.read(scratch, 0, Math.min(scratch.length, SAMPLE_RATE / 20));
            if (r <= 0) break;
        }
    }

    @SuppressWarnings("deprecation")
    private void wakeScreenBright(long timeoutMs) {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            if (screenWakeLock == null) {
                screenWakeLock = pm.newWakeLock(
                        PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP,
                        "SovraWatch:ScreenWake");
                screenWakeLock.setReferenceCounted(false);
            }
            screenWakeLock.acquire(timeoutMs);
        } catch (Throwable ignored) {
        }
    }

    private void bringWatchUiToFront(String reason, boolean postWakeFallbackNotif) {
        Intent open = new Intent(this, WatchMainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP
                        | Intent.FLAG_ACTIVITY_CLEAR_TOP)
                .putExtra(WatchMainActivity.EXTRA_OPENED_BY_WAKE, true);
        boolean canOverlay = Settings.canDrawOverlays(this);
        try {
            startActivity(open);
            Log.i(TAG, "Launched WatchMainActivity from background (" + reason + ", overlay=" + canOverlay + ")");
        } catch (RuntimeException error) {
            Log.w(TAG, "Direct activity start blocked (" + reason + "): " + error.getMessage());
        }
        if (postWakeFallbackNotif && !canOverlay) {
            postTransientWakeNotification();
        }
    }

    private void postTransientWakeNotification() {
        Intent open = new Intent(this, WatchMainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(
                this,
                WAKE_POPUP_NOTIF_ID,
                open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notif = new NotificationCompat.Builder(this, CHANNEL_ALERTS)
                .setSmallIcon(R.drawable.ic_sovra_watch)
                .setContentTitle("Hey Sovra")
                .setContentText("Seni dinliyorum…")
                .setContentIntent(pi)
                .setFullScreenIntent(pi, true)
                .setAutoCancel(true)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .build();
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) {
            try {
                nm.notify(WAKE_POPUP_NOTIF_ID, notif);
                main.postDelayed(() -> {
                    try {
                        nm.cancel(WAKE_POPUP_NOTIF_ID);
                    } catch (Throwable ignored) {
                    }
                }, 2_200L);
            } catch (RuntimeException ignored) {
            }
        }
    }

    private void postTaskAlertNotification(
            String projectName,
            String taskTitle,
            String summaryText,
            String conversationId,
            boolean fullScreenWake) {
        Intent open = new Intent(this, WatchMainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (conversationId != null && !conversationId.isEmpty()) {
            open.putExtra(EXTRA_TARGET_CONV_ID, conversationId);
            open.putExtra(EXTRA_TARGET_TASK_TITLE, taskTitle == null ? "" : taskTitle);
        }
        PendingIntent pi = PendingIntent.getActivity(
                this,
                ALERT_NOTIF_ID,
                open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        String title = (projectName != null && !projectName.isEmpty())
                ? (projectName + " · Görev Tamamlandı")
                : "Sovra · Görev Tamamlandı";
        String body = (summaryText != null && !summaryText.isEmpty())
                ? summaryText
                : (taskTitle != null ? taskTitle : "Görev tamamlandı, geliştirmek için dokun.");

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ALERTS)
                .setSmallIcon(R.drawable.ic_sovra_watch)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setContentIntent(pi)
                .setAutoCancel(true)
                .setCategory(NotificationCompat.CATEGORY_STATUS)
                .setPriority(NotificationCompat.PRIORITY_HIGH);

        if (fullScreenWake) {
            builder.setFullScreenIntent(pi, true);
        }

        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) {
            try {
                nm.notify(ALERT_NOTIF_ID, builder.build());
            } catch (RuntimeException ignored) {
            }
        }
    }

    private Notification buildOngoingNotification(String subtitle) {
        Intent open = new Intent(this, WatchMainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(
                this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL_ONGOING)
                .setSmallIcon(R.drawable.ic_sovra_watch)
                .setContentTitle("Hey Sovra")
                .setContentText(subtitle)
                .setContentIntent(pi)
                .setOngoing(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build();
    }

    private void publishIdlePhase(String detail) {
        if (!prefs.isWakeEnabled()) {
            publishPhase(WatchSessionHub.Phase.OFF, "Arka plan dinleme kapalı");
            return;
        }
        if (WatchHostRpc.CONN_UNPAIRED.equals(hostConnectionMode) && prefs.loadHosts().isEmpty()) {
            publishPhase(
                    WatchSessionHub.Phase.UNPAIRED,
                    detail != null && !detail.isEmpty() ? detail : "Telefonda Sovra'yı açıp eşitle");
            return;
        }
        if (!hostConnected && WatchHostRpc.CONN_OFFLINE.equals(hostConnectionMode)) {
            publishPhase(
                    WatchSessionHub.Phase.OFFLINE,
                    detail != null && !detail.isEmpty() ? detail : "Bilgisayar bekleniyor…");
            return;
        }
        String label = !hostDisplayName.isEmpty()
                ? (hostDisplayName + " · Hey Sovra Hazır")
                : "Hey Sovra Hazır";
        publishPhase(WatchSessionHub.Phase.STANDBY, label);
    }

    private void publishPhase(WatchSessionHub.Phase phase, String statusLine) {
        if (phase == WatchSessionHub.Phase.STANDBY && screenWakeLock != null && screenWakeLock.isHeld()) {
            // Konuşma bitti: ekranı uyandırma kilidini hemen bırak (zaman aşımını beklemeden).
            try {
                screenWakeLock.release();
            } catch (RuntimeException ignored) {
            }
        }
        WatchSessionHub.publishSnapshot(new WatchSessionHub.Snapshot(
                phase,
                running,
                hostConnected,
                hostConnectionMode,
                hostDisplayName,
                statusLine,
                currentTranscript,
                currentReply,
                currentActionBadge,
                pendingTargetTaskTitle,
                0f,
                cachedTasks));
    }

    // Sürekli ortam sesi (TV/müzik) algılanınca yükseltilmiş eşik bir süre korunur; aksi halde
    // ses anlık düştüğünde eşik saniyeler içinde iner ve uyanma modeli yine durmadan çalışırdı.
    private static final long AMBIENT_HOLD_BASE_MS = 30_000L;
    private static final long AMBIENT_HOLD_MAX_MS = 5 * 60_000L;
    private static final int AMBIENT_QUIET_RELEASE_BLOCKS = 30; // 3 sn gerçek sessizlik
    private double ambientHoldFloor = 0.0;
    private long ambientHoldUntilMs = 0L;
    private int ambientStrikes = 0;
    private int ambientQuietBlocks = 0;

    private static final long AMBIENT_WINDOW_MS = 10_000L;
    private static final int AMBIENT_WINDOW_ACTIVE_BLOCKS = 50; // 10 sn'de 5 sn model çalışması
    private long ambientWindowStartMs = 0L;
    private int ambientWindowActiveBlocks = 0;
    private double ambientWindowRmsSum = 0.0;

    /** Model çalıştığı her blokta çağrılır; pencerede eşik aşıldıysa true döner. */
    private boolean noteModelActive(double rms) {
        long now = System.currentTimeMillis();
        if (now - ambientWindowStartMs > AMBIENT_WINDOW_MS) {
            ambientWindowStartMs = now;
            ambientWindowActiveBlocks = 0;
            ambientWindowRmsSum = 0.0;
        }
        ambientWindowActiveBlocks++;
        ambientWindowRmsSum += rms;
        return ambientWindowActiveBlocks >= AMBIENT_WINDOW_ACTIVE_BLOCKS;
    }

    private double ambientWindowMeanRms() {
        return ambientWindowActiveBlocks > 0 ? ambientWindowRmsSum / ambientWindowActiveBlocks : 0.0;
    }

    private void resetAmbientWindow() {
        ambientWindowStartMs = System.currentTimeMillis();
        ambientWindowActiveBlocks = 0;
        ambientWindowRmsSum = 0.0;
    }

    // Ortam sesiyle (TV) yükseltilmiş taban, telefonla saat arasındaki "kim daha net duydu"
    // puanını da düşürüp sırayı hep telefona veriyordu: puan, ortamdan önceki tabanla hesaplanır.
    private double ambientBaseFloor = 0.0;

    private double scoringFloor(double floor) {
        double f = Math.min(floor, WatchAudioUtils.MAX_NOISE_FLOOR);
        if (ambientBaseFloor > 0.0) f = Math.min(f, ambientBaseFloor);
        return f;
    }

    /** Ortam bekletmesi başlamadan önceki taban (puanlama için) kaydedilir. */
    private void rememberBaseFloor(double floorBeforeAbsorb) {
        if (ambientBaseFloor <= 0.0) ambientBaseFloor = Math.min(floorBeforeAbsorb, WatchAudioUtils.MAX_NOISE_FLOOR);
    }

    private long startAmbientHold(double floor) {
        ambientStrikes = Math.min(ambientStrikes + 1, 8);
        long holdMs = Math.min(AMBIENT_HOLD_MAX_MS, AMBIENT_HOLD_BASE_MS << (ambientStrikes - 1));
        ambientHoldFloor = Math.max(ambientHoldFloor, floor);
        ambientHoldUntilMs = System.currentTimeMillis() + holdMs;
        ambientQuietBlocks = 0;
        return holdMs;
    }

    private void clearAmbientHold() {
        ambientBaseFloor = 0.0;
        ambientHoldFloor = 0.0;
        ambientHoldUntilMs = 0L;
        ambientStrikes = 0;
        ambientQuietBlocks = 0;
    }

    /** Bekleme süresince tabanı ortam seviyesinde tutar; 3 sn gerçek sessizlikte bırakır. */
    private double applyAmbientHold(double floor, double rms) {
        if (ambientHoldFloor <= 0.0) return floor;
        if (rms < ambientHoldFloor * 0.4) {
            if (++ambientQuietBlocks >= AMBIENT_QUIET_RELEASE_BLOCKS) {
                clearAmbientHold();
                return floor;
            }
        } else {
            ambientQuietBlocks = 0;
        }
        if (System.currentTimeMillis() >= ambientHoldUntilMs) {
            // Süre doldu: tabanı serbest bırak ama ses sürerse bir sonraki duraklatma daha uzun sürer.
            ambientHoldFloor = 0.0;
            return floor;
        }
        return Math.max(floor, ambientHoldFloor);
    }

    private static final int LOW_BATTERY_PERCENT = 20;
    private static final long BATTERY_CHECK_INTERVAL_MS = 60_000L;
    private long lastBatteryCheckMs = 0L;
    private boolean lowBatteryNotCharging = false;

    /**
     * Pil %20 altında ve şarjda değilken ekran kapalıysa uyanma modelini çalıştırmaz.
     * Pil durumu dakikada bir okunur (ses döngüsü her 100 ms'de çağırır).
     */
    private boolean isLowBatterySaverActive() {
        long now = System.currentTimeMillis();
        if (now - lastBatteryCheckMs >= BATTERY_CHECK_INTERVAL_MS) {
            lastBatteryCheckMs = now;
            try {
                android.os.BatteryManager bm =
                        (android.os.BatteryManager) getSystemService(Context.BATTERY_SERVICE);
                int level = bm != null
                        ? bm.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY)
                        : 100;
                boolean charging = bm != null && bm.isCharging();
                boolean next = level > 0 && level <= LOW_BATTERY_PERCENT && !charging;
                if (next != lowBatteryNotCharging) {
                    Log.i(TAG, "Low battery saver " + (next ? "on" : "off") + " level=" + level);
                }
                lowBatteryNotCharging = next;
            } catch (RuntimeException ignored) {
                lowBatteryNotCharging = false;
            }
        }
        if (!lowBatteryNotCharging) return false;
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        return pm != null && !pm.isInteractive();
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SovraWatch:WakeVad");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire();
            }
        } catch (Throwable ignored) {
        }
    }

    private void ensureWakeLockHeld() {
        if (wakeLock != null && !wakeLock.isHeld()) {
            try {
                wakeLock.acquire();
            } catch (Throwable ignored) {
            }
        }
    }

    /** Ekran her açıldığında (en çok 3 saatte bir ağa çıkarak) güncellemeyi denetler / kurar. */
    private android.content.BroadcastReceiver updateScreenReceiver;

    private void registerUpdateTriggers() {
        if (updateScreenReceiver != null) return;
        updateScreenReceiver = new android.content.BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                app.orkestra.watch.update.WatchSelfUpdater.maybeCheckAsync(context, false);
            }
        };
        android.content.IntentFilter filter = new android.content.IntentFilter();
        filter.addAction(Intent.ACTION_SCREEN_ON);
        filter.addAction(Intent.ACTION_POWER_CONNECTED);
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                registerReceiver(updateScreenReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(updateScreenReceiver, filter);
            }
        } catch (RuntimeException ignored) {
            updateScreenReceiver = null;
        }
    }

    private void registerNetworkCallback() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    if (hostRpc != null) hostRpc.wakeUp();
                }
            };
            cm.registerDefaultNetworkCallback(networkCallback);
        } catch (Throwable ignored) {
        }
    }

    private void shutdownSelf() {
        stopRequested = true;
        running = false;
        wakeCheckExecutor.shutdownNow();
        voiceTurnExecutor.shutdownNow();
        if (speaker != null) speaker.stopCurrent();
        if (hostRpc != null) hostRpc.shutdown();
        if (screenWakeLock != null && screenWakeLock.isHeld()) {
            try {
                screenWakeLock.release();
            } catch (Throwable ignored) {
            }
        }
        if (wakeLock != null && wakeLock.isHeld()) {
            try {
                wakeLock.release();
            } catch (Throwable ignored) {
            }
        }
        publishPhase(WatchSessionHub.Phase.OFF, "Hey Sovra kapalı");
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        stopRequested = true;
        running = false;
        if (updateScreenReceiver != null) {
            try {
                unregisterReceiver(updateScreenReceiver);
            } catch (RuntimeException ignored) {
            }
            updateScreenReceiver = null;
        }
        wakeCheckExecutor.shutdownNow();
        voiceTurnExecutor.shutdownNow();
        if (networkCallback != null) {
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null) cm.unregisterNetworkCallback(networkCallback);
            } catch (Throwable ignored) {
            }
            networkCallback = null;
        }
        if (speaker != null) {
            speaker.release();
            speaker = null;
        }
        if (hostRpc != null) {
            hostRpc.shutdown();
            hostRpc = null;
        }
        if (screenWakeLock != null && screenWakeLock.isHeld()) {
            try {
                screenWakeLock.release();
            } catch (Throwable ignored) {
            }
        }
        if (wakeLock != null && wakeLock.isHeld()) {
            try {
                wakeLock.release();
            } catch (Throwable ignored) {
            }
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
