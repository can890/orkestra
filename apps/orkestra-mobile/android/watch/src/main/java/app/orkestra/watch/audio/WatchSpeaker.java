package app.orkestra.watch.audio;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaPlayer;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Galaxy Watch 8 Classic hoparlörü / Bluetooth kulaklığı üzerinden sesli asistan oynatıcısı:
 * - Wear OS'te varsayılan olarak 0'da kalan STREAM_MUSIC yerine doğrudan USAGE_ASSISTANT
 *   (STREAM_ASSISTANT) kanalını ve dahili saat hoparlörü yönlendirmesini (TYPE_BUILTIN_SPEAKER) kullanır.
 * - Bilgisayardan gelen Pocket TTS RIFF WAV (PCM16 / Float32) verisini tepe kazanç dengelemesiyle
 *   doğrudan bellek içi AudioTrack üzerinden oynatır; diğer biçimlerde MediaPlayer ve yerel Türkçe TTS'e düşer.
 */
public final class WatchSpeaker {
    private static final String TAG = "SovraWatchSpeaker";
    private static final long PLAYBACK_SAFETY_TIMEOUT_MS = 60_000L;
    private static final int CHIME_SAMPLE_RATE = 24_000;
    private static final int TARGET_WAV_PEAK = 29_500;
    private static final double MAX_WAV_BOOST = 4.5;

    public interface LevelListener {
        void onLevel(float level);
    }

    static final class ParsedWav {
        final short[] samples;
        final int sampleRate;
        final int channels;

        ParsedWav(short[] samples, int sampleRate, int channels) {
            this.samples = samples;
            this.sampleRate = sampleRate;
            this.channels = channels;
        }
    }

    private final Context context;
    private final AudioManager audioManager;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Object lock = new Object();

    private MediaPlayer activePlayer;
    private AudioTrack activeWavTrack;
    private Thread activeWavThread;
    private volatile boolean wavStopSignal = false;
    private File activeTempFile;
    private AudioFocusRequest activeFocusRequest;
    private Runnable activeDoneCallback;
    private Runnable safetyTimeoutTask;
    private volatile boolean speaking = false;
    private volatile LevelListener levelListener;

    private TextToSpeech tts;
    private boolean ttsInitializing = false;
    private boolean ttsReady = false;
    private String pendingTtsText;
    private Runnable pendingTtsDone;

    public WatchSpeaker(Context context) {
        this.context = context.getApplicationContext();
        this.audioManager = (AudioManager) this.context.getSystemService(Context.AUDIO_SERVICE);
    }

    public void setLevelListener(LevelListener listener) {
        this.levelListener = listener;
    }

    public boolean isSpeaking() {
        return speaking;
    }

    private int activeUsage() {
        if (audioManager != null) {
            try {
                if (audioManager.getStreamVolume(AudioManager.STREAM_MUSIC) > 0) {
                    return AudioAttributes.USAGE_MEDIA;
                }
            } catch (Throwable ignored) {
            }
        }
        return AudioAttributes.USAGE_ASSISTANT;
    }

    private AudioAttributes speechAttributes() {
        return new AudioAttributes.Builder()
                .setUsage(activeUsage())
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
    }

    private AudioAttributes chimeAttributes() {
        return new AudioAttributes.Builder()
                .setUsage(activeUsage())
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
    }

    /**
     * Harici kulaklık bağlı değilse dahili saat hoparlörünü bulur ve medya/TTS ses kanalı 0'da
     * unutulmuşsa duyulabilir seviyeye çıkarır.
     */
    private AudioDeviceInfo prepareWatchOutputDevice() {
        if (audioManager == null) return null;
        AudioDeviceInfo builtinSpeaker = null;
        boolean hasExternalHeadset = false;
        try {
            AudioDeviceInfo[] outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
            if (outputs != null) {
                for (AudioDeviceInfo dev : outputs) {
                    if (dev == null) continue;
                    int type = dev.getType();
                    if (type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                            || type == AudioDeviceInfo.TYPE_BLE_HEADSET
                            || type == AudioDeviceInfo.TYPE_BLE_SPEAKER
                            || type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
                            || type == AudioDeviceInfo.TYPE_WIRED_HEADSET
                            || type == AudioDeviceInfo.TYPE_USB_HEADSET) {
                        hasExternalHeadset = true;
                    } else if (type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                        builtinSpeaker = dev;
                    }
                }
            }
        } catch (Throwable ignored) {
        }

        if (!hasExternalHeadset) {
            ensureAudibleStreamVolumes();
            return builtinSpeaker;
        }
        return null;
    }

