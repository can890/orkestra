package app.orkestra.mobile.phonecontrol;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.json.JSONObject;
import org.junit.Test;

public class PhoneCommandTest {
    private static JSONObject command(String tool, JSONObject args) throws Exception {
        JSONObject event = new JSONObject().put("type", "command").put("id", "c1").put("tool", tool);
        if (args != null) event.put("args", args);
        return event;
    }

    private static String invalid(JSONObject event) {
        try {
            PhoneCommand.parse(event);
        } catch (PhoneCommand.InvalidCommandException error) {
            return error.getMessage();
        }
        fail("expected an invalid command");
        return null;
    }

    @Test
    public void parsesTapAndRoundsCoordinates() throws Exception {
        PhoneCommand tap = PhoneCommand.parse(command("tap", new JSONObject().put("x", 360.4).put("y", 820.6)));
        assertEquals("c1", tap.id);
        assertEquals(360, tap.x);
        assertEquals(821, tap.y);
        assertTrue(tap.needsUnlockedScreen());
        assertEquals("dokunma (360, 821)", tap.summary());
    }

    @Test
    public void rejectsBadCoordinates() throws Exception {
        assertTrue(invalid(command("tap", new JSONObject().put("x", -1).put("y", 10))).contains("out of range"));
        assertTrue(invalid(command("tap", new JSONObject().put("x", "10").put("y", 10))).contains("must be a number"));
        assertTrue(invalid(command("tap", new JSONObject().put("x", 10))).contains("`y`"));
    }

    @Test
    public void clampsGestureDurations() throws Exception {
        PhoneCommand longPress = PhoneCommand.parse(command("long_press",
                new JSONObject().put("x", 1).put("y", 2).put("duration_ms", 50)));
        assertEquals(300, longPress.durationMs);
        PhoneCommand swipe = PhoneCommand.parse(command("swipe", new JSONObject()
                .put("from_x", 1).put("from_y", 2).put("to_x", 3).put("to_y", 4).put("duration_ms", 99_999)));
        assertEquals(3000, swipe.durationMs);
        assertEquals(3, swipe.toX);
        PhoneCommand defaults = PhoneCommand.parse(command("swipe", new JSONObject()
                .put("from_x", 1).put("from_y", 2).put("to_x", 3).put("to_y", 4)));
        assertEquals(300, defaults.durationMs);
    }

    @Test
    public void typeTextValidatesAndNeverLeaksTextInSummary() throws Exception {
        PhoneCommand type = PhoneCommand.parse(command("type_text", new JSONObject().put("text", "gizli metin")));
        assertFalse(type.replace);
        assertFalse(type.summary().contains("gizli"));
        assertEquals("yazı yazma (11 karakter)", type.summary());

        PhoneCommand clear = PhoneCommand.parse(command("type_text",
                new JSONObject().put("text", "").put("replace", true)));
        assertTrue(clear.replace);
        assertEquals("alanı temizleme", clear.summary());

        assertTrue(invalid(command("type_text", new JSONObject().put("text", ""))).contains("empty"));
        StringBuilder tooLong = new StringBuilder();
        for (int i = 0; i <= PhoneCommand.MAX_TEXT_CHARS; i++) tooLong.append('a');
        assertTrue(invalid(command("type_text", new JSONObject().put("text", tooLong.toString())))
                .contains("longer"));
        assertTrue(invalid(command("type_text", new JSONObject().put("text", "a").put("replace", "yes")))
                .contains("true or false"));
    }

    @Test
    public void pressAcceptsOnlyKnownKeys() throws Exception {
        assertEquals("back", PhoneCommand.parse(command("press", new JSONObject().put("key", "back"))).key);
        assertEquals("lock_screen",
                PhoneCommand.parse(command("press", new JSONObject().put("key", "lock_screen"))).key);
        assertTrue(invalid(command("press", new JSONObject().put("key", "power"))).contains("must be one of"));
    }

    @Test
    public void openAppNeedsPackageOrName() throws Exception {
        PhoneCommand byName = PhoneCommand.parse(command("open_app", new JSONObject().put("name", "  WhatsApp ")));
        assertEquals("WhatsApp", byName.name);
        assertNull(byName.packageName);
        PhoneCommand byPackage = PhoneCommand.parse(command("open_app",
                new JSONObject().put("package", "com.whatsapp")));
        assertEquals("com.whatsapp", byPackage.packageName);
        assertTrue(invalid(command("open_app", new JSONObject())).contains("`package` or `name`"));
        assertTrue(invalid(command("open_app", new JSONObject().put("package", "not a package")))
                .contains("not a valid"));
    }

    @Test
    public void listAppsDoesNotNeedAnUnlockedScreen() throws Exception {
        PhoneCommand list = PhoneCommand.parse(command("list_apps", new JSONObject().put("query", "harita")));
        assertEquals("harita", list.query);
        assertFalse(list.needsUnlockedScreen());
        assertTrue(PhoneCommand.parse(command("screenshot", null)).needsUnlockedScreen());
    }

    @Test
    public void rejectsUnknownToolsAndMissingIds() throws Exception {
        assertTrue(invalid(command("reboot", null)).contains("Unknown phone tool"));
        try {
            PhoneCommand.parse(new JSONObject().put("type", "command").put("tool", "tap"));
            fail("expected an invalid command");
        } catch (PhoneCommand.InvalidCommandException error) {
            assertNull(error.id);
        }
        assertNull(PhoneCommand.commandId(new JSONObject().put("id", 42)));
        assertNull(PhoneCommand.commandId(null));
    }
}
