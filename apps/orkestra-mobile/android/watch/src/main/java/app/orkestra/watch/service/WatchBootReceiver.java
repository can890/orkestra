package app.orkestra.watch.service;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;
import app.orkestra.watch.store.WatchPrefs;
import app.orkestra.watch.ui.WatchMainActivity;

/**
 * Saat yeniden başladığında veya uygulama güncellendiğinde "Hey Sovra" dinlemesini otomatik canlandırır.
 */
public final class WatchBootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }
        WatchPrefs prefs = new WatchPrefs(context);
        if (!prefs.isWakeEnabled()) return;
        if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            // Kendi kendini güncellemeden sonra: mikrofon servisi arka plandan başlatılamadığı için
            // ekranı kısa süre uyandırıp Sovra'yı öne getir; dinleme etkinlikten yeniden başlar.
            try {
                PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    @SuppressWarnings("deprecation")
                    PowerManager.WakeLock wl = pm.newWakeLock(
                            PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP,
                            "SovraWatch:UpdateRestart");
                    wl.acquire(4_000L);
                }
                context.startActivity(new Intent(context, WatchMainActivity.class)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP));
            } catch (RuntimeException ignored) {
            }
        }
        WatchWakeService.startIfPermitted(context);
    }
}
