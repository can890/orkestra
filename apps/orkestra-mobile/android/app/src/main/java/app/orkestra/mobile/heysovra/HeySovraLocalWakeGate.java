package app.orkestra.mobile.heysovra;

import android.content.Context;
import android.content.Intent;
import android.media.AudioFormat;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Log;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Cihaz içi sıfır yüklemeli (zero-upload) uyanma kapısı:
 * 1) Sıfır bağımlılıklı, hızlı 16 kHz PCM16 DSP konuşma benzerliği ön filtresi:
 *    RMS enerjisi, sıfır geçiş oranı (ZCR), 300-3400 Hz konuşma bandı oranı,
 *    ardışık konuşma çerçevesi kararlılığı ve zarf modülasyonu ile takırtı, fan uğultusu,
 *    sert vurma ve uzak boğuk TV arka planını ağa hiç göndermeden %100 yerelde eler.
 * 2) İsteğe bağlı Android API 31+ cihaz içi SpeechRecognizer doğrulama kapısı:
 *    Açık ve cihaz destekliyorsa "Hey Sovra" yerelde doğrulanmadan hiçbir ses telefondan çıkmaz;
 *    cihaz desteklemiyorsa DSP kapılı uzak kontrole temizce düşer.
 */
public final class HeySovraLocalWakeGate {
    private static final String TAG = "HeySovraWakeGate";

    public static final int DEFAULT_SAMPLE_RATE = 16_000;
    private static final int FRAME_MS = 20;
    private static final int MIN_CLIP_MS = 220;
    private static final int MIN_ACTIVE_FRAMES = 6; // 120 ms
    private static final int MIN_SPEECH_LIKE_FRAMES = 6; // 120 ms
    private static final int MIN_CONSECUTIVE_SPEECH_FRAMES = 4; // 80 ms
    private static final double MIN_ZCR = 0.012;
    private static final double MAX_ZCR = 0.36;
    private static final double MIN_FRAME_SPEECH_BAND_RATIO = 0.34;
    private static final double MIN_OVERALL_SPEECH_BAND_RATIO = 0.36;
    private static final double MIN_SPEECH_FRAME_STABILITY_RATIO = 0.45;
    private static final double STEADY_HUM_MAX_CV = 0.055;
    private static final double STEADY_HUM_MAX_ZCR_SPREAD = 0.012;
    private static final double MIN_CREST_FOR_KNOCK = 4.2;
    private static final long ON_DEVICE_VERIFY_TIMEOUT_MS = 2_800L;

    public static final class Evaluation {
        public final boolean accepted;
        public final String reason;
        public final double rms;
        public final double peakRms;
        public final double zcr;
        public final double speechBandRatio;
        public final double speechFrameRatio;
        public final int activeFrames;
        public final int speechLikeFrames;
        public final int maxConsecutiveSpeechFrames;

        public Evaluation(
                boolean accepted,
                String reason,
                double rms,
                double peakRms,
                double zcr,
                double speechBandRatio,
                double speechFrameRatio,
                int activeFrames,
                int speechLikeFrames,
                int maxConsecutiveSpeechFrames) {
            this.accepted = accepted;
            this.reason = reason == null ? "" : reason;
            this.rms = rms;
            this.peakRms = peakRms;
            this.zcr = zcr;
            this.speechBandRatio = speechBandRatio;
            this.speechFrameRatio = speechFrameRatio;
            this.activeFrames = activeFrames;
            this.speechLikeFrames = speechLikeFrames;
            this.maxConsecutiveSpeechFrames = maxConsecutiveSpeechFrames;
        }
    }

    public enum OnDeviceStatus {
        CONFIRMED,
        REJECTED,
        UNAVAILABLE
    }

    public static final class OnDeviceVerifyResult {
        public final OnDeviceStatus status;
        public final String transcript;
        public final String commandText;
        public final String reason;

        public OnDeviceVerifyResult(
                OnDeviceStatus status, String transcript, String commandText, String reason) {
            this.status = status == null ? OnDeviceStatus.UNAVAILABLE : status;
            this.transcript = transcript == null ? "" : transcript.trim();
            this.commandText = commandText == null ? "" : commandText.trim();
            this.reason = reason == null ? "" : reason.trim();
        }

        public static OnDeviceVerifyResult confirmed(String transcript, String commandText) {
            return new OnDeviceVerifyResult(OnDeviceStatus.CONFIRMED, transcript, commandText, "matched");
        }

        public static OnDeviceVerifyResult rejected(String transcript, String reason) {
            return new OnDeviceVerifyResult(OnDeviceStatus.REJECTED, transcript, "", reason);
        }

