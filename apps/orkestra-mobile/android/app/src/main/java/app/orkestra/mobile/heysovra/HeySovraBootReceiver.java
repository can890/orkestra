package app.orkestra.mobile.heysovra;

import android.Manifest;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import app.orkestra.mobile.MainActivity;
import app.orkestra.mobile.R;

/**
 * Cihaz yeniden başlatıldığında veya uygulama güncellendiğinde kullanıcı Hey Sovra arka plan
 * dinlemesini açık bıraktıysa servisi yeniden başlatmayı dener.
 * Android 14+ arka plan mikrofon FGS kısıtı yakalanırsa çökmeden kullanıcıya tek dokunuşla
 * servisi açabileceği sessiz bir bildirim gösterir.
 */
public final class HeySovraBootReceiver extends BroadcastReceiver {
    private static final String TAG = "HeySovraBoot";
    static final int RESTART_PROMPT_ID = 4412;

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent != null ? intent.getAction() : null;
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }
        if (!HeySovraPrefs.isEnabled(context)) return;
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        try {
            HeySovraWakeService.start(context);
        } catch (RuntimeException restricted) {
            try {
                Log.w(TAG, "Background wake FGS start restricted on " + action + ": "
                        + restricted.getClass().getSimpleName() + ": " + restricted.getMessage());
            } catch (RuntimeException ignored) {
            }
            postRestartPrompt(context);
        }
    }

    private static void postRestartPrompt(Context context) {
        if (Build.VERSION.SDK_INT >= 33
                && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return;
        HeySovraWakeService.ensureChannels(context);

        Intent openIntent = new Intent(context, MainActivity.class)
                .setAction(HeySovraWakeService.ACTION_OPEN_HEY_SOVRA)
                .putExtra(HeySovraWakeService.EXTRA_AUTO_START, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pending = PendingIntent.getActivity(
                context,
                RESTART_PROMPT_ID,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, HeySovraWakeService.CHANNEL_REPLY)
                .setSmallIcon(R.drawable.ic_stat_agent)
                .setContentTitle("Hey Sovra hazır")
                .setContentText("Ekran kapalıyken dinlemeyi yeniden başlatmak için dokun")
                .setAutoCancel(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(pending);
        try {
            NotificationManagerCompat.from(context).notify(RESTART_PROMPT_ID, builder.build());
        } catch (SecurityException ignored) {
        }
    }
}
