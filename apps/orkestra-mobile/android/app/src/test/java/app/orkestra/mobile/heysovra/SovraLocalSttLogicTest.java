package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.HashMap;
import java.util.Map;
import org.junit.Test;

public class SovraLocalSttLogicTest {
    @Test
    public void localCommandPartStripsWakePhraseAndLeadingSpeech() {
        assertEquals("yarın hava nasıl olacak?",
                HeySovraWakeService.localCommandPart("Hey, sonra, yarın hava nasıl olacak?"));
        assertEquals("Saat kaç?",
                HeySovraWakeService.localCommandPart("ekmek aldım, hey, sonra! Saat kaç?"));
        assertEquals("", HeySovraWakeService.localCommandPart("Hey, sonra,"));
        assertEquals("", HeySovraWakeService.localCommandPart(" . "));
        assertEquals("bugün ne var", HeySovraWakeService.localCommandPart("bugün ne var"));
    }

    @Test
    public void hasSpokenWordsIgnoresPunctuation() {
        assertFalse(HeySovraWakeService.hasSpokenWords("?!.,"));
        assertTrue(HeySovraWakeService.hasSpokenWords("a"));
    }

    @Test
    public void encodeHotwordsUsesLongestBpePieces() {
        Map<String, Integer> tokens = new HashMap<>();
        tokens.put("\u2581h", 1);
        tokens.put("ey", 2);
        tokens.put("\u2581s", 3);
        tokens.put("o", 4);
        tokens.put("v", 5);
        tokens.put("ra", 6);
        tokens.put("\u2581dur", 7);
        String encoded = SovraLocalStt.encodeHotwords(tokens, new String[] {"Hey Sovra", "Dur Sovra", "Sovra"});
        assertEquals("\u2581h ey \u2581s o v ra\n\u2581dur \u2581s o v ra\n\u2581s o v ra", encoded);
    }

    @Test
    public void incompleteModelDirIsRejected() {
        assertFalse(SovraLocalStt.isCompleteModelDir(null));
        assertFalse(SovraLocalStt.isCompleteModelDir(new java.io.File("/nonexistent/sovra-model")));
    }
}
