package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.List;
import org.junit.Test;

public class HeySovraOverlayStateTest {
    @Test
    public void tracksPhasesMessagesAndDeduplication() {
        HeySovraOverlayState state = new HeySovraOverlayState();

        state.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
        assertEquals("Dinliyorum…", state.statusLabel());

        state.setPhase(HeySovraOverlayState.Phase.THINKING, "");
        assertEquals("Düşünüyor…", state.statusLabel());

        state.setPhase(HeySovraOverlayState.Phase.SPEAKING, "");
        assertEquals("Yanıtlıyor…", state.statusLabel());

        state.appendUserMessage("Orkestra durumunu kontrol et");
        state.appendUserMessage("Orkestra durumunu kontrol et");
        state.appendAssistantMessage(
                "Kontrolü başlattım.", "mac-1", "conv-42", "Orkestra", "Durum kontrolü");
        state.appendAssistantMessage(
                "Kontrolü başlattım.", "mac-1", "conv-42", "Orkestra", "Durum kontrolü");

        List<HeySovraOverlayState.MessageItem> items = state.snapshotMessages();
        assertEquals(2, items.size());
        assertEquals(HeySovraOverlayState.Role.USER, items.get(0).role);
        assertEquals(HeySovraOverlayState.Role.ASSISTANT, items.get(1).role);
        assertTrue(items.get(1).hasOpenTarget());
        assertEquals("Orkestra", items.get(1).projectName);

        for (int i = 0; i < 20; i++) {
            state.appendUserMessage("Mesaj " + i);
        }
        assertEquals(HeySovraOverlayState.MAX_MESSAGES, state.snapshotMessages().size());
    }

    @Test
    public void enforcesSystemOverlayAndOutsideTouchRules() {
        assertTrue(HeySovraOverlayState.shouldShowSystemOverlay(true, true, false));
        assertFalse(HeySovraOverlayState.shouldShowSystemOverlay(false, true, false));
        assertFalse(HeySovraOverlayState.shouldShowSystemOverlay(true, false, false));
        assertFalse(HeySovraOverlayState.shouldShowSystemOverlay(true, true, true));
        // Kilitli ekranda etkileşimli metin paneli asla gösterilmez.
        assertTrue(HeySovraOverlayState.shouldShowSystemOverlay(true, true, false, false));
        assertFalse(HeySovraOverlayState.shouldShowSystemOverlay(true, true, false, true));

        assertTrue(HeySovraOverlayState.shouldDismissOnOutsideTouch(HeySovraOverlayState.Phase.IDLE));
        assertTrue(HeySovraOverlayState.shouldDismissOnOutsideTouch(HeySovraOverlayState.Phase.ERROR));
        assertFalse(HeySovraOverlayState.shouldDismissOnOutsideTouch(HeySovraOverlayState.Phase.LISTENING));
        assertFalse(HeySovraOverlayState.shouldDismissOnOutsideTouch(HeySovraOverlayState.Phase.THINKING));
        assertFalse(HeySovraOverlayState.shouldDismissOnOutsideTouch(HeySovraOverlayState.Phase.SPEAKING));

        assertFalse(HeySovraOverlayState.shouldBeFocusable(false));
        assertTrue(HeySovraOverlayState.shouldBeFocusable(true));

        HeySovraOverlayState hostState = new HeySovraOverlayState();
        hostState.setHostName("MacBook-Air.local");
        assertEquals("MacBook-Air", hostState.getHostName());
        hostState.setHostName("Huawei");
        assertEquals("Huawei", hostState.getHostName());
    }

    @Test
    public void tracksAttachmentsAndPendingApprovalsSafely() {
        HeySovraOverlayState state = new HeySovraOverlayState();
        assertFalse(state.hasAttachments());
        assertFalse(state.hasPendingApprovals());

        state.addOrReplaceAttachment(new HeySovraContextCapture.Attachment(
                "screenshot", "image/jpeg", "QUJD", "", "Ekran görüntüsü"));
        state.addOrReplaceAttachment(new HeySovraContextCapture.Attachment(
                "clipboard", "text/plain", "", "Hata satırı", "Pano metni"));
        assertEquals(2, state.snapshotAttachments().size());

        // Aynı tür yeniden eklenince üzerine yazılır.
        state.addOrReplaceAttachment(new HeySovraContextCapture.Attachment(
                "screenshot", "image/jpeg", "REVG", "", "Yeni ekran"));
        assertEquals(2, state.snapshotAttachments().size());

        state.removeAttachment("clipboard");
        assertEquals(1, state.snapshotAttachments().size());

        List<HeySovraContextCapture.Attachment> taken = state.takeAttachments();
        assertEquals(1, taken.size());
        assertEquals("REVG", taken.get(0).dataBase64);
        assertFalse(state.hasAttachments());

        HeySovraHostRpc.PendingConfirmation conf = new HeySovraHostRpc.PendingConfirmation(
                "c-1", "shell", "Komutu çalıştır", 100L, 500L);
        state.setApprovalState(conf, java.util.Collections.emptyList());
        assertTrue(state.hasPendingApprovals());
        assertFalse(HeySovraOverlayState.shouldDismissOnOutsideTouch(
                HeySovraOverlayState.Phase.IDLE, state.hasPendingApprovals()));

        state.setApprovalState(null, java.util.Collections.emptyList());
        assertFalse(state.hasPendingApprovals());
        assertTrue(HeySovraOverlayState.shouldDismissOnOutsideTouch(
                HeySovraOverlayState.Phase.IDLE, state.hasPendingApprovals()));
    }

    @Test
    public void clampsAndThrottlesLiveAudioLevelAndResetsWhenLeavingListening() {
        HeySovraOverlayState state = new HeySovraOverlayState();
        state.setPhase(HeySovraOverlayState.Phase.LISTENING, "");

        state.setAudioLevel(-0.5f);
        assertEquals(0f, state.getAudioLevel(), 1e-6f);
        state.setAudioLevel(Float.NaN);
        assertEquals(0f, state.getAudioLevel(), 1e-6f);
        state.setAudioLevel(1.8f);
        assertEquals(1f, state.getAudioLevel(), 1e-6f);
        state.setAudioLevel(0.45f);
        assertEquals(0.45f, state.getAudioLevel(), 1e-6f);

        // LISTENING aşamasından çıkınca canlı nabız seviyesi 0'a sıfırlanmalı.
        state.setPhase(HeySovraOverlayState.Phase.SPEAKING, "");
        assertEquals(0f, state.getAudioLevel(), 1e-6f);

        // Throttle kuralları: 60 ms içinde yeni pozitif seviye bastırılır, 0'a sıfırlama her zaman geçer.
        assertFalse(HeySovraOverlayState.shouldEmitAudioLevel(1_020L, 1_000L, 0.2f, 0.5f));
        assertTrue(HeySovraOverlayState.shouldEmitAudioLevel(1_020L, 1_000L, 0.2f, 0f));
        assertTrue(HeySovraOverlayState.shouldEmitAudioLevel(1_070L, 1_000L, 0.2f, 0.5f));
    }
}
