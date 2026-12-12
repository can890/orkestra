package app.orkestra.mobile.heysovra;

import android.content.Context;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.os.Build;
import android.util.Log;
import java.util.List;

/**
 * Hey Sovra ses işleme, uyarlamalı VAD, sessiz konuşma kazanç dengeleme,
 * akıllı kulaklık/Bluetooth mikrofon yönlendirme ve çağrı/VoIP güvenlik yardımcıları.
 */
public final class HeySovraAudioUtils {
    private static final String TAG = "HeySovraAudio";

    static final double MIN_NOISE_FLOOR = 12.0;
    static final double MAX_NOISE_FLOOR = 320.0;
    /** Sürekli TV/ortam sesi için geçici taban üst sınırı (hold sırasında). */
    static final double MAX_AMBIENT_FLOOR = 1_800.0;
    static final int NORMALIZE_MIN_PEAK = 160;
    static final int NORMALIZE_MAX_PEAK = 6_500;
    static final double NORMALIZE_TARGET_PEAK = 14_000.0;
    static final double NORMALIZE_MAX_GAIN = 8.0;

    // Android API sabitleri (saf JVM birim testlerinde doğrudan erişilebilir).
    static final int DEVICE_TYPE_WIRED_HEADSET = 3; // AudioDeviceInfo.TYPE_WIRED_HEADSET
    static final int DEVICE_TYPE_BLUETOOTH_SCO = 7; // AudioDeviceInfo.TYPE_BLUETOOTH_SCO
    static final int DEVICE_TYPE_BUILTIN_MIC = 15; // AudioDeviceInfo.TYPE_BUILTIN_MIC
    static final int DEVICE_TYPE_USB_HEADSET = 22; // AudioDeviceInfo.TYPE_USB_HEADSET
    static final int DEVICE_TYPE_BLE_HEADSET = 26; // AudioDeviceInfo.TYPE_BLE_HEADSET

    private static volatile boolean ownsCommunicationDevice = false;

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

    /** Tüm örneklerin sıfır olup olmadığını denetler (Android mikrofon gizlilik kilidi tespiti). */
    public static boolean isAllZeroPcm(short[] samples, int count) {
        if (samples == null || count <= 0) return true;
        int n = Math.min(count, samples.length);
        for (int i = 0; i < n; i++) {
            if (samples[i] != 0) return false;
        }
        return true;
    }

    public static double adaptiveThreshold(double noiseFloor, double minSpeechRms) {
        return Math.max(minSpeechRms, noiseFloor * 2.4 + 45.0);
    }

    public static double updateNoiseFloor(double currentFloor, double rms) {
        return Math.min(MAX_NOISE_FLOOR, Math.max(MIN_NOISE_FLOOR, currentFloor * 0.94 + rms * 0.06));
    }

    /**
     * Yerel uyanma modeli 8 sn boyunca "Hey Sovra" duymadan sürekli ses işlediyse (TV/müzik),
     * tabanı ortam ortalama RMS'ine nazikçe uyarlar ki KWS aralıksız yanlış uyanma üretmesin.
     */
    public static double absorbContinuousAmbient(double currentFloor, double meanRms) {
        double blended = currentFloor * 0.30 + meanRms * 0.70;
        return Math.min(MAX_AMBIENT_FLOOR, Math.max(currentFloor, Math.max(MIN_NOISE_FLOOR, blended)));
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
        shortsToLittleEndianBytes(samples, n, out);
        return out;
    }

    /**
     * Önceden ayrılmış hedef tampona sıfır bellek tahsisiyle little-endian PCM16 yazar.
     * Yazılan bayt uzunluğunu döner.
     */
    public static int shortsToLittleEndianBytes(short[] samples, int count, byte[] dest) {
        if (samples == null || dest == null || count <= 0) return 0;
        int n = Math.min(count, Math.min(samples.length, dest.length / 2));
        for (int i = 0; i < n; i++) {
            short s = samples[i];
            dest[i * 2] = (byte) (s & 0xff);
            dest[i * 2 + 1] = (byte) ((s >>> 8) & 0xff);
        }
        return n * 2;
    }

    public static boolean isExternalHeadsetMicType(int deviceType) {
        return deviceType == DEVICE_TYPE_WIRED_HEADSET
                || deviceType == DEVICE_TYPE_USB_HEADSET
                || deviceType == DEVICE_TYPE_BLE_HEADSET
                || deviceType == DEVICE_TYPE_BLUETOOTH_SCO;
    }

