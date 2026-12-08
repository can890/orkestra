package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import android.media.AudioManager;
import org.junit.Test;

public class HeySovraAudioUtilsTest {

    @Test
    public void computeRmsHandlesEmptyConstantAndMixedSamples() {
        assertEquals(0.0, HeySovraAudioUtils.computeRms(null, 10), 1e-6);
        assertEquals(0.0, HeySovraAudioUtils.computeRms(new short[0], 0), 1e-6);
        assertEquals(0.0, HeySovraAudioUtils.computeRms(new short[] {100, -100}, 0), 1e-6);

        short[] constant = new short[] {200, -200, 200, -200};
        assertEquals(200.0, HeySovraAudioUtils.computeRms(constant, constant.length), 1e-6);

        // count dizi uzunluğundan büyükse taşmamalı.
        assertEquals(200.0, HeySovraAudioUtils.computeRms(constant, 99), 1e-6);

        short[] mixed = new short[] {300, 400};
        // sqrt((90000 + 160000) / 2) = sqrt(125000) ~= 353.55339
        assertEquals(Math.sqrt(125_000.0), HeySovraAudioUtils.computeRms(mixed, 2), 1e-4);
    }

    @Test
    public void adaptiveThresholdUsesFloorAndMinSpeechRms() {
        // Sessiz ortamda (noiseFloor=20): 20*2.4 + 45 = 93 -> minSpeechRms=115 baskın gelir.
        assertEquals(115.0, HeySovraAudioUtils.adaptiveThreshold(20.0, 115.0), 1e-6);
        // Gerçek Xiaomi konuşma seviyesi (150-230 RMS) sessiz ortamda eşiği aşar.
        assertTrue(150.0 > HeySovraAudioUtils.adaptiveThreshold(20.0, 115.0));

        // Gürültülü ortamda (noiseFloor=100): 100*2.4 + 45 = 285 > 115.
        assertEquals(285.0, HeySovraAudioUtils.adaptiveThreshold(100.0, 115.0), 1e-6);
    }

    @Test
    public void updateNoiseFloorAdaptsSmoothlyAndClampsBounds() {
        assertEquals(35.0 * 0.94 + 80.0 * 0.06, HeySovraAudioUtils.updateNoiseFloor(35.0, 80.0), 1e-6);
        // Alt sınır 12.0
        assertEquals(12.0, HeySovraAudioUtils.updateNoiseFloor(10.0, 0.0), 1e-6);
        // Üst sınır 320.0 (kısa oda gürültüsü uyanma algılamasını sağırlaştırmaz)
        assertEquals(320.0, HeySovraAudioUtils.updateNoiseFloor(400.0, 2000.0), 1e-6);
        assertEquals(320.0, HeySovraAudioUtils.MAX_NOISE_FLOOR, 1e-6);
    }

    @Test
    public void normalizeQuietPcm16AmplifiesQuietSpeechWithoutClipping() {
        // Tepe 2000 -> hedef 14000 (7.0x kazanç)
        byte[] quiet = HeySovraAudioUtils.shortsToLittleEndianBytes(new short[] {1000, -2000, 500, 0}, 4);
        byte[] normalized = HeySovraAudioUtils.normalizeQuietPcm16(quiet);
        assertNotSame(quiet, normalized);
        assertEquals(7000, readLeShort(normalized, 0));
        assertEquals(-14000, readLeShort(normalized, 1));
        assertEquals(3500, readLeShort(normalized, 2));
        assertEquals(0, readLeShort(normalized, 3));

        // Çok kısık konuşma (tepe 500): 14000/500 = 28x ama en fazla 8.0x kazançla 4000'e çıkar.
        byte[] veryQuiet = HeySovraAudioUtils.shortsToLittleEndianBytes(new short[] {500, -250}, 2);
        byte[] capped = HeySovraAudioUtils.normalizeQuietPcm16(veryQuiet);
        assertNotSame(veryQuiet, capped);
        assertEquals(4000, readLeShort(capped, 0));
        assertEquals(-2000, readLeShort(capped, 1));
    }

    @Test
    public void normalizeQuietPcm16LeavesSilenceAndLoudAudioUntouched() {
        // Sessizlik (tepe < 160) değişmez.
        byte[] silence = HeySovraAudioUtils.shortsToLittleEndianBytes(new short[] {0, 45, -120, 159}, 4);
        assertSame(silence, HeySovraAudioUtils.normalizeQuietPcm16(silence));

        // Zaten yüksek ses (tepe >= 6500) değişmez ve kırpılmaz.
        byte[] loud = HeySovraAudioUtils.shortsToLittleEndianBytes(new short[] {6500, -22000, Short.MIN_VALUE}, 3);
        byte[] loudCopy = loud.clone();
        byte[] loudResult = HeySovraAudioUtils.normalizeQuietPcm16(loud);
        assertSame(loud, loudResult);
        assertArrayEquals(loudCopy, loudResult);

        // Null veya boş diziler güvenli.
        assertEquals(null, HeySovraAudioUtils.normalizeQuietPcm16(null));
        byte[] empty = new byte[0];
        assertSame(empty, HeySovraAudioUtils.normalizeQuietPcm16(empty));
    }

