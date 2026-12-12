package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.speech.SpeechRecognizer;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;

public class HeySovraLiveDictationTest {

    @Test
    public void exposesTightTurkishDictationDefaultsAndClampsRmsLevel() {
        assertEquals("tr-TR", HeySovraLiveDictation.DEFAULT_LANGUAGE);
        assertEquals(2_200L, HeySovraLiveDictation.COMPLETE_SILENCE_MS);
        assertEquals(2_200L, HeySovraLiveDictation.POSSIBLY_COMPLETE_SILENCE_MS);
        assertEquals(900L, HeySovraLiveDictation.MINIMUM_SPEECH_LENGTH_MS);

        assertEquals(0f, HeySovraLiveDictation.normalizeRmsDb(-5f), 1e-6f);
        assertEquals(0f, HeySovraLiveDictation.normalizeRmsDb(-2f), 1e-6f);
        assertEquals(0.5f, HeySovraLiveDictation.normalizeRmsDb(4f), 1e-6f);
        assertEquals(1f, HeySovraLiveDictation.normalizeRmsDb(10f), 1e-6f);
        assertEquals(1f, HeySovraLiveDictation.normalizeRmsDb(22f), 1e-6f);
        assertEquals(0f, HeySovraLiveDictation.normalizeRmsDb(Float.NaN), 1e-6f);
        assertEquals(0f, HeySovraLiveDictation.normalizeRmsDb(Float.POSITIVE_INFINITY), 1e-6f);

        assertEquals("Bugün hava nasıl", HeySovraLiveDictation.extractBestMatch(
                Arrays.asList("   ", "  Bugün hava nasıl  ", "diğer")));
        assertEquals("", HeySovraLiveDictation.extractBestMatch(Collections.emptyList()));
        assertEquals("", HeySovraLiveDictation.extractBestMatch(null));
    }

    @Test
    public void classifiesAudioRecordFallbackTriggersAccurately() {
        assertTrue(HeySovraLiveDictation.shouldFallbackToAudioRecord(HeySovraLiveDictation.ERROR_UNAVAILABLE, false));
        assertTrue(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_CLIENT, true));
        assertTrue(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_RECOGNIZER_BUSY, true));
        assertTrue(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS, true));
        assertTrue(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_NETWORK, true));
        assertTrue(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_NETWORK_TIMEOUT, true));
        assertTrue(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_SERVER, true));
        assertTrue(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_AUDIO, true));

        // Servis hazır olduktan sonra ses gelmezse bu gerçek boş konuşmadır (AudioRecord yedeğine gerek yok).
        assertFalse(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_NO_MATCH, true));
        assertFalse(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_SPEECH_TIMEOUT, true));

        // onReadyForSpeech bile gelmeden anında NO_MATCH/TIMEOUT döndüyse servis arızalıdır -> yedeğe düş.
        assertTrue(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_NO_MATCH, false));
        assertTrue(HeySovraLiveDictation.shouldFallbackToAudioRecord(SpeechRecognizer.ERROR_SPEECH_TIMEOUT, false));
    }

    @Test
    public void sessionCoordinatorGuardsSingleTokenDeduplicatesPartialsAndPromotesPartialOnNoMatch() {
        HeySovraLiveDictation.SessionCoordinator coord = new HeySovraLiveDictation.SessionCoordinator();
        assertFalse(coord.isActive());

        long token1 = coord.beginSession();
        assertTrue(coord.isActive());
        assertTrue(coord.markReady(token1));
        assertEquals("Bugün", coord.recordPartial(token1, "Bugün"));
        // Aynı ara metin yinelenmez.
        assertEquals("", coord.recordPartial(token1, "  Bugün  "));
        assertEquals("Bugün hava nasıl", coord.recordPartial(token1, "Bugün hava nasıl"));

        // İptal edilen oturuma sonradan gelen tüm geri çağrılar yoksayılmalı.
        coord.cancel();
        assertFalse(coord.isActive());
        assertEquals("", coord.recordPartial(token1, "Geç gelen metin"));
        assertNull(coord.completeWithFinal(token1, "Geç gelen final"));
        assertTrue(coord.completeWithError(token1, SpeechRecognizer.ERROR_CLIENT).ignored);

        // Yeni oturum başladığında eski jetonlar tamamen geçersizdir.
        long token2 = coord.beginSession();
        assertTrue(coord.markReady(token2));
        assertEquals("", coord.recordPartial(token1, "Eski oturum"));
        assertEquals("Orkestra testleri çalıştır", coord.recordPartial(token2, "Orkestra testleri çalıştır"));

        // Konuşma algılandıktan sonra SpeechRecognizer ERROR_NO_MATCH verse bile son ara metin korunur.
        HeySovraLiveDictation.SessionCoordinator.ErrorOutcome promoted =
                coord.completeWithError(token2, SpeechRecognizer.ERROR_NO_MATCH);
        assertFalse(promoted.ignored);
        assertFalse(promoted.shouldFallback);
        assertEquals("Orkestra testleri çalıştır", promoted.promotedFinalText);
        assertFalse(coord.isActive());

        // Ciddi tanıma hatasında (ERROR_RECOGNIZER_BUSY) yedek AudioRecord tetiklenir.
        long token3 = coord.beginSession();
        assertTrue(coord.markReady(token3));
        HeySovraLiveDictation.SessionCoordinator.ErrorOutcome busyErr =
                coord.completeWithError(token3, SpeechRecognizer.ERROR_RECOGNIZER_BUSY);
        assertFalse(busyErr.ignored);
        assertTrue(busyErr.shouldFallback);
        assertEquals("", busyErr.promotedFinalText);
        assertFalse(coord.isActive());

        // Normal onResults akışı: boş final gelirse son ara metinle tamamlanır.
        long token4 = coord.beginSession();
        coord.recordPartial(token4, "Saat kaç");
        assertEquals("Saat kaç", coord.completeWithFinal(token4, ""));
        assertFalse(coord.isActive());
    }
}
