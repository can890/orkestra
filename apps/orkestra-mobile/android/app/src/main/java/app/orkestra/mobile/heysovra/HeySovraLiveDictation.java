package app.orkestra.mobile.heysovra;

import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Log;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Android yerleşik canlı Türkçe ses tanıma motoru (`SpeechRecognizer` + `EXTRA_PARTIAL_RESULTS`).
 * - Ana iş parçacığında (`MainLooper`) tek bir aktif oturum jetonuyla çalışır; iptal edilen veya
 *   eski oturumlardan geç gelen geri çağrılar tamamen yoksayılır.
 * - Konuşurken ~100 ms gecikmeyle kelime kelime `onPartialText`, monokrom nabız halkası için
 *   `onRmsLevel(0..1)` ve cümle bitiminde anında `onFinalText` yayınlar.
 * - Servis kullanılamıyorsa veya cihaz içi/ağ hatası oluşursa temizce `AudioRecord` yedek akışına
 *   düşülmesi için hata sınıflandırması sağlar.
 */
public final class HeySovraLiveDictation {
    private static final String TAG = "HeySovraLiveDictation";

    public static final String DEFAULT_LANGUAGE = "tr-TR";
    public static final long COMPLETE_SILENCE_MS = 2_200L;
    public static final long POSSIBLY_COMPLETE_SILENCE_MS = 2_200L;
    public static final long MINIMUM_SPEECH_LENGTH_MS = 900L;
    public static final int ERROR_UNAVAILABLE = -1001;

    public interface Listener {
        default void onReady() {}

        void onPartialText(String partial);

        void onRmsLevel(float normalized0to1);

        void onFinalText(String text);

        void onError(int errorCode, String message);
    }

    /**
     * Saf Java oturum durumu ve geç geri çağrı koruması (JUnit testleri tarafından doğrudan test edilir).
     */
    static final class SessionCoordinator {
        private final AtomicLong tokenSeq = new AtomicLong(0L);
        private volatile long activeToken = 0L;
        private volatile boolean active = false;
        private volatile boolean readyReceived = false;
        private volatile String lastPartialText = "";

        long beginSession() {
            long token = tokenSeq.incrementAndGet();
            activeToken = token;
            active = true;
            readyReceived = false;
            lastPartialText = "";
            return token;
        }

        boolean isCurrent(long token) {
            return active && token > 0L && token == activeToken;
        }

        boolean isActive() {
            return active;
        }

        boolean wasReady() {
            return readyReceived;
        }

        String getLastPartialText() {
            return lastPartialText;
        }

        boolean markReady(long token) {
            if (!isCurrent(token)) return false;
            readyReceived = true;
            return true;
        }

        /** Yeni, boş olmayan ve öncekinden farklı ara metinse döner; yoksa boş dize döner. */
        String recordPartial(long token, String candidate) {
            if (!isCurrent(token)) return "";
            String clean = candidate == null ? "" : candidate.trim();
            if (clean.isEmpty() || clean.equals(lastPartialText)) return "";
            lastPartialText = clean;
            return clean;
        }

        /** Oturumu sonlandırır ve son metni (gerekirse son ara metinle tamamlayarak) döner. */
        String completeWithFinal(long token, String candidate) {
            if (!isCurrent(token)) return null;
            String clean = candidate == null ? "" : candidate.trim();
            String resolved = !clean.isEmpty() ? clean : lastPartialText;
            active = false;
            lastPartialText = "";
            return resolved;
        }

        static final class ErrorOutcome {
            final boolean ignored;
            final String promotedFinalText;
            final boolean shouldFallback;
            final String message;

            ErrorOutcome(boolean ignored, String promotedFinalText, boolean shouldFallback, String message) {
                this.ignored = ignored;
                this.promotedFinalText = promotedFinalText == null ? "" : promotedFinalText;
                this.shouldFallback = shouldFallback;
                this.message = message == null ? "" : message;
            }
        }

        ErrorOutcome completeWithError(long token, int errorCode) {
            if (!isCurrent(token)) {
                return new ErrorOutcome(true, "", false, "");
            }
            String savedPartial = lastPartialText;
            boolean hadReady = readyReceived;
            active = false;
            lastPartialText = "";

            if (isNoSpeechError(errorCode) && !savedPartial.isEmpty()) {
                return new ErrorOutcome(false, savedPartial, false, "");
            }
            boolean fallback = shouldFallbackToAudioRecord(errorCode, hadReady);
            return new ErrorOutcome(false, "", fallback, describeError(errorCode));
        }

        void cancel() {
            tokenSeq.incrementAndGet();
            activeToken = 0L;
            active = false;
            readyReceived = false;
            lastPartialText = "";
        }
    }

    private final Context appContext;
    private final Handler mainHandler;
    private final SessionCoordinator coordinator = new SessionCoordinator();
    private SpeechRecognizer recognizer;
    private volatile boolean lastErrorTriggeredFallback = false;

    public HeySovraLiveDictation(Context context) {
        this(context, new Handler(Looper.getMainLooper()));
    }

