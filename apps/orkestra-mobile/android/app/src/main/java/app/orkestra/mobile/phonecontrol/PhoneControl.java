package app.orkestra.mobile.phonecontrol;

import android.content.Context;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.util.DisplayMetrics;
import android.view.Display;
import app.orkestra.mobile.agentnotify.AgentNotifyStore;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONObject;

/**
 * Telefon kontrolünün ortak durumu: kullanıcı tercihi (varsayılan KAPALI), bilgisayar başına
 * oturum durumu, son eylem özeti, `hello` girdisi ve ayarlar köprüsünün durum JSON'u.
 */
public final class PhoneControl {
    /** hostId → {@link PhoneControlSession} durumu (`off` | `pending` | `active` | `unsupported`). */
    public static final Map<String, String> HOST_STATE = new ConcurrentHashMap<>();
    /** Son yürütülen komutun kısa Türkçe özeti (yazılan metin içermez). */
    public static volatile String lastAction = null;

    private PhoneControl() {}

    public static boolean isEnabled(Context context) {
        return new AgentNotifyStore(context).loadPhoneControlEnabled();
    }

    /** Ekran görüntüsü (`takeScreenshot`) Android 11+ ister; jestler daha eskide de çalışır. */
    public static boolean screenshotsSupported() {
        return Build.VERSION.SDK_INT >= 30;
    }

    /** Varsayılan ekranın fiziksel boyutu (geçerli yönelim, sistem çubukları dahil) ve ölçeği. */
    @SuppressWarnings("deprecation")
    public static ScreenScale currentScale(Context context) {
        DisplayManager displays = context.getSystemService(DisplayManager.class);
        Display display = displays != null ? displays.getDisplay(Display.DEFAULT_DISPLAY) : null;
        if (display == null) throw new IllegalStateException("no default display");
        DisplayMetrics metrics = new DisplayMetrics();
        display.getRealMetrics(metrics);
        return new ScreenScale(metrics.widthPixels, metrics.heightPixels);
    }

    /** `phoneControl.hello` girdisi (phone-control.md §3.2). */
    public static JSONObject hello(Context context, boolean enabled) {
        try {
            JSONObject hello = new JSONObject()
                    .put("enabled", enabled)
                    .put("accessibility", PhoneControlAccessibilityService.instance() != null);
            try {
                ScreenScale scale = currentScale(context);
                hello.put("device", new JSONObject()
                        .put("model", PhoneCommand.clip(Build.MODEL == null ? "Android" : Build.MODEL, 64))
                        .put("android", PhoneCommand.clip(Build.VERSION.RELEASE == null ? "" : Build.VERSION.RELEASE, 16))
                        .put("width", scale.width)
                        .put("height", scale.height)
                        .put("scale", scale.roundedScale()));
            } catch (RuntimeException error) {
                // Ekran okunamadı: `device` isteğe bağlıdır, hiç gönderilmez (komutlar yeniden ölçer).
            }
            return hello;
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }

    public static int activeHostCount() {
        int count = 0;
        for (String state : HOST_STATE.values()) {
            if (PhoneControlSession.STATE_ACTIVE.equals(state)) count++;
        }
        return count;
    }

    /** Ayarlar köprüsü (`SovraNative.phoneControlStatus`). */
    public static String statusJson(Context context) {
        try {
            JSONObject hosts = new JSONObject();
            for (Map.Entry<String, String> entry : HOST_STATE.entrySet()) {
                hosts.put(entry.getKey(), entry.getValue());
            }
            return new JSONObject()
                    .put("available", true)
                    .put("enabled", isEnabled(context))
                    .put("accessibilityEnabled", PhoneControlAccessibilityService.isEnabled(context))
                    .put("accessibilityRunning", PhoneControlAccessibilityService.instance() != null)
                    .put("supported", screenshotsSupported())
                    .put("sdk", Build.VERSION.SDK_INT)
                    .put("hosts", hosts)
                    .toString();
        } catch (Exception error) {
            return "{\"available\":true}";
        }
    }
}
