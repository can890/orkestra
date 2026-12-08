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
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;
import java.io.File;
import java.io.FileOutputStream;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Ekran kapalı/kilitliyken dahi hoparlör veya bağlı kulaklık üzerinden asistan sesi çalan oynatıcı.
 * - Mac'ten gelen Pocket TTS WAV/MP3 base64 sesini geçici önbellek dosyasından MediaPlayer ile çalar.
 * - Ses base64 yoksa ya da çalınamazsa yerel Android TextToSpeech (tr-TR) yedeğine düşer.
 * - Harici varlık gerektirmeyen yumuşak iki tonlu PCM sinüs uyanma sesi (chime) üretir.
 */
public final class HeySovraSpeaker {
    private static final long PLAYBACK_SAFETY_TIMEOUT_MS = 60_000L;
    private static final int CHIME_SAMPLE_RATE = 24_000;

    private final Context context;
    private final AudioManager audioManager;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Object lock = new Object();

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

    public HeySovraSpeaker(Context context) {
        this.context = context.getApplicationContext();
        this.audioManager = (AudioManager) this.context.getSystemService(Context.AUDIO_SERVICE);
    }

    private AudioAttributes speechAttributes() {
        return new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANT)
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
        AudioTrack track = null;
        try {
            short[] pcm = synthesizeTwoToneChime();
            int byteLen = pcm.length * 2;
            track = new AudioTrack.Builder()
                    .setAudioAttributes(chimeAttributes())
                    .setAudioFormat(new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(CHIME_SAMPLE_RATE)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                            .build())
                    .setBufferSizeInBytes(Math.max(byteLen, AudioTrack.getMinBufferSize(
                            CHIME_SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)))
                    .setTransferMode(AudioTrack.MODE_STATIC)
                    .build();
            if (track.getState() != AudioTrack.STATE_INITIALIZED) {
                throw new IllegalStateException("AudioTrack init failed");
            }
            track.write(pcm, 0, pcm.length);
            track.play();
            long durationMs = (long) ((pcm.length * 1000.0) / CHIME_SAMPLE_RATE) + 30L;
            Thread.sleep(durationMs);
        } catch (Throwable ignored) {
            try {
                ToneGenerator tg = new ToneGenerator(AudioManager.STREAM_MUSIC, 65);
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
        }
    }

