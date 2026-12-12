package app.orkestra.mobile.heysovra;

import static org.junit.Assert.*;

import app.orkestra.audio.CommandSpeech;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public class CommandSpeechTest {
    private final CommandSpeech speech = new CommandSpeech(140, 3000, false);
    private final List<Integer> captured = new ArrayList<>();
    private final short[] block = new short[1600];

    private void feed(int level, int count) {
        for (int i = 0; i < count; i++) {
            block[0] = (short) level;
            speech.feed(block, block.length, level, (data, n) -> captured.add((int) data[0]));
        }
    }

    @Test
    public void noCommandFromDistantSoundOrOneLoudClick() {
        feed(280, 15);
        feed(7000, 1);
        feed(280, 20);
        assertFalse(speech.started());
        assertTrue(captured.isEmpty());
    }

    @Test
    public void keepsFirstAndLastSyllablesAcrossPauseAndQuietsBackground() {
        feed(180, 10);
        feed(470, 1);
        feed(3000, 6);
        feed(280, 19);
        assertTrue(speech.started());
        assertFalse(speech.finished());
        feed(510, 1);
        feed(1000, 4);
        feed(370, 1);
        feed(200, 20);
        assertFalse(speech.finished());
        feed(200, 1);
        assertTrue(speech.finished());
        assertEquals(1, java.util.Collections.frequency(captured, 470));
        assertEquals(6, java.util.Collections.frequency(captured, 3000));
        assertTrue(captured.contains(0));
        assertTrue(captured.contains(510));
        assertTrue(captured.contains(370));
    }

    @Test
    public void speechSurvivesOldTwelveSecondLimit() {
        feed(2500, 180);
        assertFalse(speech.finished());
        feed(2500, 120);
        assertTrue(speech.finished());
        assertEquals(300, captured.size());
    }
}
