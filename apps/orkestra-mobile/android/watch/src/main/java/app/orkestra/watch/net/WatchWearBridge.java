package app.orkestra.watch.net;

import android.content.Context;
import android.net.Uri;
import android.util.Log;
import app.orkestra.watch.store.WatchPrefs;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.DataItem;
import com.google.android.gms.wearable.DataItemBuffer;
import com.google.android.gms.wearable.DataMap;
import com.google.android.gms.wearable.DataMapItem;
import com.google.android.gms.wearable.Node;
import com.google.android.gms.wearable.Wearable;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Saatin, eşleşmiş Android telefondaki Sovra Mobile uygulamasıyla Bluetooth (Wearable Data Layer)
 * üzerinden haberleştiği köprü:
 * 1) Bilgisayar eşleşme bilgilerini sıfır yazmayla otomatik çeker (`/sovra/watch/hosts`).
 * 2) Saatin doğrudan Wi-Fi bağlantısı uykudayken sesli komutları telefon üzerinden bilgisayara
 *    röleler (`/sovra/watch/voice-rpc` → `/sovra/watch/voice-rpc-reply`).
 */
public final class WatchWearBridge {
    private static final String TAG = "SovraWatchWear";

    public static final String PATH_HOSTS_DATA = "/sovra/watch/hosts";
    public static final String PATH_HOSTS_SYNC_MSG = "/sovra/watch/hosts-sync";
    public static final String PATH_REQUEST_HOSTS = "/sovra/watch/request-hosts";
    public static final String PATH_VOICE_RPC = "/sovra/watch/voice-rpc";
    public static final String PATH_VOICE_RPC_REPLY = "/sovra/watch/voice-rpc-reply";
    public static final String PATH_ANNOUNCEMENT = "/sovra/watch/announcement";
    public static final String KEY_HOSTS_JSON = "hostsJson";

    private static final Map<String, CompletableFuture<JSONObject>> PENDING_RELAY_CALLS =
            new ConcurrentHashMap<>();

    private WatchWearBridge() {}

    /** Telefondaki Sovra Mobile'dan eşleşmiş bilgisayar listesini Bluetooth üzerinden ister. */
    public static void requestHostsFromPhoneAsync(Context context, Runnable onSynced) {
        if (context == null) return;
        Context appCtx = context.getApplicationContext();
        Thread worker = new Thread(() -> {
            boolean foundInDataLayer = pullHostsFromDataClientBlocking(appCtx);
            try {
                List<Node> nodes = Tasks.await(
                        Wearable.getNodeClient(appCtx).getConnectedNodes(), 4, TimeUnit.SECONDS);
                if (nodes != null) {
                    for (Node node : nodes) {
                        if (node == null) continue;
                        Tasks.await(
                                Wearable.getMessageClient(appCtx)
                                        .sendMessage(node.getId(), PATH_REQUEST_HOSTS, new byte[0]),
                                4,
                                TimeUnit.SECONDS);
                    }
                }
            } catch (Throwable error) {
                Log.d(TAG, "Phone node request skipped: " + error.getMessage());
            }
            if (foundInDataLayer && onSynced != null) {
                try {
                    onSynced.run();
                } catch (Throwable ignored) {
                }
            }
        }, "sovra-watch-sync-req");
        worker.setDaemon(true);
        worker.start();
    }

    /** DataClient üzerinde telefonun daha önce yayınladığı bilgisayar listesi varsa hemen kaydeder. */
    public static boolean pullHostsFromDataClientBlocking(Context context) {
        if (context == null) return false;
        DataItemBuffer buffer = null;
        try {
            Uri uri = new Uri.Builder().scheme("wear").path(PATH_HOSTS_DATA).build();
            buffer = Tasks.await(Wearable.getDataClient(context).getDataItems(uri), 4, TimeUnit.SECONDS);
            if (buffer == null) return false;
            for (DataItem item : buffer) {
                if (item == null) continue;
                DataMap map = DataMapItem.fromDataItem(item).getDataMap();
                String hostsJson = map.getString(KEY_HOSTS_JSON, "");
                if (applySyncedHostsJson(context, hostsJson)) {
                    return true;
                }
            }
        } catch (Throwable ignored) {
        } finally {
            if (buffer != null) {
                try {
                    buffer.release();
                } catch (Throwable ignored) {
                }
            }
        }
        return false;
    }

