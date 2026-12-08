package app.orkestra.mobile.heysovra;

import android.accessibilityservice.AccessibilityService;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Bitmap;
import android.hardware.HardwareBuffer;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.Display;
import app.orkestra.mobile.phonecontrol.PhoneControlAccessibilityService;
import java.io.ByteArrayOutputStream;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;

/**
 * Android ekran görüntüsü ("Ekranıma Bak") ve pano metni ("Pano") bağlam yakalayıcısı.
 * Wave 2 sözleşmesine uygun `HeySovraAttachment` üretir:
 * `{ kind: 'screenshot' | 'image' | 'clipboard', mimeType, dataBase64?, text?, label? }`.
 */
public final class HeySovraContextCapture {
    public static final String KIND_SCREENSHOT = "screenshot";
    public static final String KIND_IMAGE = "image";
    public static final String KIND_CLIPBOARD = "clipboard";

    public static final int MAX_SCREENSHOT_WIDTH = 900;
    public static final int MAX_SCREENSHOT_BASE64_LENGTH = 350 * 1024;
    public static final int MAX_CLIPBOARD_CHARS = 8_000;
    private static final int SCREENSHOT_SECURE_WINDOW = 6;

    private HeySovraContextCapture() {}

    public static final class Attachment {
        public final String kind;
        public final String mimeType;
        public final String dataBase64;
        public final String text;
        public final String label;

        public Attachment(String kind, String mimeType, String dataBase64, String text, String label) {
            this.kind = kind == null ? "" : kind.trim();
            this.mimeType = mimeType == null ? "" : mimeType.trim();
            this.dataBase64 = dataBase64 == null ? "" : dataBase64;
            this.text = text == null ? "" : text;
            this.label = label == null ? "" : label.trim();
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("kind", kind);
                obj.put("mimeType", mimeType);
                if (!dataBase64.isEmpty()) obj.put("dataBase64", dataBase64);
                if (!text.isEmpty()) obj.put("text", text);
                if (!label.isEmpty()) obj.put("label", label);
            } catch (Exception ignored) {
            }
            return obj;
        }

