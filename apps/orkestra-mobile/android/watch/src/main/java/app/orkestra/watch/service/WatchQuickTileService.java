package app.orkestra.watch.service;

import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;
import android.service.quicksettings.Tile;
import android.service.quicksettings.TileService;
import app.orkestra.watch.ui.WatchMainActivity;

/**
 * Galaxy Watch 8 Classic üstten çekilen hızlı ayarlar menüsüne "Hey Sovra" kutucuğu ekler;
 * tek dokunuşla saatin sesli komut ekranını dinleme modunda açar.
 */
public final class WatchQuickTileService extends TileService {
    @Override
    public void onStartListening() {
        super.onStartListening();
        Tile tile = getQsTile();
        if (tile != null) {
            tile.setState(WatchWakeService.isHealthy() ? Tile.STATE_ACTIVE : Tile.STATE_INACTIVE);
            tile.setLabel("Hey Sovra");
            tile.updateTile();
        }
    }

    @Override
    public void onClick() {
        super.onClick();
        Intent open = new Intent(this, WatchMainActivity.class)
                .putExtra(WatchMainActivity.EXTRA_IMMEDIATE_LISTEN, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            PendingIntent pi = PendingIntent.getActivity(
                    this,
                    5520,
                    open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            startActivityAndCollapse(pi);
        } else {
            @SuppressWarnings("deprecation")
            Intent legacy = open;
            startActivityAndCollapse(legacy);
        }
    }
}
