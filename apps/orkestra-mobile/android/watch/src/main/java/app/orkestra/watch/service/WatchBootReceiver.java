package app.orkestra.watch.service;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import app.orkestra.watch.store.WatchPrefs;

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
        if (prefs.isWakeEnabled()) {
            WatchWakeService.startIfPermitted(context);
        }
    }
}