    public static boolean applySyncedHostsJson(Context context, String hostsJson) {
        if (context == null || hostsJson == null || hostsJson.trim().isEmpty()) return false;
        try {
            List<HostConfig> hosts = HostConfig.parseHosts(new JSONArray(hostsJson));
            if (hosts.isEmpty()) return false;
            WatchPrefs prefs = new WatchPrefs(context);
            boolean saved = prefs.saveHosts(hosts);
            if (saved && prefs.getLastHostName().isEmpty()) {
                prefs.setLastHostId(hosts.get(0).hostId);
                prefs.setLastHostName(hosts.get(0).hostName);
            }
            Log.i(TAG, "Synced " + hosts.size() + " paired host(s) from phone");
            return saved;
        } catch (Exception error) {
            return false;
        }
    }

    public static boolean hasConnectedPhoneNode(Context context) {
        if (context == null) return false;
        try {
            List<Node> nodes = Tasks.await(
                    Wearable.getNodeClient(context).getConnectedNodes(), 2500, TimeUnit.MILLISECONDS);
            return nodes != null && !nodes.isEmpty();
        } catch (Throwable ignored) {
            return false;
        }
    }

    /**
     * Doğrudan Wi-Fi WebSocket bağlantısı kurulamıyorsa (ör. saat Bluetooth tasarruf modundaysa),
     * RPC çağrısını Bluetooth üzerinden telefondaki Sovra Mobile üzerinden yürütür.
     */
    public static JSONObject callViaPhoneRelay(
            Context context, String path, JSONObject input, long timeoutMs) throws Exception {
        List<Node> nodes = Tasks.await(
                Wearable.getNodeClient(context).getConnectedNodes(), 3, TimeUnit.SECONDS);
        if (nodes == null || nodes.isEmpty()) {
            return null;
        }
        Node target = null;
        for (Node n : nodes) {
            if (n != null && n.isNearby()) {
                target = n;
                break;
            }
        }
        if (target == null) target = nodes.get(0);
        if (target == null) return null;

        String reqId = UUID.randomUUID().toString();
        CompletableFuture<JSONObject> future = new CompletableFuture<>();
        PENDING_RELAY_CALLS.put(reqId, future);
        try {
            JSONObject envelope = new JSONObject()
                    .put("reqId", reqId)
                    .put("path", path)
                    .put("input", input != null ? input : new JSONObject());
            byte[] bytes = envelope.toString().getBytes(StandardCharsets.UTF_8);
            Tasks.await(
                    Wearable.getMessageClient(context).sendMessage(target.getId(), PATH_VOICE_RPC, bytes),
                    5,
                    TimeUnit.SECONDS);
            return future.get(timeoutMs, TimeUnit.MILLISECONDS);
        } finally {
            PENDING_RELAY_CALLS.remove(reqId);
        }
    }

    public static void handleRelayReplyBytes(byte[] rawBytes) {
        if (rawBytes == null || rawBytes.length == 0) return;
        try {
            JSONObject obj = new JSONObject(new String(rawBytes, StandardCharsets.UTF_8));
            String reqId = obj.optString("reqId", "");
            if (reqId.isEmpty()) return;
            CompletableFuture<JSONObject> pending = PENDING_RELAY_CALLS.remove(reqId);
            if (pending == null) return;
            if (obj.optBoolean("ok", false)) {
                JSONObject value = obj.optJSONObject("value");
                pending.complete(value != null ? value : new JSONObject());
            } else {
                pending.completeExceptionally(
                        new IllegalStateException(obj.optString("error", "Telefon köprüsü yanıt veremedi")));
            }
        } catch (Exception ignored) {
        }
    }
}
