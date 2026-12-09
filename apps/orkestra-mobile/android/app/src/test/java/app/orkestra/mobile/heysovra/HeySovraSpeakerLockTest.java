package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import org.json.JSONObject;
import org.junit.Test;

/** "Yalnız benim sesim" (sahip-ses kilidi) istemci tarafı ayrıştırma ve ses tamponu testleri. */
public class HeySovraSpeakerLockTest {

    @Test
    public void claimWakeParsesSpeakerLockAndRejection() throws Exception {
        JSONObject rejected = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject()
                        .put("granted", false)
                        .put("speakerLockEnabled", true)
                        .put("speakerRejected", true));
        HeySovraHostRpc.ClaimWakeResult r = HeySovraHostRpc.parseClaimWakeResult(rejected);
        assertFalse(r.granted);
        assertTrue(r.speakerLockEnabled);
        assertTrue(r.speakerRejected);

        JSONObject granted = new JSONObject().put("granted", true).put("speakerLockEnabled", true);
        HeySovraHostRpc.ClaimWakeResult g = HeySovraHostRpc.parseClaimWakeResult(granted);
        assertTrue(g.granted);
        assertTrue(g.speakerLockEnabled);
        assertFalse(g.speakerRejected);
    }

    @Test
    public void claimWakeDefaultsToLockOffForOldDesktops() throws Exception {
        HeySovraHostRpc.ClaimWakeResult old =
                HeySovraHostRpc.parseClaimWakeResult(new JSONObject().put("granted", true));
        assertTrue(old.granted);
        assertFalse(old.speakerLockEnabled);
        assertFalse(old.speakerRejected);

        HeySovraHostRpc.ClaimWakeResult fallback = HeySovraHostRpc.parseClaimWakeResult(null);
        assertTrue(fallback.granted);
        assertFalse(fallback.speakerLockEnabled);
        assertFalse(fallback.speakerRejected);
    }

    @Test
    public void claimWakeRejectionWinsEvenIfGrantedMissing() throws Exception {
        HeySovraHostRpc.ClaimWakeResult r =
                HeySovraHostRpc.parseClaimWakeResult(new JSONObject().put("speakerRejected", true));
        assertFalse(r.granted);
        assertTrue(r.speakerRejected);
    }

    @Test
    public void sendMessageParsesSpeakerRejected() throws Exception {
        JSONObject raw = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject()
                        .put("speakerRejected", true)
                        .put("message", new JSONObject().put("id", "m1").put("text", "")));
        HeySovraHostRpc.VoiceClipResponse resp =
                HeySovraHostRpc.parseSendMessageResponse(raw, "mac-1", "ışıkları aç");
        assertTrue(resp.ok);
        assertTrue(resp.speakerRejected);
        assertEquals("", resp.reply);
        assertEquals("", resp.audioBase64);

        JSONObject normal = new JSONObject()
                .put("message", new JSONObject().put("id", "m2").put("text", "Tamam"));
        assertFalse(HeySovraHostRpc.parseSendMessageResponse(normal, "mac-1", "x").speakerRejected);
    }

    @Test
    public void voiceClipParsesSpeakerRejectedWithEmptyTranscript() throws Exception {
        JSONObject raw = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject().put("transcript", "").put("speakerRejected", true));
        HeySovraHostRpc.VoiceClipResponse resp = HeySovraHostRpc.parseVoiceClipResponse(raw, "mac-1");
        assertTrue(resp.ok);
        assertTrue(resp.speakerRejected);
        assertEquals("", resp.transcript);
        assertFalse(resp.wakeDetected);
    }

    @Test
    public void trimSpeakerPcmKeepsNewestBytesAndSkipsTinyClips() {
        assertNull(HeySovraHostRpc.trimSpeakerPcm(null, 1000));
        assertNull(HeySovraHostRpc.trimSpeakerPcm(new byte[100], 100_000));

        byte[] ok = new byte[HeySovraHostRpc.MIN_SPEAKER_PCM_BYTES * 2];
        assertSame(ok, HeySovraHostRpc.trimSpeakerPcm(ok, HeySovraHostRpc.MAX_WAKE_VOICE_PCM_BYTES));

        byte[] big = new byte[HeySovraHostRpc.MAX_WAKE_VOICE_PCM_BYTES + 400];
        for (int i = 0; i < big.length; i++) big[i] = (byte) i;
        byte[] trimmed = HeySovraHostRpc.trimSpeakerPcm(big, HeySovraHostRpc.MAX_WAKE_VOICE_PCM_BYTES);
        assertEquals(HeySovraHostRpc.MAX_WAKE_VOICE_PCM_BYTES, trimmed.length);
        assertEquals(big[big.length - 1], trimmed[trimmed.length - 1]);
        assertEquals(big[400], trimmed[0]);
    }

    @Test
    public void ringTailToPcm16ReturnsNewestBlocksInOrder() {
        short[][] ring = new short[4][2];
        int[] lens = new int[4];
        // Blok değerleri: 1,2,3,4,5 sırayla yazıldı → halka [5,2,3,4], baş = 1, dolu = 4.
        short value = 1;
        int head = 0;
        int count = 0;
        for (int b = 0; b < 5; b++) {
            ring[head][0] = value;
            ring[head][1] = (short) -value;
            lens[head] = 2;
            head = (head + 1) % 4;
            if (count < 4) count++;
            value++;
        }
        byte[] pcm = HeySovraWakeService.ringTailToPcm16(ring, lens, head, count, 2);
        // Son iki blok: 4 ve 5 → örnekler 4, -4, 5, -5 (little-endian).
        assertArrayEquals(new byte[] {4, 0, (byte) 0xFC, (byte) 0xFF, 5, 0, (byte) 0xFB, (byte) 0xFF}, pcm);

        byte[] all = HeySovraWakeService.ringTailToPcm16(ring, lens, head, count, 99);
        assertEquals(4 * 2 * 2, all.length);
        assertEquals(2, all[0]); // en eski kalan blok 2

        assertNull(HeySovraWakeService.ringTailToPcm16(ring, lens, 0, 0, 3));
    }

    @Test
    public void appendCappedPcmStopsAtLimit() {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        short[] block = {1, 2, 3, 4};
        HeySovraWakeService.appendCappedPcm(out, block, 4, 10);
        assertEquals(8, out.size());
        HeySovraWakeService.appendCappedPcm(out, block, 4, 10);
        assertEquals(10, out.size());
        HeySovraWakeService.appendCappedPcm(out, block, 4, 10);
        assertEquals(10, out.size());
        assertArrayEquals(new byte[] {1, 0, 2, 0, 3, 0, 4, 0, 1, 0}, out.toByteArray());
    }
}