    public HeySovraLiveDictation(Context context, Handler mainHandler) {
        this.appContext = context.getApplicationContext();
        this.mainHandler = mainHandler != null ? mainHandler : new Handler(Looper.getMainLooper());
    }

    public static boolean isAvailable(Context context) {
        if (context == null) return false;
        try {
            return SpeechRecognizer.isRecognitionAvailable(context.getApplicationContext());
        } catch (Throwable ignored) {
            return false;
        }
    }

    public boolean isActive() {
        return coordinator.isActive();
    }

    public boolean didLastErrorSuggestFallback() {
        return lastErrorTriggeredFallback;
    }

    public static float normalizeRmsDb(float rmsdB) {
        if (Float.isNaN(rmsdB) || Float.isInfinite(rmsdB)) return 0f;
        float normalized = (rmsdB + 2.0f) / 12.0f;
        if (normalized <= 0f) return 0f;
        return Math.min(1f, normalized);
    }

    public static boolean isNoSpeechError(int errorCode) {
        return errorCode == SpeechRecognizer.ERROR_NO_MATCH
                || errorCode == SpeechRecognizer.ERROR_SPEECH_TIMEOUT;
    }

    /**
     * `SpeechRecognizer` hatasında mevcut `AudioRecord -> processVoiceClip` yedek akışına
     * geçilip geçilmeyeceğini belirler.
     */
    public static boolean shouldFallbackToAudioRecord(int errorCode, boolean readyReceived) {
        if (errorCode == ERROR_UNAVAILABLE) return true;
        if (isNoSpeechError(errorCode)) {
            // `onReadyForSpeech` bile gelmeden anında NO_MATCH/TIMEOUT döndüyse servis arızalıdır.
            return !readyReceived;
        }
        switch (errorCode) {
            case SpeechRecognizer.ERROR_CLIENT:
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
            case SpeechRecognizer.ERROR_SERVER:
            case SpeechRecognizer.ERROR_AUDIO:
                return true;
            default:
                // API 31+ ERROR_SERVER_DISCONNECTED / LANGUAGE_UNAVAILABLE / TOO_MANY_REQUESTS vb.
                return true;
        }
    }

    public static String describeError(int errorCode) {
        if (errorCode == ERROR_UNAVAILABLE) {
            return "Bu cihazda canlı ses tanıma servisi bulunamadı.";
        }
        switch (errorCode) {
            case SpeechRecognizer.ERROR_AUDIO:
                return "Mikrofon sesi alınamadı.";
            case SpeechRecognizer.ERROR_CLIENT:
                return "Ses tanıma istemcisinde hata oluştu.";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                return "Mikrofon izni verilmedi.";
            case SpeechRecognizer.ERROR_NETWORK:
                return "Ses tanıma ağına ulaşılamadı.";
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                return "Ses tanıma ağı zaman aşımına uğradı.";
            case SpeechRecognizer.ERROR_NO_MATCH:
                return "Konuşma algılanamadı.";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
                return "Ses tanıma servisi şu an meşgul.";
            case SpeechRecognizer.ERROR_SERVER:
                return "Ses tanıma sunucusu yanıt vermedi.";
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                return "Konuşma duyulmadı.";
            default:
                return "Ses tanıma hatası (" + errorCode + ").";
        }
    }

    static String extractBestMatch(List<String> matches) {
        if (matches == null || matches.isEmpty()) return "";
        for (String item : matches) {
            if (item != null) {
                String trimmed = item.trim();
                if (!trimmed.isEmpty()) return trimmed;
            }
        }
        return "";
    }

