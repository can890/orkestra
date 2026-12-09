package app.orkestra.watch.audio;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import org.junit.Test;

public class WatchAudioUtilsTest {
    @Test
    public void normalizesQuietSpeechGainAndLeavesLoudSpeechUntouched() {
        short[] quiet = new short[]{800, -900, 1000, -1000};
        byte[] raw = WatchAudioUtils.shortsToLittleEndianBytes(quiet, quiet.length);
        byte[] boosted = WatchAudioUtils.normalizeQuietPcm16(raw);
        short peak = (short) ((boosted[4] & 0xff) | ((boosted[5] & 0xff) << 8));
        assertTrue("Expected boosted peak >= 7000, got " + peak, peak >= 7000);

        short[] loud = new short[]{12000, -12000};
        byte[] loudRaw = WatchAudioUtils.shortsToLittleEndianBytes(loud, loud.length);
        assertEquals(loudRaw, WatchAudioUtils.normalizeQuietPcm16(loudRaw));
    }

    @Test
    public void computesAdaptiveThresholdNormalizedLevelAndRecalibratesStuckFloor() {
        double floor = WatchAudioUtils.updateNoiseFloor(30.0, 40.0);
        double threshold = WatchAudioUtils.adaptiveThreshold(floor, 110.0);
        assertTrue(threshold >= 110.0);
        assertEquals(0f, WatchAudioUtils.normalizeLevel(floor, floor), 0.001f);
        assertEquals(1f, WatchAudioUtils.normalizeLevel(floor + 2500.0, floor), 0.001f);

        // Odada TV / ortam uğultusu (~450 RMS) varken taban düşükte takılı kalmamalı.
        double recalibrated = WatchAudioUtils.recalibrateAmbientFloor(34.0, 450.0);
        assertTrue("Expected recalibrated floor > 300, got " + recalibrated, recalibrated > 300.0);
        assertTrue(WatchAudioUtils.adaptiveThreshold(recalibrated, 110.0) > 650.0);
    }

    @Test
    public void parsesPocketTtsRiffWavAndBoostsSpeakerGain() {
        int sampleRate = 24_000;
        short[] rawSamples = new short[]{0, 4000, -6000, 5000};
        ByteBuffer wav = ByteBuffer.allocate(44 + rawSamples.length * 2).order(ByteOrder.LITTLE_ENDIAN);
        wav.put(new byte[]{'R', 'I', 'F', 'F'});
        wav.putInt(36 + rawSamples.length * 2);
        wav.put(new byte[]{'W', 'A', 'V', 'E'});
        wav.put(new byte[]{'f', 'm', 't', ' '});
        wav.putInt(16);
        wav.putShort((short) 1); // PCM
        wav.putShort((short) 1); // mono
        wav.putInt(sampleRate);
        wav.putInt(sampleRate * 2);
        wav.putShort((short) 2);
        wav.putShort((short) 16);
        wav.put(new byte[]{'d', 'a', 't', 'a'});
        wav.putInt(rawSamples.length * 2);
        for (short s : rawSamples) wav.putShort(s);

        WatchSpeaker.ParsedWav parsed = WatchSpeaker.parseWavToNormalizedPcm16(wav.array());
        assertNotNull(parsed);
        assertEquals(sampleRate, parsed.sampleRate);
        assertEquals(1, parsed.channels);
        assertEquals(4, parsed.samples.length);
        assertTrue("Expected peak boosted above 20000 for watch speaker, got " + Math.abs(parsed.samples[2]),
                Math.abs(parsed.samples[2]) >= 20_000);
    }

    @org.junit.Test
    public void continuousTvSoundRaisesFloorSoWakeModelStopsRunning() {
        // Eski kayıt: TV açıkken rms≈2490, taban 60'ta kilitli, eşik 165 → model hiç durmuyordu.
        double floor = WatchAudioUtils.absorbContinuousAmbient(60.0, 2_400.0);
        double threshold = WatchAudioUtils.adaptiveThreshold(floor, 110.0);
        org.junit.Assert.assertTrue("TV seviyesi artık eşiğin altında: " + threshold, 2_490.0 < threshold);
        // Sessiz anlarda yükselmiş taban 950'ye çakılmadan yavaşça izlenir.
        double after = WatchAudioUtils.updateNoiseFloor(floor, 2_300.0);
        org.junit.Assert.assertTrue(after > WatchAudioUtils.MAX_NOISE_FLOOR);
        // TV kapanınca taban hızla iner.
        double quiet = floor;
        for (int i = 0; i < 40; i++) quiet = WatchAudioUtils.updateNoiseFloor(quiet, 50.0);
        org.junit.Assert.assertTrue("sessizlikte taban iner: " + quiet, quiet < 100.0);
    }
}

