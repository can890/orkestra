package app.orkestra.watch.audio;

import android.content.Context;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Log;

/**
 * Akıllı saat mikrofon yakalama, gürültüye kilitlenmeyen uyarlamalı VAD, kısık konuşma kazanç
 * dengeleme ve canlı ses seviyesi normalleştirme yardımcıları.
 */
public final class WatchAudioUtils {
    private static final String TAG = "SovraWatchAudio";

    public static final double MIN_NOISE_FLOOR = 14.0;
    public static final double MAX_NOISE_FLOOR = 950.0;
    /** Sürekli TV/müzik sesi için taban üst sınırı (konuşma eşiği ≈ 2 × taban). */
    public static final double MAX_AMBIENT_FLOOR = 2_600.0;
    static final int NORMALIZE_MIN_PEAK = 160;
    static final int NORMALIZE_MAX_PEAK = 8_500;
    static final double NORMALIZE_TARGET_PEAK = 16_000.0;
    static final double NORMALIZE_MAX_GAIN = 9.0;

    private WatchAudioUtils() {}

    public static double computeRms(short[] samples, int count) {
        if (samples == null || count <= 0) return 0.0;
        int n = Math.min(count, samples.length);
        if (n <= 0) return 0.0;
        double sum = 0.0;
        for (int i = 0; i < n; i++) {
            double v = samples[i];
            sum += v * v;
        }
        return Math.sqrt(sum / n);
    }

    public static double adaptiveThreshold(double noiseFloor, double minSpeechRms) {
        return Math.max(minSpeechRms, noiseFloor * 1.95 + 48.0);
    }

    public static double updateNoiseFloor(double currentFloor, double rms) {
        double alpha = rms < currentFloor ? 0.12 : 0.06;
        double next = currentFloor * (1.0 - alpha) + rms * alpha;
        // Sürekli ortam sesiyle yükselmiş taban (TV/müzik) yavaşça izlenir; 950'de kesilirse
        // eşik ani düşer ve uyanma modeli yine aralıksız çalışırdı.
        double cap = currentFloor > MAX_NOISE_FLOOR ? MAX_AMBIENT_FLOOR : MAX_NOISE_FLOOR;
        return Math.min(cap, Math.max(MIN_NOISE_FLOOR, next));
    }

    /**
     * Sürekli ortam sesi (TV, klima, dış ortam) nedeniyle VAD tabanı düşükte kilitlendiğinde
     * tabanı gözlenen kararlı ortalama RMS seviyesine hızla yaklaştırır.
     */
    /**
     * Cihaz içi uyanma modeli 8 sn boyunca "Hey Sovra" duymadan sürekli ses işlediyse o ses
     * ortam gürültüsüdür: tabanı ortalamaya çeker ki model aralıksız çalışıp pili bitirmesin.
     */
    public static double absorbContinuousAmbient(double currentFloor, double meanRms) {
        double blended = currentFloor * 0.25 + meanRms * 0.75;
        return Math.min(MAX_AMBIENT_FLOOR, Math.max(currentFloor, Math.max(MIN_NOISE_FLOOR, blended)));
    }

    public static double recalibrateAmbientFloor(double currentFloor, double observedAmbientRms) {
        double blended = currentFloor * 0.30 + observedAmbientRms * 0.70;
        return Math.min(MAX_NOISE_FLOOR, Math.max(MIN_NOISE_FLOOR, blended));
    }

    public static byte[] normalizeQuietPcm16(byte[] pcmBytes) {
        if (pcmBytes == null || pcmBytes.length < 2) return pcmBytes;
        int sampleCount = pcmBytes.length / 2;
        int peak = 0;
        for (int i = 0; i < sampleCount; i++) {
            int idx = i * 2;
            short sample = (short) ((pcmBytes[idx] & 0xff) | ((pcmBytes[idx + 1] & 0xff) << 8));
            int abs = Math.abs((int) sample);
            if (abs > peak) peak = abs;
        }
        if (peak < NORMALIZE_MIN_PEAK || peak >= NORMALIZE_MAX_PEAK) {
            return pcmBytes;
        }
        double gain = Math.min(NORMALIZE_MAX_GAIN, NORMALIZE_TARGET_PEAK / peak);
        byte[] out = new byte[pcmBytes.length];
        for (int i = 0; i < sampleCount; i++) {
            int idx = i * 2;
            short sample = (short) ((pcmBytes[idx] & 0xff) | ((pcmBytes[idx + 1] & 0xff) << 8));
            int scaled = (int) Math.round(sample * gain);
            if (scaled > Short.MAX_VALUE) scaled = Short.MAX_VALUE;
            else if (scaled < Short.MIN_VALUE) scaled = Short.MIN_VALUE;
            out[idx] = (byte) (scaled & 0xff);
            out[idx + 1] = (byte) ((scaled >>> 8) & 0xff);
        }
        if ((pcmBytes.length & 1) == 1) {
            out[pcmBytes.length - 1] = pcmBytes[pcmBytes.length - 1];
        }
        return out;
    }

    public static float normalizeLevel(double rms, double noiseFloor) {
        double raw = (rms - noiseFloor) / 1600.0;
        return (float) Math.min(1.0, Math.max(0.0, raw));
    }

    public static byte[] shortsToLittleEndianBytes(short[] samples, int count) {
        if (samples == null || count <= 0) return new byte[0];
        int n = Math.min(count, samples.length);
        byte[] out = new byte[n * 2];
        for (int i = 0; i < n; i++) {
            short s = samples[i];
            out[i * 2] = (byte) (s & 0xff);
            out[i * 2 + 1] = (byte) ((s >>> 8) & 0xff);
        }
        return out;
    }

    /**
     * Halka tampondaki en yeni {@code count} bloğu (eskiden yeniye) little-endian PCM16 bayta
     * çevirir (sahip-ses doğrulaması için uyanma sesi). Boşsa {@code null} döner.
     */
    public static byte[] ringTailToPcm16(
            short[][] ring, int[] ringLens, int ringHead, int ringCount, int count) {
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
    public static void appendCappedPcm(
            java.io.ByteArrayOutputStream out, short[] block, int count, int maxBytes) {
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

    public static AudioRecord openBestAudioRecord(Context context, int sampleRate, int blockSamples) {
        int minBuf = AudioRecord.getMinBufferSize(
                sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        // Uyanma yanıtı beklenirken kaydın başı taşmasın.
        int bufSize = Math.max(minBuf * 2, blockSamples * 2 * 45);
        int[] sources = {MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC};
        for (int source : sources) {
            try {
                AudioRecord rec = new AudioRecord(
                        source,
                        sampleRate,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        bufSize);
                if (rec.getState() == AudioRecord.STATE_INITIALIZED) {
                    applyBuiltInMic(context, rec);
                    return rec;
                }
                rec.release();
            } catch (SecurityException | IllegalArgumentException error) {
                logW("AudioRecord open failed: " + error.getClass().getSimpleName());
            }
        }
        return null;
    }

    private static void applyBuiltInMic(Context context, AudioRecord rec) {
        if (context == null) return;
        try {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            for (AudioDeviceInfo dev : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                if (dev.getType() == AudioDeviceInfo.TYPE_BUILTIN_MIC) {
                    rec.setPreferredDevice(dev);
                    return;
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static void logW(String msg) {
        try {
            Log.w(TAG, msg);
        } catch (Throwable ignored) {
        }
    }
}
