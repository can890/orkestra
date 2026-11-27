package app.orkestra.mobile.phonecontrol;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class AppMatcherTest {
    private static final List<AppMatcher.App> APPS = Arrays.asList(
            new AppMatcher.App("WhatsApp", "com.whatsapp"),
            new AppMatcher.App("WhatsApp Business", "com.whatsapp.w4b"),
            new AppMatcher.App("Çiçek Sepeti", "com.ciceksepeti.android"),
            new AppMatcher.App("İş Bankası", "com.pozitron.iscep"),
            new AppMatcher.App("Haritalar", "com.google.android.apps.maps"),
            new AppMatcher.App("Ayarlar", "com.android.settings"));

    @Test
    public void normalizesTurkishAndPunctuation() {
        assertEquals("cicek sepeti", AppMatcher.normalize("  Çiçek   Sepeti! "));
        assertEquals("is bankasi", AppMatcher.normalize("İŞ BANKASI"));
        assertEquals("", AppMatcher.normalize(null));
    }

    @Test
    public void exactLabelWinsEvenWhenAnotherStartsWithIt() {
        AppMatcher.Result result = AppMatcher.find("whatsapp", APPS);
        assertEquals("com.whatsapp", result.match.packageName);
    }

    @Test
    public void matchesWithoutDiacritics() {
        assertEquals("com.ciceksepeti.android", AppMatcher.find("cicek sepeti", APPS).match.packageName);
        assertEquals("com.pozitron.iscep", AppMatcher.find("is bankasi", APPS).match.packageName);
    }

    @Test
    public void uniquePrefixIsAMatch() {
        assertEquals("com.google.android.apps.maps", AppMatcher.find("harita", APPS).match.packageName);
    }

    @Test
    public void unknownNameReturnsNoMatch() {
        AppMatcher.Result result = AppMatcher.find("telegram", APPS);
        assertNull(result.match);
        assertTrue(result.candidates.size() <= 5);
    }

    @Test
    public void filterMatchesLabelOrPackageAndSorts() {
        List<AppMatcher.App> whatsapp = AppMatcher.filter("whats", APPS, 10);
        assertEquals(2, whatsapp.size());
        assertEquals("WhatsApp", whatsapp.get(0).label);
        assertEquals(1, AppMatcher.filter("iscep", APPS, 10).size());
        assertEquals(APPS.size(), AppMatcher.filter(null, APPS, 10).size());
        assertEquals(2, AppMatcher.filter("", APPS, 2).size());
    }
}
