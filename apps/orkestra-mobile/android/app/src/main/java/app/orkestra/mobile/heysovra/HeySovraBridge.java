package app.orkestra.mobile.heysovra;

import app.orkestra.audio.VoiceEffects;
import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioRecord;
import android.media.audiofx.AcousticEchoCanceler;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import app.orkestra.mobile.MainActivity;
import app.orkestra.mobile.agentnotify.AgentNotifyStore;
import app.orkestra.mobile.agentnotify.HostConfig;
import app.orkestra.mobile.phonecontrol.PhoneControlAccessibilityService;
import app.orkestra.mobile.wearsync.SovraWearCompanion;
import java.lang.ref.WeakReference;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * WebView köprüsü (`window.SovraHeySovra`):
 * - Ekran kapalıyken "Hey Sovra" dinleme servisini açar/kapatır.
 * - Mikrofon izni ve pil kısıtlaması muafiyet ekranlarını yönetir.
 * - Eşleşmiş bilgisayar listesini Hey Sovra'nın kendi Keystore deposuna eşitler.
 * - Durum değişikliklerini `window.__sovraHeySovraEvent(...)` üzerinden canlı yayınlar.
 */
public final class HeySovraBridge {
    private static final String TAG = "HeySovraBridge";
    public static final int REQ_RECORD_AUDIO = 4209;

    public interface WebViewProvider {
        WebView getWebView();
    }

    private static volatile WeakReference<HeySovraBridge> activeInstance = new WeakReference<>(null);

    private final Activity activity;
    private final WebViewProvider webViewProvider;
    private final HeySovraPrefs prefs;
    private final HeySovraLiveDictation liveDictation;
    private HeySovraSpeaker fallbackSpeaker;

