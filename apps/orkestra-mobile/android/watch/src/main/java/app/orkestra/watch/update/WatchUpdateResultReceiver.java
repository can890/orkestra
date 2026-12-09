package app.orkestra.watch.update;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.util.Log;

/** Kurulum oturumunun sonucunu işler; Android onay isterse onay ekranını açar. */
public final class WatchUpdateResultReceiver extends BroadcastReceiver {
    private static final String TAG = "SovraWatchUpdate";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        Log.i(TAG, "Install result status=" + status + " message=" + message);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            // İlk güncellemede (uygulama ADB ile kurulmuşsa) Android tek seferlik onay isteyebilir.
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirm != null) {
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try {
                    context.startActivity(confirm);
                } catch (RuntimeException error) {
                    Log.w(TAG, "Could not show install confirmation: " + error.getMessage());
                }
            }
        } else if (status == PackageInstaller.STATUS_SUCCESS) {
            WatchSelfUpdater.clearPending(context.getApplicationContext());
        }
    }
}
