package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.content.Intent;
import android.view.KeyEvent;
import app.orkestra.mobile.phonecontrol.AppMatcher;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.json.JSONObject;
import org.junit.Test;

public class HeySovraPhoneActionsTest {
    @Test
    public void parsesAllSevenClientActionTypesAndRejectsUnknown() throws Exception {
        String[] supported = {
            "open_app",
            "dial_contact",
            "set_alarm",
            "set_timer",
            "navigate",
            "device_control",
            "read_notifications"
        };
        for (String type : supported) {
            JSONObject raw = new JSONObject()
                    .put("type", type)
                    .put("params", new JSONObject().put("name", "Test").put("minutes", 5).put("enabled", true));
            HeySovraPhoneActions.ClientAction parsed = HeySovraPhoneActions.ClientAction.fromJson(raw);
            assertNotNull("Expected valid clientAction for " + type, parsed);
            assertEquals(type, parsed.type);
            assertEquals("Test", parsed.optString("name"));
            assertEquals(Integer.valueOf(5), parsed.optInt("minutes"));
            assertEquals(Boolean.TRUE, parsed.optBoolean("enabled"));
        }

        assertNull(HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject().put("type", "delete_all_files")));
        assertNull(HeySovraPhoneActions.ClientAction.fromJson(null));
    }

    @Test
    public void fuzzyMatchesLaunchableAppsAcrossTurkishAndEnglishAliases() {
        List<AppMatcher.App> installed = Arrays.asList(
                new AppMatcher.App("Settings", "com.android.settings"),
                new AppMatcher.App("WhatsApp", "com.whatsapp"),
                new AppMatcher.App("Maps", "com.google.android.apps.maps"),
                new AppMatcher.App("Camera", "com.android.camera"),
                new AppMatcher.App("Spotify", "com.spotify.music"));

        AppMatcher.App settings = HeySovraPhoneActions.findBestLaunchableApp("Ayarlar", "", installed);
        assertNotNull(settings);
        assertEquals("com.android.settings", settings.packageName);

        AppMatcher.App whatsapp = HeySovraPhoneActions.findBestLaunchableApp("vatsap", "", installed);
        assertNotNull(whatsapp);
        assertEquals("com.whatsapp", whatsapp.packageName);

        AppMatcher.App maps = HeySovraPhoneActions.findBestLaunchableApp("Haritalar", "", installed);
        assertNotNull(maps);
        assertEquals("com.google.android.apps.maps", maps.packageName);

        AppMatcher.App byPackage = HeySovraPhoneActions.findBestLaunchableApp("", "com.spotify.music", installed);
        assertNotNull(byPackage);
        assertEquals("Spotify", byPackage.label);
    }

    @Test
    public void sanitizesPhoneNumbersAndScoresContactNamesSafely() {
        assertEquals("+905551234567", HeySovraPhoneActions.sanitizePhoneNumber("+90 (555) 123-45 67"));
        assertTrue(HeySovraPhoneActions.looksLikePhoneNumber("+90 555 123 45 67"));
        assertFalse(HeySovraPhoneActions.looksLikePhoneNumber("Anne"));
        assertEquals(100, HeySovraPhoneActions.scoreContactName("selim", "selim"));
        assertEquals(85, HeySovraPhoneActions.scoreContactName("selim", "selim kaya"));
        assertEquals(75, HeySovraPhoneActions.scoreContactName("kaya", "selim kaya"));
    }

    @Test
    public void parsesAlarmTimeAndTimerSecondsCleanly() throws Exception {
        HeySovraPhoneActions.ClientAction fromString = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject().put("type", "set_alarm").put("params", new JSONObject().put("time", "07:30")));
        int[] hm = HeySovraPhoneActions.parseAlarmHourMinute(fromString);
        assertNotNull(hm);
        assertEquals(7, hm[0]);
        assertEquals(30, hm[1]);

        HeySovraPhoneActions.ClientAction invalid = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject().put("type", "set_alarm").put("params", new JSONObject().put("hour", 25)));
        assertNull(HeySovraPhoneActions.parseAlarmHourMinute(invalid));

        HeySovraPhoneActions.ClientAction timer = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "set_timer")
                        .put("params", new JSONObject().put("minutes", 10).put("seconds", 30)));
        assertEquals(630, HeySovraPhoneActions.resolveTimerSeconds(timer));
        assertEquals("10 dakika 30 saniye", HeySovraPhoneActions.formatDurationTr(630));

        HeySovraPhoneActions.ClientAction durationTimer = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "set_timer")
                        .put("params", new JSONObject().put("durationSeconds", 180)));
        assertEquals(180, HeySovraPhoneActions.resolveTimerSeconds(durationTimer));

        // Masaüstü hem normalize toplam saniyeyi hem orijinal dakikayı birlikte gönderebilir: çift saymamalı!
        HeySovraPhoneActions.ClientAction normalizedDesktopTimer = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "set_timer")
                        .put("params", new JSONObject().put("seconds", 300).put("minutes", 5)));
        assertEquals(300, HeySovraPhoneActions.resolveTimerSeconds(normalizedDesktopTimer));

        // Bileşik sürelerin normalize toplam saniyesi (ör. 2 dk 30 sn -> seconds: 150, minutes: 2) çift sayılmamalı!
        HeySovraPhoneActions.ClientAction normalizedCompoundSeconds = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "set_timer")
                        .put("params", new JSONObject().put("seconds", 150).put("minutes", 2)));
        assertEquals(150, HeySovraPhoneActions.resolveTimerSeconds(normalizedCompoundSeconds));

        // Açık durationSeconds alanı her zaman toplam saniye olarak esas alınmalı (minutes üstüne eklenmemeli).
        HeySovraPhoneActions.ClientAction explicitDurationSeconds = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "set_timer")
                        .put("params", new JSONObject().put("durationSeconds", 150).put("minutes", 2)));
        assertEquals(150, HeySovraPhoneActions.resolveTimerSeconds(explicitDurationSeconds));

        // Gerçek bileşik süreler (ör. 2 dakika 30 saniye, seconds < 60) hâlâ toplanmalı.
        HeySovraPhoneActions.ClientAction compoundTimer = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "set_timer")
                        .put("params", new JSONObject().put("minutes", 2).put("seconds", 30)));
        assertEquals(150, HeySovraPhoneActions.resolveTimerSeconds(compoundTimer));

        HeySovraPhoneActions.ClientAction hmsCompoundTimer = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "set_timer")
                        .put("params", new JSONObject().put("hours", 1).put("minutes", 2).put("seconds", 30)));
        assertEquals(3750, HeySovraPhoneActions.resolveTimerSeconds(hmsCompoundTimer));
    }

    @Test
    public void resolvesDialContactTargetAndOpenAppAliasesCleanly() throws Exception {
        HeySovraPhoneActions.ClientAction dialByTargetName = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "dial_contact")
                        .put("params", new JSONObject().put("target", "Annem")));
        HeySovraPhoneActions.DialTarget nameTarget = HeySovraPhoneActions.resolveDialTarget(dialByTargetName);
        assertEquals("Annem", nameTarget.contactName);
        assertEquals("", nameTarget.phoneNumber);

        HeySovraPhoneActions.ClientAction dialByTargetPhone = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "dial_contact")
                        .put("params", new JSONObject().put("target", "+90 (555) 123-45 67")));
        HeySovraPhoneActions.DialTarget phoneTarget = HeySovraPhoneActions.resolveDialTarget(dialByTargetPhone);
        assertEquals("+905551234567", phoneTarget.phoneNumber);

        HeySovraPhoneActions.ClientAction dialByLegacyKeys = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "dial_contact")
                        .put("params", new JSONObject().put("contact", "Selim").put("number", "0532 111 22 33")));
        HeySovraPhoneActions.DialTarget legacyTarget = HeySovraPhoneActions.resolveDialTarget(dialByLegacyKeys);
        assertEquals("Selim", legacyTarget.contactName);
        assertEquals("05321112233", legacyTarget.phoneNumber);

        HeySovraPhoneActions.ClientAction openByTarget = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "open_app")
                        .put("params", new JSONObject().put("target", "WhatsApp")));
        assertEquals("WhatsApp", HeySovraPhoneActions.resolveOpenAppQuery(openByTarget));

        HeySovraPhoneActions.ClientAction openByAppNameAndPackage = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "open_app")
                        .put("params", new JSONObject().put("appName", "Spotify").put("package", "com.spotify.music")));
        assertEquals("Spotify", HeySovraPhoneActions.resolveOpenAppQuery(openByAppNameAndPackage));
        assertEquals("com.spotify.music", HeySovraPhoneActions.resolveOpenAppPackage(openByAppNameAndPackage));
    }

    @Test
    public void normalizesDeviceControlWithSettingAndValueAcrossTurkishAndEnglish() throws Exception {
        HeySovraPhoneActions.ClientAction flashSetting = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("setting", "flashlight").put("value", "on")));
        assertEquals("flashlight", HeySovraPhoneActions.normalizeDeviceControlCommand(flashSetting));
        assertEquals(Boolean.TRUE, flashSetting.optBoolean("enabled", "on", "state", "value"));

        HeySovraPhoneActions.ClientAction fenerSetting = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("setting", "fener").put("enabled", false)));
        assertEquals("flashlight", HeySovraPhoneActions.normalizeDeviceControlCommand(fenerSetting));
        assertEquals(Boolean.FALSE, fenerSetting.optBoolean("enabled", "on", "state", "value"));

        HeySovraPhoneActions.ClientAction volUp = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("setting", "volume").put("value", "up")));
        assertEquals("volume_up", HeySovraPhoneActions.normalizeDeviceControlCommand(volUp));

        HeySovraPhoneActions.ClientAction sesDown = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("setting", "ses").put("value", "kıs")));
        assertEquals("volume_down", HeySovraPhoneActions.normalizeDeviceControlCommand(sesDown));

        HeySovraPhoneActions.ClientAction volMute = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("setting", "volume").put("enabled", false)));
        assertEquals("volume_mute", HeySovraPhoneActions.normalizeDeviceControlCommand(volMute));

        HeySovraPhoneActions.ClientAction mediaPause = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("setting", "medya").put("value", "duraklat")));
        assertEquals("media_pause", HeySovraPhoneActions.normalizeDeviceControlCommand(mediaPause));

        HeySovraPhoneActions.ClientAction mediaToggle = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("setting", "media").put("value", "play_pause")));
        assertEquals("media_toggle", HeySovraPhoneActions.normalizeDeviceControlCommand(mediaToggle));

        HeySovraPhoneActions.ClientAction dndSetting = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("setting", "rahatsiz_etme").put("state", "açık")));
        assertEquals("dnd", HeySovraPhoneActions.normalizeDeviceControlCommand(dndSetting));
        assertEquals(Boolean.TRUE, dndSetting.optBoolean("enabled", "on", "state", "value"));

        HeySovraPhoneActions.ClientAction brightnessUp = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("setting", "brightness").put("value", "up")));
        assertEquals("brightness_up", HeySovraPhoneActions.normalizeDeviceControlCommand(brightnessUp));

        HeySovraPhoneActions.ClientAction brightnessPct = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("setting", "parlaklık").put("value", 75)));
        assertEquals("brightness", HeySovraPhoneActions.normalizeDeviceControlCommand(brightnessPct));
    }

    @Test
    public void buildsSafeGoogleNavigationUriAndNormalizesDeviceControls() throws Exception {
        assertEquals(
                "google.navigation:q=Kad%C4%B1k%C3%B6y%20%C4%B0skele&mode=w",
                HeySovraPhoneActions.buildNavigationUriString("Kadıköy İskele", "yürüyüş"));
        assertEquals(
                "google.navigation:q=Taksim",
                HeySovraPhoneActions.buildNavigationUriString("Taksim", ""));

        HeySovraPhoneActions.ClientAction torch = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject().put("type", "device_control").put("params", new JSONObject().put("control", "El Feneri")));
        assertEquals("flashlight", HeySovraPhoneActions.normalizeDeviceControlCommand(torch));

        HeySovraPhoneActions.ClientAction next = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject().put("type", "device_control").put("params", new JSONObject().put("control", "sonraki")));
        assertEquals("media_next", HeySovraPhoneActions.normalizeDeviceControlCommand(next));

        HeySovraPhoneActions.ClientAction volDown = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject()
                        .put("type", "device_control")
                        .put("params", new JSONObject().put("control", "ses").put("direction", "kıs")));
        assertEquals("volume_down", HeySovraPhoneActions.normalizeDeviceControlCommand(volDown));

        HeySovraPhoneActions.ClientAction dnd = HeySovraPhoneActions.ClientAction.fromJson(
                new JSONObject().put("type", "device_control").put("params", new JSONObject().put("control", "rahatsız etme")));
        assertEquals("dnd", HeySovraPhoneActions.normalizeDeviceControlCommand(dnd));
    }

    @Test
    public void formatsNotificationsAndValidatesContextCaptureHelpers() throws Exception {
        assertTrue(HeySovraNotificationListener.formatNotificationSummary(Collections.emptyList())
                .contains("yeni bildirim"));
        String summary = HeySovraNotificationListener.formatNotificationSummary(Arrays.asList(
                new HeySovraNotificationListener.NotificationItem(
                        "com.whatsapp", "WhatsApp", "Ali", "Akşam görüşelim", 100L)));
        assertTrue(summary.contains("1 bildirim"));
        assertTrue(summary.contains("WhatsApp"));
        assertTrue(summary.contains("Ali"));

        int[] scaled = HeySovraContextCapture.computeDownscaledDimensions(1440, 3200, 900);
        assertEquals(900, scaled[0]);
        assertEquals(2000, scaled[1]);

        int[] unscaled = HeySovraContextCapture.computeDownscaledDimensions(720, 1280, 900);
        assertEquals(720, unscaled[0]);
        assertEquals(1280, unscaled[1]);

        HeySovraContextCapture.Attachment att = new HeySovraContextCapture.Attachment(
                "screenshot", "image/jpeg", "QUJD", "", "Ekran görüntüsü");
        HeySovraContextCapture.Attachment roundTrip = HeySovraContextCapture.Attachment.fromJson(att.toJson());
        assertNotNull(roundTrip);
        assertEquals("screenshot", roundTrip.kind);
        assertEquals("QUJD", roundTrip.dataBase64);
    }

    @Test
    public void headsetTriggerOnlyCapturesVoiceAssistAndNeverStealsMusicButtons() {
        assertTrue(HeySovraWakeService.shouldTriggerFromMediaKey(
                KeyEvent.KEYCODE_VOICE_ASSIST, KeyEvent.ACTION_DOWN, true));
        assertFalse(HeySovraWakeService.shouldTriggerFromMediaKey(
                KeyEvent.KEYCODE_VOICE_ASSIST, KeyEvent.ACTION_DOWN, false));
        assertFalse(HeySovraWakeService.shouldTriggerFromMediaKey(
                KeyEvent.KEYCODE_VOICE_ASSIST, KeyEvent.ACTION_UP, true));
        // Müzik oynat/duraklat/ileri/geri tuşları ASLA çalınmamalı!
        assertFalse(HeySovraWakeService.shouldTriggerFromMediaKey(
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.ACTION_DOWN, true));
        assertFalse(HeySovraWakeService.shouldTriggerFromMediaKey(
                KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.ACTION_DOWN, true));
        assertFalse(HeySovraWakeService.shouldTriggerFromMediaKey(
                KeyEvent.KEYCODE_MEDIA_PAUSE, KeyEvent.ACTION_DOWN, true));
        assertFalse(HeySovraWakeService.shouldTriggerFromMediaKey(
                KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.ACTION_DOWN, true));
        assertFalse(HeySovraWakeService.shouldTriggerFromMediaKey(
                KeyEvent.KEYCODE_MEDIA_PREVIOUS, KeyEvent.ACTION_DOWN, true));

        assertTrue(HeySovraWakeService.isListenTriggerAction(HeySovraWakeService.ACTION_TRIGGER_LISTEN));
        assertTrue(HeySovraWakeService.isListenTriggerAction(HeySovraWakeService.ACTION_MANUAL_LISTEN));
        assertTrue(HeySovraWakeService.isListenTriggerAction(Intent.ACTION_VOICE_COMMAND));
        assertFalse(HeySovraWakeService.isListenTriggerAction(HeySovraWakeService.ACTION_START));

        assertTrue(HeySovraAssistActivity.shouldLaunchOverlayDirectly(true, true));
        assertFalse(HeySovraAssistActivity.shouldLaunchOverlayDirectly(true, false));
        assertFalse(HeySovraAssistActivity.shouldLaunchOverlayDirectly(false, true));
    }
}