    public static boolean isBluetoothHeadsetMicType(int deviceType) {
        return deviceType == DEVICE_TYPE_BLE_HEADSET || deviceType == DEVICE_TYPE_BLUETOOTH_SCO;
    }

    public static boolean isExternalHeadsetMic(AudioDeviceInfo device) {
        if (device == null || !device.isSource()) return false;
        return isExternalHeadsetMicType(device.getType());
    }

    /**
     * Bağlı ses giriş türleri arasından en uygun mikrofonu seçer:
     * 1) Kablolu/USB kulaklık (`TYPE_WIRED_HEADSET` / `TYPE_USB_HEADSET`)
     * 2) Bluetooth kulaklık (`TYPE_BLE_HEADSET` / `TYPE_BLUETOOTH_SCO`)
     * 3) Harici kulaklık yoksa dahili mikrofon (`TYPE_BUILTIN_MIC`)
     * Uygun cihaz yoksa -1 döner.
     */
    public static int selectPreferredInputDeviceType(int[] deviceTypes) {
        if (deviceTypes == null || deviceTypes.length == 0) return -1;
        boolean hasWired = false;
        boolean hasUsb = false;
        boolean hasBle = false;
        boolean hasBtSco = false;
        boolean hasBuiltIn = false;
        for (int type : deviceTypes) {
            if (type == DEVICE_TYPE_WIRED_HEADSET) hasWired = true;
            else if (type == DEVICE_TYPE_USB_HEADSET) hasUsb = true;
            else if (type == DEVICE_TYPE_BLE_HEADSET) hasBle = true;
            else if (type == DEVICE_TYPE_BLUETOOTH_SCO) hasBtSco = true;
            else if (type == DEVICE_TYPE_BUILTIN_MIC) hasBuiltIn = true;
        }
        if (hasWired) return DEVICE_TYPE_WIRED_HEADSET;
        if (hasUsb) return DEVICE_TYPE_USB_HEADSET;
        if (hasBle) return DEVICE_TYPE_BLE_HEADSET;
        if (hasBtSco) return DEVICE_TYPE_BLUETOOTH_SCO;
        if (hasBuiltIn) return DEVICE_TYPE_BUILTIN_MIC;
        return -1;
    }

    /** Telefon görüşmesi, zil sesi veya VoIP (WhatsApp/Meet/Zoom) aktif mi? */
    public static boolean isCallOrVoipMode(int audioMode) {
        if (audioMode == AudioManager.MODE_IN_CALL
                || audioMode == AudioManager.MODE_IN_COMMUNICATION
                || audioMode == AudioManager.MODE_RINGTONE) {
            return true;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                && audioMode == AudioManager.MODE_CALL_SCREENING) {
            return true;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && (audioMode == AudioManager.MODE_CALL_REDIRECT
                        || audioMode == AudioManager.MODE_COMMUNICATION_REDIRECT)) {
            return true;
        }
        return false;
    }

    public static boolean isCallOrVoipActive(Context context) {
        if (context == null) return false;
        try {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            return am != null && isCallOrVoipMode(am.getMode());
        } catch (Throwable ignored) {
            return false;
        }
    }

