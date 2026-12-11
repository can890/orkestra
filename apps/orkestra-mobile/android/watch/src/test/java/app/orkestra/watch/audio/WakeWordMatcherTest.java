package app.orkestra.watch.audio;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class WakeWordMatcherTest {
    @Test
    public void matchesTurkishPhoneticHeySovraAndExtractsSingleBreathCommand() {
        WakeWordMatcher.MatchResult r1 = WakeWordMatcher.match("Hey Sovra, yeni bir proje başlat adı Kripto Panel olsun");
        assertTrue(r1.matched);
        assertEquals("yeni bir proje başlat adı Kripto Panel olsun", r1.commandText);

        WakeWordMatcher.MatchResult r2 = WakeWordMatcher.match("ey sofra şu göreve karanlık mod ekle");
        assertTrue(r2.matched);
        assertEquals("şu göreve karanlık mod ekle", r2.commandText);

        WakeWordMatcher.MatchResult bare = WakeWordMatcher.match("Hey sonra");
        assertTrue(bare.matched);
        assertEquals("", bare.commandText);

        WakeWordMatcher.MatchResult wristVariant1 = WakeWordMatcher.match("hey sovvra DropNio projesine bak");
        assertTrue(wristVariant1.matched);
        assertEquals("DropNio projesine bak", wristVariant1.commandText);

        WakeWordMatcher.MatchResult wristVariant2 = WakeWordMatcher.match("he sonra");
        assertTrue(wristVariant2.matched);
        assertEquals("", wristVariant2.commandText);

        WakeWordMatcher.MatchResult withBackgroundWords =
                WakeWordMatcher.match("açık televizyon sesi hey sovra saat kaç");
        assertTrue(withBackgroundWords.matched);
        assertEquals("saat kaç", withBackgroundWords.commandText);

        WakeWordMatcher.MatchResult nonWake = WakeWordMatcher.match("yarın sonra bakarız");
        assertFalse(nonWake.matched);
    }

    @Test
    public void detectsNaturalCloseCommandsWithoutFalsePositivesOnProjectTasks() {
        assertTrue(WakeWordMatcher.isCloseCommand("tamam kapat kanka"));
        assertTrue(WakeWordMatcher.isCloseCommand("görüşürüz iyi geceler"));
        assertTrue(WakeWordMatcher.isCloseCommand("oturumu sonlandır"));
        assertFalse(WakeWordMatcher.isCloseCommand("giriş ekranındaki kapat butonunu düzelt"));
    }

    @Test
    public void matchStreamingCatchesWakeAfterPunctuationInContinuousSpeech() {
        WakeWordMatcher.MatchResult r =
                WakeWordMatcher.matchStreaming("Bugün markete gidip ekmek aldım, hey, sonra! Saat kaç?");
        assertTrue(r.matched);
        assertEquals("Saat kaç?", r.commandText);

        WakeWordMatcher.MatchResult strong =
                WakeWordMatcher.matchStreaming("TV açıktı hey Sovra yarın hava nasıl");
        assertTrue(strong.matched);
        assertEquals("yarın hava nasıl", strong.commandText);
    }

    @Test
    public void matchStreamingKeepsStandardMatchesAndCommand() {
        WakeWordMatcher.MatchResult r =
                WakeWordMatcher.matchStreaming("Hey, sonra, yarın sabah yedide beni uyandır.");
        assertTrue(r.matched);
        assertEquals("yarın sabah yedide beni uyandır.", r.commandText);

        WakeWordMatcher.MatchResult bare = WakeWordMatcher.matchStreaming("Hey, sonra,");
        assertTrue(bare.matched);
        assertEquals("", bare.commandText);
    }

    @Test
    public void matchStreamingRejectsAmbiguousMidSentencePhrases() {
        // Saat eşleştiricisi "hey/ey/he + sonra" ifadesini bilerek esnek kabul eder (mevcut tasarım),
        // ancak günlük TV sözcüklerini ("sonradan", "sofrada", "sofradan") reddeder.
        String[] negatives = {
            "yemekten sonra sofraya otururuz",
            "bugün hava çok güzel",
            "hey sonradan fark ettim",
            "ey sofrada ekmek var mı",
            "hey sofradan kalktık"
        };
        for (String sample : negatives) {
            assertFalse("Expected NO streaming wake for: " + sample,
                    WakeWordMatcher.matchStreaming(sample).matched);
        }
    }

    @Test
    public void isolatedNearMissAcceptsHalfHeardWakeOnlyWhenShort() {
        String[] positives = {"Ey son", "Hey son", "Sovra", "HeySovra", "Ey sonra.", "Hey Sovra", "Ey Sovra"};
        for (String sample : positives) {
            assertTrue("Expected near-miss wake for: " + sample, WakeWordMatcher.isIsolatedNearMissWake(sample));
        }
        String[] negatives = {
            "", "E", "Evet", "Sonra", "Sofra", "En son", "e sonra", "a son", "a sofra",
            "Sonradan", "Sofrada", "Sofradan", "Hey soğuk",
            "sonra gel", "en son ne oldu", "Bugün markete gittim", "Ne oldu"
        };
        for (String sample : negatives) {
            assertFalse("Expected NO near-miss wake for: " + sample, WakeWordMatcher.isIsolatedNearMissWake(sample));
        }
    }
}
