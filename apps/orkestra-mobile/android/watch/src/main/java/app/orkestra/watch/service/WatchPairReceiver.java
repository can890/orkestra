package app.orkestra.watch.service;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;
import app.orkestra.watch.store.WatchPrefs;

/**
 * ADB üzerinden (`adb shell am broadcast -a app.orkestra.mobile.watch.PAIR --es payload '<json>'`)
 * tek adımda hızlı eşleştirme yapılmasına olanak tanıyan alıcı. Sır içeriği günlüğe yazılmaz.
 */
public final class WatchPairReceiver extends BroadcastReceiver {
    private static final String TAG = "SovraWatchPair";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String payload = intent.getStringExtra("payload");
        if (payload == null || payload.trim().isEmpty()) return;
        WatchPrefs prefs = new WatchPrefs(context);
        if (prefs.upsertHostFromPayloadJson(payload)) {
            Log.i(TAG, "Paired Sovra host stored via intent");
            WatchWakeService.reloadHosts(context);
        } else {
            Log.w(TAG, "Invalid pairing payload rejected");
        }
    }
}
