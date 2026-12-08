package app.orkestra.mobile.heysovra;

import android.content.Context;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.util.Log;

/**
 * Hey Sovra ses işleme, uyarlamalı VAD, sessiz konuşma kazanç dengeleme ve
 * dahili mikrofon yönlendirme yardımcıları.
 */
public final class HeySovraAudioUtils {
    private static final String TAG = "HeySovraAudio";

    static final double MIN_NOISE_FLOOR = 12.0;
    static final double MAX_NOISE_FLOOR = 320.0;
    static final int NORMALIZE_MIN_PEAK = 160;
    static final int NORMALIZE_MAX_PEAK = 6_500;
    static final double NORMALIZE_TARGET_PEAK = 14_000.0;
    static final double NORMALIZE_MAX_GAIN = 8.0;

    private HeySovraAudioUtils() {}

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
        return Math.max(minSpeechRms, noiseFloor * 2.4 + 45.0);
    }

    public static double updateNoiseFloor(double currentFloor, double rms) {
        return Math.min(MAX_NOISE_FLOOR, Math.max(MIN_NOISE_FLOOR, currentFloor * 0.94 + rms * 0.06));
    }

    /**
     * Little-endian PCM16 verisindeki tepe genliği ölçer; kısık konuşmaları
     * (160 <= tepe < 6500) 14000 hedefine (en çok 8.0x kazanç) yumuşakça yükseltir.
     * Sessizlik ve zaten yüksek sesler değiştirilmeden döndürülür.
     */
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
            if (scaled > Short.MAX_VALUE) {
                scaled = Short.MAX_VALUE;
            } else if (scaled < Short.MIN_VALUE) {
                scaled = Short.MIN_VALUE;
            }
            out[idx] = (byte) (scaled & 0xff);
            out[idx + 1] = (byte) ((scaled >>> 8) & 0xff);
        }
        if ((pcmBytes.length & 1) == 1) {
            out[pcmBytes.length - 1] = pcmBytes[pcmBytes.length - 1];
        }
        return out;
    }

    /** Arayüz ses seviyesi animasyonu için 0.0..1.0 aralığında yumuşak düzey döner. */
    public static double normalizeLevel(double rms, double noiseFloor) {
        return Math.min(1.0, Math.max(0.0, (rms - noiseFloor) / 1800.0));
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
     * Önce MIC, yedek olarak VOICE_RECOGNITION kaynağıyla AudioRecord açar.
     * Android M+ cihazlarda aktif Bluetooth SCO araması yoksa dahili telefon mikrofonunu
     * (`TYPE_BUILTIN_MIC`) tercih edilen giriş olarak sabitler; eşleşmiş akıllı saat/kulaklık
     * mikrofonu çalamaz.
     */
    public static AudioRecord openBestAudioRecord(Context context, int sampleRate, int blockSamples) {
        int minBuf = AudioRecord.getMinBufferSize(
                sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        int bufSize = Math.max(minBuf * 2, blockSamples * 2 * 4);
        int[] sources = {MediaRecorder.AudioSource.MIC, MediaRecorder.AudioSource.VOICE_RECOGNITION};
        String[] sourceNames = {"MIC", "VOICE_RECOGNITION"};

        for (int i = 0; i < sources.length; i++) {
            int source = sources[i];
            String sourceName = sourceNames[i];
            try {
                AudioRecord rec = new AudioRecord(
                        source,
                        sampleRate,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        bufSize);
                if (rec.getState() == AudioRecord.STATE_INITIALIZED) {
                    String preferredDesc = applyPreferredBuiltInMic(context, rec);
                    logI("AudioRecord opened source=" + sourceName
                            + " sampleRate=" + sampleRate
                            + " bufSize=" + bufSize
                            + " preferredDevice=" + preferredDesc);
                    return rec;
                }
                rec.release();
            } catch (SecurityException | IllegalArgumentException error) {
                logW("AudioRecord open failed source=" + sourceName + " err=" + error.getClass().getSimpleName());
            }
        }
        logW("AudioRecord unavailable for all sources");
        return null;
    }

    private static String applyPreferredBuiltInMic(Context context, AudioRecord rec) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return "default";
        }
        try {
            AudioManager audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (audioManager == null) return "none(no-audio-manager)";
            if (audioManager.isBluetoothScoOn()) {
                return "bt-sco-active";
            }
            AudioDeviceInfo[] inputs = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS);
            if (inputs != null) {
                for (AudioDeviceInfo device : inputs) {
                    if (device != null && device.getType() == AudioDeviceInfo.TYPE_BUILTIN_MIC) {
                        boolean applied = rec.setPreferredDevice(device);
                        return "BUILTIN_MIC(id=" + device.getId() + ",applied=" + applied + ")";
                    }
                }
            }
            return "none(no-builtin-mic)";
        } catch (Throwable error) {
            return "error(" + error.getClass().getSimpleName() + ")";
        }
    }

    static void logI(String message) {
        try {
            Log.i(TAG, message);
        } catch (RuntimeException ignored) {
            // JVM birim testlerinde android.util.Log taklidi yoksayılır.
        }
    }

    static void logW(String message) {
        try {
            Log.w(TAG, message);
        } catch (RuntimeException ignored) {
            // JVM birim testlerinde android.util.Log taklidi yoksayılır.
        }
    }
}
