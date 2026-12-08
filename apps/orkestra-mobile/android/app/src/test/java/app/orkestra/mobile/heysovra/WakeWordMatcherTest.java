package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class WakeWordMatcherTest {
    @Test
    public void matchesCanonicalAndPhoneticTurkishVariants() {
        String[] positives = {
            "Hey Sovra",
            "hey sovra",
            "Ey Sovra",
            "He Sovra",
            "Hey Sonra",
            "Ey Sonra",
            "Hey Sofra",
            "Ey Sofra",
            "Hey Sorva",
            "Hey Savra",
            "Hey Sora",
            "Hey Sobra",
            "Hey Sevra",
            "Hey Sovre",
            "Merhaba Sovra",
            "Selam Sovra",
            "HeySovra",
            "Ya hey sovra",
            "Şimdi hey sovra"
        };
        for (String sample : positives) {
            WakeWordMatcher.MatchResult result = WakeWordMatcher.match(sample);
            assertTrue("Expected wake match for: " + sample, result.matched);
            assertEquals("", result.commandText);
        }
    }

    @Test
    public void extractsSingleBreathCommandPreservingTurkishChars() {
        WakeWordMatcher.MatchResult result = WakeWordMatcher.match(
                "Hey Sovra, Can SellerAI projesinde kargo kontrolünü düzelt!");
        assertTrue(result.matched);
        assertEquals("Can SellerAI projesinde kargo kontrolünü düzelt!", result.commandText);

        WakeWordMatcher.MatchResult phonetic = WakeWordMatcher.match(
                "Ey sofra: bugünkü çalışan ajanların durumunu özetle");
        assertTrue(phonetic.matched);
        assertEquals("bugünkü çalışan ajanların durumunu özetle", phonetic.commandText);

        WakeWordMatcher.MatchResult afterSentence = WakeWordMatcher.match(
                "Tamam. Hey Sovra - yeni bir görev aç");
        assertTrue(afterSentence.matched);
        assertEquals("yeni bir görev aç", afterSentence.commandText);
    }

    @Test
    public void rejectsFalsePositivesAndNormalConversation() {
        String[] negatives = {
            "",
            "   ",
            "Hey",
            "Sovra",
            "Sonra görüşürüz",
            "Sofra hazır mı",
            "Biraz sonra konuşalım",
            "Hey nasılsın bugün",
            "Merhaba sonra bakarız",
            "Selam sofra kurulmuş",
            "He sonra ararım seni",
            "Dün arkadaşla konuşurken hey sonra dedim ama gelmedi",
            "Bugün hava çok güzel"
        };
        for (String sample : negatives) {
            WakeWordMatcher.MatchResult result = WakeWordMatcher.match(sample);
            assertFalse("Expected NO match for: " + sample, result.matched);
        }
    }

    @Test
    public void detectsCloseAndEndConversationCommandsWithoutFalsePositives() {
        String[] closePositives = {
            "kapat",
            "Tamam kapat",
            "Hey Sovra kapat",
            "konuşmayı bitireyim",
            "Konuşmayı bitir lütfen",
            "oturumu sonlandır",
            "sohbeti kapatabilirsin",
            "paneli kapat",
            "görüşürüz",
            "Teşekkürler, hoşça kal",
            "şimdilik bu kadar",
            "İyi geceler",
            "close",
            "end conversation"
        };
        for (String sample : closePositives) {
            assertTrue("Expected close command match for: " + sample, WakeWordMatcher.isCloseCommand(sample));
        }

        String[] closeNegatives = {
            "",
            "   ",
            "Orkestra projesindeki kapat butonunu düzelt",
            "CanSellerAI servisini kapat",
            "Bilgisayarı kapat",
            "Bunu kapatınca hata veriyor",
            "Tamam",
            "Teşekkürler",
            "İyi geceler yarın sabah 9'da hatırlat"
        };
        for (String sample : closeNegatives) {
            assertFalse("Expected NO close match for: " + sample, WakeWordMatcher.isCloseCommand(sample));
        }
    }
}
