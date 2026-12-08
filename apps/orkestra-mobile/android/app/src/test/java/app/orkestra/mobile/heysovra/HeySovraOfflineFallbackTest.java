package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import java.util.Collections;
import java.util.List;
import org.junit.Test;

public class HeySovraOfflineFallbackTest {

    @Test
    public void parsesFlashlightVolumeAndMediaOfflineCommands() {
        HeySovraOfflineFallback.Match flashOn = HeySovraOfflineFallback.parseCommand("feneri aç");
        assertEquals(HeySovraOfflineFallback.Kind.PHONE_ACTION, flashOn.kind);
        assertEquals(HeySovraPhoneActions.ACTION_DEVICE_CONTROL, flashOn.clientAction.type);
        assertEquals("flashlight", flashOn.clientAction.optString("control"));
        assertEquals(Boolean.TRUE, flashOn.clientAction.optBoolean("enabled"));

        HeySovraOfflineFallback.Match flashOff =
                HeySovraOfflineFallback.parseCommand("Hey Sovra el fenerini kapat");
        assertEquals(HeySovraOfflineFallback.Kind.PHONE_ACTION, flashOff.kind);
        assertEquals("flashlight", flashOff.clientAction.optString("control"));
        assertEquals(Boolean.FALSE, flashOff.clientAction.optBoolean("enabled"));

        HeySovraOfflineFallback.Match volUp = HeySovraOfflineFallback.parseCommand("sesi aç");
        assertEquals("volume_up", HeySovraPhoneActions.normalizeDeviceControlCommand(volUp.clientAction));

        HeySovraOfflineFallback.Match volDown = HeySovraOfflineFallback.parseCommand("sesi kıs");
        assertEquals("volume_down", HeySovraPhoneActions.normalizeDeviceControlCommand(volDown.clientAction));

        HeySovraOfflineFallback.Match volMute = HeySovraOfflineFallback.parseCommand("sessize al");
        assertEquals("volume_mute", HeySovraPhoneActions.normalizeDeviceControlCommand(volMute.clientAction));

        HeySovraOfflineFallback.Match pauseMusic = HeySovraOfflineFallback.parseCommand("müziği durdur");
        assertEquals("media_pause", HeySovraPhoneActions.normalizeDeviceControlCommand(pauseMusic.clientAction));

        HeySovraOfflineFallback.Match playMusic = HeySovraOfflineFallback.parseCommand("müziği başlat");
        assertEquals("media_play", HeySovraPhoneActions.normalizeDeviceControlCommand(playMusic.clientAction));

        HeySovraOfflineFallback.Match nextTrack = HeySovraOfflineFallback.parseCommand("sonraki şarkı");
        assertEquals("media_next", HeySovraPhoneActions.normalizeDeviceControlCommand(nextTrack.clientAction));
    }

    @Test
    public void parsesAlarmAndTimerOfflineCommands() {
        HeySovraOfflineFallback.Match alarmColon =
                HeySovraOfflineFallback.parseCommand("alarm kur 07:30");
        assertEquals(HeySovraOfflineFallback.Kind.PHONE_ACTION, alarmColon.kind);
        assertEquals(HeySovraPhoneActions.ACTION_SET_ALARM, alarmColon.clientAction.type);
        int[] hm1 = HeySovraPhoneActions.parseAlarmHourMinute(alarmColon.clientAction);
        assertNotNull(hm1);
        assertEquals(7, hm1[0]);
        assertEquals(30, hm1[1]);

        HeySovraOfflineFallback.Match alarmHalf =
                HeySovraOfflineFallback.parseCommand("saat 7 buçuğa alarm kur");
        int[] hm2 = HeySovraPhoneActions.parseAlarmHourMinute(alarmHalf.clientAction);
        assertNotNull(hm2);
        assertEquals(7, hm2[0]);
        assertEquals(30, hm2[1]);

        HeySovraOfflineFallback.Match alarmEvening =
                HeySovraOfflineFallback.parseCommand("akşam 8'e alarm kur");
        int[] hm3 = HeySovraPhoneActions.parseAlarmHourMinute(alarmEvening.clientAction);
        assertNotNull(hm3);
        assertEquals(20, hm3[0]);
        assertEquals(0, hm3[1]);

        HeySovraOfflineFallback.Match timerMin =
                HeySovraOfflineFallback.parseCommand("zamanlayıcı kur 5 dakika");
        assertEquals(HeySovraPhoneActions.ACTION_SET_TIMER, timerMin.clientAction.type);
        assertEquals(300, HeySovraPhoneActions.resolveTimerSeconds(timerMin.clientAction));

        HeySovraOfflineFallback.Match timerCompound =
                HeySovraOfflineFallback.parseCommand("1 saat 15 dakika 30 saniye sayaç kur");
        assertEquals(4530, HeySovraPhoneActions.resolveTimerSeconds(timerCompound.clientAction));
    }

