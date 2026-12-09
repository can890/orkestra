package app.orkestra.mobile.heysovra;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaPlayer;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;
import android.util.Log;
import java.io.File;
import java.io.FileOutputStream;
import java.util.Locale;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Ekran kapalı/kilitliyken dahi hoparlör veya bağlı kulaklık üzerinden asistan sesi çalan oynatıcı.
 * - Masaüstünden gelen Pocket TTS WAV/MP3 base64 sesini geçici önbellek dosyasından MediaPlayer ile çalar.
 * - Base64 ses yoksa ya da oynatılamazsa yerel Android TextToSpeech (tr-TR) yedeğine otomatik düşer.
 * - Aktif telefon görüşmesi / ses odağı reddinde konuşmayı ve chime tonunu güvenle atlar;
 *   odak kaybında (`AUDIOFOCUS_LOSS` / `AUDIOFOCUS_LOSS_TRANSIENT`) oynatmayı anında durdurur.
 */
public final class HeySovraSpeaker {
    private static final String TAG = "HeySovraSpeaker";
    private static final long PLAYBACK_SAFETY_TIMEOUT_MS = 60_000L;
    private static final int CHIME_SAMPLE_RATE = 24_000;
    private static final long CHIME_VIBRATION_MS = 25L;

    enum PlayOutcome {
        COMPLETED,
        FAILED,
        FOCUS_DENIED,
        STOPPED
    }

    interface PlayOutcomeCallback {
        void onOutcome(PlayOutcome outcome);
    }

    public interface TurnCompleteListener {
        void onTurnComplete(String turnKey, boolean autoRelisten, boolean stopped);
    }

    /** Akışlı (chunked) TTS ses parçası. */
    public static final class QueuedChunk {
        public final String turnKey;
        public final int chunkIndex;
        public final int chunkCount;
        public final boolean isFinalChunk;
        public final boolean autoRelisten;
        public final String audioBase64;
        public final String audioMimeType;
        public final String fallbackText;

        public QueuedChunk(
                String turnKey,
                int chunkIndex,
                int chunkCount,
                boolean isFinalChunk,
                boolean autoRelisten,
                String audioBase64,
                String audioMimeType,
                String fallbackText) {
            this.turnKey = (turnKey == null || turnKey.trim().isEmpty()) ? "default" : turnKey.trim();
            this.chunkIndex = chunkIndex;
            this.chunkCount = Math.max(0, chunkCount);
            this.isFinalChunk = isFinalChunk;
            this.autoRelisten = autoRelisten;
            this.audioBase64 = audioBase64 == null ? "" : audioBase64.trim();
            this.audioMimeType = (audioMimeType == null || audioMimeType.trim().isEmpty())
                    ? "audio/wav"
                    : audioMimeType.trim();
            this.fallbackText = fallbackText == null ? "" : fallbackText.trim();
        }
    }

    /**
     * `turnId`/`messageId` anahtarlı sıralı parça kuyruğu (saf Java, JUnit ile test edilir):
     * Cümle 0 hemen çalmaya başlar, cümle 1..N sırayla kesintisiz eklenir; `cancelAll()` tüm kuyruğu siler.
     */
    static final class OrderedChunkQueue {
        private final TreeMap<Integer, QueuedChunk> buffered = new TreeMap<>();
        private String activeTurnKey = "";
        private int nextExpectedIndex = 0;
        private boolean playing = false;
        private boolean finalChunkSeen = false;
        private boolean autoRelistenOnComplete = false;
        private int generation = 0;

        synchronized boolean isActive() {
            return playing || !buffered.isEmpty();
        }

        synchronized boolean isActiveForTurn(String turnKey) {
            if (turnKey == null || turnKey.trim().isEmpty()) return false;
            return turnKey.trim().equals(activeTurnKey) && (playing || !buffered.isEmpty() || finalChunkSeen);
        }

        synchronized int currentGeneration() {
            return generation;
        }

        synchronized String getActiveTurnKey() {
            return activeTurnKey;
        }

        synchronized boolean isAutoRelistenOnComplete() {
            return autoRelistenOnComplete;
        }

        synchronized int bufferedSize() {
            return buffered.size();
        }