    private static short[] synthesizeTwoToneChime() {
        // 95 ms D5 (587.33 Hz) + 15 ms boşluk + 125 ms A5 (880 Hz), yumuşak kosinüs zarflı.
        int n1 = (int) (CHIME_SAMPLE_RATE * 0.095);
        int gap = (int) (CHIME_SAMPLE_RATE * 0.015);
        int n2 = (int) (CHIME_SAMPLE_RATE * 0.125);
        short[] out = new short[n1 + gap + n2];
        fillTone(out, 0, n1, 587.33, 0.24);
        fillTone(out, n1 + gap, n2, 880.0, 0.28);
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

    /** Mac'ten gelen base64 WAV/MP3 sesini oynatır; bitince geçici dosyayı siler ve onDone çağırır. */
    public void playBase64Audio(String base64, String mimeType, Runnable onDone) {
        if (base64 == null || base64.trim().isEmpty()) {
            invokeSafe(onDone);
            return;
        }
        stopCurrent();
        AtomicBoolean completed = new AtomicBoolean(false);
        Runnable finish = () -> {
            if (!completed.compareAndSet(false, true)) return;
            cleanupPlayerOnly();
            abandonAudioFocus();
            invokeSafe(onDone);
        };

        try {
            String clean = base64.trim();
            int comma = clean.indexOf(',');
            if (clean.startsWith("data:") && comma > 0) {
                clean = clean.substring(comma + 1);
            }
            byte[] bytes = Base64.decode(clean, Base64.DEFAULT);
            if (bytes.length < 16) {
                finish.run();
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

            requestAudioFocus();
            MediaPlayer player = new MediaPlayer();
            player.setAudioAttributes(speechAttributes());
            player.setDataSource(temp.getAbsolutePath());

            synchronized (lock) {
                activePlayer = player;
                activeTempFile = temp;
                activeDoneCallback = finish;
                safetyTimeoutTask = finish;
            }
            main.postDelayed(finish, PLAYBACK_SAFETY_TIMEOUT_MS);

            player.setOnCompletionListener(mp -> finish.run());
            player.setOnErrorListener((mp, what, extra) -> {
                finish.run();
                return true;
            });
            player.prepare();
            player.start();
        } catch (Throwable error) {
            finish.run();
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
        AtomicBoolean completed = new AtomicBoolean(false);
        Runnable finish = () -> {
            if (!completed.compareAndSet(false, true)) return;
            clearTimeout();
            abandonAudioFocus();
            invokeSafe(onDone);
        };

        synchronized (lock) {
            if (ttsReady && tts != null) {
                speakWithTtsLocked(clean, finish);
                return;
            }
            pendingTtsText = clean;
            pendingTtsDone = finish;
            if (!ttsInitializing) {
                ttsInitializing = true;
                main.post(() -> initTtsOnMain());
            }
        }
    }

    private void initTtsOnMain() {
        try {
            TextToSpeech created = new TextToSpeech(context, status -> {
                synchronized (lock) {
                    ttsInitializing = false;
                    if (status == TextToSpeech.SUCCESS && tts != null) {
                        int langResult = tts.setLanguage(new Locale("tr", "TR"));
                        if (langResult == TextToSpeech.LANG_MISSING_DATA
                                || langResult == TextToSpeech.LANG_NOT_SUPPORTED) {
                            tts.setLanguage(Locale.getDefault());
                        }
                        tts.setAudioAttributes(speechAttributes());
                        ttsReady = true;
                        String text = pendingTtsText;
                        Runnable done = pendingTtsDone;
                        pendingTtsText = null;
                        pendingTtsDone = null;
                        if (text != null && done != null) {
                            speakWithTtsLocked(text, done);
                        }
                    } else {
                        ttsReady = false;
                        Runnable done = pendingTtsDone;
                        pendingTtsText = null;
                        pendingTtsDone = null;
                        if (done != null) invokeSafe(done);
                    }
                }
            });
            synchronized (lock) {
                tts = created;
            }
        } catch (Throwable error) {
            synchronized (lock) {
                ttsInitializing = false;
                ttsReady = false;
                Runnable done = pendingTtsDone;
                pendingTtsText = null;
                pendingTtsDone = null;
                if (done != null) invokeSafe(done);
            }
        }
    }

    private void speakWithTtsLocked(String text, Runnable finish) {
        if (tts == null) {
            invokeSafe(finish);
            return;
        }
        String utteranceId = "heysovra-" + UUID.randomUUID();
        activeDoneCallback = finish;
        safetyTimeoutTask = finish;
        main.postDelayed(finish, PLAYBACK_SAFETY_TIMEOUT_MS);
        requestAudioFocus();
        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override
            public void onStart(String id) {}

            @Override
            public void onDone(String id) {
                if (utteranceId.equals(id)) finish.run();
            }

            @Override
            @SuppressWarnings("deprecation")
            public void onError(String id) {
                if (utteranceId.equals(id)) finish.run();
            }

            @Override
            public void onError(String id, int errorCode) {
                if (utteranceId.equals(id)) finish.run();
            }
        });
        try {
            int res = tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId);
            if (res != TextToSpeech.SUCCESS) {
                finish.run();
            }
        } catch (Throwable error) {
            finish.run();
        }
    }

    public void stopCurrent() {
        Runnable pendingDone;
        synchronized (lock) {
            clearTimeoutLocked();
            pendingDone = activeDoneCallback;
            activeDoneCallback = null;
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
        if (pendingDone != null) {
            // Önceki bekleyen çağrıyı serbest bırak.
            invokeSafe(pendingDone);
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

    private void requestAudioFocus() {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                AudioFocusRequest req = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                        .setAudioAttributes(speechAttributes())
                        .setAcceptsDelayedFocusGain(false)
                        .setOnAudioFocusChangeListener(change -> {})
                        .build();
                synchronized (lock) {
                    activeFocusRequest = req;
                }
                audioManager.requestAudioFocus(req);
            } else {
                @SuppressWarnings("deprecation")
                int ignored = audioManager.requestAudioFocus(
                        null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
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
                int ignored = audioManager.abandonAudioFocus(null);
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
}