    static Intent buildRecognizerIntent(String language) {
        String safeLang = (language != null && !language.trim().isEmpty())
                ? language.trim()
                : DEFAULT_LANGUAGE;
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, safeLang);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, safeLang);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, false);
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, COMPLETE_SILENCE_MS);
        intent.putExtra(
                RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS,
                POSSIBLY_COMPLETE_SILENCE_MS);
        intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, MINIMUM_SPEECH_LENGTH_MS);
        return intent;
    }

    public long start(Listener listener) {
        return start(DEFAULT_LANGUAGE, listener);
    }

    public long start(String language, Listener listener) {
        if (listener == null) return 0L;
        lastErrorTriggeredFallback = false;
        final long token = coordinator.beginSession();
        final String safeLang = (language != null && !language.trim().isEmpty())
                ? language.trim()
                : DEFAULT_LANGUAGE;
        runOnMain(() -> startOnMain(token, safeLang, listener));
        return token;
    }

    public void stop() {
        runOnMain(() -> {
            if (!coordinator.isActive() || recognizer == null) return;
            try {
                recognizer.stopListening();
            } catch (Throwable ignored) {
            }
        });
    }

    public void cancel() {
        coordinator.cancel();
        runOnMain(this::destroyRecognizerOnMain);
    }

    public void destroy() {
        cancel();
    }

    private void startOnMain(long token, String language, Listener listener) {
        if (!coordinator.isCurrent(token)) return;
        destroyRecognizerOnMain();

        if (!isAvailable(appContext)) {
            SessionCoordinator.ErrorOutcome outcome = coordinator.completeWithError(token, ERROR_UNAVAILABLE);
            if (!outcome.ignored) {
                lastErrorTriggeredFallback = outcome.shouldFallback;
                safeError(listener, ERROR_UNAVAILABLE, outcome.message);
            }
            return;
        }

        try {
            SpeechRecognizer sr = SpeechRecognizer.createSpeechRecognizer(appContext);
            if (sr == null) {
                SessionCoordinator.ErrorOutcome outcome =
                        coordinator.completeWithError(token, SpeechRecognizer.ERROR_CLIENT);
                if (!outcome.ignored) {
                    lastErrorTriggeredFallback = outcome.shouldFallback;
                    safeError(listener, SpeechRecognizer.ERROR_CLIENT, outcome.message);
                }
                return;
            }
            this.recognizer = sr;
            sr.setRecognitionListener(new RecognitionListener() {
                @Override
                public void onReadyForSpeech(Bundle params) {
                    if (!coordinator.markReady(token)) return;
                    try {
                        listener.onReady();
                    } catch (Throwable ignored) {
                    }
                }

                @Override
                public void onBeginningOfSpeech() {
                }

                @Override
                public void onRmsChanged(float rmsdB) {
                    if (!coordinator.isCurrent(token)) return;
                    safeRms(listener, normalizeRmsDb(rmsdB));
                }

                @Override
                public void onBufferReceived(byte[] buffer) {
                }

                @Override
                public void onEndOfSpeech() {
                    if (!coordinator.isCurrent(token)) return;
                    safeRms(listener, 0f);
                }

                @Override
                public void onPartialResults(Bundle partialResults) {
                    if (partialResults == null || !coordinator.isCurrent(token)) return;
                    ArrayList<String> matches =
                            partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                    String best = extractBestMatch(matches);
                    String nextPartial = coordinator.recordPartial(token, best);
                    if (!nextPartial.isEmpty()) {
                        try {
                            listener.onPartialText(nextPartial);
                        } catch (Throwable ignored) {
                        }
                    }
                }

                @Override
                public void onResults(Bundle results) {
                    ArrayList<String> matches = results != null
                            ? results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            : null;
                    String resolved = coordinator.completeWithFinal(token, extractBestMatch(matches));
                    if (resolved == null) return;
                    destroyRecognizerOnMain();
                    safeRms(listener, 0f);
                    if (!resolved.isEmpty()) {
                        lastErrorTriggeredFallback = false;
                        try {
                            listener.onFinalText(resolved);
                        } catch (Throwable ignored) {
                        }
                    } else {
                        lastErrorTriggeredFallback = false;
                        safeError(
                                listener,
                                SpeechRecognizer.ERROR_NO_MATCH,
                                describeError(SpeechRecognizer.ERROR_NO_MATCH));
                    }
                }

                @Override
                public void onError(int error) {
                    SessionCoordinator.ErrorOutcome outcome = coordinator.completeWithError(token, error);
                    if (outcome.ignored) return;
                    destroyRecognizerOnMain();
                    safeRms(listener, 0f);
                    if (!outcome.promotedFinalText.isEmpty()) {
                        lastErrorTriggeredFallback = false;
                        try {
                            listener.onFinalText(outcome.promotedFinalText);
                        } catch (Throwable ignored) {
                        }
                        return;
                    }
                    lastErrorTriggeredFallback = outcome.shouldFallback;
                    safeError(listener, error, outcome.message);
                }

                @Override
                public void onEvent(int eventType, Bundle params) {
                }
            });

            sr.startListening(buildRecognizerIntent(language));
        } catch (Throwable err) {
            logW("startListening failed: " + err.getClass().getSimpleName() + ": " + err.getMessage());
            destroyRecognizerOnMain();
            SessionCoordinator.ErrorOutcome outcome =
                    coordinator.completeWithError(token, SpeechRecognizer.ERROR_CLIENT);
            if (!outcome.ignored) {
                lastErrorTriggeredFallback = outcome.shouldFallback;
                safeError(listener, SpeechRecognizer.ERROR_CLIENT, outcome.message);
            }
        }
    }

    private void destroyRecognizerOnMain() {
        SpeechRecognizer current = this.recognizer;
        this.recognizer = null;
        if (current == null) return;
        try {
            current.setRecognitionListener(null);
        } catch (Throwable ignored) {
        }
        try {
            current.cancel();
        } catch (Throwable ignored) {
        }
        try {
            current.destroy();
        } catch (Throwable ignored) {
        }
    }

    private void runOnMain(Runnable task) {
        if (Looper.myLooper() == mainHandler.getLooper()) {
            task.run();
        } else {
            mainHandler.post(task);
        }
    }

    private static void safeRms(Listener listener, float level) {
        try {
            listener.onRmsLevel(level);
        } catch (Throwable ignored) {
        }
    }

    private static void safeError(Listener listener, int code, String message) {
        try {
            listener.onError(code, message);
        } catch (Throwable ignored) {
        }
    }

    private static void logW(String message) {
        try {
            Log.w(TAG, message);
        } catch (RuntimeException ignored) {
        }
    }
}