    @Test
    public void parsesOpenAppAndNavigationOfflineCommands() {
        HeySovraOfflineFallback.Match openWhatsapp =
                HeySovraOfflineFallback.parseCommand("WhatsApp aç");
        assertEquals(HeySovraOfflineFallback.Kind.PHONE_ACTION, openWhatsapp.kind);
        assertEquals(HeySovraPhoneActions.ACTION_OPEN_APP, openWhatsapp.clientAction.type);
        assertEquals("WhatsApp", openWhatsapp.clientAction.optString("app"));

        HeySovraOfflineFallback.Match openSpotify =
                HeySovraOfflineFallback.parseCommand("Hey Sovra Spotify'ı aç");
        assertEquals(HeySovraPhoneActions.ACTION_OPEN_APP, openSpotify.clientAction.type);
        assertEquals("Spotify", openSpotify.clientAction.optString("app"));

        HeySovraOfflineFallback.Match navMap =
                HeySovraOfflineFallback.parseCommand("haritada Kadıköy yol tarifi");
        assertEquals(HeySovraOfflineFallback.Kind.PHONE_ACTION, navMap.kind);
        assertEquals(HeySovraPhoneActions.ACTION_NAVIGATE, navMap.clientAction.type);
        assertEquals("Kadıköy", navMap.clientAction.optString("destination"));

        HeySovraOfflineFallback.Match navShort =
                HeySovraOfflineFallback.parseCommand("Taksim'e yol tarifi");
        assertEquals(HeySovraPhoneActions.ACTION_NAVIGATE, navShort.clientAction.type);
        assertEquals("Taksim", navShort.clientAction.optString("destination"));
    }

    @Test
    public void parsesAtlasNoteOfflineCommandAndIgnoresComplexCloudQueries() {
        HeySovraOfflineFallback.Match note1 =
                HeySovraOfflineFallback.parseCommand("Atlas'a not al: yarın kargo yamasına bak");
        assertEquals(HeySovraOfflineFallback.Kind.QUEUE_ATLAS_NOTE, note1.kind);
        assertEquals("yarın kargo yamasına bak", note1.noteText);

        HeySovraOfflineFallback.Match note2 =
                HeySovraOfflineFallback.parseCommand("Hey Sovra atlasa not al toplantı saat 3'te");
        assertEquals(HeySovraOfflineFallback.Kind.QUEUE_ATLAS_NOTE, note2.kind);
        assertEquals("toplantı saat 3'te", note2.noteText);

        assertEquals(
                "Çevrimdışısın, notunu kuyruğa aldım; bağlantı gelince Atlas'a göndereceğim.",
                HeySovraOfflineFallback.OFFLINE_ATLAS_NOTE_QUEUED_REPLY);

        HeySovraOfflineFallback.Match cloudQuery =
                HeySovraOfflineFallback.parseCommand("Orkestra projesindeki son hatayı incele ve düzelt");
        assertFalse(cloudQuery.isMatched());
        assertEquals(HeySovraOfflineFallback.Kind.NONE, cloudQuery.kind);
    }

    @Test
    public void boundsPendingAtlasNoteQueueToTwentyItemsAndRoundTripsJson() {
        List<HeySovraPrefs.OfflineAtlasNote> queue = Collections.emptyList();
        for (int i = 1; i <= 25; i++) {
            queue = HeySovraPrefs.appendPendingAtlasNote(
                    queue, "Not " + i, 1_000L + i, HeySovraPrefs.MAX_PENDING_ATLAS_NOTES);
        }
        assertEquals(20, queue.size());
        // En eski 5 kayıt düşmeli, 6..25 sırasıyla korunmalı.
        assertEquals("Not 6", queue.get(0).text);
        assertEquals("Not 25", queue.get(19).text);

        String serialized = HeySovraPrefs.serializePendingAtlasNotesJson(queue);
        List<HeySovraPrefs.OfflineAtlasNote> restored =
                HeySovraPrefs.parsePendingAtlasNotesJson(serialized);
        assertEquals(20, restored.size());
        assertEquals(queue.get(0).id, restored.get(0).id);
        assertEquals("Not 6", restored.get(0).text);
        assertEquals("Not 25", restored.get(19).text);
        assertTrue(HeySovraPrefs.parsePendingAtlasNotesJson("invalid-json").isEmpty());
    }
}