        /**
         * Yeni parça ekler. Yeni bir `turnKey` geldiyse önceki kuyruğu sıfırlayıp hemen bu turu başlatır.
         * Hemen çalınmaya hazır bir parça varsa onu döner; sırasını bekliyorsa `null` döner.
         */
        synchronized QueuedChunk enqueue(QueuedChunk chunk) {
            if (chunk == null) return null;
            if (!chunk.turnKey.equals(activeTurnKey)) {
                buffered.clear();
                activeTurnKey = chunk.turnKey;
                nextExpectedIndex = 0;
                playing = false;
                finalChunkSeen = false;
                autoRelistenOnComplete = false;
                generation++;
            }
            if (chunk.autoRelisten) {
                autoRelistenOnComplete = true;
            }
            if (chunk.isFinalChunk) {
                finalChunkSeen = true;
            }
            int idx = chunk.chunkIndex < 0 ? nextExpectedIndex : chunk.chunkIndex;
            if (idx < nextExpectedIndex) {
                // Geç gelen eski parça (zaten atlandıysa yoksay).
                return null;
            }
            buffered.put(idx, chunk);
            if (!playing) {
                return pollNextReadyLocked(false);
            }
            return null;
        }

        /** Aktif parça bittiğinde bir sonraki hazır parçayı döner; yoksa `null`. */
        synchronized QueuedChunk onChunkFinished(int expectedGen) {
            if (expectedGen != generation) return null;
            playing = false;
            return pollNextReadyLocked(false);
        }

        /** Kayıp ara parça zaman aşımında mevcut en küçük bekleyen parçaya atlar. */
        synchronized QueuedChunk forceAdvanceOnGap(int expectedGen) {
            if (expectedGen != generation || playing) return null;
            return pollNextReadyLocked(true);
        }

        synchronized boolean isTurnFinished(int expectedGen) {
            return expectedGen == generation && !playing && finalChunkSeen && buffered.isEmpty();
        }

        synchronized boolean hasWaitingGap() {
            return !playing && !buffered.isEmpty() && !buffered.containsKey(nextExpectedIndex);
        }

        synchronized void cancelAll() {
            buffered.clear();
            activeTurnKey = "";
            nextExpectedIndex = 0;
            playing = false;
            finalChunkSeen = false;
            autoRelistenOnComplete = false;
            generation++;
        }

        private QueuedChunk pollNextReadyLocked(boolean allowGapSkip) {
            if (buffered.isEmpty()) return null;
            Integer targetKey = null;
            if (buffered.containsKey(nextExpectedIndex)) {
                targetKey = nextExpectedIndex;
            } else if (allowGapSkip) {
                targetKey = buffered.firstKey();
            }
            if (targetKey == null) return null;
            QueuedChunk next = buffered.remove(targetKey);
            nextExpectedIndex = targetKey + 1;
            playing = true;
            return next;
        }
    }

    private static final long CHUNK_GAP_TIMEOUT_MS = 1_600L;

    private final Context context;
    private final AudioManager audioManager;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Object lock = new Object();

    private final AudioManager.OnAudioFocusChangeListener focusChangeListener = focusChange -> {
        if (focusChange == AudioManager.AUDIOFOCUS_LOSS
                || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            logI("Audio focus lost (" + focusChange + "); stopping current playback");
            stopCurrent();
        }
    };

    private MediaPlayer activePlayer;
    private File activeTempFile;
    private AudioFocusRequest activeFocusRequest;
    private Runnable activeDoneCallback;
    private Runnable safetyTimeoutTask;

    private TextToSpeech tts;
    private boolean ttsInitializing = false;
    private boolean ttsReady = false;
    private String pendingTtsText;
    private Runnable pendingTtsDone;

    private final OrderedChunkQueue chunkQueue = new OrderedChunkQueue();
    private TurnCompleteListener activeTurnCompleteListener;
    private CountDownLatch activeTurnLatch;
    private Runnable chunkGapTimeoutTask;

    public HeySovraSpeaker(Context context) {
        this.context = context.getApplicationContext();
        this.audioManager = (AudioManager) this.context.getSystemService(Context.AUDIO_SERVICE);
    }

    private AudioAttributes speechAttributes() {
        return new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
    }

    private AudioAttributes chimeAttributes() {
        return new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
    }

    /** Uyanıldığında kullanıcıya hemen duyulan yumuşak iki tonlu sinüs sesi (D5 → A5). */
    public void playWakeChime() {
        Thread chimeThread = new Thread(this::playChimeSync, "heysovra-chime");
        chimeThread.setDaemon(true);
        chimeThread.start();
    }

