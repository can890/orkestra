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
}
