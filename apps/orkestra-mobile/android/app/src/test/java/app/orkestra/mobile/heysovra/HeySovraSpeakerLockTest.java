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

    @Test
    public void tailAndHeadPcmSliceAlignEvenAndHandleBounds() {
        assertEquals(0, HeySovraWakeService.tailPcmSlice(null, 16).length);
        assertEquals(0, HeySovraWakeService.tailPcmSlice(new byte[0], 16).length);
        assertEquals(0, HeySovraWakeService.tailPcmSlice(new byte[8], 0).length);
        assertEquals(0, HeySovraWakeService.tailPcmSlice(new byte[8], -4).length);
        assertEquals(0, HeySovraWakeService.tailPcmSlice(new byte[8], 1).length);

        assertEquals(0, HeySovraWakeService.headPcmSlice(null, 16).length);
        assertEquals(0, HeySovraWakeService.headPcmSlice(new byte[0], 16).length);
        assertEquals(0, HeySovraWakeService.headPcmSlice(new byte[8], 0).length);
        assertEquals(0, HeySovraWakeService.headPcmSlice(new byte[8], 1).length);

        byte[] even = {1, 2, 3, 4, 5, 6, 7, 8};
        assertSame(even, HeySovraWakeService.tailPcmSlice(even, 16));
        assertSame(even, HeySovraWakeService.headPcmSlice(even, 16));
        assertArrayEquals(new byte[] {5, 6, 7, 8}, HeySovraWakeService.tailPcmSlice(even, 4));
        assertArrayEquals(new byte[] {5, 6, 7, 8}, HeySovraWakeService.tailPcmSlice(even, 5));
        assertArrayEquals(new byte[] {1, 2, 3, 4}, HeySovraWakeService.headPcmSlice(even, 4));
        assertArrayEquals(new byte[] {1, 2, 3, 4}, HeySovraWakeService.headPcmSlice(even, 5));

        // Tek uzunluklu PCM dizisi: son yarım örnek (9) kırpılır, çift bayt hizası korunur.
        byte[] odd = {1, 2, 3, 4, 5, 6, 7, 8, 9};
        assertArrayEquals(new byte[] {1, 2, 3, 4, 5, 6, 7, 8}, HeySovraWakeService.tailPcmSlice(odd, 16));
        assertArrayEquals(new byte[] {5, 6, 7, 8}, HeySovraWakeService.tailPcmSlice(odd, 4));
        assertArrayEquals(new byte[] {1, 2, 3, 4, 5, 6, 7, 8}, HeySovraWakeService.headPcmSlice(odd, 16));
        assertArrayEquals(new byte[] {1, 2, 3, 4}, HeySovraWakeService.headPcmSlice(odd, 4));
    }

    @Test
    public void trailingSpeakerTrackerCutsOffAfterTwoConsecutiveForeignHitsAndTrimsPcm() {
        HeySovraWakeService.TrailingSpeakerTracker tracker = new HeySovraWakeService.TrailingSpeakerTracker();
        assertFalse(tracker.shouldTriggerTrailingCheck(64_000, false));

        tracker.onOwnerVerified("ışıkları", 24_000);
        assertFalse(tracker.shouldTriggerTrailingCheck(30_000, false));
        assertFalse(tracker.shouldTriggerTrailingCheck(40_000, true));
        assertTrue(tracker.shouldTriggerTrailingCheck(40_000, false));

        // Sahip konuşmaya devam ediyor -> kontrol noktası ve metin ilerler.
        assertFalse(tracker.onTrailingResult(true, "ışıkları kapat", 48_000));
        assertEquals("ışıkları kapat", tracker.lastOwnerText);
        assertEquals(48_000, tracker.lastOwnerPcmLen);
        assertFalse(tracker.hasTrailingForeign());

        // Sonraki adım gelmeden yeni kontrol tetiklenmez.
        assertFalse(tracker.shouldTriggerTrailingCheck(60_000, false));
        assertTrue(tracker.shouldTriggerTrailingCheck(64_000, false));

        // 1. yabancı pencere (TV): henüz kesmez ama hasTrailingForeign true olur.
        assertFalse(tracker.onTrailingResult(false, "ışıkları kapat son dakika", 64_000));
        assertTrue(tracker.hasTrailingForeign());
        assertEquals("ışıkları kapat", tracker.lastOwnerText);
        assertEquals(48_000, tracker.lastOwnerPcmLen);

        // 2. ardışık yabancı pencere: hemen keser, sahip metnini ve kırpılmış PCM'i korur.
        assertFalse(tracker.shouldTriggerTrailingCheck(70_000, false));
        assertTrue(tracker.shouldTriggerTrailingCheck(80_000, false));
        assertTrue(tracker.onTrailingResult(false, "ışıkları kapat son dakika haberleri", 80_000));
        assertEquals("ışıkları kapat", tracker.lastOwnerText);

        byte[] fullPcm = new byte[120_000];
        for (int i = 0; i < fullPcm.length; i++) fullPcm[i] = (byte) (i % 127);
        byte[] trimmed = tracker.trimmedOwnerPcm(fullPcm);
        assertEquals(48_000 + HeySovraWakeService.TrailingSpeakerTracker.OWNER_TAIL_MARGIN_BYTES, trimmed.length);
        assertEquals(fullPcm[0], trimmed[0]);
        assertEquals(fullPcm[trimmed.length - 1], trimmed[trimmed.length - 1]);
    }

    @Test
    public void trailingSpeakerTrackerResetsForeignStreakWhenOwnerResumes() {
        HeySovraWakeService.TrailingSpeakerTracker tracker = new HeySovraWakeService.TrailingSpeakerTracker();
        tracker.onOwnerVerified("yarın hava", 24_000);

        // Kısa TV araya girmesi (1 yabancı vuruş): kesilmez.
        assertFalse(tracker.onTrailingResult(false, "yarın hava reklam", 40_000));
        assertTrue(tracker.hasTrailingForeign());
        assertEquals(1, tracker.trailingForeignHits);

        // Sahip devam ediyor: yabancı sayacı sıfırlanır.
        assertFalse(tracker.onTrailingResult(true, "yarın hava nasıl olacak", 56_000));
        assertFalse(tracker.hasTrailingForeign());
        assertEquals(0, tracker.trailingForeignHits);
        assertEquals("yarın hava nasıl olacak", tracker.lastOwnerText);
        assertEquals(56_000, tracker.lastOwnerPcmLen);

        // Tekrar tek bir yabancı vuruş yine kesmemeli.
        assertFalse(tracker.onTrailingResult(false, "yarın hava nasıl olacak tv", 72_000));
        assertEquals(1, tracker.trailingForeignHits);

        tracker.reset();
        assertFalse(tracker.ownerVerified);
        assertEquals("", tracker.lastOwnerText);
        assertEquals(0, tracker.trailingForeignHits);
    }

    @Test
    public void verifySpeakerResultParsingRespectsCheckedAndFailOpen() throws Exception {
        JSONObject rejectedWrapped = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject().put("checked", true).put("verified", false));
        assertFalse(HeySovraHostRpc.parseVerifySpeakerResult(rejectedWrapped));

        JSONObject rejectedFlat = new JSONObject().put("checked", true).put("verified", false);
        assertFalse(HeySovraHostRpc.parseVerifySpeakerResult(rejectedFlat));

        JSONObject verified = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject().put("checked", true).put("verified", true));
        assertTrue(HeySovraHostRpc.parseVerifySpeakerResult(verified));

        // checked=false veya hata yanıtı fail-open olmalı (asistan kilitlenmez).
        JSONObject unchecked = new JSONObject().put("checked", false).put("verified", false);
        assertTrue(HeySovraHostRpc.parseVerifySpeakerResult(unchecked));
        assertTrue(HeySovraHostRpc.parseVerifySpeakerResult(new JSONObject().put("success", false)));
        assertTrue(HeySovraHostRpc.parseVerifySpeakerResult(null));
    }

    @Test
    public void liveDictationIsBypassedWhenSpeakerLockIsActive() {
        assertTrue(HeySovraWakeService.shouldUseLiveDictationForOverlay(true, false, true, false));
        assertFalse(HeySovraWakeService.shouldUseLiveDictationForOverlay(true, false, true, true));
        assertFalse(HeySovraWakeService.shouldUseLiveDictationForOverlay(false, false, true, false));
        assertFalse(HeySovraWakeService.shouldUseLiveDictationForOverlay(true, true, true, false));
    }

    @Test
    public void encodeSpeakerPcmNormalizesQuietVoiceForWeSpeaker() {
        int samples = HeySovraHostRpc.MIN_SPEAKER_PCM_BYTES / 2;
        short[] quiet = new short[samples];
        for (int i = 0; i < samples; i++) {
            quiet[i] = (short) (i % 2 == 0 ? 500 : -500);
        }
        byte[] raw = HeySovraAudioUtils.shortsToLittleEndianBytes(quiet, quiet.length);
        String b64 = HeySovraHostRpc.encodeSpeakerPcm(raw, HeySovraHostRpc.MAX_WAKE_VOICE_PCM_BYTES);
        assertTrue(b64 != null && !b64.isEmpty());
        byte[] decoded = java.util.Base64.getDecoder().decode(b64);
        assertEquals(raw.length, decoded.length);
        short first = (short) ((decoded[0] & 0xff) | ((decoded[1] & 0xff) << 8));
        assertTrue("Expected quiet speaker PCM to be boosted (>= 3500), got " + first, first >= 3500);
    }

    @Test
    public void continuousAmbientAbsorbsTvRmsOnPhone() {
        double floor = HeySovraAudioUtils.absorbContinuousAmbient(40.0, 1_500.0);
        assertTrue("Expected floor to adapt upward for TV ambient, got " + floor, floor > 1_000.0);
        assertTrue(HeySovraAudioUtils.adaptiveThreshold(floor, HeySovraWakeService.MIN_SPEECH_RMS) > 1_500.0);
    }
}