    /** Aynı iş parçacığında uyanma tonunu çalar (servis mikrofonu kapatıp açmadan önce bitmesini bekler). */
    public void playWakeChimeBlocking() {
        playChimeSync();
    }

    private void playChimeSync() {
        if (isCallOrVoipActive()) {
            logI("Skipping wake chime during active call/VoIP");
            return;
        }
        triggerChimeVibration();
        AudioFocusRequest chimeFocus = requestTransientChimeFocus();
        if (audioManager != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && chimeFocus == null) {
            logI("Skipping wake chime audio: audio focus denied");
            return;
        }
        AudioTrack track = null;
        try {
            short[] pcm = synthesizeTwoToneChime();
            int byteLen = pcm.length * 2;
            int minBuf = AudioTrack.getMinBufferSize(
                    CHIME_SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
            int bufSize = Math.max(byteLen, minBuf > 0 ? minBuf : byteLen);
            logI("Playing wake chime (USAGE_ASSISTANT, MODE_STREAM, samples=" + pcm.length + ", buf=" + bufSize + ")");
            track = new AudioTrack.Builder()
                    .setAudioAttributes(chimeAttributes())
                    .setAudioFormat(new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(CHIME_SAMPLE_RATE)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                            .build())
                    .setBufferSizeInBytes(bufSize)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build();
            if (track.getState() != AudioTrack.STATE_INITIALIZED) {
                throw new IllegalStateException("AudioTrack init failed");
            }
            track.play();
            track.write(pcm, 0, pcm.length);
            long durationMs = (long) ((pcm.length * 1000.0) / CHIME_SAMPLE_RATE) + 45L;
            Thread.sleep(durationMs);
            logI("Wake chime completed");
        } catch (Throwable error) {
            logW("AudioTrack chime failed, falling back to ToneGenerator: "
                    + error.getClass().getSimpleName() + ": " + error.getMessage());
            try {
                ToneGenerator tg = new ToneGenerator(AudioManager.STREAM_MUSIC, 85);
                tg.startTone(ToneGenerator.TONE_PROP_BEEP2, 160);
                Thread.sleep(190);
                tg.release();
            } catch (Throwable ignored2) {
            }
        } finally {
            if (track != null) {
                try {
                    track.stop();
                } catch (Throwable ignored) {
                }
                try {
                    track.release();
                } catch (Throwable ignored) {
                }
            }
            abandonTransientChimeFocus(chimeFocus);
        }
    }

    /** TV kumanda turu için kısa onay titreşimi. */
    public void vibrateTick() {
        try {
            Vibrator vibrator = null;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                VibratorManager vm = (VibratorManager) context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                if (vm != null) vibrator = vm.getDefaultVibrator();
            } else {
                vibrator = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (vibrator == null || !vibrator.hasVibrator()) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                vibrator.vibrate(android.os.VibrationEffect.createPredefined(android.os.VibrationEffect.EFFECT_TICK));
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator.vibrate(android.os.VibrationEffect.createOneShot(25L, 120));
            }
        } catch (Throwable ignored) {
        }
    }

