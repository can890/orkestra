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
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Base64;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import app.orkestra.mobile.MainActivity;
import app.orkestra.mobile.R;
import java.io.ByteArrayOutputStream;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.concurrent.CountDownLatch;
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

    private static final int SAMPLE_RATE = 16_000;
    private static final int BLOCK_MS = 100;
    private static final int BLOCK_SAMPLES = (SAMPLE_RATE * BLOCK_MS) / 1000; // 1600
    private static final int PRE_ROLL_BLOCKS = 4; // 400 ms

    // Wake-check VAD sınırları
    private static final int WAKE_SILENCE_BLOCKS = 7; // ~650-700 ms
    private static final int WAKE_MAX_BLOCKS = 50; // 5.0 sn
    private static final int WAKE_MIN_SPEECH_BLOCKS = 3; // 300 ms

    // Komut kaydı sınırları
    private static final int CMD_START_WAIT_BLOCKS = 45; // 4.5 sn konuşma başlangıcı bekle
    private static final int CMD_SILENCE_BLOCKS = 12; // 1.2 sn sessizlikte bitir
    private static final int CMD_MAX_BLOCKS = 100; // 10.0 sn azami kayıt

    private static final double MIN_SPEECH_RMS = 420.0;
    private static final double INITIAL_NOISE_FLOOR = 140.0;
    private static final double MAX_NOISE_FLOOR = 1_400.0;
    private static final long ECHO_COOLDOWN_MS = 380L;

    private static volatile boolean running = false;
    private static volatile String liveState = HeySovraPrefs.STATUS_OFF;

    private Handler main;
    private HeySovraPrefs prefs;
    private HeySovraSpeaker speaker;
    private HeySovraHostRpc hostRpc;
    private PowerManager.WakeLock wakeLock;
    private ConnectivityManager.NetworkCallback networkCallback;

    private boolean inForeground = false;
    private volatile boolean stopRequested = false;
    private volatile boolean manualListenRequested = false;
    private volatile boolean desktopConnected = false;
    private volatile long suppressMicUntilMs = 0L;
    private final AtomicInteger sessionGen = new AtomicInteger(0);
    private volatile int activeSessionGen = 0;
    private Thread audioThread;
    private String lastNotificationText = "";

    static int startModeForPreference(boolean continuousEnabled) {
        return continuousEnabled ? START_STICKY : START_NOT_STICKY;
    }

    static boolean shouldStopAfterOneShotCommand(boolean continuousEnabled, boolean pendingManualListen) {
        return !continuousEnabled && !pendingManualListen;
    }

    public static boolean isRunning() {
        return running;
    }

    public static String currentState() {
        return liveState;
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
            return true;
        } catch (RuntimeException error) {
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
        AudioRecord recorder = openAudioRecord();
        if (recorder == null) {
            setStatus(HeySovraPrefs.STATUS_ERROR, "Mikrofon başlatılamadı");
            main.post(this::shutdownSelf);
            return;
        }

        short[] block = new short[BLOCK_SAMPLES];
        Deque<byte[]> preRoll = new ArrayDeque<>(PRE_ROLL_BLOCKS + 1);
        ByteArrayOutputStream speechBuf = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 5);

        double noiseFloor = INITIAL_NOISE_FLOOR;
        boolean inSpeech = false;
        int speechBlocks = 0;
        int silenceBlocks = 0;

        if (!manualListenRequested) {
            String initialStatus = HeySovraHostRpc.STATE_UNSUPPORTED.equals(hostRpc.getConnectionState())
                    ? HeySovraPrefs.STATUS_UNSUPPORTED
                    : (desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE);
            setStatus(initialStatus, "");
        }

        try {
            recorder.startRecording();
            while (!stopRequested) {
                if (manualListenRequested) {
                    manualListenRequested = false;
                    inSpeech = false;
                    speechBlocks = 0;
                    silenceBlocks = 0;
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
                    if (read < 0) Thread.sleep(50);
                    continue;
                }

                // Oynatma veya yankı soğuma penceresi sırasında kendi sesimizi yakalama!
                if (System.currentTimeMillis() < suppressMicUntilMs) {
                    inSpeech = false;
                    speechBlocks = 0;
                    silenceBlocks = 0;
                    speechBuf.reset();
                    preRoll.clear();
                    continue;
                }

                double rms = computeRms(block, read);
                double threshold = Math.max(MIN_SPEECH_RMS, noiseFloor * 2.6 + 180.0);
                byte[] pcmBytes = shortsToLittleEndianBytes(block, read);

                if (!inSpeech) {
                    // Uyarlamalı gürültü tabanı (yalnızca sessizlikte güncellenir)
                    if (rms < threshold) {
                        noiseFloor = Math.min(MAX_NOISE_FLOOR, Math.max(60.0, noiseFloor * 0.94 + rms * 0.06));
                        if (preRoll.size() >= PRE_ROLL_BLOCKS) preRoll.removeFirst();
                        preRoll.addLast(pcmBytes);
                    } else {
                        inSpeech = true;
                        speechBlocks = 1;
                        silenceBlocks = 0;
                        speechBuf.reset();
                        for (byte[] prior : preRoll) {
                            speechBuf.write(prior, 0, prior.length);
                        }
                        preRoll.clear();
                        speechBuf.write(pcmBytes, 0, pcmBytes.length);
                    }
                } else {
                    speechBuf.write(pcmBytes, 0, pcmBytes.length);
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
                        inSpeech = false;
                        speechBlocks = 0;
                        silenceBlocks = 0;
                        speechBuf.reset();
                        preRoll.clear();

                        if (voiced >= WAKE_MIN_SPEECH_BLOCKS) {
                            handleWakeCandidateClip(recorder, block, clipBytes, noiseFloor);
                        }
                    }
                }
            }
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        } catch (Throwable error) {
            if (!stopRequested) {
                setStatus(HeySovraPrefs.STATUS_ERROR, "Dinleme kesildi");
                if (!prefs.isEnabled()) {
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
            synchronized (this) {
                if (audioThread == Thread.currentThread()) {
                    audioThread = null;
                }
                if (activeSessionGen != loopGen && (manualListenRequested || prefs.isEnabled())) {
                    ensureAudioLoopStarted();
                }
            }
        }
    }

    private void handleWakeCandidateClip(
            AudioRecord recorder, short[] scratchBlock, byte[] clipBytes, double noiseFloor) {
        String b64 = Base64.encodeToString(clipBytes, Base64.NO_WRAP);
        if (b64.length() > HeySovraHostRpc.MAX_PCM_BASE64_LENGTH) return;

        HeySovraHostRpc.VoiceClipResponse response =
                hostRpc.processVoiceClip(b64, SAMPLE_RATE, "wake-check", "wake-mobile", true);

        if (stopRequested) return;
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
            deliverReply(response);
            return;
        }

        if (!commandText.isEmpty()) {
            // Yerel Türkçe eşleştirici uyanmayı yakaladı ama masaüstü henüz cevap üretmedi:
            // aynı ses klibini `command` kipinde gönder.
            suppressMicUntilMs = System.currentTimeMillis() + 60_000L;
            speaker.playWakeChimeBlocking();
            setStatus(HeySovraPrefs.STATUS_THINKING, "");
            HeySovraHostRpc.VoiceClipResponse cmdResp =
                    hostRpc.processVoiceClip(b64, SAMPLE_RATE, "command", "wake-mobile", true);
            if (cmdResp.ok && !cmdResp.reply.isEmpty()) {
                deliverReply(cmdResp);
            } else {
                suppressMicUntilMs = System.currentTimeMillis() + ECHO_COOLDOWN_MS;
                String fallbackStatus = cmdResp.unsupported
                        ? HeySovraPrefs.STATUS_UNSUPPORTED
                        : (cmdResp.offline ? HeySovraPrefs.STATUS_OFFLINE : HeySovraPrefs.STATUS_LISTENING);
                setStatus(fallbackStatus, cmdResp.error);
            }
            return;
        }

        // Kullanıcı yalnızca "Hey Sovra" dedi: chime çal ve asıl komutu dinle!
        runManualOrFollowupCommand(recorder, scratchBlock, noiseFloor, true);
    }

    private void runManualOrFollowupCommand(
            AudioRecord recorder, short[] block, double noiseFloor, boolean playChime) {
        setStatus(HeySovraPrefs.STATUS_WAKE, "");
        if (playChime) {
            suppressMicUntilMs = System.currentTimeMillis() + 1_500L;
            speaker.playWakeChimeBlocking();
            // Chime yankısı sönene kadar kısa bekleme + mikrofon tamponunu boşalt.
            drainRecorder(recorder, block, 220L);
        }
        suppressMicUntilMs = 0L;

        ByteArrayOutputStream cmdBuf = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 10);
        Deque<byte[]> preRoll = new ArrayDeque<>(PRE_ROLL_BLOCKS + 1);
        double threshold = Math.max(MIN_SPEECH_RMS * 0.9, noiseFloor * 2.3 + 150.0);

        boolean started = false;
        int waitBlocks = 0;
        int silenceBlocks = 0;
        int recordedBlocks = 0;

        while (!stopRequested) {
            int read = recorder.read(block, 0, block.length);
            if (read <= 0) continue;
            double rms = computeRms(block, read);
            byte[] pcmBytes = shortsToLittleEndianBytes(block, read);

            if (!started) {
                waitBlocks++;
                if (rms >= threshold) {
                    started = true;
                    for (byte[] prior : preRoll) cmdBuf.write(prior, 0, prior.length);
                    preRoll.clear();
                    cmdBuf.write(pcmBytes, 0, pcmBytes.length);
                    recordedBlocks = 1;
                } else {
                    if (preRoll.size() >= PRE_ROLL_BLOCKS) preRoll.removeFirst();
                    preRoll.addLast(pcmBytes);
                    if (waitBlocks >= CMD_START_WAIT_BLOCKS) break;
                }
            } else {
                cmdBuf.write(pcmBytes, 0, pcmBytes.length);
                recordedBlocks++;
                if (rms >= threshold * 0.7) {
                    silenceBlocks = 0;
                } else {
                    silenceBlocks++;
                }
                if (silenceBlocks >= CMD_SILENCE_BLOCKS || recordedBlocks >= CMD_MAX_BLOCKS) {
                    break;
                }
            }
        }

        if (stopRequested) return;
        byte[] commandBytes = cmdBuf.toByteArray();
        if (!started || commandBytes.length < SAMPLE_RATE / 2) {
            if (prefs.isEnabled()) {
                setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
            }
            return;
        }

        String b64 = Base64.encodeToString(commandBytes, Base64.NO_WRAP);
        if (b64.length() > HeySovraHostRpc.MAX_PCM_BASE64_LENGTH) {
            setStatus(HeySovraPrefs.STATUS_ERROR, "Komut kaydı çok uzun");
            return;
        }

        setStatus(HeySovraPrefs.STATUS_THINKING, "");
        HeySovraHostRpc.VoiceClipResponse response =
                hostRpc.processVoiceClip(b64, SAMPLE_RATE, "command", "wake-mobile", true);

        if (stopRequested) return;
        if (response.unsupported) {
            setStatus(HeySovraPrefs.STATUS_UNSUPPORTED, response.error);
            return;
        }
        if (response.offline) {
            setStatus(HeySovraPrefs.STATUS_OFFLINE, response.error);
            speakIfAllowed("", "Bilgisayarına şu an ulaşılamıyor.");
            return;
        }
        if (!response.ok) {
            setStatus(HeySovraPrefs.STATUS_ERROR, response.error);
            return;
        }
        if (!response.transcript.isEmpty()) {
            prefs.setLastTranscript(response.transcript);
        }
        if (!response.reply.isEmpty() || !response.audioBase64.isEmpty()) {
            deliverReply(response);
        } else if (prefs.isEnabled()) {
            setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
        }
    }

    private void deliverReply(HeySovraHostRpc.VoiceClipResponse response) {
        if (!response.transcript.isEmpty()) prefs.setLastTranscript(response.transcript);
        if (!response.reply.isEmpty()) prefs.setLastReply(response.reply);
        prefs.setLastError("");
        prefs.setLastConversation(response.hostId, response.conversationId);

        postReplyNotification(response.transcript, response.reply, response.hostId, response.conversationId);
        emitBridgeEvent("reply", response.transcript, response.reply, response.conversationId);

        if (shouldSpeakNow()) {
            speakBlocking(response.audioBase64, response.audioMimeType, response.reply);
        }

        if (!stopRequested && prefs.isEnabled()) {
            setStatus(desktopConnected ? HeySovraPrefs.STATUS_LISTENING : HeySovraPrefs.STATUS_OFFLINE, "");
        }
    }

    private boolean shouldSpeakNow() {
        if (prefs.isSpeakWhenLocked()) return true;
        KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
        return km == null || !km.isKeyguardLocked();
    }

    private void speakIfAllowed(String audioBase64, String fallbackText) {
        if (shouldSpeakNow()) {
            speakBlocking(audioBase64, "audio/wav", fallbackText);
        }
    }

    private void speakBlocking(String audioBase64, String audioMimeType, String fallbackText) {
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

    private static void drainRecorder(AudioRecord recorder, short[] block, long durationMs) {
        long end = System.currentTimeMillis() + durationMs;
        while (System.currentTimeMillis() < end) {
            int r = recorder.read(block, 0, block.length);
            if (r <= 0) break;
        }
    }

    private AudioRecord openAudioRecord() {
        int minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        int bufSize = Math.max(minBuf * 2, BLOCK_SAMPLES * 2 * 4);
        int[] sources = {MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC};
        for (int source : sources) {
            try {
                AudioRecord rec = new AudioRecord(
                        source,
                        SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        bufSize);
                if (rec.getState() == AudioRecord.STATE_INITIALIZED) {
                    return rec;
                }
                rec.release();
            } catch (SecurityException | IllegalArgumentException ignored) {
            }
        }
        return null;
    }

    private static double computeRms(short[] samples, int count) {
        if (count <= 0) return 0.0;
        double sum = 0.0;
        for (int i = 0; i < count; i++) {
            double v = samples[i];
            sum += v * v;
        }
        return Math.sqrt(sum / count);
    }

    private static byte[] shortsToLittleEndianBytes(short[] samples, int count) {
        byte[] out = new byte[count * 2];
        for (int i = 0; i < count; i++) {
            short s = samples[i];
            out[i * 2] = (byte) (s & 0xff);
            out[i * 2 + 1] = (byte) ((s >>> 8) & 0xff);
        }
        return out;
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
        try {
            JSONObject detail = new JSONObject()
                    .put("type", type)
                    .put("state", liveState)
                    .put("running", running)
                    .put("enabled", prefs.isEnabled())
                    .put("lastTranscript", transcript == null ? "" : transcript)
                    .put("lastReply", reply == null ? "" : reply)
                    .put("lastError", prefs.getLastError())
                    .put("conversationId", conversationId == null ? "" : conversationId);
            HeySovraBridge.dispatchEvent(detail);
        } catch (Throwable ignored) {
        }
    }

    private void acquireWakeLock() {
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

    private void releaseWakeLock() {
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
        liveState = HeySovraPrefs.STATUS_OFF;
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
        liveState = HeySovraPrefs.STATUS_OFF;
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
