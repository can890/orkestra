package app.orkestra.mobile.heysovra;

import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;
import android.service.quicksettings.Tile;
import android.service.quicksettings.TileService;
import androidx.annotation.RequiresApi;

/**
 * Android Hızlı Ayarlar (Quick Settings) kutucuğu: "Hey Sovra".
 * Dokunulduğunda bildirim gölgesini kapatır ve anında Hey Sovra kayan panel + dinlemeyi başlatır.
 */
@RequiresApi(Build.VERSION_CODES.N)
public final class HeySovraTileService extends TileService {
    private static final int TILE_PENDING_INTENT_REQUEST_CODE = 4420;

    @Override
    public void onStartListening() {
        super.onStartListening();
        updateTileState();
    }

    @Override
    public void onTileAdded() {
        super.onTileAdded();
        updateTileState();
    }

    @Override
    public void onClick() {
        super.onClick();
        Intent triggerIntent = HeySovraAssistActivity.createTriggerIntent(this);
        if (Build.VERSION.SDK_INT >= 34) {
            PendingIntent pending = PendingIntent.getActivity(
                    this,
                    TILE_PENDING_INTENT_REQUEST_CODE,
                    triggerIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            try {
                startActivityAndCollapse(pending);
                return;
            } catch (RuntimeException ignored) {
            }
        } else {
            try {
                @SuppressWarnings("deprecation")
                Runnable legacyLaunch = () -> startActivityAndCollapse(triggerIntent);
                legacyLaunch.run();
                return;
            } catch (RuntimeException ignored) {
            }
        }
        HeySovraWakeService.triggerListen(this);
    }

    private void updateTileState() {
        Tile tile = getQsTile();
        if (tile == null) return;
        tile.setLabel("Hey Sovra");
        tile.setState(HeySovraWakeService.isHealthy() ? Tile.STATE_ACTIVE : Tile.STATE_INACTIVE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tile.setSubtitle(HeySovraWakeService.isHealthy() ? "Hazır · Dinle" : "Dokun ve konuş");
        }
        tile.updateTile();
    }
}