        public static Attachment fromJson(JSONObject obj) {
            if (obj == null) return null;
            String kind = obj.optString("kind", "").trim();
            if (!KIND_SCREENSHOT.equals(kind) && !KIND_IMAGE.equals(kind) && !KIND_CLIPBOARD.equals(kind)) {
                return null;
            }
            String mimeType = obj.optString("mimeType", "").trim();
            if (mimeType.isEmpty()) {
                mimeType = KIND_CLIPBOARD.equals(kind) ? "text/plain" : "image/jpeg";
            }
            String dataBase64 = obj.optString("dataBase64", "");
            String text = obj.optString("text", "");
            String label = obj.optString("label", "");
            if (dataBase64.isEmpty() && text.isEmpty()) return null;
            return new Attachment(kind, mimeType, dataBase64, text, label);
        }
    }

    public static final class CaptureResult {
        public final boolean ok;
        public final Attachment attachment;
        public final String error;
        public final boolean needsAccessibility;

        private CaptureResult(boolean ok, Attachment attachment, String error, boolean needsAccessibility) {
            this.ok = ok;
            this.attachment = attachment;
            this.error = error == null ? "" : error;
            this.needsAccessibility = needsAccessibility;
        }

        public static CaptureResult success(Attachment attachment) {
            return new CaptureResult(true, attachment, "", false);
        }

        public static CaptureResult failure(String error, boolean needsAccessibility) {
            return new CaptureResult(false, null, error, needsAccessibility);
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("ok", ok);
                if (attachment != null) obj.put("attachment", attachment.toJson());
                if (!error.isEmpty()) obj.put("error", error);
                if (needsAccessibility) obj.put("needsAccessibility", true);
            } catch (Exception ignored) {
            }
            return obj;
        }
    }

    /** En-boy oranını koruyarak genişliği en fazla `maxWidth` olacak şekilde hesaplar (JUnit test edilebilir). */
    public static int[] computeDownscaledDimensions(int width, int height, int maxWidth) {
        if (width <= 0 || height <= 0) return new int[]{1, 1};
        int limit = Math.max(64, maxWidth);
        if (width <= limit) {
            return new int[]{width, height};
        }
        int scaledHeight = Math.max(1, (int) Math.round((double) height * limit / width));
        return new int[]{limit, scaledHeight};
    }

    /** Pano metnini temizler ve boyut sınırında kırpar (JUnit test edilebilir). */
    public static String sanitizeClipboardText(CharSequence raw) {
        if (raw == null) return "";
        String trimmed = raw.toString().trim();
        if (trimmed.isEmpty()) return "";
        return trimmed.length() <= MAX_CLIPBOARD_CHARS
                ? trimmed
                : trimmed.substring(0, MAX_CLIPBOARD_CHARS);
    }

    /**
     * Mevcut `PhoneControlAccessibilityService` üzerinden (Android 11+ / API 30+) anlık ekran
     * görüntüsü alır, en fazla 900 px genişliğinde ve ≤ 350 KB base64 JPEG olarak kodlar.
     */
    public static CaptureResult captureScreen(Context context) {
        if (Build.VERSION.SDK_INT < 30) {
            return CaptureResult.failure(
                    "Ekran görüntüsü alma özelliği Android 11 veya daha yeni sürümlerde desteklenir.",
                    false);
        }
        PhoneControlAccessibilityService service = PhoneControlAccessibilityService.instance();
        if (service == null) {
            return CaptureResult.failure(
                    "Ekran görüntüsü için Android Ayarlar → Erişilebilirlik'ten Sovra'yı açmalısın.",
                    true);
        }

        CountDownLatch done = new CountDownLatch(1);
        AtomicReference<AccessibilityService.ScreenshotResult> holder = new AtomicReference<>();
        AtomicInteger errorCode = new AtomicInteger(-1);
        try {
            service.takeScreenshot(
                    Display.DEFAULT_DISPLAY,
                    Runnable::run,
                    new AccessibilityService.TakeScreenshotCallback() {
                        @Override
                        public void onSuccess(AccessibilityService.ScreenshotResult result) {
                            holder.set(result);
                            done.countDown();
                        }

                        @Override
                        public void onFailure(int code) {
                            errorCode.set(code);
                            done.countDown();
                        }
                    });
            if (!done.await(5, TimeUnit.SECONDS)) {
                return CaptureResult.failure("Ekran görüntüsü alınırken zaman aşımı oluştu.", false);
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return CaptureResult.failure("Ekran görüntüsü iptal edildi.", false);
        } catch (RuntimeException error) {
            return CaptureResult.failure("Ekran görüntüsü alınamadı.", false);
        }

        AccessibilityService.ScreenshotResult result = holder.get();
        if (result == null) {
            int code = errorCode.get();
            if (code == SCREENSHOT_SECURE_WINDOW) {
                return CaptureResult.failure(
                        "Bu ekran korumalı (bankacılık/şifre vb.) olduğu için ekran görüntüsü alınamıyor.",
                        false);
            }
            if (code == AccessibilityService.ERROR_TAKE_SCREENSHOT_NO_ACCESSIBILITY_ACCESS) {
                return CaptureResult.failure(
                        "Ekran görüntüsü için Android Ayarlar → Erişilebilirlik'ten Sovra'yı açmalısın.",
                        true);
            }
            return CaptureResult.failure("Ekran görüntüsü alınamadı; bir saniye sonra tekrar dene.", false);
        }

        Bitmap softwareBitmap = null;
        HardwareBuffer buffer = result.getHardwareBuffer();
        try {
            Bitmap hardware = Bitmap.wrapHardwareBuffer(buffer, result.getColorSpace());
            if (hardware == null) {
                return CaptureResult.failure("Ekran görüntüsü işlenemedi.", false);
            }
            try {
                softwareBitmap = hardware.copy(Bitmap.Config.ARGB_8888, false);
            } finally {
                hardware.recycle();
            }
        } finally {
            buffer.close();
        }

        if (softwareBitmap == null) {
            return CaptureResult.failure("Ekran görüntüsü kopyalanamadı.", false);
        }

        Bitmap scaled = null;
        try {
            int[] dims = computeDownscaledDimensions(
                    softwareBitmap.getWidth(), softwareBitmap.getHeight(), MAX_SCREENSHOT_WIDTH);
            scaled = (dims[0] != softwareBitmap.getWidth() || dims[1] != softwareBitmap.getHeight())
                    ? Bitmap.createScaledBitmap(softwareBitmap, dims[0], dims[1], true)
                    : softwareBitmap;

            String encoded = null;
            for (int quality : new int[]{76, 60, 45, 32}) {
                ByteArrayOutputStream out = new ByteArrayOutputStream(128 * 1024);
                scaled.compress(Bitmap.CompressFormat.JPEG, quality, out);
                String candidate = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
                encoded = candidate;
                if (candidate.length() <= MAX_SCREENSHOT_BASE64_LENGTH) {
                    break;
                }
            }
            if (encoded == null || encoded.isEmpty()) {
                return CaptureResult.failure("Ekran görüntüsü sıkıştırılamadı.", false);
            }
            if (encoded.length() > MAX_SCREENSHOT_BASE64_LENGTH) {
                // Boyut hâlâ sınırı aşıyorsa ek küçültme ile sınır altına indir.
                int[] smaller = computeDownscaledDimensions(dims[0], dims[1], 640);
                Bitmap tiny = Bitmap.createScaledBitmap(scaled, smaller[0], smaller[1], true);
                try {
                    ByteArrayOutputStream out = new ByteArrayOutputStream(96 * 1024);
                    tiny.compress(Bitmap.CompressFormat.JPEG, 40, out);
                    encoded = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
                } finally {
                    tiny.recycle();
                }
            }
            Attachment attachment = new Attachment(
                    KIND_SCREENSHOT, "image/jpeg", encoded, "", "Ekran görüntüsü");
            return CaptureResult.success(attachment);
        } finally {
            if (scaled != null && scaled != softwareBitmap) {
                scaled.recycle();
            }
            softwareBitmap.recycle();
        }
    }

    /** Android panosundan metin okur (ana iş parçacığı güvenliğiyle). */
    public static CaptureResult readClipboard(Context context) {
        if (context == null) {
            return CaptureResult.failure("Pano okunamadı.", false);
        }
        Context app = context.getApplicationContext();
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return readClipboardOnMain(app);
        }
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<CaptureResult> resultRef = new AtomicReference<>();
        new Handler(Looper.getMainLooper()).post(() -> {
            try {
                resultRef.set(readClipboardOnMain(app));
            } finally {
                latch.countDown();
            }
        });
        try {
            if (!latch.await(2, TimeUnit.SECONDS)) {
                return CaptureResult.failure("Pano okunurken zaman aşımı oluştu.", false);
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return CaptureResult.failure("Pano okunamadı.", false);
        }
        CaptureResult res = resultRef.get();
        return res != null ? res : CaptureResult.failure("Pano okunamadı.", false);
    }

    private static CaptureResult readClipboardOnMain(Context context) {
        try {
            ClipboardManager cm = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm == null || !cm.hasPrimaryClip()) {
                return CaptureResult.failure("Panoda metin bulunamadı.", false);
            }
            ClipData clip = cm.getPrimaryClip();
            if (clip == null || clip.getItemCount() == 0) {
                return CaptureResult.failure("Panoda metin bulunamadı.", false);
            }
            CharSequence text = clip.getItemAt(0).coerceToText(context);
            String clean = sanitizeClipboardText(text);
            if (clean.isEmpty()) {
                return CaptureResult.failure("Panoda metin bulunamadı.", false);
            }
            Attachment attachment = new Attachment(
                    KIND_CLIPBOARD, "text/plain", "", clean, "Pano metni");
            return CaptureResult.success(attachment);
        } catch (RuntimeException error) {
            return CaptureResult.failure("Pano okunamadı.", false);
        }
    }
}
