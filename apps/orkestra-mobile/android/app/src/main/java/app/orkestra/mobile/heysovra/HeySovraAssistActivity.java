package app.orkestra.mobile.heysovra;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import androidx.core.content.ContextCompat;
import app.orkestra.mobile.MainActivity;

/**
 * Şeffaf ve hafif sistem giriş aktivitesi:
 * - Varsayılan Dijital Asistan (`android.intent.action.ASSIST`, `android.intent.action.VOICE_COMMAND`)
 * - Hızlı Ayarlar kutucuğu (`HeySovraTileService`)
 * - Ana ekran uzun basma kısayolu (`shortcuts.xml`)
 * Anında Hey Sovra kayan panelini + dinlemeyi başlatır ve kendini temizce kapatır.
 */
public final class HeySovraAssistActivity extends Activity {
    public static Intent createTriggerIntent(Context context) {
        return new Intent(context, HeySovraAssistActivity.class)
                .setAction(HeySovraWakeService.ACTION_TRIGGER_LISTEN)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    }

    /** İzin durumuna göre yerel kayan panel dinlemesi mi yoksa uygulama içi açılış mı gerektiğini seçer. */
    static boolean shouldLaunchOverlayDirectly(boolean micGranted, boolean overlayGranted) {
        return micGranted && overlayGranted;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        triggerAndFinish();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        triggerAndFinish();
    }

    private void triggerAndFinish() {
        boolean micGranted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
        boolean overlayGranted = HeySovraBridge.hasOverlayPermission(this);

        if (shouldLaunchOverlayDirectly(micGranted, overlayGranted)) {
            boolean started = HeySovraWakeService.triggerListen(this);
            if (!started) {
                openMainAppDrawer();
            }
        } else {
            if (micGranted) {
                HeySovraWakeService.triggerListen(this);
            }
            openMainAppDrawer();
        }

        finish();
        overridePendingTransition(0, 0);
    }

    private void openMainAppDrawer() {
        Intent openIntent = new Intent(this, MainActivity.class)
                .setAction(HeySovraWakeService.ACTION_OPEN_HEY_SOVRA)
                .putExtra(HeySovraWakeService.EXTRA_AUTO_START, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        try {
            startActivity(openIntent);
        } catch (RuntimeException ignored) {
        }
    }
}