        public static OnDeviceVerifyResult unavailable(String reason) {
            return new OnDeviceVerifyResult(OnDeviceStatus.UNAVAILABLE, "", "", reason);
        }
    }

    private HeySovraLocalWakeGate() {}

    /**
     * Little-endian PCM16 ses klibini konuşma benzerliği açısından yerelde değerlendirir.
     * Saf JVM üzerinde çalışır (Android API bağımsız, JUnit ile doğrudan test edilir).
     */
    public static Evaluation evaluatePcm16(byte[] pcmBytes, int sampleRate, double noiseFloor) {
        if (pcmBytes == null || pcmBytes.length < 4) {
            return new Evaluation(false, "empty", 0, 0, 0, 0, 0, 0, 0, 0);
        }
        int rate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
        int totalSamples = pcmBytes.length / 2;
        short[] samples = new short[totalSamples];
        for (int i = 0; i < totalSamples; i++) {
            int idx = i * 2;
            samples[i] = (short) ((pcmBytes[idx] & 0xff) | ((pcmBytes[idx + 1] & 0xff) << 8));
        }
        return evaluateSamples(samples, totalSamples, rate, noiseFloor);
    }

    /** PCM16 örnek dizisi üzerinde RMS, ZCR, 300-3400 Hz bant oranı ve çerçeve kararlılığı ölçer. */
    public static Evaluation evaluateSamples(
            short[] samples, int count, int sampleRate, double noiseFloor) {
        if (samples == null || count <= 0) {
            return new Evaluation(false, "empty", 0, 0, 0, 0, 0, 0, 0, 0);
        }
        int n = Math.min(count, samples.length);
        int rate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
        int minSamples = (rate * MIN_CLIP_MS) / 1000;
        if (n < minSamples) {
            return new Evaluation(false, "too-short", 0, 0, 0, 0, 0, 0, 0, 0);
        }

        double safeFloor = Math.max(HeySovraAudioUtils.MIN_NOISE_FLOOR, noiseFloor);
        double activeFrameThreshold = Math.max(105.0, safeFloor * 1.9 + 38.0);
        double minPeakForSpeech = Math.max(150.0, safeFloor * 2.5 + 48.0);

        int frameSize = Math.max(64, (rate * FRAME_MS) / 1000);
        int frameCount = n / frameSize;
        if (frameCount <= 0) {
            return new Evaluation(false, "too-short", 0, 0, 0, 0, 0, 0, 0, 0);
        }

        // 1. derece kaskad bant-geçiren filtre katsayıları: HPF ~260 Hz + LPF ~3400 Hz.
        double dt = 1.0 / rate;
        double rcHp = 1.0 / (2.0 * Math.PI * 260.0);
        double alphaHp = rcHp / (rcHp + dt);
        double rcLp = 1.0 / (2.0 * Math.PI * 3400.0);
        double alphaLp = dt / (rcLp + dt);

        double hpPrevY = 0.0;
        double hpPrevX = 0.0;
        double lpPrevY = 0.0;

        int activeFrames = 0;
        int speechLikeFrames = 0;
        int currentConsecutiveSpeech = 0;
        int maxConsecutiveSpeech = 0;

        double totalSq = 0.0;
        double activeTotalSq = 0.0;
        double activeBandSq = 0.0;
        double activeZcrSum = 0.0;
        double activeRmsSum = 0.0;
        double activeRmsSqSum = 0.0;
        double minActiveZcr = 1.0;
        double maxActiveZcr = 0.0;
        double peakFrameRms = 0.0;
        int totalPeakSample = 0;

        for (int f = 0; f < frameCount; f++) {
            int offset = f * frameSize;
            double frameSq = 0.0;
            double bandSq = 0.0;
            int crossings = 0;
            short prev = samples[offset];
            for (int i = 0; i < frameSize; i++) {
                short s = samples[offset + i];
                int absS = Math.abs((int) s);
                if (absS > totalPeakSample) totalPeakSample = absS;

                double x = s;
                frameSq += x * x;

                double hp = alphaHp * (hpPrevY + x - hpPrevX);
                hpPrevX = x;
                hpPrevY = hp;

                double bp = lpPrevY + alphaLp * (hp - lpPrevY);
                lpPrevY = bp;
                bandSq += bp * bp;

                if (i > 0 && ((prev >= 0 && s < 0) || (prev < 0 && s >= 0))) {
                    crossings++;
                }
                prev = s;
            }
            totalSq += frameSq;

            double frameRms = Math.sqrt(frameSq / frameSize);
            if (frameRms > peakFrameRms) peakFrameRms = frameRms;

            if (frameRms >= activeFrameThreshold) {
                activeFrames++;
                activeTotalSq += frameSq;
                activeBandSq += bandSq;
                activeRmsSum += frameRms;
                activeRmsSqSum += frameRms * frameRms;

                double frameZcr = (double) crossings / Math.max(1, frameSize - 1);
                activeZcrSum += frameZcr;
                if (frameZcr < minActiveZcr) minActiveZcr = frameZcr;
                if (frameZcr > maxActiveZcr) maxActiveZcr = frameZcr;

                double frameBandRatio = frameSq > 0.0 ? Math.min(1.0, bandSq / frameSq) : 0.0;
                boolean frameLooksSpeech = frameBandRatio >= MIN_FRAME_SPEECH_BAND_RATIO
                        && frameZcr >= MIN_ZCR
                        && frameZcr <= MAX_ZCR;
                if (frameLooksSpeech) {
                    speechLikeFrames++;
                    currentConsecutiveSpeech++;
                    if (currentConsecutiveSpeech > maxConsecutiveSpeech) {
                        maxConsecutiveSpeech = currentConsecutiveSpeech;
                    }
                } else {
                    currentConsecutiveSpeech = 0;
                }
            } else {
                currentConsecutiveSpeech = 0;
            }
        }

        double overallRms = Math.sqrt(totalSq / n);
        double overallZcr = activeFrames > 0 ? activeZcrSum / activeFrames : 0.0;
        double overallBandRatio = activeTotalSq > 0.0 ? Math.min(1.0, activeBandSq / activeTotalSq) : 0.0;
        double speechFrameRatio = activeFrames > 0 ? (double) speechLikeFrames / activeFrames : 0.0;

        if (activeFrames < MIN_ACTIVE_FRAMES || peakFrameRms < minPeakForSpeech) {
            return new Evaluation(
                    false,
                    activeFrames < MIN_ACTIVE_FRAMES ? "too-brief-impulse" : "low-snr-background",
                    overallRms,
                    peakFrameRms,
                    overallZcr,
                    overallBandRatio,
                    speechFrameRatio,
                    activeFrames,
                    speechLikeFrames,
                    maxConsecutiveSpeech);
        }

        // Tekil veya aralıklı sert vurma/takırtı (yüksek tepe faktörü + kısa sürekli konuşma).
        double activeMeanRms = activeRmsSum / activeFrames;
        double crestFactor = activeMeanRms > 0.0 ? totalPeakSample / activeMeanRms : 0.0;
        if (maxConsecutiveSpeech < MIN_CONSECUTIVE_SPEECH_FRAMES) {
            return new Evaluation(
                    false,
                    crestFactor >= MIN_CREST_FOR_KNOCK ? "impulsive-knock" : "unstable-frames",
                    overallRms,
                    peakFrameRms,
                    overallZcr,
                    overallBandRatio,
                    speechFrameRatio,
                    activeFrames,
                    speechLikeFrames,
                    maxConsecutiveSpeech);
        }

        if (speechLikeFrames < MIN_SPEECH_LIKE_FRAMES
                || speechFrameRatio < MIN_SPEECH_FRAME_STABILITY_RATIO) {
            return new Evaluation(
                    false,
                    "low-speech-stability",
                    overallRms,
                    peakFrameRms,
                    overallZcr,
                    overallBandRatio,
                    speechFrameRatio,
                    activeFrames,
                    speechLikeFrames,
                    maxConsecutiveSpeech);
        }

        if (overallBandRatio < MIN_OVERALL_SPEECH_BAND_RATIO) {
            return new Evaluation(
                    false,
                    "out-of-speech-band",
                    overallRms,
                    peakFrameRms,
                    overallZcr,
                    overallBandRatio,
                    speechFrameRatio,
                    activeFrames,
                    speechLikeFrames,
                    maxConsecutiveSpeech);
        }

        if (overallZcr < MIN_ZCR || overallZcr > MAX_ZCR) {
            return new Evaluation(
                    false,
                    overallZcr > MAX_ZCR ? "high-zcr-noise" : "low-zcr-rumble",
                    overallRms,
                    peakFrameRms,
                    overallZcr,
                    overallBandRatio,
                    speechFrameRatio,
                    activeFrames,
                    speechLikeFrames,
                    maxConsecutiveSpeech);
        }

        // Sabit fan / klima uğultusu / tekdüze ton koruması:
        // Gerçek insan konuşması hece/ünlü geçişlerinde genlik ve ZCR modülasyonu gösterir;
        // en az 14 çerçeve boyunca hem genlik CV'si hem ZCR yayılımı sıfıra yakınsa sabit gürültüdür.
        if (activeFrames >= 14) {
            double variance = Math.max(0.0, (activeRmsSqSum / activeFrames) - (activeMeanRms * activeMeanRms));
            double cv = activeMeanRms > 0.0 ? Math.sqrt(variance) / activeMeanRms : 0.0;
            double zcrSpread = maxActiveZcr - minActiveZcr;
            if (cv < STEADY_HUM_MAX_CV && zcrSpread < STEADY_HUM_MAX_ZCR_SPREAD) {
                return new Evaluation(
                        false,
                        "steady-hum",
                        overallRms,
                        peakFrameRms,
                        overallZcr,
                        overallBandRatio,
                        speechFrameRatio,
                        activeFrames,
                        speechLikeFrames,
                        maxConsecutiveSpeech);
            }
        }

        return new Evaluation(
                true,
                "speech-like",
                overallRms,
                peakFrameRms,
                overallZcr,
                overallBandRatio,
                speechFrameRatio,
                activeFrames,
                speechLikeFrames,
                maxConsecutiveSpeech);
    }

