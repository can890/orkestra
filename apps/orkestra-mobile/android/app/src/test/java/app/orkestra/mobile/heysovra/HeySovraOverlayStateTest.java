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

        assertTrue(HeySovraOverlayState.shouldDismissOnOutsideTouch(HeySovraOverlayState.Phase.IDLE));
        assertTrue(HeySovraOverlayState.shouldDismissOnOutsideTouch(HeySovraOverlayState.Phase.ERROR));
        assertFalse(HeySovraOverlayState.shouldDismissOnOutsideTouch(HeySovraOverlayState.Phase.LISTENING));
        assertFalse(HeySovraOverlayState.shouldDismissOnOutsideTouch(HeySovraOverlayState.Phase.THINKING));
        assertFalse(HeySovraOverlayState.shouldDismissOnOutsideTouch(HeySovraOverlayState.Phase.SPEAKING));
    }
}
