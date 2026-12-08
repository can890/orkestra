package app.orkestra.mobile.wearsync;

import android.content.Context;
import android.util.Log;
import app.orkestra.mobile.agentnotify.HostConfig;
import app.orkestra.mobile.agentnotify.RemoteCrypto;
import app.orkestra.mobile.heysovra.HeySovraPrefs;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.Node;
import com.google.android.gms.wearable.PutDataMapRequest;
import com.google.android.gms.wearable.PutDataRequest;
import com.google.android.gms.wearable.Wearable;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Telefondaki Sovra Mobile'ın eşleşmiş bilgisayarlarını ve biten görev bildirimlerini
 * bağlı Galaxy Watch / Wear OS akıllı saate Bluetooth üzerinden otomatik eşitleyen yardımcı.
 */
public final class SovraWearCompanion {
    private static final String TAG = "SovraWearCompanion";
    public static final String PATH_HOSTS_DATA = "/sovra/watch/hosts";
    public static final String PATH_HOSTS_SYNC_MSG = "/sovra/watch/hosts-sync";
    public static final String PATH_REQUEST_HOSTS = "/sovra/watch/request-hosts";
    public static final String PATH_VOICE_RPC = "/sovra/watch/voice-rpc";
    public static final String PATH_VOICE_RPC_REPLY = "/sovra/watch/voice-rpc-reply";
    public static final String PATH_ANNOUNCEMENT = "/sovra/watch/announcement";
    public static final String KEY_HOSTS_JSON = "hostsJson";
    private static final int MAX_BLE_AUDIO_BASE64_CHARS = 78_000;

    private SovraWearCompanion() {}

    public static void pushHostsToWatchAsync(Context context) {
        if (context == null) return;
        Context appCtx = context.getApplicationContext();
        Thread worker = new Thread(() -> pushHostsToWatchBlocking(appCtx), "sovra-wear-push-hosts");
        worker.setDaemon(true);
        worker.start();
    }

    public static void pushHostsToWatchBlocking(Context context) {
        if (context == null) return;
        try {
            List<HostConfig> hosts = HeySovraPrefs.resolveHosts(context);
            if (hosts.isEmpty()) return;
            String hostsJson = serializeHosts(hosts).toString();

            PutDataMapRequest dataMap = PutDataMapRequest.create(PATH_HOSTS_DATA);
            dataMap.getDataMap().putString(KEY_HOSTS_JSON, hostsJson);
            dataMap.getDataMap().putLong("syncedAt", System.currentTimeMillis());
            PutDataRequest req = dataMap.asPutDataRequest().setUrgent();
            Tasks.await(Wearable.getDataClient(context).putDataItem(req), 4, TimeUnit.SECONDS);

            List<Node> nodes = Tasks.await(
                    Wearable.getNodeClient(context).getConnectedNodes(), 3, TimeUnit.SECONDS);
            if (nodes != null) {
                byte[] payload = hostsJson.getBytes(StandardCharsets.UTF_8);
                for (Node node : nodes) {
                    if (node == null) continue;
                    Tasks.await(
                            Wearable.getMessageClient(context)
                                    .sendMessage(node.getId(), PATH_HOSTS_SYNC_MSG, payload),
                            4,
                            TimeUnit.SECONDS);
                }
            }
        } catch (Throwable error) {
            Log.d(TAG, "Watch host sync skipped: " + error.getMessage());
        }
    }

    public static void forwardAnnouncementToWatchAsync(
            Context context,
            String messageId,
            String audioBase64,
            String audioMimeType,
            String summaryText) {
        if (context == null) return;
        Context appCtx = context.getApplicationContext();
        Thread worker = new Thread(() -> {
            try {
                List<Node> nodes = Tasks.await(
                        Wearable.getNodeClient(appCtx).getConnectedNodes(), 3, TimeUnit.SECONDS);
                if (nodes == null || nodes.isEmpty()) return;
                JSONObject ann = new JSONObject()
                        .put("messageId", messageId == null ? "" : messageId)
                        .put("summaryText", summaryText == null ? "" : summaryText)
                        .put("audioMimeType", audioMimeType == null ? "audio/wav" : audioMimeType);
                if (audioBase64 != null && audioBase64.length() <= MAX_BLE_AUDIO_BASE64_CHARS) {
                    ann.put("audioBase64", audioBase64);
                }
                byte[] bytes = ann.toString().getBytes(StandardCharsets.UTF_8);
                for (Node node : nodes) {
                    if (node == null) continue;
                    Tasks.await(
                            Wearable.getMessageClient(appCtx)
                                    .sendMessage(node.getId(), PATH_ANNOUNCEMENT, bytes),
                            4,
                            TimeUnit.SECONDS);
                }
            } catch (Throwable ignored) {
            }
        }, "sovra-wear-ann-fwd");
        worker.setDaemon(true);
        worker.start();
    }

    static JSONObject trimForBleBudget(JSONObject responseObj) {
        if (responseObj == null) return new JSONObject();
        try {
            String serialized = responseObj.toString();
            if (serialized.length() <= 86_000) return responseObj;
            JSONObject copy = new JSONObject(serialized);
            copy.remove("audioBase64");
            JSONObject reply = copy.optJSONObject("reply");
            if (reply != null) reply.remove("audioBase64");
            JSONObject msg = copy.optJSONObject("message");
            if (msg != null) msg.remove("audioBase64");
            return copy;
        } catch (Exception ignored) {
            return responseObj;
        }
    }

    private static JSONArray serializeHosts(List<HostConfig> hosts) throws Exception {
        JSONArray array = new JSONArray();
        for (HostConfig host : hosts) {
            if (host == null || !host.isValid()) continue;
            JSONArray addresses = new JSONArray();
            for (String address : host.addresses) addresses.put(address);
            JSONObject obj = new JSONObject()
                    .put("hostId", host.hostId)
                    .put("hostName", host.hostName)
                    .put("addresses", addresses)
                    .put("port", host.port)
                    .put("deviceId", host.deviceId)
                    .put("secret", RemoteCrypto.base64UrlEncode(host.secret));
            if (host.discoveryUrl != null && !host.discoveryUrl.isEmpty()) {
                obj.put("discoveryUrl", host.discoveryUrl);
            }
            array.put(obj);
        }
        return array;
    }
}