    private volatile boolean pendingEnableAfterPermission = false;
    private volatile boolean pendingListenAfterPermission = false;
    private volatile boolean pendingInAppListenAfterPermission = false;
    private final Object standaloneLock = new Object();
    private Thread standaloneThread = null;
    private volatile HeySovraWakeService.InAppCaptureSession standaloneSession = null;
    private volatile boolean inAppUsingService = false;
    private volatile boolean inAppUsingLiveDictation = false;
    private final AtomicLong inAppSessionSeq = new AtomicLong(0);
    private final AtomicReference<String> pendingOpenJson = new AtomicReference<>(null);
    private final AtomicLong nextOpenToken = new AtomicLong(1);
    private final ExecutorService contextExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "heysovra-bridge-ctx");
        t.setDaemon(true);
        return t;
    });

    public HeySovraBridge(Activity activity, WebViewProvider webViewProvider) {
        this.activity = activity;
        this.webViewProvider = webViewProvider;
        this.prefs = new HeySovraPrefs(activity);
        this.liveDictation = new HeySovraLiveDictation(activity);
        activeInstance = new WeakReference<>(this);
    }

    public void destroy() {
        cancelInAppListen();
        liveDictation.destroy();
        HeySovraWakeService.resumeMicAfterLiveDictation();
        HeySovraBridge current = activeInstance.get();
        if (current == this) {
            activeInstance = new WeakReference<>(null);
        }
        if (fallbackSpeaker != null) {
            fallbackSpeaker.release();
            fallbackSpeaker = null;
        }
        contextExecutor.shutdownNow();
    }

    /** Bildirimden gelen `ACTION_OPEN_HEY_SOVRA` intent'ini işler. */
    public boolean handleIntent(Intent intent) {
        if (intent == null || !HeySovraWakeService.ACTION_OPEN_HEY_SOVRA.equals(intent.getAction())) {
            return false;
        }
        boolean autoStart = intent.getBooleanExtra(HeySovraWakeService.EXTRA_AUTO_START, false);
        String conversationId = intent.getStringExtra(HeySovraWakeService.EXTRA_CONVERSATION_ID);
        String hostId = intent.getStringExtra(HeySovraWakeService.EXTRA_HOST_ID);

        if (autoStart && prefs.isEnabled() && hasMicPermission(activity)) {
            try {
                HeySovraWakeService.start(activity);
            } catch (RuntimeException ignored) {
            }
        }
        try {
            long token = nextOpenToken.getAndIncrement();
            JSONObject payload = new JSONObject()
                    .put("open", true)
                    .put("autoStart", autoStart)
                    .put("conversationId", conversationId == null ? "" : conversationId)
                    .put("hostId", hostId == null ? "" : hostId)
                    .put("token", token);
            pendingOpenJson.set(payload.toString());
            emitOpenEvent(payload);
        } catch (Exception ignored) {
        }
        return true;
    }

    /** MainActivity `onRequestPermissionsResult` delegasyonu. */
    public boolean onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode != REQ_RECORD_AUDIO) return false;
        boolean granted = grantResults != null
                && grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED;

        boolean wantEnable = pendingEnableAfterPermission;
        boolean wantListen = pendingListenAfterPermission;
        boolean wantInApp = pendingInAppListenAfterPermission;
        pendingEnableAfterPermission = false;
        pendingListenAfterPermission = false;
        pendingInAppListenAfterPermission = false;

        if (granted) {
            prefs.setLastError("");
            if (wantEnable) {
                prefs.setEnabled(true);
                try {
                    HeySovraWakeService.start(activity);
                } catch (RuntimeException error) {
                    prefs.setLastError("Arka plan dinleme başlatılamadı");
                }
            }
            if (wantListen) {
                HeySovraWakeService.manualListen(activity);
            }
            if (wantInApp) {
                beginInAppListenInternal();
            }
        } else {
            if (wantEnable) {
                prefs.setEnabled(false);
            }
            prefs.setLastError("Mikrofon izni verilmedi");
            if (wantInApp) {
                emitInAppError("Mikrofon izni verilmedi.");
            }
        }
        emitStatusUpdate();
        return true;
    }

    @JavascriptInterface
    public String getStatusJson() {
        return buildStatusJson(activity, prefs).toString();
    }

    @JavascriptInterface
    public String setEnabled(boolean enabled) {
        if (!enabled) {
            pendingEnableAfterPermission = false;
            prefs.setEnabled(false);
            prefs.setLastError("");
            HeySovraWakeService.stop(activity);
            emitStatusUpdate();
            return getStatusJson();
        }
        if (!hasMicPermission(activity)) {
            pendingEnableAfterPermission = true;
            requestRecordAudioPermission();
            emitStatusUpdate();
            return getStatusJson();
        }
        prefs.setEnabled(true);
        prefs.setLastError("");
        try {
            HeySovraWakeService.start(activity);
        } catch (RuntimeException error) {
            prefs.setLastError("Arka plan servisi başlatılamadı");
        }
        emitStatusUpdate();
        return getStatusJson();
    }

    @JavascriptInterface
    public String setSpeakWhenLocked(boolean enabled) {
        prefs.setSpeakWhenLocked(enabled);
        emitStatusUpdate();
        return getStatusJson();
    }

    @JavascriptInterface
    public String setHeadsetTriggerEnabled(boolean enabled) {
        prefs.setHeadsetTriggerEnabled(enabled);
        HeySovraWakeService.refreshHeadsetTrigger(activity);
        emitStatusUpdate();
        return getStatusJson();
    }

    @JavascriptInterface
    public String setLocalWakeOnlyEnabled(boolean enabled) {
        prefs.setLocalWakeOnlyEnabled(enabled);
        emitStatusUpdate();
        return getStatusJson();
    }

    /** Masaüstü/Huawei yönlendiricisinin `clientAction` komutunu yerel Android cihazda yürütür. */
    @JavascriptInterface
    public String executeClientAction(String actionJson) {
        try {
            if (actionJson == null || actionJson.trim().isEmpty()) {
                return HeySovraPhoneActions.ActionResult.fail("", "Boş telefon eylemi.").toJson().toString();
            }
            JSONObject obj = new JSONObject(actionJson);
            HeySovraPhoneActions.ClientAction action = HeySovraPhoneActions.ClientAction.fromJson(obj);
            if (action == null) {
                return HeySovraPhoneActions.ActionResult.fail("", "Desteklenmeyen telefon eylemi.").toJson().toString();
            }
            return HeySovraPhoneActions.execute(activity, action).toJson().toString();
        } catch (Exception error) {
            return HeySovraPhoneActions.ActionResult.fail("", "Telefon eylemi yürütülemedi.").toJson().toString();
        }
    }

    /** Uygulama içi çekmeceden ekran görüntüsü bağlamı yakalar (`inapp-screen-captured` olayı döner). */
    @JavascriptInterface
    public void captureScreenAsync(String requestId) {
        final String safeId = requestId == null ? "" : requestId.trim();
        try {
            contextExecutor.execute(() -> {
                HeySovraContextCapture.CaptureResult result = HeySovraContextCapture.captureScreen(activity);
                try {
                    JSONObject payload = result.toJson();
                    payload.put("requestId", safeId);
                    emitInAppEvent("inapp-screen-captured", payload);
                } catch (Exception ignored) {
                }
            });
        } catch (RuntimeException rejected) {
            try {
                JSONObject payload = HeySovraContextCapture.CaptureResult
                        .failure("Ekran yakalama şu an meşgul.", false)
                        .toJson();
                payload.put("requestId", safeId);
                emitInAppEvent("inapp-screen-captured", payload);
            } catch (Exception ignored) {
            }
        }
    }

    /** Android panosundaki metni `HeySovraAttachment` JSON biçiminde döner. */
    @JavascriptInterface
    public String readClipboardJson() {
        return HeySovraContextCapture.readClipboard(activity).toJson().toString();
    }

    @JavascriptInterface
    public boolean openDefaultAssistantSettings() {
        activity.runOnUiThread(() -> {
            try {
                activity.startActivity(new Intent(Settings.ACTION_VOICE_INPUT_SETTINGS));
                return;
            } catch (RuntimeException ignored) {
            }
            try {
                activity.startActivity(new Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS));
            } catch (RuntimeException ignored) {
            }
        });
        return true;
    }

    @JavascriptInterface
    public boolean openNotificationListenerSettings() {
        activity.runOnUiThread(() -> HeySovraNotificationListener.openSettings(activity));
        return true;
    }

    @JavascriptInterface
    public boolean openAccessibilitySettings() {
        activity.runOnUiThread(() -> {
            try {
                activity.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            } catch (RuntimeException ignored) {
            }
        });
        return true;
    }

    @JavascriptInterface
    public boolean syncHosts(String hostsJson) {
        try {
            List<HostConfig> hosts = AgentNotifyStore.parseHosts(
                    hostsJson != null && !hostsJson.trim().isEmpty() ? new JSONArray(hostsJson) : new JSONArray());
            if (hosts.isEmpty()) {
                boolean cleared = prefs.saveHosts(Collections.emptyList());
                HeySovraWakeService.stop(activity);
                emitStatusUpdate();
                return cleared;
            }
            boolean saved = prefs.saveHosts(hosts);
            SovraWearCompanion.pushHostsToWatchAsync(activity);
            if (HeySovraWakeService.isHealthy()) {
                HeySovraWakeService.reloadHosts(activity);
            } else if (prefs.isEnabled() && hasMicPermission(activity)) {
                HeySovraWakeService.ensureStartedIfEnabled(activity);
            }
            return saved;
        } catch (Exception error) {
            return false;
        }
    }

    @JavascriptInterface
    public void setPreferredHostId(String hostId) {
        prefs.setPreferredHostId(hostId);
        if (HeySovraWakeService.isHealthy()) {
            HeySovraWakeService.reloadHosts(activity);
        }
    }

    @JavascriptInterface
    public void suppressMicFor(long durationMs) {
        HeySovraWakeService.suppressMicFor(durationMs);
    }

    @JavascriptInterface
    public boolean requestOverlayPermission() {
        activity.runOnUiThread(() -> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(activity)) {
                try {
                    Intent overlayIntent = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION)
                            .setData(Uri.parse("package:" + activity.getPackageName()));
                    activity.startActivity(overlayIntent);
                    return;
                } catch (RuntimeException ignored) {
                }
            }
            try {
                activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                        .setData(Uri.parse("package:" + activity.getPackageName())));
            } catch (RuntimeException ignored) {
            }
        });
        return true;
    }

    @SuppressLint("BatteryLife")
    @JavascriptInterface
    public boolean requestBatteryOptimizationExemption() {
        activity.runOnUiThread(() -> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !isIgnoringBatteryOptimizations(activity)) {
                try {
                    Intent direct = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                            .setData(Uri.parse("package:" + activity.getPackageName()));
                    activity.startActivity(direct);
                    return;
                } catch (RuntimeException ignored) {
                }
            }
            try {
                activity.startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (RuntimeException ignored) {
                try {
                    activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                            .setData(Uri.parse("package:" + activity.getPackageName())));
                } catch (RuntimeException ignored2) {
                }
            }
        });
        return true;
    }

    @JavascriptInterface
    public boolean triggerListen() {
        if (!hasMicPermission(activity)) {
            pendingListenAfterPermission = true;
            requestRecordAudioPermission();
            return false;
        }
        HeySovraWakeService.manualListen(activity);
        return true;
    }

    /**
     * Uygulama içi mikrofon tuşu için yerel Android ses kaydını başlatır.
     * Arka plan servisi açıksa mevcut açık AudioRecord'u çakışmasız paylaşır; kapalıysa
     * bağımsız yerel AudioRecord iş parçacığı açar.
     */
    @JavascriptInterface
    public String startInAppListen() {
        if (!hasMicPermission(activity)) {
            pendingInAppListenAfterPermission = true;
            requestRecordAudioPermission();
            return buildInAppStartResponse(false, true, "");
        }
        String err = beginInAppListenInternal();
        if (err != null) {
            return buildInAppStartResponse(false, false, err);
        }
        return buildInAppStartResponse(true, false, "");
    }

    @JavascriptInterface
    public void stopInAppListen() {
        if (inAppUsingLiveDictation) {
            liveDictation.stop();
            return;
        }
        if (inAppUsingService) {
            HeySovraWakeService.stopInAppCapture();
        }
        HeySovraWakeService.InAppCaptureSession session = standaloneSession;
        if (session != null) {
            session.stopRequested = true;
        }
    }

    @JavascriptInterface
    public void cancelInAppListen() {
        pendingInAppListenAfterPermission = false;
        inAppSessionSeq.incrementAndGet();
        if (inAppUsingLiveDictation) {
            inAppUsingLiveDictation = false;
            liveDictation.cancel();
            HeySovraWakeService.resumeMicAfterLiveDictation();
            emitInAppEvent("inapp-cancelled", null);
        }
        if (inAppUsingService) {
            inAppUsingService = false;
            HeySovraWakeService.cancelInAppCapture();
        }
        synchronized (standaloneLock) {
            HeySovraWakeService.InAppCaptureSession session = standaloneSession;
            if (session != null) {
                session.cancelRequested = true;
                session.stopRequested = true;
            }
            if (standaloneThread != null && standaloneThread.isAlive()) {
                standaloneThread.interrupt();
            }
        }
    }

    private String beginInAppListenInternal() {
        // Önceki açık oturum varsa temizle.
        cancelStandaloneOnly();
        if (inAppUsingLiveDictation) {
            inAppUsingLiveDictation = false;
            liveDictation.cancel();
            HeySovraWakeService.resumeMicAfterLiveDictation();
        }
        if (inAppUsingService) {
            inAppUsingService = false;
            HeySovraWakeService.cancelInAppCapture();
        }

        final long sessionId = inAppSessionSeq.incrementAndGet();

        // Öncelik 1: Android yerel canlı SpeechRecognizer (~100 ms kelime kelime Türkçe dikte, sıfır ses yükleme!)
        if (HeySovraLiveDictation.isAvailable(activity)) {
            inAppUsingLiveDictation = true;
            HeySovraWakeService.pauseMicForLiveDictation();
            try {
                contextExecutor.execute(() -> {
                    // Arka plan AudioRecord donanımını çakışmasız bırakmasını kısaca bekle (en çok 250 ms).
                    HeySovraWakeService.pauseMicForLiveDictationAndAwaitRelease(250L);
                    if (inAppSessionSeq.get() != sessionId
                            || activity.isFinishing()
                            || activity.isDestroyed()) {
                        if (inAppSessionSeq.get() == sessionId) {
                            inAppUsingLiveDictation = false;
                            HeySovraWakeService.resumeMicAfterLiveDictation();
                        }
                        return;
                    }
                    startInAppLiveDictation(sessionId);
                });
                logI("Starting in-app listen via HeySovraLiveDictation");
                return null;
            } catch (RuntimeException rejected) {
                inAppUsingLiveDictation = false;
                HeySovraWakeService.resumeMicAfterLiveDictation();
            }
        }

        return beginInAppAudioRecordFallback();
    }

    private void startInAppLiveDictation(long sessionId) {
        liveDictation.start(HeySovraLiveDictation.DEFAULT_LANGUAGE, new HeySovraLiveDictation.Listener() {
            @Override
            public void onReady() {
                if (inAppSessionSeq.get() != sessionId) return;
                try {
                    emitInAppEvent("inapp-started", new JSONObject().put("mode", "live-dictation"));
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onPartialText(String partial) {
                if (inAppSessionSeq.get() != sessionId || partial == null || partial.trim().isEmpty()) return;
                try {
                    emitInAppEvent("inapp-partial", new JSONObject().put("text", partial.trim()));
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onRmsLevel(float normalized0to1) {
                if (inAppSessionSeq.get() != sessionId) return;
                try {
                    emitInAppEvent("inapp-level", new JSONObject().put("level", normalized0to1));
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onFinalText(String text) {
                if (inAppSessionSeq.get() != sessionId) return;
                inAppUsingLiveDictation = false;
                HeySovraWakeService.resumeMicAfterLiveDictation();
                String clean = text == null ? "" : text.trim();
                if (clean.isEmpty()) {
                    try {
                        emitInAppEvent(
                                "inapp-empty",
                                new JSONObject().put("message", "Konuşma algılanamadı, tekrar dene."));
                    } catch (Exception ignored) {
                    }
                    return;
                }
                try {
                    emitInAppEvent("inapp-final", new JSONObject().put("text", clean));
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onError(int errorCode, String message) {
                if (inAppSessionSeq.get() != sessionId) return;
                boolean shouldFallback = liveDictation.didLastErrorSuggestFallback();
                inAppUsingLiveDictation = false;
                HeySovraWakeService.resumeMicAfterLiveDictation();
                if (shouldFallback) {
                    logW("In-app live dictation failed (code=" + errorCode
                            + "); falling back to native AudioRecord");
                    beginInAppAudioRecordFallback();
                    return;
                }
                try {
                    emitInAppEvent(
                            "inapp-empty",
                            new JSONObject().put(
                                    "message",
                                    message != null && !message.isEmpty()
                                            ? message
                                            : "Konuşma algılanamadı, tekrar dene."));
                } catch (Exception ignored) {
                }
            }
        });
    }

    private String beginInAppAudioRecordFallback() {
        cancelStandaloneOnly();
        HeySovraWakeService.InAppCaptureCallback callback = new HeySovraWakeService.InAppCaptureCallback() {
            @Override
            public void onStarted() {
                emitInAppEvent("inapp-started", null);
            }

            @Override
            public void onLevel(float level) {
                try {
                    emitInAppEvent("inapp-level", new JSONObject().put("level", level));
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onCaptured(String pcm16Base64, int sampleRate, int durationMs) {
                inAppUsingService = false;
                try {
                    emitInAppEvent(
                            "inapp-captured",
                            new JSONObject()
                                    .put("pcm16Base64", pcm16Base64)
                                    .put("sampleRate", sampleRate)
                                    .put("durationMs", durationMs));
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onEmpty() {
                inAppUsingService = false;
                try {
                    emitInAppEvent(
                            "inapp-empty",
                            new JSONObject().put("message", "Konuşma algılanamadı, tekrar dene."));
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onCancelled() {
                inAppUsingService = false;
                emitInAppEvent("inapp-cancelled", null);
            }

            @Override
            public void onError(String message) {
                inAppUsingService = false;
                emitInAppError(message != null && !message.isEmpty() ? message : "Mikrofon erişimi açılamadı.");
            }
        };

        if (HeySovraWakeService.isRunning() && HeySovraWakeService.requestInAppCapture(callback)) {
            inAppUsingService = true;
            logI("Started in-app listen via shared HeySovraWakeService AudioRecord");
            return null;
        }

        inAppUsingService = false;
        HeySovraWakeService.InAppCaptureSession session = new HeySovraWakeService.InAppCaptureSession(callback);
        synchronized (standaloneLock) {
            Thread previousWorker = standaloneThread;
            standaloneSession = session;
            Thread worker = new Thread(() -> {
                if (previousWorker != null && previousWorker.isAlive()) {
                    try {
                        previousWorker.join(400L);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                    }
                }
                if (session.cancelRequested) {
                    clearStandaloneRef(session);
                    return;
                }
                runStandaloneInAppCapture(session);
            }, "heysovra-inapp-mic");
            worker.setPriority(Thread.NORM_PRIORITY + 1);
            standaloneThread = worker;
            worker.start();
        }
        logI("Started in-app listen via standalone native AudioRecord");
        return null;
    }

    private void cancelStandaloneOnly() {
        synchronized (standaloneLock) {
            HeySovraWakeService.InAppCaptureSession session = standaloneSession;
            if (session != null) {
                session.cancelRequested = true;
                session.stopRequested = true;
            }
            if (standaloneThread != null && standaloneThread.isAlive()) {
                standaloneThread.interrupt();
            }
        }
    }

    private void runStandaloneInAppCapture(HeySovraWakeService.InAppCaptureSession session) {
        AudioRecord recorder = HeySovraAudioUtils.openBestAudioRecord(
                activity.getApplicationContext(),
                HeySovraWakeService.SAMPLE_RATE,
                HeySovraWakeService.BLOCK_SAMPLES);
        if (recorder == null) {
            logW("Standalone AudioRecord open failed");
            if (!session.cancelRequested) {
                session.callback.onError("Mikrofon başlatılamadı.");
            } else {
                session.callback.onCancelled();
            }
            clearStandaloneRef(session);
            return;
        }
        VoiceEffects effects = new VoiceEffects(recorder);
        AcousticEchoCanceler aec = HeySovraAudioUtils.attachHardwareAec(recorder);
        short[] block = new short[HeySovraWakeService.BLOCK_SAMPLES];
        try {
            recorder.startRecording();
            HeySovraWakeService.runInAppCaptureWithRecorder(
                    recorder,
                    block,
                    HeySovraWakeService.INITIAL_NOISE_FLOOR,
                    session,
                    () -> activity.isFinishing() || activity.isDestroyed());
        } catch (Throwable error) {
            logW("Standalone in-app capture failed: " + error.getClass().getSimpleName() + ": " + error.getMessage());
            if (!session.cancelRequested) {
                session.callback.onError("Mikrofon kaydı kesildi.");
            } else {
                session.callback.onCancelled();
            }
        } finally {
            effects.release();
            HeySovraAudioUtils.releaseHardwareAec(aec);
            try {
                recorder.stop();
            } catch (Throwable ignored) {
            }
            try {
                recorder.release();
            } catch (Throwable ignored) {
            }
            clearStandaloneRef(session);
        }
    }

    private void clearStandaloneRef(HeySovraWakeService.InAppCaptureSession session) {
        synchronized (standaloneLock) {
            if (standaloneSession == session) {
                standaloneSession = null;
            }
            if (standaloneThread == Thread.currentThread()) {
                standaloneThread = null;
            }
        }
    }

    private void emitInAppEvent(String type, JSONObject extra) {
        try {
            JSONObject payload = extra != null ? extra : new JSONObject();
            payload.put("type", type);
            postJsEvent(payload);
        } catch (Exception ignored) {
        }
    }

    private void emitInAppError(String message) {
        try {
            emitInAppEvent("inapp-error", new JSONObject().put("error", message));
        } catch (Exception ignored) {
        }
    }

    private static String buildInAppStartResponse(boolean ok, boolean pendingPermission, String error) {
        try {
            JSONObject obj = new JSONObject().put("ok", ok);
            if (pendingPermission) obj.put("pendingPermission", true);
            if (error != null && !error.isEmpty()) obj.put("error", error);
            return obj.toString();
        } catch (Exception ignored) {
            return ok ? "{\"ok\":true}" : "{\"ok\":false}";
        }
    }

    private static void logI(String message) {
        try {
            Log.i(TAG, message);
        } catch (RuntimeException ignored) {
        }
    }

    private static void logW(String message) {
        try {
            Log.w(TAG, message);
        } catch (RuntimeException ignored) {
        }
    }

    @JavascriptInterface
    public boolean speakText(String text) {
        if (text == null || text.trim().isEmpty()) return false;
        if (fallbackSpeaker == null) {
            fallbackSpeaker = new HeySovraSpeaker(activity);
        }
        fallbackSpeaker.speakFallbackText(text, null);
        return true;
    }

    @JavascriptInterface
    public void stopSpeaking() {
        if (fallbackSpeaker != null) {
            fallbackSpeaker.stopCurrent();
        }
    }

    @JavascriptInterface
    public String consumePendingOpen() {
        String out = pendingOpenJson.getAndSet(null);
        return out != null ? out : "";
    }

    private void emitStatusUpdate() {
        try {
            JSONObject payload = buildStatusJson(activity, prefs).put("type", "status");
            postJsEvent(payload);
        } catch (Exception ignored) {
        }
    }

    private void emitOpenEvent(JSONObject payload) {
        if (activity.isFinishing() || activity.isDestroyed()) return;
        WebView webView = webViewProvider.getWebView();
        if (webView == null) return;
        String script = "(function(){ try { window.dispatchEvent(new CustomEvent('sovra:open-hey-sovra', { detail: "
                + payload.toString() + " })); } catch(e){} })()";
        webView.post(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) return;
            try {
                webView.evaluateJavascript(script, null);
            } catch (Throwable ignored) {
            }
        });
    }

    public static void dispatchEvent(JSONObject detail) {
        HeySovraBridge bridge = activeInstance.get();
        if (bridge == null || detail == null) return;
        try {
            JSONObject merged = buildStatusJson(bridge.activity, bridge.prefs);
            for (java.util.Iterator<String> it = detail.keys(); it.hasNext(); ) {
                String key = it.next();
                merged.put(key, detail.get(key));
            }
            bridge.postJsEvent(merged);
        } catch (Exception ignored) {
        }
    }

    private void postJsEvent(JSONObject payload) {
        if (activity.isFinishing() || activity.isDestroyed()) return;
        WebView webView = webViewProvider.getWebView();
        if (webView == null) return;
        String json = payload.toString()
                .replace("\u2028", "\\u2028")
                .replace("\u2029", "\\u2029");
        String script = "(function(){ try { var d = " + json
                + "; if (typeof window.__sovraHeySovraEvent === 'function') window.__sovraHeySovraEvent(d);"
                + " window.dispatchEvent(new CustomEvent('sovra:hey-sovra', { detail: d })); } catch(e){} })()";
        webView.post(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) return;
            try {
                webView.evaluateJavascript(script, null);
            } catch (Throwable ignored) {
            }
        });
    }

    private static JSONObject buildStatusJson(Context context, HeySovraPrefs prefs) {
        JSONObject out = new JSONObject();
        try {
            boolean running = HeySovraWakeService.isHealthy();
            String state = running ? HeySovraWakeService.currentState() : prefs.getLastStatus();
            if (!running
                    && !HeySovraPrefs.STATUS_ERROR.equals(state)
                    && !HeySovraPrefs.STATUS_UNSUPPORTED.equals(state)) {
                state = HeySovraPrefs.STATUS_OFF;
            }
            out.put("supported", true);
            out.put("enabled", prefs.isEnabled());
            out.put("running", running);
            out.put("hasMicPermission", hasMicPermission(context));
            out.put("hasOverlayPermission", hasOverlayPermission(context));
            out.put("hasNotificationListenerAccess", HeySovraNotificationListener.isEnabled(context));
            out.put("hasAccessibilityAccess", PhoneControlAccessibilityService.isEnabled(context));
            out.put("ignoringBatteryOptimizations", isIgnoringBatteryOptimizations(context));
            out.put("speakWhenLocked", prefs.isSpeakWhenLocked());
            out.put("headsetTriggerEnabled", prefs.isHeadsetTriggerEnabled());
            out.put("localWakeOnlyEnabled", prefs.isLocalWakeOnlyEnabled());
            out.put("onDeviceWakeAvailable", HeySovraLocalWakeGate.isOnDeviceSpeechAvailable(context));
            out.put("pendingOfflineNotesCount", prefs.getPendingOfflineNoteCount());
            out.put("quickSettingsTileSupported", Build.VERSION.SDK_INT >= Build.VERSION_CODES.N);
            out.put("state", state);
            out.put("lastTranscript", prefs.getLastTranscript());
            out.put("lastReply", prefs.getLastReply());
            out.put("lastError", prefs.getLastError());
            out.put("lastConversationId", prefs.getLastConversationId());
            out.put("lastHostId", prefs.getLastHostId());
            out.put("activeHostId", HeySovraWakeService.currentHostId());
            out.put("activeHostName", HeySovraWakeService.currentHostName());
        } catch (Exception ignored) {
        }
        return out;
    }

    private void requestRecordAudioPermission() {
        String[] perms = new String[]{Manifest.permission.RECORD_AUDIO};
        if (activity instanceof MainActivity) {
            ((MainActivity) activity).enqueuePermissionRequest(perms, REQ_RECORD_AUDIO);
            return;
        }
        activity.runOnUiThread(() -> ActivityCompat.requestPermissions(activity, perms, REQ_RECORD_AUDIO));
    }

    public static boolean hasOverlayPermission(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        return context != null && Settings.canDrawOverlays(context);
    }

    private static boolean hasMicPermission(Context context) {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
    }

    private static boolean isIgnoringBatteryOptimizations(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(context.getPackageName());
    }
}
