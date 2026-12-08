package app.orkestra.watch.service;

import android.content.Intent;
import androidx.core.content.ContextCompat;
import app.orkestra.watch.net.WatchWearBridge;
import com.google.android.gms.wearable.DataEvent;
import com.google.android.gms.wearable.DataEventBuffer;
import com.google.android.gms.wearable.DataMap;
import com.google.android.gms.wearable.DataMapItem;
import com.google.android.gms.wearable.MessageEvent;
import com.google.android.gms.wearable.WearableListenerService;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * Telefondaki Sovra Mobile uygulamasından Bluetooth üzerinden gelen:
 * - Otomatik bilgisayar eşleşme kayıtları (`/sovra/watch/hosts`, `/sovra/watch/hosts-sync`)
 * - RPC röle yanıtları (`/sovra/watch/voice-rpc-reply`)
 * - Biten görev sesli anonsları (`/sovra/watch/announcement`)
 * olaylarını arka planda karşılar.
 */
public final class WatchWearListenerService extends WearableListenerService {
    @Override
    public void onDataChanged(DataEventBuffer dataEvents) {
        if (dataEvents == null) return;
        for (DataEvent event : dataEvents) {
            if (event == null || event.getType() != DataEvent.TYPE_CHANGED) continue;
            String path = event.getDataItem().getUri().getPath();
            if (WatchWearBridge.PATH_HOSTS_DATA.equals(path)) {
                DataMap map = DataMapItem.fromDataItem(event.getDataItem()).getDataMap();
                String hostsJson = map.getString(WatchWearBridge.KEY_HOSTS_JSON, "");
                if (WatchWearBridge.applySyncedHostsJson(this, hostsJson)) {
                    WatchWakeService.reloadHosts(this);
                }
            }
        }
    }

    @Override
    public void onMessageReceived(MessageEvent messageEvent) {
        if (messageEvent == null) return;
        String path = messageEvent.getPath();
        byte[] data = messageEvent.getData();
        if (WatchWearBridge.PATH_HOSTS_SYNC_MSG.equals(path) && data != null) {
            String hostsJson = new String(data, StandardCharsets.UTF_8);
            if (WatchWearBridge.applySyncedHostsJson(this, hostsJson)) {
                WatchWakeService.reloadHosts(this);
            }
            return;
        }
        if (WatchWearBridge.PATH_VOICE_RPC_REPLY.equals(path)) {
            WatchWearBridge.handleRelayReplyBytes(data);
            return;
        }
        if (WatchWearBridge.PATH_ANNOUNCEMENT.equals(path) && data != null) {
            try {
                JSONObject ann = new JSONObject(new String(data, StandardCharsets.UTF_8));
                Intent intent = new Intent(this, WatchWakeService.class)
                        .setAction(WatchWakeService.ACTION_EXTERNAL_ANNOUNCEMENT)
                        .putExtra(WatchWakeService.EXTRA_MSG_ID, ann.optString("messageId", ""))
                        .putExtra(WatchWakeService.EXTRA_PROJECT_NAME, ann.optString("projectName", ""))
                        .putExtra(WatchWakeService.EXTRA_TASK_TITLE, ann.optString("taskTitle", ""))
                        .putExtra(WatchWakeService.EXTRA_TARGET_CONV_ID, ann.optString("conversationId", ""))
                        .putExtra(WatchWakeService.EXTRA_SUMMARY_TEXT, ann.optString("summaryText", ""))
                        .putExtra(WatchWakeService.EXTRA_AUDIO_B64, ann.optString("audioBase64", ""))
                        .putExtra(WatchWakeService.EXTRA_AUDIO_MIME, ann.optString("audioMimeType", "audio/wav"));
                ContextCompat.startForegroundService(this, intent);
            } catch (Exception ignored) {
            }
        }
    }
}