    /** Android 12+ (API 31+) cihaz içi konuşma tanıma motoru mevcut mu? */
    public static boolean isOnDeviceSpeechAvailable(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return false;
        }
        try {
            return SpeechRecognizer.isOnDeviceRecognitionAvailable(context.getApplicationContext());
        } catch (Throwable ignored) {
            return false;
        }
    }

    /** Cihaz içi düşük veri uyanma kapısının etkinleşip etkinleşmeyeceğini belirler (JUnit test edilebilir). */
    public static boolean shouldUseOnDeviceKeywordGate(
            boolean localWakeOnlyEnabled, boolean onDeviceSpeechAvailable) {
        return localWakeOnlyEnabled && onDeviceSpeechAvailable;
    }

    /** Cihaz içi SpeechRecognizer hipotez listesinde "Hey Sovra" uyanma sözcüğünü arar (JUnit test edilebilir). */
    public static WakeWordMatcher.MatchResult matchLocalHypotheses(List<String> hypotheses) {
        if (hypotheses == null || hypotheses.isEmpty()) {
            return WakeWordMatcher.MatchResult.noMatch();
        }
        for (String hypothesis : hypotheses) {
            if (hypothesis == null || hypothesis.trim().isEmpty()) continue;
            WakeWordMatcher.MatchResult res = WakeWordMatcher.match(hypothesis);
            if (res.matched) {
                return res;
            }
        }
        return WakeWordMatcher.MatchResult.noMatch();
    }

    /**
     * Android 13+ (API 33+) üzerinde yakalanmış PCM16 ses klibini `EXTRA_AUDIO_SOURCE` borusuyla
     * doğrudan cihaz içi `SpeechRecognizer`'a besleyerek "Hey Sovra" doğrulaması yapar.
     * Hiçbir ses verisi telefondan dışarı çıkmaz.
     * Cihaz API < 33 ise veya dil paketi/motor kullanılamıyorsa `UNAVAILABLE` döner ve
     * çağıran kod DSP kapılı uzak kontrole temizce düşer.
     */
    public static OnDeviceVerifyResult verifyWakeClipOnDevice(
            Context context, Handler mainHandler, byte[] pcmBytes, int sampleRate) {
        if (context == null || pcmBytes == null || pcmBytes.length < 320) {
            return OnDeviceVerifyResult.rejected("", "empty");
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || !isOnDeviceSpeechAvailable(context)) {
            return OnDeviceVerifyResult.unavailable("api-or-model-unavailable");
        }
        List<String> hypotheses = recognizePcmOnDevice(
                context, mainHandler, pcmBytes, sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE);
        if (hypotheses == null) {
            return OnDeviceVerifyResult.unavailable("recognizer-unavailable");
        }
        if (hypotheses.isEmpty()) {
            return OnDeviceVerifyResult.rejected("", "no-match");
        }
        WakeWordMatcher.MatchResult match = matchLocalHypotheses(hypotheses);
        if (match.matched) {
            return OnDeviceVerifyResult.confirmed(hypotheses.get(0), match.commandText);
        }
        return OnDeviceVerifyResult.rejected(hypotheses.get(0), "wake-not-found");
    }

    /**
     * Çevrimdışı komut yürütme için yakalanmış PCM16 klibini cihaz içi SpeechRecognizer ile
     * metne çevirir (API 33+ cihaz içi model varsa; yoksa boş dize döner).
     */
    public static String transcribeClipOnDevice(
            Context context, Handler mainHandler, byte[] pcmBytes, int sampleRate) {
        if (context == null || pcmBytes == null || pcmBytes.length < 320) return "";
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || !isOnDeviceSpeechAvailable(context)) {
            return "";
        }
        List<String> hypotheses = recognizePcmOnDevice(
                context, mainHandler, pcmBytes, sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE);
        if (hypotheses == null || hypotheses.isEmpty()) return "";
        String best = hypotheses.get(0);
        return best == null ? "" : best.trim();
    }

    /**
     * Başarılı tanımada hipotez listesini (boş olabilir = konuşma eşleşmedi),
     * motor/dil paketi kullanılamıyorsa `null` döner.
     */
    private static List<String> recognizePcmOnDevice(
            Context context, Handler mainHandler, byte[] pcmBytes, int sampleRate) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return null;
        }
        Handler main = mainHandler != null ? mainHandler : new Handler(Looper.getMainLooper());
        ParcelFileDescriptor readFd = null;
        ParcelFileDescriptor writeFd = null;
        try {
            ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
            readFd = pipe[0];
            writeFd = pipe[1];
        } catch (Throwable error) {
            logW("Pipe creation failed for on-device speech: " + error.getClass().getSimpleName());
            return null;
        }

        final ParcelFileDescriptor finalReadFd = readFd;
        final ParcelFileDescriptor finalWriteFd = writeFd;
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<List<String>> resultsRef = new AtomicReference<>(null);
        AtomicReference<SpeechRecognizer> recognizerRef = new AtomicReference<>(null);

        Thread writer = new Thread(() -> {
            try (ParcelFileDescriptor.AutoCloseOutputStream out =
                    new ParcelFileDescriptor.AutoCloseOutputStream(finalWriteFd)) {
                writePcmToStream(out, pcmBytes);
            } catch (Throwable ignored) {
            }
        }, "heysovra-ondevice-pipe");
        writer.setDaemon(true);

        main.post(() -> {
            try {
                SpeechRecognizer sr = SpeechRecognizer.createOnDeviceSpeechRecognizer(
                        context.getApplicationContext());
                recognizerRef.set(sr);
                sr.setRecognitionListener(new RecognitionListener() {
                    @Override
                    public void onReadyForSpeech(Bundle params) {}

                    @Override
                    public void onBeginningOfSpeech() {}

                    @Override
                    public void onRmsChanged(float rmsdB) {}

                    @Override
                    public void onBufferReceived(byte[] buffer) {}

                    @Override
                    public void onEndOfSpeech() {}

                    @Override
                    public void onError(int errorCode) {
                        if (errorCode == SpeechRecognizer.ERROR_NO_MATCH
                                || errorCode == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                            resultsRef.compareAndSet(null, new ArrayList<>());
                        } else {
                            // Dil paketi eksikliği veya servis hatasında uzak DSP kapısına düş.
                            resultsRef.set(null);
                        }
                        latch.countDown();
                    }

                    @Override
                    public void onResults(Bundle results) {
                        ArrayList<String> matches = results != null
                                ? results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                                : null;
                        resultsRef.compareAndSet(null, matches != null ? matches : new ArrayList<>());
                        latch.countDown();
                    }

                    @Override
                    public void onPartialResults(Bundle partialResults) {}

                    @Override
                    public void onEvent(int eventType, Bundle params) {}
                });

                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "tr-TR");
                intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
                intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 5);
                intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, finalReadFd);
                intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1);
                intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT);
                intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, sampleRate);

                writer.start();
                sr.startListening(intent);
            } catch (Throwable error) {
                logW("On-device SpeechRecognizer start failed: " + error.getClass().getSimpleName());
                latch.countDown();
            }
        });

        try {
            latch.await(ON_DEVICE_VERIFY_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        } finally {
            main.post(() -> {
                SpeechRecognizer sr = recognizerRef.getAndSet(null);
                if (sr != null) {
                    try {
                        sr.cancel();
                    } catch (Throwable ignored) {
                    }
                    try {
                        sr.destroy();
                    } catch (Throwable ignored) {
                    }
                }
            });
            try {
                finalReadFd.close();
            } catch (Throwable ignored) {
            }
            try {
                finalWriteFd.close();
            } catch (Throwable ignored) {
            }
        }
        return resultsRef.get();
    }

    private static void writePcmToStream(OutputStream out, byte[] pcmBytes) throws Exception {
        int chunk = 3200;
        for (int off = 0; off < pcmBytes.length; off += chunk) {
            int len = Math.min(chunk, pcmBytes.length - off);
            out.write(pcmBytes, off, len);
        }
        out.flush();
    }

    private static void logW(String message) {
        try {
            Log.w(TAG, message);
        } catch (RuntimeException ignored) {
        }
    }
}
