package app.orkestra.mobile.phonecontrol;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.provider.Settings;
import app.orkestra.mobile.agentnotify.AgentActivityService;
import app.orkestra.mobile.agentnotify.AgentNotifyStore;

/**
 * WebView köprüsünün (`SovraNative.phoneControl*`) telefon kontrolü kısmı.
 * JS tarafı: `src/core/phone-control.ts`.
 */
public final class PhoneControlBridge {
    private PhoneControlBridge() {}

    public static String status(Context context) {
        return PhoneControl.statusJson(context);
    }

    /**
     * Anahtarı kaydeder ve servisi bilgilendirir. Açarken bilgisayar listesi henüz servise
     * verilmediyse (bildirimler kapalı) JS'in ardından gelen `agentNotifyConfigure` çağrısı servisi
     * başlatır.
     */
    public static String setEnabled(Context context, boolean enabled) {
        AgentNotifyStore store = new AgentNotifyStore(context);
        store.savePhoneControlEnabled(enabled);
        PhoneControl.lastAction = null;
        try {
            AgentActivityService.phoneControlChanged(context);
        } catch (RuntimeException ignored) {
            // Servis bu anda başlatılamadı: durum çağıran tarafa yansır.
        }
        return status(context);
    }

    /** Android Ayarlar → Erişilebilirlik. */
    public static boolean openAccessibilitySettings(Activity activity) {
        try {
            activity.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            return true;
        } catch (RuntimeException error) {
            return false;
        }
    }
}
