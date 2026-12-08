package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;

public class HeySovraLocalWakeGateTest {
    private static final int SAMPLE_RATE = 16_000;

    @Test
    public void acceptsSpeechLikeModulatedFormantClip() {
        // 700 ms, iki heceli ("Hey Sov-ra") insan konuşmasını andıran 450 + 950 + 1650 Hz bileşenli zarflı sinyal.
        int totalSamples = (SAMPLE_RATE * 700) / 1000;
        short[] samples = new short[totalSamples];
        for (int i = 0; i < totalSamples; i++) {
            double t = (double) i / SAMPLE_RATE;
            // İki heceli doğal genlik modülasyonu + formant geçişi
            double env = 0.35 + 0.65 * Math.abs(Math.sin(Math.PI * t / 0.32));
            double f1 = t < 0.35 ? 480.0 : 620.0;
            double f2 = t < 0.35 ? 1180.0 : 1480.0;
            double sig = 0.55 * Math.sin(2.0 * Math.PI * f1 * t)
                    + 0.32 * Math.sin(2.0 * Math.PI * f2 * t)
                    + 0.13 * Math.sin(2.0 * Math.PI * 2200.0 * t);
            samples[i] = (short) Math.round(sig * env * 2200.0);
        }
        byte[] pcm = HeySovraAudioUtils.shortsToLittleEndianBytes(samples, samples.length);
        HeySovraLocalWakeGate.Evaluation eval =
                HeySovraLocalWakeGate.evaluatePcm16(pcm, SAMPLE_RATE, 35.0);

        assertTrue("Expected speech-like waveform to pass local wake gate, got reason=" + eval.reason,
                eval.accepted);
        assertEquals("speech-like", eval.reason);
        assertTrue(eval.speechBandRatio >= 0.36);
        assertTrue(eval.speechFrameRatio >= 0.45);
        assertTrue(eval.maxConsecutiveSpeechFrames >= 4);
    }

    @Test
    public void rejectsEmptyTooShortAndSilence() {
        assertFalse(HeySovraLocalWakeGate.evaluatePcm16(null, SAMPLE_RATE, 35.0).accepted);
        assertFalse(HeySovraLocalWakeGate.evaluatePcm16(new byte[100], SAMPLE_RATE, 35.0).accepted);

        short[] silence = new short[SAMPLE_RATE]; // 1 sn tam sessizlik
        HeySovraLocalWakeGate.Evaluation silentEval =
                HeySovraLocalWakeGate.evaluateSamples(silence, silence.length, SAMPLE_RATE, 35.0);
        assertFalse(silentEval.accepted);
    }

    @Test
    public void rejectsSharpSingleKnockImpulseLocally() {
        // 600 ms sessiz ortam ortasında 25 ms'lik sert masa vurması (tek darbe).
        int totalSamples = (SAMPLE_RATE * 600) / 1000;
        short[] samples = new short[totalSamples];
        int knockStart = (SAMPLE_RATE * 200) / 1000;
        int knockLen = (SAMPLE_RATE * 25) / 1000;
        for (int i = 0; i < knockLen; i++) {
            double decay = Math.exp(-6.0 * i / knockLen);
            samples[knockStart + i] = (short) Math.round(
                    Math.sin(2.0 * Math.PI * 650.0 * i / SAMPLE_RATE) * 18_000.0 * decay);
        }
        HeySovraLocalWakeGate.Evaluation eval =
                HeySovraLocalWakeGate.evaluateSamples(samples, samples.length, SAMPLE_RATE, 35.0);
        assertFalse("Single knock impulse must be rejected locally", eval.accepted);
    }

    @Test
    public void rejectsLowFrequencyFanHumLocally() {
        // 800 ms sürekli 60 Hz + 120 Hz fan/klima uğultusu.
        int totalSamples = (SAMPLE_RATE * 800) / 1000;
        short[] samples = new short[totalSamples];
        for (int i = 0; i < totalSamples; i++) {
            double t = (double) i / SAMPLE_RATE;
            double hum = 0.8 * Math.sin(2.0 * Math.PI * 60.0 * t)
                    + 0.2 * Math.sin(2.0 * Math.PI * 120.0 * t);
            samples[i] = (short) Math.round(hum * 900.0);
        }
        HeySovraLocalWakeGate.Evaluation eval =
                HeySovraLocalWakeGate.evaluateSamples(samples, samples.length, SAMPLE_RATE, 35.0);
        assertFalse("Steady low-frequency fan hum must be rejected locally", eval.accepted);
    }

