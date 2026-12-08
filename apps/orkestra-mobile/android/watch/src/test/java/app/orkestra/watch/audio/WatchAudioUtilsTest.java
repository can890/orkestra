package app.orkestra.watch.audio;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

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
    public void computesAdaptiveThresholdAndNormalizedLevel() {
        double floor = WatchAudioUtils.updateNoiseFloor(30.0, 40.0);
        double threshold = WatchAudioUtils.adaptiveThreshold(floor, 110.0);
        assertTrue(threshold >= 110.0);
        assertEquals(0f, WatchAudioUtils.normalizeLevel(floor, floor), 0.001f);
        assertEquals(1f, WatchAudioUtils.normalizeLevel(floor + 2500.0, floor), 0.001f);
    }
}