    @Test
    public void normalizeLevelClampsBetweenZeroAndOne() {
        assertEquals(0.0, HeySovraAudioUtils.normalizeLevel(20.0, 35.0), 1e-6);
        assertEquals(0.0, HeySovraAudioUtils.normalizeLevel(35.0, 35.0), 1e-6);
        assertEquals(0.5, HeySovraAudioUtils.normalizeLevel(935.0, 35.0), 1e-6);
        assertEquals(1.0, HeySovraAudioUtils.normalizeLevel(5000.0, 35.0), 1e-6);
    }

    @Test
    public void selectsExternalHeadsetMicBeforeBuiltInMicAndDetectsCallModes() {
        // Kablolu kulaklık Bluetooth ve dahili mikrofondan öncelikli olmalı.
        assertEquals(
                HeySovraAudioUtils.DEVICE_TYPE_WIRED_HEADSET,
                HeySovraAudioUtils.selectPreferredInputDeviceType(new int[] {
                    HeySovraAudioUtils.DEVICE_TYPE_BUILTIN_MIC,
                    HeySovraAudioUtils.DEVICE_TYPE_BLUETOOTH_SCO,
                    HeySovraAudioUtils.DEVICE_TYPE_WIRED_HEADSET
                }));

        // USB kulaklık Bluetooth ve dahili mikrofondan öncelikli olmalı.
        assertEquals(
                HeySovraAudioUtils.DEVICE_TYPE_USB_HEADSET,
                HeySovraAudioUtils.selectPreferredInputDeviceType(new int[] {
                    HeySovraAudioUtils.DEVICE_TYPE_BUILTIN_MIC,
                    HeySovraAudioUtils.DEVICE_TYPE_BLE_HEADSET,
                    HeySovraAudioUtils.DEVICE_TYPE_USB_HEADSET
                }));

        // Bluetooth kulaklık (BLE veya SCO) bağlıyken dahili mikrofon ezmemeli.
        assertEquals(
                HeySovraAudioUtils.DEVICE_TYPE_BLE_HEADSET,
                HeySovraAudioUtils.selectPreferredInputDeviceType(new int[] {
                    HeySovraAudioUtils.DEVICE_TYPE_BUILTIN_MIC,
                    HeySovraAudioUtils.DEVICE_TYPE_BLE_HEADSET
                }));
        assertEquals(
                HeySovraAudioUtils.DEVICE_TYPE_BLUETOOTH_SCO,
                HeySovraAudioUtils.selectPreferredInputDeviceType(new int[] {
                    HeySovraAudioUtils.DEVICE_TYPE_BUILTIN_MIC,
                    HeySovraAudioUtils.DEVICE_TYPE_BLUETOOTH_SCO
                }));

        // Harici kulaklık yoksa dahili mikrofon seçilmeli.
        assertEquals(
                HeySovraAudioUtils.DEVICE_TYPE_BUILTIN_MIC,
                HeySovraAudioUtils.selectPreferredInputDeviceType(new int[] {
                    HeySovraAudioUtils.DEVICE_TYPE_BUILTIN_MIC
                }));

        // Telefon görüşmesi / VoIP modları doğru algılanmalı.
        assertTrue(HeySovraAudioUtils.isCallOrVoipMode(AudioManager.MODE_IN_CALL));
        assertTrue(HeySovraAudioUtils.isCallOrVoipMode(AudioManager.MODE_IN_COMMUNICATION));
        assertTrue(HeySovraAudioUtils.isCallOrVoipMode(AudioManager.MODE_RINGTONE));
        assertFalse(HeySovraAudioUtils.isCallOrVoipMode(AudioManager.MODE_NORMAL));
    }

    @Test
    public void zeroAllocationLittleEndianEncodingAndAllZeroPcmDetectionWork() {
        short[] samples = new short[] {1234, -5678, 0, Short.MAX_VALUE};
        byte[] allocated = HeySovraAudioUtils.shortsToLittleEndianBytes(samples, samples.length);
        byte[] reused = new byte[samples.length * 2];
        int written = HeySovraAudioUtils.shortsToLittleEndianBytes(samples, samples.length, reused);
        assertEquals(8, written);
        assertArrayEquals(allocated, reused);

        assertTrue(HeySovraAudioUtils.isAllZeroPcm(new short[] {0, 0, 0, 0}, 4));
        assertTrue(HeySovraAudioUtils.isAllZeroPcm(null, 4));
        assertFalse(HeySovraAudioUtils.isAllZeroPcm(new short[] {0, 0, 1, 0}, 4));
    }

    private static short readLeShort(byte[] bytes, int sampleIndex) {
        int i = sampleIndex * 2;
        return (short) ((bytes[i] & 0xff) | ((bytes[i + 1] & 0xff) << 8));
    }
}