    private void triggerChimeVibration() {
        try {
            Vibrator vibrator = null;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                VibratorManager vm = (VibratorManager) context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                if (vm != null) vibrator = vm.getDefaultVibrator();
            } else {
                vibrator = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (vibrator == null || !vibrator.hasVibrator()) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator.vibrate(VibrationEffect.createOneShot(
                        CHIME_VIBRATION_MS, VibrationEffect.DEFAULT_AMPLITUDE));
            } else {
                @SuppressWarnings("deprecation")
                long duration = CHIME_VIBRATION_MS;
                vibrator.vibrate(duration);
            }
        } catch (Throwable ignored) {
        }
    }

    private static short[] synthesizeTwoToneChime() {
        // 95 ms D5 (587.33 Hz) + 15 ms boşluk + 125 ms A5 (880 Hz), yumuşak kosinüs zarflı.
        int n1 = (int) (CHIME_SAMPLE_RATE * 0.095);
        int gap = (int) (CHIME_SAMPLE_RATE * 0.015);
        int n2 = (int) (CHIME_SAMPLE_RATE * 0.125);
        short[] out = new short[n1 + gap + n2];
        fillTone(out, 0, n1, 587.33, 0.50);
        fillTone(out, n1 + gap, n2, 880.0, 0.58);
        return out;
    }

    private static void fillTone(short[] target, int offset, int count, double freqHz, double amp) {
        int fade = Math.max(1, count / 4);
        for (int i = 0; i < count; i++) {
            double env = 1.0;
            if (i < fade) {
                env = 0.5 * (1.0 - Math.cos(Math.PI * i / fade));
            } else if (i > count - fade) {
                int tail = count - i;
                env = 0.5 * (1.0 - Math.cos(Math.PI * tail / fade));
            }
            double t = (double) i / CHIME_SAMPLE_RATE;
            double sample = Math.sin(2.0 * Math.PI * freqHz * t) * amp * env;
            target[offset + i] = (short) Math.max(-32767, Math.min(32767, Math.round(sample * 32767.0)));
        }
    }

    /**
     * Base64 sesi oynatmayı dener; base64 boşsa ya da oynatma/çözme başarısız olursa
     * (aktif arama nedeniyle odak reddi hariç) otomatik olarak yerel TTS yedeğine düşer.
     */
    public void speakBlocking(String audioBase64, String audioMimeType, String fallbackText) {
        String cleanAudio = audioBase64 == null ? "" : audioBase64.trim();
        String cleanFallback = fallbackText == null ? "" : fallbackText.trim();
        if (cleanAudio.isEmpty() && cleanFallback.isEmpty()) return;

        CountDownLatch latch = new CountDownLatch(1);
        if (!cleanAudio.isEmpty()) {
            playBase64AudioWithOutcome(cleanAudio, audioMimeType, outcome -> {
                if (outcome == PlayOutcome.FAILED && !cleanFallback.isEmpty()) {
                    logI("Base64 audio failed; falling back to local TTS");
                    speakFallbackText(cleanFallback, latch::countDown);
                } else {
                    latch.countDown();
                }
            });
        } else {
            speakFallbackText(cleanFallback, latch::countDown);
        }
        try {
            latch.await(60, TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    /** Mac'ten gelen base64 WAV/MP3 sesini oynatır; bitince geçici dosyayı siler ve onDone çağırır. */
    public void playBase64Audio(String base64, String mimeType, Runnable onDone) {
        playBase64AudioWithOutcome(base64, mimeType, outcome -> invokeSafe(onDone));
    }

    public boolean isSpeaking() {
        synchronized (lock) {
            return activePlayer != null
                    || activeDoneCallback != null
                    || pendingTtsText != null
                    || chunkQueue.isActive();
        }
    }

    public boolean hasActiveStreamFor(String turnKey) {
        return chunkQueue.isActiveForTurn(turnKey);
    }

    /**
     * Akışlı (chunked) TTS ses parçasını `turnKey` (`turnId`/`messageId`) kuyruğuna ekler.
     * Cümle 0 gelir gelmez çalmaya başlar; cümle 1..N sırayla kesintisiz arka arkaya çalınır.
     * `stopCurrent()` çağrıldığında tüm kuyruk anında iptal edilir.
     */
    public void enqueueChunk(QueuedChunk chunk, TurnCompleteListener onTurnComplete) {
        if (chunk == null) return;
        String previousTurn;
        boolean switchingTurn;
        QueuedChunk immediate;
        int gen;
        synchronized (lock) {
            previousTurn = chunkQueue.getActiveTurnKey();
            switchingTurn = !previousTurn.isEmpty() && !previousTurn.equals(chunk.turnKey);
        }
        if (switchingTurn) {
            stopCurrent();
        }
        synchronized (lock) {
            if (onTurnComplete != null) {
                activeTurnCompleteListener = onTurnComplete;
            }
            if (activeTurnLatch == null || activeTurnLatch.getCount() == 0) {
                activeTurnLatch = new CountDownLatch(1);
            }
            clearChunkGapTimeoutLocked();
            immediate = chunkQueue.enqueue(chunk);
            gen = chunkQueue.currentGeneration();
            if (immediate == null && chunkQueue.hasWaitingGap()) {
                scheduleChunkGapTimeoutLocked(gen);
            }
        }
        if (immediate != null) {
            playQueuedChunk(immediate, gen);
        } else {
            checkTurnCompletion(gen);
        }
    }

    /** Aktif akışlı TTS turunun bitmesini (veya `stopCurrent()` ile kesilmesini) bekler. */
    public boolean awaitActiveTurnBlocking(long timeoutMs) {
        CountDownLatch latch;
        synchronized (lock) {
            if (!chunkQueue.isActive() && activeTurnLatch == null) {
                return false;
            }
            latch = activeTurnLatch;
        }
        if (latch == null) return false;
        try {
            return latch.await(Math.max(100L, timeoutMs), TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private void playQueuedChunk(QueuedChunk chunk, int gen) {
        if (chunk == null) return;
        if (chunk.audioBase64.isEmpty() && chunk.fallbackText.isEmpty()) {
            advanceChunkQueue(gen);
            return;
        }
        if (!chunk.audioBase64.isEmpty()) {
            playSingleBase64Internal(chunk.audioBase64, chunk.audioMimeType, outcome -> {
                if (outcome == PlayOutcome.STOPPED || gen != chunkQueue.currentGeneration()) {
                    return;
                }
                if (outcome == PlayOutcome.FAILED && !chunk.fallbackText.isEmpty()) {
                    speakSingleTtsInternal(chunk.fallbackText, () -> advanceChunkQueue(gen));
                } else {
                    advanceChunkQueue(gen);
                }
            });
        } else {
            speakSingleTtsInternal(chunk.fallbackText, () -> advanceChunkQueue(gen));
        }
    }

    private void advanceChunkQueue(int gen) {
        QueuedChunk next;
        synchronized (lock) {
            clearChunkGapTimeoutLocked();
            next = chunkQueue.onChunkFinished(gen);
            if (next == null && chunkQueue.hasWaitingGap()) {
                scheduleChunkGapTimeoutLocked(gen);
            }
        }
        if (next != null) {
            playQueuedChunk(next, gen);
        } else {
            checkTurnCompletion(gen);
        }
    }

    private void checkTurnCompletion(int gen) {
        TurnCompleteListener listener = null;
        CountDownLatch latch = null;
        String completedTurn = "";
        boolean autoRelisten = false;
        synchronized (lock) {
            if (!chunkQueue.isTurnFinished(gen)) return;
            clearChunkGapTimeoutLocked();
            completedTurn = chunkQueue.getActiveTurnKey();
            autoRelisten = chunkQueue.isAutoRelistenOnComplete();
            listener = activeTurnCompleteListener;
            activeTurnCompleteListener = null;
            latch = activeTurnLatch;
            activeTurnLatch = null;
            chunkQueue.cancelAll();
        }
        if (latch != null) latch.countDown();
        if (listener != null) {
            try {
                listener.onTurnComplete(completedTurn, autoRelisten, false);
            } catch (Throwable ignored) {
            }
        }
    }

    private void scheduleChunkGapTimeoutLocked(int gen) {
        clearChunkGapTimeoutLocked();
        Runnable task = () -> {
            QueuedChunk forced;
            synchronized (lock) {
                chunkGapTimeoutTask = null;
                forced = chunkQueue.forceAdvanceOnGap(gen);
            }
            if (forced != null) {
                playQueuedChunk(forced, gen);
            } else {
                checkTurnCompletion(gen);
            }
        };
        chunkGapTimeoutTask = task;
        main.postDelayed(task, CHUNK_GAP_TIMEOUT_MS);
    }

    private void clearChunkGapTimeoutLocked() {
        if (chunkGapTimeoutTask != null) {
            main.removeCallbacks(chunkGapTimeoutTask);
            chunkGapTimeoutTask = null;
        }
    }

    void playBase64AudioWithOutcome(String base64, String mimeType, PlayOutcomeCallback callback) {
        if (base64 == null || base64.trim().isEmpty()) {
            invokeOutcomeSafe(callback, PlayOutcome.FAILED);
            return;
        }
        stopCurrent();
        playSingleBase64Internal(base64, mimeType, callback);
    }

    private void playSingleBase64Internal(String base64, String mimeType, PlayOutcomeCallback callback) {
        if (base64 == null || base64.trim().isEmpty()) {
            invokeOutcomeSafe(callback, PlayOutcome.FAILED);
            return;
        }
        cleanupPlayerOnly();
        AtomicBoolean completed = new AtomicBoolean(false);
        Runnable finishStopped = () -> {
            if (!completed.compareAndSet(false, true)) return;
            cleanupPlayerOnly();
            abandonAudioFocus();
            invokeOutcomeSafe(callback, PlayOutcome.STOPPED);
        };
        java.util.function.Consumer<PlayOutcome> finishWith = outcome -> {
            if (!completed.compareAndSet(false, true)) return;
            cleanupPlayerOnly();
            abandonAudioFocus();
            invokeOutcomeSafe(callback, outcome);
        };

        try {
            String clean = base64.trim();
            int comma = clean.indexOf(',');
            if (clean.startsWith("data:") && comma > 0) {
                clean = clean.substring(comma + 1);
            }
            byte[] bytes = Base64.decode(clean, Base64.DEFAULT);
            if (bytes.length < 16) {
                finishWith.accept(PlayOutcome.FAILED);
                return;
            }
            if (!requestAudioFocus()) {
                logI("Skipping reply audio playback: audio focus denied");
                finishWith.accept(PlayOutcome.FOCUS_DENIED);
                return;
            }
            String ext = extensionForMime(mimeType);
            File dir = new File(context.getCacheDir(), "heysovra_audio");
            if (!dir.exists()) dir.mkdirs();
            File temp = new File(dir, "reply_" + System.currentTimeMillis() + "." + ext);
            try (FileOutputStream fos = new FileOutputStream(temp)) {
                fos.write(bytes);
                fos.flush();
            }

            MediaPlayer player = new MediaPlayer();
            player.setAudioAttributes(speechAttributes());
            player.setDataSource(temp.getAbsolutePath());

            synchronized (lock) {
                activePlayer = player;
                activeTempFile = temp;
                activeDoneCallback = finishStopped;
                safetyTimeoutTask = finishStopped;
            }
            main.postDelayed(finishStopped, PLAYBACK_SAFETY_TIMEOUT_MS);

            player.setOnCompletionListener(mp -> {
                logI("MediaPlayer reply playback completed");
                finishWith.accept(PlayOutcome.COMPLETED);
            });
            player.setOnErrorListener((mp, what, extra) -> {
                logW("MediaPlayer playback error what=" + what + " extra=" + extra);
                finishWith.accept(PlayOutcome.FAILED);
                return true;
            });
            player.prepare();
            logI("MediaPlayer starting reply playback bytes=" + bytes.length + " ext=" + ext);
            player.start();
        } catch (Throwable error) {
            logW("MediaPlayer start failed: " + error.getClass().getSimpleName() + ": " + error.getMessage());
            finishWith.accept(PlayOutcome.FAILED);
        }
    }

    /** Ses base64 gelmezse veya çalınamazsa yerel Android TTS (tr-TR) ile okur. */
    public void speakFallbackText(String text, Runnable onDone) {
        String clean = text == null ? "" : text.trim();
        if (clean.isEmpty()) {
            invokeSafe(onDone);
            return;
        }
        stopCurrent();
        speakSingleTtsInternal(clean, onDone);
    }

    private void speakSingleTtsInternal(String clean, Runnable onDone) {
        AtomicBoolean completed = new AtomicBoolean(false);
        Runnable finish = () -> {
            if (!completed.compareAndSet(false, true)) return;
            clearTimeout();
            abandonAudioFocus();
            invokeSafe(onDone);
        };

        synchronized (lock) {
            logI("TTS fallback requested chars=" + clean.length());
            if (ttsReady && tts != null) {
                speakWithTtsLocked(clean, finish);
                return;
            }
            pendingTtsText = clean;
            pendingTtsDone = finish;
            if (!ttsInitializing) {
                ttsInitializing = true;
                main.post(this::initTtsOnMain);
            }
        }
    }

    private void initTtsOnMain() {
        try {
            AtomicReference<TextToSpeech> createdRef = new AtomicReference<>(null);
            TextToSpeech created = new TextToSpeech(context, status -> {
                TextToSpeech instance = createdRef.get();
                if (instance == null) {
                    // OnInitListener kurucu bitmeden eşzamanlı tetiklendiyse bir sonraki main turunda tamamla.
                    main.post(() -> handleTtsInitialized(createdRef.get(), status));
                } else {
                    handleTtsInitialized(instance, status);
                }
            });
            synchronized (lock) {
                tts = created;
                createdRef.set(created);
            }
        } catch (Throwable error) {
            logW("TTS init threw: " + error.getClass().getSimpleName() + ": " + error.getMessage());
            Runnable done;
            synchronized (lock) {
                ttsInitializing = false;
                ttsReady = false;
                done = pendingTtsDone;
                pendingTtsText = null;
                pendingTtsDone = null;
            }
            if (done != null) invokeSafe(done);
        }
    }

    private void handleTtsInitialized(TextToSpeech instance, int status) {
        Runnable failedDone = null;
        synchronized (lock) {
            ttsInitializing = false;
            TextToSpeech active = tts != null ? tts : instance;
            if (tts == null && active != null) {
                tts = active;
            }
            if (status == TextToSpeech.SUCCESS && active != null) {
                int langResult = active.setLanguage(new Locale("tr", "TR"));
                if (langResult == TextToSpeech.LANG_MISSING_DATA
                        || langResult == TextToSpeech.LANG_NOT_SUPPORTED) {
                    active.setLanguage(Locale.getDefault());
                }
                active.setAudioAttributes(speechAttributes());
                ttsReady = true;
                String text = pendingTtsText;
                Runnable done = pendingTtsDone;
                pendingTtsText = null;
                pendingTtsDone = null;
                if (text != null && done != null) {
                    speakWithTtsLocked(text, done);
                }
            } else {
                logW("TTS init failed status=" + status);
                ttsReady = false;
                failedDone = pendingTtsDone;
                pendingTtsText = null;
                pendingTtsDone = null;
            }
        }
        if (failedDone != null) {
            invokeSafe(failedDone);
        }
    }

    private void speakWithTtsLocked(String text, Runnable finish) {
        if (tts == null) {
            invokeSafe(finish);
            return;
        }
        if (!requestAudioFocus()) {
            logI("Skipping TTS fallback: audio focus denied");
            invokeSafe(finish);
            return;
        }
        String utteranceId = "heysovra-" + UUID.randomUUID();
        activeDoneCallback = finish;
        safetyTimeoutTask = finish;
        main.postDelayed(finish, PLAYBACK_SAFETY_TIMEOUT_MS);
        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override
            public void onStart(String id) {
                if (utteranceId.equals(id)) logI("TTS playback started");
            }

            @Override
            public void onDone(String id) {
                if (utteranceId.equals(id)) {
                    logI("TTS playback completed");
                    finish.run();
                }
            }

            @Override
            @SuppressWarnings("deprecation")
            public void onError(String id) {
                if (utteranceId.equals(id)) {
                    logW("TTS playback error");
                    finish.run();
                }
            }

            @Override
            public void onError(String id, int errorCode) {
                if (utteranceId.equals(id)) {
                    logW("TTS playback error code=" + errorCode);
                    finish.run();
                }
            }

            @Override
            public void onStop(String id, boolean interrupted) {
                if (utteranceId.equals(id)) {
                    finish.run();
                }
            }
        });
        try {
            int res = tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId);
            if (res != TextToSpeech.SUCCESS) {
                logW("TTS speak returned non-success result=" + res);
                finish.run();
            }
        } catch (Throwable error) {
            logW("TTS speak exception: " + error.getClass().getSimpleName() + ": " + error.getMessage());
            finish.run();
        }
    }

    public void stopCurrent() {
        Runnable activeDone;
        Runnable queuedTtsDone;
        TurnCompleteListener cancelledTurnListener;
        CountDownLatch cancelledTurnLatch;
        String cancelledTurnKey;
        synchronized (lock) {
            clearTimeoutLocked();
            clearChunkGapTimeoutLocked();
            cancelledTurnKey = chunkQueue.getActiveTurnKey();
            cancelledTurnListener = activeTurnCompleteListener;
            activeTurnCompleteListener = null;
            cancelledTurnLatch = activeTurnLatch;
            activeTurnLatch = null;
            chunkQueue.cancelAll();
            activeDone = activeDoneCallback;
            activeDoneCallback = null;
            queuedTtsDone = pendingTtsDone;
            pendingTtsText = null;
            pendingTtsDone = null;
            if (tts != null) {
                try {
                    tts.stop();
                } catch (Throwable ignored) {
                }
            }
        }
        cleanupPlayerOnly();
        abandonAudioFocus();
        if (cancelledTurnLatch != null) {
            cancelledTurnLatch.countDown();
        }
        if (cancelledTurnListener != null) {
            try {
                cancelledTurnListener.onTurnComplete(cancelledTurnKey, false, true);
            } catch (Throwable ignored) {
            }
        }
        if (activeDone != null) {
            invokeSafe(activeDone);
        }
        if (queuedTtsDone != null && queuedTtsDone != activeDone) {
            // TTS henüz başlatılırken stopCurrent çağrıldıysa bekleyen latch'i hemen serbest bırak (60 sn kilitlenmesini önle).
            invokeSafe(queuedTtsDone);
        }
    }

    public void release() {
        stopCurrent();
        synchronized (lock) {
            if (tts != null) {
                try {
                    tts.shutdown();
                } catch (Throwable ignored) {
                }
                tts = null;
            }
            ttsReady = false;
            ttsInitializing = false;
        }
    }

    private void cleanupPlayerOnly() {
        MediaPlayer player;
        File temp;
        synchronized (lock) {
            clearTimeoutLocked();
            player = activePlayer;
            activePlayer = null;
            temp = activeTempFile;
            activeTempFile = null;
            activeDoneCallback = null;
        }
        if (player != null) {
            try {
                if (player.isPlaying()) player.stop();
            } catch (Throwable ignored) {
            }
            try {
                player.release();
            } catch (Throwable ignored) {
            }
        }
        if (temp != null) {
            try {
                temp.delete();
            } catch (Throwable ignored) {
            }
        }
    }

    private void clearTimeout() {
        synchronized (lock) {
            clearTimeoutLocked();
        }
    }

    private void clearTimeoutLocked() {
        if (safetyTimeoutTask != null) {
            main.removeCallbacks(safetyTimeoutTask);
            safetyTimeoutTask = null;
        }
    }

    private boolean isCallOrVoipActive() {
        if (audioManager == null) return false;
        try {
            return HeySovraAudioUtils.isCallOrVoipMode(audioManager.getMode());
        } catch (Throwable ignored) {
            return false;
        }
    }

    private boolean requestAudioFocus() {
        if (audioManager == null) return true;
        if (isCallOrVoipActive()) return false;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                AudioFocusRequest req = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                        .setAudioAttributes(speechAttributes())
                        .setAcceptsDelayedFocusGain(false)
                        .setOnAudioFocusChangeListener(focusChangeListener)
                        .build();
                int result = audioManager.requestAudioFocus(req);
                if (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                    synchronized (lock) {
                        activeFocusRequest = req;
                    }
                    return true;
                }
                return false;
            } else {
                @SuppressWarnings("deprecation")
                int result = audioManager.requestAudioFocus(
                        focusChangeListener,
                        AudioManager.STREAM_MUSIC,
                        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
                return result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
            }
        } catch (Throwable ignored) {
            return false;
        }
    }

    private AudioFocusRequest requestTransientChimeFocus() {
        if (audioManager == null) return null;
        if (isCallOrVoipActive()) return null;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                AudioFocusRequest req = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                        .setAudioAttributes(chimeAttributes())
                        .setAcceptsDelayedFocusGain(false)
                        .setOnAudioFocusChangeListener(change -> {})
                        .build();
                int result = audioManager.requestAudioFocus(req);
                return result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED ? req : null;
            } else {
                @SuppressWarnings("deprecation")
                int ignored = audioManager.requestAudioFocus(
                        null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
                return null;
            }
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void abandonTransientChimeFocus(AudioFocusRequest req) {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (req != null) audioManager.abandonAudioFocusRequest(req);
            } else {
                @SuppressWarnings("deprecation")
                int ignored = audioManager.abandonAudioFocus(null);
            }
        } catch (Throwable ignored) {
        }
    }

    private void abandonAudioFocus() {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                AudioFocusRequest req;
                synchronized (lock) {
                    req = activeFocusRequest;
                    activeFocusRequest = null;
                }
                if (req != null) audioManager.abandonAudioFocusRequest(req);
            } else {
                @SuppressWarnings("deprecation")
                int ignored = audioManager.abandonAudioFocus(focusChangeListener);
            }
        } catch (Throwable ignored) {
        }
    }

    private static String extensionForMime(String mimeType) {
        if (mimeType == null) return "wav";
        String lower = mimeType.toLowerCase(Locale.ROOT);
        if (lower.contains("mpeg") || lower.contains("mp3")) return "mp3";
        if (lower.contains("ogg") || lower.contains("opus")) return "ogg";
        if (lower.contains("mp4") || lower.contains("m4a") || lower.contains("aac")) return "m4a";
        return "wav";
    }

    private static void invokeSafe(Runnable runnable) {
        if (runnable == null) return;
        try {
            runnable.run();
        } catch (Throwable ignored) {
        }
    }

    private static void invokeOutcomeSafe(PlayOutcomeCallback cb, PlayOutcome outcome) {
        if (cb == null) return;
        try {
            cb.onOutcome(outcome);
        } catch (Throwable ignored) {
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
}