    @Test
    public void rejectsSteadyConstantDroneWithoutSpeechModulation() {
        // 700 ms hiç modülasyonsuz sabit 500 Hz vızıltı / klima tonu.
        int totalSamples = (SAMPLE_RATE * 700) / 1000;
        short[] samples = new short[totalSamples];
        for (int i = 0; i < totalSamples; i++) {
            double t = (double) i / SAMPLE_RATE;
            samples[i] = (short) Math.round(Math.sin(2.0 * Math.PI * 500.0 * t) * 1400.0);
        }
        HeySovraLocalWakeGate.Evaluation eval =
                HeySovraLocalWakeGate.evaluateSamples(samples, samples.length, SAMPLE_RATE, 35.0);
        assertFalse("Unmodulated constant drone must be rejected locally", eval.accepted);
        assertEquals("steady-hum", eval.reason);
    }

    @Test
    public void rejectsHighFrequencyClatterAndHissLocally() {
        // 600 ms yüksek frekanslı (6800 Hz + hızlı işaret değişimli) metalik takırtı/hışırtı.
        int totalSamples = (SAMPLE_RATE * 600) / 1000;
        short[] samples = new short[totalSamples];
        for (int i = 0; i < totalSamples; i++) {
            double t = (double) i / SAMPLE_RATE;
            double burst = (i % 800 < 300) ? 1.0 : 0.25;
            double hiss = Math.sin(2.0 * Math.PI * 6800.0 * t)
                    + 0.6 * ((i & 1) == 0 ? 1.0 : -1.0);
            samples[i] = (short) Math.round(hiss * burst * 1200.0);
        }
        HeySovraLocalWakeGate.Evaluation eval =
                HeySovraLocalWakeGate.evaluateSamples(samples, samples.length, SAMPLE_RATE, 35.0);
        assertFalse("High-frequency clatter/hiss must be rejected locally", eval.accepted);
    }

    @Test
    public void rejectsDistantMuffledTvBackgroundWithLowSnr() {
        // Gürültü tabanı 120 olan odada çok uzak, düşük genlikli boğuk TV arka planı (~145 RMS).
        int totalSamples = (SAMPLE_RATE * 800) / 1000;
        short[] samples = new short[totalSamples];
        for (int i = 0; i < totalSamples; i++) {
            double t = (double) i / SAMPLE_RATE;
            double env = 0.6 + 0.4 * Math.sin(2.0 * Math.PI * 2.5 * t);
            double muffled = Math.sin(2.0 * Math.PI * 240.0 * t)
                    + 0.4 * Math.sin(2.0 * Math.PI * 420.0 * t);
            samples[i] = (short) Math.round(muffled * env * 135.0);
        }
        HeySovraLocalWakeGate.Evaluation eval =
                HeySovraLocalWakeGate.evaluateSamples(samples, samples.length, SAMPLE_RATE, 120.0);
        assertFalse("Distant muffled TV background must be rejected locally", eval.accepted);
    }

    @Test
    public void gatesOnDeviceKeywordModeAndMatchesLocalHypotheses() {
        assertTrue(HeySovraLocalWakeGate.shouldUseOnDeviceKeywordGate(true, true));
        assertFalse(HeySovraLocalWakeGate.shouldUseOnDeviceKeywordGate(true, false));
        assertFalse(HeySovraLocalWakeGate.shouldUseOnDeviceKeywordGate(false, true));
        assertFalse(HeySovraLocalWakeGate.shouldUseOnDeviceKeywordGate(false, false));

        WakeWordMatcher.MatchResult matched = HeySovraLocalWakeGate.matchLocalHypotheses(
                Arrays.asList("merhaba dünya", "hey sonra feneri aç"));
        assertTrue(matched.matched);
        assertEquals("feneri aç", matched.commandText);

        WakeWordMatcher.MatchResult noMatch = HeySovraLocalWakeGate.matchLocalHypotheses(
                Arrays.asList("yarın hava güzel olacak", "toplantı saat üçte"));
        assertFalse(noMatch.matched);

        assertFalse(HeySovraLocalWakeGate.matchLocalHypotheses(Collections.emptyList()).matched);
    }
}