    /**
     * Görüşme tipi gürültü bastırmayı tercih eder. Desteklenmiyorsa eski kaynakları dener.
     * Harici kablolu/USB veya Bluetooth kulaklık bağlıysa onu tercih eder; yalnızca
     * harici kulaklık mikrofonu yokken dahili mikrofonu (`TYPE_BUILTIN_MIC`) sabitler.
     */
    public static AudioRecord openBestAudioRecord(Context context, int sampleRate, int blockSamples) {
        int minBuf = AudioRecord.getMinBufferSize(
                sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        // Uyanma yanıtı beklenirken kaydın başı taşmasın.
        int bufSize = Math.max(minBuf * 2, blockSamples * 2 * 45);
        int[] sources = {MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                MediaRecorder.AudioSource.MIC, MediaRecorder.AudioSource.VOICE_RECOGNITION};
        String[] sourceNames = {"VOICE_COMMUNICATION", "MIC", "VOICE_RECOGNITION"};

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
                    String preferredDesc = applyPreferredInputMic(context, rec);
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

    /** Mevcut açık AudioRecord üzerinde bağlı kulaklık/dahili mikrofon yönlendirmesini dinamik günceller. */
    public static String applyPreferredInputMic(Context context, AudioRecord rec) {
        if (context == null || rec == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return "default";
        }
        try {
            AudioManager audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (audioManager == null) return "none(no-audio-manager)";
            if (isCallOrVoipMode(audioManager.getMode())) {
                return "call-or-voip-active";
            }
            AudioDeviceInfo[] inputs = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS);
            if (inputs == null || inputs.length == 0) {
                clearCommunicationDeviceIfOwned(context);
                return "none(no-inputs)";
            }

            int[] types = new int[inputs.length];
            for (int i = 0; i < inputs.length; i++) {
                types[i] = inputs[i] != null ? inputs[i].getType() : -1;
            }
            int chosenType = selectPreferredInputDeviceType(types);
            if (chosenType < 0) {
                clearCommunicationDeviceIfOwned(context);
                return "default";
            }

            AudioDeviceInfo chosen = null;
            for (AudioDeviceInfo device : inputs) {
                if (device != null && device.getType() == chosenType) {
                    chosen = device;
                    break;
                }
            }
            if (chosen == null) {
                clearCommunicationDeviceIfOwned(context);
                return "default";
            }

            if (isBluetoothHeadsetMicType(chosenType)) {
                boolean commSet = trySetBluetoothCommunicationDevice(audioManager, chosenType);
                boolean applied = rec.setPreferredDevice(chosen);
                return "BT_HEADSET(type=" + chosenType + ",id=" + chosen.getId()
                        + ",comm=" + commSet + ",applied=" + applied + ")";
            }

            clearCommunicationDeviceIfOwned(context);
            boolean applied = rec.setPreferredDevice(chosen);
            String label = isExternalHeadsetMicType(chosenType) ? "EXT_HEADSET" : "BUILTIN_MIC";
            return label + "(type=" + chosenType + ",id=" + chosen.getId() + ",applied=" + applied + ")";
        } catch (Throwable error) {
            return "error(" + error.getClass().getSimpleName() + ")";
        }
    }

    private static boolean trySetBluetoothCommunicationDevice(AudioManager audioManager, int targetType) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || audioManager == null) {
            return false;
        }
        try {
            List<AudioDeviceInfo> available = audioManager.getAvailableCommunicationDevices();
            if (available == null || available.isEmpty()) return false;
            AudioDeviceInfo match = null;
            for (AudioDeviceInfo dev : available) {
                if (dev == null) continue;
                int t = dev.getType();
                if (t == targetType) {
                    match = dev;
                    break;
                }
                if (match == null && isBluetoothHeadsetMicType(t)) {
                    match = dev;
                }
            }
            if (match != null) {
                boolean ok = audioManager.setCommunicationDevice(match);
                if (ok) ownsCommunicationDevice = true;
                return ok;
            }
        } catch (Throwable ignored) {
        }
        return false;
    }

    public static void clearCommunicationDeviceIfOwned(Context context) {
        if (!ownsCommunicationDevice) return;
        ownsCommunicationDevice = false;
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
        try {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                am.clearCommunicationDevice();
            }
        } catch (Throwable ignored) {
        }
    }

    /**
     * Cihaz donanımı destekliyorsa AudioRecord oturumuna Android donanım yankı gidericisini
     * (`AcousticEchoCanceler`) bağlar. Söz kesme (barge-in) ve hoparlör yankı bastırmasını
     * belirgin biçimde güçlendirir; desteklenmeyen cihazlarda sessizce `null` döner.
     */
    public static AcousticEchoCanceler attachHardwareAec(AudioRecord recorder) {
        if (recorder == null) return null;
        try {
            if (!AcousticEchoCanceler.isAvailable()) {
                return null;
            }
            int sessionId = recorder.getAudioSessionId();
            if (sessionId == AudioManager.ERROR || sessionId <= 0) {
                return null;
            }
            AcousticEchoCanceler aec = AcousticEchoCanceler.create(sessionId);
            if (aec == null) {
                return null;
            }
            aec.setEnabled(true);
            logI("Hardware AcousticEchoCanceler attached sessionId=" + sessionId
                    + " enabled=" + aec.getEnabled());
            return aec;
        } catch (Throwable error) {
            logW("Hardware AcousticEchoCanceler unavailable: " + error.getClass().getSimpleName());
            return null;
        }
    }

    /** Bağlı donanım yankı gidericisini `AudioRecord` ile birlikte güvenle serbest bırakır. */
    public static void releaseHardwareAec(AcousticEchoCanceler aec) {
        if (aec == null) return;
        try {
            aec.setEnabled(false);
        } catch (Throwable ignored) {
        }
        try {
            aec.release();
        } catch (Throwable ignored) {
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
