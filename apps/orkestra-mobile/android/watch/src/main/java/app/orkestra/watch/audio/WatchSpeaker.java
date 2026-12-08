package app.orkestra.watch.audio;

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
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Galaxy Watch 8 Classic hoparlörü / Bluetooth kulaklığı üzerinden:
 * - İki tonlu zarif uyandırma sesi (D5 → A5) + bilek titreşimi
 * - Üç tonlu zümrüt görev tamamlanma melodisi (E5 → G5 → B5) + çift bilek titreşimi
 * - Bilgisayardan gelen Pocket TTS WAV/MP3 sesini oynatma + yerel Wear OS Türkçe TTS yedeği
 */
public final class WatchSpeaker {
    private static final String TAG = "SovraWatchSpeaker";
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
    private volatile boolean speaking = false;

    private TextToSpeech tts;
    private boolean ttsInitializing = false;
    private boolean ttsReady = false;
    private String pendingTtsText;
    private Runnable pendingTtsDone;

    public WatchSpeaker(Context context) {
        this.context = context.getApplicationContext();
        this.audioManager = (AudioManager) this.context.getSystemService(Context.AUDIO_SERVICE);
    }

    public boolean isSpeaking() {
        return speaking;
    }

    private AudioAttributes speechAttributes() {
        return new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
    }

    private AudioAttributes chimeAttributes() {
        return new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
    }

    /** "Hey Sovra" algılandığında veya küreye dokunulduğunda çalınan uyanma tonu + bilek dokunuşu. */
    public void playWakeChimeBlocking() {
        vibratePattern(new long[]{0, 28}, -1);
        playPcmToneSync(synthesizeWakeChime());
    }

    /** Arka plandaki bir görev tamamlandığında çalınan zümrüt bitiş melodisi + belirgin çift bilek titreşimi. */
    public void playTaskCompletedChimeBlocking() {
        vibratePattern(new long[]{0, 48, 70, 68}, -1);
        playPcmToneSync(synthesizeCompletionChime());
    }

    public void vibrateTick() {
        vibratePattern(new long[]{0, 14}, -1);
    }

    private void vibratePattern(long[] timings, int repeat) {
        try {
            Vibrator vibrator = null;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                VibratorManager vm = (VibratorManager) context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                if (vm != null) vibrator = vm.getDefaultVibrator();
            } else {
                vibrator = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (vibrator == null || !vibrator.hasVibrator()) return;
            vibrator.vibrate(VibrationEffect.createWaveform(timings, repeat));
        } catch (Throwable ignored) {
        }
    }

