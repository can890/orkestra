package app.orkestra.mobile.phonecontrol;

import android.accessibilityservice.AccessibilityService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.provider.Settings;
import android.text.TextUtils;
import android.view.accessibility.AccessibilityEvent;
import app.orkestra.mobile.agentnotify.AgentActivityService;

/**
 * Telefon kontrolünün Android erişilebilirlik servisi. Kullanıcı Android Ayarlar →
 * Erişilebilirlik'ten açar. Kendi başına hiçbir şey yapmaz ve olay dinlemez: yalnızca Sovra'da
 * "Telefon kontrolü" açıkken, eşleşmiş masaüstündeki ajanların komutlarını
 * {@link PhoneControlExecutor} bu servisin yetkileriyle (jest, ekran içeriği, ekran görüntüsü)
 * yürütür.
 */
public final class PhoneControlAccessibilityService extends AccessibilityService {
    private static volatile PhoneControlAccessibilityService instance;

    /** Sistemce bağlanmış canlı servis ya da {@code null}. */
    public static PhoneControlAccessibilityService instance() {
        return instance;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        try {
            // Masaüstüne "erişilebilirlik açık" bilgisini yeniden gönder.
            AgentActivityService.refreshPhoneControl(this);
        } catch (RuntimeException ignored) {
        }
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        // Olaylar kullanılmaz: komutlar istek üzerine anlık ekran durumunu okur.
    }

    @Override
    public void onInterrupt() {}

    @Override
    public boolean onUnbind(Intent intent) {
        clear();
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        clear();
        super.onDestroy();
    }

    private void clear() {
        if (instance != this) return;
        instance = null;
        try {
            AgentActivityService.refreshPhoneControl(getApplicationContext());
        } catch (RuntimeException ignored) {
        }
    }

    /** Servis canlı ya da kullanıcı ayarlarda açık bırakmış mı? */
    public static boolean isEnabled(Context context) {
        return instance != null || isEnabledInSettings(context);
    }

    /** Android ayarlarında (Erişilebilirlik) bu servis açık mı? */
    public static boolean isEnabledInSettings(Context context) {
        try {
            String enabled = Settings.Secure.getString(
                    context.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            if (TextUtils.isEmpty(enabled)) return false;
            ComponentName self = new ComponentName(context, PhoneControlAccessibilityService.class);
            TextUtils.SimpleStringSplitter splitter = new TextUtils.SimpleStringSplitter(':');
            splitter.setString(enabled);
            for (String item : splitter) {
                ComponentName name = ComponentName.unflattenFromString(item);
                if (self.equals(name)) return true;
            }
            return false;
        } catch (RuntimeException error) {
            return false;
        }
    }
}
