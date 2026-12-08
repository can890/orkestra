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