    private void playPcmToneSync(short[] pcm) {
        AudioTrack track = null;
        try {
            int byteLen = pcm.length * 2;
            int minBuf = AudioTrack.getMinBufferSize(
                    CHIME_SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
            int bufSize = Math.max(byteLen, minBuf > 0 ? minBuf : byteLen);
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
            long durationMs = (long) ((pcm.length * 1000.0) / CHIME_SAMPLE_RATE) + 40L;
            Thread.sleep(durationMs);
        } catch (Throwable error) {
            try {
                ToneGenerator tg = new ToneGenerator(AudioManager.STREAM_MUSIC, 80);
                tg.startTone(ToneGenerator.TONE_PROP_BEEP2, 140);
                Thread.sleep(170);
                tg.release();
            } catch (Throwable ignored) {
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

    private static short[] synthesizeWakeChime() {
        int n1 = (int) (CHIME_SAMPLE_RATE * 0.085);
        int gap = (int) (CHIME_SAMPLE_RATE * 0.015);
        int n2 = (int) (CHIME_SAMPLE_RATE * 0.120);
        short[] out = new short[n1 + gap + n2];
        fillTone(out, 0, n1, 587.33, 0.48);
        fillTone(out, n1 + gap, n2, 880.00, 0.56);
        return out;
    }

    private static short[] synthesizeCompletionChime() {
        int n1 = (int) (CHIME_SAMPLE_RATE * 0.075);
        int g1 = (int) (CHIME_SAMPLE_RATE * 0.012);
        int n2 = (int) (CHIME_SAMPLE_RATE * 0.075);
        int g2 = (int) (CHIME_SAMPLE_RATE * 0.012);
        int n3 = (int) (CHIME_SAMPLE_RATE * 0.135);
        short[] out = new short[n1 + g1 + n2 + g2 + n3];
        fillTone(out, 0, n1, 659.25, 0.46); // E5
        fillTone(out, n1 + g1, n2, 783.99, 0.50); // G5
        fillTone(out, n1 + g1 + n2 + g2, n3, 987.77, 0.58); // B5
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

    public void playReplyOrFallback(String audioBase64, String mimeType, String fallbackText, Runnable onDone) {
        if (audioBase64 != null && !audioBase64.trim().isEmpty()) {
            playBase64Audio(audioBase64, mimeType, fallbackText, onDone);
        } else {
            speakFallbackText(fallbackText, onDone);
        }
    }

    private void playBase64Audio(String base64, String mimeType, String fallbackText, Runnable onDone) {
        stopCurrent();
        AtomicBoolean completed = new AtomicBoolean(false);
        Runnable finish = () -> {
            if (!completed.compareAndSet(false, true)) return;
            speaking = false;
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
                if (fallbackText != null && !fallbackText.trim().isEmpty()) {
                    speakFallbackText(fallbackText, onDone);
                } else {
                    finish.run();
                }
                return;
            }
            String ext = extensionForMime(mimeType);
            File dir = new File(context.getCacheDir(), "sovra_watch_audio");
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
                if (completed.compareAndSet(false, true)) {
                    speaking = false;
                    cleanupPlayerOnly();
                    abandonAudioFocus();
                    if (fallbackText != null && !fallbackText.trim().isEmpty()) {
                        speakFallbackText(fallbackText, onDone);
                    } else {
                        invokeSafe(onDone);
                    }
                }
                return true;
            });
            player.prepare();
            speaking = true;
            player.start();
        } catch (Throwable error) {
            Log.w(TAG, "MediaPlayer failed, falling back to TTS: " + error.getMessage());
            if (completed.compareAndSet(false, true)) {
                speaking = false;
                cleanupPlayerOnly();
                abandonAudioFocus();
                if (fallbackText != null && !fallbackText.trim().isEmpty()) {
                    speakFallbackText(fallbackText, onDone);
                } else {
                    invokeSafe(onDone);
                }
            }
        }
    }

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
            speaking = false;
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
                main.post(this::initTtsOnMain);
            }
        }
    }

    private void initTtsOnMain() {
        try {
            TextToSpeech created = new TextToSpeech(context, status -> {
                synchronized (lock) {
                    ttsInitializing = false;
                    if (status == TextToSpeech.SUCCESS && tts != null) {
                        int langRes = tts.setLanguage(new Locale("tr", "TR"));
                        if (langRes == TextToSpeech.LANG_MISSING_DATA
                                || langRes == TextToSpeech.LANG_NOT_SUPPORTED) {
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
        String utteranceId = "sovrawatch-" + UUID.randomUUID();
        activeDoneCallback = finish;
        safetyTimeoutTask = finish;
        main.postDelayed(finish, PLAYBACK_SAFETY_TIMEOUT_MS);
        requestAudioFocus();
        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override
            public void onStart(String id) {
                if (utteranceId.equals(id)) speaking = true;
            }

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
            speaking = true;
            int res = tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId);
            if (res != TextToSpeech.SUCCESS) finish.run();
        } catch (Throwable error) {
            finish.run();
        }
    }

    public void stopCurrent() {
        speaking = false;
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
        if (pendingDone != null) invokeSafe(pendingDone);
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
            AudioFocusRequest req = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                    .setAudioAttributes(speechAttributes())
                    .setAcceptsDelayedFocusGain(false)
                    .setOnAudioFocusChangeListener(change -> {})
                    .build();
            synchronized (lock) {
                activeFocusRequest = req;
            }
            audioManager.requestAudioFocus(req);
        } catch (Throwable ignored) {
        }
    }

    private void abandonAudioFocus() {
        if (audioManager == null) return;
        try {
            AudioFocusRequest req;
            synchronized (lock) {
                req = activeFocusRequest;
                activeFocusRequest = null;
            }
            if (req != null) audioManager.abandonAudioFocusRequest(req);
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
