package app.orkestra.watch.net;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import app.orkestra.watch.audio.WatchAudioUtils;
import app.orkestra.watch.service.WatchWakeService;
import java.io.ByteArrayOutputStream;
import org.json.JSONObject;
import org.junit.Test;

/** "Yalnız benim sesim" (sahip-ses kilidi) saat tarafı ayrıştırma ve ses tamponu testleri. */
public class WatchSpeakerLockTest {

    @Test
    public void sendMessageParsesSpeakerRejected() throws Exception {
        JSONObject raw = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject()
                        .put("speakerRejected", true)
                        .put("message", new JSONObject().put("text", "")));
        WatchHostRpc.VoiceResponse resp = WatchHostRpc.parseSendMessageResponse(raw, "mac-1", "ışıkları aç");
        assertTrue(resp.ok);
        assertTrue(resp.speakerRejected);
        assertEquals("", resp.reply);

        JSONObject normal = new JSONObject().put("message", new JSONObject().put("text", "Tamam"));
        assertFalse(WatchHostRpc.parseSendMessageResponse(normal, "mac-1", "x").speakerRejected);
    }

    @Test
    public void voiceClipParsesSpeakerRejected() throws Exception {
        JSONObject raw = new JSONObject().put("transcript", "").put("speakerRejected", true);
        WatchHostRpc.VoiceResponse resp = WatchHostRpc.parseVoiceClipResponse(raw, "mac-1");
        assertTrue(resp.ok);
        assertTrue(resp.speakerRejected);
        assertEquals("", resp.transcript);
    }

    @Test
    public void speakerPcmIsTrimmedToNewestBytesAndTinyClipsSkipped() {
        assertNull(WatchHostRpc.encodeSpeakerPcm(null, WatchHostRpc.MAX_WAKE_VOICE_PCM_BYTES));
        assertNull(WatchHostRpc.encodeSpeakerPcm(new byte[64], WatchHostRpc.MAX_WAKE_VOICE_PCM_BYTES));

        byte[] big = new byte[WatchHostRpc.MAX_WAKE_VOICE_PCM_BYTES + 200];
        for (int i = 0; i < big.length; i++) big[i] = (byte) i;
        byte[] trimmed = WatchHostRpc.trimSpeakerPcm(big, WatchHostRpc.MAX_WAKE_VOICE_PCM_BYTES);
        assertEquals(WatchHostRpc.MAX_WAKE_VOICE_PCM_BYTES, trimmed.length);
        assertEquals(big[200], trimmed[0]);

        String b64 = WatchHostRpc.encodeSpeakerPcm(big, WatchHostRpc.MAX_WAKE_VOICE_PCM_BYTES);
        assertArrayEquals(trimmed, java.util.Base64.getDecoder().decode(b64));
        assertFalse(b64.contains("\n"));
    }

    @Test
    public void ringTailToPcm16ReturnsNewestBlocksInOrder() {
        short[][] ring = new short[3][1];
        int[] lens = {1, 1, 1};
        // 1,2,3,4 sırayla yazıldı → halka [4,2,3], baş = 1.
        ring[0][0] = 4;
        ring[1][0] = 2;
        ring[2][0] = 3;
        byte[] pcm = WatchAudioUtils.ringTailToPcm16(ring, lens, 1, 3, 2);
        assertArrayEquals(new byte[] {3, 0, 4, 0}, pcm);
        assertNull(WatchAudioUtils.ringTailToPcm16(ring, lens, 0, 0, 2));
    }

    @Test
    public void appendCappedPcmStopsAtLimit() {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        short[] block = {-1, 2};
        WatchAudioUtils.appendCappedPcm(out, block, 2, 6);
        WatchAudioUtils.appendCappedPcm(out, block, 2, 6);
        assertArrayEquals(new byte[] {(byte) 0xFF, (byte) 0xFF, 2, 0, (byte) 0xFF, (byte) 0xFF}, out.toByteArray());
    }

    @Test
    public void tailAndHeadPcmSliceAlignEvenAndHandleBounds() {
        assertEquals(0, WatchWakeService.tailPcmSlice(null, 16).length);
        assertEquals(0, WatchWakeService.tailPcmSlice(new byte[0], 16).length);
        assertEquals(0, WatchWakeService.tailPcmSlice(new byte[8], 0).length);
        assertEquals(0, WatchWakeService.tailPcmSlice(new byte[8], -4).length);
        assertEquals(0, WatchWakeService.tailPcmSlice(new byte[8], 1).length);

        assertEquals(0, WatchWakeService.headPcmSlice(null, 16).length);
        assertEquals(0, WatchWakeService.headPcmSlice(new byte[0], 16).length);
        assertEquals(0, WatchWakeService.headPcmSlice(new byte[8], 0).length);
        assertEquals(0, WatchWakeService.headPcmSlice(new byte[8], 1).length);

        byte[] even = {1, 2, 3, 4, 5, 6, 7, 8};
        assertArrayEquals(even, WatchWakeService.tailPcmSlice(even, 16));
        assertArrayEquals(even, WatchWakeService.headPcmSlice(even, 16));
        assertArrayEquals(new byte[] {5, 6, 7, 8}, WatchWakeService.tailPcmSlice(even, 4));
        assertArrayEquals(new byte[] {5, 6, 7, 8}, WatchWakeService.tailPcmSlice(even, 5));
        assertArrayEquals(new byte[] {1, 2, 3, 4}, WatchWakeService.headPcmSlice(even, 4));
        assertArrayEquals(new byte[] {1, 2, 3, 4}, WatchWakeService.headPcmSlice(even, 5));

        byte[] odd = {1, 2, 3, 4, 5, 6, 7, 8, 9};
        assertArrayEquals(new byte[] {1, 2, 3, 4, 5, 6, 7, 8}, WatchWakeService.tailPcmSlice(odd, 16));
        assertArrayEquals(new byte[] {5, 6, 7, 8}, WatchWakeService.tailPcmSlice(odd, 4));
        assertArrayEquals(new byte[] {1, 2, 3, 4, 5, 6, 7, 8}, WatchWakeService.headPcmSlice(odd, 16));
        assertArrayEquals(new byte[] {1, 2, 3, 4}, WatchWakeService.headPcmSlice(odd, 4));
    }

    @Test
    public void verifySpeakerResultParsingRespectsCheckedAndFailOpen() throws Exception {
        JSONObject rejectedWrapped = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject().put("checked", true).put("verified", false));
        assertFalse(WatchHostRpc.parseVerifySpeakerResult(rejectedWrapped));

        JSONObject rejectedFlat = new JSONObject().put("checked", true).put("verified", false);
        assertFalse(WatchHostRpc.parseVerifySpeakerResult(rejectedFlat));

        JSONObject verified = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject().put("checked", true).put("verified", true));
        assertTrue(WatchHostRpc.parseVerifySpeakerResult(verified));

        JSONObject unchecked = new JSONObject().put("checked", false).put("verified", false);
        assertTrue(WatchHostRpc.parseVerifySpeakerResult(unchecked));
        assertTrue(WatchHostRpc.parseVerifySpeakerResult(new JSONObject().put("success", false)));
        assertTrue(WatchHostRpc.parseVerifySpeakerResult(null));
    }
}