    private void ensureAudibleStreamVolumes() {
        if (audioManager == null) return;
        try {
            int maxMusic = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            int curMusic = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC);
            if (maxMusic > 0 && curMusic <= 2) {
                int target = Math.max(3, Math.round(maxMusic * 0.80f));
                audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0);
                Log.i(TAG, "Raised watch STREAM_MUSIC volume from " + curMusic + " to " + target + "/" + maxMusic);
            }
        } catch (Throwable ignored) {
        }
    }

    /** Saat kontrollerinden sesi tek dokunuşla kademeli artırma/döngüleme yardımcısı. */
    public int cycleWatchSpeakerVolume() {
        if (audioManager == null) return 0;
        try {
            int max = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            if (max <= 0) return 0;
            int cur = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC);
            int next;
            if (cur < Math.round(max * 0.55f)) {
                next = Math.round(max * 0.73f);
            } else if (cur < Math.round(max * 0.90f)) {
                next = max;
            } else {
                next = Math.max(2, Math.round(max * 0.47f));
            }
            audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, next, 0);
            playWakeChimeBlocking();
            return Math.round((next * 100f) / max);
        } catch (Throwable ignored) {
            return 0;
        }
    }

    public int getWatchSpeakerVolumePercent() {
        if (audioManager == null) return 75;
        try {
            int max = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            int cur = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC);
            if (max <= 0) return 75;
            return Math.round((cur * 100f) / max);
        } catch (Throwable ignored) {
            return 75;
        }
    }

    /** "Hey Sovra" algılandığında veya küreye dokunulduğunda çalınan net uyanma tonu + çift bilek dokunuşu. */
    public void playWakeChimeBlocking() {
        vibratePattern(new long[]{0, 55, 40, 75}, -1);
        playPcmToneSync(synthesizeWakeChime());
    }

    /** Arka plandaki bir görev tamamlandığında çalınan zümrüt bitiş melodisi + belirgin bilek titreşimi. */
    public void playTaskCompletedChimeBlocking() {
        vibratePattern(new long[]{0, 80, 60, 90, 60, 120}, -1);
        playPcmToneSync(synthesizeCompletionChime());
    }

    public void vibrateTick() {
        vibratePattern(new long[]{0, 18}, -1);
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
            AudioDeviceInfo preferredSpeaker = prepareWatchOutputDevice();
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
            if (preferredSpeaker != null) {
                track.setPreferredDevice(preferredSpeaker);
            }
            track.play();
            track.write(pcm, 0, pcm.length);
            long durationMs = (long) ((pcm.length * 1000.0) / CHIME_SAMPLE_RATE) + 45L;
            Thread.sleep(durationMs);
        } catch (Throwable error) {
            try {
                ToneGenerator tg = new ToneGenerator(AudioManager.STREAM_VOICE_CALL, 85);
                tg.startTone(ToneGenerator.TONE_PROP_BEEP2, 150);
                Thread.sleep(180);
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
        int n1 = (int) (CHIME_SAMPLE_RATE * 0.090);
        int gap = (int) (CHIME_SAMPLE_RATE * 0.016);
        int n2 = (int) (CHIME_SAMPLE_RATE * 0.130);
        short[] out = new short[n1 + gap + n2];
        fillTone(out, 0, n1, 587.33, 0.70);
        fillTone(out, n1 + gap, n2, 880.00, 0.78);
        return out;
    }

    private static short[] synthesizeCompletionChime() {
        int n1 = (int) (CHIME_SAMPLE_RATE * 0.080);
        int g1 = (int) (CHIME_SAMPLE_RATE * 0.014);
        int n2 = (int) (CHIME_SAMPLE_RATE * 0.080);
        int g2 = (int) (CHIME_SAMPLE_RATE * 0.014);
        int n3 = (int) (CHIME_SAMPLE_RATE * 0.145);
        short[] out = new short[n1 + g1 + n2 + g2 + n3];
        fillTone(out, 0, n1, 659.25, 0.68); // E5
        fillTone(out, n1 + g1, n2, 783.99, 0.74); // G5
        fillTone(out, n1 + g1 + n2 + g2, n3, 987.77, 0.80); // B5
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
            emitLevel(0f);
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

            // 1. Birincil yol: RIFF WAV (PCM16 / Float32) verisini doğrudan bellek içi AudioTrack ile çal!
            ParsedWav wav = parseWavToNormalizedPcm16(bytes);
            if (wav != null && wav.samples.length > 0) {
                playParsedWavViaAudioTrack(wav, completed, finish, fallbackText, onDone);
                return;
            }

            // 2. Samsung Wear OS MediaPlayer kısa (<3 sn) Pocket TTS MP3 kliplerini "0 frames delivered"
            // ile yuttuğu için MP3/AAC/OGG verisini MediaExtractor + MediaCodec ile doğrudan PCM16'ya
            // çözüp kendi süreç içi AudioTrack hattımızdan garantili çal!
            String ext = extensionForMime(mimeType);
            File dir = new File(context.getCacheDir(), "sovra_watch_audio");
            if (!dir.exists()) dir.mkdirs();
            File temp = new File(dir, "reply_" + System.currentTimeMillis() + "." + ext);
            try (FileOutputStream fos = new FileOutputStream(temp)) {
                fos.write(bytes);
                fos.flush();
            }

            ParsedWav decodedCompressed = decodeCompressedFileToNormalizedPcm16(temp);
            if (decodedCompressed != null && decodedCompressed.samples.length > 0) {
                try {
                    temp.delete();
                } catch (Throwable ignored) {
                }
                playParsedWavViaAudioTrack(decodedCompressed, completed, finish, fallbackText, onDone);
                return;
            }

            // 3. Son yedek yol: MediaPlayer -> yerel Türkçe TTS
            AudioDeviceInfo preferredSpeaker = prepareWatchOutputDevice();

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
                Log.w(TAG, "MediaPlayer error what=" + what + " extra=" + extra + ", falling back to TTS");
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
            if (preferredSpeaker != null) {
                player.setPreferredDevice(preferredSpeaker);
            }
            player.setVolume(1.0f, 1.0f);
            speaking = true;
            Log.i(TAG, "Playing compressed audio via MediaPlayer (USAGE_ASSISTANT, bytes=" + bytes.length + ")");
            player.start();
        } catch (Throwable error) {
            Log.w(TAG, "Audio playback failed, falling back to TTS: " + error.getMessage());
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

    private void playParsedWavViaAudioTrack(
            ParsedWav wav,
            AtomicBoolean completed,
            Runnable finish,
            String fallbackText,
            Runnable onDone) {
        AudioDeviceInfo preferredSpeaker = prepareWatchOutputDevice();
        requestAudioFocus();

        int channelMask = wav.channels >= 2 ? AudioFormat.CHANNEL_OUT_STEREO : AudioFormat.CHANNEL_OUT_MONO;
        int minBuf = AudioTrack.getMinBufferSize(wav.sampleRate, channelMask, AudioFormat.ENCODING_PCM_16BIT);
        int chunkSamples = Math.max(512, (wav.sampleRate / 25) * Math.max(1, wav.channels)); // ~40 ms
        int bufBytes = Math.max(minBuf > 0 ? minBuf * 2 : 8192, chunkSamples * 4);

        AudioTrack track = new AudioTrack.Builder()
                .setAudioAttributes(speechAttributes())
                .setAudioFormat(new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(wav.sampleRate)
                        .setChannelMask(channelMask)
                        .build())
                .setBufferSizeInBytes(bufBytes)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build();

        if (track.getState() != AudioTrack.STATE_INITIALIZED) {
            try {
                track.release();
            } catch (Throwable ignored) {
            }
            if (completed.compareAndSet(false, true)) {
                abandonAudioFocus();
                speakFallbackText(fallbackText, onDone);
            }
            return;
        }

        if (preferredSpeaker != null) {
            track.setPreferredDevice(preferredSpeaker);
        }

        wavStopSignal = false;
        Thread playbackThread = new Thread(() -> {
            try {
                Log.i(TAG, "Playing Pocket TTS WAV via AudioTrack (USAGE_ASSISTANT, rate="
                        + wav.sampleRate + "Hz, samples=" + wav.samples.length
                        + ", speaker=" + (preferredSpeaker != null) + ")");
                track.play();
                int offset = 0;
                while (offset < wav.samples.length && !wavStopSignal) {
                    int toWrite = Math.min(chunkSamples, wav.samples.length - offset);
                    emitChunkLevel(wav.samples, offset, toWrite);
                    int written = track.write(wav.samples, offset, toWrite, AudioTrack.WRITE_BLOCKING);
                    if (written <= 0) break;
                    offset += written;
                }
                if (!wavStopSignal) {
                    // Son tamponun hoparlörden tamamen çıkması için kısa bekleme
                    long tailMs = Math.min(260L, (bufBytes * 1000L) / Math.max(1, wav.sampleRate * 2 * wav.channels));
                    Thread.sleep(Math.max(80L, tailMs));
                }
                Log.i(TAG, "Pocket TTS WAV playback finished cleanly");
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            } catch (Throwable err) {
                Log.w(TAG, "AudioTrack WAV write error: " + err.getMessage());
            } finally {
                emitLevel(0f);
                finish.run();
            }
        }, "sovra-watch-wav-out");
        playbackThread.setDaemon(true);

        synchronized (lock) {
            activeWavTrack = track;
            activeWavThread = playbackThread;
            activeDoneCallback = finish;
            safetyTimeoutTask = finish;
        }
        main.postDelayed(finish, PLAYBACK_SAFETY_TIMEOUT_MS);
        speaking = true;
        playbackThread.start();
    }

    static ParsedWav parseWavToNormalizedPcm16(byte[] bytes) {
        if (bytes == null || bytes.length < 44) return null;
        if (bytes[0] != 'R' || bytes[1] != 'I' || bytes[2] != 'F' || bytes[3] != 'F') return null;
        if (bytes[8] != 'W' || bytes[9] != 'A' || bytes[10] != 'V' || bytes[11] != 'E') return null;

        ByteBuffer bb = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN);
        int audioFormat = -1;
        int channels = 1;
        int sampleRate = 24_000;
        int bitsPerSample = 16;
        int dataOffset = -1;
        int dataSize = 0;

        int pos = 12;
        while (pos + 8 <= bytes.length) {
            boolean isFmt = bytes[pos] == 'f' && bytes[pos + 1] == 'm' && bytes[pos + 2] == 't' && bytes[pos + 3] == ' ';
            boolean isData = bytes[pos] == 'd' && bytes[pos + 1] == 'a' && bytes[pos + 2] == 't' && bytes[pos + 3] == 'a';
            int chunkSize = bb.getInt(pos + 4);
            int chunkDataPos = pos + 8;
            if (isData) {
                dataOffset = chunkDataPos;
                dataSize = chunkSize < 0
                        ? (bytes.length - chunkDataPos)
                        : Math.min(chunkSize, bytes.length - chunkDataPos);
                break;
            }
            if (chunkSize < 0) break;
            if (isFmt && chunkDataPos + 16 <= bytes.length) {
                audioFormat = bb.getShort(chunkDataPos) & 0xffff;
                channels = Math.max(1, bb.getShort(chunkDataPos + 2) & 0xffff);
                sampleRate = bb.getInt(chunkDataPos + 4);
                bitsPerSample = bb.getShort(chunkDataPos + 14) & 0xffff;
            }
            int padded = chunkSize + (chunkSize & 1);
            if (pos + 8 + padded <= pos) break;
            pos = chunkDataPos + padded;
        }

        if (dataOffset < 0 || dataSize <= 0 || sampleRate < 8_000 || sampleRate > 96_000 || channels > 2) {
            return null;
        }

        short[] samples;
        int peak = 0;
        if (audioFormat == 1 && bitsPerSample == 16) {
            int count = dataSize / 2;
            samples = new short[count];
            for (int i = 0; i < count; i++) {
                short s = bb.getShort(dataOffset + i * 2);
                samples[i] = s;
                int abs = Math.abs((int) s);
                if (abs > peak) peak = abs;
            }
        } else if (audioFormat == 3 && bitsPerSample == 32) {
            int count = dataSize / 4;
            samples = new short[count];
            for (int i = 0; i < count; i++) {
                float f = bb.getFloat(dataOffset + i * 4);
                if (Float.isNaN(f) || Float.isInfinite(f)) f = 0f;
                int s = Math.max(-32767, Math.min(32767, Math.round(f * 32767f)));
                samples[i] = (short) s;
                int abs = Math.abs(s);
                if (abs > peak) peak = abs;
            }
        } else {
            return null;
        }

        // Saat mikro-hoparlöründe net duyulması için yumuşak tepe kazanç dengelemesi
        normalizePeakInPlace(samples, peak);
        return new ParsedWav(samples, sampleRate, channels);
    }

    private static void normalizePeakInPlace(short[] samples, int peak) {
        if (samples == null || samples.length == 0) return;
        if (peak > 200 && peak < TARGET_WAV_PEAK) {
            double gain = Math.min(MAX_WAV_BOOST, (double) TARGET_WAV_PEAK / peak);
            if (gain > 1.05) {
                for (int i = 0; i < samples.length; i++) {
                    int boosted = (int) Math.round(samples[i] * gain);
                    if (boosted > 32767) boosted = 32767;
                    else if (boosted < -32767) boosted = -32767;
                    samples[i] = (short) boosted;
                }
            }
        }
    }

    /**
     * MP3 / AAC / OGG ses dosyasını MediaExtractor + MediaCodec ile süreç içinde doğrudan 16-bit
     * PCM örnek dizisine çözer (Wear OS MediaPlayerService offload sıfır-kare hatasını tamamen aşar).
     */
    private static ParsedWav decodeCompressedFileToNormalizedPcm16(File file) {
        if (file == null || !file.exists() || file.length() < 32) return null;
        MediaExtractor extractor = new MediaExtractor();
        MediaCodec codec = null;
        try {
            extractor.setDataSource(file.getAbsolutePath());
            int audioTrackIdx = -1;
            MediaFormat inputFormat = null;
            String mime = null;
            for (int i = 0; i < extractor.getTrackCount(); i++) {
                MediaFormat fmt = extractor.getTrackFormat(i);
                String m = fmt.getString(MediaFormat.KEY_MIME);
                if (m != null && m.startsWith("audio/")) {
                    audioTrackIdx = i;
                    inputFormat = fmt;
                    mime = m;
                    break;
                }
            }
            if (audioTrackIdx < 0 || inputFormat == null || mime == null) return null;

            extractor.selectTrack(audioTrackIdx);
            int sampleRate = inputFormat.containsKey(MediaFormat.KEY_SAMPLE_RATE)
                    ? inputFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    : 24_000;
            int channels = inputFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)
                    ? Math.max(1, inputFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
                    : 1;
            int pcmEncoding = AudioFormat.ENCODING_PCM_16BIT;

            codec = MediaCodec.createDecoderByType(mime);
            codec.configure(inputFormat, null, null, 0);
            codec.start();

            ByteArrayOutputStream pcmOut = new ByteArrayOutputStream(Math.max(32_768, (int) file.length() * 6));
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean inputDone = false;
            boolean outputDone = false;
            long deadlineMs = System.currentTimeMillis() + 8_000L;

            while (!outputDone && System.currentTimeMillis() < deadlineMs) {
                if (!inputDone) {
                    int inIdx = codec.dequeueInputBuffer(10_000L);
                    if (inIdx >= 0) {
                        ByteBuffer inBuf = codec.getInputBuffer(inIdx);
                        if (inBuf != null) {
                            int sampleSize = extractor.readSampleData(inBuf, 0);
                            if (sampleSize < 0) {
                                codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                inputDone = true;
                            } else {
                                long pts = extractor.getSampleTime();
                                codec.queueInputBuffer(inIdx, 0, sampleSize, Math.max(0L, pts), 0);
                                extractor.advance();
                            }
                        }
                    }
                }

                int outIdx = codec.dequeueOutputBuffer(info, 10_000L);
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat outFmt = codec.getOutputFormat();
                    if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                        sampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    }
                    if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                        channels = Math.max(1, outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT));
                    }
                    if (outFmt.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                        pcmEncoding = outFmt.getInteger(MediaFormat.KEY_PCM_ENCODING);
                    }
                } else if (outIdx >= 0) {
                    ByteBuffer outBuf = codec.getOutputBuffer(outIdx);
                    if (outBuf != null && info.size > 0) {
                        outBuf.position(info.offset);
                        outBuf.limit(info.offset + info.size);
                        byte[] chunk = new byte[info.size];
                        outBuf.get(chunk);
                        pcmOut.write(chunk, 0, chunk.length);
                    }
                    codec.releaseOutputBuffer(outIdx, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                        outputDone = true;
                    }
                }
            }

            byte[] rawPcm = pcmOut.toByteArray();
            if (rawPcm.length < 4) return null;

            ByteBuffer pcmBb = ByteBuffer.wrap(rawPcm).order(ByteOrder.LITTLE_ENDIAN);
            short[] samples;
            int peak = 0;
            if (pcmEncoding == AudioFormat.ENCODING_PCM_FLOAT) {
                int count = rawPcm.length / 4;
                samples = new short[count];
                for (int i = 0; i < count; i++) {
                    float f = pcmBb.getFloat(i * 4);
                    if (Float.isNaN(f) || Float.isInfinite(f)) f = 0f;
                    int s = Math.max(-32767, Math.min(32767, Math.round(f * 32767f)));
                    samples[i] = (short) s;
                    int abs = Math.abs(s);
                    if (abs > peak) peak = abs;
                }
            } else {
                int count = rawPcm.length / 2;
                samples = new short[count];
                for (int i = 0; i < count; i++) {
                    short s = pcmBb.getShort(i * 2);
                    samples[i] = s;
                    int abs = Math.abs((int) s);
                    if (abs > peak) peak = abs;
                }
            }

            normalizePeakInPlace(samples, peak);
            Log.i(TAG, "Decoded compressed audio to PCM16 via MediaCodec (mime=" + mime
                    + ", rate=" + sampleRate + "Hz, ch=" + channels + ", samples=" + samples.length + ")");
            return new ParsedWav(samples, sampleRate, channels);
        } catch (Throwable error) {
            Log.w(TAG, "MediaCodec decode failed, falling back to MediaPlayer: " + error.getMessage());
            return null;
        } finally {
            if (codec != null) {
                try {
                    codec.stop();
                } catch (Throwable ignored) {
                }
                try {
                    codec.release();
                } catch (Throwable ignored) {
                }
            }
            try {
                extractor.release();
            } catch (Throwable ignored) {
            }
        }
    }

    private void emitChunkLevel(short[] samples, int offset, int length) {
        LevelListener listener = this.levelListener;
        if (listener == null || length <= 0) return;
        double sum = 0.0;
        int end = Math.min(samples.length, offset + length);
        int n = end - offset;
        if (n <= 0) return;
        for (int i = offset; i < end; i += 2) {
            double v = samples[i];
            sum += v * v;
        }
        double rms = Math.sqrt(sum / Math.max(1, n / 2));
        float norm = (float) Math.min(1.0, Math.max(0.08, rms / 9500.0));
        emitLevel(norm);
    }

    private void emitLevel(float level) {
        LevelListener listener = this.levelListener;
        if (listener != null) {
            try {
                listener.onLevel(level);
            } catch (Throwable ignored) {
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
        prepareWatchOutputDevice();
        AtomicBoolean completed = new AtomicBoolean(false);
        Runnable finish = () -> {
            if (!completed.compareAndSet(false, true)) return;
            speaking = false;
            emitLevel(0f);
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
            Bundle params = new Bundle();
            params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f);
            speaking = true;
            Log.i(TAG, "Speaking fallback TTS on watch (chars=" + text.length() + ")");
            int res = tts.speak(text, TextToSpeech.QUEUE_FLUSH, params, utteranceId);
            if (res != TextToSpeech.SUCCESS) finish.run();
        } catch (Throwable error) {
            finish.run();
        }
    }

    public void stopCurrent() {
        speaking = false;
        wavStopSignal = true;
        emitLevel(0f);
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
        AudioTrack wavTrack;
        Thread wavThread;
        File temp;
        synchronized (lock) {
            clearTimeoutLocked();
            player = activePlayer;
            activePlayer = null;
            wavTrack = activeWavTrack;
            activeWavTrack = null;
            wavThread = activeWavThread;
            activeWavThread = null;
            temp = activeTempFile;
            activeTempFile = null;
            activeDoneCallback = null;
        }
        wavStopSignal = true;
        if (wavTrack != null) {
            try {
                wavTrack.pause();
                wavTrack.flush();
            } catch (Throwable ignored) {
            }
            try {
                wavTrack.stop();
            } catch (Throwable ignored) {
            }
            try {
                wavTrack.release();
            } catch (Throwable ignored) {
            }
        }
        if (wavThread != null && wavThread != Thread.currentThread()) {
            wavThread.interrupt();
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
